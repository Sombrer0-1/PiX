import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore } from "../stores/auth-store";
import { SettingsRequestError, useSettingsStore } from "../stores/settings-store";

const webMock = vi.hoisted(() => ({
  settings: vi.fn(),
  state: vi.fn(),
}));

vi.mock("../utils/web-bridge", () => ({
  webClient: webMock,
}));

const preferences = {
  defaultProvider: null,
  defaultModel: null,
  defaultThinkingLevel: "xhigh" as const,
  defaultAcp: true,
  takeHerEyes: { enabled: false },
  executionMode: "approval" as const,
  compactEnabled: true,
  retryEnabled: true,
  autoResizeImages: true,
  blockImages: false,
  enabledModels: null,
  transport: "auto" as const,
};

beforeEach(() => {
  setActivePinia(createPinia());
  webMock.state.mockResolvedValue({ runs: [], session: { sessionId: "session-1" } });
  webMock.settings.mockReset();
});

describe("web settings store", () => {
  it("refreshes the available models after adding and removing a key on the same page", async () => {
    let configured = false;
    webMock.settings.mockImplementation(async (command: { type: string }) => {
      if (command.type === "get_preferences") return preferences;
      if (command.type === "get_available_models") return { models: configured ? [{ provider: "openai", id: "m" }] : [] };
      if (command.type === "set_api_key") configured = true;
      if (command.type === "remove_auth") configured = false;
      if (command.type === "get_auth_status") return { openai: { provider: "openai", configured } };
      return null;
    });
    const settings = useSettingsStore();
    const auth = useAuthStore();
    await settings.load();
    await auth.refreshStatus();
    await auth.setApiKey("openai", "test-only");
    expect(settings.models).toEqual([{ provider: "openai", id: "m" }]);
    await auth.removeAuth("openai");
    expect(settings.models).toEqual([]);
  });

  it("does not write settings during an unanswered question", async () => {
    webMock.state.mockResolvedValue({ runs: [{ phase: "waiting_input" }], session: { sessionId: "S" } });
    await expect(useSettingsStore().save({ executionMode: "approval" })).rejects.toMatchObject({ code: "BUSY" });
    expect(webMock.settings).not.toHaveBeenCalled();
  });
  it("loads preferences and keeps the previous baseline when save fails", async () => {
    webMock.settings.mockImplementation(async (command: { type: string }) => {
      if (command.type === "get_preferences") return preferences;
      if (command.type === "get_available_models") return { models: [{ provider: "openai", id: "m" }] };
      throw Object.assign(new Error("磁盘写入失败"), { code: "STORAGE", retryable: false });
    });
    const store = useSettingsStore();
    await store.load();
    expect(store.defaultAcp).toBe(true);
    expect(store.preferences?.defaultAcp).toBe(true);
    expect(store.models).toEqual([{ provider: "openai", id: "m" }]);

    await expect(store.save({ defaultAcp: false })).rejects.toMatchObject({
      code: "STORAGE",
      message: "磁盘写入失败",
      retryable: false,
    });
    expect(store.preferences?.defaultAcp).toBe(true);
  });

  it("updates the baseline only after save succeeds", async () => {
    webMock.settings.mockImplementation(async (command: { type: string; changes?: Partial<typeof preferences> }) => {
      if (command.type === "get_preferences") return preferences;
      if (command.type === "get_available_models") return { models: [] };
      if (command.type === "save_preferences") return { ...preferences, ...command.changes };
      return null;
    });
    const store = useSettingsStore();
    await store.load();
    await store.save({ compactEnabled: false });
    expect(store.preferences?.compactEnabled).toBe(false);
  });

  it("does not keep an API key on the auth store", async () => {
    webMock.settings.mockImplementation(async (command: { type: string }) => {
      if (command.type === "set_api_key") return null;
      if (command.type === "get_auth_status") return { openai: { provider: "openai", configured: true, source: "stored" } };
      return {};
    });
    const auth = useAuthStore();
    await auth.setApiKey("openai", "sk-should-not-stick");
    expect(JSON.stringify(auth.authStatus)).not.toContain("sk-should-not-stick");
    expect(auth.authStatus.openai?.configured).toBe(true);
    auth.clearSensitive();
    expect(auth.authStatus).toEqual({});
    expect(auth.isLoaded).toBe(false);
  });

  it("wraps a plain failure as a WebError", async () => {
    webMock.settings.mockRejectedValue(new Error("读取失败"));
    const store = useSettingsStore();
    await expect(store.load()).rejects.toBeInstanceOf(SettingsRequestError);
  });
});
