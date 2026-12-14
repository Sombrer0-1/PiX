/**
 * IPC Handlers
 *
 * Bridges between renderer and main process.
 * Registers all ipcMain handlers for session control, settings, and file dialogs.
 *
 * v2: Uses SessionBridge for direct AgentSession integration (no RPC subprocess).
 */

import { createReadStream, existsSync, readFileSync, rmSync } from "fs";
import { createInterface } from "readline";
import { isAbsolute, join, relative, resolve } from "path";
import { getAgentDir, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { selectChatFiles, selectProjectDirectory, selectSessionFile } from "./file-dialogs.js";
import {
  ipcMain,
  openExternal,
  openPath,
  type IpcInvokeEvent,
  type WindowLike,
} from "./host.js";
import { resolveProjectLocation } from "@earendil-works/pix-runtime/execution-context.js";
import { createGitStatusService } from "./git/git-status-service.js";
import { MessageUpdateCoalescer } from "./message-update-coalescer.js";
import type { SessionBridge } from "./session-bridge.js";
import type { SettingsStore } from "./settings-store.js";
import type {
  GuiSettings,
  ProjectInfo,
  ProjectLocation,
  ProjectLocationInput,
  RpcCommand,
  ThinkingLevel,
  WslSettings,
} from "../shared/types.js";
import { parseAgentTaskMaxConcurrent } from "@earendil-works/pix-runtime/shared/agent-task-types";
import { sanitizeComputerUseSettings } from "../shared/computer-use-types.js";
import { registerBtwIpcHandlers } from "./ipc-btw-adapters.js";
import { registerGitIpcHandlers } from "./ipc-git-adapters.js";
import {
  registerPlanIpcHandlers,
  resyncPlanEventForwarding,
  subscribePlanEventForwarding,
} from "./ipc-plan-adapters.js";
import {
  registerTodoIpcHandlers,
  resyncTodoEventForwarding,
  subscribeTodoEventForwarding,
} from "./ipc-todo-adapters.js";

let handlersRegistered = false;
let eventForwardingSetup = false;
let eventForwardingUnsubscribes: Array<() => void> = [];
let currentWindow: WindowLike | null = null;
let detachWindowStateListeners: (() => void) | null = null;

const SETTING_KEYS = new Set([
  "piPath",
  "theme",
  "recentProjects",
  "defaultProvider",
  "defaultModel",
  "defaultThinkingLevel",
  "takeHerEyes",
  "wsl",
  "planModel",
  "planThinkingLevel",
  "enableProductAnalytics",
  "autoBackgroundMs",
  "agentTaskMaxConcurrent",
  "defaultAcp",
  "computerUse",
]);

const AUTO_BACKGROUND_MS_VALUES = new Set<number>([0, 60_000, 120_000, 300_000]);

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && THINKING_LEVELS.has(value as ThinkingLevel);
}

function isProjectInfo(value: unknown): value is ProjectInfo {
  if (!value || typeof value !== "object") return false;
  const project = value as Record<string, unknown>;
  return (
    typeof project.path === "string" &&
    typeof project.name === "string" &&
    typeof project.lastOpened === "number" &&
    typeof project.sessionCount === "number"
  );
}

function isProjectEnvironment(value: unknown): value is ProjectLocation["environment"] {
  if (!value || typeof value !== "object") return false;
  const env = value as Record<string, unknown>;
  if (env.kind === "windows") return true;
  if (env.kind === "wsl") return typeof env.distro === "string" && env.distro.length > 0;
  return false;
}




/**
 * Runtime type guard for ProjectLocation received from the renderer. Structural
 * only; deeper validation (distro existence, directory probes) happens in
 * resolveProjectLocation / createProjectExecutionContext. physicalPath must be
 * non-empty because it is the sole hash/key input in the main process
 * (wsl_plan.md §4.8).
 */
function isProjectLocation(value: unknown): value is ProjectLocation {
  if (!value || typeof value !== "object") return false;
  const loc = value as Record<string, unknown>;
  return (
    typeof loc.path === "string" &&
    typeof loc.physicalPath === "string" &&
    loc.physicalPath.length > 0 &&
    typeof loc.name === "string" &&
    isProjectEnvironment(loc.environment)
  );
}

