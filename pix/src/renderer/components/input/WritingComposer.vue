<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { TERMINAL_PHASES, WEB_LIMITS, type RequestUserInputResponse, type RunPhase } from "@shared/web-api";
import { useWebStore } from "../../stores/web-store";
import ClarificationCard from "./ClarificationCard.vue";

const EXAMPLES = [
  { label: "写一篇稿子", icon: "mdi-pencil-outline", text: "帮我写一篇发言稿，主题是" },
  { label: "整理材料", icon: "mdi-file-multiple-outline", text: "请整理这份材料，提炼出主要内容和需要跟进的事项。" },
  { label: "润色文稿", icon: "mdi-text-box-edit-outline", text: "请帮我润色下面的文稿，保留原意，让表达更自然。\n" },
];
const terminalPhases = new Set<RunPhase>(TERMINAL_PHASES);

const store = useWebStore();
const { state, draft, canSend, submitting, stopping, answers, questionIndex } = storeToRefs(store);

const fileInput = ref<HTMLInputElement | null>(null);
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const dragging = ref(false);
const tooLong = computed(() => new TextEncoder().encode(draft.value.text).length > WEB_LIMITS.promptUtf8Bytes);
const preferNewline = ref(false);
const fileNotice = ref("");
const replaceId = ref<string | null>(null);
const responding = ref(false);
const stopArmed = ref(false);
const dismissedDraft = ref<string | null>(null);

const pending = computed(() => state.value?.pending ?? null);
const isApproval = computed(() => pending.value?.purpose === "tool_approval");
const questions = computed(() => pending.value?.questions ?? []);
const index = computed(() => {
  const total = questions.value.length;
  if (total === 0) return 0;
  const current = questionIndex.value;
  if (current < 0) return 0;
  if (current >= total) return total - 1;
  return current;
});
const question = computed(() => questions.value[index.value] ?? null);
const runsEmpty = computed(() => (state.value?.runs.length ?? 0) === 0 && !pending.value);
const filesReady = computed(() => draft.value.files.every((file) => file.state === "ready"));
const busy = computed(() => {
  const runs = state.value?.runs ?? [];
  return submitting.value || runs.some((run) => !terminalPhases.has(run.phase));
});
const recovery = computed(() => {
  if (busy.value || draft.value.text || draft.value.files.length || draft.value.unconfirmed) return null;
  return store.recoverable?.id === dismissedDraft.value ? null : store.recoverable;
});
const filesTooLarge = computed(() =>
  draft.value.files.reduce((sum, row) => sum + (row.file?.size ?? 0), 0) > WEB_LIMITS.uploadTotalBytes,
);
const sendEnabled = computed(() => canSend.value && filesReady.value && !busy.value && !draft.value.unconfirmed);
const placeholder = computed(() => {
  if (busy.value) return "可以先写下一条，等本次完成后发送";
  if (draft.value.files.length) return "希望我怎么处理这些材料？";
  return runsEmpty.value ? "说说您的想法，或添加一份材料…" : "继续提问，或告诉我哪里需要修改…";
});
const stopInProgress = computed(() => stopArmed.value || stopping.value || state.value?.runs.at(-1)?.phase === "stopping");

watch(() => state.value?.session.sessionId, () => {
  fileNotice.value = "";
  replaceId.value = null;
  dragging.value = false;
});
watch(stopping, (value) => {
  if (!value) stopArmed.value = false;
});
watch(busy, (value) => {
  if (!value) stopArmed.value = false;
});

onMounted(() => {
  if (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches) {
    preferNewline.value = true;
  }
  if (runsEmpty.value && !preferNewline.value) textareaRef.value?.focus({ preventScroll: true });
});

function statusLabel(fileState: "uploading" | "ready" | "failed"): string {
  if (fileState === "uploading") return "上传中";
  if (fileState === "ready") return "已就绪";
  return "失败";
}

function applyExample(text: string): void {
  if (draft.value.text.trim()) return;
  draft.value.text = text;
  textareaRef.value?.focus();
}

