<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { TERMINAL_PHASES, type FileRef, type RunPhase, type RunView } from "@shared/web-api";
import AgentMessageView from "./AgentMessageView.vue";

const props = defineProps<{
  runs: RunView[];
  before: string | null;
}>();

const emit = defineEmits<{
  download: [file: FileRef];
  earlier: [];
  revise: [run: RunView];
}>();

const terminalPhases = new Set<RunPhase>(TERMINAL_PHASES);
const scroller = ref<HTMLElement | null>(null);
const follow = ref(true);
const latest = computed(() => props.runs.at(-1));

const runs = computed(() => {
  const map = new Map<string, RunView>();
  for (const run of props.runs) map.set(run.id, run);
  return [...map.values()];
});

function isLive(run: RunView): boolean {
  return run.phase === "preparing" || run.phase === "running" || run.phase === "retrying" || run.phase === "compacting";
}

function activityLabel(run: RunView): string {
  if (terminalPhases.has(run.phase) || run.phase === "waiting_input") return "";
  const activity = run.activity?.trim();
  if (activity) return activity;
  if (run.phase === "stopping") return "正在停止";
  return "运行中";
}

function failureAdvice(run: RunView): string {
  if (run.phase === "interrupted") return "上次处理中断，已有文件可能已修改。请先检查文件。";
  if (run.phase === "cancelled") return "已停止，已经完成的修改会保留。";
  if (run.phase === "failed") return run.failure?.message || "这次没有完成，请检查内容后再试。";
  return "";
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function fileIcon(file: FileRef): string {
  if (file.kind === "image") return "mdi-file-image-outline";
  if (/\.docx?$/i.test(file.name)) return "mdi-file-word-outline";
  if (/\.pptx?$/i.test(file.name)) return "mdi-file-powerpoint-outline";
  return "mdi-file-document-outline";
}

function onScroll(): void {
  const el = scroller.value;
  if (el) follow.value = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
}

function jumpLatest(): void {
  follow.value = true;
  const el = scroller.value;
  if (el) el.scrollTop = el.scrollHeight;
}

watch(() => [latest.value?.id, latest.value?.answer, latest.value?.phase, latest.value?.results.length], async (next, prev) => {
  if (next[0] !== prev[0]) follow.value = true;
  if (!follow.value) return;
  await nextTick();
  if (follow.value) jumpLatest();
});

watch(() => runs.value[0]?.id, async () => {
  const el = scroller.value;
  if (!el || !el.scrollHeight || follow.value) return;
  const previous = el.scrollHeight;
  await nextTick();
  el.scrollTop += el.scrollHeight - previous;
});

onMounted(jumpLatest);
</script>

<template>
  <section class="writing-transcript" aria-label="对话内容">
    <div ref="scroller" class="transcript-scroll" @scroll="onScroll">
      <div class="reading-column">
        <button v-if="before" class="earlier" type="button" @click="emit('earlier')">查看更早的内容</button>
        <article v-for="run in runs" :key="run.id" class="run">
          <div class="user-message">
            <ul v-if="run.inputs.length" class="input-files">
              <li v-for="file in run.inputs" :key="file.id">
                <button type="button" :title="'下载原件 ' + file.name" @click="emit('download', file)">
                  <i :class="['mdi', fileIcon(file)]" aria-hidden="true"></i>
                  <span>{{ file.name }}</span>
                  <i class="mdi mdi-download-outline" aria-hidden="true"></i>
                </button>
              </li>
            </ul>
            <p v-if="run.text" class="user-text">{{ run.text }}</p>
          </div>
          <div class="assistant-meta">
            <img src="../../assets/pix-mark.svg" alt="" width="25" height="25" />
            <strong>PiX</strong>
            <span v-if="activityLabel(run)" class="activity" role="status">{{ activityLabel(run) }}</span>
            <span v-else-if="run.phase === 'waiting_input'" class="activity" role="status">等待输入</span>
          </div>
          <div class="assistant-message">
            <AgentMessageView v-if="run.answer" :content="run.answer" :is-streaming="isLive(run)" />
            <ul v-if="run.results.length" class="result-list" aria-label="生成的文件">
              <li v-for="file in run.results" :key="file.id" class="result-card">
                <i :class="['mdi', fileIcon(file)]" aria-hidden="true"></i>
                <div class="file-info">
                  <div class="file-name">{{ file.name }}</div>
                  <span>{{ formatSize(file.size) }}</span>
                </div>
                <button class="download-file" type="button" :aria-label="'下载 ' + file.name" @click="emit('download', file)">
                  <i class="mdi mdi-download-outline" aria-hidden="true"></i>下载
                </button>
              </li>
            </ul>
            <div v-if="failureAdvice(run)" class="run-notice" :class="{ cancelled: run.phase === 'cancelled' }" role="status">
              <span>{{ failureAdvice(run) }}</span>
              <button v-if="latest && terminalPhases.has(latest.phase)" type="button" @click="emit('revise', run)">重新编辑</button>
            </div>
          </div>
        </article>
      </div>
    </div>
    <button v-if="!follow" class="jump-latest" type="button" @click="jumpLatest">
      <i class="mdi mdi-arrow-down" aria-hidden="true"></i>回到最新
    </button>
  </section>
</template>

<style scoped>
.writing-transcript {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
}
.transcript-scroll {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
}
.reading-column {
  width: min(calc(100% - 2 * var(--pix-gutter)), var(--pix-reading));
  margin: auto;
  padding-block: 24px 15px;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: 10px;
  font-size: 15px;
  color: var(--pix-accent);
}
button:hover { background: var(--pix-accent-light); }
.earlier { display: flex; margin: 0 auto 22px; }
.run + .run { margin-top: 32px; }
.user-message {
  width: fit-content;
  max-width: 84%;
  margin-left: auto;
  padding: 10px 15px;
  border-radius: 14px 14px 4px 14px;
  font-size: 15px;
  background: var(--pix-accent-light);
  color: var(--pix-text-primary);
}
.user-text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.7; }
.assistant-meta {
  display: flex;
  align-items: center;
  color: var(--pix-text-primary);
  gap: 9px;
  margin: 18px 0 6px;
  font-size: 15px;
}
.activity { font-size: 13px; color: var(--pix-text-muted); }
.activity::before { content: "·"; margin-right: 9px; }
.assistant-message { padding-left: 34px; }
ul { list-style: none; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.input-files { margin-block: 2px; }
.input-files button { max-width: 100%; color: var(--pix-text-secondary); background: #ffffffb0; }
.input-files span { overflow-wrap: anywhere; text-align: left; }
.result-card {
  display: flex;
  align-items: center;
  gap: 13px;
  padding: 14px;
  border: 1px solid var(--pix-border-light);
  border-radius: 15px;
  background: white;
}
.result-card > i {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  color: var(--pix-accent);
  background: var(--pix-accent-light);
  width: 44px;
  height: 48px;
  font-size: 26px;
  border-radius: 10px;
}
.file-info { flex: 1; min-width: 0; color: var(--pix-text-muted); font-size: 14px; }
.file-name { font-size: 14px; font-weight: 600; color: var(--pix-text-primary); overflow-wrap: anywhere; }
.download-file { background: var(--pix-accent); color: white; flex-shrink: 0; padding: 0 15px; }
.download-file:hover { background: var(--pix-accent-hover); }
.run-notice {
  display: flex;
  gap: 10px;
  overflow-wrap: anywhere;
  align-items: center;
  padding: 8px 12px 8px 16px;
  border-radius: 12px;
  color: #87491e;
  background: #fbf0df;
  margin-block: 10px;
  font-size: 14px;
}
.run-notice button { flex-shrink: 0; margin-left: auto; font-weight: 600; }
.cancelled { color: var(--pix-text-muted); background: var(--pix-bg-left); }
.jump-latest {
  position: absolute;
  bottom: 8px;
  left: 50%;
  transform: translateX(-50%);
  border: 1px solid var(--pix-border-light);
  padding: 0 17px;
  border-radius: 25px;
  background: white;
  box-shadow: var(--pix-shadow-md);
}
@media (max-width: 600px) {
  .assistant-message { padding-left: 0; }
  .user-message { padding: 10px 14px; max-width: 92%; }
  .result-card { gap: 9px; padding: 10px; }
  .download-file { padding-inline: 10px; }
  .run-notice { flex-wrap: wrap; gap: 3px; padding: 12px; }
  .jump-latest { white-space: nowrap; }
  .reading-column { padding-block: 10px; }
}
</style>
