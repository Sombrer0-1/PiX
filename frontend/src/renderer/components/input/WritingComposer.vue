<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { WEB_LIMITS, type RequestUserInputResponse } from "@shared/web-api";
import { useWebStore } from "../../stores/web-store";
import SessionSelectors from "./SessionSelectors.vue";
import ClarificationCard from "./ClarificationCard.vue";

const EXAMPLES = [
  { label: "写一篇稿子", icon: "mdi-pencil-outline", text: "帮我写一篇发言稿，主题是" },
  { label: "整理材料", icon: "mdi-file-multiple-outline", text: "请整理这份材料，提炼出主要内容和需要跟进的事项。" },
  { label: "润色文稿", icon: "mdi-text-box-edit-outline", text: "请帮我润色下面的文稿，保留原意，让表达更自然。\n" },
];
const emit = defineEmits<{ newSession: []; context: []; settings: []; export: [] }>();
const selectors = ref<InstanceType<typeof SessionSelectors> | null>(null);
const quick = ref(false);
const selected = ref(0);
const commandList = ref<HTMLElement | null>(null);
const actionItems = [
  { name: "model", label: "切换模型", icon: "mdi-cube-outline" },
  { name: "thinking", label: "调整思考深度", icon: "mdi-brain" },
  { name: "new", label: "新建会话", icon: "mdi-plus" },
  { name: "context", label: "切换上下文面板", icon: "mdi-dock-right" },
  { name: "export", label: "导出会话", icon: "mdi-download-outline" },
  { name: "settings", label: "打开设置", icon: "mdi-cog-outline" },
];

const store = useWebStore();
const { state, draft, canSend, busy, submitting, stopping, answers, questionIndex } = storeToRefs(store);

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
const commands = computed(() => {
  const filter = draft.value.text.startsWith("/") ? draft.value.text.slice(1).toLowerCase() : "";
  return actionItems.filter((item) =>
    item.name.startsWith(filter) && (item.name !== "export" || !runsEmpty.value) &&
    (item.name !== "thinking" || state.value?.session.modelReady) &&
    ((!busy.value && !store.changing) || item.name === "settings" || item.name === "context"),
  );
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
  if (busy.value) return "运行中，可先编辑下一条消息…";
  if (draft.value.files.length) return "输入对附件的处理要求…";
  return "输入任务，或按 / 使用命令…";
});
const stopInProgress = computed(() => stopArmed.value || stopping.value || state.value?.runs.at(-1)?.phase === "stopping");

watch(() => state.value?.session.sessionId, () => {
  fileNotice.value = "";
  replaceId.value = null;
  dragging.value = false;
  quick.value = false;
}, { flush: "sync" });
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

function focus(): void {
  textareaRef.value?.focus({ preventScroll: true });
}

function commandInput(event: Event): void {
  const value = (event.target as HTMLTextAreaElement).value;
  selected.value = 0;
  quick.value = /^\/[a-z]*$/i.test(value) && actionItems.some(({ name }) => name.startsWith(value.slice(1).toLowerCase()));
}

function toggleQuick(): void {
  selected.value = 0;
  quick.value = !quick.value;
  focus();
}

function perform(name: string): void {
  quick.value = false;
  if (/^\/[a-z]*$/i.test(draft.value.text)) draft.value.text = "";
  if (name === "model" || name === "thinking") void selectors.value?.open(name);
  else if (name === "new") emit("newSession");
  else if (name === "settings") emit("settings");
  else if (name === "context") emit("context");
  else if (name === "export") emit("export");
}

function applyExample(text: string): void {
  if (draft.value.text.trim() && draft.value.text !== "/") return;
  draft.value.text = text;
  quick.value = false;
  focus();
}

function openSelector(menu: "model" | "thinking"): void {
  void selectors.value?.open(menu);
}
defineExpose({ focus, openSelector });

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
  if (quick.value && draft.value.text.startsWith("/") && commands.value.length) {
    perform(commands.value[selected.value]?.name ?? commands.value[0].name);
    return;
  }
  if (!sendEnabled.value) return;
  quick.value = false;
  void store.submit();
}

function onStop(): void {
  stopArmed.value = true;
  void store.stop();
}

// 与 InputArea 相同：选词期间的 Enter 不提交。
function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || (event as KeyboardEvent & { keyCode?: number }).keyCode === 229) return;
  if (quick.value && event.key === "Escape") {
    quick.value = false;
    event.preventDefault();
    return;
  }
  if (quick.value && commands.value.length && !event.shiftKey) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = commands.value.length;
      selected.value = (selected.value + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      void nextTick(() => commandList.value?.querySelector(".selected")?.scrollIntoView({ block: "nearest" }));
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      perform(commands.value[selected.value]?.name ?? commands.value[0].name);
      return;
    }
  }
  if (preferNewline.value || busy.value || !sendEnabled.value) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    onSend();
  }
}
</script>

