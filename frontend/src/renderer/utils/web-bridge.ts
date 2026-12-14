/**
 * PiX Lite 浏览器传输。相对地址，Cookie 会话。
 * 不安装 window.pixApi，不把令牌或密钥写入 URL、日志、localStorage 或草稿。
 */

import {
  ERROR_CODES,
  WEB_API,
  WEB_LIMITS,
  type CommandData,
  type ErrorCode,
  type FileRef,
  type HistoryPage,
  type SessionPage,
  type SettingsCommand,
  type SettingsData,
  type WebClient,
  type WebCommand,
  type WebFailure,
  type WebFrame,
  type WebState,
  type WebSuccess,
} from "@shared/web-api";

export class WebResultError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = "WebResultError";
    this.code = code;
    this.retryable = retryable;
  }
}

export class WebUnknownResultError extends Error {
  readonly retryable = true;

  constructor(message = "结果未知，请核对后再试。") {
    super(message);
    this.name = "WebUnknownResultError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

function isFailure(value: unknown): value is WebFailure {
  if (!isRecord(value) || value.success !== false) return false;
  return typeof value.code === "string" && isErrorCode(value.code) && typeof value.error === "string" && typeof value.retryable === "boolean";
}

function isSuccess(value: unknown): value is WebSuccess<unknown> {
  return isRecord(value) && value.success === true && "data" in value;
}

function isWebFrame(value: unknown): value is WebFrame {
  if (!isRecord(value) || typeof value.bootId !== "string" || typeof value.seq !== "number") return false;
  if (value.type === "ready") return true;
  if (value.type === "refresh") return typeof value.sessionId === "string";
  if (value.type === "run") return typeof value.sessionId === "string" && isRecord(value.run) && typeof value.run.id === "string";
  return false;
}

function socketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${WEB_API.ws}`;
}

function withQuery(path: string, query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, value);
  }
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

function fileNameFromDisposition(header: string | null, fallback: string): string {
  const star = header?.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i);
  const encoded = star?.[1]?.trim().replace(/^"|"$/g, "");
  if (encoded) {
    try {
      const base = decodeURIComponent(encoded).split(/[/\\]/).pop();
      if (base) return base;
    } catch {
      /* 建议名损坏时用 FileRef.name */
    }
  }
  const plain = header?.match(/filename\s*=\s*"([^"]+)"/i) ?? header?.match(/filename\s*=\s*([^;]+)/i);
  const raw = plain?.[1]?.trim().replace(/^"|"$/g, "");
  const base = raw?.split(/[/\\]/).pop();
  if (base) return base;
  return fallback.split(/[/\\]/).pop() || "download";
}

export function createWebClient(): WebClient {
  let socket: WebSocket | null = null;
  let timer: number | null = null;
  let attempt = 0;
  let stopped = true;
  let generation = 0;
  let onFrame: ((frame: WebFrame) => void) | null = null;
  let onStatus: ((state: "open" | "offline" | "unauthorized") => void) | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function failUnauthorized(): void {
    const notify = onStatus;
    stopped = true;
    clearTimer();
    const current = socket;
    socket = null;
    generation += 1;
    onFrame = null;
    onStatus = null;
    notify?.("unauthorized");
    current?.close();
  }

  function schedule(): void {
    clearTimer();
    const delays = WEB_LIMITS.reconnectDelaysMs;
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? delays[delays.length - 1] ?? 15_000;
    attempt += 1;
    timer = window.setTimeout(() => {
      timer = null;
      openSocket();
    }, delay);
  }

  function openSocket(): void {
    if (stopped) return;
    const gen = generation;
    let ws: WebSocket;
    try {
      ws = new WebSocket(socketUrl());
    } catch {
      if (stopped || gen !== generation) return;
      onStatus?.("offline");
      schedule();
      return;
    }
    socket = ws;
    ws.onmessage = (ev: MessageEvent) => {
      if (stopped || socket !== ws || gen !== generation) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (!isWebFrame(parsed)) return;
      if (parsed.type === "ready") {
        attempt = 0;
        onStatus?.("open");
      }
      onFrame?.(parsed);
    };
    ws.onerror = () => {
      /* onclose 负责重连 */
    };
    ws.onclose = (ev: CloseEvent) => {
      if (socket !== ws) return;
      socket = null;
      if (stopped || gen !== generation) return;
      if (ev.code === 4401) {
        failUnauthorized();
        return;
      }
      onStatus?.("offline");
      schedule();
    };
  }

  function disconnect(): void {
    stopped = true;
    clearTimer();
    const current = socket;
    socket = null;
    generation += 1;
    onFrame = null;
    onStatus = null;
    current?.close();
  }

  async function request<T>(path: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(path, {
        credentials: "same-origin",
        cache: "no-store",
        ...init,
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      throw new WebUnknownResultError();
    }
    if (response.status === 401) failUnauthorized();
    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      if (isAbortError(err)) throw err;
      throw new WebUnknownResultError();
    }
    let body: unknown;
    try {
      body = text ? JSON.parse(text) as unknown : null;
    } catch {
      if (response.status === 401) throw new WebResultError("UNAUTHENTICATED", "登录已失效", false);
      throw new WebUnknownResultError();
    }
    if (isFailure(body)) {
      if (body.code === "UNAUTHENTICATED") failUnauthorized();
      throw new WebResultError(body.code, body.error, body.retryable);
    }
    if (isSuccess(body)) return body.data as T;
    if (response.status === 401) throw new WebResultError("UNAUTHENTICATED", "登录已失效", false);
    throw new WebUnknownResultError();
  }

  return {
    login(token: string): Promise<{ expiresAt: string }> {
      return request(WEB_API.login, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
    },
    logout(): Promise<void> {
      return request(WEB_API.logout, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    },
    state(signal?: AbortSignal): Promise<WebState> {
      return request(WEB_API.state, { method: "GET", signal });
    },
    sessions(before?: string): Promise<SessionPage> {
      return request(withQuery(WEB_API.sessions, { before }), { method: "GET" });
    },
    history(sessionId: string, before: string): Promise<HistoryPage> {
      return request(withQuery(WEB_API.history, { sessionId, before }), { method: "GET" });
    },
    command<C extends WebCommand>(value: C): Promise<CommandData<C>> {
      return request(WEB_API.command, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      });
    },
    settings<C extends SettingsCommand>(value: C): Promise<SettingsData<C>> {
      return request(WEB_API.settings, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      });
    },
    upload(sessionId: string, file: File, signal: AbortSignal): Promise<FileRef> {
      return request(withQuery(WEB_API.files, { sessionId }), {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Pix-Name": encodeURIComponent(file.name),
        },
        body: file,
        signal,
      });
    },
    async download(sessionId: string, file: FileRef, signal: AbortSignal): Promise<void> {
      let response: Response;
      try {
        const url = WEB_API.download
          .replace("{sessionId}", encodeURIComponent(sessionId))
          .replace("{fileId}", encodeURIComponent(file.id));
        response = await fetch(url, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          signal,
        });
      } catch (err) {
        if (isAbortError(err)) throw err;
        throw new WebUnknownResultError();
      }
      const type = response.headers.get("content-type") ?? "";
      if (response.status === 401) failUnauthorized();
      if (!response.ok || /application\/json/i.test(type)) {
        await requestFromResponse(response);
      }
      if (/text\/html/i.test(type)) throw new WebUnknownResultError();
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > WEB_LIMITS.publishBytes) {
        throw new WebResultError("TOO_LARGE", "文件超过可下载大小。", false);
      }
      const blob = await response.blob();
      if (blob.size > WEB_LIMITS.publishBytes) {
        throw new WebResultError("TOO_LARGE", "文件超过可下载大小。", false);
      }
      const name = fileNameFromDisposition(response.headers.get("content-disposition"), file.name);
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    connect(frameListener, statusListener): () => void {
      disconnect();
      stopped = false;
      attempt = 0;
      onFrame = frameListener;
      onStatus = statusListener;
      openSocket();
      return disconnect;
    },
  };

  async function requestFromResponse(response: Response): Promise<never> {
    let text = "";
    try {
      text = await response.text();
    } catch (err) {
      if (isAbortError(err)) throw err;
      throw new WebUnknownResultError();
    }
    let body: unknown;
    try {
      body = text ? JSON.parse(text) as unknown : null;
    } catch {
      throw new WebUnknownResultError();
    }
    if (isFailure(body)) throw new WebResultError(body.code, body.error, body.retryable);
    throw new WebUnknownResultError();
  }
}

export const webClient = createWebClient();
