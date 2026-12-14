<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import type { ModelInfo, ThinkingLevel } from "@shared/web-api";
import { useWebStore } from "../../stores/web-store";
import { useSettingsStore } from "../../stores/settings-store";
import { THINKING_LEVELS, thinkingLevelDescription, thinkingLevelLabel } from "../../utils/thinking-labels";
import AgentMenu from "./AgentMenu.vue";

const web = useWebStore();
const settings = useSettingsStore();
const router = useRouter();
const modelButton = ref<HTMLButtonElement | null>(null);
const thinkingButton = ref<HTMLButtonElement | null>(null);
const panel = ref<"model" | "thinking" | null>(null);
const modelList = ref<HTMLElement | null>(null);
const levelList = ref<HTMLElement | null>(null);
const query = ref("");
const loading = ref(false);
const loadError = ref("");
const session = computed(() => web.state?.session);
const model = computed(() => session.value?.model);
const modelName = computed(() => model.value ? `${model.value.provider}/${model.value.id}` : "选择模型");
const locked = computed(() => web.busy || web.changing || !session.value);
const blockedHint = computed(() => web.busy ? "任务结束或停止后可切换" : web.changing ? "正在更新会话" : "");

function isSelected(item: ModelInfo): boolean {
  return model.value?.provider === item.provider && model.value.id === item.id;
}

const current = computed(() => settings.models.find(isSelected));
const levels = computed(() => {
  if (!current.value) return [];
  const allowed = current.value.thinkingLevels;
  if (allowed?.length) return THINKING_LEVELS.filter((level) => allowed.includes(level));
  return current.value.reasoning ? [...THINKING_LEVELS] : ["off" as const];
});
const groups = computed(() => {
  const values = new Map<string, ModelInfo[]>();
  const filter = query.value.trim().toLowerCase();
  for (const item of settings.models) {
    if (!`${item.provider}/${item.id}`.toLowerCase().includes(filter)) continue;
    if (!values.has(item.provider)) values.set(item.provider, []);
    values.get(item.provider)?.push(item);
  }
  return Array.from(values).sort(([a], [b]) => a.localeCompare(b));
});
const contextFormat = Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

async function refresh(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  loadError.value = "";
  try {
    await settings.refreshModels();
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : "无法读取可用模型";
  } finally {
    loading.value = false;
  }
}

async function open(menu: "model" | "thinking"): Promise<void> {
  if (locked.value) return;
  query.value = "";
  panel.value = menu;
  await refresh();
  await nextTick();
  const list = modelList.value;
  const selected = list?.querySelector<HTMLElement>(".current");
  if (list && selected) {
    list.scrollTop = Math.max(0, selected.offsetTop - list.clientHeight / 2);
  }
  if (menu === "thinking" && panel.value === menu) {
    levelList.value?.querySelector<HTMLButtonElement>(".current")?.focus({ preventScroll: true });
  }
}

async function choose(item: ModelInfo): Promise<void> {
  if (locked.value) return;
  if (isSelected(item) || await web.changeSession({ type: "model", provider: item.provider, id: item.id })) panel.value = null;
}

async function setLevel(level: ThinkingLevel): Promise<void> {
  if (locked.value) return;
  if (level === session.value?.thinkingLevel || await web.changeSession({ type: "thinking", level })) panel.value = null;
}

function cycle(step: number): void {
  const all = settings.models;
  if (!all.length) return;
  const index = all.findIndex(isSelected);
  const next = index < 0 ? (step > 0 ? 0 : all.length - 1) : (index + step + all.length) % all.length;
  void choose(all[next]);
}

watch(() => session.value?.sessionId, () => { panel.value = null; });
watch(() => web.busy, (busy) => { if (busy) panel.value = null; });
defineExpose({ open });
</script>

