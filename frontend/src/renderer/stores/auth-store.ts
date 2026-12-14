/**
 * 模型凭据状态。只保存是否已配置，不保存密钥明文。
 */

import { defineStore } from "pinia";
import { ref } from "vue";
import type { AuthStatusMap } from "@shared/web-api";
import { requireIdleSession, toSettingsError, useSettingsStore } from "./settings-store";
import { webClient } from "../utils/web-bridge";

export const useAuthStore = defineStore("auth", () => {
  const settings = useSettingsStore();
  const authStatus = ref<AuthStatusMap>({});
  const isLoaded = ref(false);
  const sensitiveNonce = ref(0);

  async function refreshStatus(refreshModels = true): Promise<void> {
    try {
      authStatus.value = await webClient.settings({ type: "get_auth_status" });
      if (refreshModels && settings.isLoaded) await settings.refreshModels();
      isLoaded.value = true;
    } catch (error) {
      isLoaded.value = false;
      throw toSettingsError(error);
    }
  }

  async function setApiKey(provider: string, key: string): Promise<void> {
    try {
      await requireIdleSession();
      await webClient.settings({ type: "set_api_key", provider, key });
      await refreshStatus();
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  async function removeAuth(provider: string): Promise<void> {
    try {
      await requireIdleSession();
      await webClient.settings({ type: "remove_auth", provider });
      await refreshStatus();
    } catch (error) {
      throw toSettingsError(error);
    }
  }

  function getProviderStatus(provider: string): { configured: boolean; source?: string; label?: string } {
    const status = authStatus.value[provider];
    if (!status) return { configured: false };
    return {
      configured: status.configured,
      source: status.source,
      label: status.label,
    };
  }

  function clearSensitive(): void {
    authStatus.value = {};
    isLoaded.value = false;
    sensitiveNonce.value += 1;
    settings.clearSensitive();
  }

  return {
    authStatus,
    isLoaded,
    sensitiveNonce,
    refreshStatus,
    setApiKey,
    removeAuth,
    getProviderStatus,
    clearSensitive,
  };
});
