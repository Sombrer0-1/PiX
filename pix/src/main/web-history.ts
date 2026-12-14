/**
 * 把当前分支上的 v3 条目投影成网页运行视图。
 * 只读会话文件；写入标记仍由 SessionManager 完成。
 */
import { lstatSync, readFileSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  ERROR_CODES,
  TERMINAL_PHASES,
  WEB_LIMITS,
  type ErrorCode,
  type FileRef,
  type HistoryPage,
  type Id,
  type RunPhase,
  type RunView,
  type SessionPage,
  type SessionRow,
  type WebError,
} from "../shared/web-api.js";
import { WebFault } from "./web-contracts.js";

export const WEB_START = "pix.web.start";
export const WEB_END = "pix.web.end";

export const SCENE_CHECK_NOTE =
  "【现场核对】上一轮有未写回的工具调用。继续前先核对工作区现场，不要把未完成的调用当成已经成功。";

const ANSWER_MARK = "\n\n（回复已截断）";

export interface LiveRun {
  id: string;
  phase: RunPhase;
  answer: string;
  activity?: string;
  failure?: WebError;
  endedAt?: string;
}

export interface IndexedRun {
  view: RunView;
  base: Id | null;
}

export interface SessionDocument {
  id: string;
  cwd: string;
  entries: SessionEntry[];
}

interface WebStart {
  v: 1;
  runId: string;
  base: Id | null;
  inputs: FileRef[];
}

interface WebEnd {
  v: 1;
  runId: string;
  phase: (typeof TERMINAL_PHASES)[number];
  failure?: WebError;
}

export function countCodePoints(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

export function sliceCodePoints(value: string, max: number): string {
  let count = 0;
  let end = 0;
  for (const char of value) {
    if (count === max) break;
    count += 1;
    end += char.length;
  }
  return value.slice(0, end);
}

export function capAnswer(text: string): string {
  const limit = WEB_LIMITS.answerUtf8Bytes;
  if (Buffer.byteLength(text) <= limit) return text;
  const markBytes = Buffer.byteLength(ANSWER_MARK);
  const budget = Math.max(0, limit - markBytes);
  const bytes = Buffer.from(text);
  let end = Math.min(budget, bytes.length);
  while (end > 0 && (bytes[end] & 0b11000000) === 0b10000000) end -= 1;
  return bytes.subarray(0, end).toString("utf8") + ANSWER_MARK;
}

export function sessionTitle(
  name: string | undefined,
  originalText: string | undefined,
  attachmentName: string | undefined,
): string {
  const titled = name?.trim();
  if (titled) return titled;
  const text = originalText?.trim();
  if (text) return sliceCodePoints(text, WEB_LIMITS.titleCodePoints);
  const attachment = attachmentName?.trim();
  if (attachment) return attachment;
  return "新对话";
}

export class RunAnswer {
  private readonly keys: string[] = [];
  private readonly textByKey = new Map<string, string>();
  private openKey = "";
  private serial = 0;
  private replaceNext = false;

  replacePendingAttempt(): void {
    this.replaceNext = true;
  }

  cancelReplace(): void {
    this.replaceNext = false;
  }

  startMessage(): void {
    if (this.replaceNext && this.openKey) {
      this.replaceNext = false;
      this.textByKey.set(this.openKey, "");
      return;
    }
    this.replaceNext = false;
    this.openKey = `m${this.serial}`;
    this.serial += 1;
    this.keys.push(this.openKey);
    this.textByKey.set(this.openKey, "");
  }

  snapshot(text: string): void {
    if (!this.openKey || this.replaceNext) this.startMessage();
    this.textByKey.set(this.openKey, text);
  }

  value(): string {
    const parts: string[] = [];
    for (const key of this.keys) {
      const text = this.textByKey.get(key);
      if (text) parts.push(text);
    }
    return capAnswer(parts.join("\n\n"));
  }
}

export function projectBranch(branch: readonly SessionEntry[], live?: LiveRun | null): { runs: IndexedRun[]; head: Id | null } {
  const built: BuiltRun[] = [];
  let pending: WebStart & { startedAt: string } | null = null;
  let current: BuiltRun | null = null;

  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === WEB_START) {
      const start = asStart(entry.data);
      pending = start ? { ...start, startedAt: entry.timestamp } : null;
      continue;
    }
    if (entry.type === "custom" && entry.customType === WEB_END) {
      const end = asEnd(entry.data);
      if (current && end && end.runId === current.id && !current.closed) {
        current.closed = true;
        current.phase = end.phase;
        current.endedAt = entry.timestamp;
        current.failure = end.failure;
      }
      pending = null;
      continue;
    }
    if (entry.type === "message" && entry.message.role === "user" && pending && (!current || current.closed)) {
      current = {
        id: pending.runId,
        base: pending.base,
        inputs: pending.inputs,
        text: displayTextOf(entry.message),
        startedAt: pending.startedAt,
        pieces: [],
        results: [],
        phase: "interrupted",
        closed: false,
      };
      built.push(current);
      pending = null;
      continue;
    }
    if (!current || current.closed || entry.type !== "message") continue;
    if (entry.message.role === "assistant") {
      current.pieces.push({ text: assistantText(entry.message), stopReason: entry.message.stopReason });
    }
    const file = publishFileOf(entry.message);
    if (file && !current.results.some((item) => item.id === file.id)) current.results.push(file);
  }

  let head: Id | null = null;
  const runs = built.map((run) => {
    head = run.id;
    const view: RunView = {
      id: run.id,
      text: run.text,
      inputs: run.inputs,
      answer: answerFromPieces(run.pieces),
      results: run.results,
      phase: run.closed ? run.phase : "interrupted",
      startedAt: run.startedAt,
    };
    if (run.closed && run.endedAt) view.endedAt = run.endedAt;
    if (!run.closed) {
      view.failure = { code: "INTERRUPTED", message: "上次没有正常结束。", retryable: true };
    } else if (run.failure) {
      view.failure = run.failure;
    }
    if (live && live.id === run.id) applyLive(view, live);
    return { view, base: run.base };
  });
  return { runs, head };
}

