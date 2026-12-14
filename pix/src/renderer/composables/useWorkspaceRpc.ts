import { computed } from "vue";
import { useRpc } from "./useRpc";
import type {
  AuthStatusMap,
  ClipboardImage,
  ModelInfo,
  McpConfigInfo,
  McpResourceContent,
  McpResourceInfo,
  McpServerInfo,
  ResourceStatus,
  RpcCommand,
  RpcSessionState,
  RpcSlashCommand,
  SessionStats,
  ThemeInfo,
  ThinkingLevel,
  TreeEntry,
  UserMessageForForking,
} from "@/types/rpc";
import type { CustomApi, CustomProviderConfig, FetchProviderModelsResult } from "@shared/custom-providers";

/** Solo-only workspace RPC facade (team mode removed). */
export function useWorkspaceRpc() {
  const singleRpc = useRpc();

  return {
    piStatus: computed(() => singleRpc.piStatus.value),
    sessionState: computed<RpcSessionState | null>(() => singleRpc.sessionState.value),
    availableModels: computed<ModelInfo[]>(() => singleRpc.availableModels.value),
    commands: computed<RpcSlashCommand[]>(() => singleRpc.commands.value),
    sessionStats: computed<SessionStats | null>(() => singleRpc.sessionStats.value),
    stderr: computed(() => singleRpc.stderr.value),
    lastError: computed(() => singleRpc.lastError.value),
    isRunning: computed(() => singleRpc.isRunning.value),
    isStreaming: computed(() => singleRpc.isStreaming.value),
    stopRequested: computed(() => singleRpc.stopRequested.value),
    executionEnvironment: computed(() => singleRpc.executionEnvironment.value),
    isConnected: computed(() => singleRpc.isConnected.value),
    getBackgroundTasks: () => singleRpc.getBackgroundTasks(),
    stopBackgroundTask: (taskId: string) => singleRpc.stopBackgroundTask(taskId),
    mcpGetServers: (): Promise<McpServerInfo[]> => singleRpc.mcpGetServers(),
    mcpGetConfig: (): Promise<McpConfigInfo> => singleRpc.mcpGetConfig(),
    mcpListResources: (serverName?: string): Promise<McpResourceInfo[]> => singleRpc.mcpListResources(serverName),
    mcpReadResource: (serverName: string | undefined, uri: string): Promise<McpResourceContent> =>
      singleRpc.mcpReadResource(serverName, uri),
    sendCommand: <T = unknown>(command: RpcCommand): Promise<T | null> => singleRpc.sendCommand<T>(command),
    sendCommandAsync: (command: RpcCommand): Promise<void> => singleRpc.sendCommandAsync(command),
    sendPrompt: (message: string, filePaths?: string[], images?: ClipboardImage[]): Promise<void> =>
      singleRpc.sendPrompt(message, filePaths, images),
    abort: (): Promise<void> => singleRpc.abort(),
    abortRetry: (): Promise<void> => singleRpc.abortRetry(),
    newSession: (): Promise<{ cancelled: boolean } | null> => singleRpc.newSession(),
    switchSession: (sessionPath: string): Promise<{ cancelled: boolean } | null> => singleRpc.switchSession(sessionPath),
    getMessages: (): Promise<unknown[] | null> => singleRpc.getMessages(),
    setModel: (provider: string, modelId: string): Promise<void> => singleRpc.setModel(provider, modelId),
    cycleModel: (direction: "forward" | "backward" = "forward"): Promise<void> => singleRpc.cycleModel(direction),
    setThinkingLevel: (level: ThinkingLevel): Promise<void> => singleRpc.setThinkingLevel(level),
    setSessionName: (name: string): Promise<void> => singleRpc.setSessionName(name),
    refreshState: (): Promise<void> => singleRpc.refreshState(),
    refreshCommands: (): Promise<void> => singleRpc.refreshCommands(),
    refreshModels: (): Promise<void> => singleRpc.refreshModels(),
    refreshSessionStats: (): Promise<void> => singleRpc.refreshSessionStats(),
    scheduleSessionStatsRefresh: (): void => singleRpc.scheduleSessionStatsRefresh(),
    getAvailableThinkingLevels: (): Promise<ThinkingLevel[] | null> => singleRpc.getAvailableThinkingLevels(),
    supportsThinking: (): Promise<boolean | null> => singleRpc.supportsThinking(),
    setScopedModels: (patterns: string[]): Promise<void> => singleRpc.setScopedModels(patterns),
    getScopedModels: (): Promise<ModelInfo[] | null> => singleRpc.getScopedModels(),
    getAuthStatus: (): Promise<AuthStatusMap | null> => singleRpc.getAuthStatus(),
    setApiKey: (provider: string, key: string): Promise<void> => singleRpc.setApiKey(provider, key),
    getCustomProviders: () => singleRpc.getCustomProviders(),
    setCustomProviders: (providers: Record<string, CustomProviderConfig>) => singleRpc.setCustomProviders(providers),
    fetchProviderModels: (params: {
      baseUrl: string;
      api: CustomApi;
      apiKey?: string;
      providerName?: string;
    }): Promise<FetchProviderModelsResult | null> => singleRpc.fetchProviderModels(params),
    removeAuth: (provider: string): Promise<void> => singleRpc.removeAuth(provider),
    getPiSettings: (): Promise<Record<string, unknown> | null> => singleRpc.getPiSettings(),
    setPiSetting: (key: string, value: unknown): Promise<void> => singleRpc.setPiSetting(key, value),
    setPiSettings: (entries: Array<{ key: string; value: unknown }>): Promise<void> => singleRpc.setPiSettings(entries),
    forkSession: (entryId: string, position: "before" | "at" = "before", label?: string): Promise<{ cancelled: boolean } | null> =>
      singleRpc.forkSession(entryId, position, label),
    cloneSession: (): Promise<{ cancelled: boolean } | null> => singleRpc.cloneSession(),
    getTree: (): Promise<TreeEntry[] | null> => singleRpc.getTree(),
    getUserMessagesForForking: (): Promise<UserMessageForForking[] | null> => singleRpc.getUserMessagesForForking(),
    navigateTree: (
      targetId: string,
      options?: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string },
    ): Promise<{ cancelled: boolean } | null> => singleRpc.navigateTree(targetId, options),
    exportHtml: (outputPath?: string): Promise<string | null> => singleRpc.exportHtml(outputPath),
    exportJsonl: (outputPath?: string): Promise<string | null> => singleRpc.exportJsonl(outputPath),
    setSteeringMode: (mode: "all" | "one-at-a-time"): Promise<void> => singleRpc.setSteeringMode(mode),
    setFollowUpMode: (mode: "all" | "one-at-a-time"): Promise<void> => singleRpc.setFollowUpMode(mode),
    compact: (customInstructions?: string): Promise<void> => singleRpc.compact(customInstructions),
    setAcp: (enabled: boolean): Promise<void> => singleRpc.setAcp(enabled),
    reloadResources: (): Promise<void> => singleRpc.reloadResources(),
    getThemes: (): Promise<ThemeInfo[] | null> => singleRpc.getThemes(),
    getResourceStatus: (): Promise<ResourceStatus | null> => singleRpc.getResourceStatus(),
  };
}
