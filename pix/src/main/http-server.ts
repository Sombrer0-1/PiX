/**
 * 浏览器入口。只开放 WEB_API，在读正文和 WS 升级前核对 Host、Origin 与票据。
 */
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { PassThrough, type Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  WEB_API,
  WEB_LIMITS,
  type ErrorCode,
  type Preferences,
  type ProviderEdit,
  type RequestUserInputResponse,
  type SettingsCommand,
  type WebCommand,
  type WebFrame,
} from "../shared/web-api.js";
import { WebFault, type HttpTransport, type StartHttpTransportOptions } from "./web-contracts.js";
import { createWebAuth, readSessionCookie, type WebAuth } from "./web-auth.js";

export type { HttpTransport };

type LiveFrame = Exclude<WebFrame, { type: "ready" }>;

const GUARD = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
} as const;

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const BIND_HOST = "127.0.0.1";

class ClientGone extends Error {
  constructor() {
    super("client closed");
    this.name = "ClientGone";
  }
}

class PayloadLimitError extends Error {
  constructor() {
    super("请求体过大。");
    this.name = "PayloadLimitError";
  }
}

function bad(): never {
  throw new WebFault("INVALID", "请求字段不符合要求。");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function rejectUnknown(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) bad();
  }
}

function codePoints(value: string): number {
  let count = 0;
  for (const _char of value) count += 1;
  return count;
}

function parseId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) bad();
  if (/[\u0000-\u001f\u007f\\/]/.test(value)) bad();
  return value;
}

function finite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) bad();
  return value;
}

function reqString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") bad();
  return value;
}

function parseJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return finite(value);
  if (Array.isArray(value)) return value.map((item) => parseJsonValue(item));
  if (!isRecord(value)) bad();
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = parseJsonValue(item);
  return out;
}

function withId<T extends { type: string }>(obj: Record<string, unknown>, command: T): T & { id?: string } {
  if (!Object.hasOwn(obj, "id")) return command;
  if (typeof obj.id !== "string") bad();
  return { ...command, id: obj.id };
}

function parseThinking(value: unknown): Preferences["defaultThinkingLevel"] {
  if (
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh"
  ) {
    return value;
  }
  bad();
}

function parseApi(value: unknown): NonNullable<ProviderEdit["api"]> {
  if (
    value === "anthropic-messages" ||
    value === "openai-completions" ||
    value === "openai-responses" ||
    value === "google-generative-ai"
  ) {
    return value;
  }
  bad();
}

function parseStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) bad();
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") bad();
    out[key] = item;
  }
  return out;
}

function parseLevelMap(value: unknown): Record<string, string | null> {
  if (!isRecord(value)) bad();
  const out: Record<string, string | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string" && item !== null) bad();
    out[key] = item;
  }
  return out;
}

function parseInput(value: unknown): ("text" | "image")[] {
  if (!Array.isArray(value)) bad();
  const out: ("text" | "image")[] = [];
  for (const item of value) {
    if (item !== "text" && item !== "image") bad();
    out.push(item);
  }
  return out;
}

function parseCost(value: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } {
  if (!isRecord(value)) bad();
  rejectUnknown(value, new Set(["input", "output", "cacheRead", "cacheWrite"]));
  return {
    input: finite(value.input),
    output: finite(value.output),
    cacheRead: finite(value.cacheRead),
    cacheWrite: finite(value.cacheWrite),
  };
}

function parseModel(value: unknown): NonNullable<ProviderEdit["models"]>[number] {
  if (!isRecord(value)) bad();
  rejectUnknown(
    value,
    new Set([
      "id",
      "name",
      "reasoning",
      "input",
      "contextWindow",
      "maxTokens",
      "cost",
      "thinkingLevelMap",
      "compat",
      "headers",
      "baseUrl",
      "api",
    ]),
  );
  const model: NonNullable<ProviderEdit["models"]>[number] = { id: reqString(value, "id") };
  if (model.id.length === 0) bad();
  if (Object.hasOwn(value, "name")) model.name = reqString(value, "name");
  if (Object.hasOwn(value, "reasoning")) {
    if (typeof value.reasoning !== "boolean") bad();
    model.reasoning = value.reasoning;
  }
  if (Object.hasOwn(value, "input")) model.input = parseInput(value.input);
  if (Object.hasOwn(value, "contextWindow")) model.contextWindow = finite(value.contextWindow);
  if (Object.hasOwn(value, "maxTokens")) model.maxTokens = finite(value.maxTokens);
  if (Object.hasOwn(value, "cost")) model.cost = parseCost(value.cost);
  if (Object.hasOwn(value, "thinkingLevelMap")) model.thinkingLevelMap = parseLevelMap(value.thinkingLevelMap);
  if (Object.hasOwn(value, "compat")) {
    const compat = parseJsonValue(value.compat);
    if (!isRecord(compat)) bad();
    model.compat = compat;
  }
  if (Object.hasOwn(value, "headers")) model.headers = parseStringRecord(value.headers);
  if (Object.hasOwn(value, "baseUrl")) model.baseUrl = reqString(value, "baseUrl");
  if (Object.hasOwn(value, "api")) model.api = parseApi(value.api);
  return model;
}

