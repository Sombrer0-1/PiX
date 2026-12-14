/**
 * GUI Settings Store
 *
 * Persistent storage for PiX GUI settings as JSON on disk.
 * Replaces the former electron-store backend; file name stays pix-settings.json.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type {
  GuiSettings,
  ProjectInfo,
  ThinkingLevel,
} from "../shared/types.js";

const SCHEMA_VERSION = 4;
const STORE_FILE = "pix-settings.json";
const defaultSettings: GuiSettings = {
  theme: "light",
  recentProjects: [],
  defaultProvider: undefined,
  defaultModel: undefined,
  defaultThinkingLevel: "xhigh",
  takeHerEyes: { enabled: false },
  // schemaVersion is intentionally NOT in defaults so a missing/old store file
  // is detectable and migrated; migrate() writes it once.
};

export interface SettingsStoreOptions {
  /** Override the settings config directory (for tests). */
  cwd?: string;
}

function defaultConfigDir(): string {
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "pix");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "pix");
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pix");
}

/**
 * Migrate a single persisted recent-project entry to the local-only shape.
 *
 * Missing or WSL environments become `{ kind: "windows" }` keyed by
 * physicalPath (or path when physicalPath was never stored). Malformed
 * records are dropped. The lite host cannot open a WSL distro.
 */
function migrateProjectInfo(entry: unknown): ProjectInfo | null {
  if (!entry || typeof entry !== "object") return null;
  const r = entry as Record<string, unknown>;
  if (
    typeof r.path !== "string" ||
    typeof r.name !== "string" ||
    typeof r.lastOpened !== "number" ||
    typeof r.sessionCount !== "number"
  ) {
    return null;
  }
  const physicalPath = typeof r.physicalPath === "string" ? r.physicalPath : r.path;
  return {
    path: physicalPath,
    physicalPath,
    name: r.name,
    environment: { kind: "windows" },
    lastOpened: r.lastOpened,
    sessionCount: r.sessionCount,
  };
}

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

export interface WebGuiChanges {
  defaultProvider?: string | null;
  defaultModel?: string | null;
  defaultThinkingLevel?: ThinkingLevel;
  defaultAcp?: boolean;
  takeHerEyes?: NonNullable<GuiSettings["takeHerEyes"]>;
}

class JsonSettingsBackend {
  private readonly filePath: string;
  private data: Partial<GuiSettings>;
  private unreadable = false;

  constructor(cwd: string) {
    mkdirSync(cwd, { recursive: true });
    this.filePath = join(cwd, STORE_FILE);
    this.data = this.load();
  }

  private load(): Partial<GuiSettings> {
    if (!existsSync(this.filePath)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.unreadable = true;
        return {};
      }
      return raw as Partial<GuiSettings>;
    } catch {
      this.unreadable = true;
      return {};
    }
  }

  private flush(): void {
    if (this.unreadable) {
      throw new Error("设置文件无法读取，已停止写入");
    }
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    try {
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // 临时文件清不掉时，原文件仍在。
      }
      throw err;
    }
  }

  private commit(mutate: (data: Partial<GuiSettings>) => void): void {
    if (this.unreadable) {
      throw new Error("设置文件无法读取，已停止写入");
    }
    const previous = this.data;
    const next: Partial<GuiSettings> = { ...previous };
    mutate(next);
    this.data = next;
    try {
      this.flush();
    } catch (err) {
      this.data = previous;
      throw err;
    }
  }

  get readable(): boolean {
    return !this.unreadable;
  }

  get store(): Partial<GuiSettings> {
    return this.data;
  }

  get<K extends keyof GuiSettings>(key: K): GuiSettings[K] {
    if (Object.hasOwn(this.data, key)) {
      return this.data[key] as GuiSettings[K];
    }
    return defaultSettings[key];
  }

  set<K extends keyof GuiSettings>(key: K, value: GuiSettings[K]): void {
    this.commit((data) => {
      data[key] = value;
    });
  }

  delete<K extends keyof GuiSettings>(key: K): void {
    this.commit((data) => {
      delete data[key];
    });
  }

  mergeWeb(changes: WebGuiChanges): void {
    this.commit((data) => {
      if (Object.hasOwn(changes, "defaultProvider")) {
        if (changes.defaultProvider === null || changes.defaultProvider === undefined) delete data.defaultProvider;
        else data.defaultProvider = changes.defaultProvider;
      }
      if (Object.hasOwn(changes, "defaultModel")) {
        if (changes.defaultModel === null || changes.defaultModel === undefined) delete data.defaultModel;
        else data.defaultModel = changes.defaultModel;
      }
      if (Object.hasOwn(changes, "defaultThinkingLevel") && changes.defaultThinkingLevel && THINKING_LEVELS.has(changes.defaultThinkingLevel)) {
        data.defaultThinkingLevel = changes.defaultThinkingLevel;
      }
      if (Object.hasOwn(changes, "defaultAcp") && typeof changes.defaultAcp === "boolean") {
        data.defaultAcp = changes.defaultAcp;
      }
      if (Object.hasOwn(changes, "takeHerEyes") && changes.takeHerEyes) {
        data.takeHerEyes = changes.takeHerEyes;
      }
    });
  }
}

