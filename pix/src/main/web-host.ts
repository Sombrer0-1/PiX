/**
 * 网页宿主：一次只跑一个请求，收据以落盘的用户消息为准。
 * 监听器由 SDK 等待，里面不能再等 agent 自己变成空闲。
 */
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type { Readable } from "node:stream";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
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
  type SessionRow,
  type SettingsCommand,
  type SettingsData,
  type WebCommand,
  type WebError,
  type WebFrame,
  type WebSession,
  type WebState,
} from "../shared/web-api.js";
import { MessageUpdateCoalescer } from "./message-update-coalescer.js";
import {
  WebFault,
  type CreateWebHostOptions,
  type OpenFile,
  type SettingsApi,
  type WebFiles,
  type WebHost,
  type WebSessionPort,
} from "./web-contracts.js";
import {
  WEB_END,
  WEB_START,
  RunAnswer,
  assistantText,
  branchFromEntries,
  fileIdsFromEntries,
  findFileOnBranch,
  firstUserSource,
  loadSessionDocument,
  projectBranch,
  repairModelMessages,
  sessionTitle,
  sliceHistory,
  sliceSessions,
  countCodePoints,
  type IndexedRun,
  type LiveRun,
} from "./web-history.js";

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
  token: number;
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

interface Outcome {
  phase: "completed" | "cancelled" | "failed" | "interrupted";
  failure?: WebError;
}

type Admission =
  | { kind: "replay"; receipt: { sessionId: Id; runId: Id; replayed: boolean } }
  | { kind: "wait"; promise: Promise<{ sessionId: Id; runId: Id; replayed: boolean }> }
  | { kind: "start"; ticket: Ticket };

export function createWebHost(options: CreateWebHostOptions): WebHost {
  return new Host(options);
}

class Host implements WebHost {
  private readonly bridge: WebSessionPort;
  private readonly files: WebFiles;
  private readonly settingsApi: SettingsApi;
  private readonly cwd: string;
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
  private board = new RunAnswer();
  private coalescer: MessageUpdateCoalescer | null = null;
  private unsubAgent: (() => void) | null = null;
  private unsubSession: (() => void) | null = null;
  private readonly offRequest: () => void;
  private readonly offDismiss: () => void;
  private publishedKey = "";
  private budgetStarted = 0;
  private budgetTimer: ReturnType<typeof setTimeout> | null = null;
  private inputTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private sweeping = false;
  private lastSweepAt = 0;

  constructor(options: CreateWebHostOptions) {
    this.bridge = options.bridge;
    this.files = options.files;
    this.settingsApi = options.settings;
    this.cwd = options.cwd;
    this.office = options.office;
    this.mock = options.mock;
    this.bootId = randomUUID();
    this.adopt();
    this.offRequest = this.bridge.onUserInputRequest((request) => this.onInput(request));
    this.offDismiss = this.bridge.onUserInputDismissed((dismissal) => this.onDismiss(dismissal));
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
        pending: this.pending ? cloneRequest(this.pending) : null,
        office: this.office,
        mock: this.mock,
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async sessions(before?: Id): Promise<SessionPage> {
    const listed = await this.bridge.listSessions(this.cwd);
    const rows: SessionRow[] = [];
    for (const info of listed) {
      rows.push({
        id: info.id,
        created: info.created,
        modified: info.modified,
        title: this.titleFor(info),
      });
    }
    return sliceSessions(rows, before);
  }

  history(sessionId: Id, before: Id): Promise<HistoryPage> {
    try {
      if (sessionId !== this.session().sessionManager.getSessionId()) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      const projected = projectBranch(this.session().sessionManager.getBranch(), this.live);
      return Promise.resolve(sliceHistory(projected.runs.map((run) => run.view), before));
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
      if (bound && bound !== this.session().sessionManager.getSessionId()) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      const data = await this.forwardSettings(command);
      this.publishRefresh();
      return data;
    });
  }