function parseProvider(value: unknown): ProviderEdit {
  if (!isRecord(value)) bad();
  rejectUnknown(
    value,
    new Set(["name", "baseUrl", "api", "apiKey", "headers", "authHeader", "compat", "models", "modelOverrides"]),
  );
  const edit: ProviderEdit = {};
  if (Object.hasOwn(value, "name")) edit.name = reqString(value, "name");
  if (Object.hasOwn(value, "baseUrl")) edit.baseUrl = reqString(value, "baseUrl");
  if (Object.hasOwn(value, "api")) edit.api = parseApi(value.api);
  if (Object.hasOwn(value, "apiKey")) {
    if (typeof value.apiKey !== "string" && value.apiKey !== null) bad();
    edit.apiKey = value.apiKey;
  }
  if (Object.hasOwn(value, "headers")) edit.headers = parseStringRecord(value.headers);
  if (Object.hasOwn(value, "authHeader")) {
    if (typeof value.authHeader !== "boolean") bad();
    edit.authHeader = value.authHeader;
  }
  if (Object.hasOwn(value, "compat")) {
    const compat = parseJsonValue(value.compat);
    if (!isRecord(compat)) bad();
    edit.compat = compat;
  }
  if (Object.hasOwn(value, "models")) {
    if (!Array.isArray(value.models)) bad();
    edit.models = value.models.map((item) => parseModel(item));
  }
  if (Object.hasOwn(value, "modelOverrides")) {
    if (!isRecord(value.modelOverrides)) bad();
    const overrides: Record<string, Record<string, unknown>> = {};
    for (const [key, item] of Object.entries(value.modelOverrides)) {
      if (!isRecord(item)) bad();
      const inner: Record<string, unknown> = {};
      for (const [field, fieldValue] of Object.entries(item)) inner[field] = parseJsonValue(fieldValue);
      overrides[key] = inner;
    }
    edit.modelOverrides = overrides;
  }
  return edit;
}

function parseTakeHerEyes(value: unknown): Preferences["takeHerEyes"] {
  if (!isRecord(value)) bad();
  rejectUnknown(value, new Set(["enabled", "provider", "modelId"]));
  if (typeof value.enabled !== "boolean") bad();
  const eyes: Preferences["takeHerEyes"] = { enabled: value.enabled };
  if (Object.hasOwn(value, "provider")) eyes.provider = reqString(value, "provider");
  if (Object.hasOwn(value, "modelId")) eyes.modelId = reqString(value, "modelId");
  return eyes;
}

function parseChanges(value: unknown): Partial<Preferences> {
  if (!isRecord(value)) bad();
  rejectUnknown(
    value,
    new Set([
      "defaultProvider",
      "defaultModel",
      "defaultThinkingLevel",
      "defaultAcp",
      "takeHerEyes",
      "executionMode",
      "compactEnabled",
      "retryEnabled",
      "autoResizeImages",
      "blockImages",
      "enabledModels",
      "transport",
    ]),
  );
  const changes: Partial<Preferences> = {};
  if (Object.hasOwn(value, "defaultProvider")) {
    if (typeof value.defaultProvider !== "string" && value.defaultProvider !== null) bad();
    changes.defaultProvider = value.defaultProvider;
  }
  if (Object.hasOwn(value, "defaultModel")) {
    if (typeof value.defaultModel !== "string" && value.defaultModel !== null) bad();
    changes.defaultModel = value.defaultModel;
  }
  if (Object.hasOwn(value, "defaultThinkingLevel")) changes.defaultThinkingLevel = parseThinking(value.defaultThinkingLevel);
  if (Object.hasOwn(value, "defaultAcp")) {
    if (typeof value.defaultAcp !== "boolean") bad();
    changes.defaultAcp = value.defaultAcp;
  }
  if (Object.hasOwn(value, "takeHerEyes")) changes.takeHerEyes = parseTakeHerEyes(value.takeHerEyes);
  if (Object.hasOwn(value, "executionMode")) {
    if (value.executionMode !== "approval" && value.executionMode !== "unattended" && value.executionMode !== "read-only") bad();
    changes.executionMode = value.executionMode;
  }
  if (Object.hasOwn(value, "compactEnabled")) {
    if (typeof value.compactEnabled !== "boolean") bad();
    changes.compactEnabled = value.compactEnabled;
  }
  if (Object.hasOwn(value, "retryEnabled")) {
    if (typeof value.retryEnabled !== "boolean") bad();
    changes.retryEnabled = value.retryEnabled;
  }
  if (Object.hasOwn(value, "autoResizeImages")) {
    if (typeof value.autoResizeImages !== "boolean") bad();
    changes.autoResizeImages = value.autoResizeImages;
  }
  if (Object.hasOwn(value, "blockImages")) {
    if (typeof value.blockImages !== "boolean") bad();
    changes.blockImages = value.blockImages;
  }
  if (Object.hasOwn(value, "enabledModels")) {
    if (value.enabledModels === null) changes.enabledModels = null;
    else if (!Array.isArray(value.enabledModels)) bad();
    else {
      const models: string[] = [];
      for (const item of value.enabledModels) {
        if (typeof item !== "string") bad();
        models.push(item);
      }
      changes.enabledModels = models;
    }
  }
  if (Object.hasOwn(value, "transport")) {
    if (value.transport !== "auto" && value.transport !== "sse" && value.transport !== "websocket") bad();
    changes.transport = value.transport;
  }
  return changes;
}

