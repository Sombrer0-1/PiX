/**
 * Web session bridge tests. Temp agent dir and cwd only; faux responses, no network.
 *
 * Run from pix/:
 * node --import tsx --test src/main/__tests__/web-session.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Type, fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RequestUserInputRequest } from "@earendil-works/pi-coding-agent";
import { WEB_BUILTIN_TOOLS, WebFault, type PreparedInput, type WebSessionOptions } from "../web-contracts.js";
import { createMockProviderHandle, shouldEnableMock } from "../mock-provider.js";
import { SessionBridge } from "../session-bridge.js";
import { writingPrompt } from "../writing-prompt.js";

const root = mkdtempSync(join(tmpdir(), "pix-web-session-"));
const agentDir = join(root, "agent");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousMock = process.env.PIX_MOCK;
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PIX_MOCK;

const registration = registerFauxProvider({
	api: "web-faux",
	provider: "web-faux",
	models: [{ id: "echo", name: "Echo", contextWindow: 8000, maxTokens: 1024, input: ["text"], reasoning: false }],
});

writeFileSync(
	join(agentDir, "models.json"),
	JSON.stringify({
		providers: {
			"web-faux": {
				baseUrl: "http://127.0.0.1:9/v1",
				api: registration.api,
				apiKey: "test-key",
				models: [
					{
						id: "echo",
						name: "Echo",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 8000,
						maxTokens: 1024,
					},
				],
			},
		},
	}),
);
writeFileSync(
	join(agentDir, "settings.json"),
	JSON.stringify({
		enableInstallTelemetry: false,
		defaultProvider: "web-faux",
		defaultModel: "echo",
	}),
);

const publishTool: ToolDefinition = defineTool({
	name: "publish_file",
	label: "publish_file",
	description: "交付已经写完的文件",
	parameters: Type.Object({ path: Type.String() }),
	async execute(_toolCallId: string, params: { path: string }) {
		return {
			content: [{ type: "text", text: `已提供下载 ${params.path}` }],
			details: { path: params.path },
		};
	},
});

after(() => {
	registration.unregister();
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousMock === undefined) delete process.env.PIX_MOCK;
	else process.env.PIX_MOCK = previousMock;
	rmSync(root, { recursive: true, force: true });
});

function webOptions(sessionsDir: string): WebSessionOptions {
	return { sessionsDir, office: "ready", publishTool };
}

function input(text: string): PreparedInput {
	return { text, displayText: text, attachments: [], images: [], inputs: [] };
}

function existsFile(path: string): boolean {
	return existsSync(path);
}

function waitForInput(bridge: SessionBridge): Promise<RequestUserInputRequest> {
	return new Promise((resolve) => {
		const unsubscribe = bridge.onUserInputRequest((request) => {
			unsubscribe();
			resolve(request);
		});
	});
}

async function startBridge(name: string): Promise<{ bridge: SessionBridge; cwd: string; sessionsDir: string }> {
	const cwd = join(root, name);
	const sessionsDir = join(cwd, "sessions");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	const bridge = new SessionBridge({ web: webOptions(sessionsDir) });
	await bridge.start(cwd);
	return { bridge, cwd, sessionsDir };
}

describe("web session", { concurrency: 1 }, () => {
	test("empty auth does not enable mock, and PIX_MOCK=1 does not become the default model", () => {
		assert.equal(shouldEnableMock(), false);
		const disabled = createMockProviderHandle();
		assert.equal(disabled.enabled, false);
		assert.equal(disabled.registration, null);

		process.env.PIX_MOCK = "1";
		const enabled = createMockProviderHandle();
		try {
			assert.equal(enabled.enabled, true);
			const prefs = new SessionBridge({ web: webOptions(join(root, "mock-sessions")) }).readWebPreferences();
			assert.equal(prefs.defaultProvider, null);
			assert.equal(prefs.defaultModel, null);
			assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8").includes("pix-mock"), false);
			assert.equal(readFileSync(join(agentDir, "models.json"), "utf8").includes("pix-mock"), false);
		} finally {
			enabled.registration?.unregister();
			delete process.env.PIX_MOCK;
		}
	});

	test("writing prompt states the office rules and the real platform", () => {
		const ready = writingPrompt("ready");
		assert.match(ready, /中文/);
		assert.match(ready, /数据/);
		assert.match(ready, /追问/);
		assert.match(ready, /副本/);
		assert.match(ready, /原位/);
		assert.match(ready, new RegExp(process.platform));
		assert.match(ready, /publish_file/);
		assert.match(ready, /64 MiB/);
		assert.match(ready, /2,000/);
		assert.match(ready, /宏/);
		assert.match(ready, /字符样式/);
		assert.match(ready, /页数/);
		const unavailable = writingPrompt("unavailable");
		assert.match(unavailable, /不能做文档排版/);
		assert.match(unavailable, /聊天/);
		assert.doesNotMatch(unavailable, /64 MiB/);
	});

	test("web session tools, commands, approval, abort, and double close", async () => {
		const { bridge, cwd } = await startBridge("run");
		const outsideDir = join(root, "outside");
		mkdirSync(outsideDir, { recursive: true });
		try {
			const names = bridge.currentSession().getActiveToolNames().slice().sort();
			console.log("active tools:", names.join(","));
			assert.equal(bridge.currentSession().agent.toolExecution, "sequential");
			for (const name of WEB_BUILTIN_TOOLS) {
				assert.equal(names.includes(name), true, `missing ${name}`);
			}
			for (const extra of ["submit_user_plan", "update_plan_step", "todo_write", "run_background"]) {
				assert.equal(names.includes(extra), false, `unexpected ${extra}`);
			}
			assert.equal(bridge.currentSession().sessionManager.getAcp(), false);

			let beforeRuns = 0;
			registration.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "node -e \"process.stdout.write('pix-ok')\"" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("命令结束"),
			]);
			await bridge.promptWeb(input("运行命令"), new AbortController().signal, () => {
				beforeRuns += 1;
			});
			assert.equal(beforeRuns, 1);
			assert.match(JSON.stringify(bridge.currentSession().messages), /pix-ok/);
			console.log("residual processes after command:", bridge.currentSession().backgroundTaskRegistry.getRunning().length);

			const approvedPath = join(outsideDir, "approved.txt");
			const approved = waitForInput(bridge);
			const approveRun = bridge.promptWeb(input("写到目录外"), new AbortController().signal, () => {
				registration.setResponses([
					fauxAssistantMessage([fauxToolCall("write", { path: approvedPath, content: "approved-body" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("写入完成"),
				]);
			});
			const approveRequest = await approved;
			assert.equal(approveRequest.purpose, "tool_approval");
			assert.equal(bridge.getActiveUserInputRequest()?.purpose, "tool_approval");
			assert.equal(bridge.respondUserInput({ id: approveRequest.id, answers: { approval: "以后都允许" } }), false);
			assert.equal(bridge.respondUserInput({ id: approveRequest.id, answers: { approval: "允许执行" } }), true);
			await approveRun;
			assert.equal(readFileSync(approvedPath, "utf8"), "approved-body");

			const deniedPath = join(outsideDir, "denied.txt");
			const denied = waitForInput(bridge);
			const denyRun = bridge.promptWeb(input("再写一次"), new AbortController().signal, () => {
				registration.setResponses([
					fauxAssistantMessage([fauxToolCall("write", { path: deniedPath, content: "nope" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("已拒绝"),
				]);
			});
			const denyRequest = await denied;
			assert.equal(bridge.respondUserInput({ id: denyRequest.id, answers: { approval: "拒绝" } }), true);
			await denyRun;
			assert.equal(existsFile(deniedPath), false);

			const abortedPath = join(outsideDir, "aborted.txt");
			const abortController = new AbortController();
			const aborted = waitForInput(bridge);
			const abortRun = bridge.promptWeb(input("等待时中止"), abortController.signal, () => {
				registration.setResponses([
					fauxAssistantMessage([fauxToolCall("write", { path: abortedPath, content: "late" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("不应执行"),
				]);
			});
			const abortRequest = await aborted;
			assert.equal(abortRequest.purpose, "tool_approval");
			const sessionId = bridge.currentSession().sessionId;
			await assert.rejects(() => bridge.openWebSession(null), (error: unknown) => {
				assert.ok(error instanceof WebFault);
				assert.equal(error.code, "BUSY");
				return true;
			});
			assert.equal(bridge.currentSession().sessionId, sessionId);
			assert.equal(bridge.getSessionsState().sessions.length, 0);
			abortController.abort();
			await Promise.race([
				abortRun.catch(() => undefined),
				new Promise((_, reject) => setTimeout(() => reject(new Error("abort did not settle")), 20_000)),
			]);
			assert.equal(existsFile(abortedPath), false);
			const residual = bridge.currentSession().backgroundTaskRegistry.getRunning().length;
			console.log("residual processes after cancel:", residual);
			assert.equal(residual, 0);
		} finally {
			await bridge.dispose();
			await bridge.dispose();
		}
	});

	test("invalid session file does not replace the current session", async () => {
		const { bridge, cwd, sessionsDir } = await startBridge("switch");
		try {
			const currentId = bridge.currentSession().sessionId;
			const badId = "bad-version-session";
			writeFileSync(
				join(sessionsDir, "bad.jsonl"),
				`${JSON.stringify({
					type: "session",
					version: 99,
					id: badId,
					timestamp: new Date().toISOString(),
					cwd,
				})}\n`,
			);
			await assert.rejects(() => bridge.openWebSession(badId), (error: unknown) => {
				assert.ok(error instanceof WebFault);
				assert.equal(error.code, "BAD_FILE");
				return true;
			});
			assert.equal(bridge.currentSession().sessionId, currentId);

			const broken = join(sessionsDir, "partial.jsonl");
			const source = JSON.stringify({
				type: "session", version: 3, id: "partial", timestamp: new Date().toISOString(), cwd,
			}) + "\n{\"type\":\"message\"";
			writeFileSync(broken, source);
			await assert.rejects(() => bridge.openWebSession("partial"), (error: unknown) =>
				error instanceof WebFault && error.code === "BAD_FILE");
			assert.equal(readFileSync(broken, "utf8"), source);
			assert.equal(bridge.currentSession().sessionId, currentId);

			const external = join(root, "external.jsonl");
			writeFileSync(
				external,
				`${JSON.stringify({
					type: "session",
					version: 3,
					id: "linked-session",
					timestamp: new Date().toISOString(),
					cwd,
				})}\n`,
			);
			symlinkSync(external, join(sessionsDir, "linked.jsonl"));
			await assert.rejects(() => bridge.openWebSession("linked-session"), (error: unknown) => {
				assert.ok(error instanceof WebFault);
				assert.equal(error.code, "BAD_FILE");
				return true;
			});
			assert.equal(bridge.currentSession().sessionId, currentId);

			await bridge.openWebSession(null);
			assert.notEqual(bridge.currentSession().sessionId, currentId);
			assert.equal(bridge.currentSession().sessionManager.getAcp(), false);
		} finally {
			await bridge.dispose();
			await bridge.dispose();
		}
	});

	test("beforeRun throws before a new model call, and an aborted signal does not call it", async () => {
		const { bridge } = await startBridge("preflight");
		try {
			registration.setResponses([fauxAssistantMessage("should-not-run")]);
			const before = registration.getPendingResponseCount();
			await assert.rejects(() =>
				bridge.promptWeb(input("不要开始"), new AbortController().signal, () => {
					throw new Error("before-run-failed");
				}),
			);
			assert.equal(registration.getPendingResponseCount(), before);
			const controller = new AbortController();
			controller.abort();
			let called = false;
			await assert.rejects(
				() =>
					bridge.promptWeb(input("已取消"), controller.signal, () => {
						called = true;
					}),
				(error: unknown) => error instanceof WebFault && error.code === "INTERRUPTED",
			);
			assert.equal(called, false);
			assert.throws(() => new SessionBridge().currentSession(), (error: unknown) => {
				assert.ok(error instanceof WebFault);
				assert.equal(error.code, "UNAVAILABLE");
				return true;
			});
		} finally {
			await bridge.dispose();
		}
	});

	test("the demo session only offers the local model, even when another provider is available", async () => {
		const cwd = join(root, "demo");
		const sessionsDir = join(cwd, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		process.env.PIX_MOCK = "1";
		const demo = createMockProviderHandle();
		assert.ok(demo.extensionFactory);
		const bridge = new SessionBridge({
			web: webOptions(sessionsDir),
			mockExtensionFactory: demo.extensionFactory,
			mockModel: { provider: "pix-mock", modelId: "local-echo" },
		});
		try {
			await bridge.start(cwd);
			assert.deepEqual(bridge.getAvailableModels().map((item) => item.id), ["local-echo"]);
			await assert.rejects(() => bridge.setModel("web-faux", "echo"), (error: unknown) =>
				error instanceof WebFault && error.code === "BAD_CONFIG");
			assert.equal(bridge.currentSession().model?.provider, "pix-mock");
		} finally {
			await bridge.dispose();
			demo.registration?.unregister();
			delete process.env.PIX_MOCK;
		}
	});
});
