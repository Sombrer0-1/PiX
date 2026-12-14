/** Service actions. Owns admission, receipts, timeouts and the ordered browser feed. */
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { AgentCore, AgentEvent, IndexedRun, LiveRun, Outcome } from "../agent/port.js";
import { OperationFault as WebFault } from "../shared/fault.js";
import {
  WEB_LIMITS,
  type CommandData,
  type FileRef,
  type HistoryPage,
  type Id,
  type RequestUserInputRequest,
  type RequestUserInputResponse,
  type RunPhase,
  type RunView,
  type SessionPage,
  type SettingsCommand,
  type SettingsData,
  type WebCommand,
  type WebError,
  type WebFrame,
  type WebSession,
  type WebState,
} from "../shared/web-api.js";
import type { CreateWebHostOptions, OpenFile, SettingsApi, WebFiles, WebHost } from "./ports.js";

const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

interface NormalizedPrompt {
  message: string;
  base: Id | null;
  fileIds: Id[];
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

interface ReceiptRecord extends NormalizedPrompt {
  received: boolean;
  promise: Promise<{ sessionId: Id; runId: Id; replayed: boolean }>;
  receipt: { sessionId: Id; runId: Id; replayed: boolean };
}

interface Ticket extends NormalizedPrompt {
  runId: string;
  sessionId: string;
  deferred: Deferred<{ sessionId: Id; runId: Id; replayed: boolean }>;
  controller: AbortController;
  accepted: boolean;
  view?: RunView;
  committed: boolean;
  settled: boolean;
  stopRequested: boolean;
  limitKind?: "timeout" | "turns";
  budgetMs: number;
}

type Admission =
  | { kind: "replay"; receipt: { sessionId: Id; runId: Id; replayed: boolean } }
  | { kind: "wait"; promise: Promise<{ sessionId: Id; runId: Id; replayed: boolean }> }
  | { kind: "start"; ticket: Ticket };

export function createWebHost(options: CreateWebHostOptions): WebHost {
  return new Host(options);
}

class Host implements WebHost {
  private readonly core: AgentCore;
  private readonly files: WebFiles;
  private readonly settingsApi: SettingsApi;
  private readonly office: WebState["office"];
  private readonly mock: boolean;
  private readonly bootId: string;
  private readonly listeners = new Set<(frame: Exclude<WebFrame, { type: "ready" }>) => void>();
  private readonly openFileIds = new Set<string>();
  private readonly pendingFileIds = new Set<string>();
  private readonly receipts = new Map<string, ReceiptRecord>();
  private tails = { admission: Promise.resolve(), files: Promise.resolve() };
  private seq = 0;
  private head: Id | null = null;
  private occupied = false;
  private switching = false;
  private closing = false;
  private closedPromise: Promise<void> | null = null;
  private drivePromise: Promise<void> = Promise.resolve();
  private ticket: Ticket | null = null;
  private phase: RunPhase = "preparing";
  private activity: string | undefined;
  private failure: WebError | undefined;
  private endedAt: string | undefined;
  private pending: RequestUserInputRequest | null = null;
  private inputSettled = false;
  private turns = 0;
  private live: LiveRun | null = null;
  private answer = "";
  private publishedKey = "";
  private budgetStarted = 0;
  private budgetTimer: ReturnType<typeof setTimeout> | null = null;
  private inputTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private sweeping = false;
  private lastSweepAt = 0;

  constructor(options: CreateWebHostOptions) {
    this.core = options.core;
    this.files = options.files;
    this.settingsApi = options.settings;
    this.office = options.office;
    this.mock = options.mock;
    this.bootId = randomUUID();
    this.adopt();
    this.sweepTimer = setInterval(() => this.maybeSweep(), SWEEP_EVERY_MS);
    unref(this.sweepTimer);
    void this.runSweep();
  }

  cursor(): { bootId: Id; seq: number } {
    return { bootId: this.bootId, seq: this.seq };
  }