<template>
  <div class="session-selectors">
    <button
      ref="modelButton" type="button" class="selector model-btn" :disabled="locked"
      :aria-label="'选择模型，当前 ' + modelName" :title="blockedHint || modelName"
      :aria-expanded="panel === 'model'" aria-haspopup="dialog" @click="open('model')"
    >
      <i class="mdi mdi-cube-outline" aria-hidden="true"></i>
      <span>{{ model?.id || '选择模型' }}</span>
      <i class="mdi mdi-chevron-down" aria-hidden="true"></i>
    </button>
    <button
      ref="thinkingButton" type="button" class="selector thinking-btn" :disabled="locked || !model"
      :aria-label="'选择思考深度，当前 ' + thinkingLevelLabel(session?.thinkingLevel ?? 'off')"
      :title="blockedHint || (model ? '调整思考深度' : '请先选择模型')"
      :aria-expanded="panel === 'thinking'" aria-haspopup="dialog" @click="open('thinking')"
    >
      <i class="mdi mdi-brain" aria-hidden="true"></i>
      <span><span class="thinking-prefix">思考 · </span>{{ thinkingLevelLabel(session?.thinkingLevel ?? 'off') }}</span>
      <i class="mdi mdi-chevron-down" aria-hidden="true"></i>
    </button>
    <AgentMenu
      v-if="panel" :key="panel" :anchor="panel === 'model' ? modelButton : thinkingButton"
      :width="panel === 'model' ? 422 : 295" :label="panel === 'model' ? '选择模型' : '选择思考深度'"
      @close="panel = null"
    >
      <label v-if="panel === 'model'" class="search">
        <i class="mdi mdi-magnify" aria-hidden="true"></i>
        <input v-model="query" type="search" placeholder="搜索模型或提供商" aria-label="搜索模型" autofocus spellcheck="false" />
      </label>
      <p v-else class="model-name">{{ modelName }}</p>
      <p v-if="loadError" class="menu-message" role="alert">{{ loadError }} <button @click="refresh">重试</button></p>
      <p v-else-if="loading && !settings.models.length" class="menu-message" role="status">正在读取模型…</p>
      <div v-else-if="panel === 'model'" ref="modelList" class="model-list">
        <section v-for="[provider, models] in groups" :key="provider">
          <h3>{{ provider }} <span>{{ models.length }}</span></h3>
          <button
            v-for="item in models" :key="item.id" class="option model-option" type="button" data-option
            :aria-pressed="isSelected(item)" :class="{ current: isSelected(item) }" :disabled="locked || loading"
            :title="item.provider + '/' + item.id" @click="choose(item)"
          >
            <span class="option-copy">
              <strong>{{ item.id }}</strong>
              <span class="tags">
                <span v-if="item.contextWindow">{{ contextFormat.format(item.contextWindow) }} 上下文</span>
                <span v-if="item.reasoning" class="reasoning">思考</span>
                <span v-if="item.input?.includes('image')" class="vision">视觉</span>
              </span>
            </span>
            <i v-if="isSelected(item)" class="mdi mdi-check" aria-hidden="true"></i>
          </button>
        </section>
        <p v-if="!groups.length" class="menu-message">{{ settings.models.length ? "没有匹配的模型" : "暂无可用模型，请先配置提供商。" }}</p>
      </div>
      <div v-else ref="levelList" class="level-list">
        <button
          v-for="level in levels" :key="level" type="button" data-option :data-level="level"
          class="option thinking-choice" :aria-pressed="session?.thinkingLevel === level"
          :class="{ current: session?.thinkingLevel === level }" :disabled="locked || loading"
          @click="setLevel(level)"
        >
          <i :class="['mdi', session?.thinkingLevel === level ? 'mdi-radiobox-marked' : 'mdi-radiobox-blank']" aria-hidden="true"></i>
          <span class="option-copy">
            <strong>{{ thinkingLevelLabel(level) }}</strong>
            <small>{{ thinkingLevelDescription(level) }}</small>
          </span>
        </button>
        <p v-if="!current" class="menu-message">当前模型不在可用列表中，请重新选择模型。</p>
        <p v-else-if="levels.length === 1" class="menu-message">当前模型仅支持此档位。</p>
      </div>
      <p v-if="web.error" role="alert" class="menu-message">{{ web.error }}</p>
      <footer v-if="panel === 'model'">
        <button type="button" :disabled="locked || loading || settings.models.length < 2" @click="cycle(-1)">上一个</button>
        <button type="button" :disabled="locked || loading || settings.models.length < 2" @click="cycle(1)">下一个</button>
        <button type="button" class="manage" :disabled="web.changing" @click="router.push('/settings?section=model')">管理模型</button>
      </footer>
    </AgentMenu>
  </div>
