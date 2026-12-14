/**
 * 运行：node --import tsx --test src/main/__tests__/web-history.test.ts
 */
import assert from "node:assert/strict";
import { closeSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { WEB_LIMITS, type RunView } from "../../shared/web-api.js";
import { WebFault } from "../web-contracts.js";
import {
  SCENE_CHECK_NOTE,
  branchFromEntries,
  capAnswer,
  fileIdsFromEntries,
  firstUserSource,
  loadSessionDocument,
  projectBranch,
  repairModelMessages,
  sessionTitle,
  sliceHistory,
  sliceSessions,
} from "../../agent/history.js";

const root = mkdtempSync(join(tmpdir(), "pix-web-history-"));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function usage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function user(displayText: string, modelText = "拼接后的模型输入"): UserMessage & { displayText: string } {
  return {
    role: "user",
    content: [{ type: "text", text: modelText }],
    displayText,
    timestamp: Date.now(),
  };
}

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop", calls: AssistantMessage["content"] = []): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }, ...calls],
    api: "openai-completions",
    provider: "pix-mock",
    model: "local-echo",
    usage: usage(),
    stopReason,
    timestamp: Date.now(),
  };
}

function toolResult(id: string, fileId: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "publish_file",
    content: [{ type: "text", text: "已保存" }],
    isError: false,
    details: {
      kind: "pix.web.result",
      version: 1,
      file: { id: fileId, name: "稿.docx", kind: "file", size: 4, source: "result" },
    },
    timestamp: Date.now(),
  };
}

function manager(name: string): SessionManager {
  return SessionManager.create(join(root, name, "cwd"), join(root, name, "sessions"));
}

test("孤立起始标记不进入 head，无结束标记的用户消息投影为中断", () => {
  const session = manager("orphan");
  session.appendCustomEntry("pix.web.start", { v: 1, runId: "lonely", base: null, inputs: [] });
  assert.equal(projectBranch(session.getBranch()).head, null);

  session.appendCustomEntry("pix.web.start", {
    v: 1,
    runId: "run-1",
    base: null,
    inputs: [{ id: "up-1", name: "材料.txt", kind: "file", size: 2, source: "upload" }],
  });
  session.appendMessage(user("用户原话"));
  const open = projectBranch(session.getBranch());
  assert.equal(open.head, "run-1");
  assert.equal(open.runs[0].view.phase, "interrupted");
  assert.equal(open.runs[0].view.text, "用户原话");
  assert.equal(open.runs[0].view.text.includes("拼接后的模型输入"), false);
  assert.equal(open.runs[0].base, null);
  assert.equal(open.runs[0].view.endedAt, undefined);

  session.appendCustomEntry("pix.web.end", {
    v: 1,
    runId: "run-1",
    phase: "interrupted",
    failure: { code: "INTERRUPTED", message: "任务已中断。", retryable: true },
  });
  const closed = projectBranch(session.getBranch());
  assert.equal(closed.runs[0].view.phase, "interrupted");
  assert.ok(closed.runs[0].view.endedAt);
});

test("压缩后早期回复和已登记文件仍在，失败重试只保留成功正文", () => {
  const session = manager("compact");
  const start = session.appendCustomEntry("pix.web.start", { v: 1, runId: "run-1", base: null, inputs: [] });
  session.appendMessage(user("第一段原话"));
  session.appendMessage(assistant("早期回答"));
  session.appendMessage(toolResult("call-1", "file-kept"));
  session.appendCustomEntry("pix.web.end", { v: 1, runId: "run-1", phase: "completed" });
  session.appendCompaction("摘要", start, 12);
  session.appendCustomEntry("pix.web.start", { v: 1, runId: "run-2", base: "run-1", inputs: [] });
  session.appendMessage(user("第二段原话"));
  session.appendMessage(assistant("失败草稿", "error"));
  session.appendMessage(assistant("成功正文", "stop"));
  session.appendCustomEntry("pix.web.end", { v: 1, runId: "run-2", phase: "completed" });

  const projected = projectBranch(session.getBranch());
  assert.deepEqual(projected.runs.map((run) => run.view.text), ["第一段原话", "第二段原话"]);
  assert.equal(projected.runs[0].view.answer, "早期回答");
  assert.equal(projected.runs[0].view.results[0].id, "file-kept");
  assert.equal(projected.runs[1].view.answer, "成功正文");
  assert.equal(projected.runs[1].view.answer.includes("失败草稿"), false);
  assert.equal(projected.head, "run-2");

  const reopened = SessionManager.open(session.getSessionFile() ?? "", join(root, "compact", "sessions"));
  const again = projectBranch(reopened.getBranch());
  assert.equal(again.runs[0].view.answer, "早期回答");
  assert.equal(again.runs[1].view.answer, "成功正文");
  assert.equal(again.runs[0].view.results[0].id, "file-kept");
});

