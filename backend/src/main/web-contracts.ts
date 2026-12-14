/** HTTP bootstrap and SDK adapter options. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { OfficeStatus } from "../shared/web-api.js";
import type { WebHost } from "../service/ports.js";
import type { MockProviderHandle } from "./mock-provider.js";

export type { PreparedInput } from "../agent/port.js";
export type { WebHost, WebFiles, SettingsApi, OpenFile } from "../service/ports.js";
export { OperationFault as WebFault } from "../shared/fault.js";

export const WEB_BUILTIN_TOOLS = [
  "read",
  "write",
  "edit",
  "ls",
  "grep",
  "find",
  "bash",
  "request_user_input",
  "publish_file",
] as const;

export const WEB_ENV = {
  host: "PIX_HOST",
  port: "PIX_PORT",
  origin: "PIX_ORIGIN",
  apiProxy: "PIX_API_PROXY",
  workdir: "PIX_WORKDIR",
  agentDir: "PI_CODING_AGENT_DIR",
  token: "PIX_WEB_TOKEN",
  rendererDir: "PIX_RENDERER_DIR",
  mock: "PIX_MOCK",
} as const;

export const WEB_DEFAULTS = {
  host: "127.0.0.1" as const,
  port: 8787,
  devOrigin: "http://127.0.0.1:5173",
  devPort: 5173,
} as const;

export const WEB_DIR = {
  sessions: "web-sessions",
  files: "web-files",
} as const;

export interface WebSessionOptions {
  sessionsDir: string;
  office: OfficeStatus;
  publishTool: ToolDefinition;
}

export interface WebConfig {
  host: "127.0.0.1";
  port: number;
  origin: string;
  token: string;
  cwd: string;
  agentDir: string;
  rendererDist?: string;
  mock: boolean;
}

export interface HttpTransport {
  port: number;
  host: string;
  url: string;
  close(): Promise<void>;
}

export interface PixBackend {
  url: string;
  dispose(): Promise<void>;
}

export interface StartHttpTransportOptions {
  config: WebConfig;
  service: WebHost;
}

export interface StartPixBackendOptions {
  config?: WebConfig;
  mockProvider?: MockProviderHandle;
}
