<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useWebStore } from "../../stores/web-store";
import AgentMenu from "./AgentMenu.vue";
import type { WebSession } from "@shared/web-api";

const web = useWebStore();
const trigger = ref<HTMLButtonElement | null>(null);
const open = ref(false);
const modes = [
  { value: "read-only", label: "只读模式", icon: "mdi-eye-outline", description: "只读取和搜索文件，不执行命令或写入。" },
  { value: "approval", label: "审批模式", icon: "mdi-shield-check-outline", description: "工作目录外写入和风险命令需要确认。" },
  { value: "unattended", label: "自动执行", icon: "mdi-lightning-bolt-outline", description: "允许直接执行命令和修改文件，不再逐次请求审批。" },
] as const;
const current = computed(() => modes.find((mode) => mode.value === web.state?.session.executionMode) ?? modes[1]);

async function change(mode: WebSession["executionMode"]): Promise<void> {
  if (current.value.value === mode || await web.changeSession({ type: "mode", mode })) open.value = false;
}

watch(() => [web.busy, web.state?.session.sessionId] as const, ([busy, id], [, previous]) => {
  if (busy || id !== previous) open.value = false;
});
</script>

<template>
  <button ref="trigger" type="button" class="mode" :class="current.value" :disabled="web.busy || web.changing"
    :title="web.busy ? '任务结束或停止后可切换执行模式' : current.description" :aria-label="'执行模式：' + current.label"
    :aria-expanded="open" aria-haspopup="dialog" @click="open = true">
    <i :class="['mdi', current.icon]"></i><span>{{ current.label }}</span><i class="mdi mdi-chevron-down"></i>
  </button>
  <AgentMenu v-if="open" label="执行模式" :anchor="trigger" :width="334" below @close="open = false">
    <button v-for="mode in modes" :key="mode.value" type="button" class="option" data-option
      :aria-pressed="mode === current" :disabled="web.changing" @click="change(mode.value)">
      <i :class="['mdi', mode.icon]"></i>
      <span><strong>{{ mode.label }}</strong><small>{{ mode.description }}</small></span>
      <i v-if="mode === current" class="mdi mdi-check"></i>
    </button>
    <p v-if="web.error" role="alert">{{ web.error }}</p>
  </AgentMenu>
</template>

<style scoped>
.mode, .option { display: flex; align-items: center; gap: 6px; font-size: 13px; border-radius: 8px; }
.mode { height: 32px; padding: 0 9px; flex: none; background: var(--pix-bg-left); border: 1px solid var(--pix-border-light); }
.mode .mdi { font-size: 16px; }
.mode.approval .mdi:first-child { color: var(--pix-warning); }
.mode.unattended { color: var(--pix-error); background: var(--pix-error-bg); }
.mode:hover { border-color: var(--pix-border-focus); }
.option { text-align: left; margin: 0 7px; padding: 10px; gap: 12px; }
.option:hover { background: var(--pix-bg-hover); }
.option[aria-pressed=true] { background: var(--pix-accent-light); color: var(--pix-accent); }
.option span { flex: 1; }
small { display: block; font-size: 12px; margin-top: 2px; line-height: 1.5; color: var(--pix-text-secondary); }
p { font-size: 13px; color: var(--pix-error); padding: 8px 12px; }
@container center (max-width: 425px) {
  .mode { padding: 0 5px; gap: 2px; font-size: 12px; }
  .mode .mdi:first-child { display: none; }
}
</style>
