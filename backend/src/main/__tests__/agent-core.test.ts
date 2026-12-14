import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPiAgent } from "../../agent/pi-agent.js";
import type { AgentEvent, AgentRequest } from "../../agent/port.js";
import { OperationFault } from "../../shared/fault.js";
import { createMockProviderHandle, MOCK_MODEL_ID, MOCK_PROVIDER } from "../mock-provider.js";
import { createPublishFileTool } from "../publish-file.js";
import { SessionBridge } from "../session-bridge.js";

test("AgentCore runs, persists and reopens a conversation without a web host", async () => {
  const root = mkdtempSync(join(tmpdir(), "pix-agent-port-"));
  const cwd = join(root, "work");
  const agentDir = join(root, "profile");
  const sessionsDir = join(agentDir, "sessions");
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldMock = process.env.PIX_MOCK;
  mkdirSync(cwd);
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enableInstallTelemetry: false }));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PIX_MOCK = "1";
  const mock = createMockProviderHandle();
  assert.ok(mock.extensionFactory);
  const bridge = new SessionBridge({
    mockExtensionFactory: mock.extensionFactory,
    mockModel: { provider: MOCK_PROVIDER, modelId: MOCK_MODEL_ID },
    web: {
      sessionsDir, office: "unavailable",
      publishTool: createPublishFileTool({ publish: async () => assert.fail("unexpected file") }),
    },
  });
  const core = createPiAgent(bridge, cwd);
  try {
    await bridge.start(cwd);
    assert.equal(core.recover().head, null);
    const sessionId = core.status().sessionId;
    const request: AgentRequest = {
      sessionId, runId: "first", base: null,
      input: { text: "一封家书", displayText: "一封家书", inputs: [], attachments: [], images: [] },
    };
    const events: AgentEvent[] = [];
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(core.execute(request, abort.signal, (event) => events.push(event)), { name: "AbortError" });
    assert.equal(events.length, 0);
    assert.equal(core.recover().head, null);
    const running = core.execute(request, new AbortController().signal, (event) => {
      if (event.type === "accepted") {
        assert.equal(core.history(null, event.view).runs[0]?.id, "first");
      }
      events.push(event);
    });
    await assert.rejects(core.open(null), (error: unknown) => error instanceof OperationFault && error.code === "BUSY");
    const outcome = await running;
    assert.equal(outcome.phase, "completed");
    assert.equal(events.filter((event) => event.type === "accepted").length, 1);
    assert.ok(events.some((event) => event.type === "answer" && event.text.includes("一封家书")));
    core.finish("first", outcome);
    core.finish("first", outcome);
    core.rename("家书");
    await core.open(null);
    assert.notEqual(core.status().sessionId, sessionId);
    await core.open(sessionId);
    const restored = core.recover();
    assert.equal(restored.runs.length, 1);
    assert.equal(restored.head, "first");
    assert.equal(restored.runs[0]?.view.phase, "completed");
    assert.equal(core.status().sessionName, "家书");
  } finally {
    await core.close();
    mock.registration?.unregister();
    if (oldMock === undefined) delete process.env.PIX_MOCK;
    else process.env.PIX_MOCK = oldMock;
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    rmSync(root, { recursive: true, force: true });
  }
});
