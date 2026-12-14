/**
 * PiX 工作区挂载测试。使用 Pinia 装配 useWebStore。
 * 覆盖中文选词、附件失败后继续、空文件、审批键值、回到上一题、下载和停止。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";
import type { FileRef, RunView, WebState } from "@shared/web-api";
import { useWebStore } from "../stores/web-store";
import { useSettingsStore } from "../stores/settings-store";
import { webClient } from "../utils/web-bridge";
import WorkspacePage from "../pages/WorkspacePage.vue";

let wrapper: ReturnType<typeof mount> | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  wrapper?.unmount();
  wrapper = undefined;
  document.body.innerHTML = "";
});

function makeRun(partial: Partial<RunView> & Pick<RunView, "id" | "phase">): RunView {
  return {
    text: "",
    inputs: [],
    answer: "",
    results: [],
    startedAt: "2026-12-14T00:00:00.000Z",
    ...partial,
  };
}

function makeState(partial: Partial<WebState> = {}): WebState {
  return {
    bootId: "boot-1",
    seq: 1,
    runs: [],
    before: null,
    session: {
      sessionId: "s1",
      sessionName: "当前",
      thinkingLevel: "off",
      executionMode: "approval",
      modelReady: true,
      head: null,
    },
    pending: null,
    office: "ready",
    mock: false,
    ...partial,
  };
}

async function mountRoom(): Promise<{
  store: ReturnType<typeof useWebStore>;
}> {
  const pinia = createPinia();
  setActivePinia(pinia);
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<div />" } },
      { path: "/workspace", component: { template: "<div />" } },
      { path: "/settings", component: { template: "<div />" } },
    ],
  });
  await router.push("/workspace");
  await router.isReady();
  wrapper = mount(WorkspacePage, {
    attachTo: document.body,
    global: { plugins: [pinia, router] },
  });
  return { store: useWebStore() };
}

function buttonNamed(name: string) {
  const found = wrapper?.findAll("button").find((item) => item.text().trim() === name);
  if (!found) throw new Error(`missing button ${name}`);
  return found;
}

describe("Agent workspace", () => {
  it("switches the model and its supported thinking level in place with the existing draft, files and head", async () => {
    const { store } = await mountRoom();
    const settings = useSettingsStore();
    vi.spyOn(settings, "refreshModels").mockResolvedValue();
    settings.models = [
      { provider: "first", id: "chat", reasoning: false, thinkingLevels: ["off"] },
      { provider: "second", id: "chat", reasoning: true, thinkingLevels: ["off", "high"] },
    ];
    const command = vi.spyOn(webClient, "command");
    const current = makeState();
    current.session.model = { provider: "first", id: "chat" };
    current.session.head = "old";
    current.runs = [makeRun({ id: "old", phase: "completed", answer: "上轮结果" })];
    store.state = current;
    store.connection = "online";
    store.draft.text = "继续检查";
    store.draft.files.push({
      localId: "draft-upload", name: "清单.txt", state: "ready",
      file: { id: "list", name: "清单.txt", source: "upload", kind: "text", size: 8 },
    });
    vi.spyOn(webClient, "state").mockImplementation(async () => store.state!);
    const applied = { ...current.session, model: { provider: "second", id: "chat" }, head: null };
    const changes = vi.spyOn(webClient, "settings")
      .mockResolvedValueOnce(applied)
      .mockResolvedValueOnce({ ...applied, thinkingLevel: "high" });
    await nextTick();
    expect(wrapper!.text()).toContain("Agent 对话");
    expect(wrapper!.text()).not.toContain("写作助手");
    await wrapper!.get(".model-btn").trigger("click");
    await flushPromises();
    const search = wrapper!.get("input[aria-label='搜索模型']");
    await search.setValue("second/chat");
    expect(wrapper!.findAll(".model-option")).toHaveLength(1);
    await wrapper!.get(".model-option").trigger("click");
    await flushPromises();
    expect(changes).toHaveBeenCalledWith({ type: "set_model", sessionId: "s1", provider: "second", modelId: "chat" });
    expect(store.state?.session.model?.provider).toBe("second");
    expect(wrapper!.find("dialog").exists()).toBe(false);
    await wrapper!.get(".thinking-btn").trigger("click");
    await flushPromises();
    expect(wrapper!.findAll(".thinking-choice").map((item) => item.attributes("data-level"))).toEqual(["off", "high"]);
    await wrapper!.get('[data-level="high"]').trigger("click");
    await flushPromises();
    expect(changes).toHaveBeenCalledWith({ type: "set_thinking_level", sessionId: "s1", level: "high" });
    expect(wrapper!.get(".thinking-btn").text()).toContain("高");
    expect(store.state?.session.head).toBe("old");
    expect(store.state?.session.sessionId).toBe("s1");
    expect(store.draft.text).toBe("继续检查");
    expect(store.draft.files[0]?.file?.id).toBe("list");
    expect(wrapper!.text()).toContain("上轮结果");
    expect(command).not.toHaveBeenCalled();
  });

  it("disables session controls while running and refuses changes to a different tab's active session", async () => {
    const { store } = await mountRoom();
    const current = makeState();
    current.session.model = { provider: "first", id: "chat" };
    current.runs = [makeRun({ id: "one", phase: "running" })];
    store.state = current;
    store.connection = "online";
    await nextTick();
    for (const selector of [".model-btn", ".thinking-btn", ".mode"]) {
      expect(wrapper!.get(selector).attributes("disabled")).toBeDefined();
    }
    store.state.runs[0]!.phase = "completed";
    const settings = vi.spyOn(webClient, "settings");
    const other = makeState({ session: { ...current.session, sessionId: "s2" }, seq: 3 });
    vi.spyOn(webClient, "state").mockResolvedValue(other);
    vi.spyOn(webClient, "sessions").mockResolvedValue({ sessions: [], before: null });
    expect(await store.changeSession({ type: "thinking", level: "high" })).toBe(false);
    expect(settings).not.toHaveBeenCalled();
    expect(store.state.session.sessionId).toBe("s2");
  });

  it("opens the model picker by slash command without sending anything or losing focus on Escape", async () => {
    const { store } = await mountRoom();
    vi.spyOn(useSettingsStore(), "refreshModels").mockResolvedValue();
    const submit = vi.spyOn(store, "submit").mockResolvedValue();
    store.state = makeState();
    store.connection = "online";
    const input = wrapper!.get("textarea");
    await input.setValue("/model");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(submit).not.toHaveBeenCalled();
    expect(store.draft.text).toBe("");
    const search = wrapper!.get("[aria-label='搜索模型']");
    expect(document.activeElement).toBe(search.element);
    await search.trigger("keydown", { key: "Escape" });
    expect(wrapper!.find("dialog").exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper!.get(".model-btn").element);
  });

  it("lets the user complete a writing example before sending", async () => {
    const { store } = await mountRoom();
    const submit = vi.spyOn(store, "submit").mockResolvedValue(undefined);
    store.state = makeState();
    store.connection = "online";
    await nextTick();
    await wrapper!.get(".commands").trigger("click");
    await buttonNamed("写一篇稿子").trigger("click");
    const input = wrapper!.get("textarea");
    expect(input.element.value).toContain("主题是");
    expect(document.activeElement).toBe(input.element);
    expect(submit).not.toHaveBeenCalled();
    await input.setValue("请写一篇关于故乡的稿子");
    await wrapper!.get(".commands").trigger("click");
    expect(wrapper!.text()).not.toContain("润色文稿");
    await wrapper!.get(".commands").trigger("click");
    expect(store.draft.text).toBe("请写一篇关于故乡的稿子");
    await buttonNamed("发送").trigger("click");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("filters the conversation drawer and restores focus after Escape", async () => {
    const { store } = await mountRoom();
    store.state = makeState();
    const date = "2026-12-14T00:00:00.000Z";
    store.sessions = [
      { id: "s1", title: "读书笔记", created: date, modified: date },
      { id: "s2", title: "活动致辞", created: date, modified: date },
    ];
    await nextTick();
    const menu = wrapper!.get("[aria-label='打开对话列表']");
    await menu.trigger("click");
    expect(menu.attributes("aria-expanded")).toBe("true");
    const search = wrapper!.get("[aria-label='搜索对话']");
    await search.setValue("致辞");
    expect(wrapper!.find("[data-session-id='s1']").exists()).toBe(false);
    expect(wrapper!.get("[data-session-id='s2']").text()).toBe("活动致辞");
    await search.trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(menu.attributes("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menu.element);
  });

  it("restores an interrupted message and its file only into an empty draft", async () => {
    const { store } = await mountRoom();
    const submit = vi.spyOn(store, "submit").mockResolvedValue(undefined);
    const input: FileRef = { id: "file1", name: "自传.docx", size: 123, kind: "file", source: "upload" };
    store.state = makeState({ runs: [makeRun({ id: "r1", text: "补充一段", inputs: [input], phase: "interrupted" })] });
    store.draft.text = "我在写另一篇";
    await nextTick();
    await buttonNamed("重新编辑").trigger("click");
    expect(store.draft.text).toBe("我在写另一篇");
    expect(store.draft.files).toHaveLength(0);
    await wrapper!.get("textarea").setValue("");
    await buttonNamed("重新编辑").trigger("click");
    expect(store.draft.text).toBe("补充一段");
    expect(store.draft.files[0]?.file).toEqual(input);
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps stop disabled once the server is stopping, until the terminal frame", async () => {
    const { store } = await mountRoom();
    store.connection = "online";
    store.draft.text = "下一条";
    store.state = makeState({ runs: [makeRun({ id: "r", phase: "stopping" })] });
    await nextTick();
    expect(buttonNamed("正在停止").attributes("disabled")).toBeDefined();
    expect(wrapper!.find("button.send").exists()).toBe(false);
    store.state = makeState({ runs: [makeRun({ id: "r", phase: "cancelled" })] });
    await nextTick();
    expect(buttonNamed("发送").attributes("disabled")).toBeUndefined();
    expect(store.draft.text).toBe("下一条");
  });

  it("does not send while a Chinese IME composition is active", async () => {
    const { store } = await mountRoom();
    const submit = vi.spyOn(store, "submit").mockResolvedValue(undefined);
    store.state = makeState();
    store.connection = "online";
    store.submitting = false;
    store.stopping = false;
    store.draft.text = "写稿";
    store.draft.files.splice(0, store.draft.files.length);
    await nextTick();

    const textarea = wrapper!.get("textarea");
    await textarea.trigger("keydown", { key: "Enter", isComposing: true });
    await textarea.trigger("keydown", { key: "Enter", keyCode: 229 });
    await textarea.trigger("keydown", { key: "Enter", shiftKey: true });
    expect(submit).not.toHaveBeenCalled();

    await textarea.trigger("keydown", { key: "Enter" });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("keeps typing after an attachment failure and removes only that file", async () => {
    const { store } = await mountRoom();
    const removeFile = vi.spyOn(store, "removeFile");
    const ready: FileRef = {
      id: "f-ok",
      name: "纪要.docx",
      kind: "file",
      size: 20,
      source: "upload",
    };
    store.state = makeState();
    store.connection = "online";
    store.draft = {
      text: "已有正文",
      files: [
        { localId: "bad", name: "空记录.txt", state: "failed", error: "上传失败" },
        { localId: "ok", name: "纪要.docx", state: "ready", file: ready },
      ],
    };
    await nextTick();

    expect(wrapper!.text()).toContain("失败");
    expect(wrapper!.text()).toContain("上传失败");
    expect(wrapper!.text()).toContain("纪要.docx");
    expect(wrapper!.get("textarea").attributes("disabled")).toBeUndefined();

    await wrapper!.get("textarea").setValue("已有正文，继续写");
    expect(store.draft.text).toBe("已有正文，继续写");
    await wrapper!.get("[aria-label='移除 空记录.txt']").trigger("click");
    expect(removeFile).toHaveBeenCalledWith("bad");
    expect(removeFile).not.toHaveBeenCalledWith("ok");
    expect(wrapper!.text()).toContain("纪要.docx");
  });

  it("tells the user when the chosen file is empty", async () => {
    const { store } = await mountRoom();
    const addFiles = vi.spyOn(store, "addFiles").mockResolvedValue(undefined);
    store.state = makeState();
    store.draft = { text: "", files: [] };
    await nextTick();

    const input = wrapper!.get("input[type='file']");
    const blank = new File([], "空白.txt", { type: "text/plain" });
    Object.defineProperty(input.element, "files", {
      configurable: true,
      value: {
        0: blank,
        length: 1,
        item: (index: number) => (index === 0 ? blank : null),
      },
    });
    await input.trigger("change");
    expect(wrapper!.text()).toContain("空文件");
    expect(addFiles).not.toHaveBeenCalled();
  });

  it("maps approval buttons onto answers.approval", async () => {
    const { store } = await mountRoom();
    const respond = vi.spyOn(store, "respond").mockResolvedValue(undefined);
    store.state = makeState({
      pending: {
        id: "req-1",
        purpose: "tool_approval",
        questions: [
          {
            id: "approval",
            header: "工具审批",
            question: "bash 想执行：echo hi。原因：目录外写入。是否允许本次执行？",
            options: [
              { label: "允许执行" },
              { label: "拒绝" },
            ],
          },
        ],
      },
    });
    store.answers = {};
    await nextTick();

    expect(wrapper!.get(".approval-card").find("textarea").exists()).toBe(false);
    expect(wrapper!.text()).toContain("只对这一次生效");
    await buttonNamed("允许这一次").trigger("click");
    expect(respond).toHaveBeenCalledWith({
      id: "req-1",
      answers: { approval: "允许执行" },
    });
    expect(wrapper!.text()).toContain("允许这一次");

    await flushPromises();
    respond.mockClear();
    await buttonNamed("拒绝").trigger("click");
    expect(respond).toHaveBeenCalledWith({
      id: "req-1",
      answers: { approval: "拒绝" },
    });
  });

  it("returns to the previous question with the answer kept", async () => {
    const { store } = await mountRoom();
    store.state = makeState({
      pending: {
        id: "q-1",
        questions: [
          {
            id: "tone",
            header: "语气",
            question: "用什么语气？",
            options: [{ label: "正式" }, { label: "口语" }],
          },
          {
            id: "length",
            header: "篇幅",
            question: "写多长？",
            options: [{ label: "一页" }, { label: "两页" }],
          },
        ],
      },
    });
    store.questionIndex = 0;
    store.answers = {};
    await nextTick();

    await buttonNamed("正式").trigger("click");
    await buttonNamed("继续").trigger("click");
    expect(wrapper!.text()).toContain("写多长？");
    await buttonNamed("上一题").trigger("click");
    expect(wrapper!.text()).toContain("用什么语气？");
    const formal = wrapper!.findAll("button.option-chip").find((item) => item.text().includes("正式"));
    expect(formal?.classes()).toContain("active");
    expect(store.questionIndex).toBe(0);
    expect(store.answers.tone).toBe("正式");
  });

  it("downloads the file card and ignores a path written in the answer", async () => {
    const { store } = await mountRoom();
    const download = vi.spyOn(store, "download").mockResolvedValue(undefined);
    const result: FileRef = {
      id: "file-1",
      name: "发言稿.docx",
      kind: "file",
      size: 2048,
      source: "result",
    };
    store.state = makeState({
      runs: [
        makeRun({
          id: "r1",
          phase: "completed",
          endedAt: "2026-12-14T00:01:00.000Z",
          text: "写发言稿",
          answer: "见 [发言稿.docx](file:///C:/secret/发言稿.docx)",
          results: [result],
        }),
      ],
    });
    await nextTick();

    await wrapper!.get("button.download-file").trigger("click");
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith(result);
    expect(wrapper!.find("a[href^='file:']").exists()).toBe(false);
    const link = wrapper!.find("a");
    if (link.exists()) await link.trigger("click");
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("shows 正在停止 and does not start another task", async () => {
    const { store } = await mountRoom();
    const stop = vi.spyOn(store, "stop").mockResolvedValue(undefined);
    const submit = vi.spyOn(store, "submit").mockResolvedValue(undefined);
    const select = vi.spyOn(store, "select").mockResolvedValue(undefined);
    store.sessions = [
      {
        id: "s1",
        title: "当前",
        created: "2026-12-14T00:00:00.000Z",
        modified: "2026-12-14T00:00:00.000Z",
      },
      {
        id: "s2",
        title: "另一篇",
        created: "2026-12-14T00:00:00.000Z",
        modified: "2026-12-14T00:00:00.000Z",
      },
    ];
    store.state = makeState({
      runs: [makeRun({ id: "r-live", phase: "running", answer: "写到一半" })],
    });
    store.draft.text = "再写一条";
    store.submitting = false;
    store.stopping = false;
    await nextTick();

    expect(wrapper!.text()).toContain("运行中");
    await buttonNamed("停止").trigger("click");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(wrapper!.text()).toContain("正在停止");

    await wrapper!.get("textarea").trigger("keydown", { key: "Enter" });
    expect(submit).not.toHaveBeenCalled();

    await wrapper!.get("[data-session-id='s2']").trigger("click");
    expect(select).not.toHaveBeenCalled();
    expect(wrapper!.text()).toContain("请先停止或等这次完成");
  });
});
