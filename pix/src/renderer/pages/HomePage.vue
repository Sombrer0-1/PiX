<script setup lang="ts">
/**
 * Home Page (lite web)
 */
import { ref, onMounted, computed } from "vue";
import { useRouter } from "vue-router";
import { useSettingsStore } from "../stores/settings-store";
import { useProjectStore } from "../stores/project-store";
import { useSessionStore } from "../stores/session-store";
import { useRpc } from "../composables/useRpc";
import ProjectOpenDialog from "../components/project/ProjectOpenDialog.vue";
import { toPlain } from "../utils/plain";
import { formatRelativeDay } from "../utils/relative-day";
import { mapDesktopApiError } from "../utils/desktop-api";
import type { ProjectInfo, ProjectLocation, ProjectLocationInput } from "@/types/session";

const router = useRouter();
const settingsStore = useSettingsStore();
const projectStore = useProjectStore();
const sessionStore = useSessionStore();
const rpc = useRpc();

const piDetection = ref<{ found: boolean; path: string; note?: string } | null>(null);
const piDetecting = ref(true);
const showOpenDialog = ref(false);
const opening = ref(false);
const openError = ref<string | null>(null);
const bootError = ref<string | null>(null);

onMounted(async () => {
  bootError.value = null;
  piDetecting.value = true;
  try {
    await projectStore.loadSettings();
    await settingsStore.load();
  } catch (err) {
    bootError.value = mapDesktopApiError(err, "应用启动失败，无法连接后端");
  }
  try {
    piDetection.value = await settingsStore.detectPi();
  } catch {
    piDetection.value = { found: true, path: "direct", note: "进程内直连" };
  } finally {
    piDetecting.value = false;
  }
});

const recentProjects = computed(() => projectStore.recentProjects);
const defaultCwd = computed(() => {
  const first = recentProjects.value[0];
  return first?.path || processCwdFallback();
});

function processCwdFallback(): string {
  return "/workspace";
}

const piStatusLabel = computed(() => {
  if (piDetecting.value) return "正在连接后端…";
  if (piDetection.value?.found) return piDetection.value.note || "后端已就绪";
  return "后端未就绪";
});

function formatDate(ts: number): string {
  return formatRelativeDay(ts);
}

function openProject(): void {
  openError.value = null;
  showOpenDialog.value = true;
}

async function resolveAndEnter(input: ProjectLocationInput): Promise<void> {
  opening.value = true;
  openError.value = null;
  try {
    const resolved = await window.pixApi.resolveProjectLocation(toPlain(input));
    if (!resolved.success || !resolved.location) {
      openError.value = resolved.error || "无法解析工作目录";
      return;
    }
    await enterWorkspace(resolved.location);
  } catch (err) {
    openError.value = mapDesktopApiError(err, "打开项目失败");
  } finally {
    opening.value = false;
  }
}

async function handleOpenLocation(input: ProjectLocationInput): Promise<void> {
  await resolveAndEnter(input);
  if (!openError.value) {
    showOpenDialog.value = false;
  }
}

async function openRecentProject(project: ProjectInfo): Promise<void> {
  await resolveAndEnter({
    environment: project.environment?.kind === "wsl"
      ? { kind: "windows" }
      : (project.environment || { kind: "windows" }),
    path: project.physicalPath || project.path,
  });
}

async function enterWorkspace(location: ProjectLocation): Promise<void> {
  await projectStore.openProject(toPlain(location), { loadSessions: false });
  await window.pixApi.setWorkspaceMode(toPlain(location), "solo");

  const started = await rpc.startRuntime(toPlain(location));
  if (!started) {
    openError.value = "启动 Agent 运行时失败";
    return;
  }
  sessionStore.clearSession();
  await router.push("/workspace");
}

async function removeRecent(project: ProjectInfo, ev: Event): Promise<void> {
  ev.stopPropagation();
  await projectStore.removeRecentProject(project);
}
</script>

