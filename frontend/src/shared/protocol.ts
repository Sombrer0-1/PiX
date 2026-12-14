// Generated from contracts/openapi.json and events.schema.json. Run npm run sync:contracts.
export const WEB_TRANSPORT_VERSION = 1 as const;
export const SESSION_COOKIE = "pix_session" as const;
export const SENTINEL = "__PIX_KEY_MASKED__" as const;
export const WEB_API = {
  "health": "/api/health",
  "login": "/api/login",
  "logout": "/api/logout",
  "state": "/api/state",
  "sessions": "/api/sessions",
  "history": "/api/history",
  "command": "/api/command",
  "settings": "/api/settings",
  "files": "/api/files",
  "download": "/api/files/{sessionId}/{fileId}",
  "ws": "/ws"
} as const;
export const WEB_LIMITS = {
  "promptUtf8Bytes": 32768,
  "answerUtf8Bytes": 131072,
  "maxFilesPerPrompt": 4,
  "uploadBytes": 16777216,
  "uploadTotalBytes": 33554432,
  "publishBytes": 33554432,
  "jsonBytes": 65536,
  "providerConfigBytes": 1048576,
  "nameCodePoints": 160,
  "historyPageRuns": 20,
  "historyPageBytes": 524288,
  "sessionPageSize": 30,
  "answerCodePoints": 2000,
  "sessionNameMinCodePoints": 1,
  "sessionNameMaxCodePoints": 80,
  "titleCodePoints": 28,
  "loginFailures": 5,
  "loginLockSeconds": 60,
  "sessionMaxAgeMs": 604800000,
  "maxTickets": 4,
  "maxSocketsPerTicket": 4,
  "coalesceMs": 50,
  "slowSocketBytes": 1048576,
  "pingMs": 30000,
  "reconnectDelaysMs": [
    1000,
    2000,
    4000,
    8000,
    15000
  ],
  "pollMs": 3000,
  "frameBufferCount": 64,
  "frameBufferBytes": 1048576,
  "maxModelTurns": 20,
  "runBudgetMs": 600000,
  "inputWaitMs": 1800000,
  "inlineTextBytes": 32768,
  "imageBytes": 4194304,
  "imageTotalBytes": 8388608,
  "imagePixels": 16000000,
  "officeExpandBytes": 67108864,
  "officeMembers": 2000,
  "sessionSoftBytes": 16777216,
  "sessionHardBytes": 33554432,
  "uploadTtlMs": 86400000,
  "minFreeBytes": 268435456,
  "draftSlots": 16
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
  "INTERNAL"
] as const;
export const RUN_ERROR_CODES = [
  "MODEL_ERROR",
  "TIMEOUT",
  "INTERRUPTED",
  "LIMIT"
] as const;
export const ERROR_CODES = [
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
  "MODEL_ERROR",
  "TIMEOUT",
  "INTERRUPTED",
  "LIMIT"
] as const;
export const TERMINAL_PHASES = [
  "completed",
  "cancelled",
  "failed",
  "interrupted"
] as const;

