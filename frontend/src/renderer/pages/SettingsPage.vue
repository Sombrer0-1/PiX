<script setup lang="ts">
/**
 * 网页设置。草稿只在保存成功后写回基线。
 */
import { computed, ref, onMounted, onUnmounted, watch, nextTick } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import { SettingsRequestError, useSettingsStore } from "../stores/settings-store";
import { useAuthStore } from "../stores/auth-store";
import { useWebStore } from "../stores/web-store";
import type { ModelInfo, ThinkingLevel } from "@shared/web-api";
import type { Preferences } from "../../shared/web-api";
import { thinkingLevelItems, thinkingLevelLabel } from "../utils/thinking-labels";
import SettingsGroup from "../components/settings/SettingsGroup.vue";
import SettingsRow from "../components/settings/SettingsRow.vue";
import CustomProviders from "../components/settings/CustomProviders.vue";

const router = useRouter();
const route = useRoute();
const settingsStore = useSettingsStore();
const authStore = useAuthStore();
const web = useWebStore();

type SettingsSection = "general" | "images" | "model" | "custom" | "auth" | "advanced";
const activeSection = ref<SettingsSection>("model");
const providerFilter = ref("");
const filteredProviders = computed(() => {
  const query = providerFilter.value.trim().toLowerCase();
  return Object.fromEntries(Object.entries(authStore.authStatus)
    .filter(([name]) => name.toLowerCase().includes(query))
    .sort(([, a], [, b]) => Number(!!b.source || b.configured) - Number(!!a.source || a.configured)));
});
const searchQuery = ref("");
const navigationOpen = ref(false);
const navigation = ref<HTMLElement | null>(null);
const menuButton = ref<HTMLButtonElement | null>(null);
const settingsScroll = ref<HTMLElement | null>(null);
const sections: {
  key: SettingsSection;
  label: string;
  icon: string;
  group: string;
  description: string;
  keywords: string;
}[] = [
  {
    key: "general",
    label: "常规",
    icon: "mdi-cog-outline",
    group: "使用偏好",
    description: "设置新会话的默认思考强度。",
    keywords: "默认思考 思考强度",
  },
  {
    key: "images",
    label: "图片理解",
    icon: "mdi-eye-outline",
    group: "使用偏好",
    description: "管理图片输入与辅助视觉模型。",
    keywords: "自动缩放 禁图 阻止图片 视觉 提供商",
  },
  {
    key: "model",
    label: "模型与连接",
    icon: "mdi-chip",
    group: "模型与集成",
    description: "管理默认模型、可用范围与连接方式。",
    keywords: "模型 传输 transport SSE WebSocket 自动重试",
  },
  {
    key: "custom",
    label: "自定义提供商",
    icon: "mdi-connection",
    group: "模型与集成",
    description: "",
    keywords: "Provider 模型目录 baseUrl API Key 从 API 获取 导入",
  },
  {
    key: "auth",
    label: "API 密钥",
    icon: "mdi-key-outline",
    group: "模型与集成",
    description: "配置内置提供商的 API 密钥。密钥不会回显，也不会写入浏览器存储。",
    keywords: "API Key 密钥 保存 替换 删除",
  },
  {
    key: "advanced",
    label: "高级",
    icon: "mdi-tune",
    group: "应用",
    description: "执行模式、压缩与新会话的主动压缩。",
    keywords: "执行模式 审批 只读 自动压缩 主动压缩 ACP",
  },
];
const sectionKeys = new Set<SettingsSection>(sections.map((section) => section.key));
const currentSection = computed(() => sections.find((section) => section.key === activeSection.value)!);
const filteredGroups = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  return ["模型与集成", "使用偏好", "应用"]
    .map((label) => ({
      label,
      sections: sections.filter(
        (section) =>
          section.group === label &&
          (!query || `${section.label} ${section.description} ${section.keywords}`.toLowerCase().includes(query)),
      ),
    }))
    .filter((group) => group.sections.length > 0);
});
function selectSection(section: SettingsSection): void {
  activeSection.value = section;
  if (typeof router.replace === "function") void router.replace({ path: "/settings", query: { section } });
  closeNavigation();
}
function closeNavigation(): void {
  const wasOpen = navigationOpen.value;
  navigationOpen.value = false;
  if (wasOpen) void nextTick(() => menuButton.value?.focus());
}
watch(navigationOpen, async (open) => {
  if (open) {
    await nextTick();
    navigation.value?.querySelector<HTMLInputElement>("input")?.focus();
  }
});
function handleNavigationKey(event: KeyboardEvent): void {
  if (!navigationOpen.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeNavigation();
  }
}
function handleResize(): void {
  if (window.innerWidth > 760) closeNavigation();
}
onMounted(() => {
  window.addEventListener("keydown", handleNavigationKey);
  window.addEventListener("resize", handleResize);
});
onUnmounted(() => {
  window.removeEventListener("keydown", handleNavigationKey);
  window.removeEventListener("resize", handleResize);
});