export function sliceHistory(runs: readonly RunView[], before: Id | null): HistoryPage {
  let end = runs.length;
  if (before !== null) {
    const index = runs.findIndex((run) => run.id === before);
    if (index < 0) throw new WebFault("STALE_HEAD", "历史位置已失效，请重新加载。", true);
    end = index;
  }
  const older = runs.slice(0, end);
  let page = older.slice(Math.max(0, older.length - WEB_LIMITS.historyPageRuns));
  while (page.length > 1 && Buffer.byteLength(JSON.stringify(page)) > WEB_LIMITS.historyPageBytes) {
    page = page.slice(1);
  }
  const first = page[0];
  const firstIndex = first ? runs.findIndex((run) => run.id === first.id) : -1;
  return { runs: page, before: first && firstIndex > 0 ? first.id : null };
}

export function orderedSessions(rows: readonly SessionRow[]): SessionRow[] {
  return [...rows].sort((left, right) => {
    const leftTime = Date.parse(left.modified);
    const rightTime = Date.parse(right.modified);
    const leftMs = Number.isNaN(leftTime) ? 0 : leftTime;
    const rightMs = Number.isNaN(rightTime) ? 0 : rightTime;
    if (leftMs !== rightMs) return rightMs - leftMs;
    if (left.id === right.id) return 0;
    return left.id < right.id ? 1 : -1;
  });
}

export function sliceSessions(rows: readonly SessionRow[], before?: Id): SessionPage {
  const ordered = orderedSessions(rows);
  let start = 0;
  if (before) {
    const index = ordered.findIndex((row) => row.id === before);
    if (index < 0) throw new WebFault("STALE_HEAD", "对话列表位置已失效，请重新加载。", true);
    start = index + 1;
  }
  const sessions = ordered.slice(start, start + WEB_LIMITS.sessionPageSize);
  const last = sessions[sessions.length - 1];
  const more = start + sessions.length < ordered.length;
  return { sessions, before: more && last ? last.id : null };
}

export function firstUserSource(branch: readonly SessionEntry[]): { text: string; attachmentName?: string } | null {
  let pendingName: string | undefined;
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === WEB_START) {
      pendingName = asStart(entry.data)?.inputs[0]?.name;
      continue;
    }
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const text = displayTextOf(entry.message);
    const attachmentName = pendingName || attachmentNameOf(entry.message);
    return attachmentName ? { text, attachmentName } : { text };
  }
  return null;
}

export function findFileOnBranch(branch: readonly SessionEntry[], fileId: string): FileRef | null {
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === WEB_START) {
      const found = asStart(entry.data)?.inputs.find((file) => file.id === fileId);
      if (found) return found;
    }
    if (entry.type === "message") {
      const file = publishFileOf(entry.message);
      if (file?.id === fileId) return file;
    }
  }
  return null;
}

