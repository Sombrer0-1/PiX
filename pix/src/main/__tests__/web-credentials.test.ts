/**
 * Web credential and preference persistence. Temp agent dir only.
 *
 * Run from pix/:
 * node --import tsx --test src/main/__tests__/web-credentials.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SENTINEL } from "../../shared/custom-providers.js";
import { WebFault, type WebSessionOptions } from "../web-contracts.js";
import { SessionBridge } from "../session-bridge.js";

const root = mkdtempSync(join(tmpdir(), "pix-web-credentials-"));
const agentDir = join(root, "agent");
const projectDir = join(root, "project");
const sessionsDir = join(root, "sessions");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
mkdirSync(agentDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });
mkdirSync(sessionsDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

const SECRET_KEY = "sk-disk-secret";
const SECRET_HEADER = "override-header-secret";
const PROVIDER_HEADER = "provider-header-secret";
const MODEL_HEADER = "model-header-secret";

const modelsPath = join(agentDir, "models.json");
const authPath = join(agentDir, "auth.json");
const settingsPath = join(agentDir, "settings.json");

writeFileSync(settingsPath, JSON.stringify({ enableInstallTelemetry: false, defaultProvider: "relay", defaultModel: "m1" }));
writeFileSync(
	modelsPath,
	JSON.stringify({
		providers: {
			relay: {
				baseUrl: "https://relay.example.com/v1",
				api: "openai-completions",
				apiKey: SECRET_KEY,
				headers: { Authorization: PROVIDER_HEADER },
				models: [{ id: "m1", name: "M1", headers: { "x-model": MODEL_HEADER } }],
				modelOverrides: {
					m1: { headers: { Authorization: SECRET_HEADER }, editorHidden: "keep-me" },
				},
			},
		},
		untouched: true,
	}),
);

const publishTool: ToolDefinition = defineTool({
	name: "publish_file",
	label: "publish_file",
	description: "交付文件",
	parameters: Type.Object({ path: Type.String() }),
	async execute() {
		return { content: [{ type: "text", text: "已提供下载" }], details: {} };
	},
});

const web: WebSessionOptions = { sessionsDir, office: "unavailable", publishTool };

after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function diskProviders(): {
	providers: {
		relay: {
			apiKey?: string;
			headers?: Record<string, string>;
			models?: Array<{ headers?: Record<string, string> }>;
			modelOverrides?: Record<string, { headers?: Record<string, string>; editorHidden?: string }>;
		};
	};
} {
	return JSON.parse(readFileSync(modelsPath, "utf8")) as ReturnType<typeof diskProviders>;
}

describe("web credentials", { concurrency: 1 }, () => {
	test("masked headers do not leak and the same id keeps hidden fields", () => {
		const bridge = new SessionBridge({ web });
		const view = bridge.getCustomProviders().providers.relay;
		const serialized = JSON.stringify(view);
		assert.equal(view?.apiKey, SENTINEL);
		assert.equal(view?.headers?.Authorization, SENTINEL);
		assert.equal(view?.models?.[0]?.headers?.["x-model"], SENTINEL);
		assert.equal(view?.modelOverrides?.m1?.headers?.Authorization, SENTINEL);
		assert.equal(view?.modelOverrides?.m1?.editorHidden, "keep-me");
		assert.equal(serialized.includes(SECRET_KEY), false);
		assert.equal(serialized.includes(SECRET_HEADER), false);
		assert.equal(serialized.includes(PROVIDER_HEADER), false);
		assert.equal(serialized.includes(MODEL_HEADER), false);

		const saved = bridge.setCustomProviders({
			relay: {
				...view,
				apiKey: SENTINEL,
				headers: { Authorization: SENTINEL },
				models: [{ id: "m1", name: "M1", headers: { "x-model": SENTINEL } }],
				modelOverrides: { m1: { headers: { Authorization: SENTINEL } } },
			},
		});
		assert.equal(saved.success, true);
		const disk = diskProviders().providers.relay;
		assert.equal(disk.apiKey, SECRET_KEY);
		assert.equal(disk.headers?.Authorization, PROVIDER_HEADER);
		assert.equal(disk.models?.[0]?.headers?.["x-model"], MODEL_HEADER);
		assert.equal(disk.modelOverrides?.m1?.headers?.Authorization, SECRET_HEADER);
		assert.equal(disk.modelOverrides?.m1?.editorHidden, "keep-me");
	});

	test("a new bridge rereads the stored key and still masks override headers", async () => {
		const bridge = new SessionBridge({ web });
		bridge.setApiKey("openai", "sk-restart-key");
		const captured: string[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const headers = (init?.headers as Record<string, string> | undefined) ?? {};
			captured.push(headers.authorization ?? "");
			return new Response(JSON.stringify({ data: [{ id: "remote" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof globalThis.fetch;
		try {
			const again = new SessionBridge({ web });
			const masked = JSON.stringify(again.getCustomProviders());
			assert.equal(masked.includes(SECRET_HEADER), false);
			assert.equal(masked.includes(SECRET_KEY), false);
			const result = await again.fetchProviderModels({
				baseUrl: "https://api.openai.com/v1",
				api: "openai-completions",
				providerName: "openai",
			});
			assert.equal(result.success, true);
			assert.equal(captured[0], "Bearer sk-restart-key");
			const changed = await again.fetchProviderModels({
				baseUrl: "https://relay.example.com/v1",
				api: "openai-completions",
				providerName: "openai",
			});
			assert.equal(changed.success, false);
			assert.equal(captured.length, 1, "内置提供商的密钥只可用于内置地址");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("malformed configuration never includes file contents in the settings response", async () => {
		const original = readFileSync(modelsPath);
		const bridge = new SessionBridge({ web });
		try {
			writeFileSync(modelsPath, "secret-token");
			const read = bridge.getCustomProviders();
			assert.match(read.schemaError ?? "", /解析失败/);
			const write = bridge.setCustomProviders({});
			assert.equal(write.success, false);
			const probe = await bridge.fetchProviderModels({
				baseUrl: "https://relay.example.com/v1",
				api: "openai-completions",
				providerName: "relay",
			});
			assert.equal(probe.success, false);
			assert.doesNotMatch(JSON.stringify({ read, write, probe }), /secret-token/);
			assert.equal(readFileSync(modelsPath, "utf8"), "secret-token");
		} finally {
			writeFileSync(modelsPath, original);
		}
	});

	test("a failed auth or models write is not reported as success", () => {
		writeFileSync(authPath, "{");
		const bridge = new SessionBridge({ web });
		assert.throws(
			() => bridge.setApiKey("openai", "sk-should-not-save"),
			(error: unknown) => {
				assert.ok(error instanceof WebFault);
				assert.equal(error.code, "STORAGE");
				return true;
			},
		);
		assert.equal(readFileSync(authPath, "utf8").includes("sk-should-not-save"), false);

		rmSync(modelsPath);
		mkdirSync(modelsPath);
		const written = bridge.setCustomProviders({
			relay: { baseUrl: "https://relay.example.com/v1", api: "openai-completions", apiKey: "sk-should-not-save" },
		});
		assert.equal(written.success, false);
		assert.equal(existsSync(join(modelsPath, "providers")), false);
	});

	test("a failed settings write is not reported as success", async () => {
		rmSync(modelsPath, { recursive: true, force: true });
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					relay: {
						baseUrl: "https://relay.example.com/v1",
						api: "openai-completions",
						apiKey: "test-key",
						models: [{ id: "m1", name: "M1" }],
					},
				},
			}),
		);
		writeFileSync(authPath, "{}\n");
		const bridge = new SessionBridge({ web });
		await bridge.start(projectDir);
		try {
			await bridge.applyWebPreferences({ executionMode: "read-only" });
			assert.equal(bridge.readWebPreferences().executionMode, "read-only");
			assert.equal(bridge.readWebPreferences().defaultAcp, false);
			assert.equal(bridge.readWebPreferences().takeHerEyes.enabled, false);
			rmSync(settingsPath);
			mkdirSync(settingsPath);
			await assert.rejects(() => bridge.applyWebPreferences({ executionMode: "unattended" }), (error: unknown) => {
				assert.ok(error instanceof WebFault);
				assert.equal(error.code, "STORAGE");
				return true;
			});
		} finally {
			await bridge.dispose();
		}
	});

	test("enabledModels null is stored as unset", async () => {
		let settingsFile = false;
		try {
			settingsFile = statSync(settingsPath).isFile();
		} catch {
			settingsFile = false;
		}
		if (!settingsFile) {
			rmSync(settingsPath, { recursive: true, force: true });
			writeFileSync(settingsPath, JSON.stringify({ enableInstallTelemetry: false }));
		}
		const bridge = new SessionBridge({ web });
		await bridge.start(projectDir);
		try {
			await bridge.applyWebPreferences({ enabledModels: ["relay/m1"] });
			assert.deepEqual(bridge.readWebPreferences().enabledModels, ["relay/m1"]);
			await bridge.applyWebPreferences({ enabledModels: null });
			assert.equal(bridge.readWebPreferences().enabledModels, null);
		} finally {
			await bridge.dispose();
		}
	});
});
