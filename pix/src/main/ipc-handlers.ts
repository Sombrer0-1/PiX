/**
 * 网页设置分发。
 * 不再注册窗口、MCP、文件对话框或任意远程 channel。
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { CustomProviderConfig } from "../shared/custom-providers.js";
import type { RpcSessionState, ThinkingLevel } from "../shared/types.js";
import type {
  ModelInfo,
  Preferences,
  SettingsCommand,
  SettingsData,
  WebSession,
} from "../shared/web-api.js";
import type { SettingsApi, WebPreferencesPort } from "./web-contracts.js";
import { WebFault } from "./web-contracts.js";
import type { WindowLike } from "./host.js";
import type { SessionBridge } from "./session-bridge.js";
import type { SettingsStore, WebGuiChanges } from "./settings-store.js";

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);
const EXECUTION_MODES = new Set<Preferences["executionMode"]>(["approval", "unattended", "read-only"]);
const TRANSPORTS = new Set<Preferences["transport"]>(["auto", "sse", "websocket"]);
const PROVIDER_APIS = new Set(["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"]);

const SDK_FIELDS = [
  "executionMode",
  "compactEnabled",
  "retryEnabled",
  "autoResizeImages",
  "blockImages",
  "enabledModels",
  "transport",
] as const;

const GUI_FIELDS = [
  "defaultProvider",
  "defaultModel",
  "defaultThinkingLevel",
  "defaultAcp",
  "takeHerEyes",
] as const;

export function registerIpcHandlers(
  win: WindowLike,
  singleSessionBridge: SessionBridge,
  settingsStore: SettingsStore,
): void {
  void win;
  void singleSessionBridge;
  void settingsStore;
}

export function setupEventForwarding(
  getWin: () => WindowLike | null,
  singleSessionBridge: SessionBridge,
): void {
  void getWin;
  void singleSessionBridge;
}

export function teardownEventForwarding(): void {}

function webPreferences(bridge: SessionBridge): WebPreferencesPort {
  const port = bridge as SessionBridge & Partial<WebPreferencesPort>;
  if (typeof port.readWebPreferences !== "function" || typeof port.applyWebPreferences !== "function") {
    throw new WebFault("UNAVAILABLE", "会话桥尚未提供网页偏好读写");
  }
  return port as SessionBridge & WebPreferencesPort;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mapBridgeError(error: unknown): WebFault {
  if (error instanceof WebFault) return error;
  const message = messageOf(error);
  if (message.includes("自定义")) {
    return new WebFault("BAD_CONFIG", "该提供商的密钥请在自定义提供商中管理");
  }
  if (message.includes("Model not found") || message.includes("没有这个模型")) {
    return new WebFault("MODEL_REQUIRED", "当前没有这个模型，请重新选择");
  }
  if (/busy|BUSY|正在运行|正在切换/.test(message)) {
    return new WebFault("BUSY", "对话正在运行或切换，请稍后再改设置", true);
  }
  return new WebFault("STORAGE", message);
}

function liveState(bridge: SessionBridge): RpcSessionState | null {
  try {
    return bridge.getState();
  } catch {
    return null;
  }
}

function assertCanWrite(bridge: SessionBridge, sessionId: string | undefined, requireSession: boolean): void {
  const state = liveState(bridge);
  if (!state) {
    if (requireSession) throw new WebFault("STALE_SESSION", "没有可更改的对话");
    return;
  }
  if (state.isStreaming || state.isCompacting || state.isRetrying === true || state.pendingMessageCount > 0) {
    throw new WebFault("BUSY", "对话正在运行或切换，请稍后再改设置", true);
  }
  if (requireSession && state.sessionId !== sessionId) {
    throw new WebFault("STALE_SESSION", "会话已切换，请刷新后再改");
  }
  if (!requireSession && sessionId !== undefined && sessionId !== "" && state.sessionId !== sessionId) {
    throw new WebFault("STALE_SESSION", "会话已切换，请刷新后再改");
  }
}

function readAuthDocument(): Record<string, unknown> {
  const path = join(getAgentDir(), "auth.json");
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new WebFault("STORAGE", "密钥文件无法读取，已停止写入");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof WebFault) throw error;
    throw new WebFault("STORAGE", "密钥文件无法读取，已停止写入");
  }
}

function storedKey(provider: string): string | undefined {
  const entry = readAuthDocument()[provider];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const key = (entry as Record<string, unknown>).key;
  return typeof key === "string" ? key : undefined;
}

function assertBuiltinKeyTarget(bridge: SessionBridge, provider: string): void {
  const listed = bridge.getCustomProviders();
  if (listed.schemaError?.includes("解析失败")) {
    throw new WebFault("STORAGE", "模型配置无法读取，已停止写入密钥");
  }
  if (Object.hasOwn(listed.providers, provider)) {
    throw new WebFault("BAD_CONFIG", "该提供商的密钥请在自定义提供商中管理");
  }
}

function scrub(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("***");
}

function assertProviderUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new WebFault("BAD_CONFIG", "接口地址无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebFault("BAD_CONFIG", "接口地址只允许 HTTP 或 HTTPS");
  }
  if (url.username || url.password) {
    throw new WebFault("BAD_CONFIG", "接口地址不能包含密码");
  }
}

function validateChanges(changes: Partial<Preferences>): void {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
    throw new WebFault("INVALID", "设置内容无效");
  }
  if (Object.hasOwn(changes, "defaultProvider") && changes.defaultProvider !== null && typeof changes.defaultProvider !== "string") {
    throw new WebFault("INVALID", "默认提供商无效");
  }
  if (Object.hasOwn(changes, "defaultModel") && changes.defaultModel !== null && typeof changes.defaultModel !== "string") {
    throw new WebFault("INVALID", "默认模型无效");
  }
  if (Object.hasOwn(changes, "defaultThinkingLevel") && !THINKING_LEVELS.has(changes.defaultThinkingLevel as ThinkingLevel)) {
    throw new WebFault("INVALID", "思考强度无效");
  }
  if (Object.hasOwn(changes, "executionMode") && !EXECUTION_MODES.has(changes.executionMode as Preferences["executionMode"])) {
    throw new WebFault("INVALID", "执行模式无效");
  }
  if (Object.hasOwn(changes, "transport") && !TRANSPORTS.has(changes.transport as Preferences["transport"])) {
    throw new WebFault("INVALID", "传输方式无效");
  }
  const flags = ["defaultAcp", "compactEnabled", "retryEnabled", "autoResizeImages", "blockImages"] as const;
  for (const key of flags) {
    if (Object.hasOwn(changes, key) && typeof changes[key] !== "boolean") {
      throw new WebFault("INVALID", "设置项类型无效");
    }
  }
  if (Object.hasOwn(changes, "enabledModels") && changes.enabledModels !== null) {
    if (!Array.isArray(changes.enabledModels) || changes.enabledModels.some((item) => typeof item !== "string")) {
      throw new WebFault("INVALID", "启用模型列表无效");
    }
  }
  if (Object.hasOwn(changes, "takeHerEyes")) {
    const eyes = changes.takeHerEyes;
    if (!eyes || typeof eyes !== "object" || typeof eyes.enabled !== "boolean") {
      throw new WebFault("INVALID", "视觉模型设置无效");
    }
    if (eyes.provider !== undefined && typeof eyes.provider !== "string") {
      throw new WebFault("INVALID", "视觉模型设置无效");
    }
    if (eyes.modelId !== undefined && typeof eyes.modelId !== "string") {
      throw new WebFault("INVALID", "视觉模型设置无效");
    }
  }
}

function pickSdk(changes: Partial<Preferences>): Partial<Preferences> {
  const picked: Partial<Preferences> = {};
  for (const key of SDK_FIELDS) {
    if (Object.hasOwn(changes, key)) {
      if (key === "enabledModels") picked.enabledModels = changes.enabledModels ?? null;
      else if (key === "executionMode" && changes.executionMode) picked.executionMode = changes.executionMode;
      else if (key === "transport" && changes.transport) picked.transport = changes.transport;
      else if (key === "compactEnabled") picked.compactEnabled = changes.compactEnabled;
      else if (key === "retryEnabled") picked.retryEnabled = changes.retryEnabled;
      else if (key === "autoResizeImages") picked.autoResizeImages = changes.autoResizeImages;
      else if (key === "blockImages") picked.blockImages = changes.blockImages;
    }
  }
  return picked;
}

function pickGui(changes: Partial<Preferences>): WebGuiChanges {
  const picked: WebGuiChanges = {};
  for (const key of GUI_FIELDS) {
    if (!Object.hasOwn(changes, key)) continue;
    if (key === "defaultProvider") picked.defaultProvider = changes.defaultProvider ?? null;
    else if (key === "defaultModel") picked.defaultModel = changes.defaultModel ?? null;
    else if (key === "defaultThinkingLevel" && changes.defaultThinkingLevel) picked.defaultThinkingLevel = changes.defaultThinkingLevel;
    else if (key === "defaultAcp" && typeof changes.defaultAcp === "boolean") picked.defaultAcp = changes.defaultAcp;
    else if (key === "takeHerEyes" && changes.takeHerEyes) picked.takeHerEyes = changes.takeHerEyes;
  }
  return picked;
}

function readPreferences(bridge: SessionBridge, store: SettingsStore): Preferences {
  const sdk = webPreferences(bridge).readWebPreferences();
  const gui = store.readWebGui();
  return {
    ...sdk,
    defaultProvider: gui.defaultProvider,
    defaultModel: gui.defaultModel,
    defaultThinkingLevel: gui.defaultThinkingLevel,
    defaultAcp: gui.defaultAcp,
    takeHerEyes: gui.takeHerEyes,
  };
}

function toWebSession(state: RpcSessionState, models: ModelInfo[]): WebSession {
  const current = state.model;
  const modelReady = !!current && models.some((model) => model.provider === current.provider && model.id === current.id);
  return {
    sessionId: state.sessionId,
    sessionName: state.sessionName,
    model: state.model,
    thinkingLevel: state.thinkingLevel,
    executionMode: state.executionMode,
    acp: state.acp ?? { enabled: false, locked: false },
    modelReady,
    head: null,
  };
}

export function createSettingsApi(bridge: SessionBridge, store: SettingsStore): SettingsApi {
  let writing = false;

  async function exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (writing) throw new WebFault("BUSY", "正在写入设置", true);
    writing = true;
    try {
      return await run();
    } finally {
      writing = false;
    }
  }

  async function execute(input: SettingsCommand): Promise<SettingsData<SettingsCommand>> {
    switch (input.type) {
      case "get_auth_status":
        return bridge.getAuthStatus();
      case "get_available_models":
        return { models: bridge.getAvailableModels() };
      case "get_custom_providers": {
        const listed = bridge.getCustomProviders();
        if (listed.schemaError?.includes("解析失败")) {
          throw new WebFault("STORAGE", listed.schemaError);
        }
        return listed;
      }
      case "set_api_key":
        return exclusive(async () => {
          if (typeof input.provider !== "string" || input.provider.trim() === "" || typeof input.key !== "string" || input.key.trim() === "") {
            throw new WebFault("INVALID", "提供商或密钥无效");
          }
          assertCanWrite(bridge, undefined, false);
          assertBuiltinKeyTarget(bridge, input.provider);
          const key = input.key.trim();
          try {
            bridge.setApiKey(input.provider, key);
          } catch (error) {
            throw mapBridgeError(error);
          }
          if (storedKey(input.provider) !== key) {
            throw new WebFault("STORAGE", "密钥未能写入磁盘");
          }
          return null;
        });
      case "remove_auth":
        return exclusive(async () => {
          if (typeof input.provider !== "string" || input.provider.trim() === "") {
            throw new WebFault("INVALID", "提供商无效");
          }
          assertCanWrite(bridge, undefined, false);
          assertBuiltinKeyTarget(bridge, input.provider);
          try {
            bridge.removeAuth(input.provider);
          } catch (error) {
            throw mapBridgeError(error);
          }
          if (storedKey(input.provider) !== undefined) {
            throw new WebFault("STORAGE", "密钥未能从磁盘移除");
          }
          return null;
        });
      case "set_custom_providers":
        return exclusive(async () => {
          if (!input.providers || typeof input.providers !== "object" || Array.isArray(input.providers)) {
            throw new WebFault("INVALID", "提供商配置无效");
          }
          for (const provider of Object.values(input.providers)) {
            if (provider.baseUrl !== undefined) assertProviderUrl(provider.baseUrl);
            for (const model of [...(provider.models ?? []), ...Object.values(provider.modelOverrides ?? {})]) {
              if (typeof model.baseUrl === "string") assertProviderUrl(model.baseUrl);
            }
          }
          assertCanWrite(bridge, undefined, false);
          const result = bridge.setCustomProviders(input.providers as Record<string, CustomProviderConfig>);
          if (!result.success) {
            throw new WebFault("STORAGE", result.error || "配置写入失败");
          }
          return {
            sessionActive: result.sessionActive,
            ...(result.schemaError ? { schemaError: result.schemaError } : {}),
          };
        });
      case "fetch_provider_models": {
        if (typeof input.baseUrl !== "string" || !PROVIDER_APIS.has(input.api)) {
          throw new WebFault("BAD_CONFIG", "接口地址或协议无效");
        }
        assertProviderUrl(input.baseUrl);
        const result = await bridge.fetchProviderModels({
          baseUrl: input.baseUrl,
          api: input.api,
          apiKey: input.apiKey,
          providerName: input.providerName,
        });
        if (!result.success) {
          throw new WebFault("BAD_CONFIG", scrub(result.error, input.apiKey));
        }
        return { models: result.models };
      }
      case "get_preferences":
        return readPreferences(bridge, store);
      case "save_preferences":
        return exclusive(async () => {
          validateChanges(input.changes);
          assertCanWrite(bridge, input.sessionId, false);
          const sdk = pickSdk(input.changes);
          const gui = pickGui(input.changes);
          if (Object.keys(sdk).length > 0) {
            try {
              await webPreferences(bridge).applyWebPreferences(sdk);
            } catch (error) {
              throw mapBridgeError(error);
            }
          }
          if (Object.keys(gui).length > 0) {
            try {
              store.mergeWebPreferences(gui);
              bridge.updateGuiSettings(store.webDefaults());
            } catch (error) {
              const applied = Object.keys(sdk).length > 0 ? "运行偏好已保存。" : "";
              throw new WebFault("STORAGE", `${applied}界面偏好未写入，未保存的内容仍留在原处。${messageOf(error)}`);
            }
          }
          return readPreferences(bridge, store);
        });
      case "set_model":
        return exclusive(async () => {
          if (typeof input.provider !== "string" || input.provider.trim() === "" || typeof input.modelId !== "string" || input.modelId.trim() === "") {
            throw new WebFault("INVALID", "模型无效");
          }
          assertCanWrite(bridge, input.sessionId, true);
          try {
            await bridge.setModel(input.provider, input.modelId);
          } catch (error) {
            throw mapBridgeError(error);
          }
          const state = bridge.getState();
          if (state.model) {
            try {
              store.mergeWebPreferences({
                defaultProvider: state.model.provider,
                defaultModel: state.model.id,
              });
              bridge.updateGuiSettings(store.webDefaults());
            } catch (error) {
              throw new WebFault("STORAGE", `当前对话的模型已更改，默认模型未写入。${messageOf(error)}`);
            }
          }
          return toWebSession(state, bridge.getAvailableModels());
        });
      case "set_thinking_level":
        return exclusive(async () => {
          if (!THINKING_LEVELS.has(input.level)) {
            throw new WebFault("INVALID", "思考强度无效");
          }
          assertCanWrite(bridge, input.sessionId, true);
          try {
            bridge.setThinkingLevel(input.level);
          } catch (error) {
            throw mapBridgeError(error);
          }
          const state = bridge.getState();
          try {
            store.mergeWebPreferences({ defaultThinkingLevel: state.thinkingLevel });
            bridge.updateGuiSettings(store.webDefaults());
          } catch (error) {
            throw new WebFault("STORAGE", `当前对话的思考强度已更改，默认值未写入。${messageOf(error)}`);
          }
          return toWebSession(state, bridge.getAvailableModels());
        });
      default:
        throw new WebFault("INVALID", "不支持的设置命令");
    }
  }

  return {
    async call(input) {
      try {
        return (await execute(input)) as SettingsData<typeof input>;
      } catch (error) {
        throw error instanceof WebFault ? error : mapBridgeError(error);
      }
    },
  };
}

export {
  executeTodoCommand,
  isTodoCommand,
  registerTodoIpcHandlers,
  resyncTodoEventForwarding,
  subscribeTodoEventForwarding,
} from "./ipc-todo-adapters.js";