export class SettingsStore {
  private store: JsonSettingsBackend;

  constructor(options?: SettingsStoreOptions) {
    this.store = new JsonSettingsBackend(options?.cwd ?? defaultConfigDir());
    this.migrate();
  }

  /**
   * Per-version, idempotent migration to schemaVersion=4 (1.4.1). Steps run in
   * order so any older store is advanced one version at a time; a store already
   * at the current version is untouched. Migrations never write the optional
   * 1.4.1 field: an absent autoBackgroundMs means the consumer default
   * (DEFAULT_AUTO_BACKGROUND_MS = 0, off).
   *
   * 0/1 -> 2 (legacy):
   *   1. Old entries without physicalPath/environment become Windows projects
   *      (physicalPath = path, environment = windows, path = physicalPath).
   *   2. Legacy keys ignored.
   * 2 -> 3 (1.4.0):
   *   3. enableProductAnalytics defaults to false; planModel/planThinkingLevel
   *      stay absent (undefined = inherit).
   * 3 -> 4 (1.4.1):
   *   4. No field writes: autoBackgroundMs stays absent (undefined = consumer
   *      default 0 / off); the schemaVersion stamp below advances the version.
   * 5. schemaVersion is stamped to 4.
   */
  private migrate(): void {
    if (!this.store.readable) return;
    const version = this.store.get("schemaVersion");
    if (version === SCHEMA_VERSION) return;

    if (version === undefined || version < 2) {
      const rawProjects = this.store.get("recentProjects") ?? [];
      const migrated: ProjectInfo[] = [];
      for (const entry of rawProjects) {
        const info = migrateProjectInfo(entry);
        if (info) migrated.push(info);
      }
      this.store.set("recentProjects", migrated);
    }

    if (version === undefined || version < 3) {
      if (this.store.get("enableProductAnalytics") === undefined) {
        this.store.set("enableProductAnalytics", false);
      }
    }

    if (version === undefined || version < 4) {
      // 3 -> 4 (1.4.1): nothing to write. autoBackgroundMs is optional; when
      // absent, consumers fall back to DEFAULT_AUTO_BACKGROUND_MS (0 = off),
      // so the migration only advances the version via the stamp below.
    }

    this.store.set("schemaVersion", SCHEMA_VERSION);
  }

  getAll(): GuiSettings {
    if (this.store.readable) this.pruneMissingRecentProjects();
    const all = { ...defaultSettings, ...this.store.store } as GuiSettings;
    return all;
  }

  webDefaults(): GuiSettings {
    return { ...defaultSettings, ...this.store.store, recentProjects: [] };
  }

  readWebGui(): {
    defaultProvider: string | null;
    defaultModel: string | null;
    defaultThinkingLevel: ThinkingLevel;
    defaultAcp: boolean;
    takeHerEyes: NonNullable<GuiSettings["takeHerEyes"]>;
  } {
    if (!this.store.readable) {
      throw new Error("设置文件无法读取，已停止写入");
    }
    const provider = this.get("defaultProvider");
    const model = this.get("defaultModel");
    const level = this.get("defaultThinkingLevel");
    const eyes = this.get("takeHerEyes");
    return {
      defaultProvider: typeof provider === "string" ? provider : null,
      defaultModel: typeof model === "string" ? model : null,
      defaultThinkingLevel: level && THINKING_LEVELS.has(level) ? level : "xhigh",
      defaultAcp: this.get("defaultAcp") === true,
      takeHerEyes: eyes && typeof eyes.enabled === "boolean" ? eyes : { enabled: false },
    };
  }

  mergeWebPreferences(changes: WebGuiChanges): void {
    this.store.mergeWeb(changes);
  }

  get<K extends keyof GuiSettings>(key: K): GuiSettings[K] {
    return this.store.get(key);
  }

