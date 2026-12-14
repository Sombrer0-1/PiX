/**
 * Browser PixApi bridge: HTTP invoke + WebSocket events.
 * Installed as window.pixApi before the Vue app mounts.
 */

import type { PixApi } from "../../main/preload";

type IpcResponse = { success: boolean; data?: unknown; error?: string };

function apiBase(): string {
  const configured = (import.meta as any).env?.VITE_PIX_API_BASE as string | undefined;
  if (configured) return configured.replace(/\/$/, "");
  // Prefer same-origin (Vite proxy in dev, or backend static in prod).
  return "";
}

function wsUrl(): string {
  const base = apiBase();
  if (base) {
    const u = new URL(base);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = "/ws";
    u.search = "";
    u.hash = "";
    return u.toString();
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws`;
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const res = await fetch(`${apiBase()}/api/ipc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channel, args }),
  });
  if (!res.ok) {
    throw new Error(`IPC HTTP ${res.status}`);
  }
  const body = (await res.json()) as IpcResponse;
  // Transport-level failure (handler threw). Handler-returned {success:false}
  // still arrives as body.success === true with data holding that object.
  if (!body.success) {
    throw new Error(body.error || "IPC invoke failed");
  }
  return body.data;
}

async function invokeResult<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  return (await invoke(channel, ...args)) as T;
}

type Listener = (...args: unknown[]) => void;

class EventBus {
  private listeners = new Map<string, Set<Listener>>();
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private intentionalClose = false;

  start(): void {
    this.intentionalClose = false;
    this.connect();
  }

  stop(): void {
    this.intentionalClose = true;
    if (this.reconnectTimer != null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  private connect(): void {
    try {
      const ws = new WebSocket(wsUrl());
      this.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { channel?: string; args?: unknown[] };
          if (!msg.channel) return;
          const set = this.listeners.get(msg.channel);
          if (!set) return;
          const args = Array.isArray(msg.args) ? msg.args : [];
          for (const cb of [...set]) {
            try {
              cb(...args);
            } catch (err) {
              console.error("[web-bridge] listener error", err);
            }
          }
        } catch (err) {
          console.warn("[web-bridge] bad event", err);
        }
      };
      ws.onclose = () => {
        this.ws = null;
        if (!this.intentionalClose) {
          this.reconnectTimer = window.setTimeout(() => this.connect(), 1500);
        }
      };
      ws.onerror = () => {
        // onclose will reconnect
      };
    } catch (err) {
      console.error("[web-bridge] ws connect failed", err);
      this.reconnectTimer = window.setTimeout(() => this.connect(), 2000);
    }
  }

  on(channel: string, callback: Listener): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(callback);
    return () => {
      set!.delete(callback);
    };
  }
}

async function uploadFile(file: File): Promise<string> {
  const form = new FormData();
  form.append("file", file, file.name);
  const res = await fetch(`${apiBase()}/api/upload`, { method: "POST", body: form });
  if (!res.ok) throw new Error(`Upload failed: HTTP ${res.status}`);
  const body = (await res.json()) as { success?: boolean; path?: string; error?: string };
  if (!body.success || !body.path) throw new Error(body.error || "Upload failed");
  return body.path;
}

