/**
 * Composer draft store (PiX): hoists the composer input text and attachments
 * out of CenterPanel so they survive component unmounts (route switches to
 * settings/home and back, and the v-if swaps that recreate the textarea:
 * task center, plan clarification). The textarea binds v-model; nothing
 * writes its DOM value imperatively, so the visible draft can never desync
 * from the state sendMessage reads (the old uncontrolled textarea came back
 * empty from a v-if swap while the ref still held text, which made the send
 * button fire the invisible draft).
 *
 * Drafts are keyed by session file (fallback: session id). Switching session,
 * or project loads that slot; unmounting CenterPanel keeps the
 * current slot so a task-center v-if does not wipe the draft. inputText and
 * attachments stay plain refs so storeToRefs / v-model keep working.
 */
import { defineStore } from "pinia";
import { computed, reactive, ref, watch } from "vue";
import { WEB_LIMITS, type DraftFile, type FileRef, type PromptRequest, type WebDraft } from "@shared/web-api";

export interface ChatAttachment {
  path: string;
  name: string;
  base64?: string;
  mimeType?: string;
}

interface ComposerDraft {
  inputText: string;
  attachments: ChatAttachment[];
}

function draftKey(sessionFile: string | undefined, sessionId: string | undefined): string {
  const file = (sessionFile ?? "").replace(/\\/g, "/").toLowerCase();
  if (file) return `file:${file}`;
  const id = (sessionId ?? "").trim();
  if (id) return `id:${id}`;
  return "empty";
}

const COMPOSER_DRAFT_MAX_SLOTS = 16;

export const WEB_DRAFT_STORAGE_KEY = "pix.web.drafts";
export const WEB_DRAFT_STORAGE_WARNING = "草稿只保存在当前页面，刷新后不能恢复。";

function touchLru(keys: string[], active: string, limit: number, drop: (key: string) => void): string[] {
  const next = keys.filter((item) => item !== active);
  next.push(active);
  while (next.length > limit) {
    const oldest = next.shift();
    if (oldest !== undefined && oldest !== active) drop(oldest);
  }
  return next;
}

export const useComposerStore = defineStore("composer", () => {
  const inputText = ref("");
  const attachments = ref<ChatAttachment[]>([]);
  const drafts = ref<Record<string, ComposerDraft>>({});
  const lruKeys = ref<string[]>([]);
  const activeKey = ref("empty");

  function touchKey(key: string): void {
    lruKeys.value = touchLru(lruKeys.value, key, COMPOSER_DRAFT_MAX_SLOTS, (oldest) => {
      delete drafts.value[oldest];
    });
  }

  function snapshotActive(): void {
    const hasText = inputText.value.length > 0;
    const hasAttachments = attachments.value.length > 0;
    if (!hasText && !hasAttachments) {
      delete drafts.value[activeKey.value];
      lruKeys.value = lruKeys.value.filter((item) => item !== activeKey.value);
      return;
    }
    drafts.value[activeKey.value] = {
      inputText: inputText.value,
      attachments: [...attachments.value],
    };
    touchKey(activeKey.value);
  }

  function loadKey(key: string): void {
    const draft = drafts.value[key];
    inputText.value = draft?.inputText ?? "";
    attachments.value = draft ? [...draft.attachments] : [];
    if (draft) touchKey(key);
  }

  function bindSession(sessionFile: string | undefined, sessionId: string | undefined): void {
    const next = draftKey(sessionFile, sessionId);
    if (next === activeKey.value) return;
    snapshotActive();
    activeKey.value = next;
    loadKey(next);
  }

  function clearDraft(): void {
    inputText.value = "";
    attachments.value = [];
    delete drafts.value[activeKey.value];
    lruKeys.value = lruKeys.value.filter((item) => item !== activeKey.value);
  }

  return { inputText, attachments, bindSession, clearDraft };
});

export interface WebQuestionDraft {
  requestId: string;
  questionIndex: number;
  answers: Record<string, string>;
}

interface MemorySlot {
  text: string;
  files: DraftFile[];
  unfiled?: boolean;
  unconfirmed?: PromptRequest;
  questions?: WebQuestionDraft;
}