function openPicker(localId: string | null): void {
  replaceId.value = localId;
  fileInput.value?.click();
}

function takeFiles(files: File[]): void {
  fileNotice.value = "";
  const empty = files.filter((file) => file.size === 0);
  let usable = files.filter((file) => file.size > 0);
  if (empty.length > 0) {
    const name = empty[0]?.name || "文件";
    fileNotice.value = `「${name}」是空文件，没有内容。请换一份有内容的文件。`;
  }
  const oversized = usable.find((file) => file.size > WEB_LIMITS.uploadBytes);
  if (oversized) {
    fileNotice.value = `「${oversized.name}」太大。请换一个更小的文件。`;
    usable = usable.filter((file) => file.size <= WEB_LIMITS.uploadBytes);
  }
  const kept = draft.value.files.filter((file) => file.localId !== replaceId.value);
  if (usable.length > 0 && kept.length + usable.length > WEB_LIMITS.maxFilesPerPrompt) {
    fileNotice.value = `一次最多 ${WEB_LIMITS.maxFilesPerPrompt} 个文件。请先移除多余的。`;
    usable = usable.slice(0, Math.max(0, WEB_LIMITS.maxFilesPerPrompt - kept.length));
  }
  const replacing = replaceId.value;
  replaceId.value = null;
  if (replacing && usable.length > 0) store.removeFile(replacing);
  if (usable.length > 0) void store.addFiles(usable);
}

function onFileChange(event: Event): void {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  const files = input.files ? Array.from(input.files) : [];
  input.value = "";
  takeFiles(files);
}

function onDrop(event: DragEvent): void {
  dragging.value = false;
  replaceId.value = null;
  event.preventDefault();
  const files = event.dataTransfer ? Array.from(event.dataTransfer.files) : [];
  if (files.length > 0) takeFiles(files);
}

function onDragLeave(event: DragEvent): void {
  if (event.currentTarget instanceof Element && event.relatedTarget instanceof Node
    && event.currentTarget.contains(event.relatedTarget)) return;
  dragging.value = false;
}

function onPaste(event: ClipboardEvent): void {
  const items = event.clipboardData?.items;
  if (!items) return;
  const images: File[] = [];
  for (const item of items) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) images.push(file);
  }
  if (images.length === 0) return;
  event.preventDefault();
  replaceId.value = null;
  takeFiles(images);
}

function onAnswer(value: string): void {
  const current = question.value;
  if (!current) return;
  answers.value[current.id] = value;
}

function sendResponse(response: RequestUserInputResponse): void {
  if (responding.value) return;
  responding.value = true;
  void Promise.resolve()
    .then(() => store.respond(response))
    .finally(() => {
      responding.value = false;
    });
}

function onNext(): void {
  const req = pending.value;
  if (!req || responding.value) return;
  if (index.value < questions.value.length - 1) {
    questionIndex.value = index.value + 1;
    return;
  }
  sendResponse({ id: req.id, answers: { ...answers.value } });
}

function onBack(): void {
  if (index.value <= 0) return;
  questionIndex.value = index.value - 1;
}

function onCancel(): void {
  const req = pending.value;
  if (!req) return;
  sendResponse({ id: req.id, answers: {}, cancelled: true });
}

function onAllow(): void {
  const req = pending.value;
  if (!req || responding.value) return;
  answers.value.approval = "允许执行";
  sendResponse({ id: req.id, answers: { approval: "允许执行" } });
}

function onDeny(): void {
  const req = pending.value;
  if (!req || responding.value) return;
  answers.value.approval = "拒绝";
  sendResponse({ id: req.id, answers: { approval: "拒绝" } });
}

function onSend(): void {
  if (!sendEnabled.value) return;
  void store.submit();
}

function onStop(): void {
  stopArmed.value = true;
  void store.stop();
}

