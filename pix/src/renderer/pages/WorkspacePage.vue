<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useRouter } from "vue-router";
import { TERMINAL_PHASES, WEB_LIMITS, type RunPhase } from "@shared/web-api";
import { useWebStore } from "../stores/web-store";
import { formatRelativeDay } from "../utils/relative-day";
import WritingComposer from "../components/input/WritingComposer.vue";
import WritingTranscript from "../components/session/WritingTranscript.vue";

const router = useRouter();
const store = useWebStore();
const { state, sessions, connection, error, submitting, hasMoreSessions } = storeToRefs(store);
const collapsed = ref(false);
const drawerOpen = ref(false);
const query = ref("");
const switchHint = ref("");
const renaming = ref(false);
const titleDraft = ref("");
const nameInput = ref<HTMLInputElement | null>(null);
const menuButton = ref<HTMLButtonElement | null>(null);
const newButton = ref<HTMLButtonElement | null>(null);
const terminalPhases = new Set<RunPhase>(TERMINAL_PHASES);
const currentId = computed(() => state.value?.session.sessionId);
const empty = computed(() => !state.value?.runs.length && !state.value?.pending);
const busy = computed(() => submitting.value || state.value?.runs.some((run) => !terminalPhases.has(run.phase)));
const title = computed(() => state.value?.session.sessionName
  || sessions.value.find((row) => row.id === currentId.value)?.title
  || (empty.value ? "新对话" : "写作助手"));
const modelName = computed(() => state.value?.session.model?.id || "配置模型");
const visibleRows = computed(() => {
  const filter = query.value.trim().toLocaleLowerCase();
  let lastDay = "";
  return sessions.value.filter((row) => row.title.toLocaleLowerCase().includes(filter)).map((row) => {
    const day = formatRelativeDay(Date.parse(row.modified));
    const label = lastDay === day ? "" : day;
    lastDay = day;
    return { ...row, label };
  });
});

watch(currentId, () => {
  renaming.value = false;
  switchHint.value = "";
});
watch(busy, (value) => {
  if (!value) switchHint.value = "";
});

function goSettings(section?: "model" | "auth"): void {
  drawerOpen.value = false;
  void router.push({ path: "/settings", query: section ? { section } : {} });
}

async function toggleDrawer(): Promise<void> {
  drawerOpen.value = !drawerOpen.value;
  await nextTick();
  (drawerOpen.value ? newButton : menuButton).value?.focus();
}

function handleResize(): void {
  if (window.innerWidth > 760) drawerOpen.value = false;
}

onMounted(() => window.addEventListener("resize", handleResize));
onUnmounted(() => window.removeEventListener("resize", handleResize));

async function onSelect(id: string | null): Promise<void> {
  if (busy.value) {
    switchHint.value = "请先停止或等这次完成";
    if (drawerOpen.value) await toggleDrawer();
    return;
  }
  switchHint.value = "";
  drawerOpen.value = false;
  query.value = "";
  await store.select(id);
}

async function startRename(): Promise<void> {
  titleDraft.value = title.value;
  renaming.value = true;
  await nextTick();
  nameInput.value?.select();
}

async function saveName(): Promise<void> {
  if (!titleDraft.value.trim()) return;
  await store.rename(titleDraft.value.trim());
  if (title.value === titleDraft.value.trim()) renaming.value = false;
}

function logout(): void {
  if (store.hasDrafts && !window.confirm("退出会清除这个标签页里所有对话的未发送草稿。确定退出吗？")) return;
  void store.logout();
}
</script>