/**
 * Runtime type guard for ProjectLocationInput received from the renderer. The
 * resolver validates distro/version/path absoluteness and returns a structured
 * error; this guard only ensures the shape is safe to hand to it.
 */
function isProjectLocationInput(value: unknown): value is ProjectLocationInput {
  if (!value || typeof value !== "object") return false;
  const input = value as Record<string, unknown>;
  if (!isProjectEnvironment(input.environment)) return false;
  if (input.logicalPath !== undefined && typeof input.logicalPath !== "string") return false;
  if (input.physicalPath !== undefined && typeof input.physicalPath !== "string") return false;
  if (input.name !== undefined && typeof input.name !== "string") return false;
  return true;
}

function sanitizeTakeHerEyes(value: unknown): GuiSettings["takeHerEyes"] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const result: GuiSettings["takeHerEyes"] = {
    enabled: raw.enabled === true,
  };
  if (typeof raw.provider === "string" && raw.provider.trim()) {
    result.provider = raw.provider;
  }
  if (typeof raw.modelId === "string" && raw.modelId.trim()) {
    result.modelId = raw.modelId;
  }
  return result;
}

function sanitizeWslSettings(value: unknown): WslSettings | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  return {
    enabled: raw.enabled === true,
    distro: typeof raw.distro === "string" ? raw.distro : "",
    defaultCwd: typeof raw.defaultCwd === "string" ? raw.defaultCwd : "/home",
  };
}

function sanitizeSettings(settings: Record<string, unknown>): Partial<GuiSettings> {
  const sanitized: Partial<GuiSettings> = {};

  for (const key of Object.keys(settings)) {
    if (!SETTING_KEYS.has(key)) {
      console.warn(`[ipc] Ignoring unknown setting key: ${key}`);
    }
  }

  if (Object.hasOwn(settings, "piPath")) {
    const value = settings.piPath;
    if (value === undefined || typeof value === "string") {
      sanitized.piPath = value;
    }
  }
  if (settings.theme === "light") {
    sanitized.theme = "light";
  }
  if (Array.isArray(settings.recentProjects) && settings.recentProjects.every(isProjectInfo)) {
    sanitized.recentProjects = settings.recentProjects;
  }
  if (Object.hasOwn(settings, "defaultProvider")) {
    const value = settings.defaultProvider;
    if (value === undefined || typeof value === "string") {
      sanitized.defaultProvider = value;
    }
  }
  if (Object.hasOwn(settings, "defaultModel")) {
    const value = settings.defaultModel;
    if (value === undefined || typeof value === "string") {
      sanitized.defaultModel = value;
    }
  }
  if (Object.hasOwn(settings, "defaultThinkingLevel")) {
    const value = settings.defaultThinkingLevel;
    if (value === undefined || isThinkingLevel(value)) {
      sanitized.defaultThinkingLevel = value;
    }
  }
  if (Object.hasOwn(settings, "takeHerEyes")) {
    const value = settings.takeHerEyes;
    if (value === undefined) {
      sanitized.takeHerEyes = undefined;
    } else {
      const cleaned = sanitizeTakeHerEyes(value);
      if (cleaned) sanitized.takeHerEyes = cleaned;
    }
  }
  if (Object.hasOwn(settings, "wsl")) {
    const value = settings.wsl;
    if (value === undefined) {
      sanitized.wsl = undefined;
    } else {
      const cleaned = sanitizeWslSettings(value);
      if (cleaned) sanitized.wsl = cleaned;
    }
  }
  if (Object.hasOwn(settings, "planModel")) {
    const value = settings.planModel;
    if (value === undefined) {
      sanitized.planModel = undefined;
    } else if (value && typeof value === "object") {
      const raw = value as Record<string, unknown>;
      if (typeof raw.provider === "string" && raw.provider.trim() && typeof raw.modelId === "string" && raw.modelId.trim()) {
        sanitized.planModel = { provider: raw.provider, modelId: raw.modelId };
      }
    }
  }
  if (Object.hasOwn(settings, "planThinkingLevel")) {
    const value = settings.planThinkingLevel;
    if (value === undefined || isThinkingLevel(value)) {
      sanitized.planThinkingLevel = value;
    }
  }
  if (Object.hasOwn(settings, "enableProductAnalytics")) {
    const value = settings.enableProductAnalytics;
    if (value === undefined || typeof value === "boolean") {
      sanitized.enableProductAnalytics = value;
    }
  }
  if (Object.hasOwn(settings, "autoBackgroundMs")) {
    const value = settings.autoBackgroundMs;
    if (value === undefined) {
      sanitized.autoBackgroundMs = undefined;
    } else if (typeof value === "number" && AUTO_BACKGROUND_MS_VALUES.has(value)) {
      sanitized.autoBackgroundMs = value;
    }
  }
  if (Object.hasOwn(settings, "agentTaskMaxConcurrent")) {
    const value = settings.agentTaskMaxConcurrent;
    if (value === undefined) {
      sanitized.agentTaskMaxConcurrent = undefined;
    } else {
      const parsed = parseAgentTaskMaxConcurrent(value);
      if (parsed !== undefined) {
        sanitized.agentTaskMaxConcurrent = parsed;
      }
    }
  }
  if (Object.hasOwn(settings, "defaultAcp")) {
    const value = settings.defaultAcp;
    if (value === undefined || typeof value === "boolean") {
      sanitized.defaultAcp = value;
    }
  }
  // Explicit `computerUse: undefined` deletes the stored settings; an invalid
  // value (no boolean `enabled` anchor) is ignored, mirroring takeHerEyes.
  if (Object.hasOwn(settings, "computerUse")) {
    const value = settings.computerUse;
    if (value === undefined) {
      sanitized.computerUse = undefined;
    } else {
      const cleaned = sanitizeComputerUseSettings(value);
      if (cleaned) sanitized.computerUse = cleaned;
    }
  }

  return sanitized;
}

