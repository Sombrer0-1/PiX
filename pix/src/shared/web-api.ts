/**
 * PiX Lite Web 传输契约，版本 1。
 * 浏览器与服务器共用的可序列化类型。不导入 Node、SDK 或凭据模块。
 */
import {
  SENTINEL,
  type CustomProviderConfig,
  type FetchedProviderModel,
} from "./custom-providers.js";
import type { GuiSettings, ThinkingLevel } from "./project-location.js";
import type {
  AuthStatusMap,
  ChatMessageAttachment,
  ModelInfo,
  PixCommandResult,
  RequestUserInputRequest,
  RequestUserInputResponse,
  RpcCommand,
  RpcSessionState,
  SessionInfo,
} from "./types.js";

export { SENTINEL };
export type {
  AuthStatusMap,
  CustomProviderConfig,
  FetchedProviderModel,
  GuiSettings,
  ModelInfo,
  RequestUserInputRequest,
  RequestUserInputResponse,
  ThinkingLevel,
};

export const WEB_TRANSPORT_VERSION = 1;

export const WEB_API = {
  health: "/api/health",
  login: "/api/login",
  logout: "/api/logout",
  state: "/api/state",
  sessions: "/api/sessions",
  history: "/api/history",
  command: "/api/command",
  files: "/api/files",
  settings: "/api/settings",
  ws: "/ws",
} as const;

export const SESSION_COOKIE = "pix_session";

/** 共享上限。服务端强制执行，前端提前提示。 */
export const WEB_LIMITS = {
  promptUtf8Bytes: 32 * 1024,
  answerUtf8Bytes: 128 * 1024,
  maxFilesPerPrompt: 4,
  uploadBytes: 16 * 1024 * 1024,
  uploadTotalBytes: 32 * 1024 * 1024,
  publishBytes: 32 * 1024 * 1024,
  jsonBytes: 64 * 1024,
  providerConfigBytes: 1024 * 1024,
  nameCodePoints: 160,
  historyPageRuns: 20,
  historyPageBytes: 512 * 1024,
  sessionPageSize: 30,
  answerCodePoints: 2_000,
  sessionNameMinCodePoints: 1,
  sessionNameMaxCodePoints: 80,
  titleCodePoints: 28,
  loginFailures: 5,
  loginLockSeconds: 60,
  sessionMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxTickets: 4,
  maxSocketsPerTicket: 4,
  coalesceMs: 50,
  slowSocketBytes: 1024 * 1024,
  pingMs: 30_000,
  reconnectDelaysMs: [1_000, 2_000, 4_000, 8_000, 15_000] as const,
  pollMs: 3_000,
  frameBufferCount: 64,
  frameBufferBytes: 1024 * 1024,
  maxModelTurns: 20,
  runBudgetMs: 10 * 60 * 1000,
  inputWaitMs: 30 * 60 * 1000,
  inlineTextBytes: 32 * 1024,
  imageBytes: 4 * 1024 * 1024,
  imageTotalBytes: 8 * 1024 * 1024,
  imagePixels: 16_000_000,
  officeExpandBytes: 64 * 1024 * 1024,
  officeMembers: 2_000,
  sessionSoftBytes: 16 * 1024 * 1024,
  sessionHardBytes: 32 * 1024 * 1024,
  uploadTtlMs: 24 * 60 * 60 * 1000,
  minFreeBytes: 256 * 1024 * 1024,
  draftSlots: 16,
} as const;

export const HTTP_ERROR_CODES = [
  "INVALID",
  "NOT_FOUND",
  "METHOD",
  "UNAUTHENTICATED",
  "ORIGIN",
  "BUSY",
  "STALE_SESSION",
  "STALE_HEAD",
  "STALE_INPUT",
  "ID_CONFLICT",
  "MODEL_REQUIRED",
  "TOO_LARGE",
  "UNSUPPORTED",
  "BAD_FILE",
  "BAD_CONFIG",
  "RATE_LIMIT",
  "UNAVAILABLE",
  "STORAGE",
  "INTERNAL",
] as const;

export const RUN_ERROR_CODES = ["MODEL_ERROR", "TIMEOUT", "INTERRUPTED", "LIMIT"] as const;

export const ERROR_CODES = [...HTTP_ERROR_CODES, ...RUN_ERROR_CODES] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const TERMINAL_PHASES = ["completed", "cancelled", "failed", "interrupted"] as const;

export type Id = string;
export type OfficeStatus = "ready" | "unavailable";

export type FileRef = Pick<ChatMessageAttachment, "name" | "kind"> & {
  id: Id;
  size: number;
  source: "upload" | "result";
};

export type SessionRow = Pick<SessionInfo, "id" | "created" | "modified"> & { title: string };

export type RunPhase =
  | "preparing"
  | "running"
  | "waiting_input"
  | "retrying"
  | "compacting"
  | "stopping"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";

export interface WebError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
}

export interface RunView {
  id: Id;
  text: string;
  inputs: FileRef[];
  answer: string;
  results: FileRef[];
  phase: RunPhase;
  startedAt: string;
  endedAt?: string;
  activity?: string;
  failure?: WebError;
}

export type WebSession = Pick<
  RpcSessionState,
  "sessionId" | "sessionName" | "model" | "thinkingLevel" | "executionMode" | "acp"
> & {
  modelReady: boolean;
  head: Id | null;
};

export interface Cursor {
  bootId: Id;
  seq: number;
}

export interface HistoryPage {
  runs: RunView[];
  before: Id | null;
}

export type WebState = Cursor & HistoryPage & {
  session: WebSession;
  pending: RequestUserInputRequest | null;
  office: OfficeStatus;
  mock: boolean;
};