<template>
  <section class="writing-composer" aria-label="消息输入区" @keydown.esc="quick = false">
    <button v-if="quick" class="quick-shade" aria-label="关闭命令面板" tabindex="-1" @click="quick = false"></button>
    <div v-if="quick" ref="commandList" class="quick-list" aria-label="快捷命令">
      <button v-for="(command, i) in commands" :key="command.name" type="button"
        :class="{ selected: selected === i }" @mouseenter="selected = i" @click="perform(command.name)">
        <i :class="['mdi', command.icon]" aria-hidden="true"></i>{{ command.label }}<code>/{{ command.name }}</code>
      </button>
      <p v-if="!commands.length">没有匹配的命令</p>
      <template v-if="!draft.text.trim() || draft.text === '/'">
        <p>提示词模板</p>
        <button v-for="example in EXAMPLES" :key="example.label" type="button" @click="applyExample(example.text)">
          <i :class="['mdi', example.icon]" aria-hidden="true"></i>{{ example.label }}
        </button>
      </template>
    </div>
    <div class="composer-scroll">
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
        <p>之前的新会话还有未发送的草稿。{{ recovery.hasFiles ? "附件需重新添加。" : "" }}</p>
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
        ref="textareaRef" v-model="draft.text" class="writing-input" rows="2"
        aria-label="输入任务" :placeholder="placeholder" spellcheck="true"
        @input="commandInput" @keydown="onKeydown" @paste="onPaste"
      ></textarea>
      <div class="composer-actions">
        <button class="add-file" type="button" aria-label="添加附件" title="添加附件，每次最多 4 个文件，单个 16 MB，合计 32 MB" @click="openPicker(null)">
          <i class="mdi mdi-paperclip" aria-hidden="true"></i>
        </button>
        <input ref="fileInput" hidden type="file" multiple @change="onFileChange" @cancel="replaceId = null" />
        <SessionSelectors ref="selectors" />
        <button class="commands" type="button" aria-label="使用斜杠命令" title="快捷命令" :aria-expanded="quick" @click="toggleQuick">/</button>
        <button v-if="busy || stopInProgress" class="stop" type="button" :disabled="stopInProgress" :title="stopInProgress ? '正在停止' : '停止'" @click="onStop">
          <i class="mdi" :class="stopInProgress ? 'mdi-loading mdi-spin' : 'mdi-stop'" aria-hidden="true"></i>
          <span class="sr-only">{{ stopInProgress ? "正在停止" : "停止" }}</span>
        </button>
        <button v-else class="send primary" type="button" :disabled="!sendEnabled" title="发送" @click="onSend">
          <i class="mdi mdi-send-outline" aria-hidden="true"></i><span class="sr-only">发送</span>
        </button>
      </div>
    </div>
    </div>
    <p v-if="draft.files.length" class="composer-help">未发送的附件保留 24 小时。文件内容可能会发送给所选模型。</p>
    <p v-else-if="!preferNewline" class="composer-help">Enter 发送 · Shift + Enter 换行</p>
  </section>
</template>

