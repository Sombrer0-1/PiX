/**
 * PiX backend entry (Node / web)
 *
 * Headless single-agent backend: SessionBridge + settings + HTTP/WebSocket.
 * Team / workflow IPC / computer-use / WSL / Electron shell are removed.
 */

import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { registerIpcHandlers, setupEventForwarding, teardownEventForwarding } from "./ipc-handlers.js";
import { SessionBridge } from "./session-bridge.js";
import { SettingsStore } from "./settings-store.js";
import { ProductEventCollector } from "./product-event-collector.js";
import { createBroadcastWindow, getAppVersion, ipcMain, type BroadcastWindow } from "./host.js";
import { startHttpTransport, type HttpTransport } from "./http-server.js";
import { createMockProviderHandle } from "./mock-provider.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let activeWin: BroadcastWindow | null = null;
let singleSessionBridge: SessionBridge | null = null;
let settingsStore: SettingsStore;
let productEventCollector: ProductEventCollector | null = null;
let httpTransport: HttpTransport | null = null;
let mockProvider = createMockProviderHandle();
let started = false;

export interface PixBackend {
  settingsStore: SettingsStore;
  ipcMain: typeof ipcMain;
  url: string;
  dispose: () => Promise<void>;
}

async function cleanup(): Promise<void> {
  teardownEventForwarding();

  if (httpTransport) {
    try {
      await httpTransport.close();
    } catch (err) {
      console.error("[main] Error closing HTTP transport:", err);
    }
    httpTransport = null;
  }

  if (singleSessionBridge) {
    try {
      singleSessionBridge.markAppShuttingDown();
      await singleSessionBridge.dispose();
    } catch (err) {
      console.error("[main] Error during single session cleanup:", err);
    }
    singleSessionBridge = null;
  }

  if (productEventCollector) {
    try {
      await productEventCollector.flushLog();
    } catch (err) {
      console.error("[main] Error during product event flush:", err);
    }
  }

  if (activeWin && !activeWin.isDestroyed()) {
    activeWin.close();
  }
  activeWin = null;
}

/**
 * Start the PiX backend (single agent + HTTP/WebSocket).
 * Safe to call once per process.
 */
export async function startPixBackend(): Promise<PixBackend> {
  if (started) {
    throw new Error("PiX backend already started");
  }
  started = true;

  try {
    settingsStore = new SettingsStore();
  } catch (err) {
    console.error("[main] SettingsStore FAILED:", err);
    throw err;
  }

  try {
    productEventCollector = new ProductEventCollector({
      settings: settingsStore,
      agentDir: getAgentDir(),
    });
  } catch (err) {
    console.error("[main] ProductEventCollector FAILED:", err);
    throw err;
  }

  try {
    singleSessionBridge = new SessionBridge({
      role: "single",
      productEventCollector: productEventCollector ?? undefined,
      mockExtensionFactory: mockProvider.extensionFactory ?? undefined,
      mockModel: mockProvider.enabled
        ? { provider: "pix-mock", modelId: "local-echo" }
        : undefined,
    });
  } catch (err) {
    console.error("[main] Single SessionBridge FAILED:", err);
    throw err;
  }

  activeWin = createBroadcastWindow();

  registerIpcHandlers(activeWin, singleSessionBridge, settingsStore);
  setupEventForwarding(() => activeWin, singleSessionBridge);

  const agentDir = getAgentDir();
  const port = Number(process.env.PIX_PORT || 8787);
  const host = process.env.PIX_HOST || "127.0.0.1";
  const rendererDist = process.env.PIX_SERVE_RENDERER === "1"
    ? join(__dirname, "../../renderer")
    : undefined;

  httpTransport = await startHttpTransport({
    port,
    host,
    win: activeWin,
    uploadsDir: join(agentDir, "uploads"),
    rendererDist,
  });

  console.log("[main] PiX lite backend started at", httpTransport.url, "(app", getAppVersion() + ")");

  return {
    settingsStore,
    ipcMain,
    url: httpTransport.url,
    dispose: async () => {
      await cleanup();
      started = false;
    },
  };
}

// Allow `node dist/main/main/index.js` to boot the backend.
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  startPixBackend().catch(async (error: unknown) => {
    console.error("[main] Startup failed:", error);
    await cleanup();
    process.exit(1);
  });

  const shutdown = () => {
    void cleanup().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