<template>
  <div class="home-page">
    <div class="home-container-wrapper">
      <div class="home-container">
        <header class="home-header">
          <div class="home-logo">Pi</div>
          <div class="home-heading">
            <h1 class="home-title">PiX Lite</h1>
            <p class="home-subtitle">单 Agent 人机协作</p>
          </div>
        </header>

        <div class="home-card">
          <div class="pi-status-row" role="status">
            <span class="pi-status-dot" :class="{ ready: !!piDetection?.found, detecting: piDetecting }"></span>
            <span>{{ piStatusLabel }}</span>
          </div>

          <p v-if="bootError" class="home-error" role="alert">加载失败：{{ bootError }}</p>
          <p v-if="opening" class="home-opening" role="status">正在打开项目…</p>

          <div class="home-actions">
            <v-btn
              class="open-project-btn"
              variant="flat"
              color="primary"
              size="large"
              block
              prepend-icon="mdi-folder-open-outline"
              :loading="opening"
              :disabled="opening || piDetecting"
              @click="openProject"
            >
              打开工作目录
            </v-btn>
          </div>
        </div>

        <section v-if="recentProjects.length > 0" class="home-section">
          <h2 class="section-title">最近项目</h2>
          <v-card class="recent-card" variant="flat">
            <v-list density="default" bg-color="transparent" class="recent-list">
              <v-list-item
                v-for="project in recentProjects"
                :key="project.physicalPath || project.path"
                :aria-label="`打开项目 ${project.name}`"
                :disabled="opening"
                class="project-list-item"
                @click="openRecentProject(project)"
              >
                <template #default>
                  <div class="project-open-title">{{ project.name }}</div>
                  <div class="project-meta">
                    <span class="project-open-subtitle">{{ formatDate(project.lastOpened) }}</span>
                  </div>
                  <div class="project-path-mono" :title="project.path">{{ project.path }}</div>
                </template>
                <template #append>
                  <button
                    class="project-delete-btn"
                    type="button"
                    title="从最近列表移除"
                    @click="removeRecent(project, $event)"
                  >
                    <v-icon size="18">mdi-close</v-icon>
                  </button>
                </template>
              </v-list-item>
            </v-list>
          </v-card>
        </section>

        <div class="home-footer-actions">
          <v-btn variant="text" prepend-icon="mdi-cog-outline" @click="router.push('/settings')">设置</v-btn>
        </div>
      </div>
    </div>

    <ProjectOpenDialog
      v-model="showOpenDialog"
      :default-cwd="defaultCwd"
      :submitting="opening"
      :error="openError"
      @open="handleOpenLocation"
    />
  </div>
</template>

<style scoped>
.home-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.7), rgba(247, 248, 252, 0.96)),
    var(--pix-bg-app, #f7f8fc);
}
.home-container-wrapper {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 16px;
}
.home-container {
  width: min(560px, 100%);
}
.home-header {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 24px;
}
.home-logo {
  width: 48px;
  height: 48px;
  border-radius: 12px;
  background: #6b5ce7;
  color: #fff;
  display: grid;
  place-items: center;
  font-weight: 700;
  font-size: 20px;
}
.home-title {
  margin: 0;
  font-size: 28px;
  font-weight: 700;
}
.home-subtitle {
  margin: 2px 0 0;
  color: #64748b;
}
.home-card {
  background: #fff;
  border: 1px solid #e8eaf0;
  border-radius: 16px;
  padding: 20px;
  margin-bottom: 24px;
}
.pi-status-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  color: #475569;
  font-size: 14px;
}
.pi-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #cbd5e1;
}
.pi-status-dot.ready {
  background: #22c55e;
}
.pi-status-dot.detecting {
  background: #f59e0b;
}
.home-error {
  color: #bf575d;
  margin: 0 0 12px;
}
.home-opening {
  color: #64748b;
  margin: 0 0 12px;
}
.home-section {
  margin-bottom: 16px;
}
.section-title {
  font-size: 14px;
  color: #64748b;
  margin: 0 0 8px;
}
.recent-card {
  border: 1px solid #e8eaf0;
  border-radius: 12px;
}
.project-list-item {
  cursor: pointer;
}
.project-open-title {
  font-weight: 600;
}
.project-meta {
  display: flex;
  gap: 8px;
  color: #64748b;
  font-size: 12px;
}
.project-path-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: #94a3b8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.project-delete-btn {
  border: 0;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
}
.home-footer-actions {
  display: flex;
  justify-content: center;
  margin-top: 8px;
}
</style>
