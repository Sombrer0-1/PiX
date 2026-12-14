import type { ThinkingLevel } from "./project-location.js";
import type {
  PlanCancelRef,
  PlanDeviation,
  PlanRuntimeSnapshot,
  PlanStep,
} from "./plan-types.js";
export interface ClipboardImage {
  mimeType: string;
  base64: string;
}

export type ThreadGoalStatus = "active" | "paused" | "blocked" | "usage_limited" | "budget_limited" | "complete";

export interface ThreadGoal {
  id: string;
  objective: string;
  status: ThreadGoalStatus;
  tokenBudget?: number;
  tokensUsed: number;
  timeUsedMs: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Classification of an API error, mirrored from @earendil-works/pi-ai.
 * Drives the status badge and retry-button visibility in the UI.
 */
export type ApiErrorCategory =
  | "auth"
  | "quota"
  | "overloaded"
  | "server"
  | "rate_limit"
  | "network"
  | "unknown";

// ============================================================================
// Agent Session Event Types (streamed from pi stdout)
// ============================================================================

export type AgentSessionEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: unknown[]; willRetry?: boolean }
  | { type: "turn_start" }
  | { type: "turn_end"; message: unknown; toolResults: unknown[] }
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; message: AgentMessage; assistantMessageEvent?: unknown }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean }
  | { type: "file_change"; toolCallId: string; toolName: string; change: FileChangeSummary; aggregate: TurnDiffSummary }
  | { type: "verification_gate"; reason: "file_changes"; summary: TurnDiffSummary }
  | { type: "queue_update"; steering: readonly string[]; followUp: readonly string[] }
  | { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
  | { type: "compaction_end"; reason: "manual" | "threshold" | "overflow"; result?: unknown; aborted: boolean; willRetry: boolean; errorMessage?: string }
  | { type: "session_info_changed"; name: string | undefined }
  | { type: "thinking_level_changed"; level: ThinkingLevel }
  | { type: "eye_model_start"; id?: string; provider: string; modelId: string; imageCount: number }
  | { type: "eye_model_end"; id?: string; provider: string; modelId: string; imageCount: number; success: boolean; errorMessage?: string }
  | { type: "goal_update"; goal: ThreadGoal | undefined }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string; retryAfterMs?: number; category?: ApiErrorCategory }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
  | {
      type: "api_error";
      errorMessage: string;
      category: ApiErrorCategory;
      httpStatus?: number;
      title: string;
      retryable: boolean;
      autoRetried?: number;
      retryAfterMs?: number;
    };

export interface AgentMessage {
  role: string;
  content: string | Array<{ type: string; text?: string }>;
  [key: string]: unknown;
}

export interface DiffSummary {
  added: number;
  removed: number;
}

export interface FileChangeSummary extends DiffSummary {
  path?: string;
  toolCallId: string;
  toolName: string;
  diff?: string;
  patch?: string;
  firstChangedLine?: number;
}

export interface TurnDiffSummary extends DiffSummary {
  files: number;
  changes: FileChangeSummary[];
}

export interface RequestUserInputOption {
  label: string;
  description?: string;
}

export interface RequestUserInputQuestion {
  id: string;
  header: string;
  question: string;
  options?: RequestUserInputOption[];
}

export interface RequestUserInputRequest {
  id: string;
  questions: RequestUserInputQuestion[];
  purpose?: "tool_approval" | "project_agent_trust";
}

export interface RequestUserInputResponse {
  id: string;
  answers: Record<string, string>;
  cancelled?: boolean;
}

export type PlanCommand =
  | {
      type: "enter_planning";
      requestText?: string;
      filePaths?: string[];
      images?: ClipboardImage[];
      source?: "configured" | "session";
    } // 首次 armed 提交 requestText 必填非空；仅 dormant retry 可省略，且此时不得带附件
  | { type: "retry_generation"; generationId: string }
  | { type: "use_session_model_and_retry"; generationId: string }
  | { type: "regenerate_plan"; generationId: string; concise: boolean }
  | { type: "request_revision"; planId: string; version: number; feedback: string; stepKey?: string }
  | { type: "return_previous_version"; planId: string; baseVersion: number }
  | { type: "approve"; planId: string; version: number }
  | { type: "start_execution"; planId: string; version: number }
  | ({ type: "cancel" } & PlanCancelRef)
  | { type: "retry_step"; planId: string; version: number; stepId: string }
  | { type: "skip_step"; planId: string; version: number; stepId: string }
  | { type: "continue_plan"; planId: string; version: number }
  | { type: "get_snapshot" };

export type PlanEvent =
  | { type: "plan_state"; snapshot: PlanRuntimeSnapshot }
  | { type: "plan_step"; planId: string; version: number; step: PlanStep }
  | { type: "plan_deviation"; deviation: PlanDeviation };

/**
 * Existing PixApi result envelope, reused for plan-command. Data-bearing
 * commands must carry `data` on success; data-less commands may omit it.
 */
export type PixCommandResult<T = undefined> =
  | { success: true; data?: T }
  | { success: false; error: string; code?: string };

