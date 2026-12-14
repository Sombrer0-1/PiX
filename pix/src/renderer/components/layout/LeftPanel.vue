<script setup lang="ts">
/**
 * LeftPanel - project and session navigation (solo only).
 */
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useRpc } from "../../composables/useRpc";
import { useLiveSessions } from "../../composables/useLiveSessions";
import { useProjectStore } from "../../stores/project-store";
import { useSessionStore } from "../../stores/session-store";
import { deriveSessionTitle, formatSessionTime } from "@/utils/session-title";
import type { AgentMessage } from "@/types/rpc";
import type { SessionInfo } from "@/types/session";

const router = useRouter();
const rpc = useRpc();
const liveSessions = useLiveSessions();
const projectStore = useProjectStore();
const sessionStore = useSessionStore();

const searchQuery = ref("");
const pinnedIds = ref<Set<string>>(new Set());
const deletingSession = ref<string | null>(null);
const showDeleteDialog = ref(false);
const confirmDeleteSession = ref<SessionInfo | null>(null);
const deleteError = ref<string | null>(null);
const creating = ref(false);

const projectPath = computed(() => projectStore.currentProject?.path || "");
const deleteSessionTitle = computed(() => deriveSessionTitle(confirmDeleteSession.value));
const currentSessionId = computed(
  () => projectStore.currentSession?.id ?? rpc.sessionState.value?.sessionId ?? "",
);

const filteredSessions = computed(() => {
  const sessions = [...projectStore.sessions];
  sessions.sort((a, b) => {
    const aPinned = pinnedIds.value.has(a.id);
    const bPinned = pinnedIds.value.has(b.id);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    return (b.modified || b.created || "").localeCompare(a.modified || a.created || "");
  });
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return sessions;
  return sessions.filter((s) => {
    const title = deriveSessionTitle(s).toLowerCase();
    return title.includes(q) || (s.path || "").toLowerCase().includes(q);
  });
});

function isCurrentSession(session: SessionInfo): boolean {
  return !!session.id && session.id === currentSessionId.value;
}

function isLive(session: SessionInfo): boolean {
  return liveSessions.isLive(session.id) || liveSessions.isLive(session.path);
}

function togglePin(session: SessionInfo, ev: Event): void {
  ev.stopPropagation();
  const next = new Set(pinnedIds.value);
  if (next.has(session.id)) next.delete(session.id);
  else next.add(session.id);
  pinnedIds.value = next;
}

async function refreshCurrentSession(): Promise<void> {
  const sessionFile = rpc.sessionState.value?.sessionFile;
  const sessionId = rpc.sessionState.value?.sessionId;
  projectStore.syncCurrentSession(sessionFile, sessionId);
}

async function newSession(): Promise<void> {
  if (!projectPath.value || !rpc.isConnected.value || creating.value) return;
  creating.value = true;
  try {
    const result = await rpc.newSession();
    if (!result || result.cancelled) return;
    await projectStore.listSessions();
    await refreshCurrentSession();
    sessionStore.clearSession();
    const messages = await rpc.getMessages();
    if (Array.isArray(messages) && messages.length > 0) {
      sessionStore.loadMessages(messages as AgentMessage[]);
    }
  } finally {
    creating.value = false;
  }
}

async function selectSession(session: SessionInfo): Promise<void> {
  if (isCurrentSession(session)) return;
  const result = await rpc.switchSession(session.path);
  if (!result || result.cancelled) return;
  await refreshCurrentSession();
  const messages = await rpc.getMessages();
  if (Array.isArray(messages) && messages.length > 0) {
    sessionStore.loadMessages(messages as AgentMessage[]);
  }
}

function requestDelete(session: SessionInfo, ev: Event): void {
  ev.stopPropagation();
  confirmDeleteSession.value = session;
  deleteError.value = null;
  showDeleteDialog.value = true;
}

async function confirmDelete(): Promise<void> {
  const session = confirmDeleteSession.value;
  if (!session) return;
  deletingSession.value = session.id;
  deleteError.value = null;
  try {
    const result = await window.pixApi.deleteSession(session.path);
    if (!result?.success) {
      deleteError.value = result?.error || "删除失败";
      return;
    }
    await projectStore.listSessions();
    if (isCurrentSession(session)) {
      sessionStore.clearSession();
      await refreshCurrentSession();
    }
    showDeleteDialog.value = false;
    confirmDeleteSession.value = null;
  } catch (err) {
    deleteError.value = err instanceof Error ? err.message : String(err);
  } finally {
    deletingSession.value = null;
  }
}

function goHome(): void {
  void router.push("/");
}
function goSettings(): void {
  void router.push("/settings");
}
</script>

