/**
 * In-process agent boundary. No transport, storage handles, SDK objects or UI callbacks.
 * One run owns its signal and event sink until execute settles.
 */
import type {
  FileRef, HistoryPage, Id, RequestUserInputRequest, RequestUserInputResponse, RunView,
  SessionPage, SessionUsage, ThinkingLevel, WebError,
} from "../shared/protocol.js";

export interface PreparedInput {
  text: string;
  displayText: string;
  attachments: Array<{ path: string; name: string; kind: FileRef["kind"]; size?: number; content?: string }>;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  inputs: FileRef[];
}

export interface AgentStatus {
  sessionId: Id;
  sessionName?: string;
  model?: { provider: string; id: string };
  modelReady: boolean;
  thinkingLevel: ThinkingLevel;
  executionMode: "approval" | "unattended" | "read-only";
  acp?: { enabled: boolean; locked: boolean };
}

export type LiveRun = Pick<RunView, "id" | "phase" | "answer" | "activity" | "failure" | "endedAt">;
export interface IndexedRun {
  view: RunView;
  base: Id | null;
}

export interface AgentRequest {
  sessionId: Id;
  runId: Id;
  base: Id | null;
  input: PreparedInput;
}

export type AgentEvent =
  | { type: "accepted"; view: RunView }
  | { type: "turn" }
  | { type: "answer"; text: string }
  | { type: "phase"; phase: "running" | "retrying" | "compacting" }
  | { type: "tool"; name: string | null }
  | { type: "published"; results: FileRef[] }
  | { type: "question"; request: RequestUserInputRequest }
  | { type: "dismissed"; id: Id };

export interface Outcome {
  phase: "completed" | "cancelled" | "failed" | "interrupted";
  failure?: WebError;
}

export interface AgentCore {
  status(): AgentStatus;
  usage(): SessionUsage | undefined;
  sessions(before?: Id): Promise<SessionPage>;
  open(targetId: Id | null): Promise<void>;
  rename(name: string): void;
  /** Recover an idle session and return its persisted idempotency index. */
  recover(): { runs: IndexedRun[]; head: Id | null };
  checkWritable(): void;
  history(before: Id | null, live: LiveRun | null): HistoryPage;
  phaseOf(id: Id): RunView["phase"] | undefined;
  file(id: Id): FileRef | null;
  references(sessionId: Id): Promise<ReadonlySet<Id> | null>;
  /** Emit accepted only after the user message is durable. Never await idle inside a listener. */
  execute(request: AgentRequest, signal: AbortSignal, emit: (event: AgentEvent) => void): Promise<Outcome>;
  /** Commit once after the caller has resolved stop, shutdown and run limits. */
  finish(runId: Id, outcome: Outcome): void;
  respond(response: RequestUserInputResponse): boolean;
  abort(): Promise<void>;
  markShuttingDown(): void;
  close(): Promise<void>;
}
