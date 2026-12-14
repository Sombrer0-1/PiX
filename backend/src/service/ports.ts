import type { Readable } from "node:stream";
import type { AgentCore, PreparedInput } from "../agent/port.js";
import type {
  CommandData, Feed, FileRef, HistoryPage, Id, OfficeStatus, SessionPage, SettingsCommand,
  SettingsData, WebCommand, WebState,
} from "../shared/web-api.js";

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

export interface CreateWebHostOptions {
  core: AgentCore;
  files: WebFiles;
  settings: SettingsApi;
  office: OfficeStatus;
  mock: boolean;
}
