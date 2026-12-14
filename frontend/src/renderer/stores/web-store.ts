/**
 * 浏览器会话状态。一个订阅，一份快照，组件不自行重发。
 */
import { computed, reactive, ref, watch } from "vue";
import { defineStore } from "pinia";
import {
  TERMINAL_PHASES,
  WEB_LIMITS,
  type FileRef,
  type PromptRequest,
  type RequestUserInputRequest,
  type RequestUserInputResponse,
  type RunPhase,
  type RunView,
  type SessionRow,
  type ThinkingLevel,
  type WebSession,
  type WebConnection,
  type WebFrame,
  type WebState,
} from "@shared/web-api";
import { webClient, WebResultError, WebUnknownResultError } from "../utils/web-bridge";
import { useWebComposerStore, WEB_DRAFT_STORAGE_WARNING } from "./composer-store";
import { SettingsRequestError, useSettingsStore } from "./settings-store";

type SessionChange =
  | { type: "model"; provider: string; id: string }
  | { type: "thinking"; level: ThinkingLevel }
  | { type: "mode"; mode: WebSession["executionMode"] };

const TERMINAL = new Set<RunPhase>(TERMINAL_PHASES);

function isTerminal(phase: RunPhase): boolean {
  return TERMINAL.has(phase);
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function frameBytes(frame: WebFrame): number {
  return new TextEncoder().encode(JSON.stringify(frame)).byteLength;
}

function copyRef(file: FileRef): FileRef {
  return { id: file.id, name: file.name, kind: file.kind, size: file.size, source: file.source };
}

function activeRun(runs: RunView[]): RunView | null {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index];
    if (run && !isTerminal(run.phase)) return run;
  }
  return null;
}