// 与 InputArea 相同：选词期间的 Enter 不提交。
function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || (event as KeyboardEvent & { keyCode?: number }).keyCode === 229) return;
  if (preferNewline.value || busy.value || !sendEnabled.value) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    onSend();
  }
}
</script>

<template>
  <section class="writing-composer" :class="{ 'is-empty': runsEmpty }" aria-label="撰写消息">
    <div v-if="isApproval && pending" class="approval-card">
      <p class="approval-kicker"><i class="mdi mdi-shield-check-outline" aria-hidden="true"></i>请确认这次操作</p>
      <p class="approval-question">{{ pending.questions[0]?.question }}</p>
      <div class="approval-actions">
        <span>只对这一次生效</span>
        <button type="button" :disabled="responding" @click="onDeny">拒绝</button>
        <button class="primary" type="button" :disabled="responding" @click="onAllow">允许这一次</button>
      </div>
    </div>
    <div v-else-if="question" class="question-panel">
      <button v-if="index > 0" class="previous" type="button" @click="onBack">
        <i class="mdi mdi-arrow-left" aria-hidden="true"></i>上一题
      </button>
      <ClarificationCard
        :question="question" :question-index="index + 1" :total-questions="questions.length"
        :answer="answers[question.id] ?? ''"
        @update:answer="onAnswer" @next="onNext" @cancel="onCancel"
      />
    </div>
    <div v-if="draft.unconfirmed && !submitting" class="confirm-notice" role="status">
      <span>发送结果尚未确认，草稿已保留。</span>
      <button type="button" @click="store.retryReceipt()">核对上一条</button>
    </div>
    <div v-if="recovery" class="confirm-notice recovery">
      <div>
        <p>之前的新对话里还有草稿。{{ recovery.hasFiles ? "附件需重新添加。" : "" }}</p>
        <p class="draft-excerpt">{{ recovery.text }}</p>
      </div>
      <button type="button" @click="store.recoverText(recovery.id)">取回文字</button>
      <button type="button" @click="dismissedDraft = recovery.id">暂不取回</button>
    </div>
    <div
      class="composer-box" :class="{ dragging }" @dragover.prevent="dragging = true"
      @dragleave="onDragLeave" @drop="onDrop"
    >
      <div v-if="dragging" class="drop-hint">松开鼠标添加文件</div>
      <p v-if="fileNotice || tooLong || filesTooLarge" class="file-notice" role="status">
        {{ tooLong ? "文字太长，请分段发送或作为文件添加。" : filesTooLarge ? "附件合计超过 32 MB，请移除部分文件。" : fileNotice }}
      </p>
      <ul v-if="draft.files.length" class="file-list">
        <li v-for="file in draft.files" :key="file.localId" class="file-row" :class="file.state">
          <i :class="['mdi', file.file?.kind === 'image' ? 'mdi-file-image-outline' : 'mdi-file-document-outline']" aria-hidden="true"></i>
          <div class="file-info">
            <div class="file-name" :title="file.name">{{ file.name }}</div>
            <span class="file-state">{{ statusLabel(file.state) }}{{ file.error ? ' · ' + file.error : '' }}</span>
          </div>
          <button v-if="file.state === 'failed'" type="button" @click="openPicker(file.localId)">重选</button>
          <button type="button" :aria-label="'移除 ' + file.name" title="移除文件" @click="store.removeFile(file.localId)">
            <i class="mdi mdi-close" aria-hidden="true"></i>
          </button>
        </li>
      </ul>
      <textarea
        ref="textareaRef" v-model="draft.text" class="writing-input" :rows="runsEmpty ? 3 : 1"
        aria-label="输入消息" :placeholder="placeholder" spellcheck="true"
        @keydown="onKeydown" @paste="onPaste"
      ></textarea>
      <div class="composer-actions">
        <button class="add-file" type="button" title="每次最多 4 个文件，单个 16 MB，合计 32 MB" @click="openPicker(null)">
          <i class="mdi mdi-paperclip" aria-hidden="true"></i>添加文件
        </button>
        <input ref="fileInput" hidden type="file" multiple @change="onFileChange" @cancel="replaceId = null" />
        <span class="send-hint" v-if="!preferNewline && !busy && draft.text">Shift + Enter 换行</span>
        <button v-if="busy || stopInProgress" class="stop" type="button" :disabled="stopInProgress" @click="onStop">
          <i class="mdi mdi-stop" aria-hidden="true"></i>{{ stopInProgress ? "正在停止" : "停止" }}
        </button>
        <button v-else class="send primary" type="button" :disabled="!sendEnabled" @click="onSend">
          发送<i class="mdi mdi-arrow-up" aria-hidden="true"></i>
        </button>
      </div>
    </div>
    <div v-if="runsEmpty" class="examples" :class="{ hidden: draft.text.trim() }">
      <button
        v-for="example in EXAMPLES" :key="example.label" type="button"
        @click="applyExample(example.text)"
      >
        <i :class="['mdi', example.icon]" aria-hidden="true"></i>{{ example.label }}
      </button>
    </div>
    <p v-if="draft.files.length" class="attachment-help">未发送的附件保留 24 小时。材料内容可能会发送给所选模型。</p>
  </section>