export function installWebPixApi(): PixApi {
  const bus = new EventBus();
  bus.start();

  const pathCache = new WeakMap<File, string>();

  const api = {
    selectProject: () => invokeResult<string | null>("select-project"),
    selectPiPath: async () => null,
    selectSessionFile: () => invokeResult<string | null>("select-session-file"),
    selectChatFiles: () => invokeResult<string[]>("select-chat-files"),
    getPathForFile: (file: File) => {
      const cached = pathCache.get(file);
      if (cached) return cached;
      // Synchronous API in Electron; in browser we return "" and callers that
      // need a path should use upload via selectChatFiles / drag handlers that
      // call uploadAttachment. CenterPanel drag uses getPathForFile — we patch
      // a best-effort sync cache filled by uploadAttachment.
      return "";
    },
    uploadAttachment: async (file: File) => {
      const path = await uploadFile(file);
      pathCache.set(file, path);
      return path;
    },

    openExternal: (url: string) => {
      void invoke("open-external", url);
    },

    startPi: (location) => invokeResult("start-pi", location),
    stopPi: () => invokeResult("stop-pi"),
    startTeamRuntime: async () => ({ success: false, error: "团队功能已移除此精简版" }),
    stopTeamRuntime: async () => ({ success: true }),
    hasTeamSnapshot: async () => false,
    hasLegacyTeamSnapshot: async () => false,
    ackLegacyTeamSnapshot: async () => ({ success: true }),
    getWorkspaceMode: async () => "solo" as const,
    setWorkspaceMode: async () => {},

    listWslDistros: () => invokeResult("list-wsl-distros"),
    resolveProjectLocation: (input) => invokeResult("resolve-project-location", input),
    getExecutionEnvironment: () => invokeResult("get-execution-environment"),

    sendCommand: <T = unknown>(command: unknown) => invokeResult<{ success: boolean; data?: T; error?: string }>("rpc-command", command).then((r) => {
      // rpc-command handler already returns {success, data, error}
      if (r && typeof r === "object" && "success" in (r as object)) return r as { success: boolean; data?: T; error?: string };
      return { success: true, data: r as T };
    }).catch((err) => ({ success: false, error: err instanceof Error ? err.message : String(err) })),
    sendCommandAsync: (command) => invokeResult("rpc-command-async", command),

    getSettings: () => invokeResult("get-settings"),
    setSettings: (settings) => invokeResult("set-settings", settings),

    detectPi: () => invokeResult("detect-pi"),
    getPiStderr: () => invokeResult("get-pi-stderr"),
    isPiRunning: () => invokeResult("is-pi-running"),
    isTeamLeaderRunning: async () => false,

    onPiEvent: (cb) => bus.on("pi-event", cb as Listener),
    onPiResponse: (cb) => bus.on("pi-response", cb as Listener),
    onPiExit: (cb) => bus.on("pi-exit", cb as Listener),
    onPiError: (cb) => bus.on("pi-error", cb as Listener),
    onPiReady: (cb) => bus.on("pi-ready", cb as Listener),
    onUserInputRequest: (cb) => bus.on("user-input-request", cb as Listener),
    onUserInputDismissed: (cb) => bus.on("user-input-dismissed", cb as Listener),
    getPendingUserInputRequest: () => invokeResult("get-pending-user-input-request"),
    getTeamLeaderPendingUserInputRequest: async () => null,

    onSessionsState: (cb) => bus.on("pi-sessions-state", cb as Listener),
    getSessionsState: () => invokeResult("get-sessions-state"),
    onTeamLeaderEvent: () => () => {},
    onTeamLeaderExit: () => () => {},
    onTeamLeaderError: () => () => {},
    onTeamLeaderReady: () => () => {},
    onTeamLeaderUserInputRequest: () => () => {},
    onTeamLeaderUserInputDismissed: () => () => {},

    listSessions: (location) => invokeResult("list-sessions", location),
    listTeamLeaderSessions: async () => [],

    windowMinimize: async () => {},
    windowMaximize: async () => {},
    windowClose: async () => {},
    windowIsMaximized: async () => false,
    onWindowMaximizeChange: () => () => {},

    getBackgroundTasks: () => invokeResult("get-background-tasks"),
    stopBackgroundTask: (taskId) => invokeResult("stop-background-task", taskId),

    deleteSession: (sessionPath) => invokeResult("delete-session", sessionPath),

    mcpGetServers: () => invokeResult("mcp-get-servers"),
    mcpGetConfig: () => invokeResult("mcp-get-config"),
    mcpListResources: (serverName?) => invokeResult("mcp-list-resources", serverName),
    mcpReadResource: (serverName, uri) => invokeResult("mcp-read-resource", serverName, uri),

    checkForUpdates: async () => ({ success: true, hasUpdate: false }),
    downloadUpdate: async () => ({ success: false, error: "网页版不支持自动更新" }),
    installUpdate: () => {},

    sendTeamCommand: async () => ({ success: false, error: "团队功能已移除此精简版", code: "feature_removed" }),
    sendTeamLeaderCommand: async () => ({ success: false, error: "团队功能已移除此精简版" }),
    sendTeamLeaderCommandAsync: async () => ({ success: false, error: "团队功能已移除此精简版" }),
    onTeamEvent: () => () => {},

    sendPlanCommand: (command) => invokeResult("plan-command", command),
    onPlanEvent: (cb) => bus.on("plan-event", cb as Listener),

    sendTodoCommand: (command) => invokeResult("todo-command", command),
    onTodoEvent: (cb) => bus.on("todo-event", cb as Listener),

    sendWorkflowCommand: async () => ({ success: false, error: "Workflow 已移除此精简版" }),
    onWorkflowEvent: () => () => {},

    sendAgentTaskCommand: async () => ({ success: false, error: "Agent Task 已移除此精简版" }),
    onAgentTaskEvent: () => () => {},
    onAgentTaskInputRequest: () => () => {},
    getPendingAgentTaskInputRequests: async () => [],

    getTeamLeaderBackgroundTasks: async () => [],
    stopTeamLeaderBackgroundTask: async () => ({ found: false }),
    teamLeaderMcpGetServers: async () => [],
    teamLeaderMcpGetConfig: async () => ({ configPaths: [], errors: [] }),
    teamLeaderMcpListResources: async () => [],
    teamLeaderMcpReadResource: async () => ({ server: "", contents: [] }),

    btwAsk: (question) => invokeResult("btw-ask", question),
    btwCancel: () => { void invoke("btw-cancel"); },

    gitGetStatus: (location) => invokeResult("git-get-status", location),
    gitOpenFolder: (location) => invokeResult("git-open-folder", location),

    sendComputerUseCommand: async () => ({ success: false, error: "电脑操控已移除此精简版" }),
    onComputerUseEvent: () => () => {},
  } as PixApi & { uploadAttachment: (file: File) => Promise<string> };

  (window as any).pixApi = api;
  (window as any).__pixWebBridge = { bus, apiBase: apiBase() };
  return api;
}
