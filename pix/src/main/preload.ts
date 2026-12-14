/**
 * PixApi contract
 *
 * Former Electron preload bridge. The interface is kept so the Vue renderer
 * and IPC channel names stay stable; the HTTP/WebSocket transport implements
 * the same surface for the lite web host.
 */

import type {
  AgentSessionEvent,
  BtwAskResult,
  ExecutionEnvironmentInfo,
  GuiSettings,
  McpConfigInfo,
  McpResourceContent,
  McpResourceInfo,
  McpServerInfo,
  PixCommandResult,
  PlanCommand,
  PlanEvent,
  PlanRuntimeSnapshot,
  ProjectLocation,
  ProjectLocationInput,
  RequestUserInputDismissal,
  RequestUserInputRequest,
  ResolveProjectLocationResult,
  RpcCommand,
  SessionsStatePayload,
  SessionInfo,
} from "../shared/types.js";
import type { TodoCommand, TodoEvent, TodoSnapshot } from "@earendil-works/pix-runtime/shared/todo-types";

export interface PixApi {
  selectProject: () => Promise<string | null>;
  selectPiPath: () => Promise<string | null>;
  selectSessionFile: () => Promise<string | null>;
  selectChatFiles: () => Promise<string[]>;
  getPathForFile: (file: File) => string;

  openExternal: (url: string) => void;

  startPi: (location: ProjectLocation) => Promise<{ success: boolean; error?: string }>;
  stopPi: () => Promise<{ success: boolean }>;

  resolveProjectLocation: (input: ProjectLocationInput) => Promise<ResolveProjectLocationResult>;
  getExecutionEnvironment: () => Promise<ExecutionEnvironmentInfo | null>;

  sendCommand: <T = unknown>(command: RpcCommand) => Promise<{ success: boolean; data?: T; error?: string }>;
  sendCommandAsync: (command: RpcCommand) => Promise<{ success: boolean; error?: string }>;

  getSettings: () => Promise<GuiSettings>;
  setSettings: (settings: Partial<GuiSettings>) => Promise<{ success: boolean }>;

  detectPi: () => Promise<{ found: boolean; path: string; note?: string }>;
  getPiStderr: () => Promise<string>;
  isPiRunning: () => Promise<boolean>;

  onPiEvent: (callback: (event: AgentSessionEvent) => void) => () => void;
  onPiResponse: (callback: (response: unknown) => void) => () => void;
  onPiExit: (callback: (data: { code: number | null; signal: string | null; stderr: string }) => void) => () => void;
  onPiError: (callback: (err: { message: string }) => void) => () => void;
  onPiReady: (callback: () => void) => () => void;
  onUserInputRequest: (callback: (request: RequestUserInputRequest) => void) => () => void;
  onUserInputDismissed: (callback: (event: RequestUserInputDismissal) => void) => () => void;
  getPendingUserInputRequest: () => Promise<RequestUserInputRequest | null>;

  onSessionsState: (callback: (payload: SessionsStatePayload) => void) => () => void;
  getSessionsState: () => Promise<SessionsStatePayload>;

  listSessions: (location: ProjectLocation) => Promise<SessionInfo[]>;

  windowMinimize: () => Promise<void>;
  windowMaximize: () => Promise<void>;
  windowClose: () => Promise<void>;
  windowIsMaximized: () => Promise<boolean>;
  onWindowMaximizeChange: (callback: (maximized: boolean) => void) => () => void;

  getBackgroundTasks: () => Promise<Array<{ taskId: string; command: string; pid?: number; startedAt: number; status: string }>>;
  stopBackgroundTask: (taskId: string) => Promise<{ found: boolean }>;

  deleteSession: (sessionPath: string) => Promise<{ success: boolean; error?: string }>;

  mcpGetServers: () => Promise<McpServerInfo[]>;
  mcpGetConfig: () => Promise<McpConfigInfo>;
  mcpListResources: (serverName?: string) => Promise<McpResourceInfo[]>;
  mcpReadResource: (serverName: string | undefined, uri: string) => Promise<McpResourceContent>;

  checkForUpdates: () => Promise<{
    success: boolean;
    hasUpdate?: boolean;
    currentVersion?: string;
    latestVersion?: string;
    releaseNotes?: string;
    releaseDate?: string;
    error?: string;
  }>;
  downloadUpdate: () => Promise<{ success: boolean; error?: string }>;
  installUpdate: () => void;

  sendPlanCommand: (command: PlanCommand) => Promise<PixCommandResult<PlanRuntimeSnapshot | undefined>>;
  onPlanEvent: (callback: (event: PlanEvent) => void) => () => void;

  sendTodoCommand: (command: TodoCommand) => Promise<PixCommandResult<TodoSnapshot>>;
  onTodoEvent: (callback: (event: TodoEvent) => void) => () => void;

  btwAsk: (question: string) => Promise<BtwAskResult>;
  btwCancel: () => void;
}
