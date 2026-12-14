<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { storeToRefs } from "pinia";
import { useRouter } from "vue-router";
import { WEB_LIMITS, type RunView } from "@shared/web-api";
import { useWebStore } from "../stores/web-store";
import { formatRelativeDay } from "../utils/relative-day";
import ExecutionMode from "../components/input/ExecutionMode.vue";
import WritingComposer from "../components/input/WritingComposer.vue";
import WritingTranscript from "../components/session/WritingTranscript.vue";
import SessionContext from "../components/session/SessionContext.vue";

const router = useRouter();
const store = useWebStore();
const { state, sessions, connection, error, busy, changing, hasMoreSessions } = storeToRefs(store);
const width = ref(window.innerWidth);
const mobile = computed(() => width.value <= 760);
const narrow = computed(() => width.value <= 1100);
const collapsed = ref(false);
const drawerOpen = ref(false);
const contextOpen = ref(!narrow.value);
const overlay = computed(() => drawerOpen.value || (contextOpen.value && narrow.value));
const query = ref("");
const pins = ref(new Set<string>());
const switchHint = ref("");
const renaming = ref(false);
const exporting = ref(false);
const titleDraft = ref("");
const nameInput = ref<HTMLInputElement | null>(null);
const menuButton = ref<HTMLButtonElement | null>(null);
const contextButton = ref<HTMLButtonElement | null>(null);
const contextPanel = ref<HTMLElement | null>(null);
const newButton = ref<HTMLButtonElement | null>(null);
const composer = ref<InstanceType<typeof WritingComposer> | null>(null);
const currentId = computed(() => state.value?.session.sessionId);
const empty = computed(() => !state.value?.runs.length && !state.value?.pending);
const title = computed(() => state.value?.session.sessionName
  || sessions.value.find((row) => row.id === currentId.value)?.title
  || (empty.value ? "新会话" : "当前会话"));
const status = computed(() => {
  if (connection.value === "offline") return "重连中";
  if (changing.value) return "更新中";
  if (store.stopping) return "停止中";
  if (state.value?.pending) return "等待输入";
  if (!busy.value) return "空闲";
  return state.value?.runs.at(-1)?.activity || "运行中";
});
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const visibleRows = computed(() => {
  const filter = query.value.trim().toLocaleLowerCase();
  let lastDay = "";
  return sessions.value.filter((row) => row.title.toLocaleLowerCase().includes(filter))
    .sort((a, b) => Number(pins.value.has(b.id)) - Number(pins.value.has(a.id)))
    .map((row) => {
      const date = Date.parse(row.modified);
      const day = pins.value.has(row.id) ? "已置顶" : formatRelativeDay(date);
      const label = lastDay === day ? "" : day;
      lastDay = day;
      return { ...row, label, time: Number.isFinite(date) ? timeFormat.format(date) : "" };
    });
});

watch(currentId, () => {
  renaming.value = false;
  switchHint.value = "";
});
watch(busy, (value) => {
  if (value) renaming.value = false;
  else switchHint.value = "";
});

function goSettings(section?: "model" | "auth"): void {
  drawerOpen.value = false;
  void router.push({ path: "/settings", query: section ? { section } : {} });
}
async function toggleDrawer(): Promise<void> {
  drawerOpen.value = !drawerOpen.value;
  if (drawerOpen.value && narrow.value) contextOpen.value = false;
  await nextTick();
  (drawerOpen.value ? newButton : menuButton).value?.focus({ preventScroll: true });
}
async function toggleContext(): Promise<void> {
  contextOpen.value = !contextOpen.value;
  drawerOpen.value = false;
  await nextTick();
  if (contextOpen.value && narrow.value) contextPanel.value?.querySelector("button")?.focus();
  else if (!contextOpen.value) contextButton.value?.focus({ preventScroll: true });
}
function closeDrawer(): void {
  if (drawerOpen.value) void toggleDrawer();
  else if (narrow.value && contextOpen.value) void toggleContext();
}
function handleResize(): void {
  const wasNarrow = narrow.value;
  width.value = window.innerWidth;
  if (!mobile.value) drawerOpen.value = false;
  if (wasNarrow !== narrow.value) contextOpen.value = !narrow.value;
}
onMounted(() => window.addEventListener("resize", handleResize));
onUnmounted(() => window.removeEventListener("resize", handleResize));

