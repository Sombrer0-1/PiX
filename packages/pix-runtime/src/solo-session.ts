import { join } from "node:path";
import {
  AuthStorage,
  createActiveCompressionExtension,
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  type ExtensionFactory,
  type RequestUserInputHandler,
  type SessionManager,
  type SessionShutdownEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { McpAdapter } from "pi-mcp-adapter";
import type { ProjectExecutionContext } from "./execution-context.js";
import {
  isPlanRestrictedPhase,
  PlanController,
  type PlanControllerContext,
  type PlanDisposeReason,
  type PlanRestoreOptions,
  type PlanUserRequest,
} from "./plan/plan-controller.js";
import { createSubmitUserPlanTool, createUpdatePlanStepTool } from "./plan/plan-tools.js";
import { TodoController } from "./todo/todo-controller.js";
import { createTodoWriteTool } from "./todo/todo-tool.js";

export interface SoloSessionOptions {
  /** Lite runtime no longer mounts agent-task / workflow / subagent services. */
  runtime?: { taskService?: unknown; workflowCacheDir?: string };
  context: ProjectExecutionContext;
  sessionOptions: CreateAgentSessionOptions & { agentDir: string; sessionManager: SessionManager };
  mcpAdapter?: McpAdapter;
  cli?: { foregroundOnly: boolean };
  requestUserInput?: RequestUserInputHandler;
  preparePlanningPrompt?: (request: PlanUserRequest) => Promise<{
    text: string;
    options?: Parameters<AgentSession["prompt"]>[1];
  }>;
  resolvePlanningModel?: (session: AgentSession) => ReturnType<PlanControllerContext["resolvePlanningModel"]>;
  recordAuxiliaryUsage?: (usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }) => void;
  recordProductEvent?: (event: unknown) => void;
  hostTools?: (refs: { getSession: () => AgentSession | null; isPlanRestricted: () => boolean }) => {
    extensionFactories?: ExtensionFactory[];
    customTools?: ToolDefinition[];
  };
}

export interface SoloSessionCloseOptions {
  reason?: SessionShutdownEvent["reason"];
  targetSessionFile?: string;
  planReason?: PlanDisposeReason;
  appShuttingDown?: boolean;
  markInputClosing?: () => void;
  closeInput?: () => void;
  onBeforeParentClose?: () => void;
  disposeHostTools?: () => void | Promise<void>;
}

export interface SoloSession extends CreateAgentSessionResult {
  authStorage: AuthStorage;
  modelRegistry: ModelRegistry;
  planController: PlanController;
  todoController: TodoController;
  mcpAdapter: McpAdapter;
  initialize(options?: Pick<PlanRestoreOptions, "taskLinkHydration">): Promise<void>;
  suspendDelivery(): void;
  close(options?: SoloSessionCloseOptions): Promise<void>;
}

export function createSoloExtensionFactories(
  mcpAdapter: McpAdapter,
  getSessionManager: () => SessionManager,
): ExtensionFactory[] {
  return [(pi) => { mcpAdapter.register(pi); }, createActiveCompressionExtension(getSessionManager)];
}

export async function setSessionAcp(session: AgentSession, enabled: boolean): Promise<void> {
  if (session.isAcpLocked()) throw new Error("ACP_LOCKED");
  session.sessionManager.setAcp(enabled);
  await session.reload();
}

/**
 * Create a single-agent session without subagent / workflow / ralph / agent-task tools.
 * Plan and Todo tools remain available for collaborative writing.
 */