test("未配对工具调用保留展示和已登记文件，模型上下文剔除该批次", () => {
  const session = manager("unpaired");
  session.appendCustomEntry("pix.web.start", { v: 1, runId: "run-1", base: null, inputs: [] });
  session.appendMessage(user("请处理"));
  session.appendMessage(assistant("先看", "toolUse", [
    { type: "toolCall", id: "pub", name: "publish_file", arguments: { path: "稿.docx" } },
    { type: "toolCall", id: "bash", name: "bash", arguments: { command: "echo hi" } },
  ]));
  session.appendMessage(toolResult("pub", "delivered"));
  const projected = projectBranch(session.getBranch());
  assert.equal(projected.runs[0].view.answer.includes("先看"), true);
  assert.equal(projected.runs[0].view.results[0].id, "delivered");

  const repaired = repairModelMessages([
    { role: "user", content: "请处理", timestamp: 1 },
    assistant("先看", "toolUse", [
      { type: "toolCall", id: "pub", name: "publish_file", arguments: { path: "稿.docx" } },
      { type: "toolCall", id: "bash", name: "bash", arguments: { command: "echo hi" } },
    ]),
    toolResult("pub", "delivered"),
    assistant("完整", "stop", [{ type: "toolCall", id: "only", name: "publish_file", arguments: {} }]),
    toolResult("only", "other"),
  ]);
  assert.equal(repaired.some((message) => message.role === "assistant" && assistantTextOf(message).includes("先看")), false);
  assert.equal(repaired.some((message) => message.role === "toolResult" && message.toolCallId === "pub"), false);
  assert.equal(repaired.some((message) => message.role === "assistant" && assistantTextOf(message) === "完整"), true);
  assert.equal(repaired.some((message) => message.role === "toolResult" && message.toolCallId === "only"), true);
  assert.equal(repaired.some((message) => message.role === "user" && userContent(message).includes(SCENE_CHECK_NOTE)), true);
  assert.equal(repairModelMessages(repaired), repaired);
});

test("标题取会话名、用户原话或附件名，分页受条数和体积约束", () => {
  assert.equal(sessionTitle("用户起的名字", "一二三四五六七八九十".repeat(4), "附件.docx"), "用户起的名字");
  assert.equal(sessionTitle(undefined, "一二三四五六七八九十".repeat(3), "附件.docx"), "一二三四五六七八九十".repeat(2) + "一二三四五六七八");
  assert.equal(countTitle(sessionTitle(undefined, "一二三四五六七八九十".repeat(3), "附件.docx")), 28);
  assert.equal(sessionTitle(undefined, "  ", "材料.docx"), "材料.docx");
  assert.equal(sessionTitle(undefined, "", undefined), "新对话");

  const session = manager("title");
  session.appendCustomEntry("pix.web.start", {
    v: 1,
    runId: "run-1",
    base: null,
    inputs: [{ id: "up", name: "材料.docx", kind: "file", size: 1, source: "upload" }],
  });
  session.appendMessage(user("", "不要从这里取标题"));
  const source = firstUserSource(session.getBranch());
  assert.equal(sessionTitle(undefined, source?.text, source?.attachmentName), "材料.docx");

  const runs: RunView[] = [];
  for (let index = 0; index < 25; index += 1) {
    runs.push(view(`run-${index}`, index === 24 ? "字".repeat(300_000) : "短"));
  }
  const page = sliceHistory(runs, null);
  assert.ok(page.runs.length >= 1);
  assert.ok(page.runs.length <= WEB_LIMITS.historyPageRuns);
  assert.ok(Buffer.byteLength(JSON.stringify(page.runs)) <= WEB_LIMITS.historyPageBytes || page.runs.length === 1);
  assert.equal(page.runs[page.runs.length - 1].id, "run-24");
  assert.ok(page.before);
  const older = sliceHistory(runs, page.before ?? "");
  assert.equal(older.runs.some((run) => run.id === page.before), false);
  const listed = sliceSessions(
    [
      { id: "a", created: "2020-01-01T00:00:00.000Z", modified: "2020-01-02T00:00:00.000Z", title: "甲" },
      { id: "c", created: "2020-01-01T00:00:00.000Z", modified: "2020-01-02T00:00:00.000Z", title: "丙" },
      { id: "b", created: "2020-01-01T00:00:00.000Z", modified: "2020-01-03T00:00:00.000Z", title: "乙" },
    ],
  );
  assert.deepEqual(listed.sessions.map((row) => row.id), ["b", "c", "a"]);
});

