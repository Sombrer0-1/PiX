/**
 * Pi adapter. Session files, model registry and SDK events never cross the AgentCore port.
 * The driver is supplied at bootstrap so a core can run with no HTTP server.
 */
import { lstatSync } from "node:fs";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { OperationFault } from "../shared/fault.js";
import {
  WEB_LIMITS, type FileRef, type Id, type RequestUserInputRequest, type RequestUserInputResponse,
  type SessionPage, type SessionUsage, type WebError,
} from "../shared/protocol.js";
import type {
  AgentCore, AgentEvent, AgentRequest, AgentStatus, LiveRun, Outcome, PreparedInput,
} from "./port.js";
import {
  WEB_END, WEB_START, RunAnswer, assistantText, branchFromEntries, fileIdsFromEntries,
  findFileOnBranch, firstUserSource, loadSessionDocument, projectBranch, repairModelMessages,
  sessionTitle, sliceHistory, sliceSessions,
} from "./history.js";
import { MessageUpdateCoalescer } from "./message-update-coalescer.js";

// Private to the Pi adapter. Only this side can borrow an SDK session.
interface PiDriver {
  currentSession(): AgentSession;
  getSessionStats(): SessionUsage;
  listSessions(cwd: string): Promise<Array<{ id: Id; path: string; name?: string; created: string; modified: string }>>;
  openWebSession(target: Id | null): Promise<void>;
  promptWeb(input: PreparedInput, signal: AbortSignal, beforeRun: () => void): Promise<void>;
  respondUserInput(response: RequestUserInputResponse): boolean;
  onUserInputRequest(fn: (request: RequestUserInputRequest) => void): () => void;
  onUserInputDismissed(fn: (dismissal: { id: string }) => void): () => void;
  abort(): Promise<void>;
  markAppShuttingDown(): void;
  dispose(): Promise<void>;
}

export function createPiAgent(bridge: PiDriver, cwd: string): AgentCore {
  return new PiAgent(bridge, cwd);
}

class PiAgent implements AgentCore {
  private running = false;

  constructor(private readonly bridge: PiDriver, private readonly cwd: string) {}

  private session(): AgentSession {
    try {
      return this.bridge.currentSession();
    } catch {
      throw new OperationFault("UNAVAILABLE", "对话还没有就绪。", true);
    }
  }

  private modelReady(session: AgentSession): boolean {
    const model = session.model;
    if (!model) return false;
    const registered = session.modelRegistry.find(model.provider, model.id);
    return !!registered && session.modelRegistry.hasConfiguredAuth(registered);
  }

  status(): AgentStatus {
    const session = this.session();
    const ready = this.modelReady(session);
    const acpEnabled = session.sessionManager.getAcp();
    const value: AgentStatus = {
      sessionId: session.sessionManager.getSessionId(),
      thinkingLevel: session.thinkingLevel,
      executionMode: session.settingsManager.getExecutionMode(),
      modelReady: ready,
    };
    const name = session.sessionManager.getSessionName();
    if (name) value.sessionName = name;
    if (ready && session.model) value.model = { provider: session.model.provider, id: session.model.id };
    if (acpEnabled) value.acp = { enabled: true, locked: session.isAcpLocked() };
    return value;
  }

