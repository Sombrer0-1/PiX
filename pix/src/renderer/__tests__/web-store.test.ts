import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import {
  WEB_LIMITS,
  type CommandData,
  type FileRef,
  type RequestUserInputRequest,
  type RunView,
  type WebCommand,
  type WebFrame,
  type WebSession,
  type WebState,
} from "@shared/web-api";
import { webClient, WebResultError, WebUnknownResultError } from "../utils/web-bridge";
import { useWebStore } from "../stores/web-store";
import HomePage from "../pages/HomePage.vue";
import router from "../router";

let onFrame: (frame: WebFrame) => void = () => {};
let onStatus: (status: "open" | "offline" | "unauthorized") => void = () => {};

function status(value: "open" | "offline" | "unauthorized"): void {
  onStatus(value);
}

function frame(value: WebFrame): void {
  onFrame(value);
}

function session(id = "S"): WebSession {
  return {
    sessionId: id,
    thinkingLevel: "off",
    executionMode: "approval",
    modelReady: true,
    head: null,
  };
}

function makeRun(overrides: Partial<RunView> & { id: string }): RunView {
  return {
    text: "",
    inputs: [],
    answer: "",
    results: [],
    phase: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeState(overrides?: Partial<WebState>): WebState {
  return {
    bootId: "B",
    seq: 10,
    runs: [],
    before: null,
    pending: null,
    office: "ready",
    mock: false,
    session: session(),
    ...overrides,
  };
}

function runFrame(
  seq: number,
  run: RunView,
  pending: RequestUserInputRequest | null = null,
  bootId = "B",
  sessionId = "S",
): WebFrame {
  return { type: "run", bootId, seq, sessionId, run, pending };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function storageDump(): string {
  const parts: string[] = [];
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index);
    if (key) parts.push(key, sessionStorage.getItem(key) ?? "");
  }
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key) parts.push(key, localStorage.getItem(key) ?? "");
  }
  return parts.join("\n");
}

function installClient(): void {
  onFrame = () => {};
  onStatus = () => {};
  vi.spyOn(webClient, "connect").mockImplementation((frameListener, statusListener) => {
    onFrame = frameListener;
    onStatus = statusListener;
    return () => {
      onFrame = () => {};
      onStatus = () => {};
    };
  });
  vi.spyOn(webClient, "state").mockResolvedValue(makeState());
  vi.spyOn(webClient, "sessions").mockResolvedValue({ sessions: [], before: null });
  vi.spyOn(webClient, "history").mockResolvedValue({ runs: [], before: null });
  vi.spyOn(webClient, "login").mockResolvedValue({ expiresAt: "2026-12-14T00:00:00.000Z" });
  vi.spyOn(webClient, "logout").mockResolvedValue(undefined);
  vi.spyOn(webClient, "upload").mockResolvedValue({ id: "F", name: "a.txt", kind: "text", size: 1, source: "upload" });
  vi.spyOn(webClient, "download").mockResolvedValue(undefined);
  vi.spyOn(webClient, "command").mockImplementation(async (value: WebCommand) => {
    if (value.type === "prompt") {
      return { sessionId: value.sessionId, runId: value.requestId, replayed: false } as CommandData<typeof value>;
    }
    if (value.type === "abort") return { phase: "stopping" } as CommandData<typeof value>;
    if (value.type === "respond_user_input") return null as CommandData<typeof value>;
    if (value.type === "new_session") return makeState({ session: session("NEW") }) as CommandData<typeof value>;
    if (value.type === "switch_session") return makeState({ session: session(value.targetId) }) as CommandData<typeof value>;
    return makeState() as CommandData<typeof value>;
  });
}