<template>
  <div class="writing-room" :class="{ collapsed }" @keydown.esc="drawerOpen && toggleDrawer()">
    <aside class="session-list" :class="{ open: drawerOpen }" aria-label="对话列表">
      <div class="brand-row">
        <div class="pix-brand">
          <img src="../assets/pix-mark.svg" alt="" width="37" height="37" />
          <span>PiX <small>Lite</small></span>
        </div>
        <button class="icon-btn desktop" type="button" aria-label="收起侧栏" title="收起侧栏" @click="collapsed = true">
          <i class="mdi mdi-view-sidebar-outline" aria-hidden="true"></i>
        </button>
        <button class="icon-btn mobile" type="button" aria-label="关闭对话列表" @click="toggleDrawer">
          <i class="mdi mdi-close" aria-hidden="true"></i>
        </button>
      </div>
      <button ref="newButton" class="new-chat" type="button" @click="onSelect(null)">
        <i class="mdi mdi-plus" aria-hidden="true"></i>新对话
      </button>
      <label v-if="sessions.length || query" class="search">
        <i class="mdi mdi-magnify" aria-hidden="true"></i>
        <input v-model="query" type="search" placeholder="搜索对话" aria-label="搜索对话" />
      </label>
      <h2 class="history-heading">最近对话</h2>
      <nav class="history" aria-label="最近对话">
        <p v-if="!sessions.length" class="no-history">开始写作后，您可以在这里找回之前的对话。</p>
        <p v-else-if="!visibleRows.length" class="no-history">没有找到相关对话</p>
        <template v-for="row in visibleRows" :key="row.id">
          <p v-if="row.label" class="day">{{ row.label }}</p>
          <button
            class="session-item" type="button" :title="row.title"
            :data-session-id="row.id" :aria-current="row.id === currentId ? 'true' : undefined"
            @click="onSelect(row.id)"
          >
            <i class="mdi mdi-chat-outline" aria-hidden="true"></i>
            <span>{{ row.title }}</span>
          </button>
        </template>
        <button v-if="hasMoreSessions" class="more" type="button" @click="store.loadMoreSessions()">加载更多对话</button>
      </nav>
      <div class="side-footer">
        <button type="button" class="settings" @click="goSettings()"><i class="mdi mdi-cog-outline" aria-hidden="true"></i>设置</button>
        <button class="icon-btn" type="button" title="退出登录" aria-label="退出登录" @click="logout">
          <i class="mdi mdi-logout" aria-hidden="true"></i>
        </button>
      </div>
    </aside>
    <button v-if="drawerOpen" class="drawer-backdrop" type="button" tabindex="-1" aria-label="收起对话列表" @click="toggleDrawer"></button>
    <main class="writing-main" :inert="drawerOpen">
      <header class="room-bar">
        <button ref="menuButton" class="icon-btn mobile" type="button" aria-label="打开对话列表" :aria-expanded="drawerOpen" @click="toggleDrawer">
          <i class="mdi mdi-menu" aria-hidden="true"></i>
        </button>
        <button v-if="collapsed" class="icon-btn desktop" type="button" aria-label="展开侧栏" @click="collapsed = false">
          <i class="mdi mdi-view-sidebar-outline" aria-hidden="true"></i>
        </button>
        <form v-if="renaming" class="rename" @submit.prevent="saveName" @keydown.esc.stop="renaming = false">
          <input ref="nameInput" v-model="titleDraft" aria-label="对话名称" :maxlength="WEB_LIMITS.sessionNameMaxCodePoints" />
          <button class="icon-btn" type="submit" aria-label="保存名称" :disabled="!titleDraft.trim()"><i class="mdi mdi-check" aria-hidden="true"></i></button>
          <button class="icon-btn" type="button" aria-label="取消改名" @click="renaming = false"><i class="mdi mdi-close" aria-hidden="true"></i></button>
        </form>
        <template v-else>
          <h1 :title="title">{{ title }}</h1>
          <button v-if="state?.session.head && !busy" type="button" class="icon-btn rename-btn" aria-label="修改对话名称" title="修改对话名称" @click="startRename">
            <i class="mdi mdi-pencil-outline" aria-hidden="true"></i>
          </button>
          <button type="button" class="model-btn" :title="state?.mock ? '本地演示，不会调用真实模型' : modelName" @click="goSettings('model')">
            <span class="dot" :class="{ amber: state?.mock || !state?.session.modelReady }"></span>
            <span class="model-name">{{ state?.mock ? "本地演示" : modelName }}</span>
            <i class="mdi mdi-chevron-down" aria-hidden="true"></i>
          </button>
        </template>
        <button class="mobile icon-btn" type="button" aria-label="新对话" @click="onSelect(null)">
          <i class="mdi mdi-square-edit-outline" aria-hidden="true"></i>
        </button>
      </header>
      <div v-if="state?.mock" class="notice demo" role="status">本地演示，不会调用真实模型。</div>
      <div v-if="connection === 'offline'" class="notice" role="status">
        实时连接已断开，正在重连。
        <button type="button" @click="store.sync()">刷新状态</button>
      </div>
      <div v-if="error || switchHint" class="notice error" role="alert">
        <span>{{ error || switchHint }}</span>
        <button type="button" class="icon-btn" aria-label="关闭提示" @click="error = null; switchHint = ''"><i class="mdi mdi-close" aria-hidden="true"></i></button>
      </div>
      <div class="writing-stage" :class="{ empty }">
        <div v-if="empty" class="welcome">
          <img src="../assets/writing-desk.svg" alt="" />
          <h2>今天想写点什么？</h2>
        </div>
        <WritingTranscript
          v-else :key="currentId" :runs="state?.runs ?? []" :before="state?.before ?? null"
          @download="store.download" @earlier="store.loadEarlier" @revise="store.revise"
        />
        <div v-if="state && !state.session.modelReady" class="model-notice">
          <i class="mdi mdi-information-outline" aria-hidden="true"></i>
          <span>可以先写草稿，配置模型后再发送。</span>
          <button type="button" @click="goSettings('model')">配置模型<i class="mdi mdi-arrow-right" aria-hidden="true"></i></button>
        </div>
        <WritingComposer />
      </div>
    </main>
  </div>
