/**
 * PiX Lite 网页后端。直接启动时装信号；测试只调用 startPixBackend。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { lockSync } from "proper-lockfile";
import { canonicalToken } from "./web-auth.js";
import type { OfficeStatus } from "../shared/web-api.js";
import {
  WEB_DEFAULTS,
  WEB_DIR,
  WebFault,
  type PixBackend,
  type StartPixBackendOptions,
  type WebConfig,
} from "./web-contracts.js";
import { createSettingsApi } from "./ipc-handlers.js";
import { createMockProviderHandle, MOCK_MODEL_ID, MOCK_PROVIDER, type MockProviderHandle } from "./mock-provider.js";
import { createPublishFileTool } from "./publish-file.js";
import { SessionBridge } from "./session-bridge.js";
import { SettingsStore } from "./settings-store.js";
import { createWebFiles } from "./web-files.js";
import { createWebHost } from "./web-host.js";
import { startHttpTransport } from "./http-server.js";

function fail(message: string): never {
  throw new WebFault("BAD_CONFIG", message);
}

function readPort(raw: string | undefined): number {
  const port = Number(raw ?? String(WEB_DEFAULTS.port));
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail("PIX_PORT 必须是 1 到 65535 的整数。");
  return port;
}

function readWorkdir(): string {
  const explicit = process.env.PIX_WORKDIR;
  if (!explicit) {
    const dir = join(homedir(), "PiX");
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  if (!isAbsolute(explicit) || !existsSync(explicit)) fail("PIX_WORKDIR 必须是已经存在的绝对目录。");
  const info = statSync(explicit);
  if (!info.isDirectory()) fail("PIX_WORKDIR 必须是目录。");
  return explicit;
}

function readConfig(): WebConfig {
  const host = process.env.PIX_HOST ?? WEB_DEFAULTS.host;
  if (host !== "127.0.0.1") fail("服务只绑定 127.0.0.1。");
  const port = readPort(process.env.PIX_PORT);
  const token = process.env.PIX_WEB_TOKEN ?? "";
  if (!canonicalToken(token)) fail("PIX_WEB_TOKEN 必须是 32 字节的无填充 base64url。");
  const serve = process.env.PIX_SERVE_RENDERER === "1";
  const here = fileURLToPath(new URL(".", import.meta.url));
  const rendererDist = serve ? join(here, "../../renderer") : undefined;
  if (rendererDist && !existsSync(join(rendererDist, "index.html"))) {
    fail("已选择托管页面，但找不到 dist/renderer/index.html。");
  }
  const origin = process.env.PIX_ORIGIN
    ?? (serve ? `http://127.0.0.1:${port || WEB_DEFAULTS.port}` : WEB_DEFAULTS.devOrigin);
  return {
    host: "127.0.0.1",
    port,
    origin,
    token,
    cwd: readWorkdir(),
    agentDir: process.env.PIX_MOCK === "1" ? join(getAgentDir(), "web-mock") : getAgentDir(),
    ...(rendererDist ? { rendererDist } : {}),
    mock: process.env.PIX_MOCK === "1",
  };
}

function probeOffice(): Promise<OfficeStatus> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status: OfficeStatus): void => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    const child = spawn("python", ["-c", "import docx, pptx"], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill();
      finish("unavailable");
    }, 8_000);
    child.once("error", () => {
      clearTimeout(timer);
      finish("unavailable");
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      finish(code === 0 ? "ready" : "unavailable");
    });
  });
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export async function startPixBackend(options?: StartPixBackendOptions): Promise<PixBackend> {
  const config = options?.config ?? readConfig();
  delete process.env.PIX_WEB_TOKEN;
  if (!canonicalToken(config.token)) fail("访问令牌格式不正确。");
  if (config.host !== "127.0.0.1") fail("服务只绑定 127.0.0.1。");
  if (!isAbsolute(config.cwd) || !statSync(config.cwd).isDirectory()) fail("工作目录必须是已存在的绝对目录。");
  process.env.PI_CODING_AGENT_DIR = config.agentDir;
  if (process.platform !== "win32") process.umask(0o077);

  const sessionsDir = join(config.agentDir, WEB_DIR.sessions);
  const filesDir = join(config.agentDir, WEB_DIR.files);
  ensurePrivateDir(config.agentDir);
  ensurePrivateDir(sessionsDir);
  ensurePrivateDir(filesDir);
  const lockPath = join(sessionsDir, ".host.lock");
  writeFileSync(lockPath, "");
  let release: (() => void) | undefined;
  try {
    release = lockSync(lockPath, { realpath: false });
  } catch {
    throw new WebFault("UNAVAILABLE", "已有一个 PiX 网页进程在使用这些会话。");
  }

  const resources: { dispose: () => Promise<void> }[] = [];
  const push = (dispose: () => Promise<void>): void => {
    resources.push({ dispose });
  };
  const rollback = async (): Promise<void> => {
    for (const resource of resources.reverse()) {
      try {
        await resource.dispose();
      } catch (error) {
        console.error("[main] cleanup failed:", error);
      }
    }
    try {
      release?.();
    } catch {
      /* 锁已释放 */
    }
  };

  try {
    const store = new SettingsStore(config.mock ? { cwd: config.agentDir } : {});
    const files = await createWebFiles(filesDir);
    push(() => files.close());
    const mock: MockProviderHandle = options?.mockProvider ?? (config.mock
      ? createMockProviderHandle()
      : { enabled: false, registration: null, extensionFactory: null });
    if (mock.registration) push(async () => mock.registration?.unregister());
    if (mock.enabled !== config.mock || (config.mock && !mock.extensionFactory)) {
      fail("演示模型没有正确加载，请检查 PIX_MOCK。");
    }
    const office = await probeOffice();
    const bridge = new SessionBridge({
      web: { sessionsDir, office, publishTool: createPublishFileTool(files) },
      ...(mock.enabled && mock.extensionFactory
        ? { mockExtensionFactory: mock.extensionFactory, mockModel: { provider: MOCK_PROVIDER, modelId: MOCK_MODEL_ID } }
        : {}),
    });
    push(async () => {
      bridge.markAppShuttingDown();
      await bridge.dispose();
    });
    await bridge.start(config.cwd, store.webDefaults());
    const host = createWebHost({
      bridge,
      files,
      settings: createSettingsApi(bridge, store),
      cwd: config.cwd,
      office,
      mock: config.mock,
    });
    // The host owns the bridge once assembly succeeds.
    resources.pop();
    push(() => host.close());
    const transport = await startHttpTransport({ config, service: host });
    push(() => transport.close());

    let closing: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      closing ??= rollback();
      return closing;
    };
    console.log("[main] PiX lite web", transport.url, office === "ready" ? "office ready" : "office unavailable");
    return { url: transport.url, dispose };
  } catch (error) {
    await rollback();
    throw error;
  }
}

const direct = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (direct) {
  let backend: PixBackend | undefined;
  let closing: Promise<void> | undefined;
  const shutdown = (): void => {
    closing ??= backend?.dispose() ?? Promise.resolve();
    void closing.finally(() => process.exit(0));
  };
  startPixBackend().then((value) => {
    backend = value;
  }).catch((error: unknown) => {
    console.error("[main] Startup failed:", error);
    process.exit(1);
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