function parseUserResponse(value: unknown): RequestUserInputResponse {
  if (!isRecord(value)) bad();
  rejectUnknown(value, new Set(["id", "answers", "cancelled"]));
  const id = reqString(value, "id");
  if (id.length === 0) bad();
  if (!isRecord(value.answers)) bad();
  const answers: Record<string, string> = {};
  for (const [key, answer] of Object.entries(value.answers)) {
    if (key.length === 0 || typeof answer !== "string") bad();
    if (codePoints(answer) > WEB_LIMITS.answerCodePoints) throw new WebFault("TOO_LARGE", "请求体过大。");
    answers[key] = answer;
  }
  const response: RequestUserInputResponse = { id, answers };
  if (Object.hasOwn(value, "cancelled")) {
    if (typeof value.cancelled !== "boolean") bad();
    response.cancelled = value.cancelled;
  }
  return response;
}

function parseCommand(value: unknown): WebCommand {
  if (!isRecord(value) || typeof value.type !== "string") bad();
  switch (value.type) {
    case "prompt": {
      rejectUnknown(value, new Set(["type", "sessionId", "requestId", "base", "message", "fileIds"]));
      const message = reqString(value, "message");
      if (Buffer.byteLength(message, "utf8") > WEB_LIMITS.promptUtf8Bytes) throw new WebFault("TOO_LARGE", "请求体过大。");
      if (!Array.isArray(value.fileIds)) bad();
      if (value.fileIds.length > WEB_LIMITS.maxFilesPerPrompt) throw new WebFault("TOO_LARGE", "请求体过大。");
      const fileIds: string[] = [];
      const seen = new Set<string>();
      for (const item of value.fileIds) {
        const id = parseId(item);
        if (seen.has(id)) bad();
        seen.add(id);
        fileIds.push(id);
      }
      const base = value.base === null ? null : parseId(value.base);
      return {
        type: "prompt",
        sessionId: parseId(value.sessionId),
        requestId: parseId(value.requestId),
        base,
        message,
        fileIds,
      };
    }
    case "new_session":
      rejectUnknown(value, new Set(["type", "sessionId"]));
      return { type: "new_session", sessionId: parseId(value.sessionId) };
    case "switch_session":
      rejectUnknown(value, new Set(["type", "sessionId", "targetId"]));
      return { type: "switch_session", sessionId: parseId(value.sessionId), targetId: parseId(value.targetId) };
    case "abort":
      rejectUnknown(value, new Set(["type", "sessionId", "runId"]));
      return { type: "abort", sessionId: parseId(value.sessionId), runId: parseId(value.runId) };
    case "respond_user_input":
      rejectUnknown(value, new Set(["type", "sessionId", "runId", "response"]));
      return {
        type: "respond_user_input",
        sessionId: parseId(value.sessionId),
        runId: parseId(value.runId),
        response: parseUserResponse(value.response),
      };
    case "set_session_name": {
      rejectUnknown(value, new Set(["type", "sessionId", "name"]));
      const name = reqString(value, "name");
      const points = codePoints(name);
      if (points < WEB_LIMITS.sessionNameMinCodePoints || points > WEB_LIMITS.sessionNameMaxCodePoints) bad();
      return { type: "set_session_name", sessionId: parseId(value.sessionId), name };
    }
    default:
      bad();
  }
}

function parseSettings(value: unknown): SettingsCommand {
  if (!isRecord(value) || typeof value.type !== "string") bad();
  switch (value.type) {
    case "get_auth_status":
    case "get_available_models":
    case "get_custom_providers":
    case "get_preferences":
      rejectUnknown(value, new Set(["type", "id"]));
      return withId(value, { type: value.type });
    case "set_api_key": {
      rejectUnknown(value, new Set(["type", "id", "provider", "key"]));
      const provider = reqString(value, "provider");
      if (provider.length === 0) bad();
      return withId(value, { type: "set_api_key", provider, key: reqString(value, "key") });
    }
    case "remove_auth": {
      rejectUnknown(value, new Set(["type", "id", "provider"]));
      const provider = reqString(value, "provider");
      if (provider.length === 0) bad();
      return withId(value, { type: "remove_auth", provider });
    }
    case "fetch_provider_models": {
      rejectUnknown(value, new Set(["type", "id", "baseUrl", "api", "apiKey", "providerName"]));
      const command: SettingsCommand = withId(value, {
        type: "fetch_provider_models",
        baseUrl: reqString(value, "baseUrl"),
        api: parseApi(value.api),
      });
      if (command.type !== "fetch_provider_models") bad();
      if (Object.hasOwn(value, "apiKey")) command.apiKey = reqString(value, "apiKey");
      if (Object.hasOwn(value, "providerName")) command.providerName = reqString(value, "providerName");
      return command;
    }
    case "set_custom_providers": {
      rejectUnknown(value, new Set(["type", "id", "providers"]));
      if (!isRecord(value.providers)) bad();
      const providers: Record<string, ProviderEdit> = {};
      for (const [key, item] of Object.entries(value.providers)) {
        if (key.length === 0) bad();
        providers[key] = parseProvider(item);
      }
      return withId(value, { type: "set_custom_providers", providers });
    }
    case "save_preferences":
      rejectUnknown(value, new Set(["type", "id", "sessionId", "changes"]));
      return withId(value, {
        type: "save_preferences",
        sessionId: parseId(value.sessionId),
        changes: parseChanges(value.changes),
      });
    case "set_model": {
      rejectUnknown(value, new Set(["type", "id", "sessionId", "provider", "modelId"]));
      const provider = reqString(value, "provider");
      const modelId = reqString(value, "modelId");
      if (provider.length === 0 || modelId.length === 0) bad();
      return withId(value, { type: "set_model", sessionId: parseId(value.sessionId), provider, modelId });
    }
    case "set_thinking_level":
      rejectUnknown(value, new Set(["type", "id", "sessionId", "level"]));
      return withId(value, {
        type: "set_thinking_level",
        sessionId: parseId(value.sessionId),
        level: parseThinking(value.level),
      });
    default:
      bad();
  }
}

