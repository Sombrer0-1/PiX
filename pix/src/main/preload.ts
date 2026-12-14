/**
 * PixApi contract
 *
 * Former Electron preload bridge. The interface is kept so the Vue renderer
 * and IPC channel names stay stable; a later HTTP/WebSocket transport can
 * implement the same surface.
 */

import type {
  AgentSessionEvent,
  AgentTaskCommandDataV15,
  AgentTaskCommandV15,
  AgentTaskEvent,
  AgentTaskInputRequest,
  BtwAskResult,
  ExecutionEnvironmentInfo,
  GitWorkdirSnapshot,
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
  TeamCommand,
  TeamEvent,
  WorkflowCommand,
  WorkflowEvent,
  WorkflowViewState,
  WslDistroListResult,
} from "../shared/types.js";
import type { ComputerUseCommand, ComputerUseEvent, ComputerUseSnapshot } from "../shared/computer-use-types.js";
import type { TodoCommand, TodoEvent, TodoSnapshot } from "@earendil-works/pix-runtime/shared/todo-types";

export interface PixApi {
  // File dialogs
  selectProject: () => Promise<string | null>;
  selectPiPath: () => Promise<string | null>;
  selectSessionFile: () => Promise<string | null>;
  selectChatFiles: () => Promise<string[]>;
  getPathForFile: (file: File) => string;

  // External links
  openExternal: (url: string) => void;

  // Pi lifecycle
  startPi: (location: ProjectLocation) => Promise<{ success: boolean; error?: string }>;
  stopPi: () => Promise<{ success: boolean }>;
  startTeamRuntime: (location: ProjectLocation) => Promise<{ success: boolean; error?: string }>;
  stopTeamRuntime: () => Promise<{ success: boolean }>;
  hasTeamSnapshot: (location: ProjectLocation) => Promise<boolean>;
  hasLegacyTeamSnapshot: (location: ProjectLocation) => Promise<boolean>;
  ackLegacyTeamSnapshot: (location: ProjectLocation) => Promise<{ success: boolean; error?: string }>;
  getWorkspaceMode: (location: ProjectLocation) => Promise<"team" | "solo" | null>;
  setWorkspaceMode: (location: ProjectLocation, mode: "team" | "solo") => Promise<void>;

  // Project location, distro & execution environment
  listWslDistros: () => Promise<WslDistroListResult>;
  resolveProjectLocation: (input: ProjectLocationInput) => Promise<ResolveProjectLocationResult>;
  getExecutionEnvironment: () => Promise<ExecutionEnvironmentInfo | null>;

  // RPC commands
  sendCommand: <T = unknown>(command: RpcCommand) => Promise<{ success: boolean; data?: T; error?: string }>;
  sendCommandAsync: (command: RpcCommand) => Promise<{ success: boolean; error?: string }>;

  // Settings
  getSettings: () => Promise<GuiSettings>;
  setSettings: (settings: Partial<GuiSettings>) => Promise<{ success: boolean }>;

  // Pi detection
  detectPi: () => Promise<{ found: boolean; path: string; note?: string }>;
  getPiStderr: () => Promise<string>;
  isPiRunning: () => Promise<boolean>;
  isTeamLeaderRunning: () => Promise<boolean>;

  // Event subscriptions
  onPiEvent: (callback: (event: AgentSessionEvent) => void) => () => void;
  onPiResponse: (callback: (response: unknown) => void) => () => void;
  onPiExit: (callback: (data: { code: number | null; signal: string | null; stderr: string }) => void) => () => void;
  onPiError: (callback: (err: { message: string }) => void) => () => void;
  onPiReady: (callback: () => void) => () => void;
  onUserInputRequest: (callback: (request: RequestUserInputRequest) => void) => () => void;
  onUserInputDismissed: (callback: (event: RequestUserInputDismissal) => void) => () => void;
  getPendingUserInputRequest: () => Promise<RequestUserInputRequest | null>;
  getTeamLeaderPendingUserInputRequest: () => Promise<RequestUserInputRequest | null>;

  // Background live sessions (Stage B)
  onSessionsState: (callback: (payload: SessionsStatePayload) => void) => () => void;
  getSessionsState: () => Promise<SessionsStatePayload>;
  onTeamLeaderEvent: (callback: (event: AgentSessionEvent) => void) => () => void;
  onTeamLeaderExit: (callback: (data: { code: number | null; signal: string | null; stderr: string }) => void) => () => void;
  onTeamLeaderError: (callback: (err: { message: string }) => void) => () => void;
  onTeamLeaderReady: (callback: () => void) => () => void;
  onTeamLeaderUserInputRequest: (callback: (request: RequestUserInputRequest) => void) => () => void;
  onTeamLeaderUserInputDismissed: (callback: (event: RequestUserInputDismissal) => void) => () => void;