export const useWebStore = defineStore("web", () => {
  const composer = useWebComposerStore();
  const state = ref<WebState | null>(null);
  const sessions = ref<SessionRow[]>([]);
  const connection = ref<WebConnection>("checking");
  const submitting = ref(false);
  const stopping = ref(false);
  const changing = ref(false);
  const busy = computed(() => submitting.value || stopping.value || !!state.value?.pending ||
    !!(state.value && activeRun(state.value.runs)));
  const error = ref<string | null>(null);
  const answers = reactive<Record<string, string>>({});
  const questionIndex = ref(0);

  let conn = 0;
  let syncToken = 0;
  let listToken = 0;
  let cursor: { bootId: string; seq: number } | null = null;
  let buffer: WebFrame[] = [];
  let bufferBytes = 0;
  let holding = false;
  let overflow = false;
  const sessionsBefore = ref<string | null>(null);
  const hasMoreSessions = computed(() => sessionsBefore.value !== null);
  let unsub: (() => void) | null = null;
  let pollTimer: number | null = null;
  let started = false;
  let pendingKey: string | null = null;
  let restoring = false;
  let stopFlight: Promise<void> | null = null;
  let respondFlight: Promise<void> | null = null;

  function replaceAnswers(next: Record<string, string>): void {
    for (const key of Object.keys(answers)) {
      if (!(key in next)) delete answers[key];
    }
    for (const [key, value] of Object.entries(next)) answers[key] = value;
  }

  function show(err: unknown): void {
    if (isAbort(err)) return;
    error.value = err instanceof WebResultError ? err.message : "结果未知，请核对后再试。";
  }

  function clearPoll(): void {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function ensurePoll(): void {
    const busy = state.value ? activeRun(state.value.runs) !== null : false;
    if (connection.value === "offline" && busy) {
      if (pollTimer !== null) return;
      pollTimer = window.setInterval(() => {
        if (!holding) void pull();
      }, WEB_LIMITS.pollMs);
      return;
    }
    clearPoll();
  }

  function reconcilePending(pending: RequestUserInputRequest | null): void {
    if (!pending) {
      if (pendingKey && state.value) composer.setQuestions(state.value.session.sessionId, null);
      pendingKey = null;
      restoring = true;
      replaceAnswers({});
      questionIndex.value = 0;
      restoring = false;
      return;
    }
    if (pending.id === pendingKey) return;
    pendingKey = pending.id;
    const sessionId = state.value?.session.sessionId;
    const saved = sessionId ? composer.questions(sessionId) : undefined;
    const approval = pending.purpose === "tool_approval" || pending.purpose === "project_agent_trust";
    const allowed = new Set(pending.questions.map((question) => question.id));
    const next: Record<string, string> = {};
    if (!approval && saved && saved.requestId === pending.id) {
      for (const [key, value] of Object.entries(saved.answers)) {
        if (allowed.has(key)) next[key] = value;
      }
    }
    restoring = true;
    replaceAnswers(next);
    questionIndex.value = next && saved && !approval && saved.requestId === pending.id && saved.questionIndex >= 0 && saved.questionIndex < pending.questions.length
      ? saved.questionIndex
      : 0;
    restoring = false;
  }

  function hidePreparing(id: string): void {
    const current = state.value;
    if (!current) return;
    state.value = { ...current, runs: current.runs.filter((run) => run.id !== id || run.phase !== "preparing") };
  }

  function applySnapshot(next: WebState, token: number, mine: number): boolean {
    if (mine !== conn || token !== syncToken) return false;
    const prev = state.value;
    let runs = next.runs.map((run) => ({ ...run }));
    if (prev && next.bootId === prev.bootId && next.seq < prev.seq) return false;
    if (prev && next.bootId === prev.bootId && next.session.sessionId === prev.session.sessionId && next.seq === prev.seq) {
      runs = runs.map((run) => {
        const old = prev.runs.find((item) => item.id === run.id);
        if (old && isTerminal(old.phase) && !isTerminal(run.phase)) return old;
        return run;
      });
    }
    const switched = prev?.session.sessionId !== next.session.sessionId;
    if (switched) pendingKey = null;
    composer.bind(next.session.sessionId, next.session.head === null && !next.runs.length);
    const request = composer.unconfirmed(next.session.sessionId);
    if (request && !runs.some((run) => run.id === request.requestId)) {
      const local = prev?.runs.find((run) => run.id === request.requestId && run.phase === "preparing");
      if (local) runs = [...runs, local];
    }
    // Keep already paged-in history when refreshing the same conversation.
    const overlap = !switched && prev && next.before && runs.length
      ? prev.runs.findIndex((run) => run.id === runs[0]?.id)
      : -1;
    state.value = overlap > 0 && prev
      ? { ...next, runs: [...prev.runs.slice(0, overlap), ...runs], before: prev.before }
      : { ...next, runs };
    cursor = { bootId: next.bootId, seq: next.seq };
    if (request && state.value.runs.some((run) => run.id === request.requestId && run.phase !== "preparing")) {
      composer.consume(request.sessionId, request);
    }
    reconcilePending(next.pending);
    return true;
  }

  function applyRun(frame: Extract<WebFrame, { type: "run" }>): void {
    const current = state.value;
    if (!current) return;
    cursor = { bootId: frame.bootId, seq: frame.seq };
    if (frame.sessionId !== current.session.sessionId) {
      state.value = { ...current, bootId: frame.bootId, seq: frame.seq };
      return;
    }
    const runs = current.runs.slice();
    const index = runs.findIndex((run) => run.id === frame.run.id);
    const receivedBefore = index >= 0 && runs[index]?.phase !== "preparing";
    if (index >= 0) runs[index] = frame.run;
    else runs.push(frame.run);
    const session = { ...current.session };
    if (!receivedBefore) {
      session.head = frame.run.id;
      composer.bind(frame.sessionId, false);
    }
    state.value = { ...current, bootId: frame.bootId, seq: frame.seq, runs, pending: frame.pending, session, usage: frame.usage ?? current.usage };
    const request = composer.unconfirmed(frame.sessionId);
    if (request?.requestId === frame.run.id) composer.consume(frame.sessionId, request);
    reconcilePending(frame.pending);
    if (isTerminal(frame.run.phase)) void reloadSessions();
    ensurePoll();
  }

  function drain(): boolean {
    const frames = buffer.splice(0, buffer.length);
    bufferBytes = 0;
    frames.sort((left, right) => left.seq - right.seq);
    const pending: WebFrame[] = [];
    let resync = false;
    for (const frame of frames) {
      if (frame.type === "ready" || !cursor) continue;
      if (frame.bootId === cursor.bootId && frame.seq <= cursor.seq) continue;
      if (resync || frame.bootId !== cursor.bootId || frame.type === "refresh" || frame.seq > cursor.seq + 1) {
        resync = true;
        pending.push(frame);
        continue;
      }
      if (frame.type === "run") applyRun(frame);
    }
    if (!resync) return false;
    buffer = pending;
    bufferBytes = pending.reduce((sum, frame) => sum + frameBytes(frame), 0);
    return true;
  }

  function pushBuffer(frame: WebFrame): void {
    if (frame.type === "ready") return;
    buffer.push(frame);
    bufferBytes += frameBytes(frame);
    if (buffer.length > WEB_LIMITS.frameBufferCount || bufferBytes > WEB_LIMITS.frameBufferBytes) {
      overflow = true;
      buffer = [];
      bufferBytes = 0;
      if (!holding) void pull();
    }
  }

  async function reloadSessions(): Promise<void> {
    const mine = conn;
    const token = ++listToken;
    try {
      const page = await webClient.sessions();
      if (mine !== conn || token !== listToken) return;
      sessions.value = page.sessions;
      sessionsBefore.value = page.before;
    } catch (err) {
      if (mine !== conn || token !== listToken) return;
      show(err);
    }
  }

  async function finishBuffer(): Promise<void> {
    holding = false;
    if (overflow) {
      overflow = false;
      buffer = [];
      bufferBytes = 0;
      await pull();
      return;
    }
    if (drain()) await pull();
    ensurePoll();
  }

  async function pull(refreshList = false): Promise<void> {
    const mine = conn;
    const token = ++syncToken;
    const beforeSeq = cursor?.seq ?? -1;
    const beforeBoot = cursor?.bootId ?? "";
    holding = true;
    try {
      const previous = state.value;
      const snap = await webClient.state();
      if (mine !== conn || token !== syncToken) return;
      if (applySnapshot(snap, token, mine) && (
        refreshList ||
        previous?.session.sessionId !== snap.session.sessionId ||
        previous?.session.sessionName !== snap.session.sessionName ||
        (previous && activeRun(previous.runs) && !activeRun(snap.runs))
      )) void reloadSessions();
    } catch (err) {
      if (mine !== conn || token !== syncToken) return;
      holding = false;
      if (err instanceof WebResultError && err.code === "UNAUTHENTICATED") {
        connection.value = "login";
        return;
      }
      show(err);
      ensurePoll();
      return;
    }
    if (mine !== conn || token !== syncToken) return;
    holding = false;
    if (overflow) {
      overflow = false;
      buffer = [];
      bufferBytes = 0;
      await pull();
      return;
    }
    const needs = drain();
    const advanced = cursor !== null && (cursor.seq > beforeSeq || cursor.bootId !== beforeBoot);
    if (needs && advanced) {
      await pull();
      return;
    }
    ensurePoll();
  }

  function handleFrame(frame: WebFrame): void {
    if (frame.type === "ready") return;
    if (holding || !cursor || !state.value) {
      pushBuffer(frame);
      return;
    }
    if (frame.bootId === cursor.bootId && frame.seq <= cursor.seq) return;
    if (frame.bootId !== cursor.bootId || frame.seq !== cursor.seq + 1 || frame.type === "refresh") {
      pushBuffer(frame);
      void pull();
      return;
    }
    if (frame.type === "run") applyRun(frame);
  }

  function handleStatus(status: "open" | "offline" | "unauthorized"): void {
    if (status === "unauthorized") {
      conn += 1;
      syncToken += 1;
      holding = false;
      buffer = [];
      bufferBytes = 0;
      connection.value = "login";
      state.value = null;
      sessions.value = [];
      sessionsBefore.value = null;
      cursor = null;
      reconcilePending(null);
      clearPoll();
      return;
    }
    if (status === "open") {
      connection.value = "online";
      clearPoll();
      conn += 1;
      buffer = [];
      bufferBytes = 0;
      overflow = false;
      void pull(true);
      return;
    }
    if (connection.value !== "login") connection.value = "offline";
    ensurePoll();
    if (!state.value && !holding) void pull(true);
  }

  async function adopt(next: WebState): Promise<void> {
    if (cursor?.bootId === next.bootId && next.seq < cursor.seq) return;
    const token = ++syncToken;
    holding = true;
    applySnapshot(next, token, conn);
    await finishBuffer();
  }

  const canSend = computed(() => {
    const current = state.value;
    if (!current) return false;
    if (connection.value === "login" || connection.value === "checking") return false;
    if (changing.value || busy.value || composer.draft.unconfirmed) return false;
    if (!current.session.modelReady) return false;
    const files = composer.draft.files;
    if (files.some((file) => file.state !== "ready")) return false;
    if (files.length > WEB_LIMITS.maxFilesPerPrompt) return false;
    if (files.reduce((sum, row) => sum + (row.file?.size ?? 0), 0) > WEB_LIMITS.uploadTotalBytes) return false;
    const text = composer.draft.text;
    const ready = files.some((file) => file.state === "ready");
    if (!text.trim() && !ready) return false;
    return new TextEncoder().encode(text).length <= WEB_LIMITS.promptUtf8Bytes;
  });

  async function boot(): Promise<void> {
    if (started && unsub) return;
    started = true;
    connection.value = "checking";
    unsub = webClient.connect(handleFrame, handleStatus);
  }

  async function login(token: string): Promise<void> {
    error.value = null;
    try {
      await webClient.login(token);
    } catch (err) {
      connection.value = "login";
      show(err);
      return;
    }
    unsub?.();
    unsub = null;
    conn += 1;
    syncToken += 1;
    started = true;
    connection.value = "checking";
    unsub = webClient.connect(handleFrame, handleStatus);
  }

  async function logout(): Promise<void> {
    let failure: unknown;
    try {
      await webClient.logout();
    } catch (err) {
      failure = err;
    }
    composer.clearAll();
    restoring = true;
    replaceAnswers({});
    questionIndex.value = 0;
    restoring = false;
    pendingKey = null;
    state.value = null;
    sessions.value = [];
    sessionsBefore.value = null;
    cursor = null;
    buffer = [];
    bufferBytes = 0;
    submitting.value = false;
    stopping.value = false;
    holding = false;
    connection.value = "login";
    unsub?.();
    unsub = null;
    started = false;
    clearPoll();
    conn += 1;
    syncToken += 1;
    error.value = null;
    if (failure) show(failure);
  }

  async function sync(): Promise<void> {
    await pull();
  }

  async function changeSession(change: SessionChange): Promise<boolean> {
    const current = state.value;
    if (!current || busy.value || changing.value) return false;
    const { sessionId } = current.session;
    const settings = useSettingsStore();
    changing.value = true;
    error.value = null;
    try {
      let patch: Partial<WebSession>;
      if (change.type === "mode") {
        const saved = await settings.save({ executionMode: change.mode }, sessionId);
        patch = { executionMode: saved.executionMode };
      } else {
        const applied = change.type === "model"
          ? await settings.selectModel(change.provider, change.id, sessionId)
          : await settings.selectThinking(change.level, sessionId);
        if (applied.sessionId !== sessionId) return false;
        patch = { model: applied.model, modelReady: applied.modelReady, thinkingLevel: applied.thinkingLevel };
      }
      const live = state.value;
      if (live?.session.sessionId !== sessionId || live.bootId !== current.bootId) return false;
      // The HTTP acknowledgement has no cursor. Never roll a newer WS snapshot or the message head back.
      if (live.seq === current.seq) live.session = { ...live.session, ...patch };
      if (connection.value === "offline") await pull();
      return true;
    } catch (err) {
      if (err instanceof SettingsRequestError && ["STALE_SESSION", "STORAGE", "BUSY"].includes(err.code)) await pull();
      if (state.value?.session.sessionId === sessionId) {
        error.value = err instanceof Error ? err.message : "更新会话失败，请重试。";
      }
      return false;
    } finally {
      changing.value = false;
    }
  }

  async function loadMoreSessions(): Promise<void> {
    if (!sessionsBefore.value) return;
    const mine = conn;
    const token = ++listToken;
    try {
      const page = await webClient.sessions(sessionsBefore.value);
      if (mine !== conn || token !== listToken) return;
      const seen = new Set(sessions.value.map((row) => row.id));
      for (const row of page.sessions) {
        if (!seen.has(row.id)) sessions.value.push(row);
      }
      sessionsBefore.value = page.before;
    } catch (err) {
      show(err);
    }
  }

  async function loadEarlier(): Promise<void> {
    const current = state.value;
    if (!current?.before) return;
    try {
      const page = await webClient.history(current.session.sessionId, current.before);
      if (state.value?.session.sessionId !== current.session.sessionId) return;
      const seen = new Set(state.value.runs.map((run) => run.id));
      const older = page.runs.filter((run) => !seen.has(run.id));
      state.value = { ...state.value, runs: [...older, ...state.value.runs], before: page.before };
    } catch (err) {
      show(err);
    }
  }

  async function select(id: string | null): Promise<void> {
    const current = state.value;
    if (!current || changing.value) return;
    if (busy.value) {
      error.value = "请先停止或等这次完成";
      return;
    }
    if (id !== null && id === current.session.sessionId) return;
    changing.value = true;
    try {
      const next = id === null
        ? await webClient.command({ type: "new_session", sessionId: current.session.sessionId })
        : await webClient.command({ type: "switch_session", sessionId: current.session.sessionId, targetId: id });
      await adopt(next);
      await reloadSessions();
    } catch (err) {
      show(err);
    } finally {
      changing.value = false;
    }
  }

  async function rename(name: string): Promise<void> {
    const current = state.value;
    if (!current) return;
    if (activeRun(current.runs)) {
      error.value = "请先停止或等这次完成";
      return;
    }
    try {
      const next = await webClient.command({ type: "set_session_name", sessionId: current.session.sessionId, name });
      await adopt(next);
      await reloadSessions();
    } catch (err) {
      show(err);
    }
  }

  async function addFiles(files: File[]): Promise<void> {
    const sessionId = state.value?.session.sessionId;
    if (!sessionId) return;
    let total = composer.draft.files.reduce((sum, file) => sum + (file.file?.size ?? 0), 0);
    for (const file of files) {
      if (sessionId !== state.value?.session.sessionId) return;
      const count = composer.draft.files.length;
      if (count >= WEB_LIMITS.maxFilesPerPrompt) {
        error.value = "一次最多 4 个文件。";
        return;
      }
      if (file.size > WEB_LIMITS.uploadBytes) {
        error.value = `${file.name} 超过大小限制。`;
        return;
      }
      total += file.size;
      if (total > WEB_LIMITS.uploadTotalBytes) {
        error.value = "附件合计超过大小限制。";
        return;
      }
      const started = composer.beginFile(sessionId, file);
      try {
        const ref = await webClient.upload(sessionId, file, started.signal);
        composer.finishFile(sessionId, started.localId, ref);
      } catch (err) {
        if (isAbort(err)) continue;
        const message = err instanceof WebResultError ? err.message : "上传结果未知，请重试。";
        composer.failFile(sessionId, started.localId, message);
        error.value = err instanceof WebResultError ? message : "结果未知，请核对后再试。";
      }
    }
  }

  function removeFile(localId: string): void {
    composer.removeFile(localId);
  }

  async function submit(): Promise<void> {
    const current = state.value;
    if (!current || !canSend.value) return;
    const sessionId = current.session.sessionId;
    const message = composer.draft.text;
    const fileIds = composer.draft.files.flatMap((file) => (file.state === "ready" && file.file ? [file.file.id] : []));
    const inputs = composer.draft.files.flatMap((file) => (file.file && fileIds.includes(file.file.id) ? [copyRef(file.file)] : []));
    const request: PromptRequest = {
      type: "prompt",
      sessionId,
      requestId: crypto.randomUUID(),
      base: current.session.head,
      message,
      fileIds: [...fileIds],
    };
    composer.setUnconfirmed(sessionId, request);
    submitting.value = true;
    error.value = null;
    state.value = {
      ...current,
      runs: [...current.runs, {
        id: request.requestId,
        text: message,
        inputs,
        answer: "",
        results: [],
        phase: "preparing",
        startedAt: new Date().toISOString(),
      }],
    };
    try {
      const receipt = await webClient.command(request);
      if (composer.unconfirmed(sessionId)?.requestId !== request.requestId) return;
      if (state.value?.session.sessionId === sessionId) {
        state.value = { ...state.value, session: { ...state.value.session, head: receipt.runId } };
        composer.bind(sessionId, false);
      }
      composer.consume(sessionId, request);
    } catch (err) {
      if (isAbort(err) || composer.unconfirmed(sessionId)?.requestId !== request.requestId) return;
      if (err instanceof WebUnknownResultError || !(err instanceof WebResultError)) {
        error.value = "结果未知，请核对后再试。";
        return;
      }
      composer.clearUnconfirmed(sessionId, request.requestId);
      hidePreparing(request.requestId);
      error.value = err.message;
      if (err.code === "STALE_SESSION" || err.code === "STALE_HEAD") await pull();
    } finally {
      submitting.value = false;
      ensurePoll();
    }
  }

  async function retryReceipt(): Promise<void> {
    const current = state.value;
    if (!current) return;
    const request = composer.unconfirmed(current.session.sessionId);
    if (!request) return;
    const mine = conn;
    const token = ++syncToken;
    holding = true;
    try {
      const snap = await webClient.state();
      if (!applySnapshot(snap, token, mine)) {
        if (mine === conn && token === syncToken) await finishBuffer();
        return;
      }
    } catch (err) {
      if (mine !== conn || token !== syncToken) return;
      holding = false;
      show(err);
      return;
    }
    if (mine !== conn || token !== syncToken || !state.value) return;
    const found = state.value.runs.some((run) => run.id === request.requestId && run.phase !== "preparing")
      || state.value.session.head === request.requestId;
    if (found) {
      composer.consume(request.sessionId, request);
      await finishBuffer();
      return;
    }
    await finishBuffer();
    if (state.value?.session.sessionId !== request.sessionId || !composer.unconfirmed(request.sessionId)) return;
    try {
      const receipt = await webClient.command(request);
      if (state.value?.session.sessionId === request.sessionId) {
        state.value = { ...state.value, session: { ...state.value.session, head: receipt.runId } };
      }
      composer.consume(request.sessionId, request);
      await pull();
    } catch (err) {
      if (err instanceof WebUnknownResultError || !(err instanceof WebResultError)) {
        error.value = "结果未知，请核对后再试。";
        return;
      }
      composer.clearUnconfirmed(request.sessionId, request.requestId);
      hidePreparing(request.requestId);
      error.value = err.message;
    }
  }

  async function stop(): Promise<void> {
    if (stopFlight) return stopFlight;
    const current = state.value;
    const run = current ? activeRun(current.runs) : null;
    if (!current || !run || run.phase === "stopping") return;
    const sessionId = current.session.sessionId;
    const runId = run.id;
    stopping.value = true;
    stopFlight = (async () => {
      try {
        const result = await webClient.command({ type: "abort", sessionId, runId });
        const next = state.value;
        if (!next || next.session.sessionId !== sessionId) return;
        const live = activeRun(next.runs);
        if (live?.id !== runId) return;
        if (result.phase === "stopping" && live.phase !== "preparing") {
          live.phase = "stopping";
          live.activity = "正在停止";
          next.pending = null;
          reconcilePending(null);
        } else if (isTerminal(result.phase)) {
          await pull();
        }
      } catch (err) {
        show(err);
        await pull();
      } finally {
        stopping.value = false;
        stopFlight = null;
      }
    })();
    return stopFlight;
  }

  async function respond(response: RequestUserInputResponse): Promise<void> {
    if (respondFlight) return respondFlight;
    const current = state.value;
    const pending = current?.pending;
    const run = current ? activeRun(current.runs) : null;
    if (!current || !pending || !run || pending.id !== response.id) return;
    const sessionId = current.session.sessionId;
    const runId = run.id;
    respondFlight = (async () => {
      const live = state.value?.pending;
      if (!live || live.id !== response.id) return;
      try {
        await webClient.command({ type: "respond_user_input", sessionId, runId, response });
        if (state.value?.pending?.id === response.id) {
          state.value = { ...state.value, pending: null };
          reconcilePending(null);
        }
      } catch (err) {
        show(err);
        if (err instanceof WebResultError && err.code === "STALE_INPUT") await pull();
      } finally {
        respondFlight = null;
      }
    })();
    return respondFlight;
  }

  async function download(file: FileRef): Promise<void> {
    const sessionId = state.value?.session.sessionId;
    if (!sessionId) return;
    try {
      await webClient.download(sessionId, file, new AbortController().signal);
    } catch (err) {
      show(err);
    }
  }

  async function exportMarkdown(title: string): Promise<void> {
    const snapshot = state.value;
    if (!snapshot || !snapshot.session.head || busy.value) return;
    const { sessionId, head } = snapshot.session;
    const pages = [snapshot.runs];
    const seen = new Set<string>();
    let before = snapshot.before;
    try {
      while (before) {
        if (seen.has(before)) throw new Error("会话历史分页异常，请刷新后重试。");
        seen.add(before);
        const page = await webClient.history(sessionId, before);
        if (state.value?.session.sessionId !== sessionId || state.value.session.head !== head) {
          throw new Error("会话已改变，请重新导出。");
        }
        pages.push(page.runs);
        before = page.before;
      }
      const sections = ["# " + title];
      for (const run of pages.reverse().flat()) {
        sections.push("## 用户", run.text, ...run.inputs.map((file) => "附件 · " + file.name));
        sections.push("## PiX", run.answer, ...run.results.map((file) => "文件 · " + file.name));
        if (run.phase !== "completed") sections.push(run.failure?.message || "此轮未完成");
      }
      const blob = new Blob([sections.join("\n\n")], { type: "text/markdown;charset=utf-8" });
      const link = document.createElement("a");
      link.download = title.replace(/[\\/:*?"<>|]/g, "_") + ".md";
      link.href = URL.createObjectURL(blob);
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      error.value = err instanceof Error ? err.message : "导出会话失败。";
    }
  }

  function revise(run: RunView): void {
    if (!state.value || activeRun(state.value.runs) || submitting.value) return;
    if (composer.draft.text || composer.draft.files.length || composer.draft.unconfirmed) {
      error.value = "输入框里还有草稿，请先处理草稿再重新编辑。";
      return;
    }
    composer.draft.text = run.text;
    composer.draft.files = run.inputs.map((file) => ({
      localId: crypto.randomUUID(), name: file.name, state: "ready", file: copyRef(file),
    }));
    error.value = run.phase === "failed" || run.phase === "interrupted"
      ? "原消息已放回草稿。请先检查已生成的文件，再决定是否发送。"
      : null;
  }

  function dispose(): void {
    started = false;
    unsub?.();
    unsub = null;
    clearPoll();
    conn += 1;
    syncToken += 1;
    holding = false;
  }

  watch(
    () => JSON.stringify({ index: questionIndex.value, answers }),
    () => {
      if (restoring) return;
      const pending = state.value?.pending;
      const sessionId = state.value?.session.sessionId;
      if (!sessionId || !pending) return;
      if (pending.purpose === "tool_approval" || pending.purpose === "project_agent_trust") return;
      composer.setQuestions(sessionId, {
        requestId: pending.id,
        questionIndex: questionIndex.value,
        answers: { ...answers },
      });
    },
    { flush: "sync" },
  );

  watch(() => composer.persistError, (message) => {
    if (message) error.value = message;
    else if (error.value === WEB_DRAFT_STORAGE_WARNING) error.value = null;
  }, { flush: "sync", immediate: true });

  return {
    state,
    sessions,
    hasMoreSessions,
    connection,
    submitting,
    stopping,
    busy,
    changing,
    changeSession,
    error,
    answers,
    questionIndex,
    draft: composer.draft,
    hasDrafts: computed(() => composer.hasDrafts),
    recoverable: computed(() => composer.recoverable),
    recoverText: composer.recoverText,
    canSend,
    boot,
    login,
    logout,
    sync,
    loadMoreSessions,
    loadEarlier,
    select,
    rename,
    addFiles,
    submit,
    retryReceipt,
    stop,
    respond,
    revise,
    exportMarkdown,
    download,
    removeFile,
    dispose,
  };
});
