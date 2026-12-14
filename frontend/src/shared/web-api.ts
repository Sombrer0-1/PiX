// Browser-only interfaces. The wire format is generated from the versioned contract.
import type {
  CommandData, FileRef, HistoryPage, Id, PromptRequest, SessionPage, SessionRow,
  SettingsCommand, SettingsData, WebCommand, WebFrame, WebState,
} from "./protocol";
export * from "./protocol";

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
