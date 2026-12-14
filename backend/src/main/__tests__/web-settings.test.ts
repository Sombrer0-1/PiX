/**
 * 网页设置分发。使用临时目录和假请求，不访问真实模型服务。
 * 运行：node --import tsx --test src/main/__tests__/web-settings.test.ts
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SENTINEL } from "../../shared/custom-providers.js";
import type { Preferences } from "../../shared/web-api.js";
import { createSettingsApi } from "../settings-adapter.js";
import { SessionBridge } from "../session-bridge.js";
import { SettingsStore } from "../settings-store.js";
import { WebFault } from "../web-contracts.js";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousMock = process.env.PIX_MOCK;
const previousOpenAi = process.env.OPENAI_API_KEY;

const agentDir = mkdtempSync(join(tmpdir(), "pix-web-settings-agent-"));
const guiDir = mkdtempSync(join(tmpdir(), "pix-web-settings-gui-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PIX_MOCK = "0";
delete process.env.OPENAI_API_KEY;

class PrefsBridge extends SessionBridge {
  readWebPreferences(): Preferences {
    const settings = this.getPiSettings() as {
      execution?: { mode?: Preferences["executionMode"] };
      compaction?: { enabled?: boolean };
      retry?: { enabled?: boolean };
      images?: { autoResize?: boolean; blockImages?: boolean };
      enabledModels?: string[];
      transport?: Preferences["transport"];
    };
    const mode = settings.execution?.mode;
    const transport = settings.transport;
    return {
      defaultProvider: null,
      defaultModel: null,
      defaultThinkingLevel: "xhigh",
      defaultAcp: false,
      takeHerEyes: { enabled: false },
      executionMode: mode === "read-only" || mode === "unattended" ? mode : "approval",
      compactEnabled: settings.compaction?.enabled ?? true,
      retryEnabled: settings.retry?.enabled ?? true,
      autoResizeImages: settings.images?.autoResize ?? true,
      blockImages: settings.images?.blockImages ?? false,
      enabledModels: settings.enabledModels ?? null,
      transport: transport === "sse" || transport === "websocket" ? transport : "auto",
    };
  }

  async applyWebPreferences(changes: Partial<Preferences>): Promise<void> {
    const entries: Array<{ key: string; value: unknown }> = [];
    if (Object.hasOwn(changes, "executionMode")) entries.push({ key: "executionMode", value: changes.executionMode });
    if (Object.hasOwn(changes, "compactEnabled")) entries.push({ key: "compactEnabled", value: changes.compactEnabled });
    if (Object.hasOwn(changes, "retryEnabled")) entries.push({ key: "retryEnabled", value: changes.retryEnabled });
    if (Object.hasOwn(changes, "autoResizeImages")) entries.push({ key: "autoResizeImages", value: changes.autoResizeImages });
    if (Object.hasOwn(changes, "blockImages")) entries.push({ key: "blockImages", value: changes.blockImages });
    if (Object.hasOwn(changes, "transport")) entries.push({ key: "transport", value: changes.transport });
    if (Object.hasOwn(changes, "enabledModels")) {
      entries.push({ key: "enabledModels", value: changes.enabledModels === null ? undefined : changes.enabledModels });
    }
    if (entries.length > 0) await this.setPiSettings(entries);
  }
}

function openApi(gui = guiDir): ReturnType<typeof createSettingsApi> {
  return createSettingsApi(new PrefsBridge(), new SettingsStore({ cwd: gui }));
}

test("web settings", async () => {
  try {
    const api = openApi();
    const initialStatus = await api.call({ type: "get_auth_status" });
    const initialModels = await api.call({ type: "get_available_models" });
    const provider = Object.values(initialStatus).find((status) => status.configured === false && status.source === undefined)?.provider;
    assert.ok(provider, "需要一个尚未配置、也没有环境变量来源的内置提供商");
    assert.equal(initialModels.models.some((model) => model.provider === provider), false, "无 Key 时注册表不应列出该提供商的模型");

    await api.call({ type: "set_api_key", provider, key: "sk-test-key" });
    const ready = await api.call({ type: "get_available_models" });
    const model = ready.models.find((item) => item.provider === provider);
    assert.ok(model, "写入密钥后应立即出现在可用模型中");
    await api.call({
      type: "save_preferences",
      sessionId: "",
      changes: { defaultProvider: provider, defaultModel: model.id },
    });

    const reopened = openApi();
    const persistedModels = await reopened.call({ type: "get_available_models" });
    assert.equal(
      persistedModels.models.some((item) => item.provider === provider && item.id === model.id),
      true,
      "重开后模型仍可用",
    );
    const persisted = await reopened.call({ type: "get_preferences" });
    assert.equal(persisted.defaultProvider, provider);
    assert.equal(persisted.defaultModel, model.id);

    await reopened.call({ type: "remove_auth", provider });
    const removedModels = await reopened.call({ type: "get_available_models" });
    const removedStatus = await reopened.call({ type: "get_auth_status" });
    assert.equal(removedModels.models.some((item) => item.provider === provider), false, "移除后不能再报可用");
    assert.equal(removedStatus[provider]?.configured, false);

    process.env.OPENAI_API_KEY = "sk-env-only";
    const withEnv = openApi();
    const envStatus = await withEnv.call({ type: "get_auth_status" });
    const envModels = await withEnv.call({ type: "get_available_models" });
    assert.equal(envStatus.openai?.configured, false);
    assert.equal(envStatus.openai?.source, "environment");
    assert.equal(envModels.models.some((item) => item.provider === "openai"), true, "环境变量有效时按注册表可用，不能只看 configured");
    delete process.env.OPENAI_API_KEY;
    const withoutEnv = openApi();
    const cleared = await withoutEnv.call({ type: "get_available_models" });
    assert.equal(cleared.models.some((item) => item.provider === "openai"), false, "环境变量失效后不能继续报可用");

    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ note: "keep-me", providers: {} }), "utf8");
    const custom = openApi();
    const beforeSave = await custom.call({ type: "get_available_models" });
    assert.equal(beforeSave.models.some((item) => item.provider === "relay"), false);
    for (const baseUrl of ["https://name:test-password@relay.example.com/v1", "file:///models"]) {
      await assert.rejects(
        custom.call({ type: "set_custom_providers", providers: { relay: { baseUrl } } }),
        (error: unknown) => error instanceof WebFault && error.code === "BAD_CONFIG" && !error.message.includes("test-password"),
      );
    }
    await custom.call({
      type: "set_custom_providers",
      providers: {
        relay: {
          baseUrl: "https://relay.example.com/v1",
          api: "openai-completions",
          apiKey: "sk-custom-secret",
          headers: { Authorization: "Bearer sk-header" },
          models: [{ id: "m1", headers: { "x-api-key": "sk-model-header" } }],
        },
      },
    });
    const masked = await custom.call({ type: "get_custom_providers" });
    const afterSave = await custom.call({ type: "get_available_models" });
    assert.equal(afterSave.models.some((item) => item.provider === "relay" && item.id === "m1"), true);
    assert.equal(masked.providers.relay?.apiKey, SENTINEL);
    assert.equal(masked.providers.relay?.headers?.Authorization, SENTINEL);
    assert.equal(masked.providers.relay?.models?.[0]?.headers?.["x-api-key"], SENTINEL);
    const kept = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
      note?: string;
      providers: { relay: { apiKey?: string; headers?: Record<string, string> } };
    };
    assert.equal(kept.note, "keep-me");
    assert.equal(kept.providers.relay.apiKey, "sk-custom-secret");

    await custom.call({
      type: "set_custom_providers",
      providers: {
        relay: {
          ...masked.providers.relay,
          apiKey: SENTINEL,
          headers: { Authorization: SENTINEL },
          models: masked.providers.relay?.models,
        },
      },
    });
    const keptAgain = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
      providers: { relay: { apiKey?: string } };
    };
    assert.equal(keptAgain.providers.relay.apiKey, "sk-custom-secret");

    await custom.call({
      type: "set_custom_providers",
      providers: {
        relay: {
          baseUrl: "https://relay.example.com/v1",
          api: "openai-completions",
          apiKey: null,
          models: [],
        },
      },
    });
    const clearedKey = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
      providers: { relay: { apiKey?: string } };
    };
    assert.equal(clearedKey.providers.relay.apiKey, undefined);
    await assert.rejects(
      custom.call({ type: "set_api_key", provider: "relay", key: "sk-should-not-store" }),
      (error: unknown) => error instanceof WebFault && error.code === "BAD_CONFIG",
    );

    const originalFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push(url);
      return new Response("denied", { status: 401, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    try {
      await assert.rejects(
        custom.call({
          type: "fetch_provider_models",
          baseUrl: "https://relay.example.com/v1",
          api: "openai-completions",
          apiKey: "sk-probe-secret",
        }),
        (error: unknown) => {
          assert.ok(error instanceof WebFault);
          assert.equal(error.message.includes("sk-probe-secret"), false);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.ok(seen.length > 0);
    assert.ok(seen.every((url) => url.startsWith("https://relay.example.com/")));

    const readonlyDir = mkdtempSync(join(tmpdir(), "pix-web-settings-readonly-"));
    const readonlyStore = new SettingsStore({ cwd: readonlyDir });
    const readonlyFile = join(readonlyDir, "pix-settings.json");
    const readonlyBefore = readFileSync(readonlyFile, "utf8");
    chmodSync(readonlyFile, 0o444);
    try {
      await assert.rejects(
        createSettingsApi(new PrefsBridge(), readonlyStore).call({
          type: "save_preferences",
          sessionId: "",
          changes: { defaultAcp: true },
        }),
        (error: unknown) => error instanceof WebFault && error.code === "STORAGE",
      );
      assert.equal(readFileSync(readonlyFile, "utf8"), readonlyBefore);
    } finally {
      chmodSync(readonlyFile, 0o666);
    }

    const corruptDir = mkdtempSync(join(tmpdir(), "pix-web-settings-corrupt-"));
    const corruptFile = join(corruptDir, "pix-settings.json");
    writeFileSync(corruptFile, "{", "utf8");
    const corruptStore = new SettingsStore({ cwd: corruptDir });
    assert.equal(readFileSync(corruptFile, "utf8"), "{");
    assert.throws(() => corruptStore.mergeWebPreferences({ defaultAcp: true }));
    assert.equal(readFileSync(corruptFile, "utf8"), "{");

    const partialDir = mkdtempSync(join(tmpdir(), "pix-web-settings-partial-"));
    const partialStore = new SettingsStore({ cwd: partialDir });
    partialStore.mergeWebPreferences({ defaultAcp: false });
    const partialFile = join(partialDir, "pix-settings.json");
    const extra = JSON.parse(readFileSync(partialFile, "utf8")) as Record<string, unknown>;
    extra.planModel = { provider: "openai", modelId: "kept" };
    writeFileSync(partialFile, `${JSON.stringify(extra, null, 2)}\n`, "utf8");
    const partialBefore = readFileSync(partialFile, "utf8");
    chmodSync(partialFile, 0o444);
    try {
      await assert.rejects(
        createSettingsApi(new PrefsBridge(), partialStore).call({
          type: "save_preferences",
          sessionId: "",
          changes: { compactEnabled: false, defaultAcp: true },
        }),
        (error: unknown) => {
          assert.ok(error instanceof WebFault);
          assert.match(error.message, /运行偏好已保存/);
          assert.match(error.message, /界面偏好未写入/);
          return true;
        },
      );
      assert.equal(readFileSync(partialFile, "utf8"), partialBefore);
    } finally {
      chmodSync(partialFile, 0o666);
    }
    const partialRead = createSettingsApi(new PrefsBridge(), new SettingsStore({ cwd: partialDir }));
    const partialPrefs = await partialRead.call({ type: "get_preferences" });
    assert.equal(partialPrefs.compactEnabled, false);
    assert.equal(partialPrefs.defaultAcp, false);
    const partialDisk = JSON.parse(readFileSync(partialFile, "utf8")) as { planModel?: { modelId?: string } };
    assert.equal(partialDisk.planModel?.modelId, "kept");

    await assert.rejects(
      openApi().call({ type: "set_model", sessionId: "missing", provider, modelId: model.id }),
      (error: unknown) => error instanceof WebFault && error.code === "STALE_SESSION",
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousMock === undefined) delete process.env.PIX_MOCK;
    else process.env.PIX_MOCK = previousMock;
    if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAi;
  }
});
