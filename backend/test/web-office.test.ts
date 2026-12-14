/**
 * 需要本机 python、python-docx 和 python-pptx。缺库时只确认 office 为 unavailable。
 *
 * node --import tsx --test test/web-office.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import { startPixBackend } from "../src/main/index.js";
import type { WebState } from "../src/shared/web-api.js";

const root = mkdtempSync(join(tmpdir(), "pix-office-"));
const agentDir = join(root, "agent");
const cwd = join(root, "work");
const gui = join(root, "gui");
const token = randomBytes(32).toString("base64url");
const previous = {
  agent: process.env.PI_CODING_AGENT_DIR,
  app: process.env.APPDATA,
  xdg: process.env.XDG_CONFIG_HOME,
  mock: process.env.PIX_MOCK,
};
const registration = registerFauxProvider({
  api: "office-faux",
  provider: "office-faux",
  models: [{ id: "tool", name: "Tool", contextWindow: 200_000, maxTokens: 2048, input: ["text"], reasoning: false }],
});

const script = String.raw`
import sys
from docx import Document
from pptx import Presentation
from pptx.util import Inches
mode = sys.argv[1]
if mode == "create":
    doc = Document()
    doc.add_paragraph("原文段落")
    doc.save("source.docx")
    prs = Presentation()
    first = prs.slides.add_slide(prs.slide_layouts[0])
    first.shapes.title.text = "第一页"
    first.shapes.add_picture("dot.png", Inches(1), Inches(1))
    second = prs.slides.add_slide(prs.slide_layouts[1])
    second.shapes.title.text = "旧标题"
    second.placeholders[1].text = "保留正文"
    prs.save("source.pptx")
elif mode == "edit":
    doc = Document("source.docx")
    doc.paragraphs[0].text = "改后段落"
    doc.save("edited.docx")
    prs = Presentation("source.pptx")
    prs.slides[1].shapes.title.text = "新标题"
    prs.save("edited.pptx")
elif mode == "check":
    doc = Document(sys.argv[2])
    assert doc.paragraphs[0].text == sys.argv[3], doc.paragraphs[0].text
    prs = Presentation(sys.argv[4])
    assert len(prs.slides) == 2
    assert prs.slides[0].shapes.title.text == "第一页"
    assert prs.slides[1].shapes.title.text == sys.argv[5]
    assert prs.slides[1].placeholders[1].text == "保留正文"
    pictures = [shape for shape in prs.slides[0].shapes if shape.shape_type is not None and shape.shape_type == 13]
    assert pictures, "missing picture"
    print("ok")
`;

function pythonReady(): boolean {
  const result = spawnSync("python", ["-c", "import docx, pptx"], { windowsHide: true });
  return result.status === 0;
}

function runPython(args: string[]): string {
  const result = spawnSync("python", args, { cwd, windowsHide: true, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

after(() => {
  registration.unregister();
  if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous.agent;
  if (previous.app === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = previous.app;
  if (previous.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous.xdg;
  if (previous.mock === undefined) delete process.env.PIX_MOCK;
  else process.env.PIX_MOCK = previous.mock;
  rmSync(root, { recursive: true, force: true });
});

test("office documents roundtrip or report the missing libraries", async () => {
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(gui, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.APPDATA = gui;
  process.env.XDG_CONFIG_HOME = gui;
  delete process.env.PIX_MOCK;
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    enableInstallTelemetry: false,
    defaultProvider: "office-faux",
    defaultModel: "tool",
  }));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "office-faux": {
        baseUrl: "http://127.0.0.1:9/v1",
        api: registration.api,
        apiKey: "test-key",
        models: [{ id: "tool", name: "Tool", input: ["text"], contextWindow: 200_000, maxTokens: 2048 }],
      },
    },
  }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "office-faux": { type: "api_key", key: "test-key" } }));

  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const value = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(value));
    });
  });
  const origin = `http://127.0.0.1:${port}`;
  const backend = await startPixBackend({
    config: { host: "127.0.0.1", port, origin, token, cwd, agentDir, mock: false },
  });
  try {
    const response = await fetch(`${origin}/api/login`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const cookie = /pix_session=([^;]+)/.exec(response.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(cookie);
    const headers = { cookie: `pix_session=${cookie}`, origin };
    const stateResponse = await fetch(`${origin}/api/state`, { headers });
    const state = await stateResponse.json() as { data: WebState };
    if (!pythonReady() || state.data.office !== "ready") {
      console.log("BLOCKED: python-docx 或 python-pptx 不可用，未执行文档往返。");
      assert.equal(state.data.office, "unavailable");
      const empty = await fetch(`${origin}/api/files/${state.data.session.sessionId}/missing`, { headers });
      assert.equal(empty.status, 404);
      return;
    }

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    writeFileSync(join(cwd, "dot.png"), png);
    writeFileSync(join(cwd, "office_tool.py"), script);
    runPython(["office_tool.py", "create"]);
    const originalDoc = readFileSync(join(cwd, "source.docx"));
    const originalPpt = readFileSync(join(cwd, "source.pptx"));

    registration.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "python office_tool.py edit" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("publish_file", { path: "edited.docx" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("publish_file", { path: "edited.pptx" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("两份文稿已交付"),
    ]);
    const sessionId = state.data.session.sessionId;
    const requestId = randomUUID();
    const sent = await fetch(`${origin}/api/command`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        type: "prompt",
        sessionId,
        requestId,
        base: state.data.session.head,
        message: "修改文稿并交付",
        fileIds: [],
      }),
    });
    assert.equal(sent.status, 202, await sent.text());
    let done: WebState | undefined;
    for (let i = 0; i < 40; i += 1) {
      const current = await fetch(`${origin}/api/state`, { headers });
      const body = await current.json() as { data: WebState };
      const run = body.data.runs.find((item) => item.id === requestId);
      if (run && (run.phase === "completed" || run.phase === "failed")) {
        done = body.data;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const run = done?.runs.find((item) => item.id === requestId);
    assert.equal(run?.phase, "completed", JSON.stringify(run));
    assert.equal(run?.results.length, 2);
    for (const file of run?.results ?? []) {
      const downloaded = await fetch(`${origin}/api/files/${sessionId}/${file.id}`, { headers });
      assert.equal(downloaded.status, 200);
      const name = file.name.endsWith(".pptx") ? "downloaded.pptx" : "downloaded.docx";
      writeFileSync(join(cwd, name), Buffer.from(await downloaded.arrayBuffer()));
    }
    runPython(["office_tool.py", "check", "downloaded.docx", "改后段落", "downloaded.pptx", "新标题"]);
    runPython(["office_tool.py", "check", "source.docx", "原文段落", "source.pptx", "旧标题"]);
    assert.deepEqual(readFileSync(join(cwd, "source.docx")), originalDoc);
    assert.deepEqual(readFileSync(join(cwd, "source.pptx")), originalPpt);
  } finally {
    await backend.dispose();
  }
});