  set<K extends keyof GuiSettings>(key: K, value: GuiSettings[K]): void {
    this.store.set(key, value);
  }

  setMany(settings: Partial<GuiSettings>): void {
    if (Object.hasOwn(settings, "piPath")) {
      this.store.set("piPath", settings.piPath);
    }
    if (Object.hasOwn(settings, "theme") && settings.theme !== undefined) {
      this.store.set("theme", settings.theme);
    }
    if (Object.hasOwn(settings, "recentProjects") && settings.recentProjects !== undefined) {
      this.store.set("recentProjects", settings.recentProjects);
    }
    if (Object.hasOwn(settings, "defaultProvider")) {
      if (settings.defaultProvider === undefined) {
        this.store.delete("defaultProvider");
      } else {
        this.store.set("defaultProvider", settings.defaultProvider);
      }
    }
    if (Object.hasOwn(settings, "defaultModel")) {
      if (settings.defaultModel === undefined) {
        this.store.delete("defaultModel");
      } else {
        this.store.set("defaultModel", settings.defaultModel);
      }
    }
    if (Object.hasOwn(settings, "defaultThinkingLevel")) {
      if (settings.defaultThinkingLevel === undefined) {
        this.store.delete("defaultThinkingLevel");
      } else {
        this.store.set("defaultThinkingLevel", settings.defaultThinkingLevel);
      }
    }
    if (Object.hasOwn(settings, "takeHerEyes")) {
      if (settings.takeHerEyes === undefined) {
        this.store.delete("takeHerEyes");
      } else {
        this.store.set("takeHerEyes", settings.takeHerEyes);
      }
    }
    if (Object.hasOwn(settings, "planModel")) {
      if (settings.planModel === undefined) {
        this.store.delete("planModel");
      } else {
        this.store.set("planModel", settings.planModel);
      }
    }
    if (Object.hasOwn(settings, "planThinkingLevel")) {
      if (settings.planThinkingLevel === undefined) {
        this.store.delete("planThinkingLevel");
      } else {
        this.store.set("planThinkingLevel", settings.planThinkingLevel);
      }
    }
    if (Object.hasOwn(settings, "enableProductAnalytics")) {
      if (settings.enableProductAnalytics === undefined) {
        this.store.delete("enableProductAnalytics");
      } else {
        this.store.set("enableProductAnalytics", settings.enableProductAnalytics);
      }
    }
    if (Object.hasOwn(settings, "defaultAcp")) {
      if (settings.defaultAcp === undefined) {
        this.store.delete("defaultAcp");
      } else {
        this.store.set("defaultAcp", settings.defaultAcp);
      }
    }
  }

  addRecentProject(path: string, name: string): void {
    // String callers are local projects: physicalPath === path.
    const physicalPath = path;
    const projects = this.store.get("recentProjects") || [];
    const existing = projects.findIndex((p: ProjectInfo) => p.physicalPath === physicalPath);
    if (existing !== -1) {
      projects[existing] = {
        ...projects[existing],
        path: physicalPath,
        physicalPath,
        name,
        environment: { kind: "windows" },
        lastOpened: Date.now(),
      };
    } else {
      projects.unshift({
        path,
        physicalPath,
        name,
        environment: { kind: "windows" },
        lastOpened: Date.now(),
        sessionCount: 0,
      });
    }
    // Keep only 20 recent projects
    this.store.set("recentProjects", projects.slice(0, 20));
  }

  removeRecentProject(path: string): void {
    const projects = this.store.get("recentProjects") || [];
    // Match by either logical path or physicalPath so callers may pass either.
    this.store.set(
      "recentProjects",
      projects.filter((p: ProjectInfo) => p.path !== path && p.physicalPath !== path),
    );
  }

  private pruneMissingRecentProjects(): void {
    const projects = this.store.get("recentProjects") || [];
    const existingProjects = projects.filter((project: ProjectInfo) => this.projectPathExists(project));
    if (existingProjects.length !== projects.length) {
      this.store.set("recentProjects", existingProjects);
    }
  }

  /**
   * Check that a project's PHYSICAL directory still exists on the host. Uses
   * Windows fs on the physicalPath (drive or UNC) only; never on a Linux
   * logical path, which win32 fs cannot access.
   */
  private projectPathExists(project: ProjectInfo): boolean {
    try {
      return existsSync(project.physicalPath) && statSync(project.physicalPath).isDirectory();
    } catch {
      return false;
    }
  }
}