export function fileIdsFromEntries(entries: readonly SessionEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === WEB_START) {
      const start = asStart(entry.data);
      if (!start) throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
      for (const file of start.inputs) ids.add(file.id);
    }
    if (entry.type === "message") {
      const file = publishFileOf(entry.message);
      if (file) ids.add(file.id);
    }
  }
  return ids;
}

/** 恢复模型上下文时丢掉没有配齐 toolResult 的调用批次，不补造成功结果。 */
export function repairModelMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  const kept: AgentMessage[] = [];
  let dropped = false;
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    if (message.role !== "assistant") {
      kept.push(message);
      index += 1;
      continue;
    }
    const ids = toolCallIds(message);
    if (ids.length === 0) {
      kept.push(message);
      index += 1;
      continue;
    }
    const found = new Set<string>();
    let next = index + 1;
    while (next < messages.length) {
      const result = messages[next];
      if (result.role !== "toolResult") break;
      found.add(result.toolCallId);
      next += 1;
    }
    if (ids.every((id) => found.has(id))) {
      for (let cursor = index; cursor < next; cursor += 1) kept.push(messages[cursor]);
    } else {
      dropped = true;
    }
    index = next;
  }
  if (!dropped) return messages as AgentMessage[];
  const noted = kept.some((message) => message.role === "user" && userText(message).includes("【现场核对】"));
  if (!noted) {
    kept.push({ role: "user", content: SCENE_CHECK_NOTE, timestamp: Date.now() });
  }
  return kept;
}

export function loadSessionDocument(filePath: string): SessionDocument {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new WebFault("NOT_FOUND", "没有这个对话。");
    throw new WebFault("STORAGE", "对话文件无法读取，已保留原文件。");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new WebFault("STORAGE", "对话文件无法读取，已保留原文件。");
  }
  if (stat.size > WEB_LIMITS.sessionHardBytes) {
    throw new WebFault("STORAGE", "对话文件超过 32 MiB，请管理员离线处理。");
  }
  const bytes = readFileSync(filePath);
  if (bytes.length === 0 || bytes[bytes.length - 1] !== 0x0a) {
    throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
  }
  const lines = bytes.toString("utf8").split("\n");
  lines.pop();
  if (lines.length === 0 || lines.some((line) => line.length === 0)) {
    throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
  }
  const parsed: unknown[] = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line) as unknown);
    } catch {
      throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
    }
  }
  const header = parsed[0];
  if (!header || typeof header !== "object") throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
  const record = header as { type?: unknown; version?: unknown; id?: unknown; cwd?: unknown };
  if (record.type !== "session" || typeof record.id !== "string" || typeof record.cwd !== "string") {
    throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
  }
  if (record.version !== CURRENT_SESSION_VERSION) {
    throw new WebFault("STORAGE", "对话版本不受支持，已保留原文件。");
  }
  const entries: SessionEntry[] = [];
  for (const item of parsed.slice(1)) {
    if (!isEntry(item)) throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
    entries.push(item);
  }
  return { id: record.id, cwd: record.cwd, entries };
}

export function branchFromEntries(entries: readonly SessionEntry[]): SessionEntry[] {
  if (entries.length === 0) return [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = entries[entries.length - 1];
  while (current) {
    if (seen.has(current.id)) throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
    seen.add(current.id);
    path.unshift(current);
    if (!current.parentId) return path;
    const parent = byId.get(current.parentId);
    if (!parent) throw new WebFault("STORAGE", "对话文件已损坏，已保留原文件。");
    current = parent;
  }
  return path;
}

export function assistantText(message: AgentMessage): string {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return "";
  let text = "";
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
  }
  return text;
}

function applyLive(view: RunView, live: LiveRun): void {
  view.phase = live.phase;
  view.answer = capAnswer(live.answer);
  if (live.activity) view.activity = live.activity;
  else delete view.activity;
  const terminal = live.phase === "completed" || live.phase === "cancelled" || live.phase === "failed" || live.phase === "interrupted";
  if (live.endedAt) view.endedAt = live.endedAt;
  else if (!terminal) delete view.endedAt;
  if (live.failure) view.failure = live.failure;
  else if (live.phase !== "failed" && live.phase !== "interrupted") delete view.failure;
}