test("损坏或超限的会话文件只报错，字节保持原样", () => {
  const session = manager("guard");
  session.appendMessage(user("留下"));
  const source = session.getSessionFile();
  assert.ok(source);
  const original = readFileSync(source);
  const intact = loadSessionDocument(source);
  assert.equal(intact.entries.length > 0, true);
  assert.deepEqual(readFileSync(source), original);

  const truncated = join(root, "truncated.jsonl");
  writeFileSync(truncated, original.subarray(0, original.length - 1));
  const beforeTruncated = readFileSync(truncated);
  assert.throws(() => loadSessionDocument(truncated), (error: unknown) => error instanceof WebFault && error.code === "STORAGE");
  assert.deepEqual(readFileSync(truncated), beforeTruncated);

  const broken = join(root, "broken.jsonl");
  const brokenBytes = Buffer.concat([original, Buffer.from("{bad\n")]);
  writeFileSync(broken, brokenBytes);
  assert.throws(() => loadSessionDocument(broken), (error: unknown) => error instanceof WebFault && error.code === "STORAGE");
  assert.deepEqual(readFileSync(broken), brokenBytes);

  const newer = join(root, "newer.jsonl");
  const lines = original.toString("utf8").split("\n");
  const header = JSON.parse(lines[0]) as { version: number };
  header.version = 4;
  lines[0] = JSON.stringify(header);
  const newerBytes = Buffer.from(lines.join("\n"));
  writeFileSync(newer, newerBytes);
  assert.throws(() => loadSessionDocument(newer), (error: unknown) => error instanceof WebFault && error.code === "STORAGE");
  assert.deepEqual(readFileSync(newer), newerBytes);

  const huge = join(root, "huge.jsonl");
  const fd = openSync(huge, "w");
  writeSync(fd, Buffer.from("x"), 0, 1, WEB_LIMITS.sessionHardBytes);
  closeSync(fd);
  const hugeSize = statSync(huge).size;
  assert.throws(() => loadSessionDocument(huge), (error: unknown) => error instanceof WebFault && error.code === "STORAGE");
  assert.equal(statSync(huge).size, hugeSize);
  assert.throws(() => branchFromEntries([{ id: "child", parentId: "missing", type: "custom", customType: "x", timestamp: "t" } as SessionEntry]), (error: unknown) => error instanceof WebFault);
});

test("回答超过 128 KiB 时保留前缀并标明截断", () => {
  const text = "字".repeat(80_000);
  const capped = capAnswer(text);
  assert.ok(capped.endsWith("（回复已截断）"));
  assert.ok(Buffer.byteLength(capped) <= WEB_LIMITS.answerUtf8Bytes);
  assert.equal(text.startsWith(capped.slice(0, 12)), true);
  const ids = fileIdsFromEntries(manager("files").getEntries());
  assert.equal(ids.size, 0);
});

function view(id: string, answer: string): RunView {
  return {
    id,
    text: "问",
    inputs: [],
    answer,
    results: [],
    phase: "completed",
    startedAt: "2020-01-01T00:00:00.000Z",
    endedAt: "2020-01-01T00:00:01.000Z",
  };
}

function countTitle(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function assistantTextOf(message: { role: string; content?: { type: string; text?: string }[] }): string {
  if (message.role !== "assistant" || !message.content) return "";
  return message.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}

function userContent(message: { role: string; content?: string | { type: string; text?: string }[] }): string {
  if (message.role !== "user") return "";
  return typeof message.content === "string" ? message.content : "";
}