export async function createSoloSession(options: SoloSessionOptions): Promise<SoloSession> {
  const { context, sessionOptions } = options;
  const { agentDir, sessionManager } = sessionOptions;
  const authStorage = sessionOptions.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
  const modelRegistry = sessionOptions.modelRegistry ?? ModelRegistry.create(authStorage, join(agentDir, "models.json"));
  // Lite host is always local filesystem (WSL execution path removed).
  const mcpAdapter = options.mcpAdapter ?? new McpAdapter({ allowStdio: true });
  const requestUserInput: RequestUserInputHandler = options.requestUserInput ?? sessionOptions.requestUserInput ??
    (async (request) => ({ id: request.id, answers: {}, cancelled: true }));
  let parent: AgentSession | null = null;
  let resourceLoader = sessionOptions.resourceLoader;
  let closing: Promise<void> | undefined;

  const planController = new PlanController({
    persistForegroundTaskResult: false,
    getSession: () => parent!,
    getSessionManager: () => sessionManager,
    getProjectLocation: () => context.location,
    getExecutionContext: () => context,
    getExecutionMode: () => parent?.settingsManager.getExecutionMode() ?? "approval",
    resolvePlanningModel: () => {
      if (!parent) return { error: "no active session" };
      if (options.resolvePlanningModel) return options.resolvePlanningModel(parent);
      if (!parent.model) return { error: "the session has no active model" };
      return { model: parent.model, thinkingLevel: parent.thinkingLevel };
    },
    promptPlanningRequest: async (request) => {
      const prepared = await options.preparePlanningPrompt?.(request);
      if (!parent) throw new Error("No active session.");
      await parent.prompt(prepared?.text ?? request.text, prepared?.options);
    },
    requestUserInput,
    recordProductEvent: (event) => options.recordProductEvent?.(event as never),
  });
  const todoController = new TodoController(() => sessionManager.getSessionId());

  const suspendDelivery = (): void => {
    // No agent-task delivery sink in lite build.
  };

  const close = (closeOptions: SoloSessionCloseOptions = {}): Promise<void> => {
    return closing ??= (async () => {
      suspendDelivery();
      try {
        const planDispose = planController.dispose(closeOptions.planReason ?? (closeOptions.appShuttingDown ? "app_shutdown" : "session_close"));
        todoController.dispose();
        closeOptions.markInputClosing?.();
        closeOptions.closeInput?.();
        const hostDispose = Promise.resolve().then(closeOptions.disposeHostTools);
        const errors = (await Promise.allSettled([planDispose, hostDispose]))
          .filter((result) => result.status === "rejected")
          .map((result) => (result as PromiseRejectedResult).reason);
        if (errors.length > 0) throw new AggregateError(errors, "Solo session cleanup failed");
      } finally {
        try {
          closeOptions.onBeforeParentClose?.();
          sessionManager.flushIfHasUserMessages();
        } finally {
          try {
            await parent?.dispose({ reason: closeOptions.reason, targetSessionFile: closeOptions.targetSessionFile });
          } finally {
            await mcpAdapter.dispose();
          }
        }
      }
    })();
  };

  try {
    const hostTools = options.hostTools?.({
      getSession: () => parent,
      isPlanRestricted: () => isPlanRestrictedPhase(planController.getSnapshot().phase),
    });
    if (!resourceLoader) {
      resourceLoader = new DefaultResourceLoader({
        cwd: context.physicalCwd,
        agentDir,
        settingsManager: sessionOptions.settingsManager,
        extensionFactories: [
          ...createSoloExtensionFactories(mcpAdapter, () => sessionManager),
          ...hostTools?.extensionFactories ?? [],
        ],
      });
      await resourceLoader.reload();
    }
    const result = await createAgentSession({
      ...sessionOptions,
      cwd: context.physicalCwd,
      runtimeCwd: context.logicalCwd,
      executionBackend: context.executionBackend,
      runtimeEnvironmentOverride: context.runtimeEnvironmentOverride,
      authStorage,
      modelRegistry,
      resourceLoader,
      requestUserInput,
      excludeTools: sessionOptions.excludeTools,
      customTools: [
        ...sessionOptions.customTools ?? [],
        createSubmitUserPlanTool({ controller: planController }) as ToolDefinition,
        createUpdatePlanStepTool({ controller: planController }) as ToolDefinition,
        createTodoWriteTool(todoController) as ToolDefinition,
        ...hostTools?.customTools ?? [],
      ],
      hostToolPolicyOverride: (input) => planController.decideToolPolicy(input) ?? sessionOptions.hostToolPolicyOverride?.(input),
    });
    parent = result.session;
    return {
      ...result,
      authStorage,
      modelRegistry,
      planController,
      todoController,
      mcpAdapter,
      initialize: async () => {
        const entries = sessionManager.getEntries();
        await planController.restoreFromHistory(entries, { taskLinkHydration: "session_reopen" });
      },
      suspendDelivery,
      close,
    };
  } catch (error) {
    await close({ planReason: "host_disposed" });
    throw error;
  }
}