const defaultProvider = ref("");
const defaultModel = ref("");
const defaultThinkingLevel = ref<ThinkingLevel>("xhigh");
const executionMode = ref<Preferences["executionMode"]>("approval");
const autoCompact = ref(true);
const defaultAcp = ref(false);
const enabledModels = ref("");
const transport = ref<Preferences["transport"]>("auto");
const retryEnabled = ref(true);
const imageAutoResize = ref(true);
const blockImages = ref(false);
const takeHerEyesEnabled = ref(false);
const takeHerEyesModel = ref("");

const saving = ref(false);
const saved = ref(false);
const loading = ref(true);
const loadError = ref("");
const saveError = ref("");
const authError = ref("");
const authBusy = ref<string | null>(null);
const modelError = ref("");
const pendingAuthDelete = ref<string | null>(null);
const showAuthDeleteDialog = computed({
  get: () => pendingAuthDelete.value !== null,
  set: (open: boolean) => {
    if (!open) pendingAuthDelete.value = null;
  },
});
const showDiscardDialog = ref(false);
const providersDirty = ref(false);
const providersSaving = ref(false);
const writingSettings = computed(() => saving.value || providersSaving.value || !!authBusy.value);
const baseline = ref("");
const editingProvider = ref<string | null>(null);
const editingKeys = ref<Record<string, string>>({});
const customProviderNames = ref<Set<string>>(new Set());
let leaveConfirmed = false;

const executionModeItems = [
  { title: "只读模式", value: "read-only" },
  { title: "审批模式", value: "approval" },
  { title: "自动执行", value: "unattended" },
];
const executionModeDescription = computed(() => {
  switch (executionMode.value) {
    case "read-only":
      return "只允许读取和搜索，禁止修改文件或执行写操作。";
    case "unattended":
      return "工具调用不会弹出审批，请确认风险可接受。";
    default:
      return "在工作目录外写文件或执行命中风险规则的命令前，先请求批准。";
  }
});
const transportOptions = [
  { title: "自动", value: "auto" },
  { title: "SSE", value: "sse" },
  { title: "WebSocket", value: "websocket" },
];
const modelItems = computed(() => [
  { title: "不指定", value: "" },
  ...settingsStore.models.map((model) => ({
    title: `${model.provider}/${model.id}`,
    value: modelKey(model),
  })),
]);
const visionModelItems = computed(() =>
  settingsStore.models
    .filter((model: ModelInfo) => model.input?.includes("image"))
    .map((model: ModelInfo) => ({
      title: `${model.provider}/${model.id}`,
      value: modelKey(model),
    })),
);
const selectedModelKey = computed({
  get: () => (defaultProvider.value && defaultModel.value ? `${defaultProvider.value}/${defaultModel.value}` : ""),
  set: (key: string) => {
    const parsed = parseModelKey(key);
    defaultProvider.value = parsed?.provider ?? "";
    defaultModel.value = parsed?.modelId ?? "";
  },
});
const supportedThinking = computed(() => {
  const active = web.state?.session.model;
  const key = selectedModelKey.value || (active ? modelKey(active) : "");
  const levels = settingsStore.models.find((item) => modelKey(item) === key)?.thinkingLevels;
  return levels?.length ? thinkingLevelItems.filter((item) => levels.includes(item.value)) : thinkingLevelItems;
});
const formSnapshot = computed(() => JSON.stringify(changesFromForm()));
const dirty = computed(() => baseline.value !== "" && formSnapshot.value !== baseline.value);
const loaded = computed(() => settingsStore.isLoaded);