<style scoped>
.writing-composer {
  position: relative;
  width: min(100%, var(--pix-content-max-width));
  margin: 0 auto;
  min-height: 0;
  padding: 6px calc(var(--pix-gutter) - 4px) max(12px, env(safe-area-inset-bottom));
  flex-shrink: 0;
}
.composer-scroll { max-height: 58dvh; overflow-y: auto; padding: 4px; }
.composer-scroll > * + * { margin-top: 8px; }
.composer-box {
  position: relative;
  border: 1px solid #d9dce7;
  background: #fff;
  border-radius: 14px;
  padding: 13px 14px 11px;
  box-shadow: 0 2px 9px #26213c08;
  transition: box-shadow .15s, border-color .15s;
}
.composer-box:focus-within, .composer-box.dragging { border-color: var(--pix-accent); box-shadow: 0 0 0 3px var(--pix-accent-light); }
.drop-hint {
  position: absolute;
  inset: 4px;
  display: grid;
  place-items: center;
  pointer-events: none;
  border: 2px dashed var(--pix-accent);
  border-radius: 10px;
  background: #f4f3fffa;
  color: var(--pix-accent);
  z-index: 1;
}
.writing-input {
  display: block;
  width: 100%;
  min-height: 58px;
  max-height: min(29dvh, 220px);
  padding: 2px 3px;
  font-size: 15px;
  line-height: 1.65;
  resize: none;
  field-sizing: content;
  outline: none;
}
.writing-input::placeholder { color: #858b9c; opacity: 1; }
.composer-actions, .approval-actions, .confirm-notice { display: flex; align-items: center; gap: 8px; }
.composer-actions { margin-top: 9px; }
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  font-size: 14px;
  border-radius: 8px;
  font-weight: 500;
  padding: 0 12px;
}
.add-file, .commands, .stop, .send { flex: none; width: 36px; height: 36px; padding: 0; }
.add-file { color: var(--pix-text-secondary); margin-left: -4px; }
.commands { margin-left: auto; color: var(--pix-text-secondary); font: 500 18px var(--pix-font-mono); }
.add-file:hover, .commands:hover, .file-row button:hover, .previous:hover { background: var(--pix-bg-hover); }
.primary { background: var(--pix-accent); color: #fff; }
.primary:hover:not(:disabled) { background: var(--pix-accent-hover); }
.send, .stop { border-radius: 10px; }
.send:disabled { background: #efeff7; opacity: 1; color: #898da5; }
.stop { background: var(--pix-error-bg); color: var(--pix-error); }
.stop:disabled { opacity: 1; }
.stop:hover { background: var(--pix-error-light); }
.sr-only { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; }
.composer-help { color: var(--pix-text-muted); font-size: 12px; margin: 5px 4px 0; }
.quick-shade { position: fixed; inset: 0; z-index: 4; padding: 0; cursor: default; }
.quick-list {
  position: absolute;
  left: var(--pix-gutter);
  bottom: 100%;
  z-index: 5;
  width: min(350px, 90%);
  padding: 6px;
  max-height: min(365px, 47dvh);
  overflow-y: auto;
  border-radius: 12px;
  border: 1px solid var(--pix-border);
  background: white;
  box-shadow: var(--pix-shadow-xl);
}
.quick-list button { width: 100%; justify-content: flex-start; padding: 5px 10px; gap: 9px; }
.quick-list .mdi { font-size: 17px; }
.quick-list code { margin-left: auto; font-size: 12px; color: var(--pix-text-muted); background: none; }
.quick-list p { padding: 7px 10px; color: var(--pix-text-muted); font-size: 12px; }
.quick-list .selected, .quick-list button:hover { background: var(--pix-accent-light); color: var(--pix-accent); }
.confirm-notice, .approval-card, .question-panel {
  border: 1px solid var(--pix-perm-border);
  border-radius: 11px;
  padding: 12px 15px;
  background: var(--pix-perm-bg);
  font-size: 14px;
}
.confirm-notice, .approval-actions { flex-wrap: wrap; justify-content: space-between; }
.approval-actions { justify-content: flex-end; margin-top: 12px; }
.approval-actions span { margin-right: auto; font-size: 14px; color: #765424; }
.approval-actions button:first-of-type { border: 1px solid var(--pix-perm-border); }
.approval-kicker { display: flex; align-items: center; gap: 8px; color: #86551d; font-weight: 600; }
.approval-question { white-space: pre-wrap; overflow-wrap: anywhere; margin-top: 8px; }
.question-panel { padding: 0; background: white; border-color: var(--pix-border); }
.question-panel :deep(.clarification-card) { border: 0; }
.question-panel :deep(.question-text) { font-size: 14px; }
.question-panel :deep(.question-label), .question-panel :deep(.question-progress) { font-size: 14px; }
.question-panel :deep(.card-textarea) { font-size: 14px; }
.question-panel :deep(.option-chip), .question-panel :deep(.footer-btn) { font-size: 14px; min-height: 44px; }
.confirm-notice button { color: var(--pix-accent); text-decoration: underline; }
.confirm-notice { overflow-wrap: anywhere; }
.recovery { justify-content: flex-start; gap: 6px; }
.recovery > div { flex: 1 1 220px; min-width: 0; }
.draft-excerpt { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; font-size: 14px; color: var(--pix-text-muted); }
.file-list { display: flex; flex-wrap: wrap; gap: 9px; list-style: none; margin: 0 4px 10px; }
.file-row { display: flex; align-items: center; gap: 8px; max-width: 100%; padding: 6px 4px 6px 12px; border-radius: 8px; background: var(--pix-bg-left); }
.file-info { min-width: 0; font-size: 14px; line-height: 1.45; }
.file-name { max-width: 26ch; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.file-row > i { color: var(--pix-accent); font-size: 24px; }
.file-row button { min-width: 32px; padding: 0 4px; flex-shrink: 0; }
.file-state { color: var(--pix-text-muted); font-size: 13px; overflow-wrap: anywhere; }
.file-row.failed { background: var(--pix-error-bg); }
.file-notice, .failed .file-state { font-size: 14px; color: var(--pix-error); margin-bottom: 8px; overflow-wrap: anywhere; }


@container center (max-width: 550px) {
  .writing-input { font-size: 16px; min-height: 50px; }
  .composer-box { padding: 10px; }
  .composer-actions { gap: 4px; }
  .commands, .add-file { width: 30px; }
  .approval-card, .confirm-notice { padding: 10px; }
  .approval-actions span { width: 100%; }
}
@container center (max-width: 340px) {
  .commands { display: none; }
  .send, .stop { margin-left: auto; }
}
@media (max-height: 480px) {
  .composer-help { display: none; }
  .writing-input { min-height: 32px; max-height: 20dvh; }
  .writing-composer { padding-block: 3px; }
}
</style>
