import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { registerFauxProvider } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createProjectExecutionContext, resolveProjectLocation } from "../src/execution-context.ts";
import { createSoloExtensionFactories, createSoloSession } from "../src/solo-session.ts";

const root = mkdtempSync(join(tmpdir(), "pix-solo-web-"));
const projectDir = join(root, "project");
const agentDir = join(root, "agent");
const spawnMarker = join(root, "mcp-spawned.txt");
const extensionMarker = join(root, "disk-extension-loaded.txt");
const diskPrompt = "DISK_SYSTEM_PROMPT_SENTINEL";
const webPrompt = "WEB_PROMPT_SENTINEL";
const previousHome = process.env.HOME;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = agentDir;

const faux = registerFauxProvider();

after(() => {
	faux.unregister();
	if (previousHome === undefined) delete process.env.HOME;
	else process.env.HOME = previousHome;
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
});

test("web solo session does not load MCP or disk extensions", async () => {
	mkdirSync(join(projectDir, ".pi", "extensions"), { recursive: true });
	mkdirSync(join(projectDir, ".git"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const extensionPath = join(projectDir, ".pi", "extensions", "disk-extension.ts");
	writeFileSync(
		extensionPath,
		`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(extensionMarker)}, "loaded");\nexport default function diskExtension() {}\n`,
	);
	const mcpConfig = {
		mcpServers: {
			local: {
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(spawnMarker)}, "spawned")`],
			},
		},
	};
	const mcpText = `${JSON.stringify(mcpConfig, null, 2)}\n`;
	writeFileSync(join(agentDir, "mcp.json"), mcpText);
	writeFileSync(join(projectDir, ".mcp.json"), mcpText);
	writeFileSync(join(projectDir, ".pi", "mcp.json"), mcpText);
	writeFileSync(join(projectDir, ".pi", "SYSTEM.md"), diskPrompt);
	writeFileSync(join(projectDir, ".pi", "APPEND_SYSTEM.md"), "DISK_APPEND_PROMPT_SENTINEL");
	writeFileSync(join(agentDir, "SYSTEM.md"), diskPrompt);
	const settings = `${JSON.stringify({ extensions: [extensionPath] }, null, 2)}\n`;
	writeFileSync(join(agentDir, "settings.json"), settings);
	writeFileSync(join(projectDir, ".pi", "settings.json"), settings);

	const sessionManager = SessionManager.inMemory(projectDir);
	const factories = createSoloExtensionFactories(() => sessionManager);
	assert.equal(factories.length, 1);

	const location = await resolveProjectLocation({
		environment: { kind: "windows" },
		physicalPath: projectDir,
	});
	const context = await createProjectExecutionContext(location);
	const solo = await createSoloSession({
		context,
		webPrompt,
		sessionOptions: {
			agentDir,
			sessionManager,
			model: faux.getModel(),
		},
	});

	try {
		const extensions = solo.session.resourceLoader.getExtensions().extensions;
		assert.equal(extensions.length, 1);
		assert.equal(extensions[0]?.path, "<inline:1>");
		const toolNames = [
			...solo.session.getActiveToolNames(),
			...solo.session.getAllTools().map((tool) => tool.name),
			...extensions.flatMap((extension) => [...extension.tools.keys()]),
		];
		assert.equal(
			toolNames.some((name) => name.toLowerCase().includes("mcp")),
			false,
		);
		assert.equal(solo.session.resourceLoader.getSystemPrompt(), webPrompt);
		assert.deepEqual(solo.session.resourceLoader.getAppendSystemPrompt(), []);
		assert.equal(solo.session.resourceLoader.getSkills().skills.length, 0);
		assert.equal(solo.session.resourceLoader.getAgentsFiles().agentsFiles.length, 0);
		assert.equal(solo.session.systemPrompt.includes(webPrompt), true);
		assert.equal(solo.session.systemPrompt.includes(diskPrompt), false);
		assert.equal(existsSync(spawnMarker), false);
		assert.equal(existsSync(extensionMarker), false);
		assert.equal(readFileSync(join(agentDir, "mcp.json"), "utf8").includes("https://"), false);

		const closing = solo.close();
		assert.equal(solo.close(), closing);
		await closing;
	} finally {
		await solo.close();
	}

	assert.equal(existsSync(spawnMarker), false);
	assert.equal(existsSync(extensionMarker), false);
});