function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}
function parseModelKey(key: string): { provider: string; modelId: string } | undefined {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash >= key.length - 1) return undefined;
  return { provider: key.slice(0, slash), modelId: key.slice(slash + 1) };
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function isUnauthenticated(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as { code?: string }).code === "UNAUTHENTICATED";
}
function clearKeyDrafts(): void {
  editingKeys.value = {};
  editingProvider.value = null;
  pendingAuthDelete.value = null;
}
function syncSectionFromRoute(): void {
  const section = route.query.section;
  if (typeof section === "string" && sectionKeys.has(section as SettingsSection)) {
    activeSection.value = section as SettingsSection;
  }
}
function applyPreferences(prefs: Preferences): void {
  defaultProvider.value = prefs.defaultProvider ?? "";
  defaultModel.value = prefs.defaultModel ?? "";
  defaultThinkingLevel.value = prefs.defaultThinkingLevel;
  executionMode.value = prefs.executionMode;
  autoCompact.value = prefs.compactEnabled;
  defaultAcp.value = prefs.defaultAcp === true;
  enabledModels.value = prefs.enabledModels?.join(", ") ?? "";
  transport.value = prefs.transport;
  retryEnabled.value = prefs.retryEnabled;
  imageAutoResize.value = prefs.autoResizeImages;
  blockImages.value = prefs.blockImages;
  takeHerEyesEnabled.value = prefs.takeHerEyes.enabled;
  takeHerEyesModel.value =
    prefs.takeHerEyes.provider && prefs.takeHerEyes.modelId
      ? `${prefs.takeHerEyes.provider}/${prefs.takeHerEyes.modelId}`
      : "";
  baseline.value = formSnapshot.value;
}
async function loadSettings(): Promise<void> {
  const wasDirty = dirty.value;
  loading.value = true;
  loadError.value = "";
  syncSectionFromRoute();
  try {
    await settingsStore.load();
    if (settingsStore.preferences && !wasDirty) applyPreferences(settingsStore.preferences);
    try {
      await authStore.refreshStatus(false);
    } catch (error) {
      if (isUnauthenticated(error)) clearKeyDrafts();
      authError.value = errorText(error);
    }
    try {
      const custom = await settingsStore.getCustomProviders();
      customProviderNames.value = new Set(Object.keys(custom.providers));
    } catch (error) {
      if (isUnauthenticated(error)) clearKeyDrafts();
      authError.value = errorText(error);
    }
  } catch (error) {
    if (isUnauthenticated(error)) {
      clearKeyDrafts();
      authStore.clearSensitive();
    }
    loadError.value = errorText(error);
  } finally {
    loading.value = false;
  }
}
function changesFromForm(): Preferences {
  const eye = parseModelKey(takeHerEyesModel.value);
  const patterns = enabledModels.value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return {
    defaultProvider: defaultProvider.value || null,
    defaultModel: defaultModel.value || null,
    defaultThinkingLevel: defaultThinkingLevel.value,
    defaultAcp: defaultAcp.value === true,
    takeHerEyes: {
      enabled: takeHerEyesEnabled.value,
      ...(eye ? { provider: eye.provider, modelId: eye.modelId } : {}),
    },
    executionMode: executionMode.value,
    compactEnabled: autoCompact.value,
    retryEnabled: retryEnabled.value,
    autoResizeImages: imageAutoResize.value,
    blockImages: blockImages.value,
    enabledModels: patterns.length > 0 ? patterns : null,
    transport: transport.value,
  };
}
function changedPreferences(): Partial<Preferences> {
  const original: Preferences = JSON.parse(baseline.value);
  return Object.fromEntries(Object.entries(changesFromForm()).filter(([key, value]) =>
    JSON.stringify(original[key as keyof Preferences]) !== JSON.stringify(value),
  ));
}
async function saveSettings(): Promise<void> {
  if (writingSettings.value || loading.value || !dirty.value) return;
  saveError.value = "";
  saved.value = false;
  saving.value = true;
  const submitted = formSnapshot.value;
  const changes = changedPreferences();
  try {
    const sessionId = web.state?.session.sessionId;
    const { defaultThinkingLevel: level, defaultModel: modelId, defaultProvider: provider, ...rest } = changes;
    const other: Partial<Preferences> = rest;
    const modelChanged = "defaultProvider" in changes || "defaultModel" in changes;
    if (modelChanged && defaultProvider.value && defaultModel.value) {
      await settingsStore.selectModel(defaultProvider.value, defaultModel.value, sessionId);
    } else if (modelChanged) {
      other.defaultProvider = provider ?? null;
      other.defaultModel = modelId ?? null;
    }
    if (level && (web.state?.session.modelReady || (modelChanged && defaultModel.value))) {
      await settingsStore.selectThinking(level, sessionId);
    } else if (level) {
      other.defaultThinkingLevel = level;
    }
    if (Object.keys(other).length) await settingsStore.save(other, sessionId);
    if ("enabledModels" in changes) await settingsStore.refreshModels();
    if (web.state && (modelChanged || level || web.connection === "offline")) await web.sync();
    if (settingsStore.preferences) applyPreferences(settingsStore.preferences);
    else baseline.value = submitted;
    saved.value = !dirty.value;
  } catch (error) {
    if (isUnauthenticated(error)) {
      clearKeyDrafts();
      authStore.clearSensitive();
    } else if (error instanceof SettingsRequestError && error.code === "STORAGE") {
      // SDK 偏好和界面偏好分文件写入。保留本次编辑，重试只提交仍有差异的字段。
      await loadSettings();
      if (settingsStore.isLoaded && settingsStore.preferences) {
        const current = settingsStore.preferences;
        applyPreferences(current);
        const persisted = baseline.value;
        applyPreferences({ ...current, ...changes });
        baseline.value = persisted;
      }
    }
    saveError.value = errorText(error);
  } finally {
    saving.value = false;
  }
}
async function useModelForSession(): Promise<void> {
  if (!defaultProvider.value || !defaultModel.value || saving.value) return;
  modelError.value = "";
  saving.value = true;
  try {
    await settingsStore.selectModel(defaultProvider.value, defaultModel.value, web.state?.session.sessionId);
    baseline.value = JSON.stringify({ ...JSON.parse(baseline.value), defaultModel: defaultModel.value, defaultProvider: defaultProvider.value });
    if (web.state) await web.sync();
    saved.value = true;
  } catch (error) {
    if (isUnauthenticated(error)) {
      clearKeyDrafts();
      authStore.clearSensitive();
    }
    modelError.value = errorText(error);
  } finally {
    saving.value = false;
  }
}
async function useThinkingForSession(): Promise<void> {
  modelError.value = "";
  saving.value = true;
  try {
    await settingsStore.selectThinking(defaultThinkingLevel.value, web.state?.session.sessionId);
    defaultThinkingLevel.value = settingsStore.preferences?.defaultThinkingLevel ?? defaultThinkingLevel.value;
    baseline.value = JSON.stringify({ ...JSON.parse(baseline.value), defaultThinkingLevel: defaultThinkingLevel.value });
    saved.value = true;
    if (web.state) await web.sync();
  } catch (error) {
    if (isUnauthenticated(error)) {
      clearKeyDrafts();
      authStore.clearSensitive();
    }
    modelError.value = errorText(error);
  } finally {
    saving.value = false;
  }
}
function toggleEditProvider(provider: string): void {
  if (customProviderNames.value.has(provider)) return;
  if (editingProvider.value === provider) {
    editingProvider.value = null;
    return;
  }
  editingProvider.value = provider;
  if (!(provider in editingKeys.value)) editingKeys.value[provider] = "";
}
async function saveKey(provider: string): Promise<void> {
  const key = editingKeys.value[provider]?.trim();
  if (!key || writingSettings.value) return;
  authBusy.value = provider;
  authError.value = "";
  try {
    await authStore.setApiKey(provider, key);
    editingKeys.value[provider] = "";
    editingProvider.value = null;
    if (web.state) await web.sync();
    if (!web.state?.session.modelReady) selectSection("model");
  } catch (error) {
    if (isUnauthenticated(error)) clearKeyDrafts();
    authError.value = errorText(error);
  } finally {
    authBusy.value = null;
  }
}
async function deleteKey(provider: string): Promise<void> {
  if (authBusy.value || customProviderNames.value.has(provider)) return;
  authBusy.value = provider;
  authError.value = "";
  try {
    await authStore.removeAuth(provider);
    editingKeys.value[provider] = "";
    editingProvider.value = null;
    if (web.state) await web.sync();
  } catch (error) {
    if (isUnauthenticated(error)) clearKeyDrafts();
    authError.value = errorText(error);
  } finally {
    authBusy.value = null;
  }
}
async function confirmDeleteKey(): Promise<void> {
  const provider = pendingAuthDelete.value;
  pendingAuthDelete.value = null;
  if (provider !== null) await deleteKey(provider);
}
function unsaved(): boolean {
  return dirty.value || providersDirty.value || Object.values(editingKeys.value).some((key) => key.trim() !== "");
}
function goBack(): void {
  if (writingSettings.value) return;
  if (unsaved()) {
    showDiscardDialog.value = true;
    return;
  }
  leaveSettings();
}
function leaveSettings(): void {
  showDiscardDialog.value = false;
  leaveConfirmed = true;
  clearKeyDrafts();
  void router.replace("/workspace");
}
onBeforeRouteLeave(() => {
  if (leaveConfirmed || web.connection === "login") return true;
  if (writingSettings.value) return false;
  if (unsaved()) {
    showDiscardDialog.value = true;
    return false;
  }
  return true;
});
watch(
  () => authStore.sensitiveNonce,
  () => clearKeyDrafts(),
);
watch(activeSection, async (section) => {
  await nextTick();
  if (settingsScroll.value) settingsScroll.value.scrollTop = 0;
  if (section !== "auth") return;
  try {
    const result = await settingsStore.getCustomProviders();
    customProviderNames.value = new Set(Object.keys(result.providers));
  } catch {
    // 认证页仍可显示已读到的提供商状态。
  }
});
onMounted(() => {
  void loadSettings();
});
</script>

