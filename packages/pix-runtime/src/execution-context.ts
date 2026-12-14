/**
 * Project execution context (lite): always local filesystem.
 * WSL backends were removed; environment.kind "windows" means non-WSL host
 * (including Linux/macOS). WSL project inputs are rejected.
 */

import type {
  ExecutionBackend,
  RuntimeEnvironmentContext,
} from "@earendil-works/pi-coding-agent";
import { basename, isAbsolute } from "node:path";
import type {
  ProjectLocation,
  ProjectLocationInput,
} from "./shared/project-location.js";

export interface ProjectExecutionContext {
  readonly location: ProjectLocation;
  readonly logicalCwd: string;
  readonly physicalCwd: string;
  readonly executionBackend?: ExecutionBackend;
  readonly runtimeEnvironmentOverride?: Partial<RuntimeEnvironmentContext>;
  /** Always false in the lite build (WSL removed). */
  readonly isWsl: boolean;
}

/** Kept for call-site compatibility; hooks are ignored. */
export interface ProjectExecutionContextHooks {
  resolver?: unknown;
  createBackend?: unknown;
  skipBackend?: boolean;
}

export async function resolveProjectLocation(
  input: ProjectLocationInput,
): Promise<ProjectLocation> {
  const env = input.environment;
  if (env.kind === "wsl") {
    throw new Error("WSL projects are not supported in pix-lite; open a local directory instead.");
  }
  const physicalPath = input.physicalPath ?? input.logicalPath;
  if (!physicalPath) {
    throw new Error("Project requires an absolute physicalPath (or logicalPath).");
  }
  if (!isAbsolute(physicalPath)) {
    throw new Error(`Project requires an absolute physical path; got "${physicalPath}".`);
  }
  if (input.logicalPath && input.logicalPath !== physicalPath) {
    throw new Error(
      `Project logicalPath must equal physicalPath; got logical="${input.logicalPath}", physical="${physicalPath}".`,
    );
  }
  const name = input.name ?? basename(physicalPath);
  return {
    path: physicalPath,
    physicalPath,
    name,
    environment: { kind: "windows" },
  };
}

export async function createProjectExecutionContext(
  location: ProjectLocation,
  _hooks?: ProjectExecutionContextHooks,
): Promise<ProjectExecutionContext> {
  if (location.environment.kind === "wsl") {
    throw new Error("WSL execution context is not supported in pix-lite.");
  }
  return {
    location,
    logicalCwd: location.path,
    physicalCwd: location.physicalPath,
    isWsl: false,
  };
}

export async function disposeProjectExecutionContext(
  context: ProjectExecutionContext | null,
): Promise<void> {
  if (!context) return;
  await context.executionBackend?.dispose?.();
}