export type Id = string;
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type OfficeStatus = "ready" | "unavailable";
export type ErrorCode = "INVALID" | "NOT_FOUND" | "METHOD" | "UNAUTHENTICATED" | "ORIGIN" | "BUSY" | "STALE_SESSION" | "STALE_HEAD" | "STALE_INPUT" | "ID_CONFLICT" | "MODEL_REQUIRED" | "TOO_LARGE" | "UNSUPPORTED" | "BAD_FILE" | "BAD_CONFIG" | "RATE_LIMIT" | "UNAVAILABLE" | "STORAGE" | "INTERNAL" | "MODEL_ERROR" | "TIMEOUT" | "INTERRUPTED" | "LIMIT";
export type WebFailure = { success: false; code: ErrorCode; error: string; retryable: boolean };
export type WebError = { code: ErrorCode; message: string; retryable: boolean };
export type FileRef = { id: Id; name: string; kind: "text" | "image" | "file"; size: number; source: "upload" | "result" };
export type SessionRow = { id: Id; title: string; created: string; modified: string };
export type SessionPage = { sessions: Array<SessionRow>; before: Id | null };
export type RequestUserInputOption = { label: string; description?: string };
export type RequestUserInputQuestion = { id: string; header: string; question: string; options?: Array<RequestUserInputOption> };
export type RequestUserInputRequest = { id: string; questions: Array<RequestUserInputQuestion>; purpose?: "tool_approval" | "project_agent_trust" };
export type RequestUserInputResponse = { id: string; answers: Record<string, string>; cancelled?: boolean };
export type RunPhase = "preparing" | "running" | "waiting_input" | "retrying" | "compacting" | "stopping" | "completed" | "cancelled" | "failed" | "interrupted";
export type RunView = { id: Id; text: string; inputs: Array<FileRef>; answer: string; results: Array<FileRef>; phase: RunPhase; startedAt: string; endedAt?: string; activity?: string; failure?: WebError };
export type WebSession = { sessionId: Id; thinkingLevel: ThinkingLevel; executionMode: "approval" | "unattended" | "read-only"; modelReady: boolean; head: Id | null; sessionName?: string; model?: { provider: string; id: string }; acp?: { enabled: boolean; locked: boolean } };
export type Cursor = { bootId: Id; seq: number };
export type HistoryPage = { runs: Array<RunView>; before: Id | null };
export type SessionUsage = { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }; cost: number; contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } };
export type WebState = { bootId: Id; seq: number; runs: Array<RunView>; before: Id | null; session: WebSession; usage?: SessionUsage; pending: RequestUserInputRequest | null; office: OfficeStatus; mock: boolean };
export type Receipt = { sessionId: Id; runId: Id; replayed: boolean };
export type ModelInfo = { provider: string; id: string; contextWindow?: number; reasoning?: boolean; thinkingLevels?: Array<ThinkingLevel>; input?: Array<"text" | "image">; thinkingLevelMap?: Record<string, string | null> };
export type AuthStatusMap = Record<string, { provider: string; configured: boolean; source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command"; label?: string }>;
export type CustomApi = "anthropic-messages" | "openai-completions" | "openai-responses" | "google-generative-ai";
export type CustomModelConfig = { id: string; name?: string; reasoning?: boolean; input?: Array<"text" | "image">; contextWindow?: number; maxTokens?: number; cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }; thinkingLevelMap?: Record<string, string | null>; baseUrl?: string; api?: CustomApi; headers?: Record<string, string>; compat?: Record<string, unknown> };
export type CustomProviderConfig = { name?: string; baseUrl?: string; api?: CustomApi; headers?: Record<string, string>; compat?: Record<string, unknown>; apiKey?: string; authHeader?: boolean; models?: Array<CustomModelConfig>; modelOverrides?: Record<string, Record<string, unknown>> };
export type ProviderEdit = { name?: string; baseUrl?: string; api?: CustomApi; headers?: Record<string, string>; compat?: Record<string, unknown>; apiKey?: string | null; authHeader?: boolean; models?: Array<CustomModelConfig>; modelOverrides?: Record<string, Record<string, unknown>> };
export type FetchedProviderModel = { id: string; name?: string; contextWindow?: number; maxTokens?: number };
export type Preferences = { defaultProvider: string | null; defaultModel: string | null; defaultThinkingLevel: ThinkingLevel; defaultAcp: boolean; takeHerEyes: { enabled: boolean; provider?: string; modelId?: string }; executionMode: "approval" | "unattended" | "read-only"; compactEnabled: boolean; retryEnabled: boolean; autoResizeImages: boolean; blockImages: boolean; enabledModels: Array<string> | null; transport: "auto" | "sse" | "websocket" };
export type PreferenceChanges = { defaultProvider?: string | null; defaultModel?: string | null; defaultThinkingLevel?: ThinkingLevel; defaultAcp?: boolean; takeHerEyes?: { enabled: boolean; provider?: string; modelId?: string }; executionMode?: "approval" | "unattended" | "read-only"; compactEnabled?: boolean; retryEnabled?: boolean; autoResizeImages?: boolean; blockImages?: boolean; enabledModels?: Array<string> | null; transport?: "auto" | "sse" | "websocket" };
export type PromptRequest = { type: "prompt"; sessionId: Id; requestId: Id; base: Id | null; message: string; fileIds: Array<Id> };
export type WebCommand =
  | PromptRequest
  | { type: "new_session"; sessionId: Id }
  | { type: "switch_session"; sessionId: Id; targetId: Id }
  | { type: "abort"; sessionId: Id; runId: Id }
  | { type: "respond_user_input"; sessionId: Id; runId: Id; response: RequestUserInputResponse }
  | { type: "set_session_name"; sessionId: Id; name: string };
export type SettingsCommand =
  | { type: "get_auth_status"; id?: string }
  | { type: "get_available_models"; id?: string }
  | { type: "get_custom_providers"; id?: string }
  | { type: "set_api_key"; provider: string; key: string; id?: string }
  | { type: "remove_auth"; provider: string; id?: string }
  | { type: "fetch_provider_models"; baseUrl: string; api: CustomApi; id?: string; apiKey?: string; providerName?: string }
  | { type: "set_custom_providers"; providers: Record<string, ProviderEdit>; id?: string }
  | { type: "get_preferences"; id?: string }
  | { type: "save_preferences"; sessionId: Id; changes: PreferenceChanges; id?: string }
  | { type: "set_model"; sessionId: Id; provider: string; modelId: string; id?: string }
  | { type: "set_thinking_level"; sessionId: Id; level: ThinkingLevel; id?: string };
export type WebFrame =
  | { bootId: Id; seq: number; type: "ready" }
  | { bootId: Id; seq: number; type: "run"; sessionId: Id; run: RunView; usage?: SessionUsage; pending: RequestUserInputRequest | null }
  | { bootId: Id; seq: number; type: "refresh"; sessionId: Id };

type CommandResults = {
  prompt: Receipt;
  new_session: WebState;
  switch_session: WebState;
  abort: { phase: RunPhase };
  respond_user_input: null;
  set_session_name: WebState;
};
export type CommandData<C extends WebCommand> = CommandResults[C["type"]];

type SettingsResults = {
  get_auth_status: AuthStatusMap;
  get_available_models: { models: Array<ModelInfo> };
  get_custom_providers: { providers: Record<string, CustomProviderConfig>; schemaError?: string };
  set_api_key: null;
  remove_auth: null;
  fetch_provider_models: { models: Array<FetchedProviderModel> };
  set_custom_providers: { sessionActive: boolean; schemaError?: string };
  get_preferences: Preferences;
  save_preferences: Preferences;
  set_model: WebSession;
  set_thinking_level: WebSession;
};
export type SettingsData<C extends SettingsCommand> = SettingsResults[C["type"]];

export type WebSuccess<T> = { success: true; data: T };
export type WebResult<T> = WebSuccess<T> | WebFailure;
