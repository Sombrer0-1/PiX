import type { ProjectInfo, ThinkingLevel } from "@earendil-works/pix-runtime/shared/project-location";

export interface TakeHerEyesSettings {
  enabled: boolean;
  provider?: string;
  modelId?: string;
}

// ============================================================================
// GUI settings
// ============================================================================

export interface GuiSettings {
  /** @deprecated No longer needed with direct AgentSession integration */
  piPath?: string;
  theme: string;
  recentProjects: ProjectInfo[];
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  takeHerEyes?: TakeHerEyesSettings;
  /** Settings schema version; migrated to 4 on first load (1.4.1). */
  schemaVersion?: number;
  /** 1.4.0: plan-mode model; undefined = inherit the session model. */
  planModel?: { provider: string; modelId: string };
  /** 1.4.0: plan-mode thinking level; undefined = inherit. */
  planThinkingLevel?: ThinkingLevel;
  /**
   * 1.4.0: anonymous product-analytics switch; defaults to false and is
   * independent of enableInstallTelemetry.
   */
  enableProductAnalytics?: boolean;
  /**
   * 仅用于全新空会话的初值。缺省 / undefined = false。resume 不使用。
   */
  defaultAcp?: boolean;
}

export type {
  ProjectEnvironment,
  ProjectLocation,
  ProjectInfo,
  ProjectLocationInput,
  WslSettings,
  WslDistroInfo,
  WslDistroListResult,
  ResolveProjectLocationResult,
  ExecutionEnvironmentInfo,
  ThinkingLevel,
} from "@earendil-works/pix-runtime/shared/project-location";


export function isProjectLocationLike(value: unknown): boolean {
  return !!value && typeof value === "object" && typeof (value as { physicalPath?: unknown }).physicalPath === "string";
}