  usage(): SessionUsage {
    // The SDK result also contains the physical session file. Project only public totals.
    const { tokens, cost, contextUsage } = this.bridge.getSessionStats();
    return { tokens, cost, contextUsage };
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

  async sessions(before?: Id): Promise<SessionPage> {
    const listed = await this.bridge.listSessions(this.cwd);
    return sliceSessions(listed.map(({ id, path, name, created, modified }) => ({
      id, created, modified, title: this.titleFor({ id, path, name }),
    })), before);
  }

  async open(target: Id | null): Promise<void> {
    this.requireIdle();
    if (target !== null) {
      const listed = await this.bridge.listSessions(this.cwd);
      const info = listed.find((row) => row.id === target);
      if (!info) throw new OperationFault("NOT_FOUND", "没有这个对话。");
      branchFromEntries(loadSessionDocument(info.path).entries);
    }
    await this.bridge.openWebSession(target);
  }

  rename(name: string): void {
    this.requireIdle();
    const manager = this.session().sessionManager;
    if (!manager.isFlushed()) throw new OperationFault("INVALID", "对话还没有保存。");
    manager.appendSessionInfo(name);
  }

  history(before: Id | null, live: LiveRun | null) {
    const projected = projectBranch(this.session().sessionManager.getBranch(), live);
    return sliceHistory(projected.runs.map((run) => run.view), before);
  }

  phaseOf(id: Id) {
    return projectBranch(this.session().sessionManager.getBranch()).runs.find((run) => run.view.id === id)?.view.phase;
  }

  file(id: Id): FileRef | null {
    return findFileOnBranch(this.session().sessionManager.getBranch(), id);
  }

  async references(sessionId: Id): Promise<ReadonlySet<Id> | null> {
    try {
      const current = this.session();
      if (sessionId === current.sessionManager.getSessionId()) {
        return fileIdsFromEntries(current.sessionManager.getEntries());
      }
      const listed = await this.bridge.listSessions(this.cwd);
      const info = listed.find((item) => item.id === sessionId);
      if (!info) return null;
      return fileIdsFromEntries(loadSessionDocument(info.path).entries);
    } catch {
      return null;
    }
  }

  private requireIdle(): void {
    if (this.running) throw new OperationFault("BUSY", "上一条还在处理。", true);
  }

  checkWritable(): void {
    this.requireIdle();
    const file = this.session().sessionManager.getSessionFile();
    if (!file) return;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    const bytes = stat?.size ?? 0;
    if (bytes > WEB_LIMITS.sessionHardBytes) {
      throw new OperationFault("STORAGE", "对话文件超过 32 MiB，请管理员离线处理。");
    }
    if (bytes >= WEB_LIMITS.sessionSoftBytes) {
      throw new OperationFault("TOO_LARGE", "这个对话已经很大，请新建对话后再发送。");
    }
    this.backfill();
  }

  recover() {
    this.requireIdle();
    const session = this.session();
    this.restore(session);
    this.backfill();
    return projectBranch(session.sessionManager.getBranch());
  }

  private backfill(): void {
    const session = this.session();
    for (const { view } of projectBranch(session.sessionManager.getBranch()).runs) {
      if (view.phase !== "interrupted" || view.endedAt) continue;
      try {
        this.finish(view.id, interruptedOutcome());
      } catch {
        throw new OperationFault("STORAGE", "结束状态没有写入。");
      }
    }
  }

  private restore(session: AgentSession): void {
    const next = repairModelMessages(session.agent.state.messages);
    if (next !== session.agent.state.messages) session.agent.state.messages = next;
  }

  async execute(request: AgentRequest, signal: AbortSignal, emit: (event: AgentEvent) => void): Promise<Outcome> {
    this.requireIdle();
    const session = this.session();
    const manager = session.sessionManager;
    if (request.sessionId !== manager.getSessionId()) throw new OperationFault("STALE_SESSION", "对话已经切换。", true);
    signal.throwIfAborted();
    this.restore(session);
    const board = new RunAnswer();
    let accepted = false;
    let connected = true;
    const accept = () => {
      if (accepted || !manager.isFlushed()) return;
      const run = projectBranch(manager.getBranch()).runs.find((item) => item.view.id === request.runId);
      if (!run) return;
      accepted = true;
      if (!manager.getSessionName()) {
        try {
          manager.appendSessionInfo(sessionTitle(undefined, run.view.text, run.view.inputs[0]?.name));
        } catch {
          // The user message is already durable. A missing automatic title cannot revoke the receipt.
        }
      }
      const { id, text, inputs, results, startedAt } = run.view;
      emit({ type: "accepted", view: { id, text, inputs, results, startedAt, phase: "running", answer: board.value() } });
    };
    const updates = new MessageUpdateCoalescer((event) => {
      if (connected) this.translate(event, board, session, request.runId, emit);
    }, WEB_LIMITS.coalesceMs);
    const unsubscribe: Array<() => void> = [];
    this.running = true;
    try {
      unsubscribe.push(this.bridge.onUserInputRequest((question) => {
        if (connected) emit({ type: "question", request: question });
      }));
      unsubscribe.push(this.bridge.onUserInputDismissed(({ id }) => {
        if (connected) emit({ type: "dismissed", id });
      }));
      unsubscribe.push(session.agent.subscribe((event) => {
        if (!connected) return;
        if (event.type === "message_end" && event.message.role === "user") accept();
        if (event.type === "agent_end") updates.flush();
        else updates.push(event);
      }));
      unsubscribe.push(session.subscribe((event) => {
        if (!connected) return;
        if (event.type === "compaction_start" || event.type === "compaction_end" ||
            event.type === "auto_retry_start" || event.type === "auto_retry_end") updates.push(event);
      }));
      await this.bridge.promptWeb(request.input, signal, () => {
        signal.throwIfAborted();
        manager.appendCustomEntry(WEB_START, {
          v: 1, runId: request.runId, base: request.base, inputs: request.input.inputs,
        });
      });
      accept();
      updates.flush();
      await session.agent.waitForIdle();
      return this.natural(session, request.runId);
    } finally {
      connected = false;
      for (const off of unsubscribe.reverse()) off();
      updates.dispose();
      this.running = false;
    }
  }

  private translate(
    event: AgentSessionEvent, board: RunAnswer, session: AgentSession, runId: Id, emit: (event: AgentEvent) => void,
  ): void {
    switch (event.type) {
      case "message_start":
        if (event.message.role === "assistant") {
          board.startMessage();
          emit({ type: "answer", text: board.value() });
        }
        break;
      case "message_update":
      case "message_end":
        if (event.message.role === "assistant") {
          board.snapshot(assistantText(event.message));
          emit({ type: "answer", text: board.value() });
        } else if (event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName === "publish_file") {
          const saved = projectBranch(session.sessionManager.getBranch()).runs.find(({ view }) => view.id === runId);
          if (saved) emit({ type: "published", results: saved.view.results });
        }
        break;
      case "turn_start": emit({ type: "turn" }); break;
      case "tool_execution_start": emit({ type: "tool", name: event.toolName }); break;
      case "tool_execution_end": emit({ type: "tool", name: null }); break;
      case "auto_retry_start":
        board.replacePendingAttempt();
        emit({ type: "phase", phase: "retrying" });
        break;
      case "auto_retry_end":
        if (!event.success) board.cancelReplace();
        emit({ type: "phase", phase: "running" });
        break;
      case "compaction_start": emit({ type: "phase", phase: "compacting" }); break;
      case "compaction_end":
        this.restore(session);
        emit({ type: "phase", phase: "running" });
        break;
    }
  }

  respond(response: RequestUserInputResponse): boolean {
    return this.bridge.respondUserInput(response);
  }

  abort(): Promise<void> {
    return this.bridge.abort();
  }

  markShuttingDown(): void {
    this.bridge.markAppShuttingDown();
  }

  close(): Promise<void> {
    return this.bridge.dispose();
  }

  finish(runId: Id, outcome: Outcome): void {
    const session = this.session();
    if (hasEnd(session.sessionManager.getBranch(), runId)) return;
    const data: { v: 1; runId: string; phase: Outcome["phase"]; failure?: WebError } = {
      v: 1,
      runId,
      phase: outcome.phase,
    };
    if (outcome.failure && outcome.phase !== "completed" && outcome.phase !== "cancelled") data.failure = outcome.failure;
    session.sessionManager.appendCustomEntry(WEB_END, data);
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
}

function interruptedOutcome(): Outcome {
  return {
    phase: "interrupted",
    failure: { code: "INTERRUPTED", message: "任务已中断。", retryable: true },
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