export interface SessionPage {
  sessions: SessionRow[];
  before: Id | null;
}

export interface PromptRequest {
  type: "prompt";
  sessionId: Id;
  requestId: Id;
  base: Id | null;
  message: string;
  fileIds: Id[];
}

export interface Receipt {
  sessionId: Id;
  runId: Id;
  replayed: boolean;
}

export type Reply<T> =
  | (Extract<PixCommandResult<T>, { success: true }> & { data: T })
  | (Extract<PixCommandResult<T>, { success: false }> & { code: ErrorCode; retryable: boolean });

export type WebSuccess<T> = { success: true; data: T };
export type WebFailure = { success: false; code: ErrorCode; error: string; retryable: boolean };
export type WebResult<T> = WebSuccess<T> | WebFailure;

export type WebCommand =
  | PromptRequest
  | { type: "new_session"; sessionId: Id }
  | { type: "switch_session"; sessionId: Id; targetId: Id }
  | { type: "abort"; sessionId: Id; runId: Id }
  | { type: "respond_user_input"; sessionId: Id; runId: Id; response: RequestUserInputResponse }
  | { type: "set_session_name"; sessionId: Id; name: string };

export type CommandData<C extends WebCommand> = C extends PromptRequest
  ? Receipt
  : C extends { type: "new_session" }
    ? WebState
    : C extends { type: "switch_session" }
      ? WebState
      : C extends { type: "abort" }
        ? { phase: RunPhase }
        : C extends { type: "respond_user_input" }
          ? null
          : C extends { type: "set_session_name" }
            ? WebState
            : never;

export type WebFrame =
  | (Cursor & { type: "ready" })
  | (Cursor & { type: "run"; sessionId: Id; run: RunView; pending: RequestUserInputRequest | null })
  | (Cursor & { type: "refresh"; sessionId: Id });

export interface Feed {
  cursor(): Cursor;
  subscribe(listener: (value: Exclude<WebFrame, { type: "ready" }>) => void): () => void;
}

export interface Preferences {
  defaultProvider: string | null;
  defaultModel: string | null;
  defaultThinkingLevel: ThinkingLevel;
  defaultAcp: boolean;
  takeHerEyes: NonNullable<GuiSettings["takeHerEyes"]>;
  executionMode: RpcSessionState["executionMode"];
  compactEnabled: boolean;
  retryEnabled: boolean;
  autoResizeImages: boolean;
  blockImages: boolean;
  enabledModels: string[] | null;
  transport: "auto" | "sse" | "websocket";
}

export type ProviderEdit = Omit<CustomProviderConfig, "apiKey"> & { apiKey?: string | null };

export type SettingsCommand =
  | Extract<
      RpcCommand,
      {
        type:
          | "get_auth_status"
          | "get_available_models"
          | "get_custom_providers"
          | "set_api_key"
          | "remove_auth"
          | "fetch_provider_models";
      }
    >
  | { type: "set_custom_providers"; providers: Record<string, ProviderEdit>; id?: string }
  | { type: "get_preferences"; id?: string }
  | { type: "save_preferences"; sessionId: Id; changes: Partial<Preferences>; id?: string }
  | { type: "set_model"; sessionId: Id; provider: string; modelId: string; id?: string }
  | { type: "set_thinking_level"; sessionId: Id; level: ThinkingLevel; id?: string };

export type SettingsData<C extends SettingsCommand> = C extends { type: "get_auth_status" }
  ? AuthStatusMap
  : C extends { type: "get_available_models" }
    ? { models: ModelInfo[] }
    : C extends { type: "set_api_key" | "remove_auth" }
      ? null
      : C extends { type: "get_custom_providers" }
        ? { providers: Record<string, CustomProviderConfig>; schemaError?: string }
        : C extends { type: "set_custom_providers" }
          ? { sessionActive: boolean; schemaError?: string }
          : C extends { type: "fetch_provider_models" }
            ? { models: FetchedProviderModel[] }
            : C extends { type: "get_preferences" | "save_preferences" }
              ? Preferences
              : C extends { type: "set_model" | "set_thinking_level" }
                ? WebSession
                : never;

export interface WebClient {
  login(token: string): Promise<{ expiresAt: string }>;
  logout(): Promise<void>;
  state(signal?: AbortSignal): Promise<WebState>;
  sessions(before?: Id): Promise<SessionPage>;
  history(sessionId: Id, before: Id): Promise<HistoryPage>;
  command<C extends WebCommand>(value: C): Promise<CommandData<C>>;
  settings<C extends SettingsCommand>(value: C): Promise<SettingsData<C>>;
  upload(sessionId: Id, file: File, signal: AbortSignal): Promise<FileRef>;
  download(sessionId: Id, file: FileRef, signal: AbortSignal): Promise<void>;
  connect(
    onFrame: (frame: WebFrame) => void,
    onStatus: (state: "open" | "offline" | "unauthorized") => void,
  ): () => void;
}

export interface DraftFile {
  localId: Id;
  name: string;
  state: "uploading" | "ready" | "failed";
  file?: FileRef;
  error?: string;
}

export interface WebDraft {
  text: string;
  files: DraftFile[];
  unconfirmed?: PromptRequest;
}

export type WebConnection = "checking" | "login" | "online" | "offline";

export interface WebStoreState {
  state: WebState | null;
  sessions: SessionRow[];
  connection: WebConnection;
  submitting: boolean;
  stopping: boolean;
  error: string | null;
  answers: Record<string, string>;
  questionIndex: number;
  draft: WebDraft;
  canSend: boolean;
}