function parseLogin(value: unknown): string {
  if (!isRecord(value)) bad();
  rejectUnknown(value, new Set(["token"]));
  if (typeof value.token !== "string") bad();
  return value.token;
}

function parseEmpty(value: unknown): void {
  if (!isRecord(value)) bad();
  rejectUnknown(value, new Set());
}

function collectSecrets(value: unknown, into: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, into);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if ((key === "apiKey" || key === "key" || key === "token") && typeof item === "string" && item.length >= 4) {
      into.push(item);
    }
    collectSecrets(item, into);
  }
}

function safeText(message: string, secrets: readonly string[]): string {
  if (message.length === 0 || message.length > 240 || /[\r\n]/.test(message) || /\bat\b.+:\d+/.test(message)) {
    return "请求无法完成。";
  }
  for (const secret of secrets) {
    if (secret.length >= 4 && message.includes(secret)) return "请求无法完成。";
  }
  return message;
}

function httpStatus(code: ErrorCode): number {
  switch (code) {
    case "INVALID":
    case "BAD_FILE":
    case "BAD_CONFIG":
      return 400;
    case "UNAUTHENTICATED":
      return 401;
    case "ORIGIN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "METHOD":
      return 405;
    case "BUSY":
    case "STALE_SESSION":
    case "STALE_HEAD":
    case "STALE_INPUT":
    case "ID_CONFLICT":
    case "MODEL_REQUIRED":
      return 409;
    case "TOO_LARGE":
      return 413;
    case "UNSUPPORTED":
      return 415;
    case "RATE_LIMIT":
      return 429;
    case "UNAVAILABLE":
      return 503;
    case "STORAGE":
    case "INTERNAL":
    case "MODEL_ERROR":
    case "TIMEOUT":
    case "INTERRUPTED":
    case "LIMIT":
      return 500;
    default:
      return 500;
  }
}

function contentLength(req: IncomingMessage): number | "absent" | "bad" {
  const raw = req.headers["content-length"];
  if (raw === undefined) return "absent";
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return "bad";
  const size = Number(raw);
  if (!Number.isSafeInteger(size)) return "bad";
  return size;
}

function headerText(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function acceptsJson(value: string | string[] | undefined): boolean {
  if (typeof value !== "string") return false;
  const parts = value.split(";").map((part) => part.trim());
  if (parts[0]?.toLowerCase() !== "application/json") return false;
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const raw = part.slice(eq + 1).trim().replace(/^"|"$/g, "").toLowerCase();
    if (key === "charset" && raw !== "utf-8") return false;
  }
  return true;
}

function isOctetStream(value: string | string[] | undefined): boolean {
  return typeof value === "string" && value.split(";", 1)[0]?.trim().toLowerCase() === "application/octet-stream";
}

function decodePixName(value: string | null): string | null {
  if (value === null || value.length === 0 || value.length > 2048 || !/^[\x21-\x7e]+$/.test(value)) return null;
  let name: string;
  try {
    name = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (encodeURIComponent(name).toLowerCase() !== value.toLowerCase()) return null;
  if (name.length === 0 || codePoints(name) > WEB_LIMITS.nameCodePoints) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function query(search: URLSearchParams, allowed: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of search) {
    if (!allowed.includes(key) || Object.hasOwn(out, key)) bad();
    out[key] = value;
  }
  return out;
}

function pathId(segment: string): string {
  let decoded = segment;
  if (segment.includes("%")) {
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      bad();
    }
  }
  if (decoded === "." || decoded === "..") bad();
  return parseId(decoded);
}