</template>

<style scoped>
.writing-composer {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 0 0 auto;
  align-self: center;
  width: 100%;
  padding: 10px max(var(--pix-gutter), (100% - var(--pix-reading)) / 2) max(22px, env(safe-area-inset-bottom));
  max-height: 65%;
  overflow: auto;
  scrollbar-width: thin;
}
.writing-composer.is-empty { max-height: none; overflow: visible; padding-block: 0; }
.writing-composer > * { flex-shrink: 0; }
.composer-box {
  position: relative;
  border: 1px solid #cad6cc;
  background: #fff;
  border-radius: 22px;
  padding: 15px 16px 12px;
  box-shadow: 0 2px 4px #304f3906, 0 8px 28px #324a3410;
  transition: box-shadow .18s, border-color .18s;
}
.is-empty .composer-box {
  padding: 19px 18px 15px;
  box-shadow: 0 2px 5px #25473806, 0 12px 34px #3048390d;
}
.composer-box:focus-within, .composer-box.dragging {
  border-color: #7ea896;
  box-shadow: 0 0 0 3px #46886910, 0 8px 25px #3048390d;
}
.drop-hint {
  position: absolute;
  z-index: 1;
  inset: 5px;
  display: grid;
  place-items: center;
  pointer-events: none;
  border: 2px dashed var(--pix-accent);
  border-radius: 18px;
  background: #f1f9f3f5;
  color: var(--pix-accent);
}
.writing-input {
  display: block;
  width: 100%;
  min-height: 44px;
  max-height: min(30vh, 240px);
  padding: 2px 6px 7px;
  font-size: 18px;
  line-height: 1.65;
  resize: none;
  field-sizing: content;
  outline: none;
}
.is-empty .writing-input { min-height: 88px; }
.writing-input::placeholder { color: #74817c; opacity: 1; }
.composer-actions, .approval-actions, .examples, .confirm-notice {
  display: flex;
  gap: 10px;
  align-items: center;
}
.composer-actions { margin-top: 6px; }
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 44px;
  font-size: 16px;
  border-radius: 12px;
  font-weight: 500;
  padding: 0 15px;
}
.add-file { color: var(--pix-text-secondary); padding-inline: 10px 14px; margin-left: -4px; }
.add-file:hover, .file-row button:hover, .previous:hover { background: var(--pix-bg-hover); }
.send-hint { margin-left: auto; color: var(--pix-text-muted); font-size: 14px; }
.primary { background: var(--pix-accent); color: #fff; }
.primary:hover:not(:disabled) { background: var(--pix-accent-hover); }
.send, .stop { margin-left: auto; min-width: 99px; font-size: 17px; font-weight: 600; }
.send-hint + .send { margin-left: 3px; }
.send:disabled { background: #69897d; opacity: 1; color: white; }
.stop { background: #faede6; color: #a63d26; }
.stop:disabled { opacity: 1; }
.stop:hover { background: #fbe0d4; }
.examples { justify-content: center; margin-top: 7px; gap: 12px; flex-wrap: wrap; }
.examples.hidden { visibility: hidden; }
.examples button {
  border-radius: 30px;
  padding-inline: 17px;
  color: #42544d;
  background: #ffffff98;
  border: 1px solid #dce3d9;
}
.examples .mdi { font-size: 19px; color: #30735b; }
.examples button:nth-child(2) .mdi { color: #a86c2d; }
.examples button:nth-child(3) .mdi { color: #516f91; }
.examples button:hover { background: white; border-color: #96b5a5; box-shadow: 0 3px 10px #183e3410; }
.confirm-notice, .approval-card, .question-panel {
  border: 1px solid var(--pix-perm-border);
  border-radius: 16px;
  padding: 14px 20px;
  background: var(--pix-perm-bg);
  font-size: 17px;
}
.confirm-notice, .approval-actions { flex-wrap: wrap; justify-content: space-between; }
.approval-actions { justify-content: flex-end; margin-top: 12px; }
.approval-actions span { margin-right: auto; font-size: 15px; color: #765424; }
.approval-actions button:first-of-type { border: 1px solid var(--pix-perm-border); }
.approval-kicker { display: flex; align-items: center; gap: 8px; color: #86551d; font-weight: 600; }
.approval-question { white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 8px; }
.question-panel { padding: 0; background: white; border-color: var(--pix-border); }
.question-panel :deep(.clarification-card) { border: 0; }
.question-panel :deep(.question-text) { font-size: 18px; }
.question-panel :deep(.question-label), .question-panel :deep(.question-progress) { font-size: 15px; }
.question-panel :deep(.card-textarea) { font-size: 17px; }
.question-panel :deep(.option-chip), .question-panel :deep(.footer-btn) { font-size: 16px; min-height: 44px; }
.confirm-notice button { color: var(--pix-accent); text-decoration: underline; }
.confirm-notice { overflow-wrap: anywhere; }
.recovery { justify-content: flex-start; gap: 6px; }
.recovery > div { flex: 1 1 220px; min-width: 0; }
.draft-excerpt { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-size: 15px; color: var(--pix-text-muted); }
.file-list { display: flex; flex-wrap: wrap; gap: 9px; list-style: none; margin: 0 4px 10px; }
.file-row { display: flex; align-items: center; gap: 8px; max-width: 100%; padding: 6px 4px 6px 12px; border-radius: 12px; background: #f1f5ef; }
.file-info { min-width: 0; font-size: 15px; line-height: 1.45; }
.file-name { max-width: 26ch; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.file-row > i { color: var(--pix-accent); font-size: 24px; }
.file-row button { min-width: 44px; padding: 0 4px; flex-shrink: 0; }
.file-state { color: var(--pix-text-muted); font-size: 14px; overflow-wrap: anywhere; }
.file-row.failed { background: var(--pix-error-bg); }
.file-notice, .failed .file-state { font-size: 15px; color: var(--pix-error); margin-bottom: 8px; overflow-wrap: anywhere; }
.attachment-help { font-size: 14px; color: var(--pix-text-muted); text-align: center; }
@media (max-width: 600px) {
  .writing-composer { padding-bottom: max(12px, env(safe-area-inset-bottom)); }
  .composer-box, .is-empty .composer-box { padding: 14px 11px 10px; border-radius: 18px; }
  .send-hint { display: none; }
  .send-hint + .send { margin-left: auto; }
  .examples { gap: 7px; }
  .examples button { flex: 1; flex-direction: column; padding: 10px 3px; border-radius: 14px; font-size: 15px; gap: 4px; line-height: 1.5; }
  .examples .mdi { font-size: 21px; }
  .approval-card, .confirm-notice { padding: 13px; }
  .approval-actions span { width: 100%; }
}
</style>