function getUsableWindow(win: WindowLike | null | undefined): WindowLike | null {
  return win && !win.isDestroyed() ? win : null;
}

function getWindowFromEvent(_event: IpcInvokeEvent): WindowLike | null {
  return getUsableWindow(currentWindow);
}

function sendWindowMaximizeChange(win: WindowLike, maximized: boolean): void {
  if (!win.isDestroyed()) {
    win.webContents.send("window-maximize-change", maximized);
  }
}

function setCurrentWindow(win: WindowLike): void {
  currentWindow = win;
  detachWindowStateListeners?.();

  const onMaximize = () => sendWindowMaximizeChange(win, true);
	const onUnmaximize = () => sendWindowMaximizeChange(win, false);
	const onClosed = () => {
		if (currentWindow === win) {
			currentWindow = null;
			detachWindowStateListeners = null;
		}
	};

  win.on("maximize", onMaximize);
  win.on("unmaximize", onUnmaximize);
  win.on("closed", onClosed);
  detachWindowStateListeners = () => {
    win.off("maximize", onMaximize);
    win.off("unmaximize", onUnmaximize);
    win.off("closed", onClosed);
  };
}

function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const relativePath = relative(directoryPath, candidatePath);
  // Strictly INSIDE the directory: reject the directory itself (relativePath === "")
  // and any path outside it or on a different drive root. Mirrors
  // SessionBridge._assertSessionPathInNamespace, which throws on rel === "".
  return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