</template>

<style scoped>
.writing-room {
  display: flex;
  height: 100%;
  min-height: 0;
  background: var(--pix-bg-app);
}
button { font-size: 16px; }
.icon-btn, .new-chat, .settings, .model-btn, .session-item, .search {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  border-radius: 10px;
}
.icon-btn {
  width: 44px;
  justify-content: center;
  color: var(--pix-text-muted);
  flex-shrink: 0;
}
.icon-btn:hover, .session-item:hover, .settings:hover, .model-btn:hover {
  color: var(--pix-accent-hover);
  background: #1b553012;
}
.session-list {
  display: flex;
  flex: 0 0 var(--pix-left-width);
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  min-height: 0;
  padding: 16px 17px 12px;
  background: var(--pix-bg-left);
  border-right: 1px solid var(--pix-border-light);
}
.brand-row, .side-footer, .room-bar, .rename, .notice, .model-notice {
  display: flex;
  align-items: center;
}
.brand-row { padding: 2px 0 12px 5px; justify-content: space-between; }
.new-chat {
  gap: 8px;
  padding: 0 16px;
  min-height: 48px;
  color: white;
  background: var(--pix-accent);
  font-weight: 600;
  font-size: 17px;
  box-shadow: 0 2px 4px #1d493f12;
}
.new-chat:hover { background: var(--pix-accent-hover); }
.search {
  padding: 0 12px;
  gap: 9px;
  color: var(--pix-text-muted);
  border: 1px solid #dbe2da;
  background: #ffffff87;
}
.search:focus-within { border-color: var(--pix-border-focus); }
.search input { flex: 1; width: 0; outline: none; font-size: 16px; }
.history-heading { margin: 14px 10px 0; font-size: 15px; font-weight: 600; color: var(--pix-text-secondary); }
.history { flex: 1; min-height: 0; overflow-y: auto; }
.no-history { margin: 0 10px; color: var(--pix-text-muted); font-size: 15px; line-height: 1.8; }
.day { color: var(--pix-text-muted); margin: 18px 10px 6px; font-size: 14px; }
.day:first-child { margin-top: 0; }
.session-item { width: 100%; padding: 0 11px; margin-bottom: 3px; font-size: 16px; color: #33483e; }
.session-item[aria-current] { background: #dce9df; color: var(--pix-accent-hover); font-weight: 600; }
.session-item .mdi { font-size: 18px; opacity: .8; }
.session-item span, .model-name, h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.more { width: 100%; min-height: 44px; color: var(--pix-accent); }
.side-footer { gap: 10px; padding-top: 10px; border-top: 1px solid #d9e0d7; }
.settings { flex: 1; padding: 0 11px; color: var(--pix-text-secondary); }
.writing-main, .writing-stage {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
.room-bar { min-height: 68px; padding: 8px clamp(16px, 3vw, 38px); gap: 6px; }
h1 { font-size: 18px; font-weight: 600; color: var(--pix-text-secondary); }
.rename { width: min(100%, 600px); min-width: 0; }
.rename input { flex: 1; min-width: 0; background: white; border-radius: 8px; padding: 8px; font-size: 17px; border: 1px solid var(--pix-border); }
.rename-btn .mdi { font-size: 18px; }
.model-btn { margin-left: auto; gap: 9px; padding: 0 10px; color: var(--pix-text-secondary); min-width: 0; max-width: 42%; font-size: 15px; }
.model-btn .mdi { font-size: 18px; }
.dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #3d926c; }
.dot.amber { background: #ce8d30; }
.notice, .model-notice {
  align-self: center;
  flex-shrink: 0;
  gap: 9px;
  width: min(calc(100% - 2 * var(--pix-gutter)), var(--pix-reading));
  min-height: 44px;
  padding: 2px 10px 2px 14px;
  border-radius: 12px;
  font-size: 15px;
  background: #fbf1db;
  color: #815216;
  overflow-wrap: anywhere;
}
.notice.error { color: var(--pix-error); background: var(--pix-error-bg); max-height: 26vh; overflow: auto; }
.notice.demo { background: transparent; min-height: 26px; justify-content: center; margin-bottom: 6px; }
.notice button, .model-notice button { margin-left: auto; font-weight: 600; min-height: 44px; flex: none; color: inherit; }
.model-notice { margin-bottom: 12px; background: var(--pix-accent-light); color: var(--pix-accent-hover); }
.model-notice button { display: inline-flex; align-items: center; gap: 3px; }
.model-notice button .mdi { font-size: 17px; }
.writing-stage.empty { overflow-y: auto; padding: 12px 0 clamp(36px, 11vh, 120px); }
.empty > * { flex-shrink: 0; }
.empty .welcome { text-align: center; margin: auto auto 30px; }
.empty .welcome img { width: clamp(190px, 34vh, 282px); display: block; margin: 0 auto 16px; }
.empty .welcome h2 {
  font: 700 clamp(32px, 3.2vw, 42px)/1.4 var(--pix-font-book);
  letter-spacing: .04em;
  color: #183e34;
  padding-left: .4em;
}
.empty .writing-composer { margin-bottom: auto; }
.mobile, .drawer-backdrop { display: none; }
@media (min-width: 761px) {
  .collapsed .session-list { display: none; }
}
@media (min-width: 761px) and (max-width: 980px) {
  .session-list { flex-basis: 225px; padding-inline: 12px; }
}
@media (max-width: 760px) {
  .desktop { display: none; }
  .mobile { display: inline-flex; }
  .room-bar { min-height: 56px; padding: 6px 8px; gap: 3px; }
  .model-btn { font-size: 14px; gap: 4px; max-width: 36%; padding: 0 4px; }
  h1 { font-size: 17px; flex-shrink: 2; }
  .session-list { display: none; position: fixed; z-index: 30; inset: 0 auto 0 0; width: min(87vw, 300px); box-shadow: var(--pix-shadow-lg); }
  .session-list.open { display: flex; }
  .drawer-backdrop { display: block; position: fixed; z-index: 20; inset: 0; border: 0; background: #132c2455; }
  .empty .welcome { margin-bottom: 22px; }
  .empty .welcome img { width: min(61vw, 236px); margin-bottom: 12px; }
  .empty .welcome h2 { font-size: clamp(26px, 7.5vw, 32px); }
  .notice, .model-notice { font-size: 14px; }
  .model-notice > .mdi { display: none; }
}
@media (max-height: 620px) {
  .empty .welcome img { width: 156px; margin-bottom: 6px; }
  .empty .welcome { margin-bottom: 16px; }
  .empty .welcome h2 { font-size: 27px; }
  .writing-stage.empty { padding-block: 8px 14px; }
}
@media (max-height: 470px) {
  .session-list { gap: 5px; padding-block: 6px; }
  .brand-row { padding-block: 0; }
  .history-heading { display: none; }
  .side-footer { padding-top: 0; }
  .empty .welcome img { display: none; }
  .empty .welcome { margin: 0 auto 12px; }
  .room-bar { min-height: 48px; padding-block: 2px; }
}
</style>
