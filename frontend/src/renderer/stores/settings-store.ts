/**
 * 网页设置状态。读写都走 webClient.settings，不自建传输。
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import type { CustomProviderConfig } from "../../shared/custom-providers";
import { ERROR_CODES, TERMINAL_PHASES, type ErrorCode, type FetchedProviderModel, type ModelInfo, type Preferences, type ProviderEdit, type SettingsCommand, type ThinkingLevel, type WebError, type WebSession } from "../../shared/web-api";
import { webClient } from "../utils/web-bridge";

export class SettingsRequestError extends Error implements WebError {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(error: WebError) {
    super(error.message);
    this.name = "SettingsRequestError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}

export function toSettingsError(error: unknown): SettingsRequestError {
  if (error instanceof SettingsRequestError) return error;
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    const retryable = (error as Error & { retryable?: unknown }).retryable;
    if (isErrorCode(code) && typeof retryable === "boolean") {
      return new SettingsRequestError({ code, message: error.message, retryable });
    }
    return new SettingsRequestError({ code: "INTERNAL", message: error.message, retryable: false });
  }
  return new SettingsRequestError({ code: "INTERNAL", message: "设置请求失败", retryable: false });
}

export async function requireIdleSession(expectedId?: string): Promise<string> {
  const state = await webClient.state();
  if (expectedId && state.session.sessionId !== expectedId) {
    throw new SettingsRequestError({ code: "STALE_SESSION", message: "会话已切换，请在当前会话重新选择。", retryable: true });
  }
  if (state.runs.some((run) => !TERMINAL_PHASES.some((phase) => phase === run.phase))) {
    throw new SettingsRequestError({ code: "BUSY", message: "请等当前对话完成或停止后再保存。", retryable: true });
  }
  return state.session.sessionId;
}

export const useSettingsStore = defineStore("settings", () => {
  const preferences = ref<Preferences | null>(null);
  const models = ref<ModelInfo[]>([]);
  const isLoaded = ref(false);
  const loadError = ref<string | null>(null);
  const connected = ref(true);

  const settings = computed(() => ({
    theme: "light",
    recentProjects: [],
    defaultProvider: preferences.value?.defaultProvider || undefined,
    defaultModel: preferences.value?.defaultModel || undefined,
    defaultThinkingLevel: preferences.value?.defaultThinkingLevel,
    defaultAcp: preferences.value?.defaultAcp,
    takeHerEyes: preferences.value?.takeHerEyes ?? { enabled: false },
  }));

  const defaultAcp = computed<boolean>(() => preferences.value?.defaultAcp === true);
  const theme = computed(() => settings.value.theme);
  const recentProjects = computed(() => settings.value.recentProjects);

  async function refreshModels(): Promise<void> {
    models.value = (await webClient.settings({ type: "get_available_models" })).models;
  }

  async function load(): Promise<void> {
    loadError.value = null;
    try {
      const [nextPreferences, listed] = await Promise.all([
        webClient.settings({ type: "get_preferences" }),
        webClient.settings({ type: "get_available_models" }),
      ]);
      preferences.value = nextPreferences;
      models.value = listed.models;
      isLoaded.value = true;
    } catch (error) {
      const wrapped = toSettingsError(error);
      loadError.value = wrapped.message;
      isLoaded.value = false;
      throw wrapped;
    }
  }

  async function save(changes: Partial<Preferences>, sessionId?: string): Promise<Preferences> {
    try {
      const next = await webClient.settings({
        type: "save_preferences",
        sessionId: await requireIdleSession(sessionId),
        changes,
      });
      preferences.value = next;
      isLoaded.value = true;
      loadError.value = null;
      return next;
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function selectModel(provider: string, modelId: string, sessionId?: string): Promise<WebSession> {
    try {
      const session = await webClient.settings({
        type: "set_model",
        sessionId: await requireIdleSession(sessionId),
        provider,
        modelId,
      });
      if (!session.modelReady) {
        throw new SettingsRequestError({ code: "MODEL_REQUIRED", message: "当前模型不可用，请重新选择", retryable: false });
      }
      if (preferences.value && session.model) {
        preferences.value = {
          ...preferences.value,
          defaultProvider: session.model.provider,
          defaultModel: session.model.id,
        };
      }
      return session;
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function selectThinking(level: ThinkingLevel, sessionId?: string): Promise<WebSession> {
    try {
      const session = await webClient.settings({
        type: "set_thinking_level",
        sessionId: await requireIdleSession(sessionId),
        level,
      });
      if (preferences.value) {
        preferences.value = { ...preferences.value, defaultThinkingLevel: session.thinkingLevel };
      }
      return session;
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function getCustomProviders(): Promise<{ providers: Record<string, CustomProviderConfig>; schemaError?: string }> {
    try {
      return await webClient.settings({ type: "get_custom_providers" });
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function setCustomProviders(providers: Record<string, ProviderEdit>): Promise<{ sessionActive: boolean; schemaError?: string }> {
    try {
      await requireIdleSession();
      return await webClient.settings({ type: "set_custom_providers", providers });
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function fetchProviderModels(
    input: Omit<Extract<SettingsCommand, { type: "fetch_provider_models" }>, "type" | "id">,
  ): Promise<{ models: FetchedProviderModel[] }> {
    try {
      return await webClient.settings({ type: "fetch_provider_models", ...input });
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function detectPi(): Promise<{ found: boolean; path: string; note?: string }> {
    return { found: true, path: "direct", note: "使用 AgentSession 进程内直连" };
  }

  function clearSensitive(): void {
    preferences.value = null;
    models.value = [];
    isLoaded.value = false;
    loadError.value = null;
  }

  return {
    preferences,
    models,
    settings,
    isLoaded,
    loadError,
    connected,
    defaultAcp,
    theme,
    recentProjects,
    load,
    refreshModels,
    save,
    selectModel,
    selectThinking,
    getCustomProviders,
    setCustomProviders,
    fetchProviderModels,
    detectPi,
    clearSensitive,
  };
});