async function readSessionHeaderId(sessionPath: string): Promise<string | undefined> {
  const rl = createInterface({
    input: createReadStream(sessionPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { type?: unknown; id?: unknown };
        if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id) {
          return parsed.id;
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
  } finally {
    rl.close();
  }
  return undefined;
}

export function registerIpcHandlers(
  win: WindowLike,
  singleSessionBridge: SessionBridge,
  settingsStore: SettingsStore,
): void {
  setCurrentWindow(win);

  // Prevent duplicate registration (e.g. remount / reconnect)
  if (handlersRegistered) {
    return;
  }
  handlersRegistered = true;

  const FEATURE_DISABLED = "此精简版已移除该功能";

  // =========================================================================
  // File Dialogs
  // =========================================================================

  // Native desktop dialogs were removed with Electron; stubs keep the IPC
  // channel names so a later web UI can replace them.
  ipcMain.handle("select-project", async () => {
    return selectProjectDirectory();
  });

  // select-pi-path is kept for backward compat, but now just opens a file dialog
  // since pi path configuration is no longer needed
  ipcMain.handle("select-pi-path", async () => {
    return null; // No longer needed with direct integration.
  });

  ipcMain.handle("select-session-file", async () => {
    return selectSessionFile();
  });

  ipcMain.handle("select-chat-files", async () => {
    return selectChatFiles();
  });

  // =========================================================================
  // Session Lifecycle
  // =========================================================================

  // Team / roundtable runtime removed in lite build.
  ipcMain.handle("start-pi", async (_event, location: unknown) => {
    if (!isProjectLocation(location)) {
      return { success: false, error: "Invalid project location." };
    }
    try {
      await singleSessionBridge.start(location, settingsStore.getAll());
      resyncPlanEventForwarding();
      resyncTodoEventForwarding();
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("stop-pi", async () => {
    try {
      await singleSessionBridge.dispose();
    } catch (err) {
      console.error("[ipc] Error during single session dispose:", err);
    }
    resyncPlanEventForwarding();
    resyncTodoEventForwarding();
    return { success: true };
  });

  ipcMain.handle("start-team-runtime", async () => {
    return { success: false, error: FEATURE_DISABLED };
  });

  ipcMain.handle("stop-team-runtime", async () => {
    return { success: true };
  });

  ipcMain.handle("has-team-snapshot", async () => false);

  ipcMain.handle("has-legacy-team-snapshot", async () => false);

  ipcMain.handle("ack-legacy-team-snapshot", async () => {
    return { success: true };
  });

  ipcMain.handle("get-workspace-mode", async () => "solo" as const);

  ipcMain.handle("set-workspace-mode", async () => {
    // Team mode removed; always solo.
  });

  // =========================================================================
  // Project location, distro & execution environment
  // =========================================================================

  ipcMain.handle("list-wsl-distros", async () => {
    return { distros: [], diagnostic: "WSL 支持已从此精简版移除" };
  });

  ipcMain.handle("resolve-project-location", async (_event, input: unknown) => {
    if (!isProjectLocationInput(input)) {
      return { success: false, error: "Invalid project location input." };
    }
    try {
      const location = await resolveProjectLocation(input);
      return { success: true, location };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("get-execution-environment", () => {
    return singleSessionBridge.getExecutionEnvironment();
  });

  // =========================================================================
  // RPC Commands dispatched directly to SessionBridge methods.
  // =========================================================================

  ipcMain.handle("rpc-command", async (_event, command: unknown) => {
    if (!isRpcCommand(command)) {
      return { success: false, error: `Invalid command: ${JSON.stringify(command)}` };
    }
    try {
      const result = await executeCommand(singleSessionBridge, command);
      return { success: true, data: result };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("rpc-command-async", async (_event, command: unknown) => {
    if (!isRpcCommand(command)) {
      console.error("[ipc] Invalid async command:", command);
      return { success: false, error: `Invalid command: ${JSON.stringify(command)}` };
    }
    try {
      await executeCommand(singleSessionBridge, command);
      return { success: true };
    } catch (err) {
      console.error("[ipc] Async command error:", err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // =========================================================================
  // Plan Commands (PiX 1.4.0; always routed through the singleSessionBridge
  // PlanController, design plan §3)
  // =========================================================================

  registerPlanIpcHandlers(ipcMain, () => singleSessionBridge.getPlanController());

  // =========================================================================
  // Todo Commands (R3; always routed through the singleSessionBridge
  // TodoController of the current solo generation)
  // =========================================================================

  registerTodoIpcHandlers(ipcMain, () => singleSessionBridge.getTodoController());

  // Workflow IPC removed in lite build.

  // Agent-task IPC removed in lite build.

  // Computer-use IPC removed in lite build.

  // =========================================================================
  // Git Workdir Commands (PiX 1.5.0; read-only git status + open folder,
  // design plan §4.3.4)
  // =========================================================================

  const gitStatusService = createGitStatusService();
  registerGitIpcHandlers(ipcMain, {
    getStatus: (location) => gitStatusService.getStatus(location as ProjectLocation),
    openFolder: async (location) => {
      // The isProjectLocationLike guard already ran in ipc-git-adapters, so
      // physicalPath is only read for locations that passed it.
      const loc = location as ProjectLocation;
      const result = await openPath(loc.physicalPath);
      if (result) {
        console.warn("[ipc] Failed to open project folder:", result);
        return { success: false, error: result };
      }
      return { success: true };
    },
  });

  // =========================================================================
  // Side-question (/btw) Commands (PiX 1.5.0; design plan §4.2.4)
  // =========================================================================

  registerBtwIpcHandlers(ipcMain, {
    ask: (question) => singleSessionBridge.askSideQuestion(question),
    cancel: () => singleSessionBridge.cancelSideQuestion(),
  });

  // =========================================================================
  // Team Commands
  // =========================================================================

  ipcMain.handle("team-command", async () => {
    return { success: false, code: "feature_removed", error: FEATURE_DISABLED };
  });

  ipcMain.handle("team-leader-command", async () => {
    return { success: false, error: FEATURE_DISABLED };
  });

  ipcMain.handle("team-leader-command-async", async () => {
    return { success: false, error: FEATURE_DISABLED };
  });

  // =========================================================================
  // Active user-input snapshot (remount catch-up)
  // =========================================================================

  ipcMain.handle("get-pending-user-input-request", () => {
    return singleSessionBridge.getActiveUserInputRequest();
  });

  ipcMain.handle("get-team-leader-pending-user-input-request", () => null);

  // Stage B D7: initial pull of the background live-session state so a remount
  // (or a renderer that missed earlier broadcasts) converges without waiting
  // for the next state change.
  ipcMain.handle("get-sessions-state", () => {
    return singleSessionBridge.getSessionsState();
  });

  // =========================================================================
  // Session listing
  // =========================================================================

  ipcMain.handle("list-sessions", async (_event, location: unknown) => {
    if (!isProjectLocation(location)) return [];
    try {
      // Route through SessionBridge so SessionInfo.cwd is translated back to
      // the logical path in WSL mode (wsl_plan.md §4.8). The bridge lists from
      // disk and does not require an active session.
      return await singleSessionBridge.listSessions(location);
    } catch (err) {
      console.error("[ipc] Error listing sessions:", err);
      return [];
    }
  });

  ipcMain.handle("list-team-leader-sessions", async () => []);

  // =========================================================================
  // Settings
  // =========================================================================

  ipcMain.handle("get-settings", () => {
    return settingsStore.getAll();
  });

  ipcMain.handle("set-settings", (_event, settings: unknown) => {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      return { success: false, error: "invalid_settings" };
    }
    const sanitizedSettings = sanitizeSettings(settings as Record<string, unknown>);
    settingsStore.setMany(sanitizedSettings);
    const nextSettings = settingsStore.getAll();
    singleSessionBridge.updateGuiSettings(nextSettings);
    return { success: true };
  });

  // =========================================================================
  // Pi Detection (simplified; always "found" with direct integration)
  // =========================================================================

  ipcMain.handle("detect-pi", () => {
    return { found: true, path: "direct", note: "Using direct AgentSession integration (no external pi binary)" };
  });

  ipcMain.handle("get-pi-stderr", () => {
    return ""; // No subprocess, no stderr
  });

  ipcMain.handle("is-pi-running", () => {
    return singleSessionBridge.isRunning();
  });

  ipcMain.handle("is-team-leader-running", () => false);

  ipcMain.handle("get-background-tasks", () => {
    return singleSessionBridge.getBackgroundTasks();
  });

  ipcMain.handle("stop-background-task", (_event, taskId: string) => {
    return singleSessionBridge.stopBackgroundTask(taskId);
  });

  ipcMain.handle("get-team-leader-background-tasks", async () => []);

  ipcMain.handle("stop-team-leader-background-task", async () => ({ found: false }));


  // =========================================================================
  // MCP Queries
  // =========================================================================

  ipcMain.handle("mcp-get-servers", () => {
    return singleSessionBridge.mcpGetServers();
  });

  ipcMain.handle("mcp-get-config", () => {
    return singleSessionBridge.mcpGetConfig();
  });

  ipcMain.handle("mcp-list-resources", async (_event, serverName?: string) => {
    return singleSessionBridge.mcpListResources(serverName);
  });

  ipcMain.handle("mcp-read-resource", async (_event, serverName: string | undefined, uri: string) => {
    return singleSessionBridge.mcpReadResource(serverName, uri);
  });

  ipcMain.handle("team-leader-mcp-get-servers", async () => []);

  ipcMain.handle("team-leader-mcp-get-config", async () => ({ configPaths: [], errors: [] }));

  ipcMain.handle("team-leader-mcp-list-resources", async () => []);

  ipcMain.handle("team-leader-mcp-read-resource", async () => ({ server: "", contents: [] }));

  // =========================================================================
  // Auto Update (desktop updater removed with Electron)
  // =========================================================================

  ipcMain.handle("check-for-updates", async () => {
    return {
      success: false,
      error: "Auto-update is unavailable without the desktop shell",
    };
  });

  ipcMain.handle("download-update", async () => {
    return { success: false, error: "Auto-update is unavailable without the desktop shell" };
  });

  ipcMain.handle("install-update", () => {
    // no-op
  });

  // =========================================================================
  // External Links
  // =========================================================================

  ipcMain.handle("open-external", async (_event, url: string) => {
    try {
      await openExternal(url);
    } catch (err) {
      console.error("[ipc] Failed to open external URL:", url, err);
    }
  });

  // =========================================================================
  // Window Controls (frameless window)
  // =========================================================================

  ipcMain.handle("window-minimize", (event) => {
    getWindowFromEvent(event)?.minimize();
  });

  ipcMain.handle("window-maximize", (event) => {
    const targetWin = getWindowFromEvent(event);
    if (!targetWin) return;
    if (targetWin.isMaximized()) {
      targetWin.unmaximize();
    } else {
      targetWin.maximize();
    }
  });

  ipcMain.handle("window-close", (event) => {
    getWindowFromEvent(event)?.close();
  });

  ipcMain.handle("window-is-maximized", (event) => {
    return getWindowFromEvent(event)?.isMaximized() ?? false;
  });

  // =========================================================================
  // Session Management (delete, pin)
  // =========================================================================

  ipcMain.handle("delete-session", async (_event, sessionPath: string) => {
    try {
      const resolved = resolve(sessionPath);
      const agentDir = resolve(getAgentDir());
      const sessionDirs = [
        resolve(join(agentDir, "sessions")),
      ];
      if (!sessionDirs.some((sessionDir) => isPathInsideDirectory(resolved, sessionDir))) {
        return { success: false, error: "Invalid session path" };
      }
      if (existsSync(resolved)) {
        rmSync(resolved, { recursive: true, force: true });
      }
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

// ===========================================================================
// Command Dispatch
// ===========================================================================

function isRpcCommand(cmd: unknown): cmd is RpcCommand {
  return (
    typeof cmd === "object" &&
    cmd !== null &&
    "type" in cmd &&
    typeof (cmd as Record<string, unknown>).type === "string"
  );
}

async function executeCommand(bridge: SessionBridge, cmd: RpcCommand): Promise<unknown> {
  switch (cmd.type) {
    // Prompting
    case "prompt":
      await bridge.prompt(cmd.message, cmd.filePaths, cmd.images);
      return null;
    case "steer":
      await bridge.steer(cmd.message, cmd.filePaths, cmd.images);
      return null;
    case "follow_up":
      await bridge.followUp(cmd.message, cmd.filePaths, cmd.images);
      return null;
    case "abort":
      await bridge.abort();
      return null;
    case "retry":
      await bridge.retry();
      return null;
    case "abort_retry":
      bridge.abortRetry();
      return null;
    case "respond_user_input":
      bridge.respondUserInput(cmd.response);
      return null;

    // State
    case "get_state":
      return bridge.getState();

    // Model
    case "set_model":
      await bridge.setModel(cmd.provider, cmd.modelId);
      return null;
    case "cycle_model":
      await bridge.cycleModel(cmd.direction ?? "forward");
      return null;
    case "get_available_models":
      return { models: bridge.getAvailableModels() };
    case "get_available_thinking_levels":
      return bridge.getAvailableThinkingLevels();
    case "supports_thinking":
      return bridge.supportsThinking();
    case "set_scoped_models":
      await bridge.setScopedModels(cmd.patterns);
      return null;
    case "get_scoped_models":
      return bridge.getScopedModels();

    // Thinking
    case "set_thinking_level":
      bridge.setThinkingLevel(cmd.level);
      return null;
    case "cycle_thinking_level":
      bridge.cycleThinkingLevel();
      return null;

    // Compaction
    case "compact":
      await bridge.compact(cmd.customInstructions);
      return null;
    case "set_acp":
      await bridge.setAcp(cmd.enabled);
      return null;

    // Session
    case "get_session_stats":
      return bridge.getSessionStats();
    case "switch_session": {
      const result = await bridge.switchSession(cmd.sessionPath);
      // The switch replaced the PlanController instance; re-sync the
      // plan-event forwarding so the renderer mirror converges to the new
      // session's plan (the re-sync pushes a fresh snapshot on change).
      resyncPlanEventForwarding();
      resyncTodoEventForwarding();
      return result;
    }
    case "fork": {
      const result = await bridge.fork(cmd.entryId, cmd.position ?? "before", cmd.label);
      resyncPlanEventForwarding();
      resyncTodoEventForwarding();
      return result;
    }
    case "navigate_tree": {
      const result = await bridge.navigateTree(cmd.targetId, {
        summarize: cmd.summarize,
        customInstructions: cmd.customInstructions,
        replaceInstructions: cmd.replaceInstructions,
        label: cmd.label,
      });
      resyncPlanEventForwarding();
      resyncTodoEventForwarding();
      return result;
    }
    case "clone": {
      const result = await bridge.clone();
      resyncPlanEventForwarding();
      resyncTodoEventForwarding();
      return result;
    }
    case "get_last_assistant_text":
      return bridge.getLastAssistantText();
    case "set_session_name":
      bridge.setSessionName(cmd.name);
      return null;
    case "get_tree":
      return bridge.getTree();
    case "get_user_messages_for_forking":
      return bridge.getUserMessagesForForking();
    case "set_steering_mode":
      bridge.setSteeringMode(cmd.mode);
      return null;
    case "set_follow_up_mode":
      bridge.setFollowUpMode(cmd.mode);
      return null;

    // Messages
    case "get_messages":
      return bridge.getMessages();

    // Commands
    case "get_commands":
      return { commands: await bridge.getCommands() };

    // Session management (new)
    case "new_session": {
      const result = await bridge.newSession(cmd.parentSession);
      // Like switch_session/fork/clone: the new session owns a fresh
      // PlanController, so re-sync plan-event forwarding to it.
      resyncPlanEventForwarding();
      resyncTodoEventForwarding();
      return result;
    }

    // Export
    case "export_html":
      return { path: await bridge.exportToHtml(cmd.outputPath) };
    case "export_jsonl":
      return { path: await bridge.exportToJsonl(cmd.outputPath) };

    // Auth
    case "set_api_key":
      bridge.setApiKey(cmd.provider, cmd.key);
      return null;
    case "remove_auth":
      bridge.removeAuth(cmd.provider);
      return null;
    case "get_auth_status":
      return bridge.getAuthStatus();
    case "get_custom_providers":
      return bridge.getCustomProviders();
    case "set_custom_providers":
      return bridge.setCustomProviders(cmd.providers);
    case "fetch_provider_models":
      return bridge.fetchProviderModels({
        baseUrl: cmd.baseUrl,
        api: cmd.api,
        apiKey: cmd.apiKey,
        providerName: cmd.providerName,
      });

    // Settings (full pi settings)
    case "get_pi_settings":
      return bridge.getPiSettings();
    case "set_pi_setting":
      await bridge.setPiSetting(cmd.key, cmd.value);
      return null;
    case "set_pi_settings":
      await bridge.setPiSettings(cmd.entries);
      return null;

    // Resources
    case "reload_resources":
      await bridge.reloadResources();
      return null;
    case "get_themes":
      return bridge.getThemes();
    case "get_resource_status":
      return bridge.getResourceStatus();

    default:
      throw new Error(`Unknown command type: ${(cmd as { type: string }).type}`);
  }
}

// ===========================================================================
// Event Forwarding
// ===========================================================================


/**
 * Set up event forwarding from SessionBridge to renderer.
 *
 * Uses a getter for the current window so that forwarding survives
 * window close/reopen cycles on macOS (where the app stays alive
 * after all windows close and `activate` creates a new window).
 */
export function setupEventForwarding(
  getWin: () => WindowLike | null,
  singleSessionBridge: SessionBridge,
): void {
  if (eventForwardingSetup) return;
  eventForwardingSetup = true;

  // Forward ordinary session events. message_update events are coalesced on a
  // fixed 50ms window before crossing the transport boundary.
  const piEventCoalescer = new MessageUpdateCoalescer((event) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("pi-event", event);
    }
  });
  eventForwardingUnsubscribes.push(singleSessionBridge.onEvent((event) => {
    piEventCoalescer.push(event as AgentSessionEvent);
  }));
  eventForwardingUnsubscribes.push(() => piEventCoalescer.dispose());

  eventForwardingUnsubscribes.push(singleSessionBridge.onUserInputRequest((request) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("user-input-request", request);
    }
  }));

  eventForwardingUnsubscribes.push(singleSessionBridge.onUserInputDismissed((event) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("user-input-dismissed", event);
    }
  }));

  eventForwardingUnsubscribes.push(singleSessionBridge.onSessionsState((payload) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("pi-sessions-state", payload);
    }
  }));

  eventForwardingUnsubscribes.push(singleSessionBridge.onLifecycle("ready", () => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("pi-ready");
    }
  }));

  eventForwardingUnsubscribes.push(singleSessionBridge.onLifecycle("exit", (data) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("pi-exit", data);
    }
  }));

  eventForwardingUnsubscribes.push(singleSessionBridge.onLifecycle("error", (err) => {
    const win = getWin();
    if (win && !win.isDestroyed()) {
      win.webContents.send("pi-error", { message: err.message ?? String(err) });
    }
  }));

  eventForwardingUnsubscribes.push(
    subscribePlanEventForwarding(
      () => {
        const win = getWin();
        return win && !win.isDestroyed() ? win.webContents : null;
      },
      () => singleSessionBridge.getPlanController(),
    ),
  );

  eventForwardingUnsubscribes.push(
    subscribeTodoEventForwarding(
      () => {
        const win = getWin();
        return win && !win.isDestroyed() ? win.webContents : null;
      },
      () => singleSessionBridge.getTodoController(),
    ),
  );
}

export function teardownEventForwarding(): void {
  for (const unsubscribe of eventForwardingUnsubscribes.splice(0)) {
    try {
      unsubscribe();
    } catch (err) {
      console.error("[ipc] Error tearing down event forwarding:", err);
    }
  }
  eventForwardingSetup = false;
}

// ===========================================================================
// Team Command Dispatch
// ===========================================================================

const VALID_TEAM_COMMAND_TYPES = new Set([
  "create_roundtable",
  "get_state",
  "get_timeline",
  "get_attention",
  "get_open_items",
  "get_deliverables",
  "get_metrics",
  "post_user_message",
  "set_ordered_mode",
  "pause",
  "resume",
  "stop",
  "add_seat",
  "remove_seat",
  "update_seat_auth",
  "wake_seat",
  "mute_thread",
  "request_wrap_up",
  "revise_deliverable",
  "stance_on_deliverable",
  "export_markdown",
  "build_handoff",
  "get_inbox",
  "ack_attention",
  "respond_permission",
  "respond_exit",
  "set_settings",
  "downgrade_models",
  "list_presets",
  "save_preset",
  "delete_preset",
]);





export {
  executeTodoCommand,
  isTodoCommand,
  registerTodoIpcHandlers,
  resyncTodoEventForwarding,
  subscribeTodoEventForwarding,
} from "./ipc-todo-adapters.js";