async function bootStore(snap: WebState = makeState()): Promise<ReturnType<typeof useWebStore>> {
  vi.mocked(webClient.state).mockResolvedValue(snap);
  const store = useWebStore();
  await store.boot();
  status("open");
  await flushPromises();
  return store;
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  setActivePinia(createPinia());
  installClient();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("web store", () => {
  it("另一标签切换对话后，输入区、题目和历史列表一起切换", async () => {
    const store = await bootStore();
    store.draft.text = "第一个草稿";
    vi.mocked(webClient.state).mockResolvedValue(makeState({ seq: 11, session: session("B") }));
    vi.mocked(webClient.sessions).mockResolvedValue({
      sessions: [{ id: "B", title: "另一篇", created: "", modified: "" }], before: null,
    });
    frame({ type: "refresh", sessionId: "B", bootId: "B", seq: 11 });
    await flushPromises();
    expect(store.state?.session.sessionId).toBe("B");
    expect(store.draft.text).toBe("");
    expect(store.sessions[0]?.title).toBe("另一篇");
    store.draft.text = "第二个草稿";
    vi.mocked(webClient.state).mockResolvedValue(makeState({ seq: 12 }));
    frame({ type: "refresh", sessionId: "S", bootId: "B", seq: 12 });
    await flushPromises();
    expect(store.draft.text).toBe("第一个草稿");
    expect(webClient.state).toHaveBeenCalledTimes(3);
  });

  it("重连拿到旧快照时继续接收新帧，缓慢的历史列表不阻塞消息", async () => {
    const store = await bootStore();
    const list = deferred<{ sessions: []; before: null }>();
    vi.mocked(webClient.sessions).mockReturnValue(list.promise);
    vi.mocked(webClient.state).mockResolvedValue(makeState({ seq: 9 }));
    status("open");
    await flushPromises();
    frame(runFrame(11, makeRun({ id: "r", phase: "running", answer: "第一段" })));
    expect(store.state?.runs[0]?.answer).toBe("第一段");
    vi.mocked(webClient.state).mockResolvedValue(makeState({ seq: 11 }));
    status("open");
    await flushPromises();
    status("offline");
    list.resolve({ sessions: [], before: null });
    await flushPromises();
    expect(store.connection).toBe("offline");
    store.dispose();
  });

  it("断开推送后也能发送并通过 HTTP 得到终态", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const store = await bootStore();
    status("offline");
    store.draft.text = "整理材料";
    await store.submit();
    const id = store.state!.session.head!;
    vi.mocked(webClient.state).mockResolvedValue(makeState({
      seq: 12, session: { ...session(), head: id }, runs: [makeRun({ id, answer: "完成" })],
    }));
    await vi.advanceTimersByTimeAsync(WEB_LIMITS.pollMs);
    expect(store.state?.runs[0]?.answer).toBe("完成");
    store.draft.text = "继续";
    expect(store.canSend).toBe(true);
    store.dispose();
  });

  it("WS 比 HTTP 更早确认时，后到的确认不删除新稿的同名开头", async () => {
    const gate = deferred<{ sessionId: string; runId: string; replayed: boolean }>();
    vi.mocked(webClient.command).mockReturnValue(gate.promise);
    const store = await bootStore();
    store.draft.text = "通知";
    const sending = store.submit();
    const id = store.draft.unconfirmed!.requestId;
    frame(runFrame(11, makeRun({ id, phase: "running" })));
    store.draft.text = "通知也要发给小组";
    gate.resolve({ sessionId: "S", runId: id, replayed: false });
    await sending;
    expect(store.draft.text).toBe("通知也要发给小组");
  });

  it("刷新后保留普通问题的答案，后续问题不继承", async () => {
    const pending = { id: "p", questions: [{ id: "a", header: "语气", question: "怎么写？" }] };
    const snapshot = makeState({ pending, runs: [makeRun({ id: "one", phase: "waiting_input" })] });
    const store = await bootStore(snapshot);
    store.answers.a = "正式";
    store.dispose();
    setActivePinia(createPinia());
    const renewed = await bootStore(snapshot);
    expect(renewed.answers.a).toBe("正式");
    frame(runFrame(11, makeRun({ id: "one", phase: "waiting_input" }), { ...pending, id: "other" }));
    expect(renewed.answers.a).toBeUndefined();
  });

  it("boot 只订阅一次", async () => {
    const store = useWebStore();
    await store.boot();
    await store.boot();
    expect(webClient.connect).toHaveBeenCalledTimes(1);
  });

  it("ready 后、快照返回前的更新按序号衔接，丢掉不新于快照的帧", async () => {
    const first = deferred<WebState>();
    const second = deferred<WebState>();
    let calls = 0;
    vi.mocked(webClient.state).mockImplementation(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });
    const store = useWebStore();
    await store.boot();
    status("open");
    await Promise.resolve();
    frame(runFrame(9, makeRun({ id: "r9", answer: "九" })));
    frame(runFrame(10, makeRun({ id: "r10", answer: "旧帧" })));
    frame(runFrame(11, makeRun({ id: "r11", answer: "十一" })));
    first.resolve(makeState({ seq: 10, runs: [makeRun({ id: "r10", answer: "快照" })] }));
    await flushPromises();
    expect(store.state?.runs.map((run) => `${run.id}:${run.answer}`)).toEqual(["r10:快照", "r11:十一"]);
    expect(store.state?.seq).toBe(11);
    frame(runFrame(13, makeRun({ id: "r13", answer: "帧" })));
    await Promise.resolve();
    expect(store.state?.runs.some((run) => run.id === "r13")).toBe(false);
    second.resolve(makeState({ seq: 13, runs: [makeRun({ id: "r13", answer: "快照十三", phase: "running" })] }));
    await flushPromises();
    expect(calls).toBe(2);
    expect(store.state?.runs.map((run) => run.answer)).toEqual(["快照十三"]);
  });

  it("缓冲超过 64 帧时重取快照", async () => {
    const first = deferred<WebState>();
    let calls = 0;
    vi.mocked(webClient.state).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return first.promise;
      return Promise.resolve(makeState({ seq: 80, runs: [] }));
    });
    const store = useWebStore();
    await store.boot();
    status("open");
    await Promise.resolve();
    for (let seq = 9; seq <= 73; seq += 1) frame(runFrame(seq, makeRun({ id: `r${seq}` })));
    first.resolve(makeState({ seq: 8, runs: [makeRun({ id: "old", answer: "旧" })] }));
    await flushPromises();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(store.state?.seq).toBe(80);
    expect(store.state?.runs).toEqual([]);
  });

  it("快速重连时只采用最新请求，旧连接不能把终态改回运行中", async () => {
    const gates: Array<(value: WebState) => void> = [];
    vi.mocked(webClient.state).mockImplementation(() => new Promise((resolve) => {
      gates.push(resolve);
    }));
    const store = useWebStore();
    await store.boot();
    status("open");
    await Promise.resolve();
    status("offline");
    status("open");
    await Promise.resolve();
    expect(gates).toHaveLength(2);
    const finish = gates[1];
    const stale = gates[0];
    finish?.(makeState({ seq: 5, runs: [makeRun({ id: "run", phase: "completed", answer: "完成" })] }));
    await flushPromises();
    stale?.(makeState({ seq: 4, runs: [makeRun({ id: "run", phase: "running", answer: "还在写" })] }));
    await flushPromises();
    expect(store.state?.runs[0]?.phase).toBe("completed");
    expect(store.state?.runs[0]?.answer).toBe("完成");
  });

  it("刷新后收据丢失，恢复时先查 state，没有记录就用同一请求核对", async () => {
    vi.mocked(webClient.command).mockImplementation(async (value: WebCommand) => {
      if (value.type === "prompt") throw new WebUnknownResultError();
      return makeState() as CommandData<typeof value>;
    });
    const store = await bootStore();
    store.draft.text = "稿";
    await store.submit();
    const requestId = store.draft.unconfirmed?.requestId ?? "";
    expect(requestId).not.toBe("");
    expect(storageDump()).toContain(requestId);
    expect(store.draft.text).toBe("稿");

    setActivePinia(createPinia());
    vi.mocked(webClient.state).mockResolvedValue(makeState({ seq: 4, runs: [] }));
    const order: string[] = [];
    vi.mocked(webClient.state).mockImplementation(async () => {
      order.push("state");
      return makeState({ seq: 4, runs: [] });
    });
    vi.mocked(webClient.command).mockImplementation(async (value: WebCommand) => {
      order.push(`command:${value.type}:${"requestId" in value ? value.requestId : ""}`);
      if (value.type === "prompt") {
        return { sessionId: value.sessionId, runId: value.requestId, replayed: true } as CommandData<typeof value>;
      }
      return makeState() as CommandData<typeof value>;
    });
    const restored = useWebStore();
    await restored.boot();
    status("open");
    await flushPromises();
    expect(restored.draft.unconfirmed?.requestId).toBe(requestId);
    expect(restored.draft.unconfirmed?.message).toBe("稿");
    order.length = 0;
    await restored.retryReceipt();
    expect(order[0]).toBe("state");
    expect(order[1]).toBe(`command:prompt:${requestId}`);
  });

  it("快照已经有这次运行时不再用同一 ID 提交", async () => {
    vi.mocked(webClient.command).mockImplementation(async (value: WebCommand) => {
      if (value.type === "prompt") throw new WebUnknownResultError();
      return makeState() as CommandData<typeof value>;
    });
    const store = await bootStore();
    store.draft.text = "稿";
    await store.submit();
    const requestId = store.draft.unconfirmed?.requestId ?? "";
    setActivePinia(createPinia());
    vi.mocked(webClient.state).mockResolvedValue(makeState({
      seq: 6,
      runs: [makeRun({ id: requestId, phase: "running", answer: "已接收" })],
    }));
    const restored = useWebStore();
    await restored.boot();
    status("open");
    await flushPromises();
    expect(restored.draft.text).toBe("");
    expect(restored.draft.unconfirmed).toBeUndefined();
    expect(restored.state?.runs[0]?.answer).toBe("已接收");
    const calls = vi.mocked(webClient.command).mock.calls.filter((call) => call[0]?.type === "prompt").length;
    await restored.retryReceipt();
    const after = vi.mocked(webClient.command).mock.calls.filter((call) => call[0]?.type === "prompt").length;
    expect(after).toBe(calls);
  });

  it("旧会话的上传回调不会进入当前草稿", async () => {
    const gate = deferred<FileRef>();
    let signal: AbortSignal | undefined;
    vi.mocked(webClient.upload).mockImplementation((_sessionId, _file, uploadSignal) => {
      signal = uploadSignal;
      return gate.promise;
    });
    const store = await bootStore(makeState({ session: session("A") }));
    const pending = store.addFiles([new File(["abc"], "a.txt")]);
    await flushPromises();
    expect(store.draft.files[0]?.state).toBe("uploading");
    await store.select("B");
    expect(store.state?.session.sessionId).toBe("B");
    expect(store.draft.files).toEqual([]);
    gate.resolve({ id: "file-a", name: "a.txt", kind: "text", size: 3, source: "upload" });
    await pending;
    expect(store.draft.files).toEqual([]);
    await store.select("A");
    expect(store.draft.files.map((file) => file.file?.id)).toEqual(["file-a"]);
    expect(signal?.aborted).toBe(false);
  });

  it("上传中移除会取消请求，晚到结果不再写回", async () => {
    const gate = deferred<FileRef>();
    let signal: AbortSignal | undefined;
    vi.mocked(webClient.upload).mockImplementation((_sessionId, _file, uploadSignal) => {
      signal = uploadSignal;
      return gate.promise;
    });
    const store = await bootStore();
    const pending = store.addFiles([new File(["abc"], "a.txt")]);
    await flushPromises();
    const localId = store.draft.files[0]?.localId ?? "";
    store.removeFile(localId);
    expect(signal?.aborted).toBe(true);
    gate.resolve({ id: "gone", name: "a.txt", kind: "text", size: 3, source: "upload" });
    await pending;
    expect(store.draft.files).toEqual([]);
  });

  it("401 回到登录，保留其他草稿", async () => {
    const store = await bootStore();
    store.draft.text = "其他草稿";
    await nextTick();
    status("unauthorized");
    expect(store.connection).toBe("login");
    expect(store.draft.text).toBe("其他草稿");
    expect(storageDump()).toContain("其他草稿");
  });

  it("登录失败不清空已有草稿，密钥不写入存储", async () => {
    const secret = "sk-live-raw-key-9f3a";
    const store = await bootStore(makeState({
      pending: {
        id: "approve",
        purpose: "tool_approval",
        questions: [{ id: "approval", header: "执行", question: "允许这一次？" }],
      },
      runs: [makeRun({ id: "run", phase: "waiting_input" })],
    }));
    store.draft.text = "普通草稿";
    store.answers.approval = secret;
    vi.mocked(webClient.login).mockRejectedValue(new WebResultError("UNAUTHENTICATED", "口令不正确", false));
    await store.login(secret);
    expect(store.connection).toBe("login");
    expect(store.draft.text).toBe("普通草稿");
    expect(storageDump()).toContain("普通草稿");
    expect(storageDump()).not.toContain(secret);
    expect(vi.mocked(webClient.command).mock.calls.some((call) => call[0]?.type === "respond_user_input")).toBe(false);
  });

  it("主动注销清除本标签草稿和对话", async () => {
    const store = await bootStore();
    store.draft.text = "注销前的草稿";
    await store.logout();
    expect(store.connection).toBe("login");
    expect(store.state).toBeNull();
    expect(store.draft.text).toBe("");
    expect(storageDump()).not.toContain("注销前的草稿");
  });

  it("服务重启后，用户可主动取回未建档对话的文字，旧附件不跨会话", async () => {
    const previous = await bootStore();
    previous.draft.text = "给同学们的一封信";
    await previous.addFiles([new File(["notes"], "a.txt")]);
    previous.dispose();
    setActivePinia(createPinia());
    const store = await bootStore(makeState({ bootId: "new-boot", session: session("new-id") }));
    expect(store.hasDrafts).toBe(true);
    expect(store.draft.text).toBe("");
    expect(store.recoverable?.hasFiles).toBe(true);
    store.draft.text = "另一篇";
    store.recoverText("S");
    expect(store.draft.text).toBe("另一篇");
    store.draft.text = "";
    store.recoverText("S");
    expect(store.draft.text).toBe("给同学们的一封信");
    expect(store.draft.files).toEqual([]);
    expect(store.recoverable).toBeNull();
    expect(webClient.command).not.toHaveBeenCalled();
  });

  it("重复停止只发出一次 abort", async () => {
    const gate = deferred<CommandData<Extract<WebCommand, { type: "abort" }>>>();
    let abortCalls = 0;
    vi.mocked(webClient.command).mockImplementation((value: WebCommand) => {
      if (value.type === "abort") {
        abortCalls += 1;
        return gate.promise as Promise<CommandData<typeof value>>;
      }
      return Promise.resolve(makeState() as CommandData<typeof value>);
    });
    const store = await bootStore(makeState({ runs: [makeRun({ id: "run", phase: "running" })] }));
    const first = store.stop();
    const second = store.stop();
    expect(abortCalls).toBe(1);
    expect(store.stopping).toBe(true);
    gate.resolve({ phase: "stopping" });
    await first;
    await second;
    expect(store.state?.runs[0]?.phase).toBe("stopping");
    await store.stop();
    expect(abortCalls).toBe(1);
    frame(runFrame(11, makeRun({ id: "run", phase: "cancelled" })));
    expect(store.state?.runs[0]?.phase).toBe("cancelled");
  });

  it("另一标签已回答时不补发旧答案，也不默认同意", async () => {
    const store = await bootStore(makeState({
      pending: { id: "ask-1", questions: [{ id: "q1", header: "语气", question: "用什么语气？" }] },
      runs: [makeRun({ id: "run", phase: "waiting_input" })],
    }));
    store.answers.q1 = "正式";
    frame(runFrame(11, makeRun({ id: "run", phase: "running" }), null));
    expect(store.answers.q1).toBeUndefined();
    frame(runFrame(12, makeRun({ id: "run", phase: "waiting_input" }), {
      id: "ask-2",
      questions: [{ id: "q1", header: "语气", question: "下一题？" }],
    }));
    expect(store.answers.q1).toBeUndefined();
    await store.respond({ id: "ask-1", answers: { q1: "正式" } });
    expect(vi.mocked(webClient.command).mock.calls.some((call) => call[0]?.type === "respond_user_input")).toBe(false);
  });

  it("提交期间另写文字时，只移除已经确认的内容", async () => {
    const gate = deferred<CommandData<Extract<WebCommand, { type: "prompt" }>>>();
    vi.mocked(webClient.command).mockReturnValue(gate.promise as CommandData<WebCommand>);
    const store = await bootStore();
    store.draft.text = "第一句";
    const pending = store.submit();
    const requestId = store.draft.unconfirmed?.requestId ?? "";
    store.draft.text = "第一句\n第二句";
    store.draft.files.push({
      localId: "extra",
      name: "b.txt",
      state: "ready",
      file: { id: "extra", name: "b.txt", kind: "text", size: 1, source: "upload" },
    });
    gate.resolve({ sessionId: "S", runId: requestId, replayed: false });
    await pending;
    expect(store.draft.text).toBe("第二句");
    expect(store.draft.files.map((file) => file.localId)).toEqual(["extra"]);
    expect(store.draft.unconfirmed).toBeUndefined();
  });

  it("明确失败且没有写入用户消息时保留原草稿", async () => {
    vi.mocked(webClient.command).mockRejectedValue(new WebResultError("BUSY", "上一条还在处理。草稿已保留。", true));
    const store = await bootStore();
    store.draft.text = "第一句";
    await store.submit();
    expect(store.draft.text).toBe("第一句");
    expect(store.draft.unconfirmed).toBeUndefined();
    expect(store.error).toBe("上一条还在处理。草稿已保留。");
  });

  it("新会话不继承旧 ID 的草稿", async () => {
    const store = await bootStore();
    store.draft.text = "旧草稿";
    await store.select(null);
    expect(store.state?.session.sessionId).toBe("NEW");
    expect(store.draft.text).toBe("");
    await store.select("S");
    expect(store.draft.text).toBe("旧草稿");
  });

  it("路由卸载不发送停止", async () => {
    const store = await bootStore(makeState({ runs: [makeRun({ id: "run", phase: "running" })] }));
    store.dispose();
    expect(vi.mocked(webClient.command)).not.toHaveBeenCalled();
  });

  it("离线且忙时每 3 秒取快照，恢复后停止", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const store = await bootStore(makeState({ runs: [makeRun({ id: "run", phase: "running" })] }));
    const calls = vi.mocked(webClient.state).mock.calls.length;
    status("offline");
    await vi.advanceTimersByTimeAsync(WEB_LIMITS.pollMs);
    expect(vi.mocked(webClient.state).mock.calls.length).toBe(calls + 1);
    status("open");
    await flushPromises();
    const after = vi.mocked(webClient.state).mock.calls.length;
    await vi.advanceTimersByTimeAsync(WEB_LIMITS.pollMs * 2);
    expect(vi.mocked(webClient.state).mock.calls.length).toBe(after);
  });

  it("存储不可用时保留内存，并说明刷新不能恢复", async () => {
    const store = await bootStore();
    vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    store.draft.text = "仍在内存";
    expect(store.draft.text).toBe("仍在内存");
    expect(store.error).toContain("刷新后不能恢复");
  });

  it("首页可显隐口令并显示登录错误", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useWebStore();
    store.connection = "login";
    store.error = "口令不正确";
    const wrapper = mount(HomePage, { global: { plugins: [pinia] } });
    expect(wrapper.get("input[type=password]").exists()).toBe(true);
    expect(wrapper.get("button[type=submit]").text()).toBe("登录");
    await wrapper.get('[aria-label="显示口令"]').trigger("click");
    expect(wrapper.get("input").attributes("type")).toBe("text");
    await wrapper.get('[aria-label="隐藏口令"]').trigger("click");
    expect(wrapper.get("input").attributes("type")).toBe("password");
    expect(wrapper.text()).toContain("访问口令");
    expect(wrapper.text()).toContain("口令不正确");
    expect(wrapper.text()).not.toContain("工作目录");
    expect(wrapper.text()).not.toContain("最近项目");
    wrapper.unmount();
  });

  it("刷新工作区和设置页仍是原路由", () => {
    expect(router.resolve("/").name).toBe("home");
    expect(router.resolve("/workspace").name).toBe("workspace");
    expect(router.resolve("/settings").name).toBe("settings");
  });
});