  async upload(sessionId: Id, name: string, body: Readable, signal: AbortSignal): Promise<FileRef> {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    return this.lock("admission", async () => {
      if (sessionId !== this.session().sessionManager.getSessionId()) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      return this.lock("files", () => this.files.receive(sessionId, name, body, signal));
    });
  }

  async download(sessionId: Id, fileId: Id): Promise<OpenFile> {
    if (this.closing) throw new WebFault("UNAVAILABLE", "服务正在关闭。", true);
    const session = this.session();
    if (sessionId !== session.sessionManager.getSessionId()) throw new WebFault("NOT_FOUND", "没有这个文件。");
    const file = findFileOnBranch(session.sessionManager.getBranch(), fileId);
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
      this.bridge.markAppShuttingDown();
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
    this.offRequest();
    this.offDismiss();
    this.detach();
    this.clearTimers();
    await this.bridge.dispose();
  }

  private async prompt(command: Extract<WebCommand, { type: "prompt" }>): Promise<{ sessionId: Id; runId: Id; replayed: boolean }> {
    if (command.sessionId !== this.session().sessionManager.getSessionId()) {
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
    const session = this.session();
    if (sessionId !== session.sessionManager.getSessionId()) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    const existing = this.lookup(sessionId, requestId, normalized);
    if (existing) return existing;
    const bytes = this.fileBytes(session);
    if (bytes <= WEB_LIMITS.sessionHardBytes) {
      try {
        this.backfillOpen();
      } catch (error) {
        if (error instanceof WebFault) throw error;
        throw new WebFault("STORAGE", "结束状态没有写入。");
      }
    }
    if (bytes > WEB_LIMITS.sessionHardBytes) {
      throw new WebFault("STORAGE", "对话文件超过 32 MiB，请管理员离线处理。");
    }
    if (bytes >= WEB_LIMITS.sessionSoftBytes) {
      throw new WebFault("TOO_LARGE", "这个对话已经很大，请新建对话后再发送。");
    }
    if (normalized.base !== this.head) throw new WebFault("STALE_HEAD", "对话已更新，请先同步再发送。", true);
    if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
    if (!this.modelReady(session)) throw new WebFault("MODEL_REQUIRED", "请先配置模型。", true);
    return { kind: "start", ticket: this.begin(sessionId, requestId, normalized) };
  }

  private begin(sessionId: Id, requestId: Id, normalized: NormalizedPrompt): Ticket {
    const deferred = defer<{ sessionId: Id; runId: Id; replayed: boolean }>();
    const ticket: Ticket = {
      ...normalized,
      token: this.ticket ? this.ticket.token + 1 : 1,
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
    this.board = new RunAnswer();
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
    let session: AgentSession;
    try {
      session = this.session();
      this.armBudget(ticket);
    } catch (error) {
      this.failEarly(ticket, error);
      if (this.ticket === ticket) this.occupied = false;
      return;
    }
    try {
      const prepared = await this.lock("files", () =>
        this.files.prepare(ticket.sessionId, ticket.message, ticket.fileIds, ticket.controller.signal),
      );
      if (ticket.controller.signal.aborted || ticket.stopRequested) {
        throw new WebFault("INVALID", "发送在保存前已停止。");
      }
      this.restore(session);
      this.attach(ticket, session);
      await this.bridge.promptWeb(prepared, ticket.controller.signal, () => {
        if (ticket.controller.signal.aborted || ticket.stopRequested || this.closing) {
          throw new Error("aborted");
        }
        session.sessionManager.appendCustomEntry(WEB_START, {
          v: 1,
          runId: ticket.runId,
          base: ticket.base,
          inputs: prepared.inputs,
        });
        this.pendingFileIds.clear();
      });
      if (!this.recover(ticket, session)) {
        this.failEarly(ticket, new WebFault("INTERNAL", "发送没有完成。"));
        return;
      }
      this.coalescer?.flush();
      await session.agent.waitForIdle();
      this.commit(ticket, session, this.decide(ticket, this.natural(session, ticket.runId)));
    } catch (error) {
      if (!this.recover(ticket, session)) {
        this.failEarly(ticket, error);
        return;
      }
      this.commit(ticket, session, this.decide(ticket, interruptedOutcome()));
    } finally {
      if (this.ticket === ticket) {
        this.detach();
        this.occupied = false;
        this.clearTimers();
        this.pendingFileIds.clear();
      }
    }
  }

  private recover(ticket: Ticket, session: AgentSession): boolean {
    this.tryAccept(ticket, session);
    return ticket.accepted;
  }

  private tryAccept(ticket: Ticket, session: AgentSession): void {
    if (ticket.accepted || ticket.committed || this.ticket !== ticket) return;
    if (!session.sessionManager.isFlushed()) return;
    const run = projectBranch(session.sessionManager.getBranch()).runs.find((item) => item.view.id === ticket.runId);
    if (!run) return;
    ticket.accepted = true;
    ticket.view = run.view;
    const record = this.receipts.get(ticket.runId);
    if (record) record.received = true;
    this.head = ticket.runId;
    this.phase = "running";
    this.activity = "正在写作";
    if (!session.sessionManager.getSessionName()) {
      try {
        session.sessionManager.appendSessionInfo(sessionTitle(undefined, run.view.text, run.view.inputs[0]?.name));
      } catch {
        // 自动标题写失败时仍接收这条已经落盘的用户消息。
      }
    }
    this.syncLive(ticket);
    this.publishRun(ticket);
    ticket.deferred.resolve({ sessionId: ticket.sessionId, runId: ticket.runId, replayed: false });
  }

  private failEarly(ticket: Ticket, error: unknown): void {
    if (ticket.settled) return;
    ticket.settled = true;
    this.receipts.delete(ticket.runId);
    if (this.ticket === ticket && ticket.stopRequested) this.phase = "cancelled";
    ticket.deferred.reject(error instanceof WebFault ? error : stoppedFault(ticket));
  }

  private commit(ticket: Ticket, session: AgentSession, outcome: Outcome): void {
    if (ticket.committed || !ticket.accepted) return;
    ticket.committed = true;
    ticket.settled = true;
    this.coalescer?.flush();
    let finalOutcome = outcome;
    try {
      this.writeEnd(session, ticket.runId, finalOutcome);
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
      answer: this.board.value(),
      endedAt: this.endedAt,
      ...(finalOutcome.failure ? { failure: finalOutcome.failure } : {}),
    };
    this.clearTimers();
    this.publishRun(ticket);
    this.occupied = false;
    this.maybeSweep();
  }

  private writeEnd(session: AgentSession, runId: string, outcome: Outcome): void {
    if (hasEnd(session.sessionManager.getBranch(), runId)) return;
    const data: { v: 1; runId: string; phase: Outcome["phase"]; failure?: WebError } = {
      v: 1,
      runId,
      phase: outcome.phase,
    };
    if (outcome.failure && outcome.phase !== "completed" && outcome.phase !== "cancelled") data.failure = outcome.failure;
    session.sessionManager.appendCustomEntry(WEB_END, data);
  }

  private decide(ticket: Ticket, natural: Outcome): Outcome {
    if (this.closing && this.ticket === ticket) return interruptedOutcome();
    if (ticket.limitKind === "timeout") return failedOutcome("TIMEOUT", "已超过时间上限。");
    if (ticket.limitKind === "turns") return failedOutcome("LIMIT", "已达到回合上限。");
    if (ticket.stopRequested) return { phase: "cancelled" };
    return natural;
  }

  private natural(session: AgentSession, runId: string): Outcome {
    let inside = false;
    let stopReason: string | undefined;
    const pending = new Set<string>();
    for (const entry of session.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === WEB_START) {
        const data = entry.data as { runId?: unknown } | undefined;
        inside = data?.runId === runId;
        continue;
      }
      if (entry.type === "custom" && entry.customType === WEB_END) {
        if (inside) break;
        continue;
      }
      if (!inside || entry.type !== "message") continue;
      if (entry.message.role === "assistant") {
        stopReason = entry.message.stopReason;
        pending.clear();
        for (const block of entry.message.content) {
          if (block.type === "toolCall") pending.add(block.id);
        }
      } else if (entry.message.role === "toolResult") {
        pending.delete(entry.message.toolCallId);
      }
    }
    if (pending.size > 0) return interruptedOutcome();
    if (stopReason === "length") return failedOutcome("LIMIT", "回复长度达到上限。");
    if (stopReason === "error") return failedOutcome("MODEL_ERROR", "模型没有完成这次回复。");
    if (stopReason === "aborted") return interruptedOutcome();
    return { phase: "completed" };
  }

  private attach(ticket: Ticket, session: AgentSession): void {
    this.detach();
    this.coalescer = new MessageUpdateCoalescer((event) => this.onCoalesced(ticket, event), WEB_LIMITS.coalesceMs);
    this.unsubAgent = session.agent.subscribe((event) => {
      if (this.ticket !== ticket || ticket.committed) return;
      if (event.type === "message_end" && event.message.role === "user") this.tryAccept(ticket, session);
      if (event.type === "agent_end") {
        this.coalescer?.flush();
        return;
      }
      this.coalescer?.push(event);
    });
    this.unsubSession = session.subscribe((event) => {
      if (this.ticket !== ticket || ticket.committed) return;
      if (
        event.type === "compaction_start"
        || event.type === "compaction_end"
        || event.type === "auto_retry_start"
        || event.type === "auto_retry_end"
        || event.type === "api_error"
      ) {
        this.coalescer?.push(event);
      }
    });
  }

  private onCoalesced(ticket: Ticket, event: AgentSessionEvent): void {
    if (this.ticket !== ticket || ticket.committed) return;
    this.captureText(event);
    if (!ticket.stopRequested && !this.closing) this.capturePhase(ticket, event);
    if (!ticket.accepted) return;
    if (event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName === "publish_file") {
      ticket.view = this.page().runs.find((run) => run.id === ticket.runId);
    }
    this.syncLive(ticket);
    this.publishRun(ticket);
  }

  private captureText(event: AgentSessionEvent): void {
    if (event.type === "message_start" && event.message.role === "assistant") {
      this.board.startMessage();
      return;
    }
    if ((event.type === "message_update" || event.type === "message_end") && event.message.role === "assistant") {
      this.board.snapshot(assistantText(event.message));
    }
  }

  private capturePhase(ticket: Ticket, event: AgentSessionEvent): void {
    if (event.type === "turn_start") {
      this.turns += 1;
      if (this.turns > WEB_LIMITS.maxModelTurns) this.hitLimit(ticket, "turns");
      return;
    }
    if (event.type === "auto_retry_start") {
      this.phase = "retrying";
      this.activity = "正在重试";
      this.board.replacePendingAttempt();
      return;
    }
    if (event.type === "auto_retry_end") {
      if (!event.success) this.board.cancelReplace();
      this.phase = "running";
      this.activity = "正在写作";
      return;
    }
    if (event.type === "compaction_start") {
      this.phase = "compacting";
      this.activity = "正在整理上下文";
      return;
    }
    if (event.type === "compaction_end") {
      this.phase = "running";
      this.activity = "正在写作";
      this.restore(this.session());
      return;
    }
    if (event.type === "tool_execution_start" && this.phase === "running") {
      switch (event.toolName) {
        case "read": this.activity = "正在阅读材料"; break;
        case "ls":
        case "grep":
        case "find": this.activity = "正在查找资料"; break;
        case "edit":
        case "write": this.activity = "正在修改文件"; break;
        case "publish_file": this.activity = "正在准备下载文件"; break;
        default: this.activity = "正在处理材料";
      }
      return;
    }
    if (event.type === "tool_execution_end" && this.phase === "running") {
      this.activity = "正在写作";
    }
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
    void this.bridge.abort().then(() => undefined, () => undefined);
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
    this.activity = "正在写作";
    this.armBudget(ticket);
    this.syncLive(ticket);
    this.publishRun(ticket);
  }

  private respond(command: Extract<WebCommand, { type: "respond_user_input" }>): null {
    if (command.sessionId !== this.session().sessionManager.getSessionId()) {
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
    if (!this.bridge.respondUserInput(command.response)) {
      this.inputSettled = false;
      throw new WebFault("STALE_INPUT", "这个问题已经过期。");
    }
    if (ticket.stopRequested) return null;
    this.pending = null;
    this.clearInputTimer();
    this.phase = "running";
    this.activity = "正在写作";
    this.armBudget(ticket);
    this.syncLive(ticket);
    this.publishRun(ticket);
    return null;
  }

  private abort(command: Extract<WebCommand, { type: "abort" }>): { phase: RunPhase } {
    if (command.sessionId !== this.session().sessionManager.getSessionId()) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    const ticket = this.ticket;
    if (ticket && ticket.runId === command.runId) {
      if (ticket.committed || ticket.stopRequested) return { phase: this.phase };
      this.requestStop();
      return { phase: "stopping" };
    }
    const historical = projectBranch(this.session().sessionManager.getBranch()).runs.find((run) => run.view.id === command.runId);
    if (!historical) throw new WebFault("NOT_FOUND", "没有这个任务。");
    return { phase: historical.view.phase };
  }

  private async newSession(command: Extract<WebCommand, { type: "new_session" }>): Promise<WebState> {
    if (command.sessionId !== this.session().sessionManager.getSessionId()) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
    if (this.head === null) return this.state();
    await this.lock("admission", async () => {
      if (command.sessionId !== this.session().sessionManager.getSessionId()) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      if (this.head === null) return;
      this.switching = true;
      try {
        await this.lock("files", async () => {
          await this.bridge.openWebSession(null);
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
    if (command.sessionId !== this.session().sessionManager.getSessionId()) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    if (command.targetId === this.session().sessionManager.getSessionId()) return this.state();
    if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
    await this.lock("admission", async () => {
      const session = this.session();
      if (command.sessionId !== session.sessionManager.getSessionId()) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (command.targetId === session.sessionManager.getSessionId()) return;
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      const listed = await this.bridge.listSessions(this.cwd);
      const target = listed.find((item) => item.id === command.targetId);
      if (!target) throw new WebFault("NOT_FOUND", "没有这个对话。");
      const document = loadSessionDocument(target.path);
      branchFromEntries(document.entries);
      this.switching = true;
      try {
        await this.lock("files", async () => {
          try {
            await this.bridge.openWebSession(command.targetId);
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
    if (command.sessionId !== this.session().sessionManager.getSessionId()) {
      throw new WebFault("STALE_SESSION", "对话已经切换。", true);
    }
    await this.lock("admission", () => {
      if (command.sessionId !== this.session().sessionManager.getSessionId()) {
        throw new WebFault("STALE_SESSION", "对话已经切换。", true);
      }
      if (this.occupied || this.switching) throw new WebFault("BUSY", "上一条还在处理。", true);
      const session = this.session();
      if (!session.sessionManager.isFlushed()) throw new WebFault("INVALID", "对话还没有保存。");
      session.sessionManager.appendSessionInfo(trimmed);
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
    const session = this.session();
    this.restore(session);
    this.backfillOpen();
    const projected = projectBranch(session.sessionManager.getBranch());
    this.head = projected.head;
    this.rebuildReceipts(projected, session.sessionManager.getSessionId());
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

  private backfillOpen(): void {
    const session = this.session();
    const open = projectBranch(session.sessionManager.getBranch()).runs.filter((run) => run.view.phase === "interrupted" && !run.view.endedAt);
    for (const run of open) {
      if (this.ticket && this.ticket.runId === run.view.id && this.ticket.accepted && !this.ticket.committed) continue;
      this.writeEnd(session, run.view.id, interruptedOutcome());
    }
  }

  private restore(session: AgentSession): void {
    const next = repairModelMessages(session.agent.state.messages);
    if (next !== session.agent.state.messages) session.agent.state.messages = next;
  }

  private syncLive(ticket: Ticket): void {
    this.live = {
      id: ticket.runId,
      phase: this.phase,
      answer: this.board.value(),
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
    });
  }

  private publishRefresh(): void {
    this.page();
    this.seq += 1;
    this.fanout({ type: "refresh", bootId: this.bootId, seq: this.seq, sessionId: this.session().sessionManager.getSessionId() });
  }

  private page(): HistoryPage {
    const projected = projectBranch(this.session().sessionManager.getBranch(), this.live);
    return sliceHistory(projected.runs.map((run) => run.view), null);
  }

  private webSession(): WebSession {
    const session = this.session();
    const ready = this.modelReady(session);
    const acpEnabled = session.sessionManager.getAcp();
    const value: WebSession = {
      sessionId: session.sessionManager.getSessionId(),
      thinkingLevel: session.thinkingLevel,
      executionMode: session.settingsManager.getExecutionMode(),
      modelReady: ready,
      head: this.head,
    };
    const name = session.sessionManager.getSessionName();
    if (name) value.sessionName = name;
    if (ready && session.model) value.model = { provider: session.model.provider, id: session.model.id };
    if (acpEnabled) value.acp = { enabled: true, locked: session.isAcpLocked() };
    return value;
  }

  private titleFor(info: { id: string; path: string; name?: string }): string {
    if (info.id === this.session().sessionManager.getSessionId()) {
      const session = this.session();
      const source = firstUserSource(session.sessionManager.getBranch());
      return sessionTitle(session.sessionManager.getSessionName(), source?.text, source?.attachmentName);
    }
    if (info.name?.trim()) return sessionTitle(info.name, undefined, undefined);
    try {
      const document = loadSessionDocument(info.path);
      const source = firstUserSource(branchFromEntries(document.entries));
      return sessionTitle(undefined, source?.text, source?.attachmentName);
    } catch {
      return "请管理员离线处理";
    }
  }

  private async references(sessionId: Id): Promise<ReadonlySet<Id> | null> {
    try {
      const current = this.session();
      if (sessionId === current.sessionManager.getSessionId()) {
        const ids = fileIdsFromEntries(current.sessionManager.getEntries());
        for (const id of this.pendingFileIds) ids.add(id);
        for (const id of this.openFileIds) ids.add(id);
        return ids;
      }
      const listed = await this.bridge.listSessions(this.cwd);
      const info = listed.find((item) => item.id === sessionId);
      if (!info) return null;
      return fileIdsFromEntries(loadSessionDocument(info.path).entries);
    } catch {
      return null;
    }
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

  private session(): AgentSession {
    try {
      return this.bridge.currentSession();
    } catch {
      throw new WebFault("UNAVAILABLE", "对话还没有就绪。", true);
    }
  }

  private modelReady(session: AgentSession): boolean {
    const model = session.model;
    if (!model) return false;
    const registered = session.modelRegistry.find(model.provider, model.id);
    return !!registered && session.modelRegistry.hasConfiguredAuth(registered);
  }

  private fileBytes(session: AgentSession): number {
    const file = session.sessionManager.getSessionFile();
    if (!file) return 0;
    try {
      const stat = lstatSync(file);
      return stat.isFile() ? stat.size : 0;
    } catch {
      return 0;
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

  private detach(): void {
    this.unsubAgent?.();
    this.unsubSession?.();
    this.unsubAgent = null;
    this.unsubSession = null;
    this.coalescer?.dispose();
    this.coalescer = null;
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

function hasEnd(branch: ReturnType<AgentSession["sessionManager"]["getBranch"]>, runId: string): boolean {
  return branch.some((entry) => {
    if (entry.type !== "custom" || entry.customType !== WEB_END) return false;
    const data = entry.data as { runId?: unknown } | undefined;
    return data?.runId === runId;
  });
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