async function onSelect(id: string | null): Promise<void> {
  if (busy.value) {
    switchHint.value = "请先停止或等这次完成";
    closeDrawer();
    return;
  }
  if (changing.value) return;
  switchHint.value = "";
  drawerOpen.value = false;
  query.value = "";
  await store.select(id);
  if (!mobile.value) composer.value?.focus();
}

async function openSelector(menu: "model" | "thinking"): Promise<void> {
  if (narrow.value) contextOpen.value = false;
  await nextTick();
  composer.value?.openSelector(menu);
}

function revise(run: RunView): void {
  store.revise(run);
  composer.value?.focus();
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

async function exportSession(): Promise<void> {
  if (!currentId.value || !state.value?.session.head || busy.value || exporting.value) return;
  exporting.value = true;
  try {
    await store.exportMarkdown(title.value);
  } finally {
    exporting.value = false;
  }
}

function logout(): void {
  if (store.hasDrafts && !window.confirm("退出会清除这个标签页里所有会话的未发送草稿。确定退出吗？")) return;
  void store.logout();
}
</script>

<template>
  <div class="writing-room" :class="{ collapsed }" @keydown.esc="closeDrawer">
    <aside class="session-list" :class="{ open: drawerOpen }" :inert="narrow && contextOpen" aria-label="会话列表">
      <div class="brand-row">
        <div class="pix-brand">
          <img src="../assets/pix-mark.svg" alt="" width="30" height="30" />
          <span>PiX <small>Lite</small></span>
        </div>
        <button class="icon-btn desktop" type="button" aria-label="收起侧栏" title="收起侧栏" @click="collapsed = true">
          <i class="mdi mdi-dock-left" aria-hidden="true"></i>
        </button>
        <button class="icon-btn mobile" type="button" aria-label="关闭对话列表" @click="toggleDrawer">
          <i class="mdi mdi-close" aria-hidden="true"></i>
        </button>
      </div>
      <button ref="newButton" class="new-chat" type="button" :disabled="changing" @click="onSelect(null)">
        <i class="mdi mdi-plus" aria-hidden="true"></i>新建会话
      </button>
      <label class="search">
        <i class="mdi mdi-magnify" aria-hidden="true"></i>
        <input v-model="query" type="search" placeholder="搜索会话" aria-label="搜索对话" />
      </label>
      <nav class="history" aria-label="最近会话">
        <p v-if="!sessions.length" class="no-history">暂无会话</p>
        <p v-else-if="!visibleRows.length" class="no-history">没有匹配的会话</p>
        <template v-for="row in visibleRows" :key="row.id">
          <p v-if="row.label" class="day">{{ row.label }}</p>
          <div class="session-item" :class="{ active: row.id === currentId }">
            <button class="session-entry" type="button" :title="row.title" :disabled="changing"
              :data-session-id="row.id" :aria-current="row.id === currentId ? 'true' : undefined" @click="onSelect(row.id)">
              <i class="mdi mdi-message-outline" aria-hidden="true"></i>
              <span>{{ row.title }}</span>
            </button>
            <time v-if="!pins.has(row.id)" :datetime="row.modified">{{ row.time }}</time>
            <button class="pin icon-btn" type="button" :class="{ pinned: pins.has(row.id) }" :title="pins.has(row.id) ? '取消置顶' : '置顶'"
              :aria-label="(pins.has(row.id) ? '取消置顶 ' : '置顶 ') + row.title" :aria-pressed="pins.has(row.id)"
              @click="pins.has(row.id) ? pins.delete(row.id) : pins.add(row.id)">
              <i class="mdi" :class="pins.has(row.id) ? 'mdi-pin' : 'mdi-pin-outline'"></i>
            </button>
          </div>
        </template>
        <button v-if="hasMoreSessions" class="more" type="button" @click="store.loadMoreSessions()">加载更多会话</button>
      </nav>
      <div class="side-footer">
        <button type="button" class="settings" @click="goSettings()"><i class="mdi mdi-cog-outline" aria-hidden="true"></i>设置</button>
        <button class="icon-btn" type="button" title="退出登录" aria-label="退出登录" @click="logout"><i class="mdi mdi-logout"></i></button>
      </div>
    </aside>
    <button v-if="overlay" class="drawer-backdrop" type="button" tabindex="-1" aria-label="收起侧栏" @click="closeDrawer"></button>
    <main class="writing-main" :inert="overlay">
      <header class="room-bar">
        <button ref="menuButton" class="icon-btn mobile" type="button" aria-label="打开对话列表" :aria-expanded="drawerOpen" @click="toggleDrawer">
          <i class="mdi mdi-menu" aria-hidden="true"></i>
        </button>
        <button v-if="collapsed" class="icon-btn desktop" type="button" aria-label="展开侧栏" @click="collapsed = false">
          <i class="mdi mdi-dock-left" aria-hidden="true"></i>
        </button>
        <form v-if="renaming" class="rename" @submit.prevent="saveName" @keydown.esc.stop="renaming = false">
          <input ref="nameInput" v-model="titleDraft" aria-label="会话名称" :maxlength="WEB_LIMITS.sessionNameMaxCodePoints" />
          <button class="icon-btn" type="submit" aria-label="保存名称" :disabled="!titleDraft.trim()"><i class="mdi mdi-check"></i></button>
          <button class="icon-btn" type="button" aria-label="取消改名" @click="renaming = false"><i class="mdi mdi-close"></i></button>
        </form>
        <template v-else>
          <h1>Agent 对话</h1>
          <div v-if="!empty" class="session-name">
            <i class="mdi mdi-chevron-right" aria-hidden="true"></i>
            <span :title="title">{{ title }}</span>
            <button v-if="state?.session.head && !busy" type="button" class="icon-btn rename-btn" aria-label="修改会话名称" title="修改会话名称" @click="startRename">
              <i class="mdi mdi-pencil-outline"></i>
            </button>
          </div>
          <span class="status" :class="{ active: busy, pending: state?.pending || connection === 'offline' }" role="status">{{ status }}</span>
          <div class="actions">
            <ExecutionMode />
            <button v-if="!empty" type="button" class="icon-btn" :disabled="busy || exporting" title="导出 Markdown" aria-label="导出会话" @click="exportSession">
              <i class="mdi mdi-file-export-outline"></i>
            </button>
            <button class="mobile icon-btn" type="button" aria-label="新建会话" @click="onSelect(null)">
              <i class="mdi mdi-square-edit-outline" aria-hidden="true"></i>
            </button>
            <button v-if="!contextOpen" ref="contextButton" type="button" class="icon-btn" title="上下文" aria-label="打开上下文" @click="toggleContext">
              <i class="mdi mdi-dock-right"></i>
            </button>
          </div>
        </template>
      </header>
      <div v-if="state?.mock" class="notice demo" role="status">本地演示，不会调用真实模型。</div>
      <div v-if="connection === 'offline'" class="notice" role="status">
        实时连接已断开，正在重连。<button type="button" @click="store.sync()">刷新状态</button>
      </div>
      <div v-if="error || switchHint" class="notice error" role="alert">
        <span>{{ error || switchHint }}</span>
        <button type="button" class="icon-btn" aria-label="关闭提示" @click="error = null; switchHint = ''"><i class="mdi mdi-close"></i></button>
      </div>
      <div class="writing-stage">
        <div v-if="empty" class="welcome">
          <img src="../assets/orbit.svg" alt="" width="104" height="80" />
          <h2>新会话</h2>
          <p>在下方描述任务，或添加文件开始对话。</p>
        </div>
        <WritingTranscript v-else :key="currentId" :runs="state?.runs ?? []" :before="state?.before ?? null"
          @download="store.download" @earlier="store.loadEarlier" @revise="revise" />
        <div v-if="state && !state.session.modelReady" class="model-notice">
          <span>尚未选择可用模型</span>
          <button type="button" @click="openSelector('model')">选择模型</button>
          <button type="button" @click="goSettings('model')">配置提供商</button>
        </div>
        <WritingComposer ref="composer" @new-session="onSelect(null)" @settings="goSettings()" @context="toggleContext" @export="exportSession" />
      </div>
    </main>
    <aside v-if="contextOpen" ref="contextPanel" class="side-context" aria-label="上下文">
      <SessionContext @close="toggleContext" @model="openSelector('model')" @thinking="openSelector('thinking')" />
    </aside>
  </div>
</template>

<style scoped>
.writing-room { display: flex; height: 100%; min-height: 0; background: var(--pix-bg-app); }
.icon-btn, .new-chat, .settings, .session-entry, .search {
  display: inline-flex; align-items: center; gap: 9px;
  min-height: 34px; border-radius: 8px;
}
.icon-btn { width: 34px; justify-content: center; color: var(--pix-text-muted); flex-shrink: 0; }
.icon-btn:hover, .settings:hover { color: var(--pix-accent-hover); background: var(--pix-bg-hover); }
.session-list {
  display: flex;
  flex: 0 0 var(--pix-left-width);
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  min-height: 0;
  padding: 0 16px;
  background: var(--pix-bg-left);
  border-right: 1px solid var(--pix-border-light);
}
.brand-row, .side-footer, .room-bar, .actions, .rename, .notice, .model-notice, .session-name {
  display: flex; align-items: center;
}
.brand-row { height: 63px; flex: none; justify-content: space-between; }
.new-chat {
  justify-content: center; min-height: 40px; padding: 0 14px;
  color: white; background: var(--pix-accent); font-weight: 550;
}
.new-chat:hover { background: var(--pix-accent-hover); }
.search { padding: 0 10px; gap: 7px; min-height: 36px; color: var(--pix-text-muted); border: 1px solid var(--pix-border-light); background: white; }
.search:focus-within { border-color: var(--pix-border-focus); }
.search input { flex: 1; width: 0; outline: none; font-size: 13px; }
.history { flex: 1; min-height: 0; overflow-y: auto; margin-inline: -6px; }
.no-history { text-align: center; margin: 20px 0; color: var(--pix-text-muted); font-size: 13px; }
.day { color: var(--pix-text-muted); margin: 18px 10px 5px; font-size: 12px; }
.day:first-child { margin-top: 6px; }
.session-item { display: flex; align-items: center; border-radius: 8px; position: relative; margin: 2px 0; }
.session-item:hover { background: var(--pix-bg-hover); }
.session-item.active { color: var(--pix-accent-hover); background: var(--pix-bg-active); }
.session-entry { flex: 1; min-width: 0; min-height: 40px; padding: 7px 10px; color: inherit; font-size: 14px; text-align: left; }
.session-entry span, .session-name span { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.session-entry .mdi { font-size: 16px; opacity: .85; }
.session-item time { font-size: 11px; padding-right: 10px; color: var(--pix-text-muted); }
.session-item .pin { min-height: 30px; width: 30px; margin-right: 4px; color: var(--pix-text-muted); }
.pin .mdi { font-size: 16px; }
.pin.pinned { color: var(--pix-accent); }
@media (hover: hover) {
  .session-item:not(:hover):not(:focus-within) .pin:not(.pinned) { width: 0; margin: 0; overflow: hidden; }
  .session-item:hover time, .session-item:focus-within time { display: none; }
}
@media (hover: none) { .session-item time { display: none; } }
.more { width: 100%; min-height: 40px; color: var(--pix-accent); }
.side-footer { gap: 10px; padding: 11px 0; border-top: 1px solid var(--pix-border-light); }
.settings { flex: 1; padding: 0 9px; color: var(--pix-text-secondary); }
.writing-main, .writing-stage { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.writing-main { container: center / inline-size; }
.room-bar { height: var(--pix-topbar-height); flex: none; padding: 0 18px; gap: 9px; border-bottom: 1px solid var(--pix-border-light); }
h1 { font-size: 15px; font-weight: 600; flex: none; }
.session-name { gap: 6px; min-width: 0; overflow: hidden; color: var(--pix-text-secondary); font-size: 13px; }
.session-name .mdi { font-size: 16px; color: var(--pix-text-muted); }
.rename { width: min(100%, 600px); min-width: 0; }
.rename input { flex: 1; min-width: 0; background: white; border-radius: 8px; padding: 6px 9px; font-size: 14px; border: 1px solid var(--pix-border); }
.rename-btn { width: 26px; }
.status { display: inline-flex; gap: 6px; align-items: center; white-space: nowrap; padding: 2px 9px; color: var(--pix-text-muted); background: var(--pix-bg-left); border-radius: 20px; font-size: 12px; }
.status::before { content: ""; width: 6px; height: 6px; background: #99a1b3; border-radius: 50%; }
.status.active { background: var(--pix-accent-light); color: var(--pix-accent-hover); }
.status.active::before { background: var(--pix-accent); }
.status.pending { background: var(--pix-warning-bg); color: var(--pix-warning); }
.status.pending::before { background: var(--pix-warning); }
.actions { margin-left: auto; gap: 5px; flex: none; }
.notice, .model-notice {
  align-self: center;
  flex-shrink: 0;
  gap: 8px;
  width: min(calc(100% - 2 * var(--pix-gutter)), var(--pix-reading));
  min-height: 36px;
  padding: 2px 10px 2px 14px;
  border-radius: 9px;
  font-size: 13px;
  background: var(--pix-warning-bg);
  color: var(--pix-warning);
  overflow-wrap: anywhere;
  margin-top: 8px;
}
.notice.error { color: var(--pix-error); background: var(--pix-error-bg); max-height: 24dvh; overflow: auto; }
.notice.demo { background: transparent; min-height: 20px; justify-content: center; margin-top: 5px; }
.notice button, .model-notice button { margin-left: auto; min-height: 34px; font-size: 13px; flex: none; color: inherit; }
.model-notice { background: var(--pix-accent-light); color: var(--pix-accent-hover); flex-wrap: wrap; }
.model-notice button + button { margin-left: 4px; }
.welcome { flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: center; align-items: center; padding: 0 20px; text-align: center; overflow: hidden; }
.welcome img { filter: drop-shadow(0 9px 16px #6b5ce72b); margin-bottom: 14px; }
.welcome h2 { font-size: 22px; font-weight: 600; }
.welcome p { font-size: 14px; color: var(--pix-text-muted); margin-top: 4px; }
.side-context { flex: 0 0 var(--pix-right-width); border-left: 1px solid var(--pix-border-light); min-width: 0; }
.mobile { display: none; }
.drawer-backdrop { position: fixed; z-index: 20; inset: 0; background: #151b2c38; }
@media (min-width: 761px) { .collapsed .session-list { display: none; } }
@media (max-width: 1100px) {
  .side-context { position: fixed; z-index: 30; inset: 0 0 0 auto; width: min(90vw, 330px); box-shadow: var(--pix-shadow-lg); }
}
@media (max-width: 760px) {
  .desktop { display: none; }
  .mobile { display: inline-flex; }
  .session-list { display: none; position: fixed; z-index: 30; inset: 0 auto 0 0; width: min(87vw, 286px); box-shadow: var(--pix-shadow-lg); }
  .session-list.open { display: flex; }
  .room-bar { padding: 0 8px; gap: 4px; }
  .search input { font-size: 16px; }
  .icon-btn { min-height: 38px; }
}
@container center (max-width: 600px) {
  .writing-stage { --pix-gutter: 14px; }
  .status { display: none; }
  .actions { gap: 1px; }
  .session-name > i { display: none; }
  h1:has(+ .session-name) { display: none; }
}
@container center (max-width: 440px) {
  .room-bar { gap: 2px; padding-inline: 5px; }
  .session-name { gap: 1px; }
  .room-bar .icon-btn { width: 31px; }
}
@media (max-height: 510px) {
  .welcome img { display: none; }
  .brand-row { height: 45px; }
  .session-list { gap: 6px; }
}
</style>
