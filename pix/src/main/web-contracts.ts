/**
 * 服务器专用 Web 端口。只含类型与不会启动进程的常量。
 * 实现分别在 web-files、web-host、http-server、ipc-handlers、index。
 */
import type { Readable } from "node:stream";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GuiSettings, ProjectLocation } from "../shared/project-location.js";
import type {
  ChatMessageAttachment,
  RequestUserInputDismissal,
  RequestUserInputRequest,
  RequestUserInputResponse,
  SessionInfo,
} from "../shared/types.js";
import type {
  CommandData,
  ErrorCode,
  Feed,
  FileRef,
  HistoryPage,
  Id,
  OfficeStatus,
  Preferences,
  SessionPage,
  SettingsCommand,
  SettingsData,
  WebCommand,
  WebState,
} from "../shared/web-api.js";
import type { MockProviderHandle } from "./mock-provider.js";
import type { SessionBridge } from "./session-bridge.js";
import type { SettingsStore } from "./settings-store.js";

export type {
  AgentSession,
  MockProviderHandle,
  ToolDefinition,
};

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
  serveRenderer: "PIX_SERVE_RENDERER",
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

export class WebFault extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "WebFault";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface WebPreferencesPort {
  readWebPreferences(): Preferences;
  applyWebPreferences(changes: Partial<Preferences>): Promise<void>;
}

export interface WebSessionOptions {
  sessionsDir: string;
  office: OfficeStatus;
  publishTool: ToolDefinition;
}

export interface WebSessionPort {
  start(location: ProjectLocation | string, guiSettings?: GuiSettings): Promise<void>;
  currentSession(): AgentSession;
  listSessions(location: ProjectLocation | string): Promise<SessionInfo[]>;
  openWebSession(targetId: Id | null): Promise<void>;
  promptWeb(input: PreparedInput, signal: AbortSignal, beforeRun: () => void): Promise<void>;
  getActiveUserInputRequest(): RequestUserInputRequest | null;
  respondUserInput(response: RequestUserInputResponse): boolean;
  onUserInputRequest(fn: (q: RequestUserInputRequest) => void): () => void;
  onUserInputDismissed(fn: (d: RequestUserInputDismissal) => void): () => void;
  abort(): Promise<void>;
  markAppShuttingDown(): void;
  dispose(): Promise<void>;
}

export interface PreparedInput {
  text: string;
  displayText: string;
  attachments: ChatMessageAttachment[];
  images: ImageContent[];
  inputs: FileRef[];
}

export interface OpenFile {
  file: FileRef;
  body: Readable;
}

export interface WebFiles {
  receive(sessionId: Id, name: string, body: Readable, signal: AbortSignal): Promise<FileRef>;
  prepare(sessionId: Id, message: string, ids: Id[], signal: AbortSignal): Promise<PreparedInput>;
  publish(sessionId: Id, cwd: string, path: string, signal?: AbortSignal): Promise<FileRef>;
  open(sessionId: Id, file: FileRef): Promise<OpenFile>;
  sweep(nowMs: number, references: (sessionId: Id) => Promise<ReadonlySet<Id> | null>): Promise<void>;
  close(): Promise<void>;
}

export interface SettingsApi {
  call<C extends SettingsCommand>(input: C): Promise<SettingsData<C>>;
}

export interface WebHost extends Feed {
  state(): Promise<WebState>;
  sessions(before?: Id): Promise<SessionPage>;
  history(sessionId: Id, before: Id): Promise<HistoryPage>;
  command<C extends WebCommand>(command: C): Promise<CommandData<C>>;
  settings<C extends SettingsCommand>(command: C): Promise<SettingsData<C>>;
  upload(sessionId: Id, name: string, body: Readable, signal: AbortSignal): Promise<FileRef>;
  download(sessionId: Id, fileId: Id): Promise<OpenFile>;
  close(): Promise<void>;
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

export interface CreateWebHostOptions {
  bridge: WebSessionPort;
  files: WebFiles;
  settings: SettingsApi;
  cwd: string;
  office: OfficeStatus;
  mock: boolean;
}

export interface StartHttpTransportOptions {
  config: WebConfig;
  service: WebHost;
}

export interface StartPixBackendOptions {
  config?: WebConfig;
  mockProvider?: MockProviderHandle;
}

export interface CreateSettingsApi {
  (bridge: SessionBridge, store: SettingsStore): SettingsApi;
}
