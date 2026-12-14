/**
 * 真实后端、假模型、回环端口。不访问真实模型和家目录。
 *
 * node --import tsx --test src/main/__tests__/web-e2e.test.ts
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import WebSocket from "ws";
import { startPixBackend } from "../index.js";
import type { PixBackend } from "../web-contracts.js";
import type { FileRef, WebSession, WebState } from "../../shared/web-api.js";

const root = mkdtempSync(join(tmpdir(), "pix-web-e2e-"));
const agentDir = join(root, "agent");
const cwd = join(root, "work");
const gui = join(root, "gui");
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousApp = process.env.APPDATA;
const previousXdg = process.env.XDG_CONFIG_HOME;
const previousMock = process.env.PIX_MOCK;
const token = randomBytes(32).toString("base64url");
const registration = registerFauxProvider({
  api: "e2e-faux",
  provider: "e2e-faux",
  models: [
    { id: "tool", name: "Tool", contextWindow: 200_000, maxTokens: 2048, input: ["text"], reasoning: false },
    { id: "reason", name: "Reason", contextWindow: 128_000, maxTokens: 2048, input: ["text"], reasoning: true },
  ],
});

function listenPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function boot(): Promise<{ backend: PixBackend; origin: string }> {
  const port = await listenPort();
  const origin = `http://127.0.0.1:${port}`;
  const backend = await startPixBackend({
    config: {
      host: "127.0.0.1",
      port,
      origin,
      token,
      cwd,
      agentDir,
      mock: false,
    },
  });
  return { backend, origin };
}

async function login(origin: string): Promise<string> {
  const response = await fetch(`${origin}/api/login`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const body = await response.json() as { success: boolean };
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const value = /pix_session=([^;]+)/.exec(setCookie)?.[1];
  assert.ok(value);
  return value;
}

async function api(origin: string, cookie: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cookie", `pix_session=${cookie}`);
  if (init.method === "POST" || init.method === "PUT") headers.set("origin", origin);
  return fetch(`${origin}${path}`, { ...init, headers });
}

async function stateOf(origin: string, cookie: string): Promise<WebState> {
  const response = await api(origin, cookie, "/api/state");
  const body = await response.json() as { success: boolean; data: WebState };
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  return body.data;
}

async function waitDone(origin: string, cookie: string, runId: string): Promise<WebState> {
  let last = await stateOf(origin, cookie);
  for (let i = 0; i < 40; i += 1) {
    const run = last.runs.find((item) => item.id === runId);
    if (run && (run.phase === "completed" || run.phase === "failed" || run.phase === "cancelled" || run.phase === "interrupted")) {
      return last;
    }
    if (last.pending && last.runs.some((item) => item.id === runId && item.phase === "waiting_input")) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
    last = await stateOf(origin, cookie);
  }
  throw new Error(`run ${runId} did not finish: ${JSON.stringify(last.runs.map((run) => run.phase))}`);
}

after(() => {
  registration.unregister();
  if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgent;
  if (previousApp === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = previousApp;
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  if (previousMock === undefined) delete process.env.PIX_MOCK;
  else process.env.PIX_MOCK = previousMock;
  rmSync(root, { recursive: true, force: true });
});

test("login, file roundtrip, replay, switch, and restart", async () => {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.APPDATA = gui;
  process.env.XDG_CONFIG_HOME = gui;
  delete process.env.PIX_MOCK;
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(gui, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    enableInstallTelemetry: false,
    defaultProvider: "e2e-faux",
    defaultModel: "tool",
    executionMode: "approval",
  }));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "e2e-faux": {
        baseUrl: "http://127.0.0.1:9/v1",
        api: registration.api,
        apiKey: "test-key",
        models: [
          { id: "tool", name: "Tool", contextWindow: 200_000, maxTokens: 2048, input: ["text"], reasoning: false },
          { id: "reason", name: "Reason", contextWindow: 128_000, maxTokens: 2048, input: ["text"], reasoning: true },
        ],
      },
    },
  }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "e2e-faux": { type: "api_key", key: "test-key" } }));

  const marker = "hello-web-e2e";
  const first = await boot();
  try {
    const cookie = await login(first.origin);
    const opened = await stateOf(first.origin, cookie);
    assert.equal(opened.mock, false);
    const sessionId = opened.session.sessionId;

    const uploaded = await api(first.origin, cookie, `/api/files?sessionId=${sessionId}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-pix-name": encodeURIComponent("材料.txt") },
      body: Buffer.from("会议记录"),
    });
    const uploadBody = await uploaded.json() as { success: boolean; data: FileRef };
    assert.equal(uploaded.status, 201);
    assert.equal(uploadBody.data.name, "材料.txt");

    const requestId = randomUUID();
    const payload = {
      type: "prompt",
      sessionId,
      requestId,
      base: opened.session.head,
      message: "根据材料写一个说明",
      fileIds: [uploadBody.data.id],
    };
    registration.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", {
        command: "node -e \"require('fs').writeFileSync('note.txt','hello-web-e2e')\"",
      })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("publish_file", { path: "note.txt" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("文件已交付"),
    ]);
    const sent = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(sent.status, 202);
    const done = await waitDone(first.origin, cookie, requestId);
    const run = done.runs.find((item) => item.id === requestId);
    assert.equal(run?.phase, "completed", JSON.stringify(run));
    assert.equal(run?.results.length, 1, JSON.stringify(run));
    const file = run?.results[0];
    assert.ok(file);

    const again = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "prompt",
        sessionId,
        requestId,
        base: opened.session.head,
        message: "根据材料写一个说明",
        fileIds: [uploadBody.data.id],
      }),
    });
    const replay = await again.json() as { success: boolean; data: { replayed: boolean } };
    assert.equal(again.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(readFileSync(join(cwd, "note.txt"), "utf8"), marker);

    const downloaded = await api(first.origin, cookie, `/api/files/${sessionId}/${file.id}`);
    assert.equal(downloaded.status, 200);
    assert.equal(Buffer.from(await downloaded.arrayBuffer()).toString("utf8"), marker);

    for (const change of [
      { type: "set_model", provider: "e2e-faux", modelId: "reason" },
      { type: "set_thinking_level", level: "high" },
    ]) {
      const changed = await api(first.origin, cookie, "/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...change, sessionId }),
      });
      assert.equal(changed.status, 200);
      const { data } = await changed.json() as { data: WebSession };
      assert.equal(data.sessionId, sessionId);
      assert.equal(data.head, requestId);
      assert.equal(data.model?.id, "reason");
      if (change.type === "set_thinking_level") assert.equal(data.thinkingLevel, "high");
    }
    const changedState = await stateOf(first.origin, cookie);
    assert.equal(changedState.session.thinkingLevel, "high");
    assert.equal(changedState.usage?.contextUsage?.contextWindow, 128_000);
    assert.ok(changedState.usage && !("sessionFile" in changedState.usage));
    assert.equal(changedState.runs[0]?.results[0]?.id, file.id);

    registration.setResponses([
      fauxAssistantMessage([fauxToolCall("request_user_input", {
        questions: [{ id: "tone", header: "语气", question: "用哪种语气？", options: [{ label: "正式" }, { label: "简短" }] }],
      })], { stopReason: "toolUse" }),
      fauxAssistantMessage("已改成正式语气"),
    ]);
    const followId = randomUUID();
    const follow = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "prompt",
        sessionId,
        requestId: followId,
        base: requestId,
        message: "改得更正式",
        fileIds: [],
      }),
    });
    assert.equal(follow.status, 202);
    const waiting = await waitDone(first.origin, cookie, followId);
    assert.equal(waiting.pending?.questions[0]?.id, "tone");
    const answered = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "respond_user_input",
        sessionId,
        runId: followId,
        response: { id: waiting.pending?.id, answers: { tone: "正式" } },
      }),
    });
    assert.equal(answered.status, 200);
    const followed = await waitDone(first.origin, cookie, followId);
    assert.equal(followed.session.sessionId, sessionId);
    assert.equal(followed.session.model?.id, "reason");
    assert.equal(followed.session.thinkingLevel, "high");
    assert.equal(followed.runs.length, 2);
    assert.equal(followed.runs.find((item) => item.id === followId)?.phase, "completed");
    assert.match(followed.runs.find((item) => item.id === followId)?.answer ?? "", /正式/);

    const ws = new WebSocket(first.origin.replace("http", "ws") + "/ws", {
      headers: { origin: first.origin, cookie: `pix_session=${cookie}` },
    });
    const ready = await new Promise<string>((resolve, reject) => {
      ws.once("message", (data) => resolve(String(data)));
      ws.once("error", reject);
    });
    assert.match(ready, /"type":"ready"/);
    ws.close();
    const afterDrop = await stateOf(first.origin, cookie);
    assert.equal(afterDrop.runs.find((item) => item.id === followId)?.phase, "completed");

    const created = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "new_session", sessionId }),
    });
    const createdBody = await created.json() as { success: boolean; data: WebState };
    assert.equal(created.status, 200);
    const nextId = createdBody.data.session.sessionId;
    assert.notEqual(nextId, sessionId);
    const switched = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "switch_session", sessionId: nextId, targetId: sessionId }),
    });
    const switchedBody = await switched.json() as { success: boolean; data: WebState };
    assert.equal(switched.status, 200);
    assert.equal(switchedBody.data.session.sessionId, sessionId);
    const preferences = await api(first.origin, cookie, "/api/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "save_preferences", sessionId, changes: { defaultAcp: true } }),
    });
    assert.equal(preferences.status, 200);
    const empty = await api(first.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "new_session", sessionId }),
    });
    assert.equal(empty.status, 200);
    assert.equal((await stateOf(first.origin, cookie)).session.acp?.enabled, true);
  } finally {
    await first.backend.dispose();
  }

  const second = await boot();
  try {
    const cookie = await login(second.origin);
    const restored = await stateOf(second.origin, cookie);
    assert.equal(restored.runs.some((item) => item.answer.includes("正式")), true);
    assert.notEqual(restored.session.acp?.enabled, true);
    const empty = await api(second.origin, cookie, "/api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "new_session", sessionId: restored.session.sessionId }),
    });
    assert.equal(empty.status, 200);
    assert.equal((await stateOf(second.origin, cookie)).session.acp?.enabled, true);
    const anonymous = await fetch(`${second.origin}/api/state`);
    assert.equal(anonymous.status, 401);
  } finally {
    await second.backend.dispose();
    await second.backend.dispose();
  }
});