  subscribe(listener: (value: Exclude<WebFrame, { type: "ready" }>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  state(): Promise<WebState> {
    try {
      const page = this.page();
      return Promise.resolve({
        bootId: this.bootId,
        seq: this.seq,
        runs: page.runs,
        before: page.before,
        session: this.webSession(),
        usage: this.core.usage(),
        pending: this.pending ? cloneRequest(this.pending) : null,
        office: this.office,
        mock: this.mock,
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async sessions(before?: Id): Promise<SessionPage> {
    return this.core.sessions(before);
  }

  history(sessionId: Id, before: Id): Promise<HistoryPage> {
    try {
      if (sessionId !== this.core.status().sessionId) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      return Promise.resolve(this.core.history(before, this.live));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async command<C extends WebCommand>(command: C): Promise<CommandData<C>> {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    switch (command.type) {
      case "prompt":
        return await this.prompt(command) as CommandData<C>;
      case "new_session":
        return await this.newSession(command) as CommandData<C>;
      case "switch_session":
        return await this.switchSession(command) as CommandData<C>;
      case "abort":
        return this.abort(command) as CommandData<C>;
      case "respond_user_input":
        return this.respond(command) as CommandData<C>;
      case "set_session_name":
        return await this.rename(command) as CommandData<C>;
      default: {
        const unreachable: never = command;
        void unreachable;
        throw new WebFault("INVALID", "不支持的命令。");
      }
    }
  }

  async settings<C extends SettingsCommand>(command: C): Promise<SettingsData<C>> {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    if (!isSettingsWrite(command.type)) return this.forwardSettings(command);
    const bound = settingsSessionId(command);
    return this.lock("admission", async () => {
      if (bound && bound !== this.core.status().sessionId) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      const data = await this.forwardSettings(command);
      this.publishRefresh();
      if (command.type === "set_model" || command.type === "set_thinking_level") {
        return this.webSession() as SettingsData<C>;
      }
      return data;
    });
  }

  async upload(sessionId: Id, name: string, body: Readable, signal: AbortSignal): Promise<FileRef> {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    return this.lock("admission", async () => {
      if (sessionId !== this.core.status().sessionId) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      return this.lock("files", () => this.files.receive(sessionId, name, body, signal));
    });
  }

  async download(sessionId: Id, fileId: Id): Promise<OpenFile> {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    if (sessionId !== this.core.status().sessionId) throw new WebFault("NOT_FOUND", "没有这个文件。");
    const file = this.core.file(fileId);
    if (!file) throw new WebFault("NOT_FOUND", "没有这个文件。");
    return this.lock("files", async () => {
      this.openFileIds.add(fileId);
      try {
        const opened = await this.files.open(sessionId, file);
        const done = () => this.openFileIds.delete(fileId);
        opened.body.on("close", done);
        opened.body.on("error", done);
        return opened;
      } catch (error) {
        this.openFileIds.delete(fileId);
        if (error instanceof WebFault) throw error;
        throw new WebFault("INTERNAL", "文件没有打开。");
      }
    });
  }

  close(): Promise<void> {
    if (!this.closedPromise) this.closedPromise = this.shutdown();
    return this.closedPromise;
  }

  private async shutdown(): Promise<void> {
    this.closing = true;
    clearInterval(this.sweepTimer);
    try {
      this.core.markShuttingDown();
    } catch {
      // 关闭仍要停掉当前任务并释放桥。
    }
    if (this.occupied) {
      this.requestStop();
      try {
        await this.drivePromise;
      } catch {
        // drive 自己结算。
      }
    }
    this.clearTimers();
    await this.core.close();
  }

  private async prompt(command: Extract<WebCommand, { type: "prompt" }>): Promise<{ sessionId: Id; runId: Id; replayed: boolean }> {
    if (command.sessionId !== this.core.status().sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    const normalized = this.normalize(command);
    const fast = this.lookup(command.sessionId, command.requestId, normalized);
    if (fast?.kind === "replay") return fast.receipt;
    if (fast?.kind === "wait") return fast.promise;
    const admitted = await this.lock("admission", () => this.admit(command.sessionId, command.requestId, normalized));
    if (admitted.kind === "replay") return admitted.receipt;
    if (admitted.kind === "wait") return admitted.promise;
    const running = this.drive(admitted.ticket);
    this.drivePromise = running;
    void running.then(() => undefined, () => undefined);
    return admitted.ticket.deferred.promise;
  }

  private admit(sessionId: Id, requestId: Id, normalized: NormalizedPrompt): Admission {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    const session = this.core.status();
    if (sessionId !== session.sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    const existing = this.lookup(sessionId, requestId, normalized);
    if (existing) return existing;
    if (normalized.base !== this.head) throw new WebFault("STALE_HEAD", "对话已更新，请先同步再发送。", true);
    if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
    this.core.checkWritable();
    if (!session.modelReady) throw new WebFault("MODEL_REQUIRED", "请先配置模型。", true);
    return { kind: "start", ticket: this.begin(sessionId, requestId, normalized) };
  }

  private begin(sessionId: Id, requestId: Id, normalized: NormalizedPrompt): Ticket {
    const deferred = defer<{ sessionId: Id; runId: Id; replayed: boolean }>();
    const ticket: Ticket = {
      ...normalized,
      runId: requestId,
      sessionId,
      deferred,
      controller: new AbortController(),
      accepted: false,
      committed: false,
      settled: false,
      stopRequested: false,
      budgetMs: WEB_LIMITS.runBudgetMs,
    };
    this.ticket = ticket;
    this.occupied = true;
    this.phase = "preparing";
    this.activity = "正在准备";
    this.failure = undefined;
    this.endedAt = undefined;
    this.pending = null;
    this.inputSettled = false;
    this.turns = 0;
    this.live = null;
    this.answer = "";
    this.publishedKey = "";
    this.pendingFileIds.clear();
    for (const fileId of normalized.fileIds) this.pendingFileIds.add(fileId);
    const receipt = { sessionId, runId: requestId, replayed: false };
    void deferred.promise.then(() => undefined, () => undefined);
    this.receipts.set(requestId, {
      ...normalized,
      received: false,
      promise: deferred.promise,
      receipt,
    });
    return ticket;
  }

  private async drive(ticket: Ticket): Promise<void> {
    try {
      this.armBudget(ticket);
      const input = await this.lock("files", () =>
        this.files.prepare(ticket.sessionId, ticket.message, ticket.fileIds, ticket.controller.signal),
      );
      if (ticket.controller.signal.aborted || ticket.stopRequested) {
        throw new WebFault("INVALID", "发送在保存前已停止。");
      }
      const outcome = await this.core.execute(
        { sessionId: ticket.sessionId, runId: ticket.runId, base: ticket.base, input },
        ticket.controller.signal,
        (event) => this.onAgentEvent(ticket, event),
      );
      if (!ticket.accepted) this.failEarly(ticket, new WebFault("INTERNAL", "发送没有完成。"));
      else this.commit(ticket, this.decide(ticket, outcome));
    } catch (error) {
      if (!ticket.accepted) this.failEarly(ticket, error);
      else this.commit(ticket, this.decide(ticket, interruptedOutcome()));
    } finally {
      if (this.ticket === ticket) {
        this.occupied = false;
        this.clearTimers();
        this.pendingFileIds.clear();
      }
    }
  }

  private onAgentEvent(ticket: Ticket, event: AgentEvent): void {
    if (this.ticket !== ticket || ticket.committed || ticket.settled) return;
    switch (event.type) {
      case "accepted": {
        if (ticket.accepted || event.view.id !== ticket.runId) return;
        ticket.accepted = true;
        ticket.view = event.view;
        this.pendingFileIds.clear();
        this.head = ticket.runId;
        const record = this.receipts.get(ticket.runId);
        if (record) record.received = true;
        if (!ticket.stopRequested) {
          this.phase = "running";
          this.activity = "正在生成";
        }
        this.answer = event.view.answer;
        ticket.deferred.resolve({ sessionId: ticket.sessionId, runId: ticket.runId, replayed: false });
        break;
      }
      case "question": return this.onInput(event.request);
      case "dismissed": return this.onDismiss(event);
      case "turn":
        if (++this.turns > WEB_LIMITS.maxModelTurns) this.hitLimit(ticket, "turns");
        return;
      case "answer":
        this.answer = event.text;
        break;
      case "published":
        if (ticket.view) ticket.view = { ...ticket.view, results: event.results };
        break;
      case "phase":
        if (ticket.stopRequested || this.closing) return;
        this.phase = event.phase;
        this.activity = event.phase === "compacting" ? "正在整理上下文" : event.phase === "retrying" ? "正在重试" : "正在生成";
        break;
      case "tool":
        if (this.phase !== "running") return;
        switch (event.name) {
          case null: this.activity = "正在生成"; break;
          case "read": this.activity = "正在读取文件"; break;
          case "bash": this.activity = "正在执行命令"; break;
          case "ls":
          case "grep":
          case "find": this.activity = "正在搜索文件"; break;
          case "edit":
          case "write": this.activity = "正在修改文件"; break;
          case "publish_file": this.activity = "正在准备下载文件"; break;
          default: this.activity = "正在调用工具";
        }
        break;
    }
    if (ticket.accepted) {
      this.syncLive(ticket);
      this.publishRun(ticket);
    }
  }

  private failEarly(ticket: Ticket, error: unknown): void {
    if (ticket.settled) return;
    ticket.settled = true;
    this.receipts.delete(ticket.runId);
    if (this.ticket === ticket && ticket.stopRequested) this.phase = "cancelled";
    ticket.deferred.reject(error instanceof WebFault ? error : stoppedFault(ticket));
  }

  private commit(ticket: Ticket, outcome: Outcome): void {
    if (ticket.committed || !ticket.accepted) return;
    ticket.committed = true;
    ticket.settled = true;
    let finalOutcome = outcome;
    try {
      this.core.finish(ticket.runId, finalOutcome);
    } catch {
      finalOutcome = storageOutcome();
    }
    if (this.ticket !== ticket) return;
    this.phase = finalOutcome.phase;
    this.failure = finalOutcome.failure;
    this.activity = undefined;
    this.endedAt = new Date().toISOString();
    this.pending = null;
    this.live = {
      id: ticket.runId,
      phase: finalOutcome.phase,
      answer: this.answer,
      endedAt: this.endedAt,
      ...(finalOutcome.failure ? { failure: finalOutcome.failure } : {}),
    };
    this.clearTimers();
    this.publishRun(ticket);
    this.occupied = false;
    this.maybeSweep();
  }

  private decide(ticket: Ticket, natural: Outcome): Outcome {
    if (this.closing && this.ticket === ticket) return interruptedOutcome();
    if (ticket.limitKind === "timeout") return failedOutcome("TIMEOUT", "已超过时间上限。");
    if (ticket.limitKind === "turns") return failedOutcome("LIMIT", "已达到回合上限。");
    if (ticket.stopRequested) return { phase: "cancelled" };
    return natural;
  }

  private hitLimit(ticket: Ticket, kind: "timeout" | "turns"): void {
    if (ticket.committed || ticket.limitKind) return;
    ticket.limitKind = kind;
    this.requestStop();
  }

  private requestStop(): void {
    const ticket = this.ticket;
    if (!ticket || ticket.committed || ticket.stopRequested) return;
    ticket.stopRequested = true;
    this.phase = "stopping";
    this.activity = "正在停止";
    this.clearInputTimer();
    if (ticket.accepted) {
      this.syncLive(ticket);
      this.publishRun(ticket);
    }
    ticket.controller.abort();
    void this.core.abort().then(() => undefined, () => undefined);
  }

  private onInput(request: RequestUserInputRequest): void {
    const ticket = this.ticket;
    if (!ticket || !ticket.accepted || ticket.committed || ticket.stopRequested || this.closing) return;
    this.pending = cloneRequest(request);
    this.inputSettled = false;
    this.phase = "waiting_input";
    this.activity = "等待回答";
    this.pauseBudget(ticket);
    this.armInput(ticket);
    this.syncLive(ticket);
    this.publishRun(ticket);
  }

  private onDismiss(dismissal: { id: string }): void {
    if (!this.pending || this.pending.id !== dismissal.id) return;
    this.pending = null;
    this.clearInputTimer();
    const ticket = this.ticket;
    if (!ticket || ticket.stopRequested || ticket.committed || this.phase !== "waiting_input") return;
    this.phase = "running";
    this.activity = "正在生成";
    this.armBudget(ticket);
    this.syncLive(ticket);
    this.publishRun(ticket);
  }

  private respond(command: Extract<WebCommand, { type: "respond_user_input" }>): null {
    if (command.sessionId !== this.core.status().sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    const ticket = this.ticket;
    const pending = this.pending;
    if (!ticket || ticket.runId !== command.runId || ticket.committed || ticket.stopRequested || this.phase === "stopping") {
      throw new WebFault("STALE_INPUT", "这个问题已经过期。");
    }
    if (!pending || pending.id !== command.response.id) throw new WebFault("STALE_INPUT", "这个问题已经过期。");
    validateAnswer(pending, command.response);
    if (this.inputSettled || ticket.stopRequested) throw new WebFault("STALE_INPUT", "这个问题已经过期。");
    this.inputSettled = true;
    if (!this.core.respond(command.response)) {
      this.inputSettled = false;
      throw new WebFault("STALE_INPUT", "这个问题已经过期。");
    }
    if (ticket.stopRequested) return null;
    this.pending = null;
    this.clearInputTimer();
    this.phase = "running";
    this.activity = "正在生成";
    this.armBudget(ticket);
    this.syncLive(ticket);
    this.publishRun(ticket);
    return null;
  }

  private abort(command: Extract<WebCommand, { type: "abort" }>): { phase: RunPhase } {
    if (command.sessionId !== this.core.status().sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    const ticket = this.ticket;
    if (ticket && ticket.runId === command.runId) {
      if (ticket.committed || ticket.stopRequested) return { phase: this.phase };
      this.requestStop();
      return { phase: "stopping" };
    }
    const phase = this.core.phaseOf(command.runId);
    if (!phase) throw new WebFault("NOT_FOUND", "没有这个任务。");
    return { phase };
  }

  private async newSession(command: Extract<WebCommand, { type: "new_session" }>): Promise<WebState> {
    if (command.sessionId !== this.core.status().sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
    if (this.head === null) return this.state();
    await this.lock("admission", async () => {
      if (command.sessionId !== this.core.status().sessionId) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      if (this.head === null) return;
      this.switching = true;
      try {
        await this.lock("files", async () => {
          await this.core.open(null);
          this.adopt();
        });
      } finally {
        this.switching = false;
      }
    });
    this.publishRefresh();
    return this.state();
  }

  private async switchSession(command: Extract<WebCommand, { type: "switch_session" }>): Promise<WebState> {
    if (command.sessionId !== this.core.status().sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    if (command.targetId === this.core.status().sessionId) return this.state();
    if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
    await this.lock("admission", async () => {
      const session = this.core.status();
      if (command.sessionId !== session.sessionId) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (command.targetId === session.sessionId) return;
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      this.switching = true;
      try {
        await this.lock("files", async () => {
          try {
            await this.core.open(command.targetId);
          } catch (error) {
            try {
              this.adopt();
            } catch {
              // 桥若已自行恢复，下一次读取会再对齐。
            }
            throw error;
          }
          this.adopt();
        });
      } finally {
        this.switching = false;
      }
    });
    this.publishRefresh();
    return this.state();
  }

  private async rename(command: Extract<WebCommand, { type: "set_session_name" }>): Promise<WebState> {
    const trimmed = command.name.trim();
    const points = countCodePoints(trimmed);
    if (points < WEB_LIMITS.sessionNameMinCodePoints || points > WEB_LIMITS.sessionNameMaxCodePoints) {
      throw new WebFault("INVALID", "对话名称需要 1 到 80 个字。");
    }
    if (command.sessionId !== this.core.status().sessionId) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    await this.lock("admission", () => {
      if (command.sessionId !== this.core.status().sessionId) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      this.core.rename(trimmed);
    });
    this.publishRefresh();
    return this.state();
  }

  private lookup(
    sessionId: Id,
    requestId: Id,
    normalized: NormalizedPrompt,
  ): { kind: "replay"; receipt: ReceiptRecord["receipt"] } | { kind: "wait"; promise: ReceiptRecord["promise"] } | null {
    const existing = this.receipts.get(requestId);
    if (!existing) return null;
    if (existing.message !== normalized.message || existing.base !== normalized.base || !sameIds(existing.fileIds, normalized.fileIds)) {
      throw new WebFault("ID_CONFLICT", "这个请求编号已经用过。");
    }
    if (existing.received) return { kind: "replay", receipt: { ...existing.receipt, sessionId, replayed: true } };
    return { kind: "wait", promise: existing.promise };
  }

  private normalize(command: Extract<WebCommand, { type: "prompt" }>): NormalizedPrompt {
    const message = command.message.trim();
    if (message.length === 0 && command.fileIds.length === 0) throw new WebFault("INVALID", "请输入内容或添加文件。");
    if (command.fileIds.length > WEB_LIMITS.maxFilesPerPrompt) throw new WebFault("TOO_LARGE", "附件太多。");
    if (new Set(command.fileIds).size !== command.fileIds.length) throw new WebFault("INVALID", "附件不能重复。");
    if (Buffer.byteLength(message) > WEB_LIMITS.promptUtf8Bytes) throw new WebFault("TOO_LARGE", "这条消息太长。");
    return { message, base: command.base, fileIds: [...command.fileIds] };
  }

  private adopt(): void {
    const projected = this.core.recover();
    this.head = projected.head;
    this.rebuildReceipts(projected, this.core.status().sessionId);
    this.live = null;
    this.publishedKey = "";
  }

  private rebuildReceipts(projected: { runs: IndexedRun[] }, sessionId: string): void {
    this.receipts.clear();
    for (const run of projected.runs) {
      const receipt = { sessionId, runId: run.view.id, replayed: false };
      const deferred = defer<{ sessionId: Id; runId: Id; replayed: boolean }>();
      deferred.resolve({ ...receipt, replayed: true });
      this.receipts.set(run.view.id, {
        message: run.view.text.trim(),
        base: run.base,
        fileIds: run.view.inputs.map((file) => file.id),
        received: true,
        promise: deferred.promise,
        receipt,
      });
    }
  }

  private syncLive(ticket: Ticket): void {
    this.live = {
      id: ticket.runId,
      phase: this.phase,
      answer: this.answer,
      ...(this.activity ? { activity: this.activity } : {}),
      ...(this.failure ? { failure: this.failure } : {}),
      ...(this.endedAt ? { endedAt: this.endedAt } : {}),
    };
  }

  private publishRun(ticket: Ticket): void {
    if (!ticket.accepted || !this.live || this.live.id !== ticket.runId) return;
    // 普通流式帧只替换本轮的实时字段。交付文件和结束时才重新核对已保存的结果。
    if (ticket.committed) ticket.view = this.page().runs.find((run) => run.id === ticket.runId);
    if (!ticket.view) return;
    const { text, inputs, results, startedAt } = ticket.view;
    const run: RunView = { text, inputs, results, startedAt, ...this.live };
    const pending = this.pending ? cloneRequest(this.pending) : null;
    const key = JSON.stringify({ run, pending });
    if (key === this.publishedKey) return;
    this.publishedKey = key;
    this.seq += 1;
    this.fanout({
      type: "run",
      bootId: this.bootId,
      seq: this.seq,
      sessionId: ticket.sessionId,
      run,
      pending,
      ...(ticket.committed ? { usage: this.core.usage() } : {}),
    });
  }

  private publishRefresh(): void {
    this.seq += 1;
    this.fanout({ type: "refresh", bootId: this.bootId, seq: this.seq, sessionId: this.core.status().sessionId });
  }

  private page(): HistoryPage {
    return this.core.history(null, this.live);
  }

  private webSession(): WebSession {
    return { ...this.core.status(), head: this.head };
  }

  private async references(sessionId: Id): Promise<ReadonlySet<Id> | null> {
    const refs = await this.core.references(sessionId);
    if (!refs || sessionId !== this.core.status().sessionId) return refs;
    return new Set([...refs, ...this.pendingFileIds, ...this.openFileIds]);
  }

  private maybeSweep(): void {
    if (this.closing || this.occupied || this.switching || this.sweeping) return;
    if (this.lastSweepAt !== 0 && Date.now() - this.lastSweepAt < SWEEP_EVERY_MS) return;
    void this.runSweep();
  }

  private async runSweep(): Promise<void> {
    if (this.closing || this.sweeping) return;
    this.sweeping = true;
    try {
      await this.lock("files", () => this.files.sweep(Date.now(), (sessionId) => this.references(sessionId)));
      this.lastSweepAt = Date.now();
    } catch {
      this.lastSweepAt = 0;
    } finally {
      this.sweeping = false;
    }
  }

  private armBudget(ticket: Ticket): void {
    this.clearBudget();
    this.budgetStarted = Date.now();
    this.budgetTimer = arm(ticket.budgetMs, () => {
      if (this.ticket !== ticket || ticket.committed) return;
      this.hitLimit(ticket, "timeout");
    });
  }

  private pauseBudget(ticket: Ticket): void {
    if (!this.budgetTimer) return;
    ticket.budgetMs = Math.max(0, ticket.budgetMs - (Date.now() - this.budgetStarted));
    this.clearBudget();
    if (ticket.budgetMs === 0) this.hitLimit(ticket, "timeout");
  }

  private armInput(ticket: Ticket): void {
    this.clearInputTimer();
    this.inputTimer = arm(WEB_LIMITS.inputWaitMs, () => {
      if (this.ticket !== ticket || ticket.committed) return;
      this.hitLimit(ticket, "timeout");
    });
  }

  private clearBudget(): void {
    if (this.budgetTimer) clearTimeout(this.budgetTimer);
    this.budgetTimer = null;
  }

  private clearInputTimer(): void {
    if (this.inputTimer) clearTimeout(this.inputTimer);
    this.inputTimer = null;
  }

  private clearTimers(): void {
    this.clearBudget();
    this.clearInputTimer();
  }

  private fanout(frame: Exclude<WebFrame, { type: "ready" }>): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(frame);
      } catch {
        // 订阅者出错不取消正在执行的任务。
      }
    }
  }

  private async forwardSettings<C extends SettingsCommand>(command: C): Promise<SettingsData<C>> {
    try {
      return await this.settingsApi.call(command);
    } catch (error) {
      if (error instanceof WebFault) throw error;
      throw new WebFault("INTERNAL", "设置没有完成。");
    }
  }

  private lock<T>(slot: "admission" | "files", fn: () => Promise<T> | T): Promise<T> {
    const current = this.tails[slot];
    let release!: () => void;
    this.tails[slot] = new Promise<void>((resolve) => {
      release = resolve;
    });
    return current.then(fn).finally(release);
  }
}

function stoppedFault(ticket: Ticket): WebFault {
  if (ticket.stopRequested || ticket.controller.signal.aborted) {
    return new WebFault("INVALID", "发送在保存前已停止。");
  }
  return new WebFault("INTERNAL", "发送没有完成。");
}

function interruptedOutcome(): Outcome {
  return {
    phase: "interrupted",
    failure: { code: "INTERRUPTED", message: "任务已中断。", retryable: true },
  };
}

function storageOutcome(): Outcome {
  return {
    phase: "failed",
    failure: { code: "STORAGE", message: "结束状态没有写入。", retryable: false },
  };
}

function failedOutcome(code: "TIMEOUT" | "LIMIT" | "MODEL_ERROR", message: string): Outcome {
  return { phase: "failed", failure: { code, message, retryable: true } };
}

function countCodePoints(value: string): number {
  return Array.from(value).length;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function validateAnswer(pending: RequestUserInputRequest, response: RequestUserInputResponse): void {
  const seen = new Set<string>();
  for (const question of pending.questions) {
    if (!question.id || seen.has(question.id)) throw new WebFault("INVALID", "问题无效。");
    seen.add(question.id);
  }
  const answers = response.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new WebFault("INVALID", "回答无效。");
  for (const key of Object.keys(answers)) {
    if (!seen.has(key)) throw new WebFault("INVALID", "回答里有未知问题。");
    const value = answers[key];
    if (typeof value !== "string") throw new WebFault("INVALID", "回答无效。");
    if (countCodePoints(value) > WEB_LIMITS.answerCodePoints) throw new WebFault("TOO_LARGE", "回答太长。");
  }
  if (response.cancelled) return;
  for (const id of seen) {
    if (typeof answers[id] !== "string") throw new WebFault("INVALID", "还有问题没有回答。");
  }
}

function cloneRequest(request: RequestUserInputRequest): RequestUserInputRequest {
  return {
    id: request.id,
    ...(request.purpose ? { purpose: request.purpose } : {}),
    questions: request.questions.map((question) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      ...(question.options
        ? {
            options: question.options.map((option) => ({
              label: option.label,
              ...(option.description !== undefined ? { description: option.description } : {}),
            })),
          }
        : {}),
    })),
  };
}

function settingsSessionId(command: SettingsCommand): string | undefined {
  if (command.type === "save_preferences" || command.type === "set_model" || command.type === "set_thinking_level") {
    return command.sessionId;
  }
  return undefined;
}

function isSettingsWrite(type: SettingsCommand["type"]): boolean {
  return type === "set_api_key"
    || type === "remove_auth"
    || type === "set_custom_providers"
    || type === "save_preferences"
    || type === "set_model"
    || type === "set_thinking_level";
}

function defer<T>(): Deferred<T> {
  let settled = false;
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => {
      if (settled) return;
      settled = true;
      res(value);
    };
    reject = (error) => {
      if (settled) return;
      settled = true;
      rej(error);
    };
  });
  return { promise, resolve, reject };
}

function arm(ms: number, fn: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms);
  unref(timer);
  return timer;
}

function unref(timer: { unref?: () => void }): void {
  if (typeof timer.unref === "function") timer.unref();
}
