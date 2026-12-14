/**
 * 运行：node --import tsx --test src/main/__tests__/web-host.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeSync, openSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { WEB_LIMITS, type FileRef, type Id, type SettingsCommand, type SettingsData, type WebFrame } from "../../shared/web-api.js";
import type { SessionInfo } from "../../shared/types.js";
import { createPiAgent } from "../../agent/pi-agent.js";
import { createWebHost } from "../../service/web-host.js";
import { WebFault, type PreparedInput, type WebHost } from "../web-contracts.js";

const root = mkdtempSync(join(tmpdir(), "pix-web-host-"));
const hosts: WebHost[] = [];

after(async () => {
  await Promise.all(hosts.map((host) => host.close().catch(() => undefined)));
  rmSync(root, { recursive: true, force: true });
});

interface AgentListener {
  (event: { type: string; message?: { role?: string; content?: unknown; stopReason?: string }; messages?: unknown[] }, signal: AbortSignal): Promise<void> | void;
}

class Harness {
  readonly cwd: string;
  readonly dir: string;
  manager: SessionManager;
  promptCalls = 0;
  openCalls = 0;
  abortCalls = 0;
  disposeCalls = 0;
  shutdowns = 0;
  prepareCalls = 0;
  openFileCalls = 0;
  sweepCount = 0;
  lastRefs: ReadonlySet<string> | null = null;
  missingRefs: ReadonlySet<string> | null = null;
  ready = true;
  registered = true;
  blockPrepare = false;
  holdIdle = false;
  subscribedAtPrompt = false;
  emitting = false;
  settingsCalls: SettingsCommand[] = [];
  listOverride: SessionInfo[] | null = null;
  releasePrompt: (() => void) | null = null;
  releasePrepare: (() => void) | null = null;
  inputName = "材料.txt";
  completedPrompts = 0;
  readonly agentListeners: AgentListener[] = [];
  private readonly sessionListeners: Array<(event: AgentSessionEvent) => void> = [];
  readonly idleSeen = defer();
  private idleHold = defer<void>();
  private userMessage: (UserMessage & { displayText: string }) | null = null;
  onRequest: ((request: { id: string; questions: { id: string; header: string; question: string }[] }) => void) | null = null;
  respondImpl: (response: { id: string }) => boolean = () => true;

  constructor(name: string) {
    this.cwd = join(root, name, "cwd");
    this.dir = join(root, name, "sessions");
    this.manager = SessionManager.create(this.cwd, this.dir);
  }

  async promptWeb(
    input: PreparedInput,
    signal: AbortSignal,
    beforeRun: () => void,
  ): Promise<void> {
    this.promptCalls += 1;
    this.subscribedAtPrompt = this.agentListeners.length > 0;
    try {
      beforeRun();
      this.userMessage = {
        role: "user",
        content: [{ type: "text", text: `MODEL:${input.text}` }],
        displayText: input.displayText,
        timestamp: Date.now(),
      };
      this.manager.appendMessage(this.userMessage);
      await this.emitAgent({ type: "message_end", message: this.userMessage });
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new Error("aborted"));
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        this.releasePrompt = () => {
          signal.removeEventListener("abort", abort);
          resolve();
        };
      });
      this.manager.appendMessage(assistant("写完了"));
    } finally {
      this.completedPrompts += 1;
    }
  }

  async emitAgent(event: Parameters<AgentListener>[0]): Promise<void> {
    this.emitting = true;
    try {
      for (const listener of [...this.agentListeners]) await listener(event, new AbortController().signal);
    } finally {
      this.emitting = false;
    }
  }

  emitSession(event: AgentSessionEvent): void {
    for (const listener of [...this.sessionListeners]) listener(event);
  }

  release(): void {
    this.releasePrompt?.();
    this.releasePrompt = null;
  }

  releaseIdle(): void {
    this.idleHold.resolve();
    this.idleHold = defer<void>();
  }

  async untilPrompts(count: number): Promise<void> {
    await until(() => this.promptCalls >= count);
  }

  async settle(): Promise<void> {
    const target = this.promptCalls;
    this.release();
    await until(() => this.completedPrompts >= target);
    for (let index = 0; index < 30; index += 1) await Promise.resolve();
  }

  host(): WebHost {
    const harness = this;
    const session = {
      get agent() {
        return {
          state: harness.agentState,
          subscribe: (listener: AgentListener) => {
            harness.agentListeners.push(listener);
            return () => {
              const index = harness.agentListeners.indexOf(listener);
              if (index >= 0) harness.agentListeners.splice(index, 1);
            };
          },
          waitForIdle: () => {
            if (harness.emitting) return new Promise<void>(() => undefined);
            if (!harness.holdIdle) return Promise.resolve();
            harness.idleSeen.resolve();
            return harness.idleHold.promise;
          },
        };
      },
      get sessionManager() {
        return harness.manager;
      },
      get model() {
        return harness.ready ? { provider: "pix-mock", id: "local-echo", name: "echo", api: "openai-completions" as const, baseUrl: "", reasoning: false, input: ["text" as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 1000 } : undefined;
      },
      thinkingLevel: "off" as const,
      modelRegistry: {
        find: () => harness.registered ? session.model : undefined,
        hasConfiguredAuth: () => harness.ready,
      },
      settingsManager: { getExecutionMode: () => "approval" as const },
      isAcpLocked: () => false,
      subscribe: (listener: (event: AgentSessionEvent) => void) => {
        harness.sessionListeners.push(listener);
        return () => {
          const index = harness.sessionListeners.indexOf(listener);
          if (index >= 0) harness.sessionListeners.splice(index, 1);
        };
      },
    };
    const host = createWebHost({
      core: createPiAgent({
        currentSession: () => session as unknown as AgentSession,
        getSessionStats: () => ({ tokens: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, total: 6 }, cost: 0 }),
        listSessions: async () => harness.listSessions(),
        openWebSession: async (target) => harness.open(target),
        promptWeb: (input, signal, beforeRun) => harness.promptWeb(input, signal, beforeRun),
        respondUserInput: (response) => harness.respondImpl(response),
        onUserInputRequest: (fn) => {
          harness.onRequest = fn;
          return () => {
            harness.onRequest = null;
          };
        },
        onUserInputDismissed: () => () => undefined,
        abort: async () => {
          harness.abortCalls += 1;
        },
        markAppShuttingDown: () => {
          harness.shutdowns += 1;
        },
        dispose: async () => {
          harness.disposeCalls += 1;
        },
      }, this.cwd),
      files: {
        receive: async (_sessionId, name) => fileRef(name, "upload"),
        prepare: (_sessionId, message, ids, signal) => harness.prepare(message, ids, signal),
        publish: async (_sessionId, _cwd, path) => fileRef(path, "result"),
        open: async (_sessionId, file) => {
          harness.openFileCalls += 1;
          return { file, body: Readable.from(Buffer.from("bytes")) };
        },
        sweep: async (_now, references) => {
          harness.sweepCount += 1;
          harness.lastRefs = await references(harness.manager.getSessionId());
          harness.missingRefs = await references("missing-session");
        },
        close: async () => undefined,
      },
      settings: {
        call: async <C extends SettingsCommand>(command: C) => harness.settingsResponse(command) as SettingsData<C>,
      },
      office: "unavailable",
      mock: false,
    });
    hosts.push(host);
    return host;
  }

  private settingsResponse(command: SettingsCommand): SettingsData<SettingsCommand> {
    this.settingsCalls.push(command);
    if (command.type === "get_preferences" || command.type === "save_preferences") {
      return {
        defaultProvider: null,
        defaultModel: null,
        defaultThinkingLevel: "off",
        defaultAcp: false,
        takeHerEyes: { enabled: false },
        executionMode: "approval",
        compactEnabled: true,
        retryEnabled: true,
        autoResizeImages: false,
        blockImages: false,
        enabledModels: null,
        transport: "auto",
      };
    }
    if (command.type === "get_available_models") return { models: [] };
    if (command.type === "get_auth_status") return {};
    if (command.type === "get_custom_providers") return { providers: {} };
    if (command.type === "set_custom_providers") return { sessionActive: false };
    if (command.type === "fetch_provider_models") return { models: [] };
    return null;
  }

  private agentState = { messages: [] as unknown[] };

  private async prepare(message: string, ids: readonly string[], signal: AbortSignal): Promise<PreparedInput> {
    this.prepareCalls += 1;
    if (signal.aborted) throw new Error("aborted");
    const input = this.input(message, ids);
    if (!this.blockPrepare) return input;
    return new Promise((resolve, reject) => {
      const abort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", abort, { once: true });
      this.releasePrepare = () => {
        signal.removeEventListener("abort", abort);
        resolve(input);
      };
    });
  }

  private input(message: string, ids: readonly string[]): PreparedInput {
    return {
      text: message,
      displayText: message,
      attachments: [],
      images: [],
      inputs: ids.map((id) => ({ id, name: this.inputName, kind: "file" as const, size: 3, source: "upload" as const })),
    };
  }

  private async listSessions(): Promise<SessionInfo[]> {
    if (this.listOverride) return this.listOverride;
    SessionManager.invalidateSessionListCache(this.dir);
    const rows = await SessionManager.list(this.cwd, this.dir, undefined, { includeAllMessagesText: false });
    return rows.map((row) => ({
      path: row.path,
      id: row.id,
      cwd: row.cwd,
      name: row.name,
      created: row.created.toISOString(),
      modified: row.modified.toISOString(),
      messageCount: row.messageCount,
      firstMessage: "拼接后的模型输入",
    }));
  }

  private async open(target: Id | null): Promise<void> {
    this.openCalls += 1;
    if (target === null) {
      this.manager = SessionManager.create(this.cwd, this.dir);
      return;
    }
    SessionManager.invalidateSessionListCache(this.dir);
    const rows = await SessionManager.list(this.cwd, this.dir, undefined, { includeAllMessagesText: false });
    const found = rows.find((row) => row.id === target);
    if (!found) throw new Error("missing session");
    this.manager = SessionManager.open(found.path, this.dir, this.cwd);
  }
}

function fileRef(name: string, source: FileRef["source"]): FileRef {
  return { id: `file-${name}`, name, kind: "file", size: 1, source };
}

function assistant(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "pix-mock",
    model: "local-echo",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function prompt(sessionId: string, requestId: string, base: string | null, message = "写一页", fileIds: string[] = []) {
  return { type: "prompt" as const, sessionId, requestId, base, message, fileIds };
}

function users(session: SessionManager): number {
  return session.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user").length;
}

function ends(session: SessionManager): { phase?: string }[] {
  return session.getBranch().flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== "pix.web.end") return [];
    const data = entry.data as { phase?: string } | undefined;
    return [{ phase: data?.phase }];
  });
}

async function expectFault(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof WebFault && error.code === code);
}

const wait = setTimeout;

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return;
    await new Promise((resolve) => wait(resolve, 5));
  }
  throw new Error("条件没有出现");
}

function defer<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; settled: boolean } {
  let settled = false;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = (value) => {
      settled = true;
      res(value);
    };
  });
  return { promise, resolve, get settled() { return settled; } };
}

test("两标签同时发、丢确认和旧 base 只保留一次执行", async () => {
  const harness = new Harness("race");
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  assert.equal(host.cursor().seq, 0);
  const frames: WebFrame[] = [];
  const stop = host.subscribe((frame) => frames.push(frame));
  const first = host.command(prompt(sessionId, "run-1", null));
  const second = host.command(prompt(sessionId, "run-2", null, "另一条"));
  await expectFault(second, "BUSY");
  await harness.untilPrompts(1);
  assert.equal(harness.subscribedAtPrompt, true);
  const receipt = await first;
  assert.equal(receipt.replayed, false);
  assert.equal(users(harness.manager), 1);
  const replayWhileBusy = await host.command(prompt(sessionId, "run-1", null));
  assert.equal(replayWhileBusy.replayed, true);
  assert.equal(harness.promptCalls, 1);
  await expectFault(host.command(prompt(sessionId, "run-1", "other-base")), "ID_CONFLICT");
  await harness.settle();
  const state = await host.state();
  assert.equal(state.session.head, "run-1");
  assert.equal(state.runs[0].phase, "completed");
  assert.equal(state.runs[0].text, "写一页");
  assert.equal(state.runs[0].text.includes("MODEL:"), false);
  assert.equal(state.seq, frames[frames.length - 1]?.seq);
  assert.equal(frames.every((frame) => frame.type !== "ready" && frame.bootId === host.cursor().bootId), true);
  stop();
  const lost = await host.command(prompt(sessionId, "run-1", null));
  assert.deepEqual(lost, { sessionId, runId: "run-1", replayed: true });
  assert.equal(harness.promptCalls, 1);
  assert.equal(users(harness.manager), 1);
  await expectFault(host.command(prompt(sessionId, "run-3", null)), "STALE_HEAD");
  const next = host.command(prompt(sessionId, "run-3", "run-1", "续写"));
  await harness.untilPrompts(2);
  await harness.settle();
  assert.equal((await next).replayed, false);
  assert.equal(users(harness.manager), 2);
  assert.equal(harness.promptCalls, 2);
});

test("移除当前模型后不能只凭仍有凭据继续执行", async () => {
  const harness = new Harness("removed-model");
  const host = harness.host();
  assert.equal((await host.state()).session.modelReady, true);
  harness.registered = false;
  assert.equal((await host.state()).session.modelReady, false);
  await expectFault(host.command(prompt(harness.manager.getSessionId(), "missing", null)), "MODEL_REQUIRED");
  assert.equal(harness.promptCalls, 0);
});

test("流式更新不反复读取完整历史，已交付文件在更新与终态中一致", async () => {
  const harness = new Harness("stream");
  const host = harness.host();
  const frames: WebFrame[] = [];
  host.subscribe((frame) => frames.push(frame));
  await host.command(prompt(harness.manager.getSessionId(), "live", null));
  const read = harness.manager.getBranch.bind(harness.manager);
  let reads = 0;
  harness.manager.getBranch = (...args) => {
    reads += 1;
    return read(...args);
  };
  await harness.emitAgent({ type: "message_start", message: { role: "assistant" } });
  await harness.emitAgent({ type: "message_end", message: assistant("已经整理") });
  assert.equal(reads, 0);
  const result = fileRef("提交版.docx", "result");
  const message = {
    role: "toolResult" as const, toolName: "publish_file", toolCallId: "call", isError: false,
    content: [{ type: "text" as const, text: "完成" }], timestamp: Date.now(),
    details: { kind: "pix.web.result", file: result },
  };
  harness.manager.appendMessage(message);
  await harness.emitAgent({ type: "message_end", message });
  const progress = frames.at(-1);
  assert.ok(progress?.type === "run");
  assert.deepEqual(progress.run.results, [result]);
  assert.equal(progress.run.answer, "已经整理");
  assert.equal(progress.run.failure, undefined);
  await harness.settle();
  const last = frames.at(-1);
  assert.ok(last?.type === "run");
  assert.deepEqual(last.run, (await host.state()).runs.at(-1));
  assert.equal(progress.usage, undefined);
  assert.equal(last.usage?.tokens.total, 6);
  assert.equal(progress.run.phase, "running");
});

test("准备中取消不会留下用户消息，停止优先于迟到的成功", async () => {
  const harness = new Harness("cancel");
  harness.blockPrepare = true;
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  const pending = host.command(prompt(sessionId, "prep", null));
  await until(() => harness.prepareCalls === 1);
  assert.equal((await host.command({ type: "abort", sessionId, runId: "prep" })).phase, "stopping");
  await expectFault(pending, "INVALID");
  assert.equal(users(harness.manager), 0);
  assert.equal(harness.promptCalls, 0);
  harness.blockPrepare = false;
  harness.holdIdle = true;
  const again = host.command(prompt(sessionId, "prep", null, "重发"));
  await harness.untilPrompts(1);
  harness.release();
  await harness.idleSeen.promise;
  assert.equal((await host.command({ type: "abort", sessionId, runId: "prep" })).phase, "stopping");
  harness.releaseIdle();
  await again;
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  const view = (await host.state()).runs[0];
  assert.equal(view.phase, "cancelled");
  assert.equal(ends(harness.manager)[0]?.phase, "cancelled");
  assert.equal(users(harness.manager), 1);
});

test("长时间等待输入暂停执行计时，到点后是 TIMEOUT", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const harness = new Harness("wait");
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  const pending = host.command(prompt(sessionId, "wait-run", null));
  await harness.untilPrompts(1);
  harness.onRequest?.({ id: "q1", questions: [{ id: "tone", header: "语气", question: "要正式吗？" }] });
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  assert.equal((await host.state()).runs[0]?.phase, "waiting_input");
  t.mock.timers.tick(WEB_LIMITS.runBudgetMs);
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  assert.equal((await host.state()).runs[0]?.phase, "waiting_input");
  t.mock.timers.tick(WEB_LIMITS.inputWaitMs);
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  const view = (await host.state()).runs[0];
  assert.equal(view.phase, "failed");
  assert.equal(view.failure?.code, "TIMEOUT");
  assert.equal((await pending).runId, "wait-run");
  t.mock.timers.reset();
});

test("答复和停止竞争时终态是取消，多个 agent_end 不释放执行位", async () => {
  const harness = new Harness("answer-stop");
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  const pending = host.command(prompt(sessionId, "race-run", null));
  await harness.untilPrompts(1);
  harness.onRequest?.({ id: "q1", questions: [{ id: "tone", header: "语气", question: "要正式吗？" }] });
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  harness.respondImpl = () => {
    void host.command({ type: "abort", sessionId, runId: "race-run" });
    return true;
  };
  assert.equal(await host.command({
    type: "respond_user_input",
    sessionId,
    runId: "race-run",
    response: { id: "q1", answers: { tone: "正式" } },
  }), null);
  await expectFault(host.command({
    type: "respond_user_input",
    sessionId,
    runId: "race-run",
    response: { id: "q1", answers: { tone: "再答" } },
  }), "STALE_INPUT");
  await harness.settle();
  await pending;
  assert.equal((await host.state()).runs[0].phase, "cancelled");
  assert.equal(ends(harness.manager).filter((item) => item.phase === "cancelled").length, 1);

  const again = host.command(prompt(sessionId, "ends", "race-run", "继续"));
  await harness.untilPrompts(2);
  await harness.emitAgent({ type: "agent_end", messages: [] });
  await harness.emitAgent({ type: "agent_end", messages: [] });
  await expectFault(host.command(prompt(sessionId, "other", "ends", "插队")), "BUSY");
  await harness.settle();
  await again;
  assert.equal((await host.state()).runs.at(-1)?.phase, "completed");
});

test("重试成功替换失败片段，压缩后历史还在，旧代次改不了新任务", async () => {
  const harness = new Harness("retry");
  const sessionId = harness.manager.getSessionId();
  harness.manager.appendCustomEntry("pix.web.start", { v: 1, runId: "old", base: null, inputs: [] });
  harness.manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "拼接后的模型输入" }],
    displayText: "压缩前的原话",
    timestamp: Date.now(),
  } as UserMessage & { displayText: string });
  harness.manager.appendMessage(assistant("早期回答"));
  harness.manager.appendCustomEntry("pix.web.end", { v: 1, runId: "old", phase: "completed" });
  const host = harness.host();
  const restarted = await host.command(prompt(sessionId, "old", null, "压缩前的原话"));
  assert.equal(restarted.replayed, true);
  const pending = host.command(prompt(sessionId, "new-run", "old", "再写"));
  await harness.untilPrompts(1);
  const listeners = [...harness.agentListeners];
  await harness.emitAgent({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "失败草稿" }], stopReason: "error" },
  });
  harness.emitSession({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: "临时错误" });
  await harness.emitAgent({ type: "message_start", message: { role: "assistant" } });
  await harness.emitAgent({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "成功正文" }], stopReason: "stop" },
  });
  harness.manager.appendCompaction("摘要", harness.manager.getLeafId() ?? "", 8);
  harness.emitSession({ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false });
  const during = await host.state();
  assert.equal(during.runs.some((run) => run.text === "压缩前的原话" && run.answer === "早期回答"), true);
  assert.equal(during.runs.some((run) => run.answer.includes("成功正文")), true);
  assert.equal(during.runs.some((run) => run.answer.includes("失败草稿")), false);
  await harness.settle();
  await pending;
  const newer = host.command(prompt(sessionId, "newer", "new-run", "新任务正文"));
  await harness.untilPrompts(2);
  await listeners[0]?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "旧任务" }] } }, new AbortController().signal);
  await harness.settle();
  await newer;
  const after = await host.state();
  assert.equal(after.runs.some((run) => run.answer.includes("旧任务")), false);
  assert.equal(after.session.head, "newer");
});

test("写盘失败不报告成功，关闭时记为中断", async () => {
  const harness = new Harness("disk");
  const original = harness.manager.appendCustomEntry.bind(harness.manager);
  harness.manager.appendCustomEntry = (type: string, data?: unknown) => {
    if (type === "pix.web.end") throw new Error("disk");
    return original(type, data);
  };
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  const pending = host.command(prompt(sessionId, "disk-run", null));
  await harness.untilPrompts(1);
  await harness.settle();
  await pending;
  const failed = (await host.state()).runs[0];
  assert.equal(failed.phase, "failed");
  assert.equal(failed.failure?.code, "STORAGE");
  assert.equal(ends(harness.manager).length, 0);
  assert.equal(users(harness.manager), 1);

  const quitting = new Harness("quit");
  const quittingHost = quitting.host();
  const quitSession = quitting.manager.getSessionId();
  const running = quittingHost.command(prompt(quitSession, "quit-run", null));
  await quitting.untilPrompts(1);
  const closed = quittingHost.close();
  await closed;
  await quittingHost.close();
  assert.equal(quitting.disposeCalls, 1);
  assert.equal(quitting.shutdowns, 1);
  assert.equal(ends(quitting.manager)[0]?.phase, "interrupted");
  assert.equal(users(quitting.manager), 1);
  assert.equal((await running).runId, "quit-run");
});

test("空对话不连开，切换后旧会话失效，下载只认当前分支", async () => {
  const harness = new Harness("nav");
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  assert.equal((await host.command({ type: "new_session", sessionId })).session.sessionId, sessionId);
  assert.equal(harness.openCalls, 0);
  const other = SessionManager.create(harness.cwd, harness.dir);
  other.appendCustomEntry("pix.web.start", {
    v: 1,
    runId: "side",
    base: null,
    inputs: [{ id: "side-file", name: "旁.docx", kind: "file", size: 2, source: "upload" }],
  });
  other.appendMessage({
    role: "user",
    content: [{ type: "text", text: "拼接后的模型输入" }],
    displayText: "旁边的原话",
    timestamp: Date.now(),
  } as UserMessage & { displayText: string });
  const switched = await host.command({ type: "switch_session", sessionId, targetId: other.getSessionId() });
  assert.equal(switched.session.sessionId, other.getSessionId());
  assert.equal(harness.openCalls, 1);
  await expectFault(host.command(prompt(sessionId, "late", null)), "STALE_SESSION");
  const rows = await host.sessions();
  const side = rows.sessions.find((row) => row.id === other.getSessionId());
  assert.equal(side?.title, "旁边的原话");
  assert.equal(side?.title.includes("拼接"), false);
  await expectFault(host.download(sessionId, "side-file"), "NOT_FOUND");
  const opened = await host.download(other.getSessionId(), "side-file");
  assert.equal(opened.file.id, "side-file");
  await expectFault(host.download(other.getSessionId(), "missing"), "NOT_FOUND");
  assert.equal(harness.openFileCalls, 1);
});

test("回合上限、设置写入和清理引用", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const harness = new Harness("limits");
  const host = harness.host();
  await until(() => harness.sweepCount === 1);
  assert.equal(harness.sweepCount, 1);
  assert.equal(harness.missingRefs, null);
  const sessionId = harness.manager.getSessionId();
  const frames: WebFrame[] = [];
  host.subscribe((frame) => frames.push(frame));
  const pending = host.command(prompt(sessionId, "limited", null));
  await harness.untilPrompts(1);
  await host.settings({ type: "get_preferences" });
  await expectFault(host.settings({ type: "save_preferences", sessionId, changes: { retryEnabled: false } }), "BUSY");
  assert.equal(harness.settingsCalls.some((call) => call.type === "save_preferences"), false);
  for (let turn = 0; turn < WEB_LIMITS.maxModelTurns + 1; turn += 1) {
    await harness.emitAgent({ type: "turn_start" });
  }
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  const view = (await host.state()).runs[0];
  assert.equal(view?.phase, "failed");
  assert.equal(view?.failure?.code, "LIMIT");
  assert.equal((await pending).runId, "limited");
  await until(() => harness.completedPrompts >= 1);
  const saved = await host.settings({ type: "save_preferences", sessionId, changes: { retryEnabled: true } });
  assert.equal(frames.some((frame) => frame.type === "refresh"), true);
  assert.equal((saved as { retryEnabled?: boolean }).retryEnabled, true);
  const renamed = await host.command({ type: "set_session_name", sessionId, name: "发言稿" });
  assert.equal(renamed.session.sessionName, "发言稿");
  await expectFault(host.command({ type: "set_session_name", sessionId, name: "名".repeat(81) }), "INVALID");
  t.mock.timers.reset();
});

test("订阅断开不取消执行，相同请求只产生一条用户消息", async () => {
  const harness = new Harness("sub");
  harness.blockPrepare = true;
  const host = harness.host();
  const sessionId = harness.manager.getSessionId();
  const first = host.command(prompt(sessionId, "once", null, "只发一次"));
  await until(() => harness.prepareCalls === 1);
  const shared = host.command(prompt(sessionId, "once", null, "只发一次"));
  harness.blockPrepare = false;
  harness.releasePrepare?.();
  await harness.untilPrompts(1);
  const seen: string[] = [];
  const stop = host.subscribe((frame) => {
    if (frame.type === "run") seen.push(frame.run.phase);
  });
  stop();
  await harness.settle();
  const [left, right] = await Promise.all([first, shared]);
  assert.equal(left.replayed, false);
  assert.equal(right.replayed, false);
  assert.equal(harness.promptCalls, 1);
  assert.equal(users(harness.manager), 1);
  assert.equal((await host.state()).runs[0].phase, "completed");
  assert.equal(seen.length >= 0, true);
});