interface UploadHandle {
  sessionId: string;
  controller: AbortController;
  file: File;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function cloneRef(file: FileRef): FileRef {
  return { id: file.id, name: file.name, kind: file.kind, size: file.size, source: file.source };
}

function cloneDraftFile(file: DraftFile): DraftFile {
  const next: DraftFile = { localId: file.localId, name: file.name, state: file.state };
  if (file.file) next.file = cloneRef(file.file);
  if (file.error) next.error = file.error;
  return next;
}

function cloneRequest(request: PromptRequest): PromptRequest {
  return {
    type: "prompt",
    sessionId: request.sessionId,
    requestId: request.requestId,
    base: request.base,
    message: request.message,
    fileIds: [...request.fileIds],
  };
}

function stripConfirmed(text: string, message: string): string {
  if (text === message) return "";
  if (message.length > 0 && text.startsWith(message)) return text.slice(message.length).replace(/^\r?\n/, "");
  return text;
}

function readFileRef(value: unknown): FileRef | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || typeof value.name !== "string" || typeof value.size !== "number") return null;
  if (value.kind !== "text" && value.kind !== "image" && value.kind !== "file") return null;
  if (value.source !== "upload" && value.source !== "result") return null;
  return { id: value.id, name: value.name, kind: value.kind, size: value.size, source: value.source };
}

function readRequest(value: unknown): PromptRequest | null {
  if (!isRecord(value) || value.type !== "prompt") return null;
  if (typeof value.sessionId !== "string" || typeof value.requestId !== "string" || typeof value.message !== "string") return null;
  if (value.base !== null && typeof value.base !== "string") return null;
  if (!Array.isArray(value.fileIds) || !value.fileIds.every((id) => typeof id === "string")) return null;
  return {
    type: "prompt",
    sessionId: value.sessionId,
    requestId: value.requestId,
    base: value.base,
    message: value.message,
    fileIds: [...value.fileIds],
  };
}

function readQuestions(value: unknown): WebQuestionDraft | null {
  if (!isRecord(value) || typeof value.requestId !== "string" || typeof value.questionIndex !== "number") return null;
  if (!isRecord(value.answers)) return null;
  const answers: Record<string, string> = {};
  for (const [key, answer] of Object.entries(value.answers)) {
    if (typeof answer === "string") answers[key] = answer;
  }
  return { requestId: value.requestId, questionIndex: value.questionIndex, answers };
}

function readSlot(value: unknown): MemorySlot | null {
  if (!isRecord(value) || typeof value.text !== "string" || !Array.isArray(value.files)) return null;
  const files: DraftFile[] = [];
  for (const item of value.files) {
    if (!isRecord(item) || typeof item.localId !== "string" || typeof item.name !== "string" || item.state !== "ready") continue;
    const file = readFileRef(item.file);
    if (!file) continue;
    files.push({ localId: item.localId, name: item.name, state: "ready", file });
  }
  const request = readRequest(value.unconfirmed);
  const questions = readQuestions(value.questions);
  return {
    text: value.text,
    files,
    ...(value.unfiled === true ? { unfiled: true } : {}),
    ...(request ? { unconfirmed: request } : {}),
    ...(questions ? { questions } : {}),
  };
}