<template>
  <div class="left-panel">
    <div class="sidebar-brand"><span class="brand-mark">P</span><strong>PiX Lite</strong></div>
    <div class="panel-header">
      <div class="project-name-row">
        <div class="project-icon">{{ (projectStore.currentProject?.name || "P")[0] }}</div>
        <div class="project-name" :title="projectStore.currentProject?.name">
          {{ projectStore.currentProject?.name || "未打开项目" }}
        </div>
        <span class="project-mode-label">单人</span>
      </div>
      <div class="project-path" :title="projectPath">{{ projectPath }}</div>
    </div>

    <div class="panel-actions">
      <button
        class="new-session-btn"
        :disabled="!projectPath || !rpc.isConnected.value || creating"
        @click="newSession"
      >
        <span class="btn-icon">+</span>
        <span>{{ creating ? "创建中…" : "新建会话" }}</span>
      </button>
    </div>

    <div class="panel-search">
      <div class="search-wrapper">
        <input
          v-model="searchQuery"
          type="text"
          class="search-input"
          aria-label="搜索会话"
          placeholder="搜索会话..."
          spellcheck="false"
        />
      </div>
    </div>

    <div class="session-list">
      <button
        v-for="session in filteredSessions"
        :key="session.id || session.path"
        type="button"
        class="session-item"
        :class="{ active: isCurrentSession(session), live: isLive(session) }"
        @click="selectSession(session)"
      >
        <div class="session-title-row">
          <span class="session-title">{{ deriveSessionTitle(session) }}</span>
          <span v-if="isLive(session)" class="live-dot" title="进行中" />
        </div>
        <div class="session-meta">
          <span>{{ formatSessionTime(session.modified || session.created) }}</span>
          <button type="button" class="pin-btn" title="置顶" @click="togglePin(session, $event)">
            {{ pinnedIds.has(session.id) ? "★" : "☆" }}
          </button>
          <button type="button" class="del-btn" title="删除" @click="requestDelete(session, $event)">×</button>
        </div>
      </button>
      <div v-if="filteredSessions.length === 0" class="empty-sessions">暂无会话</div>
    </div>

    <div class="panel-footer">
      <button type="button" class="footer-btn" @click="goHome">首页</button>
      <button type="button" class="footer-btn" @click="goSettings">设置</button>
    </div>

    <v-dialog v-model="showDeleteDialog" max-width="420">
      <v-card>
        <v-card-title>删除会话</v-card-title>
        <v-card-text>
          确定删除「{{ deleteSessionTitle }}」？此操作不可恢复。
          <v-alert v-if="deleteError" type="error" density="compact" class="mt-2">{{ deleteError }}</v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="showDeleteDialog = false">取消</v-btn>
          <v-btn color="error" :loading="!!deletingSession" @click="confirmDelete">删除</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.left-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #f8f9fb;
  border-right: 1px solid #e8eaf0;
}
.sidebar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 16px 8px;
  font-weight: 700;
}
.brand-mark {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: #6b5ce7;
  color: #fff;
  display: grid;
  place-items: center;
  font-size: 12px;
}
.panel-header { padding: 8px 16px 12px; }
.project-name-row { display: flex; align-items: center; gap: 8px; }
.project-icon {
  width: 28px; height: 28px; border-radius: 8px; background: #e8eaf0;
  display: grid; place-items: center; font-weight: 700;
}
.project-name { flex: 1; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-mode-label { font-size: 12px; color: #64748b; }
.project-path { margin-top: 4px; font-size: 12px; color: #94a3b8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.panel-actions { padding: 0 16px 12px; }
.new-session-btn {
  width: 100%; display: flex; align-items: center; justify-content: center; gap: 6px;
  border: 0; border-radius: 10px; padding: 10px; background: #6b5ce7; color: #fff; cursor: pointer;
}
.new-session-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.panel-search { padding: 0 16px 8px; }
.search-input {
  width: 100%; border: 1px solid #e8eaf0; border-radius: 8px; padding: 8px 10px; background: #fff;
}
.session-list { flex: 1; overflow: auto; padding: 4px 8px 16px; }
.session-item {
  width: 100%; text-align: left; border: 0; background: transparent; border-radius: 10px;
  padding: 10px; cursor: pointer; margin-bottom: 4px;
}
.session-item:hover { background: #eef0f6; }
.session-item.active { background: #ebe7ff; }
.session-title { font-weight: 600; font-size: 13px; }
.session-meta { display: flex; align-items: center; gap: 6px; margin-top: 4px; font-size: 12px; color: #94a3b8; }
.live-dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; }
.pin-btn, .del-btn { border: 0; background: transparent; cursor: pointer; color: #94a3b8; }
.empty-sessions { padding: 24px 8px; text-align: center; color: #94a3b8; font-size: 13px; }
.panel-footer { display: flex; gap: 8px; padding: 12px 16px; border-top: 1px solid #e8eaf0; }
.footer-btn { flex: 1; border: 1px solid #e8eaf0; background: #fff; border-radius: 8px; padding: 8px; cursor: pointer; }
</style>
