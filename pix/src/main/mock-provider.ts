/**
 * Local mock model for pix-lite demos without real credentials.
 *
 * Enable with PIX_MOCK=1, or automatically when auth.json has no providers
 * and PIX_MOCK is not explicitly "0".
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  getApiProvider,
  registerFauxProvider,
  type FauxProviderRegistration,
} from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const MOCK_PROVIDER = "pix-mock";
export const MOCK_MODEL_ID = "local-echo";
export const MOCK_API_KEY = "pix-lite-mock-key";

export interface MockProviderHandle {
  enabled: boolean;
  registration: FauxProviderRegistration | null;
  extensionFactory: ExtensionFactory | null;
}

function authLooksEmpty(agentDir: string): boolean {
  const authPath = join(agentDir, "auth.json");
  if (!existsSync(authPath)) return true;
  try {
    const raw = readFileSync(authPath, "utf8").trim();
    if (!raw || raw === "{}") return true;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const keys = Object.keys(parsed);
    if (keys.length === 0) return true;
    const oauth = parsed.oauth;
    const apiKeys = parsed.apiKeys ?? parsed.api_keys;
    const oauthEmpty = !oauth || (typeof oauth === "object" && Object.keys(oauth as object).length === 0);
    const apiEmpty = !apiKeys || (typeof apiKeys === "object" && Object.keys(apiKeys as object).length === 0);
    return oauthEmpty && apiEmpty && keys.every((k) => k === "oauth" || k === "apiKeys" || k === "api_keys");
  } catch {
    return true;
  }
}

export function shouldEnableMock(env: NodeJS.ProcessEnv = process.env, agentDir = getAgentDir()): boolean {
  const flag = (env.PIX_MOCK ?? "").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return false;
  if (flag === "1" || flag === "true" || flag === "on") return true;
  return authLooksEmpty(agentDir);
}

function lastUserText(context: { messages: Array<{ role?: string; content?: unknown }> }): string {
  for (let i = context.messages.length - 1; i >= 0; i--) {
    const message = context.messages[i];
    if (message?.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
            return String((block as { text?: string }).text ?? "");
          }
          return "";
        })
        .join("")
        .trim();
    }
  }
  return "";
}

function mockReply(context: { messages: Array<{ role?: string; content?: unknown }> }) {
  const text = lastUserText(context);
  const body = text
    ? "【Mock 回复】已收到：" + text.slice(0, 500) + "\n\n（当前为本地 mock，未调用真实模型。设置 PIX_MOCK=0 并配置 auth.json 后可使用真实模型。）"
    : "【Mock 回复】你好。当前是本地 mock 模式，发送任意消息即可看到回显。";
  return fauxAssistantMessage(body);
}

/**
 * Register the faux API provider and return an extension factory that mounts
 * it into each AgentSession as provider "pix-mock" / model "local-echo".
 */
export function createMockProviderHandle(): MockProviderHandle {
  if (!shouldEnableMock()) {
    return { enabled: false, registration: null, extensionFactory: null };
  }

  const registration = registerFauxProvider({
    provider: MOCK_PROVIDER,
    models: [{ id: MOCK_MODEL_ID, name: "本地 Mock", contextWindow: 128000, maxTokens: 4096 }],
    tokensPerSecond: 80,
  });

  registration.setResponses(Array.from({ length: 500 }, () => mockReply));

  const streamSimple = getApiProvider(registration.api)?.streamSimple;
  if (!streamSimple) {
    throw new Error("mock provider failed to register streamSimple");
  }

  const extensionFactory: ExtensionFactory = (pi) => {
    pi.registerProvider(MOCK_PROVIDER, {
      name: "Pix Mock",
      baseUrl: "http://127.0.0.1:0",
      apiKey: MOCK_API_KEY,
      api: registration.api,
      models: registration.models.map((model) => ({
        id: model.id,
        name: model.name,
        reasoning: model.reasoning,
        input: model.input,
        cost: model.cost,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
      })),
      streamSimple,
    });
  };

  console.log("[main] mock model enabled: " + MOCK_PROVIDER + "/" + MOCK_MODEL_ID + " (PIX_MOCK / empty auth)");
  return { enabled: true, registration, extensionFactory };
}