function answerFromPieces(pieces: { text: string; stopReason?: string }[]): string {
  const parts: string[] = [];
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];
    if (piece.stopReason === "error" && index < pieces.length - 1) continue;
    if (piece.text) parts.push(piece.text);
  }
  return capAnswer(parts.join("\n\n"));
}

function displayTextOf(message: AgentMessage): string {
  if (message.role !== "user") return "";
  const displayText = (message as { displayText?: unknown }).displayText;
  return typeof displayText === "string" ? displayText.trim() : "";
}

function attachmentNameOf(message: AgentMessage): string | undefined {
  if (message.role !== "user") return undefined;
  const attachments = (message as { attachments?: unknown }).attachments;
  if (!Array.isArray(attachments)) return undefined;
  const first = attachments[0];
  if (!first || typeof first !== "object" || !("name" in first) || typeof first.name !== "string") return undefined;
  return first.name;
}

function userText(message: AgentMessage): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  let text = "";
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
  }
  return text;
}

function toolCallIds(message: Extract<AgentMessage, { role: "assistant" }>): string[] {
  const ids: string[] = [];
  for (const block of message.content) {
    if (block.type === "toolCall") ids.push(block.id);
  }
  return ids;
}

function publishFileOf(message: AgentMessage): FileRef | null {
  if (message.role !== "toolResult" || message.toolName !== "publish_file" || message.isError) return null;
  if (!message.details || typeof message.details !== "object") return null;
  const details = message.details as { kind?: unknown; file?: unknown };
  if (details.kind !== "pix.web.result") return null;
  return asFileRef(details.file);
}

function asFileRef(value: unknown): FileRef | null {
  if (!value || typeof value !== "object") return null;
  const file = value as { id?: unknown; name?: unknown; kind?: unknown; size?: unknown; source?: unknown };
  if (typeof file.id !== "string" || typeof file.name !== "string" || typeof file.size !== "number") return null;
  if (file.kind !== "text" && file.kind !== "image" && file.kind !== "file") return null;
  if (file.source !== "upload" && file.source !== "result") return null;
  return { id: file.id, name: file.name, kind: file.kind, size: file.size, source: file.source };
}

function asStart(data: unknown): WebStart | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { v?: unknown; runId?: unknown; base?: unknown; inputs?: unknown };
  if (record.v !== 1 || typeof record.runId !== "string") return null;
  if (record.base !== null && typeof record.base !== "string") return null;
  if (!Array.isArray(record.inputs)) return null;
  const inputs: FileRef[] = [];
  for (const item of record.inputs) {
    const file = asFileRef(item);
    if (!file) return null;
    inputs.push(file);
  }
  return { v: 1, runId: record.runId, base: record.base, inputs };
}

function asEnd(data: unknown): WebEnd | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { v?: unknown; runId?: unknown; phase?: unknown; failure?: unknown };
  if (record.v !== 1 || typeof record.runId !== "string" || !isTerminal(record.phase)) return null;
  const failure = asWebError(record.failure);
  return failure
    ? { v: 1, runId: record.runId, phase: record.phase, failure }
    : { v: 1, runId: record.runId, phase: record.phase };
}

function asWebError(value: unknown): WebError | null {
  if (!value || typeof value !== "object") return null;
  const error = value as { code?: unknown; message?: unknown; retryable?: unknown };
  if (typeof error.code !== "string" || !isErrorCode(error.code) || typeof error.message !== "string") return null;
  if (typeof error.retryable !== "boolean") return null;
  return { code: error.code, message: error.message, retryable: error.retryable };
}

function isTerminal(value: unknown): value is WebEnd["phase"] {
  return typeof value === "string" && (TERMINAL_PHASES as readonly string[]).includes(value);
}

function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

function isEntry(value: unknown): value is SessionEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as { type?: unknown; id?: unknown; parentId?: unknown };
  return typeof entry.type === "string"
    && entry.type !== "session"
    && typeof entry.id === "string"
    && (entry.parentId === null || typeof entry.parentId === "string");
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

interface BuiltRun {
  id: string;
  base: Id | null;
  inputs: FileRef[];
  text: string;
  startedAt: string;
  pieces: { text: string; stopReason?: string }[];
  results: FileRef[];
  phase: WebEnd["phase"];
  endedAt?: string;
  failure?: WebError;
  closed: boolean;
}