</template>

<style scoped>
.session-selectors { min-width: 0; display: flex; align-items: center; gap: 3px; }
.selector {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 9px;
  min-width: 0;
  height: 34px;
  color: var(--pix-text-secondary);
  background: var(--pix-bg-left);
  border: 1px solid var(--pix-border-light);
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
}
.selector:hover:not(:disabled), .selector[aria-expanded="true"] { color: var(--pix-accent); background: var(--pix-accent-light); }
.selector:disabled { opacity: .67; }
.model-btn { max-width: 284px; }
.thinking-btn { flex: none; }
.selector > span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.selector .mdi, .search .mdi { font-size: 16px; }
.selector .mdi-chevron-down { color: var(--pix-text-muted); font-size: 15px; }
.model-list, .level-list { position: relative; max-height: 380px; overflow-y: auto; overscroll-behavior: contain; padding: 0 7px; }
.search { margin: 4px 14px 7px; border: 1px solid var(--pix-border); border-radius: 8px; padding: 0 10px; display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.search:focus-within { border-color: var(--pix-accent); box-shadow: 0 0 0 3px var(--pix-accent-light); }
.search input { height: 36px; width: 100%; min-width: 0; outline: none; }
h3, .model-name { font-size: 12px; padding: 8px 10px 5px; color: var(--pix-text-muted); overflow-wrap: anywhere; }
h3 { display: flex; align-items: center; justify-content: space-between; background: white; position: sticky; top: 0; z-index: 1; font-weight: 600; }
.model-name { padding: 0 16px 8px; }
.option { display: flex; width: 100%; align-items: center; gap: 10px; border-radius: 8px; padding: 8px 10px; min-height: 40px; text-align: left; }
.option:hover { background: var(--pix-bg-hover); }
.option:focus-visible { outline-offset: -2px; }
.option.current { color: var(--pix-accent); background: var(--pix-accent-light); }
.model-option.current { box-shadow: inset 3px 0 var(--pix-accent); }
.option-copy { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; overflow-wrap: anywhere; }
.option-copy strong { font-weight: 550; }
.option-copy small { color: var(--pix-text-muted); font-size: 12px; }
.option .mdi { font-size: 18px; }
.tags { display: flex; gap: 6px; flex-wrap: wrap; }
.tags:empty { display: none; }
.tags span { font-size: 11px; padding: 0 5px; border-radius: 5px; background: #edf0f6; color: var(--pix-text-secondary); }
.tags .reasoning { color: var(--pix-accent-hover); background: #e5e0ff; }
.tags .vision { color: #2756b7; background: #e5f0ff; }
footer { display: flex; align-items: center; flex-shrink: 0; border-top: 1px solid var(--pix-border-light); padding: 6px 8px 0; margin-top: 5px; }
footer button, .menu-message button { color: var(--pix-accent); font-size: 13px; min-height: 32px; padding: 0 10px; border-radius: 6px; }
footer button:hover { background: var(--pix-bg-hover); }
.manage { margin-left: auto; }
.menu-message { padding: 9px 14px; color: var(--pix-text-muted); font-size: 13px; }
.menu-message[role=alert] { color: var(--pix-error); }
@container center (max-width: 595px) {
  .thinking-prefix { display: none; }
  .selector { padding: 0 5px; gap: 3px; }
  .selector .mdi-cube-outline { display: none; }
}
@media (max-width: 760px) {
  .search input { height: 42px; font-size: 16px; }
  .selector { height: 38px; }
}
</style>