  // Session management
  listSessions: (location: ProjectLocation) => Promise<SessionInfo[]>;
  listTeamLeaderSessions: (location: ProjectLocation) => Promise<SessionInfo[]>;

  // Window controls (frameless window)
  windowMinimize: () => Promise<void>;
  windowMaximize: () => Promise<void>;
  windowClose: () => Promise<void>;
  windowIsMaximized: () => Promise<boolean>;
  onWindowMaximizeChange: (callback: (maximized: boolean) => void) => () => void;

  // Background tasks
  getBackgroundTasks: () => Promise<Array<{ taskId: string; command: string; pid?: number; startedAt: number; status: string }>>;
  stopBackgroundTask: (taskId: string) => Promise<{ found: boolean }>;

  // Session management
  deleteSession: (sessionPath: string) => Promise<{ success: boolean; error?: string }>;

  // MCP queries
  mcpGetServers: () => Promise<McpServerInfo[]>;
  mcpGetConfig: () => Promise<McpConfigInfo>;
  mcpListResources: (serverName?: string) => Promise<McpResourceInfo[]>;
  mcpReadResource: (serverName: string | undefined, uri: string) => Promise<McpResourceContent>;

  // Auto update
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

  // Team commands
  sendTeamCommand: <T = unknown>(command: TeamCommand) => Promise<{ success: boolean; data?: T; error?: string; code?: string }>;
  sendTeamLeaderCommand: <T = unknown>(command: RpcCommand) => Promise<{ success: boolean; data?: T; error?: string }>;

  // Plan commands (PiX 1.4.0)
  sendPlanCommand: (command: PlanCommand) => Promise<PixCommandResult<PlanRuntimeSnapshot | undefined>>;
  onPlanEvent: (callback: (event: PlanEvent) => void) => () => void;

  // Todo commands (R3)
  sendTodoCommand: (command: TodoCommand) => Promise<PixCommandResult<TodoSnapshot>>;
  onTodoEvent: (callback: (event: TodoEvent) => void) => () => void;

  // Workflow commands (PiX 1.4.3)
  sendWorkflowCommand: (command: WorkflowCommand) => Promise<PixCommandResult<WorkflowViewState[]>>;
  onWorkflowEvent: (callback: (event: WorkflowEvent) => void) => () => void;

  // Agent task commands (PiX 1.4.1 + 1.4.2 R2/R3 + 1.5 V15; the data shape is
  // narrowed per command type - get_all returns the AgentTaskListSnapshot since
  // R2, recovery commands arrive with R3, the task-center transcript/log
  // commands arrive with the V15 union)
  sendAgentTaskCommand<C extends AgentTaskCommandV15>(command: C): Promise<PixCommandResult<AgentTaskCommandDataV15<C>>>;
  onAgentTaskEvent: (callback: (event: AgentTaskEvent) => void) => () => void;
  onAgentTaskInputRequest: (callback: (request: AgentTaskInputRequest) => void) => () => void;
  getPendingAgentTaskInputRequests: () => Promise<AgentTaskInputRequest[]>;
  sendTeamLeaderCommandAsync: (command: RpcCommand) => Promise<{ success: boolean; error?: string }>;
  onTeamEvent: (callback: (event: TeamEvent) => void) => () => void;

  // Team leader background tasks and MCP queries
  getTeamLeaderBackgroundTasks: () => Promise<Array<{ taskId: string; command: string; pid?: number; startedAt: number; status: string }>>;
  stopTeamLeaderBackgroundTask: (taskId: string) => Promise<{ found: boolean }>;
  teamLeaderMcpGetServers: () => Promise<McpServerInfo[]>;
  teamLeaderMcpGetConfig: () => Promise<McpConfigInfo>;
  teamLeaderMcpListResources: (serverName?: string) => Promise<McpResourceInfo[]>;
  teamLeaderMcpReadResource: (serverName: string | undefined, uri: string) => Promise<McpResourceContent>;

  // Side questions (/btw, PiX 1.5.0)
  btwAsk: (question: string) => Promise<BtwAskResult>;
  btwCancel: () => void; // invoke("btw-cancel"), fire-and-forget

  // Git workdir panel (PiX 1.5.0)
  gitGetStatus: (location: ProjectLocation) => Promise<GitWorkdirSnapshot>;
  gitOpenFolder: (location: ProjectLocation) => Promise<{ success: boolean; error?: string }>;

  // Computer use commands (PiX 1.5.0)
  sendComputerUseCommand: (command: ComputerUseCommand) => Promise<PixCommandResult<ComputerUseSnapshot>>;
  onComputerUseEvent: (callback: (event: ComputerUseEvent) => void) => () => void;
}