<template>
  <div class="settings-page">
    <nav ref="navigation" class="settings-sidebar" :class="{ open: navigationOpen }" aria-label="设置分类">
      <div class="pix-brand"><img src="../assets/pix-mark.svg" width="30" height="30" alt="" /><span>PiX <small>Lite</small></span></div>
      <input v-model="searchQuery" class="settings-search" type="search" placeholder="搜索设置…" aria-label="搜索设置" />
      <div class="navigation-groups">
        <div v-for="group in filteredGroups" :key="group.label" class="navigation-group">
          <h2>{{ group.label }}</h2>
          <button
            v-for="section in group.sections"
            :key="section.key"
            class="sidebar-item"
            :class="{ active: activeSection === section.key }"
            :aria-current="activeSection === section.key ? 'page' : undefined"
            @click="selectSection(section.key)"
          >
            <v-icon :icon="section.icon" size="18" /><span>{{ section.label }}</span>
          </button>
        </div>
        <p v-if="filteredGroups.length === 0" class="empty-search">没有匹配的设置</p>
      </div>
      <button class="sidebar-back" :disabled="writingSettings" @click="goBack">
        <v-icon icon="mdi-arrow-left" size="18" />返回对话
      </button>
    </nav>
    <button v-if="navigationOpen" class="navigation-backdrop" tabindex="-1" aria-label="关闭设置分类" @click="closeNavigation" />
    <main class="settings-main" :inert="navigationOpen">
      <header class="settings-topbar">
        <button ref="menuButton" class="settings-mobile-menu" aria-label="打开设置分类" :aria-expanded="navigationOpen" @click="navigationOpen = true">
          <v-icon icon="mdi-menu" size="20" />
        </button>
        <button class="settings-canvas-back" :disabled="writingSettings" aria-label="返回对话" @click="goBack">
          <v-icon icon="mdi-arrow-left" size="18" />返回对话
        </button>
        <span>设置</span><span class="breadcrumb-separator">/</span><strong>{{ currentSection.label }}</strong>
      </header>
      <div ref="settingsScroll" class="settings-scroll">
        <div class="settings-content">
          <p v-if="web.state?.mock" class="current-model">本地演示。这里的设置与正式服务分开保存。</p>
          <div v-if="loading" class="load-notice" role="status">正在读取设置…</div>
          <v-alert v-if="loadError" type="error" density="compact" class="mb-4">
            {{ loadError }}<button class="inline-retry" @click="loadSettings">重试</button>
          </v-alert>
          <div :inert="loading || !loaded || writingSettings" class="settings-panels">
            <section v-show="activeSection === 'general'" class="section-panel" aria-label="general">
              <h1 class="section-title">常规</h1>
              <p class="section-desc">保存后立即应用到当前会话，并作为新会话的默认值。</p>
              <SettingsGroup title="对话">
                <SettingsRow title="默认思考强度" control-id="setting-defaultThinkingLevel" description="可选档位由模型决定。">
                  <v-select
                    v-model="defaultThinkingLevel"
                    id="setting-defaultThinkingLevel"
                    aria-label="默认思考强度"
                    density="compact"
                    :items="supportedThinking"
                    item-title="title"
                    item-value="value"
                    hide-details
                  />
                </SettingsRow>
                <SettingsRow v-if="web.state && web.state.session.thinkingLevel !== defaultThinkingLevel" title="单独应用" :description="'当前思考深度为' + thinkingLevelLabel(web.state.session.thinkingLevel) + '。其他设置保持不变。'">
                  <v-btn variant="outlined" :disabled="loading || saving" @click="useThinkingForSession">仅保存思考深度</v-btn>
                </SettingsRow>
              </SettingsGroup>
              <p v-if="modelError" class="save-feedback error">{{ modelError }}</p>
            </section>
            <section v-show="activeSection === 'images'" class="section-panel" aria-label="images">
              <h1 class="section-title">图片理解</h1>
              <p class="section-desc">管理图片输入与辅助视觉模型。</p>
              <SettingsGroup title="图片输入">
                <SettingsRow title="自动调整图片大小" control-id="setting-imageAutoResize" description="发送前自动缩放大图片。">
                  <v-switch
                    v-model="imageAutoResize"
                    id="setting-imageAutoResize"
                    aria-label="自动调整图片大小"
                    density="compact"
                    label="自动调整图片大小"
                    hide-details
                  />
                </SettingsRow>
                <SettingsRow title="阻止图片" control-id="setting-blockImages" description="阻止向任何模型发送图片，优先于辅助视觉模型。">
                  <v-switch v-model="blockImages" id="setting-blockImages" aria-label="阻止图片" density="compact" label="阻止图片" hide-details />
                </SettingsRow>
              </SettingsGroup>
              <SettingsGroup title="辅助视觉模型">
                <SettingsRow title="启用辅助视觉模型" control-id="setting-takeHerEyesEnabled" description="主模型不支持图片时，使用视觉模型生成图片上下文。">
                  <v-switch
                    v-model="takeHerEyesEnabled"
                    id="setting-takeHerEyesEnabled"
                    aria-label="启用辅助视觉模型"
                    density="compact"
                    label="启用辅助视觉模型"
                    hide-details
                    :disabled="blockImages"
                  />
                </SettingsRow>
                <SettingsRow title="辅助视觉模型" control-id="setting-takeHerEyesModel" description="只列出当前可用且支持图片的模型。">
                  <v-select
                    v-model="takeHerEyesModel"
                    id="setting-takeHerEyesModel"
                    aria-label="辅助视觉模型"
                    density="compact"
                    :items="visionModelItems"
                    item-title="title"
                    item-value="value"
                    hide-details
                    :disabled="!takeHerEyesEnabled || blockImages"
                    no-data-text="没有可用的视觉模型"
                  />
                </SettingsRow>
              </SettingsGroup>
            </section>
            <section v-show="activeSection === 'model'" class="section-panel" aria-label="model">
              <h1 class="section-title">模型与连接</h1>
              <p class="section-desc">保存后，模型立即应用到当前会话，并作为新会话的默认值。</p>
              <div v-if="loaded && !loading && !settingsStore.models.length" class="setup">
                <strong>还没有可用的模型</strong>
                <p>使用内置服务时，先添加 API 密钥。有自己的接口地址时，请添加自定义提供商。</p>
                <button type="button" @click="selectSection('auth')">添加 API 密钥</button>
                <button type="button" @click="selectSection('custom')">自定义提供商</button>
              </div>
              <p v-else-if="web.state?.session.model" class="current-model">当前会话使用 {{ web.state.session.model.provider }} / {{ web.state.session.model.id }}</p>
              <p v-else-if="loaded && !loading" class="current-model">请选择一个模型并保存，返回后即可继续当前会话。</p>
              <SettingsGroup title="模型选择">
                <SettingsRow title="默认模型" control-id="setting-defaultModel" description="也可以直接在对话输入框下方切换。选择「不指定」只清除默认值。" wide>
                  <v-select
                    v-model="selectedModelKey"
                    id="setting-defaultModel"
                    aria-label="默认模型"
                    density="compact"
                    :items="modelItems"
                    item-title="title"
                    item-value="value"
                    hide-details
                    no-data-text="没有可用模型"
                  />
                </SettingsRow>
                <SettingsRow v-if="selectedModelKey && (!web.state?.session.model || selectedModelKey !== modelKey(web.state.session.model))" title="单独应用" description="立即切换模型，其他设置保持不变。">
                  <v-btn variant="outlined" :disabled="loading || saving" @click="useModelForSession">仅保存模型</v-btn>
                </SettingsRow>
              </SettingsGroup>
              <p v-if="modelError" class="save-feedback error">{{ modelError }}</p>
              <SettingsGroup title="模型目录">
                <SettingsRow title="启用的模型" control-id="setting-enabledModels" description="多个范围用逗号分开，留空显示所有可用模型。" wide>
                  <v-text-field
                    v-model="enabledModels"
                    id="setting-enabledModels"
                    aria-label="启用的模型"
                    density="compact"
                    hide-details="auto"
                    placeholder="anthropic/*, openai/gpt-5*"
                  />
                </SettingsRow>
              </SettingsGroup>
              <SettingsGroup title="连接">
                <SettingsRow title="传输方式" control-id="setting-transport">
                  <v-select
                    v-model="transport"
                    id="setting-transport"
                    aria-label="传输方式"
                    density="compact"
                    :items="transportOptions"
                    item-title="title"
                    item-value="value"
                    hide-details
                  />
                </SettingsRow>
                <SettingsRow title="自动重试" control-id="setting-retryEnabled" description="自动重试失败的 API 请求。">
                  <v-switch v-model="retryEnabled" id="setting-retryEnabled" aria-label="自动重试" density="compact" label="自动重试" hide-details />
                </SettingsRow>
              </SettingsGroup>
            </section>
            <div v-show="activeSection === 'custom'" class="section-panel">
              <CustomProviders
                @dirty-change="providersDirty = $event"
                @saving-change="providersSaving = $event"
                @saved="web.connection === 'offline' && web.sync()"
              />
            </div>
            <section v-show="activeSection === 'auth'" class="section-panel" aria-label="auth">
              <h1 class="section-title">API 密钥</h1>
              <p class="section-desc">配置内置提供商的 API 密钥。密钥不会回显，也不会写入浏览器存储。</p>
              <v-alert v-if="authError" type="error" density="compact" class="mb-4">{{ authError }}</v-alert>
              <input v-model="providerFilter" class="provider-filter" type="search" placeholder="查找提供商，如 OpenAI" aria-label="查找提供商" />
              <div v-if="!authStore.isLoaded" class="auth-notice"><p>模型提供商列表尚未读取。</p></div>
              <div v-else-if="Object.keys(filteredProviders).length === 0" class="auth-notice"><p>没有找到匹配的提供商。</p></div>
              <div v-else class="auth-list">
                <v-card
                  v-for="(status, provider) in filteredProviders"
                  :key="provider"
                  :border="status.configured ? 'success' : undefined"
                  variant="outlined"
                  class="auth-card mb-3"
                >
                  <div
                    class="auth-provider-row"
                    role="button"
                    tabindex="0"
                    :aria-expanded="editingProvider === provider"
                    @keydown.enter="toggleEditProvider(provider)"
                    @keydown.space.prevent="toggleEditProvider(provider)"
                    @click="toggleEditProvider(provider)"
                  >
                    <div class="auth-provider-info">
                      <span class="auth-provider-name">{{ provider }}</span>
                      <span v-if="status.label" class="auth-provider-label">{{ status.label }}</span>
                      <span
                        v-if="customProviderNames.has(provider)"
                        class="auth-custom-hint"
                        role="link"
                        tabindex="0"
                        @click.stop="selectSection('custom')"
                        @keydown.enter.stop.prevent="selectSection('custom')"
                        @keydown.space.stop.prevent="selectSection('custom')"
                      >前往「自定义提供商」管理密钥</span>
                    </div>
                    <div class="auth-status-info">
                      <v-icon size="small" :color="status.configured ? 'success' : undefined" :icon="status.configured ? 'mdi-check-circle' : 'mdi-circle-outline'" />
                      <span class="auth-status-text">{{ status.configured ? "已配置" : status.source === "environment" ? "使用环境变量" : "未配置" }}</span>
                      <span v-if="status.source && status.source !== 'environment'" class="auth-source">{{ status.source === 'stored' ? '保存在服务器上' : '来自配置' }}</span>
                    </div>
                  </div>
                  <div v-if="editingProvider === provider" class="auth-edit-row">
                    <v-text-field
                      v-model="editingKeys[provider]"
                      type="password"
                      aria-label="API 密钥"
                      autocomplete="off"
                      :disabled="customProviderNames.has(provider) || saving || !!authBusy"
                        :placeholder="status.configured ? '输入新密钥以替换' : '粘贴 API 密钥'"
                      hide-details
                      density="comfortable"
                      class="mb-3"
                      @keydown.enter="saveKey(provider)"
                    />
                    <div class="auth-btn-group">
                      <v-btn
                        size="small"
                        color="primary"
                        variant="tonal"
                        :loading="authBusy === provider"
                        :disabled="saving || !!authBusy || customProviderNames.has(provider) || !editingKeys[provider]?.trim()"
                        @click="saveKey(provider)"
                      >保存</v-btn>
                      <v-btn
                        v-if="status.configured"
                        size="small"
                        color="error"
                        variant="text"
                        :disabled="saving || !!authBusy || customProviderNames.has(provider)"
                        @click="pendingAuthDelete = provider"
                      >删除</v-btn>
                    </div>
                  </div>
                </v-card>
              </div>
            </section>
            <section v-show="activeSection === 'advanced'" class="section-panel" aria-label="advanced">
              <h1 class="section-title">高级</h1>
              <p class="section-desc">任务运行时可以查看设置，请在结束后保存修改。</p>
              <SettingsGroup title="权限">
                <SettingsRow title="默认执行模式" control-id="setting-executionMode" :description="executionModeDescription">
                  <v-select
                    v-model="executionMode"
                    data-test="execution-mode-select"
                    id="setting-executionMode"
                    aria-label="默认执行模式"
                    density="compact"
                    :items="executionModeItems"
                    item-title="title"
                    item-value="value"
                    hide-details
                  />
                </SettingsRow>
              </SettingsGroup>
              <SettingsGroup title="上下文">
                <SettingsRow title="自动压缩上下文" control-id="setting-autoCompact" description="接近上下文容量上限时自动压缩。">
                  <v-switch
                    v-model="autoCompact"
                    id="setting-autoCompact"
                    aria-label="自动压缩上下文"
                    density="compact"
                    label="自动压缩上下文"
                    hide-details
                  />
                </SettingsRow>
                <SettingsRow title="新会话默认主动压缩" control-id="setting-defaultAcp" description="仅影响新建的对话，已开始的对话保持原设置。">
                  <v-switch
                    v-model="defaultAcp"
                    id="setting-defaultAcp"
                    aria-label="新会话默认主动压缩"
                    density="compact"
                    label="新会话默认主动压缩"
                    hide-details
                    data-test="default-acp-switch"
                  />
                </SettingsRow>
              </SettingsGroup>
            </section>
          </div>
        </div>
      </div>
      <footer class="settings-actions">
        <div class="save-feedback" role="status" :class="{ error: saveError }">
          <span v-if="saveError">{{ saveError }}</span>
          <span v-else-if="writingSettings">正在保存…</span>
          <span v-else-if="dirty || providersDirty">有未保存的修改</span>
          <span v-else-if="saved">已保存</span>
          <span v-else-if="activeSection === 'custom'">提供商配置单独保存</span>
          <span v-else-if="activeSection === 'auth'">密钥单独保存</span>
          <span v-else>尚未修改</span>
        </div>
        <v-btn
          v-if="activeSection !== 'custom' && activeSection !== 'auth'"
          color="primary"
          variant="flat"
          :loading="saving"
          :disabled="loading || !loaded || writingSettings || !dirty"
          @click="saveSettings"
        >保存设置</v-btn>
      </footer>
    </main>
    <v-dialog v-model="showDiscardDialog" max-width="420">
      <v-card title="放弃未保存的修改？">
        <v-card-text>可以留在本页继续编辑。放弃后，未保存的设置和密钥输入会丢掉。</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="showDiscardDialog = false">继续编辑</v-btn>
          <v-btn color="error" variant="tonal" @click="leaveSettings">放弃并返回</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
    <v-dialog v-model="showAuthDeleteDialog" max-width="420">
      <v-card title="删除 API 密钥">
        <v-card-text>确定删除「{{ pendingAuthDelete }}」已保存的 API 密钥？删除后需重新输入才能恢复。</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="pendingAuthDelete = null">取消</v-btn>
          <v-btn color="error" variant="tonal" :disabled="!!authBusy" @click="confirmDeleteKey">确认删除</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.settings-page {
  height: 100%;
  display: flex;
  overflow: hidden;
  position: relative;
  background: var(--pix-bg-app);
  --pad: clamp(20px, 4vw, 52px);
}
.settings-sidebar {
  width: var(--pix-left-width);
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--pix-border-light);
  background: var(--pix-bg-left);
}
.pix-brand { min-height: 68px; padding: 0 18px; }
.settings-search, .provider-filter {
  height: 37px;
  flex-shrink: 0;
  padding: 0 14px;
  background: #ffffffad;
  border: 1px solid var(--pix-border);
  border-radius: 10px;
  font-size: 14px;
}
.settings-search { margin: 0 17px 14px; }
.provider-filter { width: 100%; margin: 0 0 20px; }
.navigation-groups { flex: 1; min-height: 0; overflow-y: auto; padding: 0 16px 20px; }
.navigation-group { margin-bottom: 12px; }
.navigation-group h2 { padding: 10px 12px; font-size: 14px; font-weight: 500; color: var(--pix-text-muted); }
.sidebar-item, .sidebar-back {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 38px;
  padding: 9px 13px;
  border-radius: 10px;
  font-size: 14px;
  text-align: left;
  margin-bottom: 2px;
}
.sidebar-item:hover, .sidebar-back:hover { background: var(--pix-bg-hover); }
.sidebar-item.active { color: var(--pix-accent-hover); background: var(--pix-bg-active); font-weight: 600; }
.sidebar-back { min-height: 68px; border-top: 1px solid var(--pix-border); padding: 0 28px; border-radius: 0; }
.settings-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.settings-topbar {
  display: flex;
  gap: 12px;
  align-items: center;
  min-height: var(--pix-topbar-height);
  padding: 0 32px;
  border-bottom: 1px solid var(--pix-border-light);
  font-size: 14px;
}
.settings-mobile-menu, .settings-canvas-back { display: none; }
.breadcrumb-separator { color: var(--pix-text-muted); }
.settings-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.settings-content { max-width: 970px; margin: 0 auto; padding: 36px var(--pad); }
.section-title, .settings-content :deep(.section-title) { font-size: 23px; font-weight: 600; margin: 0 0 6px; line-height: 1.4; }
.section-desc, .settings-content :deep(.section-desc) { font-size: 14px; color: var(--pix-text-muted); margin-bottom: 26px; line-height: 1.7; }
.current-model { background: var(--pix-accent-light); padding: 12px 17px; border-radius: 12px; overflow-wrap: anywhere; color: var(--pix-accent); margin-bottom: 24px; font-size: 14px; }
.setup { padding: 18px 21px; border-radius: 15px; background: var(--pix-accent-light); margin-bottom: 28px; font-size: 14px; }
.setup strong { font-size: 18px; }
.setup p { margin: 6px 0; color: var(--pix-text-secondary); }
.setup button { font-size: 14px; background: var(--pix-accent); color: white; min-height: 44px; padding: 0 15px; border-radius: 10px; margin: 8px 10px 0 0; }
.setup button + button { color: var(--pix-accent); background: #fff; }
.setup button:hover { box-shadow: 0 2px 9px #584bcc22; }
.settings-actions {
  min-height: 72px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px max(var(--pad), (100% - 970px) / 2 + var(--pad));
  border-top: 1px solid var(--pix-border-light);
}
.settings-page :deep(.v-btn) { font-size: 15px; min-height: 36px; border-radius: 8px; letter-spacing: 0; }
.settings-actions .v-btn { padding: 0 25px; font-size: 14px; }
.save-feedback, .load-notice, .empty-search, .auth-notice { color: var(--pix-text-muted); font-size: 15px; overflow-wrap: anywhere; }
.save-feedback.error { color: var(--pix-error); }
.inline-retry { margin-left: 12px; color: var(--pix-accent); font-size: 14px; }
.empty-search { padding: 20px 12px; }
.auth-card { padding: 0 18px; background: white; border: 1px solid var(--pix-border-light); border-radius: 13px !important; }
.auth-card:hover { border-color: var(--pix-accent-soft); }
.auth-provider-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; min-height: 62px; padding: 12px 0; cursor: pointer; flex-wrap: wrap; }
.auth-provider-info, .auth-status-info { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; overflow-wrap: anywhere; }
.auth-provider-name { font-size: 15px; font-weight: 600; }
.auth-provider-label, .auth-source, .auth-custom-hint { font-size: 14px; color: var(--pix-text-muted); }
.auth-custom-hint { color: var(--pix-accent); }
.auth-edit-row { border-top: 1px solid var(--pix-border-light); padding: 14px 0; }
.auth-btn-group { display: flex; justify-content: flex-end; gap: 8px; }
.mb-3 { margin-bottom: 10px; }
.mb-4 { margin-bottom: 20px; }
.navigation-backdrop { display: none; }
@media (max-width: 760px) {
  .settings-sidebar { display: none; position: absolute; inset: 0 auto 0 0; width: min(86vw, 280px); z-index: 21; }
  .settings-sidebar.open { display: flex; }
  .navigation-backdrop { display: block; position: absolute; inset: 0; background: #151b2c38; z-index: 20; }
  .settings-topbar { padding: 0 8px; gap: 4px; min-height: 56px; }
  .settings-mobile-menu, .settings-canvas-back { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; gap: 6px; font-size: 14px; }
  .settings-canvas-back { margin-left: auto; order: 1; padding: 0 8px; }
  .settings-topbar span { display: none; }
  .settings-content { padding-block: 22px; }
  .section-title { font-size: 24px; }
  .settings-actions { min-height: 62px; }
  .setup { padding: 16px; }
  .setup button { padding-inline: 10px; margin-right: 6px; font-size: 15px; }
}
</style>