function readLimited(req: IncomingMessage, max: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      finish(() => {
        req.destroy();
        reject(new ClientGone());
      });
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > max) {
        finish(() => {
          req.destroy();
          reject(new PayloadLimitError());
        });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(() => resolveBody(Buffer.concat(chunks)));
    const onError = () => finish(() => reject(new WebFault("INVALID", "请求格式不正确。")));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

async function readJson(req: IncomingMessage, max: number, signal: AbortSignal): Promise<unknown> {
  const declared = contentLength(req);
  if (declared === "bad") throw new WebFault("INVALID", "请求格式不正确。");
  if (typeof declared === "number" && declared > max) throw new PayloadLimitError();
  const buf = await readLimited(req, max, signal);
  return JSON.parse(buf.toString("utf8")) as unknown;
}

async function readSettings(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const declared = contentLength(req);
  if (declared === "bad") throw new WebFault("INVALID", "请求格式不正确。");
  if (typeof declared === "number" && declared > WEB_LIMITS.providerConfigBytes) throw new PayloadLimitError();
  const buf = await readLimited(req, WEB_LIMITS.providerConfigBytes, signal);
  if (buf.length > WEB_LIMITS.jsonBytes) {
    let providerWrite = false;
    try {
      const peek = JSON.parse(buf.toString("utf8")) as unknown;
      providerWrite = isRecord(peek) && peek.type === "set_custom_providers";
    } catch {
      providerWrite = false;
    }
    if (!providerWrite) throw new PayloadLimitError();
  }
  return JSON.parse(buf.toString("utf8")) as unknown;
}

function contentDisposition(name: string): string {
  let ascii = "";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    ascii += code < 0x20 || code > 0x7e || char === '"' || char === "\\" || char === ";" ? "_" : char;
  }
  if (ascii.length === 0 || ascii === "." || ascii === "..") ascii = "download";
  const star = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${star}`;
}

function contentType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

function outside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function staticTarget(pathname: string): string[] | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return null;
  const parts = decoded.split("/").filter((part) => part.length > 0);
  if (parts.some((part) => part === "." || part === ".." || part !== part.trim() || RESERVED.test(part))) return null;
  if (parts.length === 0 || (parts.length === 1 && (parts[0] === "workspace" || parts[0] === "settings"))) {
    return ["index.html"];
  }
  return parts;
}

async function fileInside(root: string, parts: string[]): Promise<string | null> {
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return null;
  }
  const candidate = resolve(rootReal, ...parts);
  if (outside(rootReal, candidate)) return null;
  let fileReal: string;
  try {
    fileReal = await realpath(candidate);
  } catch {
    return null;
  }
  if (outside(rootReal, fileReal)) return null;
  const info = await stat(fileReal);
  return info.isFile() ? fileReal : null;
}

export async function startHttpTransport(options: StartHttpTransportOptions): Promise<HttpTransport> {
  const { config, service } = options;
  const auth = createWebAuth(config.token, config.origin);
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
    allowSynchronousEvents: true,
  });
  const sockets = new Map<string, Set<WebSocket>>();
  const pending = new Map<string, number>();
  const conns = new Set<Conn>();
  let shutting = false;
  let closing: Promise<void> | null = null;

  interface Conn {
    ws: WebSocket;
    ticket: string;
    stop: () => void;
    ping: ReturnType<typeof setInterval>;
    expiry: ReturnType<typeof setTimeout>;
  }

  function count(ticket: string): number {
    return (sockets.get(ticket)?.size ?? 0) + (pending.get(ticket) ?? 0);
  }

  function reserve(ticket: string): boolean {
    if (count(ticket) >= WEB_LIMITS.maxSocketsPerTicket) return false;
    pending.set(ticket, (pending.get(ticket) ?? 0) + 1);
    return true;
  }

  function unreserve(ticket: string): void {
    const next = (pending.get(ticket) ?? 1) - 1;
    if (next <= 0) pending.delete(ticket);
    else pending.set(ticket, next);
  }

  function closeTicket(ticket: string): void {
    const group = sockets.get(ticket);
    if (!group) return;
    for (const ws of [...group]) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(4401);
    }
  }

  function drop(conn: Conn): void {
    clearInterval(conn.ping);
    clearTimeout(conn.expiry);
    conn.stop();
    conns.delete(conn);
    const group = sockets.get(conn.ticket);
    if (!group) return;
    group.delete(conn.ws);
    if (group.size === 0) sockets.delete(conn.ticket);
  }

  function offer(ws: WebSocket, frame: WebFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > WEB_LIMITS.slowSocketBytes) {
      ws.close(1013);
      return;
    }
    let text: string;
    try {
      text = JSON.stringify(frame);
    } catch {
      ws.close(1011);
      return;
    }
    ws.send(text);
  }

  function attach(ws: WebSocket, ticket: string, expiresAt: number): void {
    let unsubscribe = (): void => undefined;
    let stop = (): void => undefined;
    try {
      const cursor = service.cursor();
      const early: LiveFrame[] = [];
      let live = false;
      unsubscribe = service.subscribe((frame) => {
        if (!live) early.push(frame);
        else offer(ws, frame);
      });
      let stopped = false;
      stop = () => {
        if (stopped) return;
        stopped = true;
        unsubscribe();
      };
      let alive = true;
      const ping = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() >= expiresAt) {
          ws.close(4401);
          return;
        }
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
      }, WEB_LIMITS.pingMs);
      ping.unref();
      const expiry = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close(4401);
      }, Math.max(0, expiresAt - Date.now()));
      expiry.unref();
      const conn: Conn = { ws, ticket, stop, ping, expiry };
      conns.add(conn);
      let group = sockets.get(ticket);
      if (!group) {
        group = new Set();
        sockets.set(ticket, group);
      }
      group.add(ws);
      ws.on("close", () => drop(conn));
      ws.on("error", () => undefined);
      ws.on("pong", () => {
        alive = true;
      });
      ws.on("message", () => {
        if (ws.readyState === WebSocket.OPEN) ws.close(1008);
      });
      live = true;
      offer(ws, { type: "ready", bootId: cursor.bootId, seq: cursor.seq });
      for (const frame of early) offer(ws, frame);
    } catch {
      stop();
      if (ws.readyState === WebSocket.OPEN) ws.close(1011);
    }
  }

  function requireTicket(req: IncomingMessage): void {
    const identity = auth.identify(readSessionCookie(headerText(req.headers.cookie) ?? undefined), Date.now());
    if (identity.state === "expired") {
      closeTicket(identity.ticket);
      throw new WebFault("UNAUTHENTICATED", "登录已失效，请重新登录。");
    }
    if (identity.state !== "valid") throw new WebFault("UNAUTHENTICATED", "请先登录。");
  }

  function originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    const method = req.method ?? "GET";
    if (Array.isArray(origin) || origin === "") return false;
    if (origin === undefined) return method === "GET" || method === "HEAD";
    return origin === auth.origin;
  }

  function drain(req: IncomingMessage): void {
    if (!req.readableEnded) req.resume();
  }

  function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
    if (res.headersSent || res.writableEnded) return;
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(payload.length),
      "Cache-Control": "no-store",
      ...GUARD,
      ...extra,
    });
    res.end(payload);
    drain(req);
  }

  function sendFailure(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    code: ErrorCode,
    error: string,
    retryable: boolean,
    extra?: Record<string, string>,
  ): void {
    sendJson(req, res, status, { success: false, code, error, retryable }, extra);
  }

  function sendSuccess(req: IncomingMessage, res: ServerResponse, status: number, data: unknown, extra?: Record<string, string>): void {
    sendJson(req, res, status, { success: true, data: data === undefined ? null : data }, extra);
  }

  function sendFault(req: IncomingMessage, res: ServerResponse, err: unknown, secrets: readonly string[]): void {
    if (err instanceof ClientGone || res.headersSent || res.writableEnded) return;
    if (err instanceof PayloadLimitError) {
      sendFailure(req, res, 413, "TOO_LARGE", "请求体过大。", false);
      return;
    }
    if (err instanceof WebFault) {
      sendFailure(req, res, httpStatus(err.code), err.code, safeText(err.message, secrets), err.retryable);
      return;
    }
    if (err instanceof SyntaxError) {
      sendFailure(req, res, 400, "INVALID", "请求格式不正确。", false);
      return;
    }
    sendFailure(req, res, 500, "INTERNAL", "请求无法完成。", false);
  }

  function sendText(req: IncomingMessage, res: ServerResponse, status: number, text: string): void {
    if (res.headersSent || res.writableEnded) return;
    const payload = Buffer.from(text, "utf8");
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(payload.length),
      "Cache-Control": "no-store",
      ...GUARD,
    });
    res.end(payload);
    drain(req);
  }

  function notFound(req: IncomingMessage, res: ServerResponse): void {
    sendFailure(req, res, 404, "NOT_FOUND", "没有这个接口。", false);
  }

  function methodNotAllowed(req: IncomingMessage, res: ServerResponse): void {
    sendFailure(req, res, 405, "METHOD", "请求方法不被接受。", false);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (shutting) {
      req.destroy();
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.on("aborted", abort);
    req.on("close", () => {
      if (!req.readableEnded) controller.abort();
    });
    const secrets = [config.token];
    try {
      await route(req, res, controller, secrets);
    } catch (err) {
      sendFault(req, res, err, secrets);
    }
  }

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    controller: AbortController,
    secrets: string[],
  ): Promise<void> {
    const signal = controller.signal;
    let pathname = "/";
    let search = new URLSearchParams();
    try {
      const url = new URL(req.url && req.url.length > 0 ? req.url : "/", "http://127.0.0.1");
      pathname = url.pathname;
      search = url.searchParams;
    } catch {
      throw new WebFault("INVALID", "请求地址无效。");
    }
    if (req.headers.host !== auth.host) {
      sendFailure(req, res, 403, "ORIGIN", "请求主机与入口不一致。", false);
      return;
    }
    if (!originAllowed(req)) {
      sendFailure(req, res, 403, "ORIGIN", "请求来源与入口不一致。", false);
      return;
    }
    const method = req.method ?? "GET";
    if (
      pathname === "/api/ipc" ||
      pathname === "/api/upload" ||
      pathname.startsWith("/api/ipc/") ||
      pathname.startsWith("/api/upload/")
    ) {
      notFound(req, res);
      return;
    }
    if (pathname === WEB_API.health) {
      if (method !== "GET") return methodNotAllowed(req, res);
      query(search, []);
      sendJson(req, res, 200, { ok: true });
      return;
    }
    if (pathname === WEB_API.login) {
      if (method !== "POST") return methodNotAllowed(req, res);
      query(search, []);
      if (!acceptsJson(req.headers["content-type"])) throw new WebFault("UNSUPPORTED", "不支持的内容类型。");
      const presented = parseLogin(await readJson(req, WEB_LIMITS.jsonBytes, signal));
      secrets.push(presented);
      const decision = auth.login(presented, Date.now());
      if (!decision.ok) {
        const extra: Record<string, string> = {};
        if (decision.retryAfter !== undefined) extra["Retry-After"] = String(decision.retryAfter);
        sendFailure(req, res, decision.status, decision.code, decision.error, decision.retryable, extra);
        return;
      }
      for (const id of decision.evict) closeTicket(id);
      sendSuccess(req, res, 200, { expiresAt: new Date(decision.expiresAt).toISOString() }, { "Set-Cookie": decision.cookie });
      return;
    }
    if (pathname === WEB_API.logout) {
      if (method !== "POST") return methodNotAllowed(req, res);
      query(search, []);
      if (!acceptsJson(req.headers["content-type"])) throw new WebFault("UNSUPPORTED", "不支持的内容类型。");
      parseEmpty(await readJson(req, WEB_LIMITS.jsonBytes, signal));
      const result = auth.logout(readSessionCookie(headerText(req.headers.cookie) ?? undefined));
      if (!result.ok) {
        sendFailure(req, res, result.status, result.code, result.error, result.retryable);
        return;
      }
      if (result.revoke) closeTicket(result.revoke);
      sendSuccess(req, res, 200, null, { "Set-Cookie": result.cookie });
      return;
    }
    if (pathname === WEB_API.state || pathname === WEB_API.sessions || pathname === WEB_API.history) {
      if (method !== "GET") return methodNotAllowed(req, res);
      requireTicket(req);
      if (pathname === WEB_API.state) {
        query(search, []);
        sendSuccess(req, res, 200, await service.state());
        return;
      }
      if (pathname === WEB_API.sessions) {
        const params = query(search, ["before"]);
        const before = params.before === undefined ? undefined : parseId(params.before);
        sendSuccess(req, res, 200, await service.sessions(before));
        return;
      }
      const params = query(search, ["sessionId", "before"]);
      if (params.sessionId === undefined || params.before === undefined) bad();
      sendSuccess(req, res, 200, await service.history(parseId(params.sessionId), parseId(params.before)));
      return;
    }
    if (pathname === WEB_API.command || pathname === WEB_API.settings) {
      if (method !== "POST") return methodNotAllowed(req, res);
      query(search, []);
      requireTicket(req);
      if (!acceptsJson(req.headers["content-type"])) throw new WebFault("UNSUPPORTED", "不支持的内容类型。");
      const value = pathname === WEB_API.settings
        ? await readSettings(req, signal)
        : await readJson(req, WEB_LIMITS.jsonBytes, signal);
      collectSecrets(value, secrets);
      if (pathname === WEB_API.command) {
        const command = parseCommand(value);
        const data: unknown = await service.command(command);
        const replayed = command.type === "prompt" && isRecord(data) && data.replayed === true;
        sendSuccess(req, res, command.type === "prompt" && !replayed ? 202 : 200, data);
        return;
      }
      const command = parseSettings(value);
      sendSuccess(req, res, 200, await service.settings(command));
      return;
    }
    if (pathname === WEB_API.files) {
      if (method !== "POST") return methodNotAllowed(req, res);
      requireTicket(req);
      if (!isOctetStream(req.headers["content-type"])) throw new WebFault("UNSUPPORTED", "不支持的内容类型。");
      const params = query(search, ["sessionId"]);
      if (params.sessionId === undefined) bad();
      const sessionId = parseId(params.sessionId);
      const name = decodePixName(headerText(req.headers["x-pix-name"]));
      if (name === null) throw new WebFault("BAD_FILE", "文件名无效。");
      const declared = contentLength(req);
      if (declared === "bad") throw new WebFault("INVALID", "请求格式不正确。");
      if (typeof declared === "number" && declared > WEB_LIMITS.uploadBytes) throw new PayloadLimitError();
      const body = pipeUpload(req, controller);
      const file = await service.upload(sessionId, name, body, signal);
      if (signal.aborted) throw new ClientGone();
      sendSuccess(req, res, 201, file);
      return;
    }
    if (pathname.startsWith(`${WEB_API.files}/`)) {
      const parts = pathname.slice(WEB_API.files.length + 1).split("/");
      if (parts.length !== 2 || parts[0]?.length === 0 || parts[1]?.length === 0) {
        notFound(req, res);
        return;
      }
      if (method !== "GET") return methodNotAllowed(req, res);
      query(search, []);
      requireTicket(req);
      const opened = await service.download(pathId(parts[0]), pathId(parts[1]));
      if (res.headersSent || res.writableEnded) return;
      const headers: Record<string, string | number> = {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": contentDisposition(opened.file.name),
        "Cache-Control": "no-store",
        ...GUARD,
      };
      if (Number.isSafeInteger(opened.file.size) && opened.file.size >= 0) headers["Content-Length"] = opened.file.size;
      res.writeHead(200, headers);
      opened.body.on("error", () => {
        if (!res.writableEnded) res.destroy();
      });
      opened.body.pipe(res);
      return;
    }
    if (pathname === WEB_API.ws || pathname.startsWith("/api/") || pathname === "/api") {
      notFound(req, res);
      return;
    }
    await serveStatic(req, res, pathname);
  }

  function pipeUpload(req: IncomingMessage, controller: AbortController): PassThrough {
    const body = new PassThrough({ highWaterMark: 64 * 1024 });
    body.on("error", () => undefined);
    let seen = 0;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      req.destroy();
      body.destroy();
    };
    req.on("data", (chunk: Buffer | string) => {
      if (stopped) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      seen += buf.length;
      if (seen > WEB_LIMITS.uploadBytes) {
        stop();
        return;
      }
      if (!body.write(buf)) req.pause();
    });
    body.on("drain", () => req.resume());
    req.on("end", () => {
      if (!stopped) body.end();
    });
    req.on("error", () => {
      if (!stopped) body.destroy();
    });
    return body;
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(req, res, 404, "没有这个页面。");
      return;
    }
    const parts = config.rendererDist ? staticTarget(pathname) : null;
    const file = parts && config.rendererDist ? await fileInside(config.rendererDist, parts) : null;
    if (!file) {
      sendText(req, res, 404, "没有这个页面。");
      return;
    }
    const info = await stat(file);
    const html = extname(file).toLowerCase() === ".html";
    res.writeHead(200, {
      "Content-Type": contentType(file),
      "Content-Length": info.size,
      "Cache-Control": html ? "no-cache" : "public, max-age=3600",
      ...GUARD,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(file);
    stream.on("error", () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  }

  function rejectUpgrade(socket: Duplex, status: number, code: ErrorCode, error: string, retryable: boolean): void {
    const payload = JSON.stringify({ success: false, code, error, retryable });
    const head = [
      `HTTP/1.1 ${status} ${statusText(status)}`,
      "Content-Type: application/json; charset=utf-8",
      `Content-Length: ${Buffer.byteLength(payload)}`,
      "Cache-Control: no-store",
      "X-Content-Type-Options: nosniff",
      "Content-Security-Policy: frame-ancestors 'none'",
      "X-Frame-Options: DENY",
      "Connection: close",
      "",
      payload,
    ];
    socket.on("error", () => undefined);
    socket.end(head.join("\r\n"));
  }

  server.on("upgrade", (req, socket, head) => {
    if (shutting) {
      socket.destroy();
      return;
    }
    let pathname = "/";
    let search = new URLSearchParams();
    try {
      const url = new URL(req.url && req.url.length > 0 ? req.url : "/", "http://127.0.0.1");
      pathname = url.pathname;
      search = url.searchParams;
    } catch {
      rejectUpgrade(socket, 400, "INVALID", "请求地址无效。", false);
      return;
    }
    if (pathname !== WEB_API.ws || [...search].length > 0) {
      rejectUpgrade(socket, 404, "NOT_FOUND", "没有这个接口。", false);
      return;
    }
    if (req.headers.host !== auth.host) {
      rejectUpgrade(socket, 403, "ORIGIN", "请求主机与入口不一致。", false);
      return;
    }
    if (req.headers.origin !== auth.origin) {
      rejectUpgrade(socket, 403, "ORIGIN", "请求来源与入口不一致。", false);
      return;
    }
    const identity = auth.identify(readSessionCookie(headerText(req.headers.cookie) ?? undefined), Date.now());
    if (identity.state === "expired") {
      closeTicket(identity.ticket);
      rejectUpgrade(socket, 401, "UNAUTHENTICATED", "登录已失效，请重新登录。", false);
      return;
    }
    if (identity.state !== "valid") {
      rejectUpgrade(socket, 401, "UNAUTHENTICATED", "请先登录。", false);
      return;
    }
    if (!reserve(identity.ticket)) {
      rejectUpgrade(socket, 429, "RATE_LIMIT", "同时连接数已达上限。", true);
      return;
    }
    const ticket = identity.ticket;
    const expiresAt = identity.expiresAt;
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      unreserve(ticket);
    };
    socket.once("close", release);
    wss.handleUpgrade(req, socket, head, (ws) => {
      release();
      attach(ws, ticket, expiresAt);
    });
  });

  wss.on("wsClientError", (_err, socket) => {
    socket.destroy();
  });
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.port, BIND_HOST);
    });
  } catch (err) {
    await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
    server.close();
    throw err;
  }
  server.on("error", () => undefined);

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new WebFault("UNAVAILABLE", "监听地址无效。");
  }
  const port = address.port;

  function close(): Promise<void> {
    if (closing) return closing;
    shutting = true;
    closing = (async () => {
      for (const conn of [...conns]) {
        if (conn.ws.readyState === WebSocket.OPEN) conn.ws.close(1001);
        else drop(conn);
      }
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>((resolveClose, rejectClose) => {
          server.close((err) => {
            if (err && !("code" in err && err.code === "ERR_SERVER_NOT_RUNNING")) rejectClose(err);
            else resolveClose();
          });
        });
      }
    })();
    return closing;
  }

  return {
    port,
    host: BIND_HOST,
    url: `http://${BIND_HOST}:${port}`,
    close,
  };
}

function statusText(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 429:
      return "Too Many Requests";
    default:
      return "Error";
  }
}