export const useWebComposerStore = defineStore("web-composer", () => {
  const draft = reactive<WebDraft>({ text: "", files: [] });
  const slots = ref<Record<string, MemorySlot>>({});
  const lru = ref<string[]>([]);
  const activeId = ref<string | null>(null);
  let unfiled = false;
  const hasDrafts = computed(() => Object.values(slots.value).some(
    (slot) => slot.text || slot.files.length || slot.unconfirmed || slot.questions,
  ));
  const recoverable = computed(() => {
    for (const id of [...lru.value].reverse()) {
      const slot = slots.value[id];
      if (id !== activeId.value && slot?.unfiled && slot.text && !slot.unconfirmed) {
        return { id, text: slot.text, hasFiles: slot.files.length > 0 };
      }
    }
    return null;
  });
  const persistError = ref<string | null>(null);
  const handles = new Map<string, UploadHandle>();
  let hydrating = false;

  function readStorage(): void {
    try {
      const raw = sessionStorage.getItem(WEB_DRAFT_STORAGE_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isRecord(parsed.slots) || !Array.isArray(parsed.lru)) return;
      const next: Record<string, MemorySlot> = {};
      for (const [id, value] of Object.entries(parsed.slots)) {
        const slot = readSlot(value);
        if (slot) next[id] = slot;
      }
      slots.value = next;
      lru.value = parsed.lru.filter((id): id is string => typeof id === "string" && next[id] !== undefined);
    } catch {
      persistError.value = WEB_DRAFT_STORAGE_WARNING;
    }
  }

  function persist(): void {
    try {
      const stored: Record<string, MemorySlot> = {};
      for (const id of lru.value) {
        const slot = slots.value[id];
        if (!slot) continue;
        const files = slot.files.flatMap((file) => (file.state === "ready" && file.file ? [cloneDraftFile(file)] : []));
        const unconfirmed = slot.unconfirmed ? cloneRequest(slot.unconfirmed) : undefined;
        const questions = slot.questions
          ? { requestId: slot.questions.requestId, questionIndex: slot.questions.questionIndex, answers: { ...slot.questions.answers } }
          : undefined;
        if (!slot.text && files.length === 0 && !unconfirmed && !questions) continue;
        stored[id] = { text: slot.text, files, unfiled: slot.unfiled, unconfirmed, questions };
      }
      sessionStorage.setItem(
        WEB_DRAFT_STORAGE_KEY,
        JSON.stringify({ slots: stored, lru: lru.value.filter((id) => stored[id] !== undefined) }),
      );
      persistError.value = null;
    } catch {
      persistError.value = WEB_DRAFT_STORAGE_WARNING;
    }
  }

  function snapshotActive(): void {
    if (hydrating) return;
    const id = activeId.value;
    if (!id) return;
    const previous = slots.value[id];
    const hasText = draft.text.length > 0;
    const hasFiles = draft.files.length > 0;
    const hasUnconfirmed = draft.unconfirmed !== undefined;
    const hasQuestions = previous?.questions !== undefined;
    if (!hasText && !hasFiles && !hasUnconfirmed && !hasQuestions) {
      delete slots.value[id];
      lru.value = lru.value.filter((key) => key !== id);
      persist();
      return;
    }
    slots.value[id] = {
      text: draft.text,
      files: draft.files.map(cloneDraftFile),
      unfiled: unfiled || undefined,
      unconfirmed: draft.unconfirmed ? cloneRequest(draft.unconfirmed) : undefined,
      questions: previous?.questions,
    };
    lru.value = touchLru(lru.value, id, WEB_LIMITS.draftSlots, (oldest) => {
      delete slots.value[oldest];
    });
    persist();
  }

  function bind(sessionId: string, empty: boolean): void {
    if (!sessionId) return;
    if (sessionId === activeId.value) {
      if (unfiled !== empty) {
        unfiled = empty;
        snapshotActive();
      }
      return;
    }
    snapshotActive();
    hydrating = true;
    activeId.value = sessionId;
    unfiled = empty;
    const slot = slots.value[sessionId];
    draft.text = slot?.text ?? "";
    draft.files.splice(0, draft.files.length, ...(slot?.files ?? []).map(cloneDraftFile));
    if (slot?.unconfirmed) draft.unconfirmed = cloneRequest(slot.unconfirmed);
    else delete draft.unconfirmed;
    hydrating = false;
  }

  function recoverText(id: string): void {
    const old = recoverable.value;
    if (!activeId.value || !old || old.id !== id || draft.text || draft.files.length || draft.unconfirmed) return;
    // 旧空会话没有可回到的历史记录。只经用户确认取回文字，附件 ID 不能跨会话复用。
    draft.text = old.text;
    delete slots.value[id];
    lru.value = lru.value.filter((item) => item !== id);
    persist();
  }

  function ensureSlot(sessionId: string): MemorySlot {
    const existing = slots.value[sessionId];
    if (existing) return existing;
    const created: MemorySlot = { text: "", files: [] };
    slots.value[sessionId] = created;
    lru.value = touchLru(lru.value, sessionId, WEB_LIMITS.draftSlots, (oldest) => {
      delete slots.value[oldest];
    });
    return created;
  }

  function findEntry(sessionId: string, localId: string): DraftFile | undefined {
    const list = sessionId === activeId.value ? draft.files : slots.value[sessionId]?.files;
    return list?.find((file) => file.localId === localId);
  }

  function beginFile(sessionId: string, file: File): { localId: string; signal: AbortSignal } {
    const localId = crypto.randomUUID();
    const controller = new AbortController();
    handles.set(localId, { sessionId, controller, file });
    const entry: DraftFile = { localId, name: file.name, state: "uploading" };
    if (sessionId === activeId.value) draft.files.push(entry);
    else {
      ensureSlot(sessionId).files.push(entry);
      persist();
    }
    return { localId, signal: controller.signal };
  }

  function finishFile(sessionId: string, localId: string, ref: FileRef): void {
    const handle = handles.get(localId);
    if (!handle || handle.sessionId !== sessionId) return;
    handles.delete(localId);
    const entry = findEntry(sessionId, localId);
    if (!entry) return;
    entry.state = "ready";
    entry.file = cloneRef(ref);
    delete entry.error;
    if (sessionId !== activeId.value) persist();
  }

  function failFile(sessionId: string, localId: string, message: string): void {
    const handle = handles.get(localId);
    if (handle?.sessionId === sessionId) handles.delete(localId);
    const entry = findEntry(sessionId, localId);
    if (!entry) return;
    entry.state = "failed";
    entry.error = message;
    delete entry.file;
    if (sessionId !== activeId.value) persist();
  }

  function removeFile(localId: string): void {
    const handle = handles.get(localId);
    if (handle) {
      handle.controller.abort();
      handles.delete(localId);
    }
    const index = draft.files.findIndex((file) => file.localId === localId);
    if (index >= 0) draft.files.splice(index, 1);
    for (const slot of Object.values(slots.value)) {
      slot.files = slot.files.filter((file) => file.localId !== localId);
    }
    if (activeId.value) snapshotActive();
  }

  function setUnconfirmed(sessionId: string, request: PromptRequest): void {
    const copy = cloneRequest(request);
    if (sessionId === activeId.value) {
      draft.unconfirmed = copy;
      return;
    }
    ensureSlot(sessionId).unconfirmed = copy;
    persist();
  }

  function clearUnconfirmed(sessionId: string, requestId: string): void {
    if (sessionId === activeId.value && draft.unconfirmed?.requestId === requestId) {
      delete draft.unconfirmed;
      return;
    }
    const slot = slots.value[sessionId];
    if (slot?.unconfirmed?.requestId !== requestId) return;
    delete slot.unconfirmed;
    persist();
  }

  function consume(sessionId: string, request: PromptRequest): void {
    // A WS update and the HTTP receipt can acknowledge the same submission.
    if (unconfirmed(sessionId)?.requestId !== request.requestId) return;
    const ids = new Set(request.fileIds);
    if (sessionId === activeId.value) {
      draft.text = stripConfirmed(draft.text, request.message);
      const kept = draft.files.filter((file) => !(file.file && ids.has(file.file.id)));
      draft.files.splice(0, draft.files.length, ...kept);
      if (draft.unconfirmed?.requestId === request.requestId) delete draft.unconfirmed;
      return;
    }
    const slot = slots.value[sessionId];
    if (!slot) return;
    slot.text = stripConfirmed(slot.text, request.message);
    slot.files = slot.files.filter((file) => !(file.file && ids.has(file.file.id)));
    if (slot.unconfirmed?.requestId === request.requestId) delete slot.unconfirmed;
    persist();
  }

  function unconfirmed(sessionId: string): PromptRequest | undefined {
    const value = sessionId === activeId.value ? draft.unconfirmed : slots.value[sessionId]?.unconfirmed;
    return value ? cloneRequest(value) : undefined;
  }

  function setQuestions(sessionId: string, value: WebQuestionDraft | null): void {
    if (sessionId === activeId.value) snapshotActive();
    if (!value) {
      const slot = slots.value[sessionId];
      if (!slot?.questions) return;
      delete slot.questions;
      persist();
      return;
    }
    const slot = ensureSlot(sessionId);
    slot.questions = { requestId: value.requestId, questionIndex: value.questionIndex, answers: { ...value.answers } };
    lru.value = touchLru(lru.value, sessionId, WEB_LIMITS.draftSlots, (oldest) => {
      delete slots.value[oldest];
    });
    persist();
  }

  function questions(sessionId: string): WebQuestionDraft | undefined {
    const value = slots.value[sessionId]?.questions;
    if (!value) return undefined;
    return { requestId: value.requestId, questionIndex: value.questionIndex, answers: { ...value.answers } };
  }

  function clearAll(): void {
    for (const handle of handles.values()) handle.controller.abort();
    handles.clear();
    activeId.value = null;
    hydrating = true;
    draft.text = "";
    draft.files.splice(0, draft.files.length);
    delete draft.unconfirmed;
    hydrating = false;
    slots.value = {};
    lru.value = [];
    try {
      sessionStorage.removeItem(WEB_DRAFT_STORAGE_KEY);
      persistError.value = null;
    } catch {
      persistError.value = WEB_DRAFT_STORAGE_WARNING;
    }
  }

  readStorage();
  watch(draft, () => snapshotActive(), { deep: true, flush: "sync" });

  return {
    draft,
    hasDrafts,
    recoverable,
    recoverText,
    persistError,
    bind,
    beginFile,
    finishFile,
    failFile,
    removeFile,
    setUnconfirmed,
    clearUnconfirmed,
    consume,
    unconfirmed,
    setQuestions,
    questions,
    clearAll,
  };
});
