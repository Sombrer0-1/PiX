/**
 * 传输层：真实回环端口 0、假 WebHost。
 * 运行：node --import tsx --test src/main/__tests__/web-transport.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, mock, test } from "node:test";
import { WebSocket } from "ws";
import { WEB_LIMITS, type WebCommand, type WebFrame, type WebState } from "../../shared/web-api.js";
import { startHttpTransport } from "../http-server.js";
import { WebFault, type HttpTransport, type WebConfig, type WebHost } from "../web-contracts.js";

const ORIGIN = "http://127.0.0.1:5173";
const HOST = "127.0.0.1:5173";

const STATE: WebState = {
  bootId: "boot-1",
  seq: 1,
  runs: [],
  before: null,
  session: {
    sessionId: "S",
    thinkingLevel: "off",
    executionMode: "approval",
    modelReady: false,
    head: null,
  },
  pending: null,
  office: "unavailable",
  mock: true,
};

interface Fake extends WebHost {
  calls: string[];
  cursorValue: { bootId: string; seq: number };
  replayed: boolean;
  emitOnSubscribe: boolean;
  faults: { state?: unknown; settings?: unknown; download?: unknown };
  uploads: { sessionId: string; name: string; bytes: Buffer; signal: AbortSignal }[];
  commands: WebCommand[];
  publish(frame: Exclude<WebFrame, { type: "ready" }>): void;
}

function createFake(): Fake {
  const listeners = new Set<(frame: Exclude<WebFrame, { type: "ready" }>) => void>();
  const fake: Fake = {
    calls: [],
    cursorValue: { bootId: "boot-1", seq: 7 },
    replayed: false,
    emitOnSubscribe: false,
    faults: {},
    uploads: [],
    commands: [],
    cursor() {
      fake.calls.push("cursor");
      return { bootId: fake.cursorValue.bootId, seq: fake.cursorValue.seq };
    },
    subscribe(listener) {
      fake.calls.push("subscribe");
      listeners.add(listener);
      if (fake.emitOnSubscribe) {
        listener({
          type: "refresh",
          bootId: fake.cursorValue.bootId,
          seq: fake.cursorValue.seq + 1,
          sessionId: "S",
        });
      }
      return () => {
        listeners.delete(listener);
        fake.calls.push("unsubscribe");
      };
    },
    publish(frame) {
      for (const listener of listeners) listener(frame);
    },
    async state() {
      fake.calls.push("state");
      if (fake.faults.state) throw fake.faults.state;
      return STATE;
    },
    async sessions(before) {
      fake.calls.push("sessions");
      return { sessions: [], before: before ?? null };
    },
    async history(sessionId, before) {
      fake.calls.push("history");
      assert.equal(sessionId, "S");
      assert.equal(before, "H");
      return { runs: [], before: null };
    },
    async command(command) {
      fake.calls.push("command");
      fake.commands.push(command);
      if (command.type === "prompt") {
        return { sessionId: command.sessionId, runId: command.requestId, replayed: fake.replayed };
      }
      if (command.type === "abort") return { phase: "cancelled" as const };
      if (command.type === "respond_user_input") return null;
      return STATE;
    },
    async settings(command) {
      fake.calls.push("settings");
      if (fake.faults.settings) throw fake.faults.settings;
      if (command.type === "set_api_key" || command.type === "remove_auth") return null;
      if (command.type === "set_custom_providers") return { sessionActive: false };
      if (command.type === "get_auth_status") return {};
      if (command.type === "get_available_models" || command.type === "fetch_provider_models") return { models: [] };
      if (command.type === "get_custom_providers") return { providers: {} };
      if (command.type === "set_model" || command.type === "set_thinking_level") return STATE.session;
      return {
        defaultProvider: null,
        defaultModel: null,
        defaultThinkingLevel: "off" as const,
        defaultAcp: false,
        takeHerEyes: { enabled: false },
        executionMode: "approval" as const,
        compactEnabled: true,
        retryEnabled: true,
        autoResizeImages: false,
        blockImages: false,
        enabledModels: null,
        transport: "auto" as const,
      };
    },
    async upload(sessionId, name, body, signal) {
      fake.calls.push("upload");
      const chunks: Buffer[] = [];
      for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      fake.uploads.push({ sessionId, name, bytes, signal });
      return { id: "F", name, kind: "file" as const, size: bytes.length, source: "upload" as const };
    },
    async download(sessionId, fileId) {
      fake.calls.push("download");
      assert.equal(sessionId, "S");
      if (fileId === "missing" || fake.faults.download) {
        throw fake.faults.download ?? new WebFault("NOT_FOUND", "找不到文件。");
      }
      const payload = Buffer.from("docx-bytes");
      return {
        file: { id: fileId, name: "发言稿.docx", kind: "file" as const, size: payload.length, source: "result" as const },
        body: Readable.from([payload]),
      };
    },
    async close() {
      fake.calls.push("close");
    },
  };
  return fake;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  raw: Buffer;
  json: unknown;
}

function ask(port: number, method: string, path: string, headers: Record<string, string>, body?: Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path,
        headers: { Host: HOST, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let json: unknown;
          const type = res.headers["content-type"];
          if (typeof type === "string" && type.includes("json") && raw.length > 0) {
            json = JSON.parse(raw.toString("utf8")) as unknown;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, json });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failure(value: unknown): { code: string; error: string } {
  assert.ok(isRecord(value));
  assert.equal(value.success, false);
  assert.equal(typeof value.code, "string");
  assert.equal(typeof value.error, "string");
  assert.equal(typeof value.retryable, "boolean");
  assert.deepEqual(Object.keys(value).sort(), ["code", "error", "retryable", "success"]);
  return { code: String(value.code), error: String(value.error) };
}

function assertClean(raw: Buffer, secrets: readonly string[]): void {
  const text = raw.toString("utf8");
  for (const secret of secrets) {
    if (secret.length >= 4) assert.equal(text.includes(secret), false);
  }
  assert.equal(text.includes("http-server.ts"), false);
  assert.equal(/\bat\s+\S+:\d+/.test(text), false);
}

function jsonHeaders(origin: string | null, cookie?: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (origin) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function cookieLine(headers: IncomingHttpHeaders): string {
  const raw = headers["set-cookie"];
  assert.ok(Array.isArray(raw));
  const line = raw[0];
  assert.equal(typeof line, "string");
  return line;
}

function cookiePair(line: string): string {
  const pair = line.split(";", 1)[0]?.trim();
  assert.ok(pair && pair.startsWith("pix_session="));
  return pair;
}

function assertCookie(line: string, secure: boolean): void {
  const parts = line.split(";").map((part) => part.trim());
  assert.match(parts[0] ?? "", /^pix_session=/);
  assert.ok(parts.includes("HttpOnly"));
  assert.ok(parts.includes("SameSite=Strict"));
  assert.ok(parts.includes("Path=/"));
  assert.equal(parts.some((part) => part.toLowerCase().startsWith("domain=")), false);
  assert.equal(parts.includes("Secure"), secure);
}

interface Ctx {
  transport: HttpTransport;
  fake: Fake;
  port: number;
  token: string;
}

async function withServer(
  run: (ctx: Ctx) => Promise<void>,
  extra: Partial<WebConfig> = {},
): Promise<void> {
  const access = extra.token ?? randomBytes(32).toString("base64url");
  const fake = createFake();
  const transport = await startHttpTransport({
    config: {
      host: "127.0.0.1",
      port: 0,
      origin: extra.origin ?? ORIGIN,
      token: access,
      cwd: tmpdir(),
      agentDir: tmpdir(),
      mock: false,
      rendererDist: extra.rendererDist,
    },
    service: fake,
  });
  try {
    await run({ transport, fake, port: transport.port, token: access });
  } finally {
    await transport.close();
  }
}

async function login(port: number, access: string, origin = ORIGIN): Promise<string> {
  const res = await ask(
    port,
    "POST",
    "/api/login",
    jsonHeaders(origin),
    Buffer.from(JSON.stringify({ token: access })),
  );
  assert.equal(res.status, 200);
  assert.ok(isRecord(res.json) && res.json.success === true);
  const line = cookieLine(res.headers);
  assertCookie(line, origin.startsWith("https:"));
  assert.match(line, /Max-Age=604800/);
  return cookiePair(line);
}

function openWs(port: number, cookie?: string, autoPong = true): WebSocket {
  const headers: Record<string, string> = { Host: HOST, Origin: ORIGIN };
  if (cookie) headers.Cookie = cookie;
  return new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers, autoPong });
}

function upgradeStatus(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => reject(new Error("opened")));
    ws.on("error", () => undefined);
  });
}

function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      reject(new Error(`upgrade ${res.statusCode ?? 0}`));
    });
    ws.once("error", (err) => reject(err));
  });
}

function textOf(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

describe("web transport", { concurrency: false }, () => {
  test("health 无登录，未登录不能读状态", async () => {
    await withServer(async ({ port, fake }) => {
      const health = await ask(port, "GET", "/api/health", { "X-Forwarded-Host": "evil.example" });
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true });
      assert.equal(health.headers["access-control-allow-origin"], undefined);
      assert.equal(health.headers["cache-control"], "no-store");
      assert.equal(health.headers["x-content-type-options"], "nosniff");
      assert.match(String(health.headers["content-security-policy"]), /frame-ancestors 'none'/);
      const denied = await ask(port, "GET", "/api/state", {});
      assert.equal(denied.status, 401);
      assert.equal(failure(denied.json).code, "UNAUTHENTICATED");
      const wrongMethod = await ask(port, "POST", "/api/state", jsonHeaders(ORIGIN), Buffer.from("{}"));
      assert.equal(wrongMethod.status, 405);
      assert.equal(failure(wrongMethod.json).code, "METHOD");
      assert.deepEqual(fake.calls, []);
    });
  });

  test("伪造或缺失 Origin 与 Host 不进入业务", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const cookie = await login(port, access);
      const missing = await ask(
        port,
        "POST",
        "/api/command",
        { "Content-Type": "application/json", Cookie: cookie },
        Buffer.from(JSON.stringify({ type: "new_session", sessionId: "S" })),
      );
      assert.equal(missing.status, 403);
      assert.equal(failure(missing.json).code, "ORIGIN");
      const forged = await ask(
        port,
        "GET",
        "/api/state",
        { Origin: "http://evil.example", Cookie: cookie },
      );
      assert.equal(forged.status, 403);
      assert.equal(failure(forged.json).code, "ORIGIN");
      const host = await ask(port, "GET", "/api/health", { Host: "evil.example" });
      assert.equal(host.status, 403);
      const healthOrigin = await ask(port, "GET", "/api/health", { Origin: "https://evil.example" });
      assert.equal(healthOrigin.status, 403);
      const forgedWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Host: HOST, Origin: "http://evil.example", Cookie: cookie },
      });
      assert.equal(await upgradeStatus(forgedWs), 403);
      const dropped = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Host: HOST, Cookie: cookie },
      });
      assert.equal(await upgradeStatus(dropped), 403);
      assert.deepEqual(fake.calls, []);
    });
  });

  test("登录 Cookie、错误口令不回显", async () => {
    await withServer(async ({ port, token: access }) => {
      const wrong = randomBytes(32).toString("base64url");
      const denied = await ask(
        port,
        "POST",
        "/api/login",
        jsonHeaders(ORIGIN),
        Buffer.from(JSON.stringify({ token: wrong })),
      );
      assert.equal(denied.status, 401);
      assert.equal(failure(denied.json).code, "UNAUTHENTICATED");
      assert.equal(denied.headers["set-cookie"], undefined);
      assertClean(denied.raw, [access, wrong]);
      const cookie = await login(port, access);
      const state = await ask(port, "GET", "/api/state", { Cookie: cookie });
      assert.equal(state.status, 200);
      assert.ok(isRecord(state.json) && state.json.success === true);
      assert.deepEqual(state.json.data, STATE);
    });
  });

  test("HTTPS 入口的 Cookie 带 Secure", async () => {
    await withServer(async ({ port, token: access }) => {
      const res = await ask(
        port,
        "POST",
        "/api/login",
        jsonHeaders("https://127.0.0.1:5173"),
        Buffer.from(JSON.stringify({ token: access })),
      );
      assert.equal(res.status, 200);
      assertCookie(cookieLine(res.headers), true);
    }, { origin: "https://127.0.0.1:5173" });
  });

  test("连续失败 5 次后限速", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      for (let i = 0; i < 4; i += 1) {
        const wrong = randomBytes(32).toString("base64url");
        const res = await ask(
          port,
          "POST",
          "/api/login",
          jsonHeaders(ORIGIN),
          Buffer.from(JSON.stringify({ token: wrong })),
        );
        assert.equal(res.status, 401);
        assertClean(res.raw, [access, wrong]);
      }
      const fifth = await ask(
        port,
        "POST",
        "/api/login",
        jsonHeaders(ORIGIN),
        Buffer.from(JSON.stringify({ token: randomBytes(32).toString("base64url") })),
      );
      assert.equal(fifth.status, 429);
      assert.equal(failure(fifth.json).code, "RATE_LIMIT");
      assert.equal(fifth.headers["retry-after"], "60");
      const locked = await ask(
        port,
        "POST",
        "/api/login",
        jsonHeaders(ORIGIN),
        Buffer.from(JSON.stringify({ token: access })),
      );
      assert.equal(locked.status, 429);
      assert.equal(failure(locked.json).code, "RATE_LIMIT");
      assert.ok(Number(locked.headers["retry-after"]) <= 60);
      assertClean(locked.raw, [access]);
      assert.deepEqual(fake.calls, []);
    });
  });

  test("WebSocket 认证失败不升级", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const absent = openWs(port);
      assert.equal(await upgradeStatus(absent), 401);
      const forged = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Host: HOST, Origin: "http://evil.example", Cookie: "pix_session=nope" },
      });
      assert.equal(await upgradeStatus(forged), 403);
      const cookie = await login(port, access);
      const bad = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Host: HOST, Origin: ORIGIN, Cookie: "pix_session=not-a-ticket" },
      });
      assert.equal(await upgradeStatus(bad), 401);
      assert.equal(cookie.startsWith("pix_session="), true);
      assert.deepEqual(fake.calls, []);
    });
  });

  test("ready 使用当前 cursor，之后的帧才送达，上行被拒绝", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      fake.emitOnSubscribe = true;
      const cookie = await login(port, access);
      const ws = openWs(port, cookie);
      const frames: unknown[] = [];
      ws.on("message", (data) => {
        frames.push(JSON.parse(textOf(data)) as unknown);
      });
      await opened(ws);
      const closed = once(ws, "close");
      for (let i = 0; i < 20 && frames.length < 2; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      fake.publish({ type: "refresh", bootId: "boot-1", seq: 9, sessionId: "S" });
      for (let i = 0; i < 20 && frames.length < 3; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(frames[0], { type: "ready", bootId: "boot-1", seq: 7 });
      assert.deepEqual(frames[1], { type: "refresh", bootId: "boot-1", seq: 8, sessionId: "S" });
      assert.deepEqual(frames[2], { type: "refresh", bootId: "boot-1", seq: 9, sessionId: "S" });
      assert.equal(fake.cursorValue.seq, 7);
      ws.send("please-run");
      const [code] = await closed;
      assert.equal(code, 1008);
      assert.equal(fake.calls.includes("command"), false);
      assert.deepEqual(fake.calls.slice(0, 2), ["cursor", "subscribe"]);
    });
  });

  test("票据过期后拒绝请求并关闭连接", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const started = Date.now();
      const cookie = await login(port, access);
      const ws = openWs(port, cookie);
      await opened(ws);
      const closed = once(ws, "close");
      const original = Date.now;
      Date.now = () => started + WEB_LIMITS.sessionMaxAgeMs + 60_000;
      try {
        const res = await ask(port, "GET", "/api/state", { Cookie: cookie });
        assert.equal(res.status, 401);
        assert.equal(failure(res.json).code, "UNAUTHENTICATED");
        assert.equal(fake.calls.includes("state"), false);
        const [code] = await closed;
        assert.equal(code, 4401);
      } finally {
        Date.now = original;
      }
    });
  });

  test("二进制上传不整包进业务前的内存副本", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const cookie = await login(port, access);
      const name = "笔记 1.txt";
      const bytes = Buffer.from([0, 255, 10, 0, 1, 0x80]);
      const res = await ask(
        port,
        "POST",
        "/api/files?sessionId=S",
        {
          Origin: ORIGIN,
          Cookie: cookie,
          "Content-Type": "application/octet-stream",
          "X-Pix-Name": encodeURIComponent(name),
        },
        bytes,
      );
      assert.equal(res.status, 201);
      assert.deepEqual(res.json, {
        success: true,
        data: { id: "F", name, kind: "file", size: bytes.length, source: "upload" },
      });
      assert.equal(fake.uploads.length, 1);
      const saved = fake.uploads[0];
      assert.ok(saved);
      assert.equal(saved.sessionId, "S");
      assert.equal(saved.name, name);
      assert.deepEqual(saved.bytes, bytes);
      assert.equal(saved.signal.aborted, false);
      const blocked = await ask(
        port,
        "POST",
        "/api/files?sessionId=S",
        {
          Cookie: cookie,
          "Content-Type": "application/octet-stream",
          "X-Pix-Name": encodeURIComponent(name),
        },
        bytes,
      );
      assert.equal(blocked.status, 403);
      assert.equal(fake.uploads.length, 1);
    });
  });

  test("JSON 超限、提供商配置上限与契约外字段", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const cookie = await login(port, access);
      const oversized = Buffer.concat([
        Buffer.from('{"type":"new_session","sessionId":"S","pad":"'),
        Buffer.alloc(WEB_LIMITS.jsonBytes, 0x61),
        Buffer.from('"}'),
      ]);
      const limited = await ask(port, "POST", "/api/command", jsonHeaders(ORIGIN, cookie), oversized);
      assert.equal(limited.status, 413);
      assert.equal(failure(limited.json).code, "TOO_LARGE");
      const extra = await ask(
        port,
        "POST",
        "/api/command",
        jsonHeaders(ORIGIN, cookie),
        Buffer.from(JSON.stringify({ type: "new_session", sessionId: "S", channel: "ipc", args: [], images: [] })),
      );
      assert.equal(extra.status, 400);
      assert.equal(failure(extra.json).code, "INVALID");
      const pad = "b".repeat(70 * 1024);
      const provider = await ask(
        port,
        "POST",
        "/api/settings",
        jsonHeaders(ORIGIN, cookie),
        Buffer.from(JSON.stringify({
          type: "set_custom_providers",
          providers: { local: { baseUrl: `http://127.0.0.1/${pad}` } },
        })),
      );
      assert.equal(provider.status, 200);
      assert.equal(fake.calls.filter((name) => name === "settings").length, 1);
      const huge = Buffer.concat([
        Buffer.from('{"type":"set_custom_providers","providers":{"local":{"baseUrl":"'),
        Buffer.alloc(WEB_LIMITS.providerConfigBytes, 0x63),
        Buffer.from('"}},"channel":"x"}'),
      ]);
      const tooBig = await ask(port, "POST", "/api/settings", jsonHeaders(ORIGIN, cookie), huge);
      assert.equal(tooBig.status, 413);
      assert.equal(fake.calls.includes("command"), false);
      assert.equal(fake.calls.filter((name) => name === "settings").length, 1);
    });
  });

  test("下载、注销可重复，注销后不能再下载", async () => {
    const root = await mkdtemp(join(tmpdir(), "pix-dl-"));
    await writeFile(join(root, "index.html"), "<!doctype html><title>home</title>");
    try {
      await withServer(async ({ port, fake, token: access }) => {
        const cookie = await login(port, access);
        const ws = openWs(port, cookie);
        await opened(ws);
        const closed = once(ws, "close");
        const ok = await ask(port, "GET", "/api/files/S/F1", { Cookie: cookie });
        assert.equal(ok.status, 200);
        assert.equal(ok.headers["content-type"], "application/octet-stream");
        assert.equal(ok.headers["cache-control"], "no-store");
        assert.equal(ok.headers["x-content-type-options"], "nosniff");
        assert.match(String(ok.headers["content-disposition"]), /attachment;/);
        assert.match(String(ok.headers["content-disposition"]), /filename\*=UTF-8''/);
        assert.equal(ok.raw.toString("utf8"), "docx-bytes");
        const missing = await ask(port, "GET", "/api/files/S/missing", { Cookie: cookie });
        assert.equal(missing.status, 404);
        assert.equal(failure(missing.json).code, "NOT_FOUND");
        assert.equal(String(missing.headers["content-type"]).includes("json"), true);
        assert.equal(missing.raw.includes("<title>home</title>"), false);
        const out = await ask(
          port,
          "POST",
          "/api/logout",
          jsonHeaders(ORIGIN, cookie),
          Buffer.from("{}"),
        );
        assert.equal(out.status, 200);
        assert.deepEqual(out.json, { success: true, data: null });
        assert.match(cookieLine(out.headers), /Max-Age=0/);
        const [code] = await closed;
        assert.equal(code, 4401);
        const again = await ask(
          port,
          "POST",
          "/api/logout",
          jsonHeaders(ORIGIN, cookie),
          Buffer.from("{}"),
        );
        assert.equal(again.status, 200);
        assert.deepEqual(again.json, { success: true, data: null });
        const downloads = fake.calls.filter((name) => name === "download").length;
        const denied = await ask(port, "GET", "/api/files/S/F1", { Cookie: cookie });
        assert.equal(denied.status, 401);
        assert.equal(failure(denied.json).code, "UNAUTHENTICATED");
        assert.equal(fake.calls.filter((name) => name === "download").length, downloads);
        assert.equal(String(denied.headers["content-type"]).includes("json"), true);
        assert.equal(denied.raw.includes("<title>home</title>"), false);
      }, { rendererDist: root });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("旧接口和未知路由返回 404", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const cookie = await login(port, access);
      const ipc = await ask(
        port,
        "POST",
        "/api/ipc",
        jsonHeaders(ORIGIN, cookie),
        Buffer.from(JSON.stringify({ channel: "pix:shell", args: ["rm", "-rf"] })),
      );
      const upload = await ask(port, "POST", "/api/upload", jsonHeaders(ORIGIN, cookie), Buffer.from("file"));
      const unknown = await ask(port, "GET", "/api/nope", { Cookie: cookie });
      assert.equal(ipc.status, 404);
      assert.equal(upload.status, 404);
      assert.equal(unknown.status, 404);
      assert.equal(failure(ipc.json).code, "NOT_FOUND");
      assert.equal(failure(unknown.json).code, "NOT_FOUND");
      assert.equal(fake.calls.includes("command"), false);
      assert.equal(fake.calls.includes("upload"), false);
    });
  });

  test("静态深链接、未知资源和越界链接", async () => {
    const root = await mkdtemp(join(tmpdir(), "pix-static-"));
    const outside = await mkdtemp(join(tmpdir(), "pix-outside-"));
    await writeFile(join(root, "index.html"), "<!doctype html><title>home</title>");
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "assets", "app.js"), "console.log(1)");
    await writeFile(join(outside, "secret.txt"), "SECRET-OUTSIDE");
    await symlink(outside, join(root, "linked"), "junction");
    try {
      await withServer(async ({ port }) => {
        const home = await ask(port, "GET", "/", {});
        const workspace = await ask(port, "GET", "/workspace", {});
        const settings = await ask(port, "GET", "/settings", {});
        const script = await ask(port, "GET", "/assets/app.js", {});
        const missing = await ask(port, "GET", "/no-such-page", {});
        const escape = await ask(port, "GET", "/linked/secret.txt", {});
        const encoded = await ask(port, "GET", "/%2e%2e%2fsecret.txt", {});
        const api = await ask(port, "GET", "/api/not-real", {});
        assert.equal(home.status, 200);
        assert.equal(home.raw.toString("utf8").includes("<title>home</title>"), true);
        assert.equal(home.headers["cache-control"], "no-cache");
        assert.equal(workspace.raw.toString("utf8"), home.raw.toString("utf8"));
        assert.equal(settings.raw.toString("utf8"), home.raw.toString("utf8"));
        assert.equal(script.status, 200);
        assert.equal(script.raw.toString("utf8"), "console.log(1)");
        assert.equal(missing.status, 404);
        assert.equal(missing.raw.includes("<title>home</title>"), false);
        assert.equal(escape.status, 404);
        assert.equal(escape.raw.includes("SECRET-OUTSIDE"), false);
        assert.equal(encoded.status, 404);
        assert.equal(encoded.raw.includes("SECRET-OUTSIDE"), false);
        assert.equal(api.status, 404);
        assert.equal(String(api.headers["content-type"]).includes("json"), true);
        assert.equal(api.raw.includes("<title>home</title>"), false);
      }, { rendererDist: root });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("心跳保持连接，下一周期未 pong 则终止", { timeout: 15_000 }, async () => {
    const realSetTimeout = setTimeout;
    mock.timers.enable({ apis: ["setInterval"] });
    const access = randomBytes(32).toString("base64url");
    const fake = createFake();
    let transport: HttpTransport | undefined;
    try {
      transport = await startHttpTransport({
        config: {
          host: "127.0.0.1",
          port: 0,
          origin: ORIGIN,
          token: access,
          cwd: tmpdir(),
          agentDir: tmpdir(),
          mock: false,
        },
        service: fake,
      });
      const cookie = await login(transport.port, access);
      const ws = openWs(transport.port, cookie, true);
      let pings = 0;
      ws.on("ping", () => {
        pings += 1;
      });
      await opened(ws);
      mock.timers.tick(WEB_LIMITS.pingMs);
      await new Promise((resolve) => realSetTimeout(resolve, 200));
      assert.equal(pings, 1);
      assert.equal(ws.readyState, WebSocket.OPEN);
      mock.timers.tick(WEB_LIMITS.pingMs);
      await new Promise((resolve) => realSetTimeout(resolve, 200));
      assert.ok(pings >= 2);
      assert.equal(ws.readyState, WebSocket.OPEN);
      const done = once(ws, "close");
      ws.close();
      await done;

      const quiet = openWs(transport.port, cookie, false);
      await opened(quiet);
      const ended = once(quiet, "close");
      mock.timers.tick(WEB_LIMITS.pingMs);
      await new Promise((resolve) => realSetTimeout(resolve, 100));
      mock.timers.tick(WEB_LIMITS.pingMs);
      const closed = await Promise.race([
        ended.then(() => true),
        new Promise<boolean>((resolve) => realSetTimeout(() => resolve(false), 2000)),
      ]);
      assert.equal(closed, true);
      assert.notEqual(quiet.readyState, WebSocket.OPEN);
    } finally {
      mock.timers.reset();
      if (transport) await transport.close();
    }
  });

  test("多次启停返回真实端口，close 可重复", async () => {
    const first = createFake();
    const second = createFake();
    const config = (access: string): WebConfig => ({
      host: "127.0.0.1",
      port: 0,
      origin: ORIGIN,
      token: access,
      cwd: tmpdir(),
      agentDir: tmpdir(),
      mock: false,
    });
    const a = await startHttpTransport({ config: config(randomBytes(32).toString("base64url")), service: first });
    const b = await startHttpTransport({ config: config(randomBytes(32).toString("base64url")), service: second });
    try {
      assert.notEqual(a.port, 0);
      assert.notEqual(b.port, 0);
      assert.notEqual(a.port, b.port);
      assert.equal(a.host, "127.0.0.1");
      assert.equal(a.url, `http://127.0.0.1:${a.port}`);
      const health = await ask(b.port, "GET", "/api/health", {});
      assert.equal(health.status, 200);
      await a.close();
      await a.close();
      await assert.rejects(() => ask(a.port, "GET", "/api/health", {}));
    } finally {
      await b.close();
      await b.close();
    }
    const c = await startHttpTransport({ config: config(randomBytes(32).toString("base64url")), service: createFake() });
    assert.notEqual(c.port, 0);
    await c.close();
    assert.equal(first.calls.includes("close"), false);
    assert.equal(second.calls.includes("close"), false);
  });

  test("令牌或非回环 HTTP 入口无法启动", async () => {
    const fake = createFake();
    const base: WebConfig = {
      host: "127.0.0.1",
      port: 0,
      origin: ORIGIN,
      token: randomBytes(32).toString("base64url"),
      cwd: tmpdir(),
      agentDir: tmpdir(),
      mock: false,
    };
    await assert.rejects(
      () => startHttpTransport({ config: { ...base, token: "not-a-token-SECRETVALUE" }, service: fake }),
      (err: unknown) => {
        assert.ok(err instanceof WebFault);
        assert.equal(err.message.includes("SECRETVALUE"), false);
        return true;
      },
    );
    await assert.rejects(
      () => startHttpTransport({ config: { ...base, origin: "http://example.com" }, service: fake }),
      (err: unknown) => err instanceof WebFault,
    );
    assert.deepEqual(fake.calls, []);
  });

  test("错误正文不泄露口令、密钥和堆栈", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const cookie = await login(port, access);
      const apiKey = "sk-test-secret-value";
      fake.faults.state = new Error(`boom ${access}\n    at boom (E:\\secret\\http-server.ts:1:1)`);
      const state = await ask(port, "GET", "/api/state", { Cookie: cookie });
      assert.equal(state.status, 500);
      assert.equal(failure(state.json).error, "请求无法完成。");
      assertClean(state.raw, [access, apiKey]);
      fake.faults.settings = new WebFault("STORAGE", `保存失败 ${apiKey}`);
      const settings = await ask(
        port,
        "POST",
        "/api/settings",
        jsonHeaders(ORIGIN, cookie),
        Buffer.from(JSON.stringify({ type: "set_api_key", provider: "openai", key: apiKey })),
      );
      assert.equal(settings.status, 500);
      assert.equal(failure(settings.json).code, "STORAGE");
      assertClean(settings.raw, [access, apiKey]);
    });
  });

  test("prompt 首次 202，重放 200", async () => {
    await withServer(async ({ port, fake, token: access }) => {
      const cookie = await login(port, access);
      const body = Buffer.from(JSON.stringify({
        type: "prompt",
        sessionId: "S",
        requestId: "R",
        base: null,
        message: "整理一页",
        fileIds: ["F"],
      }));
      const created = await ask(port, "POST", "/api/command", jsonHeaders(ORIGIN, cookie), body);
      assert.equal(created.status, 202);
      assert.deepEqual(created.json, {
        success: true,
        data: { sessionId: "S", runId: "R", replayed: false },
      });
      fake.replayed = true;
      const replayed = await ask(port, "POST", "/api/command", jsonHeaders(ORIGIN, cookie), body);
      assert.equal(replayed.status, 200);
      assert.ok(isRecord(replayed.json) && isRecord(replayed.json.data) && replayed.json.data.replayed === true);
      const named = await ask(
        port,
        "POST",
        "/api/command",
        jsonHeaders(ORIGIN, cookie),
        Buffer.from(JSON.stringify({ type: "set_session_name", sessionId: "S", name: "发言" })),
      );
      assert.equal(named.status, 200);
      assert.equal(fake.commands.length, 3);
    });
  });
});
