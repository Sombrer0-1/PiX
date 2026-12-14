import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentCore, AgentEvent, Outcome } from "../../agent/port.js";
import type { RunView, WebFrame } from "../../shared/protocol.js";
import { createWebHost } from "../../service/web-host.js";

test("service accepts a plain agent port, replays a durable receipt and resolves cancellation", async () => {
  const sessionId = "writing";
  const view: RunView = {
    id: "one", text: "整理材料", inputs: [], results: [], answer: "", phase: "running", startedAt: new Date().toISOString(),
  };
  const events: WebFrame[] = [];
  const commits: Outcome[] = [];
  let calls = 0;
  let late: ((event: AgentEvent) => void) | undefined;
  const core: AgentCore = {
    status: () => ({ sessionId, modelReady: true, executionMode: "approval", thinkingLevel: "off" }),
    usage: () => undefined,
    sessions: async () => ({ sessions: [], before: null }),
    open: async () => assert.fail("cannot switch while active"),
    rename: () => assert.fail("unexpected rename"),
    recover: () => ({ runs: [], head: null }),
    checkWritable: () => {},
    history: (_before, live) => ({ runs: live ? [{ ...view, ...live }] : [], before: null }),
    phaseOf: () => undefined,
    file: () => null,
    references: async () => new Set(),
    async execute(request, signal, emit) {
      calls++;
      assert.equal(request.input.displayText, view.text);
      late = emit;
      emit({ type: "accepted", view });
      emit({ type: "answer", text: "第一段" });
      emit({ type: "question", request: { id: "q", questions: [{ id: "tone", header: "语气", question: "怎么写？" }] } });
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { phase: "completed" };
    },
    finish: (_id, result) => { commits.push(result); },
    abort: async () => {},
    respond: (input) => input.id === "q" && input.answers.tone === "正式",
    markShuttingDown: () => {},
    close: async () => {},
  };
  const host = createWebHost({
    core, mock: false, office: "unavailable",
    files: {
      prepare: async (_id, text) => ({ text, displayText: text, inputs: [], attachments: [], images: [] }),
      receive: async () => assert.fail("unexpected upload"),
      publish: async () => assert.fail("unexpected publish"),
      open: async () => assert.fail("unexpected file"),
      sweep: async () => {},
      close: async () => {},
    },
    settings: { call: async () => assert.fail("unexpected settings") },
  });
  const unsubscribe = host.subscribe((event) => events.push(event));
  try {
    const request = { type: "prompt" as const, sessionId, requestId: view.id, base: null, message: view.text, fileIds: [] };
    assert.equal((await host.command(request)).replayed, false);
    assert.equal((await host.command(request)).replayed, true);
    assert.equal(calls, 1);
    assert.equal((await host.state()).pending?.id, "q");
    await assert.rejects(host.command({ type: "new_session", sessionId }), { code: "BUSY" });
    await host.command({
      type: "respond_user_input", sessionId, runId: view.id, response: { id: "q", answers: { tone: "正式" } },
    });
    assert.equal((await host.state()).pending, null);
    await host.command({ type: "abort", sessionId, runId: view.id });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(commits, [{ phase: "cancelled" }]);
    const snapshot = await host.state();
    assert.equal(snapshot.runs[0]?.phase, "cancelled");
    assert.equal(snapshot.runs[0]?.answer, "第一段");
    assert.equal(events.length, snapshot.seq);
    late?.({ type: "answer", text: "迟到" });
    assert.deepEqual(await host.state(), snapshot);
  } finally {
    unsubscribe();
    await host.close();
  }
});
