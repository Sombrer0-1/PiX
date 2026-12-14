/**
 * PiX backend entry (Node)
 *
 * Former Electron main process. Starts SessionBridge, settings, IPC handlers
 * and related services without a desktop window. Event forwarding targets a
 * headless window stub until an HTTP/WebSocket transport is wired.
 */

import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createPixProcessRuntime, type PixProcessRuntime } from "@earendil-works/pix-runtime";
import { registerIpcHandlers, setupEventForwarding, teardownEventForwarding } from "./ipc-handlers.js";
import { SessionBridge } from "./session-bridge.js";
import { SettingsStore } from "./settings-store.js";
import { TeamManager } from "./team-manager.js";
import { ProductEventCollector } from "./product-event-collector.js";
import type { AgentTaskService } from "@earendil-works/pix-runtime/agent-task/agent-task-service.js";
import { setRestoreGate } from "./ipc-agent-task-adapters.js";
import { ComputerUseService } from "./computer-use/computer-use-service.js";
import { createHeadlessWindow, getAppVersion, ipcMain, openExternal, type WindowLike } from "./host.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
void __dirname;

let activeWin: WindowLike | null = null;
let singleSessionBridge: SessionBridge | null = null;
let teamLeaderSessionBridge: SessionBridge | null = null;
let settingsStore: SettingsStore;
let teamManager: TeamManager | null = null;
let productEventCollector: ProductEventCollector | null = null;
let runtime: PixProcessRuntime | null = null;
let agentTaskService: AgentTaskService | null = null;
let computerUseService: ComputerUseService | null = null;
let started = false;

export interface PixBackend {
  settingsStore: SettingsStore;
  ipcMain: typeof ipcMain;
  dispose: () => Promise<void>;
}

async function cleanup(): Promise<void> {
  teardownEventForwarding();

  if (agentTaskService) {
    try {
      await agentTaskService.prepareShutdown();
    } catch (err) {
      console.error("[main] Error during agent task prepareShutdown:", err);
    }
    try {
      await agentTaskService.dispose("app_shutdown");
    } catch (err) {
      console.error("[main] Error during agent task service cleanup:", err);
    }
  }
  if (teamManager) {
    try {
      await teamManager.dispose();
    } catch (err) {
      console.error("[main] Error during team manager cleanup:", err);
    }
  }
  if (computerUseService) {
    try {
      await computerUseService.dispose();
    } catch (err) {
      console.error("[main] Error during computer use cleanup:", err);
    }
  }
  if (teamLeaderSessionBridge) {
    try {
      teamLeaderSessionBridge.markAppShuttingDown();
      await teamLeaderSessionBridge.dispose();
    } catch (err) {
      console.error("[main] Error during team leader session cleanup:", err);
    }
  }
  if (singleSessionBridge) {
    try {
      singleSessionBridge.markAppShuttingDown();
      await singleSessionBridge.dispose();
    } catch (err) {
      console.error("[main] Error during single session cleanup:", err);
    }
  }
  try {
    await runtime?.close({ desktop: true });
  } catch (err) {
    console.error("[main] Error during MCP connection cleanup:", err);
  }
  if (productEventCollector) {
    try {
      await productEventCollector.flushLog();
    } catch (err) {
      console.error("[main] Error during product event flush:", err);
    }
  }
}

/**
 * Start the PiX backend in-process (no Electron window).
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

  let restorePromise: Promise<unknown>;
  try {
    const agentDir = getAgentDir();
    runtime = createPixProcessRuntime({
      taskDir: join(agentDir, "agent-tasks"),
      workflowCacheDir: join(agentDir, "workflow-cache"),
      settings: {
        getAgentTaskMaxConcurrent: () => settingsStore.get("agentTaskMaxConcurrent"),
        getAgentTaskAutoBackgroundMs: () => settingsStore.get("autoBackgroundMs"),
      },
      recordProductEvent: (event) => productEventCollector?.record(event),
    });
    agentTaskService = runtime.taskService;
    restorePromise = agentTaskService.restoreAll();
  } catch (err) {
    console.error("[main] AgentTaskService FAILED:", err);
    throw err;
  }
  const whenRestored = restorePromise.catch(() => {});
  setRestoreGate(whenRestored);

  // Computer-use keeps its injectable desktop hooks; without Electron they are omitted.
  try {
    computerUseService = new ComputerUseService({
      agentDir: getAgentDir(),
      initialSettings: settingsStore.getAll().computerUse,
      appVersion: getAppVersion(),
      electron: {
        registerShortcut: () => false,
        unregisterShortcut: () => {},
        surface: {
          getPixPids: () => [process.pid],
          isPixFocused: () => false,
        },
        openExternal: async (url) => {
          await openExternal(url);
        },
      },
    });
  } catch (err) {
    console.error("[main] ComputerUseService FAILED:", err);
    computerUseService = null;
  }

  try {
    singleSessionBridge = new SessionBridge({
      role: "single",
      productEventCollector: productEventCollector ?? undefined,
      agentTaskService: agentTaskService ?? undefined,
      workflowCacheDir: runtime.workflowCacheDir,
      computerUseService: computerUseService ?? undefined,
    });
  } catch (err) {
    console.error("[main] Single SessionBridge FAILED:", err);
    setRestoreGate(Promise.resolve());
    throw err;
  }

  try {
    teamManager = new TeamManager();
  } catch (err) {
    console.error("[main] TeamManager FAILED:", err);
    setRestoreGate(Promise.resolve());
    throw err;
  }

  try {
    teamLeaderSessionBridge = new SessionBridge({ role: "team-leader", teamManager: teamManager ?? undefined });
  } catch (err) {
    console.error("[main] Team leader SessionBridge FAILED:", err);
    setRestoreGate(Promise.resolve());
    throw err;
  }

  activeWin = createHeadlessWindow();

  if (computerUseService) {
    computerUseService.init().catch((err: unknown) => {
      console.warn("[main] ComputerUseService init failed:", err);
    });
  }

  if (activeWin && singleSessionBridge && teamLeaderSessionBridge && teamManager && agentTaskService) {
    registerIpcHandlers(
      activeWin,
      singleSessionBridge,
      teamLeaderSessionBridge,
      settingsStore,
      teamManager,
      agentTaskService,
      computerUseService ?? undefined,
    );
    setupEventForwarding(
      () => activeWin,
      singleSessionBridge,
      teamLeaderSessionBridge,
      teamManager,
      agentTaskService,
      computerUseService ?? undefined,
    );
  } else {
    setRestoreGate(Promise.resolve());
  }

  try {
    await restorePromise;
  } catch (err) {
    console.error("[main] AgentTaskService FAILED:", err);
    throw err;
  }

  console.log("[main] PiX backend started (headless, no Electron shell)");

  return {
    settingsStore,
    ipcMain,
    dispose: async () => {
      await cleanup();
      started = false;
    },
  };
}

// Allow `node dist/main/main/index.js` to boot the backend for smoke checks.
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
