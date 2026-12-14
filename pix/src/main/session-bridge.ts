import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";
import { lockSync } from "proper-lockfile";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	completeSimple,
	getModels,
	getProviders,
	getSupportedThinkingLevels,
	type Api,
	type Context,
	type ImageContent,
	type Model,
	type TextContent,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type CreateAgentSessionResult,
	type ExtensionCommandContextActions,
	type ExtensionError,
	type RequestUserInputRequest,
	type RequestUserInputResponse,
	type SessionShutdownEvent,
	type SessionStartEvent,
	type ToolDefinition,
	SessionManager,
	SettingsManager,
	AuthStorage,
	ModelRegistry,
	getAgentDir,
	ACP_TOOL_NAMES,
	CURRENT_SESSION_VERSION,
	inspectToolExecution,
	type HostToolPolicyInput,
	type ToolPolicyDecision,
} from "@earendil-works/pi-coding-agent";
import { btwValidateQuestion, type BtwAskResult } from "../shared/types.js";
import { createSideQuestionCoordinator, type SideQuestionCoordinator } from "./btw/side-question.js";
import {
	createSoloSession,
	setSessionAcp,
	type SoloSession,
	type SoloSessionOptions,
} from "@earendil-works/pix-runtime";
import type { PlanController, PlanTaskLinkHydration } from "@earendil-works/pix-runtime/plan/plan-controller.js";
import type { TodoController } from "@earendil-works/pix-runtime/todo/todo-controller.js";
import type { ProductEventCollector } from "./product-event-collector.js";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	createProjectExecutionContext,
	disposeProjectExecutionContext,
	type ProjectExecutionContext,
} from "@earendil-works/pix-runtime/execution-context.js";
import type {
	AgentSessionEvent,
	ClipboardImage,
	ExecutionEnvironmentInfo,
	GuiSettings,
	ModelInfo,
	ProjectLocation,
	RequestUserInputDismissal,
	RequestUserInputDismissalReason,
  RpcSessionState,
  RpcSlashCommand,
  SessionsStatePayload,
  SessionStats,
	ThinkingLevel,
	AuthStatusMap,
	TreeEntry,
	UserMessageForForking,
	ThemeInfo,
	ResourceStatus,
	ChatMessageAttachment,
	SessionInfo,
} from "../shared/types.js";
import { type CustomApi, type CustomModelConfig, type CustomProviderConfig, SENTINEL, type FetchProviderModelsResult } from "../shared/custom-providers.js";
import type { Preferences } from "../shared/web-api.js";
import { fetchProviderModels, ProviderModelsError } from "./providers/fetch-models.js";
import { processChatFiles } from "./chat-files.js";
import { WebFault, WEB_BUILTIN_TOOLS, type PreparedInput, type WebSessionOptions } from "./web-contracts.js";
import { writingPrompt } from "./writing-prompt.js";
import { branchFromEntries, loadSessionDocument } from "./web-history.js";

interface ExitPayload {
	code: number | null;
	signal: string | null;
	stderr: string;
}

interface LifecycleEvents {
	ready: [];
	exit: [ExitPayload];
	error: [Error];
}

type LifecycleEvent = keyof LifecycleEvents;
type LifecycleListener<TEvent extends LifecycleEvent> = (...args: LifecycleEvents[TEvent]) => void;
type CommandResult = { cancelled: boolean };
type NavigateTreeOptions = {
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
	label?: string;
};
type UserInputRequestListener = (request: RequestUserInputRequest) => void;
type WithSessionCallback = NonNullable<
	NonNullable<Parameters<ExtensionCommandContextActions["newSession"]>[0]>["withSession"]
>;
type PiSettingEntry = { key: string; value: unknown };
type PiSettingApplyResult = {
	reloadRuntime?: boolean;
	refreshSystemPrompt?: boolean;
	reapplyModelScope?: boolean;
};

export interface SessionBridgeOptions {
	/** App-level anonymous product-event collector (1.4.0); injected by index.ts. */
	productEventCollector?: ProductEventCollector;
	/** Optional mock provider extension. Enabled only when the host passes PIX_MOCK=1. */
	mockExtensionFactory?: ExtensionFactory;
	mockModel?: { provider: string; modelId: string };
	/** Production web host passes this. Desktop and existing tests omit it. */
	web?: WebSessionOptions;
}

const TAKE_HER_EYES_TIMEOUT_MS = 45_000;
const TAKE_HER_EYES_MAX_TOKENS = 2048;

/** Stage B D2.8: soft cap of backgrounded RUNNING sessions; the oldest is evicted (abort + close). */
const BACKGROUND_RUNNING_SESSION_CAP = 3;
const TAKE_HER_EYES_SYSTEM_PROMPT = [
	"You are takeHerEyes, a precise vision assistant for Pix.",
	"Describe the attached image(s) so a text-only model can answer the user's request.",
	"Focus on visible text, UI layout, code, error messages, charts, tables, spatial relationships, and any uncertainty.",
	"Do not invent hidden details. Prefer the user's language when it is clear.",
].join(" ");

interface AuxiliaryUsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

/**
 * One queued/active/terminal user-input request in the bridge FIFO. Only the
 * queue head becomes active and is ever visible to the renderer; queued items
 * are invisible and never emit a dismissal.
 */
interface UserInputEntry {
	request: RequestUserInputRequest;
	/** Generation captured at enqueue; guards stale callbacks after replacement. */
	generation: number;
	signal: AbortSignal | undefined;
	state: "queued" | "active" | "terminal";
	resolve: (response: RequestUserInputResponse) => void;
	reject: (error: Error) => void;
	removeSignalListener: (() => void) | undefined;
}

/**
 * Stage B (§4.3) per-session user-input FIFO state. The host callbacks
 * (parent session, plan controller, runner context) capture the object created
 * for their generation, so a session backgrounded while busy keeps receiving
 * requests into its own suspended FIFO instead of being rejected by a
 * bridge-level generation guard. The bridge's historical flat fields are
 * read/write views into the ACTIVE session's object (see the accessors below).
 */
interface UserInputSessionState {
	queue: UserInputEntry[];
	activeEntry: UserInputEntry | null;
	queueClosing: boolean;
	/** genId bound to this state; bumped when the state is marked closing. */
	generation: number;
}

/** Stage B: liveness of one backgrounded busy session (H5). */
type BackgroundSessionState = "running" | "waiting_input";

/**
 * Stage B (§4.2): a busy session detached on switch/new/fork. Owns the live
 * runtime (session/generation) plus the bridge fields migrated off the
 * active slot at detach (invariant I1: the map never contains the active
 * session; I2: no per-session mutable state stays on the bridge unkeyed).
 */
interface BackgroundLiveSession {
	/** Resolved session JSONL path; the map key and renderer badge identity. */
	readonly path: string;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly generation: RuntimeGeneration;
	/** D5 state-tracking subscription (never forwards to _eventListeners). */
	unsubscribe: () => void;
	state: BackgroundSessionState;
	pendingCount: number;
	/** Finalize re-entry guard (D5). */
	finalizeScheduled: boolean;
	eyeUsage: AuxiliaryUsageTotals;
	isCompacting: boolean;
	userInput: UserInputSessionState;
	validSoloSessionRecorded: boolean;
}

interface RuntimeGeneration extends SoloSession {
	readonly genId: number;
	readonly agentDir: string;
	readonly auxiliaryUsage: AuxiliaryUsageTotals;
}

function globPatternToRegExp(pattern: string): RegExp {
	let source = "";
	for (const char of pattern.trim()) {
		if (char === "*") source += ".*";
		else if (char === "?") source += ".";
		else source += char.replace(/[\\^$+?.()|[\]{}]/g, "\\$&");
	}
	return new RegExp(`^${source}$`, "i");
}

function createEmptyAuxiliaryUsage(): AuxiliaryUsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};
}

// ===========================================================================
// S8 engine fingerprint caches
// ===========================================================================

/** (mtimeMs, size) stat fingerprint; null marks a tracked-but-absent file. */
type StatFingerprint = { mtimeMs: number; size: number } | null;

function statFingerprint(path: string): StatFingerprint {
	try {
		const stats = statSync(path);
		return { mtimeMs: stats.mtimeMs, size: stats.size };
	} catch {
		return null;
	}
}

function sameStatFingerprint(a: StatFingerprint, b: StatFingerprint): boolean {
	if (a === null || b === null) return a === b;
	return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/**
 * Serialize a critical section against a file's lockfile. Mirrors the core
 * auth-storage/settings-storage retry policy: lockSync with realpath:false,
 * retry on ELOCKED (up to 10 attempts, 20ms apart), release in finally.
 */
function acquireFileLockSyncWithRetry(path: string): () => void {
	const maxAttempts = 10;
	const delayMs = 20;
	let lastError: unknown;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return lockSync(path, { realpath: false });
		} catch (error) {
			const code =
				typeof error === "object" && error !== null && "code" in error
					? String((error as { code?: unknown }).code)
					: undefined;
			if (code !== "ELOCKED" || attempt === maxAttempts) {
				throw error;
			}
			lastError = error;
			const start = Date.now();
			while (Date.now() - start < delayMs) {
				// Sleep synchronously to avoid changing callers to async.
			}
		}
	}

	throw (lastError as Error) ?? new Error(`Failed to acquire file lock: ${path}`);
}

/** Parsed settings cache entry (S8): raw settings.json contents + the stat fingerprints they were read under. */
interface SettingsParseCacheEntry {
	/** cwd the project settings.json lives under (the global file is shared per agentDir). */
	cwd: string;
	globalStat: StatFingerprint;
	projectStat: StatFingerprint;
	globalContent: string | undefined;
	projectContent: string | undefined;
}

/**
 * Module-level settings parse cache (S8). Keyed by cwd + the stat fingerprints
 * of the global and project settings.json; stat-based self-invalidation - any
 * write (setPiSetting, model switch, external edit) changes mtimeMs/size and
 * naturally misses. Capacity 4, oldest evicted first.
 */
const settingsParseCache: SettingsParseCacheEntry[] = [];
const SETTINGS_PARSE_CACHE_CAPACITY = 4;

/**
 * S8 observability point for tests: cumulative settings.json disk reads
 * served through the parse cache layer (cache hits add zero).
 */
export const settingsParseCacheMetrics = { diskReads: 0 };

function readSettingsUnderLock(path: string): string | undefined {
	let release: (() => void) | undefined;
	try {
		const fileExists = existsSync(path);
		if (fileExists) {
			release = acquireFileLockSyncWithRetry(path);
		}
		if (fileExists) {
			settingsParseCacheMetrics.diskReads++;
			return readFileSync(path, "utf-8");
		}
		return undefined;
	} finally {
		if (release) {
			try {
				release();
			} catch {
				// Ignore unlock errors (lock may have been compromised).
			}
		}
	}
}

/**
 * S8 settings storage: serves the cached settings.json content while the
 * file's stat still matches the entry's fingerprint (stat-equivalent to a
 * fresh read), and falls back to the exact FileSettingsStorage lock/read/write
 * sequence on any mismatch or on writes, so SettingsManager.reload() still
 * observes external edits and settings writes still persist under the lock.
 * Writes always take the file lock and re-read so concurrent SettingsManager
 * instances cannot clobber each other from a stale cache blob. SettingsManager
 * instances stay per-generation; only the disk parse results are reused.
 */
class CachedSettingsFileStorage {
	constructor(
		private readonly globalPath: string,
		private readonly projectPath: string,
		private entry: SettingsParseCacheEntry,
	) {}

	withLock(scope: "global" | "project", fn: (current: string | undefined) => string | undefined): void {
		const isGlobal = scope === "global";
		const path = isGlobal ? this.globalPath : this.projectPath;
		const cachedStat = isGlobal ? this.entry.globalStat : this.entry.projectStat;
		// Serve cached content only for reads (fn returns undefined). Writes always
		// take the file lock and re-read so two SettingsManager instances cannot
		// clobber each other from a stale cache blob.
		if (sameStatFingerprint(cachedStat, statFingerprint(path))) {
			const cached = isGlobal ? this.entry.globalContent : this.entry.projectContent;
			if (fn(cached) === undefined) return;
		}
		this.withFreshFile(isGlobal, path, fn);
	}

	private withFreshFile(
		isGlobal: boolean,
		path: string,
		fn: (current: string | undefined) => string | undefined,
	): void {
		const dir = dirname(path);
		let release: (() => void) | undefined;
		try {
			const fileExists = existsSync(path);
			if (fileExists) {
				release = acquireFileLockSyncWithRetry(path);
			}
			let current: string | undefined;
			if (fileExists) {
				settingsParseCacheMetrics.diskReads++;
				current = readFileSync(path, "utf-8");
			}
			this.updateEntry(isGlobal, current, statFingerprint(path));
			const next = fn(current);
			if (next !== undefined) {
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				release ??= acquireFileLockSyncWithRetry(path);
				writeFileSync(path, next, "utf-8");
				this.updateEntry(isGlobal, next, statFingerprint(path));
			}
		} finally {
			if (release) {
				try {
					release();
				} catch {
					// Ignore unlock errors (lock may have been compromised).
				}
			}
		}
	}

	private updateEntry(isGlobal: boolean, content: string | undefined, stat: StatFingerprint): void {
		if (isGlobal) {
			this.entry.globalContent = content;
			this.entry.globalStat = stat;
		} else {
			this.entry.projectContent = content;
			this.entry.projectStat = stat;
		}
	}
}

/**
 * Extract a validated `providers` map from a parsed models.json value.
 * Returns an empty map when the value is missing, not an object, or has no
 * usable `providers` field. Malformed provider entries are skipped.
 */
function readModelsProviders(value: unknown): Record<string, CustomProviderConfig> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const providers = (value as { providers?: unknown }).providers;
	if (!providers || typeof providers !== "object" || Array.isArray(providers)) return {};
	const result: Record<string, CustomProviderConfig> = {};
	for (const [name, provider] of Object.entries(providers as Record<string, unknown>)) {
		if (provider && typeof provider === "object" && !Array.isArray(provider)) {
			result[name] = provider as CustomProviderConfig;
		}
	}
	return result;
}

/**
 * Mask plaintext header values for IPC. Any non-empty string value is replaced
 * with SENTINEL (mirrors apiKey masking); empty values are left as-is. Header
 * keys (e.g. "Authorization") are not secret and are preserved so the UI can
 * show which headers exist.
 */
function maskHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return headers;
	const masked: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		masked[key] = typeof value === "string" && value !== "" ? SENTINEL : value;
	}
	return masked;
}

/**
 * Resolve header values on write, mirroring the apiKey contract: SENTINEL keeps
 * the on-disk value for that key, null/empty drops the key, any other string
 * becomes the new value. Returns undefined when no headers remain (so the field
 * is dropped under the wholesale-replacement model).
 */
function resolveHeaders(
	incoming: Record<string, string | null> | undefined,
	disk: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!incoming) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(incoming)) {
		if (value === SENTINEL) {
			const diskValue = disk?.[key];
			if (typeof diskValue === "string" && diskValue !== "") {
				resolved[key] = diskValue;
			}
			// No on-disk value to restore: drop the key.
		} else if (typeof value === "string" && value !== "") {
			resolved[key] = value;
		}
		// null or empty string: drop the key.
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function guiDefaultAcp(gui: GuiSettings | undefined): boolean {
	return gui?.defaultAcp === true;
}

/** Web host policy: request_user_input is the only override. Every other tool uses inspectToolExecution. */
function webHostToolPolicy(input: HostToolPolicyInput): ToolPolicyDecision {
	if (input.toolName === "request_user_input") return { allowed: true };
	return inspectToolExecution(input);
}

function mergeDefinedFields<T extends object>(incoming: T, disk: T | undefined): T {
	if (!disk) return { ...incoming };
	const merged = { ...disk };
	for (const key of Object.keys(incoming) as (keyof T)[]) {
		if (incoming[key] !== undefined) merged[key] = incoming[key];
	}
	return merged;
}

function headerRecord(value: unknown): Record<string, string | null> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const headers: Record<string, string | null> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string" || entry === null) headers[key] = entry;
	}
	return headers;
}

function normalizeProbeBase(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

function webTransport(value: string): Preferences["transport"] {
	if (value === "sse" || value === "websocket" || value === "auto") return value;
	return "auto";
}

function initialAcp(gui: GuiSettings | undefined, parentAcp?: boolean): boolean {
	if (parentAcp !== undefined) return parentAcp;
	return guiDefaultAcp(gui);
}

/** Read the parent header line in bounded chunks; cwd-bearing headers can exceed a single small read. */
function readParentAcp(parentSession: string | undefined): boolean | undefined {
	if (!parentSession) return undefined;
	const CHUNK = 4096;
	const MAX_HEADER_BYTES = 65536;
	try {
		const fd = openSync(parentSession, "r");
		try {
			const chunks: Buffer[] = [];
			let total = 0;
			let newlineAt = -1;
			while (total < MAX_HEADER_BYTES) {
				const buffer = Buffer.alloc(CHUNK);
				const bytesRead = readSync(fd, buffer, 0, CHUNK, total);
				if (bytesRead === 0) break;
				const slice = buffer.subarray(0, bytesRead);
				const localNewline = slice.indexOf(0x0a);
				chunks.push(slice);
				if (localNewline !== -1) {
					newlineAt = total + localNewline;
					break;
				}
				total += bytesRead;
			}
			if (chunks.length === 0) return undefined;
			const firstLine =
				(newlineAt !== -1
					? Buffer.concat(chunks).subarray(0, newlineAt)
					: Buffer.concat(chunks)
				)
					.toString("utf8")
					.replace(/\r$/, "");
			if (!firstLine) return undefined;
			const header = JSON.parse(firstLine) as { type?: unknown; acp?: unknown };
			if (header?.type !== "session") return undefined;
			return header.acp === true;
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

export class SessionBridge {
	private _productEventCollector: ProductEventCollector | undefined;
	private readonly _mockExtensionFactory: ExtensionFactory | undefined;
	private readonly _mockModel: { provider: string; modelId: string } | undefined;
	/** First activate in this process is app_restart; later session switches are session_reopen. */
	private _planTaskLinkHydration: PlanTaskLinkHydration = "app_restart";
	private _session: AgentSession | null = null;
	private _sessionManager: SessionManager | null = null;
	private _authStorage: AuthStorage | null = null;
	/** Settings/auth reads used before a project session exists. */
	private _offlineSettings: SettingsManager | null = null;
	private _offlineRegistry: ModelRegistry | null = null;
	private readonly _web: WebSessionOptions | undefined;
	/** Physical/host cwd: bootstrap (settings/resource/session), IO, hash key. */
	private _physicalCwd = "";
	/** Logical/runtime cwd: model-visible, passed to createAgentSession as runtimeCwd. */
	private _logicalCwd = "";
	/** Sole-owned execution context (backend lifecycle). Borrowed refs must not dispose. */
	private _executionContext: ProjectExecutionContext | null = null;
	private _guiSettings: GuiSettings | undefined;
	private _unsubscribe: (() => void) | null = null;
	private _auxiliaryUsage = createEmptyAuxiliaryUsage();
	private _eyeUsage = createEmptyAuxiliaryUsage();

	private _eventListeners: Array<(event: AgentSessionEvent) => void> = [];
	private _userInputRequestListeners: UserInputRequestListener[] = [];
	private _userInputDismissedListeners: Array<(event: RequestUserInputDismissal) => void> = [];
	/**
	 * Stage B (§4.2): user-input FIFO of the ACTIVE session. The historical
	 * flat fields (_userInputQueue/_activeUserInputEntry/_userInputQueueClosing/
	 * _userInputGeneration) are views into this object; detach moves it into the
	 * session's BackgroundLiveSession record and attach moves it back.
	 */
	private _userInputState: UserInputSessionState = {
		queue: [],
		activeEntry: null,
		queueClosing: false,
		generation: 0,
	};
	/** Monotonic allocator for per-session user-input generations (never reused). */
	private _userInputGenerationSeed = 0;
	/** Solo runtime generation (registry/agentDir/runner/accumulator ownership). */
	private _generation: RuntimeGeneration | null = null;
	private _lifecycleListeners: {
		[TEvent in LifecycleEvent]: Array<LifecycleListener<TEvent>>;
	} = {
		ready: [],
		exit: [],
		error: [],
	};

	private _isCompacting = false;
	private _pendingMessageCount = 0;
	/** Per-session once-flag for the collector's valid-Solo-session baseline. */
	private _validSoloSessionRecorded = false;
	/**
	 * 1.4.2 (R4): whole-app shutdown flag set by index.ts cleanup only. A
	 * "quit" close is an app_shutdown ONLY when this is set; stop-pi / project
	 * switch (start) keeps session_close semantics so task-linked waiting
	 * steps survive as waiting_input+paused.
	 */
	private _appShuttingDown = false;
	/**
	 * In-flight side-question (/btw, 1.5.0) coordinator, created lazily on the
	 * first askSideQuestion. Holds the single AbortController implementing
	 * "new ask aborts the old"; side questions never emit AgentSessionEvents.
	 */
	private _btwCoordinator: SideQuestionCoordinator | null = null;
	/**
	 * Stage B: busy sessions detached on switch/new/fork, keyed by resolved
	 * session JSONL path. Invariant I1: never contains the active session.
	 */
	private _backgroundSessions = new Map<string, BackgroundLiveSession>();
	private readonly _closingBackgroundSessions = new Set<Promise<void>>();
	/** Stage B D7: renderer-side sessions-state broadcast listeners. */
	private _sessionsStateListeners: Array<(payload: SessionsStatePayload) => void> = [];

	constructor(options: SessionBridgeOptions = {}) {
		this._productEventCollector = options.productEventCollector;
		this._mockExtensionFactory = options.mockExtensionFactory;
		this._mockModel = options.mockModel;
		this._web = options.web;
	}

	async start(location: ProjectLocation | string, guiSettings?: GuiSettings): Promise<void> {
		const projectLocation = this._coerceLocation(location);
		this._assertProjectDirectory(projectLocation);

		// Create the candidate context FIRST. On failure the previous
		// runtime is left untouched. The lite host uses a local no-backend context.
		const candidateContext = await createProjectExecutionContext(projectLocation);

		// Candidate succeeded: stop the old runtime and take over the new context.
		const previousContext = this._executionContext;
		// Stage B D8: a project switch closes every backgrounded live session
		// (abort included) before the active close.
		await this._closeAllBackgroundSessions(true);
		await this._closeCurrentSession("quit");
		await disposeProjectExecutionContext(previousContext);

		this._executionContext = candidateContext;
		this._physicalCwd = candidateContext.physicalCwd;
		this._logicalCwd = candidateContext.logicalCwd;
		this._guiSettings = guiSettings;

		try {
			const settingsManager = this._createSettingsManager(this._physicalCwd);
			if (this._web) {
				mkdirSync(this._web.sessionsDir, { recursive: true });
				this._sessionManager = await this._openLatestWebSession(this._web.sessionsDir);
			} else {
				const sessionDir = this._getSessionDir(this._physicalCwd, settingsManager.getSessionDir());
				this._sessionManager = SessionManager.continueRecent(this._physicalCwd, sessionDir);
			}
			if (!this._sessionManager.isFlushed()) {
				this._sessionManager.setAcp(guiDefaultAcp(this._guiSettings));
			}
			const result = await this._createSession(
				this._physicalCwd,
				this._sessionManager,
				{
					type: "session_start",
					reason: "startup",
				},
				settingsManager,
			);
			await this._activateSession(result.session);
		} catch (err) {
			// AgentSession init failure: release the candidate and enter
			// stopped/error. Do not fake-recover the previous runtime.
			this._executionContext = null;
			this._sessionManager = null;
			this._authStorage = null;
			this._physicalCwd = "";
			this._logicalCwd = "";
			await disposeProjectExecutionContext(candidateContext);
			throw err;
		}
	}

	async dispose(): Promise<void> {
		// Stage B D8: dispose closes every backgrounded live session (abort
		// included) before the active close; markAppShuttingDown semantics are
		// unchanged for the close matrix itself.
		await this._closeAllBackgroundSessions(true);
		const hadSession = await this._closeCurrentSession("quit");
		const previousContext = this._executionContext;
		this._executionContext = null;
		this._physicalCwd = "";
		this._logicalCwd = "";
		// SessionBridge is the sole owner of the context/backend; release it here.
		await disposeProjectExecutionContext(previousContext);
		if (hadSession) {
			this._emitLifecycle("exit", { code: 0, signal: null, stderr: "" });
		}
	}

	/** Alias for dispose() to match the §4.8 SessionBridge contract. */
	async stop(): Promise<void> {
		await this.dispose();
	}

	/**
	 * 1.4.2 (R4): mark the bridge for whole-app shutdown (index.ts cleanup).
	 * Only this path maps a "quit" close to PlanDisposeReason app_shutdown;
	 * user-initiated stops (stop-pi / project switch) stay
	 * session_close so task-linked waiting steps keep waiting_input+paused.
	 */
	markAppShuttingDown(): void {
		this._appShuttingDown = true;
	}

	/** Solo Plan controller of the current generation. */
	getPlanController(): PlanController | null {
		return this._generation?.planController ?? null;
	}

	/** Solo todo controller of the current generation; ipc-handlers resync against this instance. */
	getTodoController(): TodoController | null {
		return this._generation?.todoController ?? null;
	}

	/** Active SDK session. Web callers use this borrow; it is unavailable before start and after a failed restore. */
	currentSession(): AgentSession {
		if (!this._session) {
			throw new WebFault("UNAVAILABLE", "会话未激活");
		}
		return this._session;
	}

	/** Get the current working directory (empty if no session started). */
	getCwd(): string {
		return this._physicalCwd;
	}

	/** Get the auth storage instance (null if no session started). */
	getAuthStorage(): AuthStorage | null {
		return this._authStorage;
	}

	/** Active project location, or null if no session started. */
	getLocation(): ProjectLocation | null {
		return this._executionContext?.location ?? null;
	}

	/**
	 * Borrowed execution context; callers must not dispose it. Null if no session.
	 */
	getExecutionContext(): ProjectExecutionContext | null {
		return this._executionContext;
	}

	/** Execution environment of the active session, or null if not started. */
	getExecutionEnvironment(): ExecutionEnvironmentInfo | null {
		const context = this._executionContext;
		if (!context) return null;
		const env = context.location.environment;
		if (env.kind === "wsl") {
			return {
				kind: "wsl",
				distro: env.distro,
				logicalCwd: context.logicalCwd,
				ready: true,
			};
		}
		return { kind: "windows", logicalCwd: context.logicalCwd };
	}

	/** List persisted sessions in this bridge's session namespace. */
	async listSessions(location: ProjectLocation | string): Promise<SessionInfo[]> {
		const projectLocation = this._coerceLocation(location);
		this._assertProjectDirectory(projectLocation);
		const physicalPath = projectLocation.physicalPath;
		const settingsManager = this._createSettingsManager(physicalPath);
		const sessionDir = this._web?.sessionsDir ?? this._getSessionDir(physicalPath, settingsManager.getSessionDir());
		const sessions = await SessionManager.list(physicalPath, sessionDir, undefined, {
			includeAllMessagesText: false,
		});
		// SessionInfo.path is the physical JSONL path and is not shown to the model.
		const displayPath = this._executionContext?.executionBackend?.paths.displayPath;
		return sessions.map((session) => ({
			path: session.path,
			id: session.id,
			cwd: this._toLogicalCwd(session.cwd, projectLocation, displayPath),
			name: session.name,
			created: session.created.toISOString(),
			modified: session.modified.toISOString(),
			messageCount: session.messageCount,
			firstMessage: session.firstMessage,
		}));
	}

	updateGuiSettings(settings: GuiSettings): void {
		this._guiSettings = settings;
	}

	async promptWeb(input: PreparedInput, signal: AbortSignal, beforeRun: () => void): Promise<void> {
		const session = this.currentSession();
		if (this._isSessionBusy()) {
			throw new WebFault("BUSY", "会话正在运行");
		}
		if (signal.aborted) {
			throw new WebFault("INTERRUPTED", "已取消");
		}
		const prepared = await this._prepareWebPrompt(session, input, signal);
		if (signal.aborted) {
			throw new WebFault("INTERRUPTED", "已取消");
		}
		const onAbort = (): void => {
			void session.abort().catch((error: unknown) => {
				console.warn("[SessionBridge] abort from web signal failed:", error);
			});
		};
		signal.addEventListener("abort", onAbort, { once: true });
		let beforeRunCalled = false;
		try {
			await session.prompt(prepared.text, {
				images: prepared.images,
				displayText: prepared.displayText,
				attachments: prepared.attachments,
				expandPromptTemplates: false,
				preflightResult: (success) => {
					if (!success) return;
					if (signal.aborted) {
						throw new WebFault("INTERRUPTED", "已取消");
					}
					if (beforeRunCalled) return;
					beforeRunCalled = true;
					beforeRun();
				},
			});
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async prompt(text: string, filePaths?: string[], clipboardImages?: ClipboardImage[]): Promise<void> {
		const session = this._getSession();
		if (typeof text === "string" && text.trim() !== "") {
			this._recordValidSoloSessionOnce();
		}
		const prepared = await this._preparePromptInput(text, filePaths, clipboardImages);
		this._assertLiveSession(session);
		await session.prompt(prepared.text, {
			images: prepared.images,
			displayText: prepared.displayText,
			attachments: prepared.attachments,
		});
	}

	async steer(text: string, filePaths?: string[], clipboardImages?: ClipboardImage[]): Promise<void> {
		const session = this._getSession();
		const prepared = await this._preparePromptInput(text, filePaths, clipboardImages);
		this._assertLiveSession(session);
		await session.steer(prepared.text, {
			images: prepared.images,
			displayText: prepared.displayText,
			attachments: prepared.attachments,
		});
	}

	async followUp(text: string, filePaths?: string[], clipboardImages?: ClipboardImage[]): Promise<void> {
		const session = this._getSession();
		const prepared = await this._preparePromptInput(text, filePaths, clipboardImages);
		this._assertLiveSession(session);
		await session.followUp(prepared.text, {
			images: prepared.images,
			displayText: prepared.displayText,
			attachments: prepared.attachments,
		});
	}

	async abort(): Promise<void> {
		await this._getSession().abort();
	}

	/** Manually retry the last failed turn (user-initiated, bypasses auto-retry setting). */
	async retry(): Promise<void> {
		await this._getSession().retryLastTurn();
	}

	/** Cancel an in-progress auto-retry wait without aborting the session. */
	abortRetry(): void {
		this._getSession().abortRetry();
	}

	async newSession(parentSession?: string): Promise<CommandResult> {
		this._assertWebIdle();
		const previousSessionFile = this._session?.sessionFile;
		const sessionDir = this._sessionManager?.getSessionDir();
		let validatedParentSession: string | undefined;
		if (parentSession) {
			try {
				if (!sessionDir || !parentSession.endsWith(".jsonl")) {
					throw new Error("Invalid parent session path.");
				}
				this._assertSessionPathInNamespace(parentSession, sessionDir);
				validatedParentSession = parentSession;
			} catch (err) {
				// Lineage is dropped on invalid paths; log so the missing
				// parentSession in the new header is diagnosable.
				console.warn(
					`[SessionBridge] newSession dropped invalid parent session ${parentSession}:`,
					err instanceof Error ? err.message : String(err),
				);
				validatedParentSession = undefined;
			}
		}
		const parentAcpIfAny = validatedParentSession ? readParentAcp(validatedParentSession) : undefined;
		// Stage B D2: a busy session stays alive in the background instead of
		// being closed; only idle sessions take the close path.
		if (!this._detachActiveSessionIfBusy()) {
			await this._closeCurrentSession("new");
		}

		this._sessionManager = SessionManager.create(this._physicalCwd, sessionDir, {
			...(validatedParentSession ? { parentSession: validatedParentSession } : {}),
			acp: initialAcp(this._guiSettings, parentAcpIfAny),
		});

		const result = await this._createSession(this._physicalCwd, this._sessionManager, {
			type: "session_start",
			reason: "new",
			previousSessionFile,
		});
		await this._activateSession(result.session);
		return { cancelled: false };
	}

	async switchSession(sessionPath: string): Promise<CommandResult> {
		this._assertWebIdle();
		const currentSessionManager = this._sessionManager;
		if (!currentSessionManager) {
			throw new Error("No active session.");
		}
		this._assertSessionPathInNamespace(sessionPath, currentSessionManager.getSessionDir());
		const resolvedTarget = resolve(sessionPath);
		// Stage B D2.9: switching to the current path is a no-op under the
		// parallel model (the old abort+reopen collapsed the running turn).
		if (this._session?.sessionFile && resolve(this._session.sessionFile) === resolvedTarget) {
			return { cancelled: false };
		}
		const previousSessionFile = this._session?.sessionFile;
		// Stage B D2/D3: a busy current session detaches to the background
		// instead of closing; the target is re-attached when it is itself a
		// backgrounded live session.
		if (!this._detachActiveSessionIfBusy()) {
			await this._closeCurrentSession("resume", sessionPath);
		}
		const background = this._backgroundSessions.get(resolvedTarget);
		if (background) {
			this._attachBackgroundSession(background);
			return { cancelled: false };
		}

		this._sessionManager = SessionManager.open(sessionPath, currentSessionManager.getSessionDir(), this._physicalCwd);
		// switchSession only replaces the session manager; the context (and thus
		// _physicalCwd/_logicalCwd) is immutable for the session lifetime.
		const result = await this._createSession(this._physicalCwd, this._sessionManager, {
			type: "session_start",
			reason: "resume",
			previousSessionFile,
		});
		await this._activateSession(result.session);
		return { cancelled: false };
	}

	async fork(entryId: string, position: "before" | "at" = "before", label?: string): Promise<CommandResult> {
		this._assertWebIdle();
		const session = this._getSession();
		const sessionManager = session.sessionManager;
		if (!sessionManager.isPersisted()) {
			throw new Error("Cannot fork: session is not persisted");
		}

		const selectedEntry = sessionManager.getEntry(entryId);
		if (!selectedEntry) {
			throw new Error("Invalid entry ID for forking");
		}

		let targetLeafId: string | null;
		if (position === "at") {
			targetLeafId = selectedEntry.id;
		} else {
			if (selectedEntry.type !== "message") {
				throw new Error("Invalid entry ID for forking");
			}
			targetLeafId = selectedEntry.parentId;
		}

		const previousSessionFile = session.sessionFile;
		const currentSessionFile = session.sessionFile;
		if (!currentSessionFile) {
			throw new Error("Persisted session is missing a session file");
		}

		const sessionDir = sessionManager.getSessionDir();
		if (!targetLeafId) {
			if (label) {
				sessionManager.appendLabelChange(selectedEntry.id, label);
			}
			const newSessionManager = SessionManager.create(this._physicalCwd, sessionDir, {
				parentSession: currentSessionFile,
				acp: sessionManager.getAcp(),
			});
			if (!this._detachActiveSessionIfBusy()) {
				await this._closeCurrentSession("fork");
			}
			this._sessionManager = newSessionManager;

			const result = await this._createSession(this._physicalCwd, this._sessionManager, {
				type: "session_start",
				reason: "fork",
				previousSessionFile,
			});
			await this._activateSession(result.session);
			return { cancelled: false };
		}

		const forkManager = SessionManager.open(currentSessionFile, sessionDir);
		const forkedSessionPath = forkManager.createBranchedSession(targetLeafId);
		if (!forkedSessionPath) {
			throw new Error("Failed to create forked session");
		}

		if (!this._detachActiveSessionIfBusy()) {
			await this._closeCurrentSession("fork", forkedSessionPath);
		}
		this._sessionManager = SessionManager.open(forkedSessionPath, sessionDir);
		if (label) {
			this._sessionManager.appendLabelChange(targetLeafId, label);
		}

		const result = await this._createSession(this._physicalCwd, this._sessionManager, {
			type: "session_start",
			reason: "fork",
			previousSessionFile,
		});
		await this._activateSession(result.session);
		return { cancelled: false };
	}

	async navigateTree(targetId: string, options?: NavigateTreeOptions): Promise<CommandResult> {
		const result = await this._getSession().navigateTree(targetId, {
			summarize: options?.summarize,
			customInstructions: options?.customInstructions,
			replaceInstructions: options?.replaceInstructions,
			label: options?.label,
		});
		return { cancelled: result.cancelled };
	}

	async clone(): Promise<CommandResult> {
		const session = this._getSession();
		const leafEntry = session.sessionManager.getLeafEntry();
		if (!leafEntry) {
			throw new Error("Nothing to clone yet");
		}
		return this.fork(leafEntry.id, "at");
	}

	async getTree(): Promise<TreeEntry[]> {
		const session = this._getSession();
		const sessionTree = session.sessionManager.getTree();

		function convert(node: typeof sessionTree[0]): TreeEntry {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const entry = node.entry as any;
			let messagePreview: string | undefined;
			if (entry.type === "message" && entry.message) {
				const content = entry.message.content;
				messagePreview = typeof content === "string"
					? content.slice(0, 200)
					: "[content]";
			}
			return {
				id: entry.id as string,
				parentId: entry.parentId as string | null,
				type: entry.type as string,
				timestamp: entry.timestamp as string,
				label: node.label,
				labelTimestamp: node.labelTimestamp,
				messagePreview,
				children: node.children.map(convert),
			};
		}

		return sessionTree.map(convert);
	}

	async getUserMessagesForForking(): Promise<UserMessageForForking[]> {
		return this._getSession().getUserMessagesForForking();
	}

	async exportToHtml(outputPath?: string): Promise<string> {
		return this._getSession().exportToHtml(outputPath);
	}

	async exportToJsonl(outputPath?: string): Promise<string> {
		return this._getSession().exportToJsonl(outputPath);
	}

	async setModel(provider: string, modelId: string): Promise<void> {
		const session = this._getSession();
		if (this._mockModel && (provider !== this._mockModel.provider || modelId !== this._mockModel.modelId)) {
			throw new WebFault("BAD_CONFIG", "本地演示只使用演示模型。请关闭演示模式后再切换。");
		}
		const model = session.modelRegistry.find(provider, modelId);
		if (!model) {
			throw new Error(`Model not found: ${provider}/${modelId}`);
		}
		await session.setModel(model);
	}

	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<void> {
		await this._getSession().cycleModel(direction);
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this._getSession().setThinkingLevel(level);
	}

	cycleThinkingLevel(): void {
		this._getSession().cycleThinkingLevel();
	}

	getAvailableThinkingLevels(): ThinkingLevel[] {
		return this._getSession().getAvailableThinkingLevels();
	}

	supportsThinking(): boolean {
		return this._getSession().supportsThinking();
	}

	async setScopedModels(patterns: string[]): Promise<void> {
		const session = this._getSession();
		const allModels = session.modelRegistry.getAvailable();
		const regexes = patterns.map((pattern) => pattern.trim()).filter(Boolean).map(globPatternToRegExp);
		const matching = allModels.filter((m: Model<Api>) => {
			const id = `${m.provider}/${m.id}`;
			return regexes.some((regex) => regex.test(id) || regex.test(m.id));
		});
		session.setScopedModels(matching.map((m: Model<Api>) => ({ model: m })));
	}

	getScopedModels(): ModelInfo[] {
		return this._getSession().scopedModels.map((m) => ({
			provider: m.model.provider,
			id: m.model.id,
			contextWindow: m.model.contextWindow,
			reasoning: m.model.reasoning,
			thinkingLevels: getSupportedThinkingLevels(m.model) as ThinkingLevel[],
			input: m.model.input,
				thinkingLevelMap: m.model.thinkingLevelMap,
		}));
	}

	// =========================================================================
	// Auth
	// =========================================================================

	getAuthStatus(): AuthStatusMap {
		const status: AuthStatusMap = {};
		try {
			const registry = this._modelRegistry();
			const providers = new Set(registry.getAll().map((m: Model<Api>) => m.provider));
			for (const provider of providers) {
				const authStatus = registry.getProviderAuthStatus(provider);
				status[provider] = {
					provider,
					configured: authStatus.configured,
					source: authStatus.source,
					label: authStatus.label,
				};
			}
		} catch (err) {
			console.error("[SessionBridge] Error reading auth status:", err);
		}
		return status;
	}

	setApiKey(provider: string, key: string): void {
		if (this._readModelsProviderNames().has(provider)) {
			throw new Error("该 provider 的凭证请在「自定义模型」分区管理");
		}
		const auth = this._ensureAuthStorage();
		this._prepareAuthWrite(auth);
		auth.set(provider, { type: "api_key", key });
		this._rejectAuthErrors(auth);
		this._refreshAuthConsumers();
	}

	removeAuth(provider: string): void {
		if (this._readModelsProviderNames().has(provider)) {
			throw new Error("该 provider 的凭证请在「自定义模型」分区管理");
		}
		const auth = this._ensureAuthStorage();
		this._prepareAuthWrite(auth);
		auth.remove(provider);
		this._rejectAuthErrors(auth);
		this._refreshAuthConsumers();
	}

	private _prepareAuthWrite(auth: AuthStorage): void {
		auth.drainErrors();
		auth.reload();
		this._rejectAuthErrors(auth);
	}

	private _rejectAuthErrors(auth: AuthStorage): void {
		const errors = auth.drainErrors();
		if (errors.length === 0) return;
		auth.reload();
		throw new WebFault("STORAGE", "凭据文件无法读写，请检查服务器上的 auth.json。");
	}

	/** Auth file used by the live session, or created on demand before one exists. */
	private _ensureAuthStorage(): AuthStorage {
		if (!this._authStorage) {
			this._authStorage = AuthStorage.create();
		}
		return this._authStorage;
	}

	private _modelRegistry(): ModelRegistry {
		if (this._session) return this._session.modelRegistry;
		if (!this._offlineRegistry) {
			this._offlineRegistry = ModelRegistry.create(this._ensureAuthStorage());
		}
		return this._offlineRegistry;
	}

	private _settingsManager(): SettingsManager {
		if (this._session) return this._session.settingsManager;
		if (!this._offlineSettings) {
			const cwd = this._physicalCwd || (this._web ? getAgentDir() : homedir());
			this._offlineSettings = SettingsManager.create(cwd, getAgentDir());
		}
		return this._offlineSettings;
	}

	private _refreshAuthConsumers(): void {
		if (this._session) {
			this._session.modelRegistry.refresh();
			this._applyEnabledModelScope(this._session);
			return;
		}
		// Drop the cached registry so the next read sees the new auth.json.
		// Do not call ModelRegistry.refresh() here: it resets global API providers
		// and would unregister the mock provider registered at process start.
		this._offlineRegistry = null;
	}

	/**
	 * Read models.json providers for the settings UI. Pure file read; does not
	 * require an active session. Each provider's plaintext apiKey is replaced
	 * with SENTINEL before crossing IPC (undefined when never set). Header
	 * VALUES (provider- and model-level) are likewise masked: any non-empty
	 * string becomes SENTINEL so plaintext tokens in headers like
	 * Authorization/x-api-key never reach the renderer. When a session is
	 * active, schemaError carries the registry's last load error. The disk read
	 * is serialized under the models.json lock so a concurrent setCustomProviders
	 * write cannot expose a half-written file.
	 */
	getCustomProviders(): { providers: Record<string, CustomProviderConfig>; schemaError?: string } {
		let providers: Record<string, CustomProviderConfig> = {};
		let schemaError: string | undefined;
		try {
			const src = this.withModelsLock(() => {
				const modelsPath = join(getAgentDir(), "models.json");
				if (!existsSync(modelsPath)) return {} as Record<string, CustomProviderConfig>;
				const raw = readFileSync(modelsPath, "utf-8");
				const parsed: unknown = JSON.parse(raw);
				return readModelsProviders(parsed);
			});
			for (const [name, provider] of Object.entries(src)) {
				const masked: CustomProviderConfig = { ...provider };
				if (typeof masked.apiKey === "string" && masked.apiKey !== "") {
					masked.apiKey = SENTINEL;
				} else {
					delete masked.apiKey;
				}
				masked.headers = maskHeaders(masked.headers);
				if (masked.models) {
					masked.models = masked.models.map((model) => ({
						...model,
						headers: maskHeaders(model.headers),
					}));
				}
				if (masked.modelOverrides) {
					const overrides: Record<string, Record<string, unknown>> = {};
					for (const [id, override] of Object.entries(masked.modelOverrides)) {
						const copy: Record<string, unknown> = { ...override };
						const headers = headerRecord(copy.headers);
						if (headers) {
							const stringHeaders: Record<string, string> = {};
							for (const [key, value] of Object.entries(headers)) {
								if (typeof value === "string") stringHeaders[key] = value;
							}
							copy.headers = maskHeaders(stringHeaders);
						}
						overrides[id] = copy;
					}
					masked.modelOverrides = overrides;
				}
				providers[name] = masked;
			}
		} catch {
			providers = {};
			// JSON.parse 的错误可能包含原文，不能把凭据片段带到浏览器。
			schemaError = "models.json 解析失败，请检查服务器上的配置文件和读取权限。";
		}
		if (!schemaError && this._session?.modelRegistry.getError()) {
			schemaError = "models.json 中有无效配置，请检查提供商和模型字段。";
		}
		return { providers, schemaError };
	}

	/**
	 * Write models.json providers from the settings UI. `providers` is wholly
	 * replaced by `incoming`; top-level non-providers fields are preserved.
	 * apiKey resolution: SENTINEL keeps the on-disk value, null clears the
	 * field, any other string becomes the new key. Header VALUES follow the
	 * same contract (SENTINEL keeps the on-disk value for that key, null/empty
	 * drops the key, other string is the new value), applied to provider-level
	 * and each model's headers. The read-modify-write is serialized under the
	 * models.json lock (mirrors auth-storage's acquireLockSyncWithRetry) so two
	 * writers cannot interleave. The write is atomic (temp file + rename,
	 * created mode 0600) and followed by chmod 0600. When a session is active
	 * the model registry is refreshed and its schema error returned.
	 */
	setCustomProviders(incoming: Record<string, CustomProviderConfig>): {
		success: boolean;
		schemaError?: string;
		sessionActive: boolean;
		workersStale?: boolean;
		error?: string;
	} {
		try {
			this.withModelsLock(() => {
				const modelsPath = join(getAgentDir(), "models.json");
				// Read current disk state; preserve top-level non-providers fields.
				let diskData: Record<string, unknown> = {};
				if (existsSync(modelsPath)) {
					const raw = readFileSync(modelsPath, "utf-8");
					const parsed: unknown = JSON.parse(raw);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						diskData = parsed as Record<string, unknown>;
					}
				}
				const diskProviders = readModelsProviders(diskData);

				// providers are wholly replaced by incoming; resolve apiKey/headers per protocol.
				const merged: Record<string, CustomProviderConfig> = {};
				for (const [name, incomingProvider] of Object.entries(incoming)) {
					const diskProvider = diskProviders[name];
					const resolved: CustomProviderConfig = { ...(diskProvider ?? {}) };
					for (const [key, value] of Object.entries(incomingProvider)) {
						if (
							value !== undefined &&
							key !== "apiKey" &&
							key !== "headers" &&
							key !== "models" &&
							key !== "modelOverrides"
						) {
							(resolved as Record<string, unknown>)[key] = value;
						}
					}
					// Normalize baseUrl: trim + strip trailing slashes (opencode trims only
					// trailing slashes; we also trim whitespace). Double-safety with the UI.
					if (typeof resolved.baseUrl === "string") {
						resolved.baseUrl = resolved.baseUrl.trim().replace(/\/+$/, "");
					}
					const incomingApiKey = (incomingProvider as { apiKey?: string | null }).apiKey;
					if (incomingApiKey === SENTINEL) {
						const diskApiKey = diskProvider?.apiKey;
						if (typeof diskApiKey === "string" && diskApiKey !== "") {
							resolved.apiKey = diskApiKey;
						} else {
							delete resolved.apiKey;
						}
					} else if (incomingApiKey === null) {
						delete resolved.apiKey;
					} else if (typeof incomingApiKey === "string") {
						resolved.apiKey = incomingApiKey;
					} else {
						delete resolved.apiKey;
					}
					// Omitted headers stay on disk. A present map resolves SENTINEL / null / replacement.
					if (incomingProvider.headers) {
						const resolvedHeaders = resolveHeaders(incomingProvider.headers, diskProvider?.headers);
						if (resolvedHeaders) resolved.headers = resolvedHeaders;
						else delete resolved.headers;
					} else if (!diskProvider?.headers) {
						delete resolved.headers;
					}
					if (incomingProvider.models) {
						resolved.models = incomingProvider.models.map((model) =>
							this._mergeCustomModel(model, diskProvider?.models?.find((item) => item.id === model.id)),
						);
					}
					if (incomingProvider.modelOverrides) {
						resolved.modelOverrides = this._mergeModelOverrides(
							incomingProvider.modelOverrides,
							diskProvider?.modelOverrides,
						);
					}
					merged[name] = resolved;
				}

				// Atomic write: temp file (mode 0600) -> rename -> chmod 0600.
				const output: Record<string, unknown> = { ...diskData, providers: merged };
				const json = JSON.stringify(output, null, 2);
				const tmpPath = `${modelsPath}.tmp`;
				try {
					writeFileSync(tmpPath, json, { encoding: "utf-8", mode: 0o600 });
					renameSync(tmpPath, modelsPath);
				} finally {
					// Clean up a leftover temp file if the rename failed; a no-op on
					// success (rename removes the source). Guard ENOENT for the race-free path.
					try {
						if (existsSync(tmpPath)) {
							unlinkSync(tmpPath);
						}
					} catch {
						// Best-effort cleanup; ignore if the file is already gone.
					}
				}
				try {
					chmodSync(modelsPath, 0o600);
				} catch {
					// chmod is best-effort (no-op on Windows; some filesystems reject it).
				}
			});

			let schemaError: string | undefined;
			let sessionActive: boolean;
			if (this._session) {
				const session = this._session;
				session.modelRegistry.refresh();
				const currentModel = session.model;
				if (currentModel) {
					const refreshedModel = session.modelRegistry.find(currentModel.provider, currentModel.id);
					if (refreshedModel) {
						session.agent.state.model = refreshedModel;
					}
				}
				this._applyEnabledModelScope(session);
				if (session.modelRegistry.getError()) {
					schemaError = "models.json 中有无效配置，请检查提供商和模型字段。";
				}
				sessionActive = true;
			} else {
				this._offlineRegistry = null;
				sessionActive = false;
			}
			return { success: true, schemaError, sessionActive, workersStale: false };
		} catch {
			return {
				success: false,
				error: "无法保存提供商配置，请检查服务器上 models.json 的格式和读写权限。",
				sessionActive: this._session != null,
				workersStale: false,
			};
		}
	}

	/**
	 * Probe one custom provider's OpenAI-compatible `GET {baseUrl}/models`
	 * listing for import candidates (settings UI "fetch models from API").
	 * Read-only apart from one edge: an OAuth credential may refresh its
	 * token (and persist it) exactly as a real request would. The reply is
	 * candidate metadata the UI offers for adoption.
	 *
	 * Credential resolution mirrors the kernel's precedence: the form's
	 * current apiKey input wins (it is the key the user is testing), then
	 * auth.json (it outranks models.json for real requests too), then the
	 * models.json apiKey. The renderer only ever sees the SENTINEL mask, so
	 * it sends providerName when the stored key should be used. `$ENV`
	 * references are resolved, `!cmd` values are refused by the fetch module
	 * rather than executed. Failures return a user-facing, key-free error.
	 */
	async fetchProviderModels(params: {
		baseUrl: string;
		api: CustomApi;
		apiKey?: string;
		providerName?: string;
	}): Promise<FetchProviderModelsResult> {
		try {
			const apiKey = await this._resolveProbeApiKey(params);
			const { models } = await fetchProviderModels({
				baseUrl: params.baseUrl,
				api: params.api,
				apiKey,
			});
			return { success: true, models };
		} catch (err) {
			return {
				success: false,
				error: err instanceof ProviderModelsError ? err.message : "无法读取模型配置或凭据，请检查服务器上的配置文件。",
			};
		}
	}

	/**
	 * Resolve the probe credential: a non-empty form apiKey wins; otherwise,
	 * when the renderer named the provider (key configured, untouched), read
	 * the stored key -- auth.json first (same precedence as real requests),
	 * then the models.json apiKey (raw form; $ENV/!cmd handling lives in the
	 * fetch module).
	 */
	private async _resolveProbeApiKey(params: {
		baseUrl: string;
		apiKey?: string;
		providerName?: string;
	}): Promise<string | undefined> {
		// The renderer's input field is user-typed only, but treat the SENTINEL
		// mask as "no form key" anyway so a contract slip can never send the
		// mask literal to the endpoint (it falls through to the stored key).
		const formKey = params.apiKey === SENTINEL ? undefined : params.apiKey?.trim();
		if (formKey) return formKey;
		if (!params.providerName) return undefined;
		const savedBase = this._readModelsProviderBaseUrl(params.providerName);
		const target = normalizeProbeBase(params.baseUrl);
		const builtin = savedBase === undefined ? getProviders().find((name) => name === params.providerName) : undefined;
		const matches = savedBase !== undefined
			? normalizeProbeBase(savedBase) === target
			: builtin && getModels(builtin).some((model) => normalizeProbeBase(model.baseUrl) === target);
		if (!matches) {
			throw new ProviderModelsError("接口地址已变更，请重新输入探测密钥");
		}
		// The bridge storage exists only after a session activated; settings
		// can open before that, so read through a fresh AuthStorage then.
		const authStorage = this._authStorage ?? AuthStorage.create(join(getAgentDir(), "auth.json"));
		authStorage.drainErrors();
		authStorage.reload();
		const readErrors = authStorage.drainErrors();
		if (readErrors.length > 0) {
			throw new WebFault("STORAGE", "凭据读取失败");
		}
		// A stored api_key is returned raw. fetchProviderModels resolves the
		// template once and refuses !cmd. Do not resolve it here as well.
		const stored = authStorage.get(params.providerName);
		if (stored?.type === "api_key") {
			return stored.key;
		}
		// No api_key credential: getApiKey covers an OAuth credential (a token
		// refresh may run and persist a new token, mirroring a real request)
		// and the env-var fallback; neither path executes shell commands.
		const authKey = await authStorage.getApiKey(params.providerName, { includeFallback: false });
		if (authKey !== undefined && authKey !== "") return authKey;
		return this._readModelsProviderApiKey(params.providerName);
	}

	/** Read one provider's saved baseUrl under the models.json lock. */
	private _readModelsProviderBaseUrl(providerName: string): string | undefined {
		return this.withModelsLock(() => {
			const modelsPath = join(getAgentDir(), "models.json");
			if (!existsSync(modelsPath)) return undefined;
			const raw = readFileSync(modelsPath, "utf-8");
			const parsed: unknown = JSON.parse(raw);
			const baseUrl = readModelsProviders(parsed)[providerName]?.baseUrl;
			return typeof baseUrl === "string" && baseUrl.trim() !== "" ? baseUrl : undefined;
		});
	}

	/** Read one provider's raw models.json apiKey under the models.json lock. */
	private _readModelsProviderApiKey(providerName: string): string | undefined {
		// A lock timeout must not silently degrade the probe to anonymous: the
		// endpoint would answer 401 and the error would blame the key. Surface
		// the contention instead.
		return this.withModelsLock(() => {
			const modelsPath = join(getAgentDir(), "models.json");
			if (!existsSync(modelsPath)) return undefined;
			const raw = readFileSync(modelsPath, "utf-8");
			const parsed: unknown = JSON.parse(raw);
			const key = readModelsProviders(parsed)[providerName]?.apiKey;
			return typeof key === "string" && key !== "" ? key : undefined;
		});
	}

	/**
	 * Read the set of provider names defined in models.json. Used to block
	 * setApiKey/removeAuth from touching providers whose credentials must be
	 * managed in the custom-providers partition (prevents auth.json from
	 * silently overriding models.json apiKey, which would leak real keys to a
	 * proxy URL in the override-builtin-provider scenario). The read is taken
	 * under the models.json lock so a mid-write read cannot fail open (a
	 * half-written file would otherwise throw, the catch would return an empty
	 * set, and the auth guard would let auth.json override a models.json key).
	 */
	private _readModelsProviderNames(): Set<string> {
		try {
			return this.withModelsLock(() => {
				const modelsPath = join(getAgentDir(), "models.json");
				if (!existsSync(modelsPath)) return new Set<string>();
				const raw = readFileSync(modelsPath, "utf-8");
				const parsed: unknown = JSON.parse(raw);
				return new Set(Object.keys(readModelsProviders(parsed)));
			});
		} catch (error) {
			if (error instanceof WebFault) throw error;
			throw new WebFault("STORAGE", "models.json 无法读取，请检查文件格式和读取权限。");
		}
	}

	/**
	 * Serialize a critical section against the models.json lockfile. Mirrors
	 * auth-storage's acquireLockSyncWithRetry: lockSync with realpath:false,
	 * retry on ELOCKED, release in finally. Stays synchronous because every
	 * caller (getCustomProviders / setCustomProviders / _readModelsProviderNames)
	 * is itself a synchronous IPC handler. lockSync on a missing file only
	 * creates the .lock sidecar, so callers still own their existsSync branch.
	 */
	private _mergeCustomModel(model: CustomModelConfig, diskModel: CustomModelConfig | undefined): CustomModelConfig {
		const resolvedModel = mergeDefinedFields(model, diskModel);
		const resolvedModelHeaders = model.headers
			? resolveHeaders(model.headers, diskModel?.headers)
			: diskModel?.headers;
		if (resolvedModelHeaders) resolvedModel.headers = resolvedModelHeaders;
		else delete resolvedModel.headers;
		return resolvedModel;
	}

	private _mergeModelOverrides(
		incoming: Record<string, Record<string, unknown>>,
		disk: Record<string, Record<string, unknown>> | undefined,
	): Record<string, Record<string, unknown>> {
		const mergedOverrides: Record<string, Record<string, unknown>> = {};
		for (const [id, incomingOverride] of Object.entries(incoming)) {
			const diskOverride = disk?.[id];
			const mergedOverride = mergeDefinedFields(incomingOverride, diskOverride);
			if (incomingOverride.headers === undefined) {
				if (diskOverride?.headers !== undefined) mergedOverride.headers = diskOverride.headers;
			} else {
				const diskHeaders = headerRecord(diskOverride?.headers);
				const stringDisk: Record<string, string> = {};
				if (diskHeaders) {
					for (const [key, value] of Object.entries(diskHeaders)) {
						if (typeof value === "string") stringDisk[key] = value;
					}
				}
				const resolvedOverrideHeaders = resolveHeaders(headerRecord(incomingOverride.headers), stringDisk);
				if (resolvedOverrideHeaders) mergedOverride.headers = resolvedOverrideHeaders;
				else delete mergedOverride.headers;
			}
			mergedOverrides[id] = mergedOverride;
		}
		return mergedOverrides;
	}

	private withModelsLock<T>(fn: () => T): T {
		const modelsPath = join(getAgentDir(), "models.json");
		let release: (() => void) | undefined;
		try {
			release = acquireFileLockSyncWithRetry(modelsPath);
			return fn();
		} finally {
			if (release) {
				try {
					release();
				} catch {
					// Ignore unlock errors (lock may have been compromised).
				}
			}
		}
	}

	// =========================================================================
	// Full Pi Settings (from SettingsManager)
	// =========================================================================

	getPiSettings(): Record<string, unknown> {
		return this._settingsManager().getGlobalSettings() as unknown as Record<string, unknown>;
	}

	async setPiSetting(key: string, value: unknown): Promise<void> {
		await this.setPiSettings([{ key, value }]);
	}

	async setPiSettings(entries: PiSettingEntry[]): Promise<void> {
		const settingsManager = this._settingsManager();
		await this._prepareSettingsWrite(settingsManager);
		const session = this._session;
		let reloadRuntime = false;
		let refreshSystemPrompt = false;
		let reapplyModelScope = false;

		for (const entry of entries) {
			const result = this._applyPiSetting(entry.key, entry.value);
			reloadRuntime ||= result.reloadRuntime === true;
			refreshSystemPrompt ||= result.refreshSystemPrompt === true;
			reapplyModelScope ||= result.reapplyModelScope === true;
		}

		if (session) {
			if (reloadRuntime) {
				await session.reload();
				reapplyModelScope = true;
			} else if (refreshSystemPrompt) {
				session.refreshSystemPrompt();
			}
			if (reapplyModelScope) {
				this._applyEnabledModelScope(session);
			}
		}

		await settingsManager.flush();
		await this._rejectSettingsErrors(settingsManager);
	}

	readWebPreferences(): Preferences {
		const gui = this._guiSettings;
		const settings = this._settingsManager();
		const enabledModels = settings.getEnabledModels();
		const eyes = gui?.takeHerEyes;
		return {
			defaultProvider: gui?.defaultProvider ?? null,
			defaultModel: gui?.defaultModel ?? null,
			defaultThinkingLevel: gui?.defaultThinkingLevel ?? settings.getDefaultThinkingLevel() ?? "medium",
			defaultAcp: gui?.defaultAcp === true,
			takeHerEyes: {
				enabled: eyes?.enabled === true,
				...(eyes?.provider ? { provider: eyes.provider } : {}),
				...(eyes?.modelId ? { modelId: eyes.modelId } : {}),
			},
			executionMode: settings.getExecutionMode(),
			compactEnabled: settings.getCompactionEnabled(),
			retryEnabled: settings.getRetryEnabled(),
			autoResizeImages: settings.getImageAutoResize(),
			blockImages: settings.getBlockImages(),
			enabledModels: enabledModels ?? null,
			transport: webTransport(settings.getTransport()),
		};
	}

	async applyWebPreferences(changes: Partial<Preferences>): Promise<void> {
		const entries: PiSettingEntry[] = [];
		if (changes.executionMode !== undefined) entries.push({ key: "executionMode", value: changes.executionMode });
		if (changes.compactEnabled !== undefined) entries.push({ key: "compactEnabled", value: changes.compactEnabled });
		if (changes.retryEnabled !== undefined) entries.push({ key: "retryEnabled", value: changes.retryEnabled });
		if (changes.autoResizeImages !== undefined) entries.push({ key: "autoResizeImages", value: changes.autoResizeImages });
		if (changes.blockImages !== undefined) entries.push({ key: "blockImages", value: changes.blockImages });
		if ("enabledModels" in changes) {
			entries.push({ key: "enabledModels", value: changes.enabledModels === null ? undefined : changes.enabledModels });
		}
		if (changes.transport !== undefined) entries.push({ key: "transport", value: changes.transport });
		if (entries.length === 0) return;
		await this.setPiSettings(entries);
	}

	private async _prepareSettingsWrite(settingsManager: SettingsManager): Promise<void> {
		const pending = settingsManager.drainErrors();
		if (pending.length === 0) return;
		await settingsManager.reload();
		const errors = settingsManager.drainErrors();
		if (errors.length === 0) return;
		throw new WebFault("STORAGE", errors.map((entry) => entry.error.message).join("; ") || "设置读取失败");
	}

	private async _rejectSettingsErrors(settingsManager: SettingsManager): Promise<void> {
		const errors = settingsManager.drainErrors();
		if (errors.length === 0) return;
		await settingsManager.reload();
		throw new WebFault("STORAGE", errors.map((entry) => entry.error.message).join("; ") || "设置写入失败");
	}

	private _applyPiSetting(key: string, value: unknown): PiSettingApplyResult {
		const sm = this._settingsManager();
		const session = this._session;

		switch (key) {
			case "defaultProvider": sm.setDefaultProvider(value as string); return {};
			case "defaultModel": sm.setDefaultModel(value as string); return {};
			case "defaultThinkingLevel": sm.setDefaultThinkingLevel(value as ThinkingLevel); return {};
			case "transport": sm.setTransport(value as "auto" | "sse" | "websocket"); return {};
			case "steeringMode":
				if (session) session.setSteeringMode(value as "all" | "one-at-a-time");
				else sm.setSteeringMode(value as "all" | "one-at-a-time");
				return {};
			case "followUpMode":
				if (session) session.setFollowUpMode(value as "all" | "one-at-a-time");
				else sm.setFollowUpMode(value as "all" | "one-at-a-time");
				return {};
			case "theme": sm.setTheme(value as string); return {};
			case "hideThinkingBlock": sm.setHideThinkingBlock(value as boolean); return {};
			case "shellPath":
				sm.setShellPath(value as string | undefined);
				return { reloadRuntime: true };
			case "quietStartup": sm.setQuietStartup(value as boolean); return {};
			case "shellCommandPrefix": sm.setShellCommandPrefix(value as string | undefined); return { reloadRuntime: true };
			case "npmCommand": sm.setNpmCommand(value as string[] | undefined); return { reloadRuntime: true };
			case "collapseChangelog": sm.setCollapseChangelog(value as boolean); return {};
			case "enableInstallTelemetry": sm.setEnableInstallTelemetry(value as boolean); return {};
			case "compactEnabled": sm.setCompactionEnabled(value as boolean); return {};
			case "compactionReserveTokens": return {};
			case "compactionKeepRecentTokens": return {};
			case "retryEnabled": sm.setRetryEnabled(value as boolean); return {};
			case "executionMode":
				sm.setExecutionMode(
					value === "unattended" || value === "read-only" ? value : "approval",
				);
				return { refreshSystemPrompt: true };
			case "verificationGate":
				sm.setVerificationGateEnabled(value as boolean);
				return { refreshSystemPrompt: true };
			case "enableSkillCommands": sm.setEnableSkillCommands(value as boolean); return { reloadRuntime: true };
			case "showImages": sm.setShowImages(value as boolean); return {};
			case "imageWidthCells": sm.setImageWidthCells(value as number); return {};
			case "autoResizeImages": sm.setImageAutoResize(value as boolean); return { reloadRuntime: true };
			case "blockImages": sm.setBlockImages(value as boolean); return {};
			case "clearOnShrink": sm.setClearOnShrink(value as boolean); return {};
			case "showTerminalProgress": sm.setShowTerminalProgress(value as boolean); return {};
			case "sessionDir": return {};
			case "httpIdleTimeoutMs": sm.setHttpIdleTimeoutMs(value as number); return {};
			case "enabledModels":
				sm.setEnabledModels(value as string[] | undefined);
				return { reapplyModelScope: true };
			case "extensionPaths": sm.setExtensionPaths(Array.isArray(value) ? value as string[] : []); return { reloadRuntime: true };
			case "skillPaths": sm.setSkillPaths(Array.isArray(value) ? value as string[] : []); return { reloadRuntime: true };
			case "promptTemplatePaths": sm.setPromptTemplatePaths(Array.isArray(value) ? value as string[] : []); return { reloadRuntime: true };
			case "themePaths": sm.setThemePaths(Array.isArray(value) ? value as string[] : []); return { reloadRuntime: true };
			case "packages":
				sm.setPackages(value as Array<{ source: string; extensions?: string[]; skills?: string[]; prompts?: string[]; themes?: string[] }>);
				return { reloadRuntime: true };
			case "doubleEscapeAction": sm.setDoubleEscapeAction(value as "fork" | "tree" | "none"); return {};
			case "treeFilterMode": sm.setTreeFilterMode(value as "default" | "no-tools" | "user-only" | "labeled-only" | "all"); return {};
			case "showHardwareCursor": sm.setShowHardwareCursor(value as boolean); return {};
			case "editorPaddingX": sm.setEditorPaddingX(value as number); return {};
			case "autocompleteMaxVisible": sm.setAutocompleteMaxVisible(value as number); return {};
			case "warnings": sm.setWarnings(value as { anthropicExtraUsage?: boolean }); return {};
			default:
				throw new Error(`Unknown setting key: ${key}`);
		}
	}

	async compact(customInstructions?: string): Promise<void> {
		const session = this._getSession();
		if (session.sessionManager.getAcp()) {
			throw new Error("ACP_COMPACTION_DISABLED");
		}
		await session.compact(customInstructions);
	}

	async setAcp(enabled: boolean): Promise<void> {
		await setSessionAcp(this._getSession(), enabled);
	}

	setSessionName(name: string): void {
		this._getSession().setSessionName(name);
	}

	getLastAssistantText(): string | undefined {
		return this._getSession().getLastAssistantText();
	}

	getState(): RpcSessionState {
		const session = this._getSession();
		const model = session.model;
		return {
			model: model ? { provider: model.provider, id: model.id } : undefined,
			thinkingLevel: session.thinkingLevel,
			isStreaming: session.isStreaming,
			isCompacting: this._isCompacting,
			isRetrying: session.isRetrying,
			retryAttempt: session.retryAttempt,
			executionMode: session.settingsManager.getExecutionMode(),
			steeringMode: session.steeringMode,
			followUpMode: session.followUpMode,
			sessionFile: session.sessionManager.getSessionFile() ?? undefined,
			sessionId: session.sessionId,
			sessionName: session.sessionManager.getSessionName() ?? undefined,
			autoCompactionEnabled: session.settingsManager.getCompactionEnabled(),
			acp: {
				enabled: session.sessionManager.getAcp(),
				locked: session.isAcpLocked(),
			},
			messageCount: session.messages.length,
			pendingMessageCount: this._pendingMessageCount,
			blockImages: session.settingsManager.getBlockImages(),
			goal: session.goal,
		};
	}

	getBackgroundTasks(): Array<{ taskId: string; command: string; pid?: number; startedAt: number; status: string }> {
		if (!this._session) return [];
		return this._session.backgroundTaskRegistry.getRunning().map((t) => ({
			taskId: t.taskId,
			command: t.command,
			pid: t.pid,
			startedAt: t.startedAt,
			status: t.status,
		}));
	}

	stopBackgroundTask(taskId: string): { found: boolean } {
		const result = this._getSession().backgroundTaskRegistry.stop(taskId);
		return { found: result.found };
	}

	getSessionStats(): SessionStats {
		const stats = this._getSession().getSessionStats();
		const extra = this._lifetimeAuxiliaryTokens();
		const tokens = {
			input: stats.tokens.input + extra.input,
			output: stats.tokens.output + extra.output,
			cacheRead: stats.tokens.cacheRead + extra.cacheRead,
			cacheWrite: stats.tokens.cacheWrite + extra.cacheWrite,
		};
		return {
			sessionFile: stats.sessionFile,
			sessionId: stats.sessionId,
			userMessages: stats.userMessages,
			assistantMessages: stats.assistantMessages,
			toolCalls: stats.toolCalls,
			toolResults: stats.toolResults,
			totalMessages: stats.totalMessages,
			tokens: {
				...tokens,
				total: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
			},
			cost: stats.cost + extra.cost,
			contextUsage: stats.contextUsage,
		};
	}

	getAvailableModels(): ModelInfo[] {
		if (this._session) {
			if (this._mockModel) {
				const mock = this._session.modelRegistry.find(this._mockModel.provider, this._mockModel.modelId);
				return mock ? [this._toModelInfo(mock)] : [];
			}
			const scopedModels = this._session.scopedModels;
			const models = scopedModels.length > 0
				? scopedModels.map((scoped) => scoped.model)
				: this._session.modelRegistry.getAvailable();
			return models.map((model) => this._toModelInfo(model));
		}
		try {
			return this._modelRegistry().getAvailable().map((model) => this._toModelInfo(model));
		} catch (err) {
			console.error("[SessionBridge] Error listing models without a session:", err);
			return [];
		}
	}

	private _toModelInfo(model: Model<Api>): ModelInfo {
		return {
			provider: model.provider,
			id: model.id,
			contextWindow: model.contextWindow,
			reasoning: model.reasoning,
			thinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
			input: model.input,
			thinkingLevelMap: model.thinkingLevelMap,
		};
	}

	async getCommands(): Promise<RpcSlashCommand[]> {
		try {
			const session = this._getSession();
			const builtInCommands: RpcSlashCommand[] = [
				{
					name: "goal",
					description: "创建、查看、暂停、恢复或完成持续目标",
					source: "builtin",
					sourceInfo: { path: "<builtin:goal>" },
				},
			];

			const extensionCommands: RpcSlashCommand[] = session.extensionRunner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: {
					path: command.sourceInfo?.path,
				},
			}));

			const promptTemplates: RpcSlashCommand[] = session.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: {
					path: template.sourceInfo?.path,
				},
			}));

			const skills: RpcSlashCommand[] = session.resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: {
					path: skill.sourceInfo?.path,
				},
			}));

			return [...builtInCommands, ...extensionCommands, ...promptTemplates, ...skills].map((command) => ({
					name: command.name,
					description: command.description,
					source: command.source,
					sourceInfo: {
						path: command.sourceInfo?.path,
					},
				}));
		} catch (err) {
			console.error("[SessionBridge] Error getting commands:", err);
			return [];
		}
	}

	getMessages(): AgentMessage[] {
		return this._getSession().messages;
	}

	isRunning(): boolean {
		return this._session !== null;
	}

	isStreaming(): boolean {
		return this._session?.isStreaming ?? false;
	}

	getStderr(): string {
		return "";
	}

	// =========================================================================
	// Session Config
	// =========================================================================

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this._getSession().setSteeringMode(mode);
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this._getSession().setFollowUpMode(mode);
	}

	setAutoCompact(enabled: boolean): void {
		this._getSession().setAutoCompactionEnabled(enabled);
	}

	// =========================================================================
	// Resource Management
	// =========================================================================

	async reloadResources(): Promise<void> {
		await this._getSession().reload();
	}

	getThemes(): ThemeInfo[] {
		try {
			const rl = this._getSession().resourceLoader;
			const themesResult = rl.getThemes();
			return themesResult.themes.map((t) => ({
				name: t.name ?? "Unknown",
				path: t.sourceInfo?.path,
				source: (t.sourceInfo?.scope === "user" || t.sourceInfo?.path) ? "custom" as const : "builtin" as const,
			}));
		} catch {
			return [];
		}
	}

	getResourceStatus(): ResourceStatus {
		try {
			const rl = this._getSession().resourceLoader;
			const extensions = rl.getExtensions();
			return {
				extensions: { loaded: extensions.extensions.length, errors: extensions.errors.map((e) => e.error.toString()) },
				skills: { loaded: rl.getSkills().skills.length },
				prompts: { loaded: rl.getPrompts().prompts.length },
				themes: { loaded: rl.getThemes().themes.length },
			};
		} catch {
			return {
				extensions: { loaded: 0, errors: [] },
				skills: { loaded: 0 },
				prompts: { loaded: 0 },
				themes: { loaded: 0 },
			};
		}
	}
	// =========================================================================
	// Event subscriptions
	// =========================================================================

	onEvent(listener: (event: AgentSessionEvent) => void): () => void {
		this._eventListeners.push(listener);
		return () => {
			const idx = this._eventListeners.indexOf(listener);
			if (idx !== -1) this._eventListeners.splice(idx, 1);
		};
	}

	onLifecycle<TEvent extends LifecycleEvent>(event: TEvent, listener: LifecycleListener<TEvent>): () => void {
		this._lifecycleListeners[event].push(listener);
		return () => {
			const arr = this._lifecycleListeners[event];
			const idx = arr.indexOf(listener);
			if (idx !== -1) arr.splice(idx, 1);
		};
	}

	onUserInputRequest(listener: UserInputRequestListener): () => void {
		this._userInputRequestListeners.push(listener);
		return () => {
			const idx = this._userInputRequestListeners.indexOf(listener);
			if (idx !== -1) this._userInputRequestListeners.splice(idx, 1);
		};
	}

	onUserInputDismissed(listener: (event: RequestUserInputDismissal) => void): () => void {
		this._userInputDismissedListeners.push(listener);
		return () => {
			const idx = this._userInputDismissedListeners.indexOf(listener);
			if (idx !== -1) this._userInputDismissedListeners.splice(idx, 1);
		};
	}

	/**
	 * Return the active request as a plain defensive snapshot; null when no
	 * request is active. Queued items are never visible to the renderer.
	 */
	getActiveUserInputRequest(): RequestUserInputRequest | null {
		const active = this._activeUserInputEntry;
		if (!active || active.state !== "active" || active.generation !== this._userInputGeneration) {
			return null;
		}
		return {
			id: active.request.id,
			purpose: active.request.purpose,
			questions: active.request.questions.map((question) => ({
				id: question.id,
				header: question.header,
				question: question.question,
				options: question.options?.map((option) => ({ ...option })),
			})),
		};
	}

	/**
	 * Settle the current generation's active request. Returns true when the id
	 * matches the active request, removing the signal listener, resolving the
	 * promise and then pumping the queue. A response never emits a dismissal.
	 * Late/unknown ids return false as a normal race outcome - never an error.
	 */
	respondUserInput(response: RequestUserInputResponse): boolean {
		const active = this._activeUserInputEntry;
		if (
			!active ||
			active.state !== "active" ||
			active.request.id !== response.id ||
			active.generation !== this._userInputGeneration
		) {
			return false;
		}
		if (active.request.purpose === "tool_approval" && response.cancelled !== true) {
			const approval = response.answers.approval;
			if (approval !== "允许执行" && approval !== "拒绝") return false;
		}
		active.state = "terminal";
		active.removeSignalListener?.();
		active.removeSignalListener = undefined;
		this._activeUserInputEntry = null;
		active.resolve(response);
		this._pumpUserInputQueue(this._userInputState);
		return true;
	}

	private _getSession(): AgentSession {
		if (!this._session) {
			throw new Error("Session not started. Call start() first.");
		}
		return this._session;
	}

	/**
	 * Enqueue a user-input request into a session-scoped FIFO (parent, project
	 * trust and nested tool approval all share this queue). The host callback
	 * captures the UserInputSessionState created for its generation: a state
	 * that was backgrounded keeps accepting requests into its own suspended
	 * FIFO, while a state marked closing rejects the call outright. The same
	 * immediate rejection applies when the signal is already aborted or the id
	 * duplicates an active/queued item of the same session.
	 */
	private _requestUserInputForGeneration(
		state: UserInputSessionState,
		request: RequestUserInputRequest,
		signal?: AbortSignal,
	): Promise<RequestUserInputResponse> {
		return new Promise((resolve, reject) => {
			if (state.queueClosing) {
				reject(new Error("Session closed before user input was provided."));
				return;
			}
			if (signal?.aborted) {
				reject(new Error("request_user_input was aborted."));
				return;
			}
			if (this._hasUserInputId(state, request.id)) {
				reject(new Error(`Duplicate user input request id: ${request.id}`));
				return;
			}

			const entry: UserInputEntry = {
				request,
				generation: state.generation,
				signal,
				state: "queued",
				resolve,
				reject,
				removeSignalListener: undefined,
			};
			// Observe the signal from enqueue time: a queued abort removes and
			// rejects only itself (never displayed, so no dismissal); an active
			// abort dismisses exactly once and pumps the next request.
			if (signal && !signal.aborted) {
				const onAbort = () => {
					if (entry.state === "queued") {
						this._removeQueuedUserInput(state, entry);
						entry.state = "terminal";
						entry.reject(new Error("request_user_input was aborted."));
					} else if (entry.state === "active") {
						this._abortActiveUserInput(state, state.queueClosing ? "session_closed" : "aborted");
					}
					this._syncBackgroundUserInputState(state);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				entry.removeSignalListener = () => signal.removeEventListener("abort", onAbort);
			}
			state.queue.push(entry);
			this._pumpUserInputQueue(state);
			this._syncBackgroundUserInputState(state);
		});
	}

	/** Active-session views over the shared user-input state object (Stage B §4.2). */
	private get _userInputQueue(): UserInputEntry[] {
		return this._userInputState.queue;
	}

	private get _activeUserInputEntry(): UserInputEntry | null {
		return this._userInputState.activeEntry;
	}

	private set _activeUserInputEntry(entry: UserInputEntry | null) {
		this._userInputState.activeEntry = entry;
	}

	private get _userInputQueueClosing(): boolean {
		return this._userInputState.queueClosing;
	}

	private get _userInputGeneration(): number {
		return this._userInputState.generation;
	}

	private _hasUserInputId(state: UserInputSessionState, id: string): boolean {
		if (state.activeEntry?.request.id === id) {
			return true;
		}
		return state.queue.some((entry) => entry.request.id === id);
	}

	private _removeQueuedUserInput(state: UserInputSessionState, entry: UserInputEntry): void {
		const index = state.queue.indexOf(entry);
		if (index !== -1) {
			state.queue.splice(index, 1);
		}
	}

	/**
	 * Promote the queue head to active and emit its request (never queued
	 * items). Only the ACTIVE session's state is ever pumped: a backgrounded
	 * session's entries stay queued and are pumped on re-attach (D3.3).
	 */
	private _pumpUserInputQueue(state: UserInputSessionState): void {
		if (state !== this._userInputState) {
			return;
		}
		if (state.queueClosing || state.activeEntry) {
			return;
		}
		const entry = state.queue.shift();
		if (!entry) {
			return;
		}
		if (entry.state !== "queued" || entry.generation !== state.generation) {
			// Defensive: an entry aborted while queued or belonging to a stale
			// generation must never reach the renderer; it gets no dismissal.
			if (entry.state === "queued") {
				entry.state = "terminal";
				entry.removeSignalListener?.();
				entry.removeSignalListener = undefined;
				entry.reject(new Error("request_user_input was aborted."));
			}
			this._pumpUserInputQueue(state);
			return;
		}
		entry.state = "active";
		state.activeEntry = entry;
		for (const listener of this._userInputRequestListeners) {
			try {
				listener(entry.request);
			} catch (err) {
				console.error("[SessionBridge] User input request listener error:", err);
			}
		}
	}

	/**
	 * Active signal abort: mark terminal, emit the dismissal exactly once,
	 * reject, then pump the next request. After the queue is marked closing the
	 * dismissal is "session_closed" so a close-driven abort is never misjudged
	 * as a user denial.
	 */
	private _abortActiveUserInput(state: UserInputSessionState, reason: RequestUserInputDismissalReason): void {
		const active = state.activeEntry;
		if (!active || active.state !== "active") {
			return;
		}
		this._settleUserInputTerminal(state, active, reason, new Error("request_user_input was aborted."));
		this._pumpUserInputQueue(state);
	}

	/**
	 * Terminal settle of a displayed request: exactly-once dismissal + reject.
	 * The dismissal is a renderer-facing close semantic for the DISPLAYED
	 * request, so only the active session's state emits; a backgrounded
	 * session's card was already cleared by the "session_backgrounded"
	 * dismissal at detach (D2.4).
	 */
	private _settleUserInputTerminal(
		state: UserInputSessionState,
		entry: UserInputEntry,
		reason: RequestUserInputDismissalReason,
		error: Error,
	): void {
		if (entry.state === "terminal") {
			return;
		}
		entry.state = "terminal";
		entry.removeSignalListener?.();
		entry.removeSignalListener = undefined;
		if (state.activeEntry === entry) {
			state.activeEntry = null;
		}
		if (state === this._userInputState) {
			this._emitUserInputDismissal(entry.request.id, reason);
		}
		entry.reject(error);
	}

	/**
	 * Mark a session-scoped queue closing and invalidate its generation. The
	 * generation is reallocated from the monotonic seed so a closing state can
	 * never alias a live one.
	 */
	private _markUserInputStateClosing(state: UserInputSessionState): void {
		state.queueClosing = true;
		state.generation = ++this._userInputGenerationSeed;
	}

	/**
	 * Settle every pending entry of a closing state: the displayed request gets
	 * an exactly-once "session_closed" dismissal (suppressed for a
	 * backgrounded state whose card is already cleared), queued requests are
	 * rejected without a dismissal (they were never displayed). Never pumps
	 * afterwards; only a new generation reopens the queue.
	 */
	private _settleClosedUserInputState(state: UserInputSessionState): void {
		const active = state.activeEntry;
		if (active && active.state === "active") {
			this._settleUserInputTerminal(
				state,
				active,
				"session_closed",
				new Error("Session closed before user input was provided."),
			);
		}
		const queued = state.queue.splice(0);
		for (const entry of queued) {
			if (entry.state === "queued") {
				entry.state = "terminal";
				entry.removeSignalListener?.();
				entry.removeSignalListener = undefined;
				entry.reject(new Error("Session closed before user input was provided."));
			}
		}
	}

	private _emitUserInputDismissal(id: string, reason: RequestUserInputDismissalReason): void {
		const event: RequestUserInputDismissal = { id, reason };
		for (const listener of this._userInputDismissedListeners) {
			try {
				listener(event);
			} catch (err) {
				console.error("[SessionBridge] User input dismissal listener error:", err);
			}
		}
	}

	private async _preparePromptInput(
		text: string,
		filePaths?: readonly string[],
		clipboardImages?: ClipboardImage[],
	): Promise<{
		text: string;
		images?: ImageContent[];
		displayText?: string;
		attachments?: ChatMessageAttachment[];
	}> {
		const session = this._getSession();
		const auxiliaryUsage = this._auxiliaryUsage;
		const eyeUsage = this._eyeUsage;
		const allImages: ImageContent[] = [];
		const allAttachments: ChatMessageAttachment[] = [];
		const parts: string[] = [];

		// Process file paths
		if (filePaths && filePaths.length > 0) {
			const processed = await processChatFiles(filePaths, this._physicalCwd, {
				autoResizeImages: session.settingsManager.getImageAutoResize(),
				// Optional display-path translation for attachment paths.
				displayPath: this._executionContext?.executionBackend?.paths.displayPath,
			});
			if (processed.text) parts.push(processed.text);
			allImages.push(...processed.images);
			allAttachments.push(...processed.attachments);
		}

		// Process clipboard images
		if (clipboardImages && clipboardImages.length > 0) {
			for (let i = 0; i < clipboardImages.length; i++) {
				const img = clipboardImages[i];
				allImages.push({
					type: "image",
					mimeType: img.mimeType,
					data: img.base64,
				});
				allAttachments.push({
					path: `clipboard-image-${i + 1}`,
					name: `clipboard-image-${i + 1}.${img.mimeType.split("/")[1] || "png"}`,
					kind: "image",
				});
			}
		}

		if (text) parts.push(text);

		if (session.settingsManager.getBlockImages()) {
			return {
				text: parts.join(""),
				images: undefined,
				displayText: text,
				attachments: allAttachments,
			};
		}

		const visualContext = await this._tryTakeHerEyes(session, text, allImages, allAttachments, auxiliaryUsage, eyeUsage);
		if (visualContext) {
			parts.push(visualContext);
			return {
				text: parts.join(""),
				images: undefined,
				displayText: text,
				attachments: allAttachments,
			};
		}

		return {
			text: parts.join(""),
			images: allImages.length > 0 ? allImages : undefined,
			displayText: text,
			attachments: allAttachments,
		};
	}

	private async _tryTakeHerEyes(
		session: AgentSession,
		userText: string,
		images: ImageContent[],
		attachments: ChatMessageAttachment[],
		auxiliaryUsage: AuxiliaryUsageTotals,
		eyeUsage: AuxiliaryUsageTotals,
		signal?: AbortSignal,
	): Promise<string | null> {
		if (this._mockModel || signal?.aborted || images.length === 0) return null;

		if (session.settingsManager.getBlockImages()) return null;
		const mainModel = session.model;
		if (!mainModel) return null;
		if (mainModel.input.includes("image")) return null;

		const config = this._guiSettings?.takeHerEyes;
		if (!config?.enabled || !config.provider || !config.modelId) return null;

		const eyeModel = session.modelRegistry.find(config.provider, config.modelId);
		if (!eyeModel || !eyeModel.input.includes("image")) return null;
		if (!session.modelRegistry.hasConfiguredAuth(eyeModel)) return null;

		const operationId = `eye_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
		let emittedStart = false;
		const emitEnd = (success: boolean, errorMessage?: string): void => {
			if (!emittedStart || this._session !== session) return;
			this._emitSessionEvent({
				type: "eye_model_end",
				id: operationId,
				provider: eyeModel.provider,
				modelId: eyeModel.id,
				imageCount: images.length,
				success,
				errorMessage,
			});
			emittedStart = false;
		};

		try {
			const auth = await session.modelRegistry.getApiKeyAndHeaders(eyeModel);
			if (!auth.ok) {
				console.warn(`[takeHerEyes] Auth unavailable for ${eyeModel.provider}/${eyeModel.id}: ${auth.error}`);
				return null;
			}

			if (this._session === session) {
				this._emitSessionEvent({
					type: "eye_model_start",
					id: operationId,
					provider: eyeModel.provider,
					modelId: eyeModel.id,
					imageCount: images.length,
				});
				emittedStart = true;
			}

			if (signal?.aborted) return null;
			const response = await completeSimple(eyeModel, this._createEyeContext(userText, images, attachments), {
				apiKey: auth.apiKey,
				headers: auth.headers,
				maxTokens: TAKE_HER_EYES_MAX_TOKENS,
				timeoutMs: TAKE_HER_EYES_TIMEOUT_MS,
				maxRetries: 0,
				signal,
			});
			const usage = response.usage;
			for (const total of [auxiliaryUsage, eyeUsage]) {
				total.input += usage.input;
				total.output += usage.output;
				total.cacheRead += usage.cacheRead;
				total.cacheWrite += usage.cacheWrite;
				total.cost += usage.cost.total;
			}

			if (response.stopReason === "error") {
				const errorMessage = response.errorMessage ?? "unknown error";
				console.warn(`[takeHerEyes] Vision model failed: ${errorMessage}`);
				emitEnd(false, errorMessage);
				return null;
			}

			const description = response.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text.trim())
				.filter(Boolean)
				.join("\n")
				.trim();

			if (!description) {
				emitEnd(false, "Vision model returned no text.");
				return null;
			}
			emitEnd(true);
			return this._formatVisualContext(description, eyeModel, images.length);
		} catch (error) {
			emitEnd(false, error instanceof Error ? error.message : String(error));
			console.warn("[takeHerEyes] Vision preprocessing failed:", error);
			return null;
		}
	}

	private _createEyeContext(
		userText: string,
		images: ImageContent[],
		attachments: ChatMessageAttachment[],
	): Context {
		const imageNames = attachments
			.filter((attachment) => attachment.kind === "image")
			.map((attachment, index) => `Image ${index + 1}: ${attachment.name} (${attachment.path})`);
		const prompt = [
			userText
				? `User request:\n${userText}`
				: "User request:\nDescribe the attached image(s) accurately.",
			imageNames.length > 0 ? `Attached image order:\n${imageNames.join("\n")}` : "",
			"Return a concise but complete visual context for another model. Label details by image number when multiple images are attached.",
		].filter(Boolean).join("\n\n");

		const content: Array<TextContent | ImageContent> = [
			{ type: "text", text: prompt },
			...images,
		];

		return {
			systemPrompt: TAKE_HER_EYES_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content,
					timestamp: Date.now(),
				},
			],
		};
	}

	private _formatVisualContext(description: string, eyeModel: Model<Api>, imageCount: number): string {
		return [
			"",
			`<visual_context generated_by="takeHerEyes" model="${eyeModel.provider}/${eyeModel.id}" image_count="${imageCount}">`,
			"The user attached image(s), but the current main model cannot view images directly.",
			"A separate vision model produced the following description. Use it as visual evidence and preserve uncertainty.",
			description,
			"</visual_context>",
			"",
		].join("\n");
	}

	private _lifetimeAuxiliaryTokens(): AuxiliaryUsageTotals {
		const totals = {
			input: this._eyeUsage.input,
			output: this._eyeUsage.output,
			cacheRead: this._eyeUsage.cacheRead,
			cacheWrite: this._eyeUsage.cacheWrite,
			cost: this._eyeUsage.cost,
		};
		return totals;
	}

	private _applyEnabledModelScope(session: AgentSession): void {
		const patterns = session.settingsManager.getEnabledModels()?.map((pattern) => pattern.trim()).filter(Boolean);
		if (!patterns || patterns.length === 0) {
			session.setScopedModels([]);
			return;
		}
		session.setScopedModels(this._resolveScopedModels(session, patterns));
	}

	private _resolveScopedModels(
		session: AgentSession,
		patterns: string[],
	): Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> {
		const availableModels = session.modelRegistry.getAvailable();
		const scopedModels: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> = [];
		const seen = new Set<string>();

		for (const rawPattern of patterns) {
			const { pattern, thinkingLevel } = this._parseScopedModelPattern(rawPattern);
			if (!pattern) continue;

			const hasGlob = pattern.includes("*") || pattern.includes("?");
			const regex = hasGlob ? globPatternToRegExp(pattern) : undefined;
			const patternLower = pattern.toLowerCase();

			for (const model of availableModels) {
				const fullId = `${model.provider}/${model.id}`;
				const matches = regex
					? regex.test(fullId) || regex.test(model.id)
					: fullId.toLowerCase() === patternLower || model.id.toLowerCase() === patternLower;
				if (!matches) continue;

				const key = `${model.provider}/${model.id}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const supportedThinking = getSupportedThinkingLevels(model) as ThinkingLevel[];
				scopedModels.push({
					model,
					thinkingLevel: thinkingLevel && supportedThinking.includes(thinkingLevel) ? thinkingLevel : undefined,
				});
			}
		}

		return scopedModels;
	}

	private _parseScopedModelPattern(rawPattern: string): { pattern: string; thinkingLevel?: ThinkingLevel } {
		const trimmed = rawPattern.trim();
		const colonIndex = trimmed.lastIndexOf(":");
		if (colonIndex === -1) return { pattern: trimmed };

		const suffix = trimmed.slice(colonIndex + 1);
		if (this._isThinkingLevel(suffix)) {
			return {
				pattern: trimmed.slice(0, colonIndex),
				thinkingLevel: suffix,
			};
		}
		return { pattern: trimmed };
	}

	private _isThinkingLevel(value: string): value is ThinkingLevel {
		return value === "off" ||
			value === "minimal" ||
			value === "low" ||
			value === "medium" ||
			value === "high" ||
			value === "xhigh";
	}

	private async _openLatestWebSession(sessionDir: string): Promise<SessionManager> {
		const listed = await SessionManager.list(this._physicalCwd, sessionDir, undefined, {
			includeAllMessagesText: false,
		});
		for (const info of listed) {
			if (this._webSessionFileProblem(info.path, info.id) === null) {
				return SessionManager.open(info.path, sessionDir, this._physicalCwd);
			}
		}
		return SessionManager.create(this._physicalCwd, sessionDir, {
			acp: guiDefaultAcp(this._guiSettings),
		});
	}

	async openWebSession(targetId: string | null): Promise<void> {
		const web = this._web;
		if (!web || !this._session || this._physicalCwd === "") {
			throw new WebFault("UNAVAILABLE", "会话未激活");
		}
		this._assertWebIdle();
		const restore = this._captureWebRestore();
		if (targetId !== null) {
			const listed = await SessionManager.list(this._physicalCwd, web.sessionsDir, undefined, {
				includeAllMessagesText: false,
			});
			const match = listed.find((session) => session.id === targetId);
			if (!match) throw new WebFault("NOT_FOUND", "会话不存在");
			const problem = this._webSessionFileProblem(match.path, targetId);
			if (problem) throw new WebFault("BAD_FILE", problem);
			await this._closeCurrentSession("resume", match.path);
			try {
				const manager = SessionManager.open(match.path, web.sessionsDir, this._physicalCwd);
				await this._activateWebManager(manager, {
					type: "session_start",
					reason: "resume",
					previousSessionFile: restore.file,
				});
			} catch (error) {
				await this._restoreWebSession(restore);
				throw error;
			}
			return;
		}
		await this._closeCurrentSession("new");
		try {
			const manager = SessionManager.create(this._physicalCwd, web.sessionsDir, {
				acp: guiDefaultAcp(this._guiSettings),
			});
			await this._activateWebManager(manager, {
				type: "session_start",
				reason: "new",
				previousSessionFile: restore.file,
			});
		} catch (error) {
			await this._restoreWebSession(restore);
			throw error;
		}
	}

	private _captureWebRestore(): { file?: string; id?: string; acp: boolean } {
		const manager = this._sessionManager;
		return {
			file: this._session?.sessionFile ?? manager?.getSessionFile(),
			id: this._session?.sessionId ?? manager?.getSessionId(),
			acp: manager?.getAcp() === true,
		};
	}

	private async _activateWebManager(manager: SessionManager, event: SessionStartEvent): Promise<void> {
		this._sessionManager = manager;
		const result = await this._createSession(this._physicalCwd, manager, event);
		await this._activateSession(result.session);
	}

	private async _restoreWebSession(point: { file?: string; id?: string; acp: boolean }): Promise<void> {
		const web = this._web;
		if (!web) throw new WebFault("UNAVAILABLE", "会话恢复失败", true);
		const file = point.file && existsSync(point.file) ? point.file : undefined;
		try {
			const manager = file
				? SessionManager.open(file, web.sessionsDir, this._physicalCwd)
				: SessionManager.create(this._physicalCwd, web.sessionsDir, {
						...(point.id ? { id: point.id } : {}),
						acp: point.acp,
					});
			await this._activateWebManager(manager, {
				type: "session_start",
				reason: file ? "resume" : "new",
			});
		} catch {
			this._session = null;
			this._sessionManager = null;
			throw new WebFault("UNAVAILABLE", "会话恢复失败", true);
		}
	}

	private _webSessionFileProblem(filePath: string, expectedId: string): string | null {
		const sessionDir = this._web?.sessionsDir;
		if (!sessionDir) return "会话目录不可用";
		const candidate = resolve(filePath);
		const root = resolve(sessionDir);
		const relativePath = relative(root, candidate);
		if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
			return "会话文件不在会话目录内";
		}
		if (!candidate.toLowerCase().endsWith(".jsonl")) return "会话文件不是 JSONL";
		let stats;
		try {
			stats = lstatSync(candidate);
		} catch {
			return "会话文件无法读取";
		}
		if (stats.isSymbolicLink()) return "会话文件不能是链接";
		if (!stats.isFile()) return "会话文件不是普通文件";
		const header = this._readWebSessionHeader(candidate);
		if (!header) return "会话头无效";
		if (header.id !== expectedId) return "会话头 ID 不匹配";
		if (!header.cwd || resolve(header.cwd) !== resolve(this._physicalCwd)) return "会话头 cwd 不匹配";
		if (header.version !== CURRENT_SESSION_VERSION) {
			return "会话版本不受支持";
		}
		// SDK open skips malformed lines and can rewrite old session formats.
		// Reject invalid documents before allowing either open or recovery writes.
		try {
			branchFromEntries(loadSessionDocument(candidate).entries);
		} catch {
			return "会话文件不完整或过大，已保留原文件";
		}
		return null;
	}

	private _readWebSessionHeader(filePath: string): { id: string; cwd?: string; version?: number } | null {
		try {
			const fd = openSync(filePath, "r");
			try {
				const buffer = Buffer.alloc(65536);
				const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
				const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n")[0]?.replace(/\r$/, "");
				if (!firstLine) return null;
				const header = JSON.parse(firstLine) as {
					type?: unknown;
					id?: unknown;
					cwd?: unknown;
					version?: unknown;
				};
				if (header.type !== "session" || typeof header.id !== "string") return null;
				return {
					id: header.id,
					cwd: typeof header.cwd === "string" ? header.cwd : undefined,
					version: typeof header.version === "number" ? header.version : undefined,
				};
			} finally {
				closeSync(fd);
			}
		} catch {
			return null;
		}
	}

	private async _prepareWebPrompt(
		session: AgentSession,
		input: PreparedInput,
		signal: AbortSignal,
	): Promise<{
		text: string;
		images?: ImageContent[];
		displayText: string;
		attachments: ChatMessageAttachment[];
	}> {
		if (signal.aborted) throw new WebFault("INTERRUPTED", "已取消");
		const attachments = input.attachments;
		if (session.settingsManager.getBlockImages() || input.images.length === 0) {
			return { text: input.text, displayText: input.displayText, attachments };
		}
		const visual = await this._tryTakeHerEyes(
			session,
			input.displayText || input.text,
			input.images,
			attachments,
			this._auxiliaryUsage,
			this._eyeUsage,
			signal,
		);
		if (signal.aborted) throw new WebFault("INTERRUPTED", "已取消");
		if (visual) {
			return { text: input.text + visual, displayText: input.displayText, attachments };
		}
		return { text: input.text, images: input.images, displayText: input.displayText, attachments };
	}

	private _getSessionDir(_cwd: string, defaultSessionDir: string | undefined): string | undefined {
		return defaultSessionDir;
	}

	private _assertSessionPathInNamespace(sessionPath: string, sessionDir: string): void {
		const candidatePath = resolve(sessionPath);
		const namespacePath = resolve(sessionDir);
		const relativePath = relative(namespacePath, candidatePath);
		if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
			throw new Error("Session path is outside the active session namespace.");
		}
	}

	private async _createSession(
		cwd: string,
		sessionManager: SessionManager,
		sessionStartEvent: SessionStartEvent,
		settingsManager = this._createSettingsManager(cwd),
	): Promise<CreateAgentSessionResult> {
		const context = this._executionContext!;
		const agentDir = getAgentDir();
		const genId = ++this._userInputGenerationSeed;
		const userInputState: UserInputSessionState = {
			queue: [],
			activeEntry: null,
			queueClosing: false,
			generation: genId,
		};
		this._userInputState = userInputState;
		const requestUserInput = (request: RequestUserInputRequest, signal?: AbortSignal) =>
			this._requestUserInputForGeneration(userInputState, request, signal);
		// ResourceLoader.reload() reloads settings. Pass explicit defaults only
		// for a new session so restored sessions keep their recorded model.
		const defaults = this._web && !sessionManager.isFlushed() && !this._mockModel ? this._guiSettings : undefined;
		const sessionOptions: SoloSessionOptions["sessionOptions"] = {
			cwd,
			agentDir,
			sessionManager,
			settingsManager,
			sessionStartEvent,
			requestUserInput,
			...(defaults?.defaultThinkingLevel ? { thinkingLevel: defaults.defaultThinkingLevel } : {}),
			...(this._web
				? {
						tools: [...WEB_BUILTIN_TOOLS, ...ACP_TOOL_NAMES],
						enableBuiltInEnhancementTools: true,
						hostToolPolicyOverride: webHostToolPolicy,
					}
				: {}),
		};
		let session: AgentSession | undefined;
		try {
			{
				const auxiliaryUsage = createEmptyAuxiliaryUsage();
				if (defaults?.defaultProvider && defaults.defaultModel) {
					const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
					const modelRegistry = ModelRegistry.create(authStorage, join(agentDir, "models.json"));
					const model = modelRegistry.find(defaults.defaultProvider, defaults.defaultModel);
					sessionOptions.authStorage = authStorage;
					sessionOptions.modelRegistry = modelRegistry;
					if (model && modelRegistry.hasConfiguredAuth(model)) sessionOptions.model = model;
				}
				const soloOptions: SoloSessionOptions = {
					context,
					sessionOptions,
					webPrompt: this._web ? writingPrompt(this._web.office) : undefined,
					preparePlanningPrompt: async (request) => {
						const session = this._getSession();
						this._recordValidSoloSessionOnce();
						const { text, ...options } = await this._preparePromptInput(request.text, request.filePaths, request.images);
						this._assertLiveSession(session);
						return { text, options };
					},
					resolvePlanningModel: (parent) => {
						const cfg = this._guiSettings?.planModel;
						if (cfg) {
							const model = parent.modelRegistry.find(cfg.provider, cfg.modelId);
							if (!model) return { error: `plan model not found: ${cfg.provider}/${cfg.modelId}` };
							if (!parent.modelRegistry.hasConfiguredAuth(model)) {
								return { error: `no configured credentials for ${cfg.provider}/${cfg.modelId}` };
							}
							return { model, thinkingLevel: this._guiSettings?.planThinkingLevel ?? parent.thinkingLevel };
						}
						if (!parent.model) return { error: "the session has no active model" };
						return { model: parent.model, thinkingLevel: parent.thinkingLevel };
					},
					recordAuxiliaryUsage: (usage) => {
						auxiliaryUsage.input += usage.input;
						auxiliaryUsage.output += usage.output;
						auxiliaryUsage.cacheRead += usage.cacheRead;
						auxiliaryUsage.cacheWrite += usage.cacheWrite;
						auxiliaryUsage.cost += usage.cost;
					},
					recordProductEvent: (event) => this._productEventCollector?.record(event as never),
					hostTools: () => ({
						extensionFactories: this._mockExtensionFactory ? [this._mockExtensionFactory] : [],
						...(this._web ? { customTools: [this._web.publishTool] } : {}),
					}),
				};
				const solo = await createSoloSession(soloOptions);
				this._generation = { ...solo, genId, agentDir, auxiliaryUsage };
				this._authStorage = solo.authStorage;
				if (this._web) solo.session.agent.toolExecution = "sequential";
				this._applyEnabledModelScope(solo.session);
				if (this._mockModel) {
					const model = solo.session.modelRegistry.find(this._mockModel.provider, this._mockModel.modelId);
					if (model) {
						await solo.session.setModel(model);
						console.log("[SessionBridge] mock model selected:", this._mockModel.provider + "/" + this._mockModel.modelId);
					} else {
						throw new WebFault("BAD_CONFIG", "演示模型未注册，已停止本次启动。");
					}
				}
				try {
					const toolNames = solo.session.getActiveToolNames();
					console.log("[SessionBridge] active tools:", JSON.stringify(toolNames));
				} catch (err) {
					console.warn("[SessionBridge] failed to list active tools:", err);
				}
				return solo;
			}
		} catch (error) {

			await this._disposeCandidateRuntime(session);
			throw error;
		}
	}

	private async _disposeCandidateRuntime(candidateSession?: AgentSession): Promise<void> {
		const generation = this._generation;
		this._generation = null;
		const userInput = this._userInputState;
		this._authStorage = null;
		if (generation) {
			await generation.close({
				planReason: "host_disposed",
				appShuttingDown: this._appShuttingDown,
				markInputClosing: () => this._markUserInputStateClosing(userInput),
				closeInput: () => this._settleClosedUserInputState(userInput),
				disposeHostTools: async () => {},
			}).catch((error: unknown) => console.error("[SessionBridge] Error closing candidate session:", error));
			return;
		}
		this._markUserInputStateClosing(userInput);
		this._settleClosedUserInputState(userInput);
		try {
			await candidateSession?.dispose();
		} catch (error) {
			console.error("[SessionBridge] Error disposing candidate session:", error);
		}
	}


	private async _activateSession(session: AgentSession): Promise<void> {
		this._session = session;
		this._setupEventSubscription(session);
		try {
			await this._bindExtensions();
			this._auxiliaryUsage = this._generation?.auxiliaryUsage ?? createEmptyAuxiliaryUsage();
			this._eyeUsage = createEmptyAuxiliaryUsage();
			if (this._generation) {
				await this._generation.initialize({ taskLinkHydration: this._planTaskLinkHydration });
				this._planTaskLinkHydration = "session_reopen";
			}
		} catch (err) {
			this._session = null;
			this._unsubscribe?.();
			this._unsubscribe = null;
			await this._disposeCandidateRuntime(session);
			throw err;
		}
		this._emitLifecycle("ready");
	}

	private _assertLiveSession(session: AgentSession): void {
		if (this._session === session) return;
		for (const record of this._backgroundSessions.values()) {
			if (record.session === session) return;
		}
		throw new Error("Session closed while preparing the prompt.");
	}

	/** Count each Solo session once for the valid-sessions baseline (content never recorded). */
	private _recordValidSoloSessionOnce(): void {
		if (this._validSoloSessionRecorded) {
			return;
		}
		this._validSoloSessionRecorded = true;
		this._productEventCollector?.recordValidSoloSession();
	}

	private async _closeCurrentSession(
		reason: SessionShutdownEvent["reason"],
		targetSessionFile?: string,
	): Promise<boolean> {
		const session = this._session;
		const generation = this._generation;
		const userInput = this._userInputState;
		try {
			session?.sessionManager.flushIfHasUserMessages();
		} catch (err) {
			console.warn("[SessionBridge] Failed to flush unpersisted user messages:", err);
		}
		this._generation = null;
		generation?.suspendDelivery();
		return this._closeTarget(
			{ session, generation, userInput },
			reason,
			targetSessionFile,
			() => {
				this._unsubscribe?.();
				this._unsubscribe = null;
				this._session = null;
				this._sessionManager = null;
				this._isCompacting = false;
				this._pendingMessageCount = 0;
				this._auxiliaryUsage = createEmptyAuxiliaryUsage();
				this._eyeUsage = createEmptyAuxiliaryUsage();
				this._validSoloSessionRecorded = false;
			},
		);
	}

	/**
	 * Stage B §4.5: the single "real close" implementation, parameterized by
	 * target - the active bridge fields (via _closeCurrentSession, whose
	 * teardown clears them) or one backgrounded record (teardown is a no-op;
	 * the caller has already removed the record from the map). The step order
	 * is the pre-existing _closeCurrentSession order and must not drift.
	 */
	private async _closeTarget(
		target: {
			session: AgentSession | null;
			generation: RuntimeGeneration | null;
			userInput: UserInputSessionState;
		},
		reason: SessionShutdownEvent["reason"],
		targetSessionFile: string | undefined,
		teardownActiveFields: () => void,
	): Promise<boolean> {
		const { session, generation, userInput } = target;
		if (generation) {
			try {
				await generation.close({
					reason,
					targetSessionFile,
					appShuttingDown: this._appShuttingDown,
					markInputClosing: () => this._markUserInputStateClosing(userInput),
					closeInput: () => this._settleClosedUserInputState(userInput),
					onBeforeParentClose: teardownActiveFields,
					disposeHostTools: async () => {},
				});
			} catch (err) {
				console.error("[SessionBridge] Error during Solo session close:", err);
			}
			return true;
		}
		teardownActiveFields();
		this._markUserInputStateClosing(userInput);
		this._settleClosedUserInputState(userInput);
		try {
			await session?.dispose({ reason, targetSessionFile });
		} catch (err) {
			console.error("[SessionBridge] Error during session dispose:", err);
		}
		return session !== null;
	}

	// =========================================================================
	// Stage B: background live sessions (solo bridge session parallelism)
	// =========================================================================

	/**
	 * Stage B D1: busy = the agent loop is streaming, a compaction is in
	 * flight, or steering/follow-up messages are still queued. A session merely
	 * waiting for user input is busy through its streaming agent loop; the
	 * record state tracks the distinction for the badge.
	 */
	private _isSessionBusy(): boolean {
		const session = this._session;
		if (!session) {
			return false;
		}
		return session.isStreaming || this._isCompacting || this._pendingMessageCount > 0;
	}

	/**
	 * Stage B D2 entry point: on switch/new/fork, detach the busy active solo
	 * session to the background instead of closing it. Returns false (caller
	 * falls back to the historical close) when idle, or the session
	 * has no persisted file to re-attach by.
	 */
	private _detachActiveSessionIfBusy(): boolean {
		if (this._web) return false;
		if (!this._isSessionBusy()) {
			return false;
		}
		return this._detachActiveSession();
	}

	private _assertWebIdle(): void {
		if (this._web && this._isSessionBusy()) {
			throw new WebFault("BUSY", "会话正在运行，不能切换");
		}
	}

	/**
	 * Stage B D2: detach the busy active session. Steps are normative (SDD
	 * §4.4 D2.1-D2.8): snapshot the migrated fields and reset the bridge slot
	 * (I1/I2), unsubscribe the FORWARDING subscription (background events must
	 * never reach _eventListeners, H6), clear the renderer input card with a
	 * "session_backgrounded" dismissal WITHOUT settling the bridge queue,
	 * keep plan/session/foreground groups alive, attach the D5
	 * state-tracking subscription, broadcast, and enforce the running cap.
	 * Synchronous end to end so no background event can slip between the
	 * subscription swaps.
	 */
	private _detachActiveSession(): boolean {
		const session = this._session;
		const sessionManager = this._sessionManager;
		const generation = this._generation;
		if (!session || !sessionManager || !generation) {
			return false;
		}
		const sessionFile = session.sessionFile ?? sessionManager.getSessionFile();
		if (!sessionFile) {
			// An unpersisted session has no path to re-attach by; close it.
			return false;
		}
		const path = resolve(sessionFile);
		const userInput = this._userInputState;
		// D6: side questions are foreground UX; cancel an in-flight one.
		this._btwCoordinator?.cancel();
		this._btwCoordinator = null;
		// D2.2: unsubscribe the forwarding subscription.
		this._unsubscribe?.();
		this._unsubscribe = null;
		// D2.4: clear the renderer card only; the bridge-side entry stays
		// suspended (a dismissal would be a close semantic). The generation
		// guard keeps a late renderer response from crossing into the next
		// session's queue.
		const suspended = userInput.activeEntry;
		if (suspended && suspended.state === "active") {
			this._emitUserInputDismissal(suspended.request.id, "session_backgrounded");
		}
		const record: BackgroundLiveSession = {
			path,
			session,
			sessionManager,
			generation,
			unsubscribe: () => {},
			state: suspended ? "waiting_input" : "running",
			pendingCount: this._pendingMessageCount,
			finalizeScheduled: false,
			eyeUsage: this._eyeUsage,
			isCompacting: this._isCompacting,
			userInput,
			validSoloSessionRecorded: this._validSoloSessionRecorded,
		};
		// D2.1: reset the bridge slot to neutral values. _auxiliaryUsage is the
		// I2 exception: it aliases generation.auxiliaryUsage, which keeps
		// accumulating for the backgrounded generation; the next activation
		// re-aliases its own generation's accumulator (D3.1).
		this._session = null;
		this._sessionManager = null;
		this._generation = null;
		this._auxiliaryUsage = createEmptyAuxiliaryUsage();
		this._eyeUsage = createEmptyAuxiliaryUsage();
		this._isCompacting = false;
		this._pendingMessageCount = 0;
		this._validSoloSessionRecorded = false;
		this._userInputState = { queue: [], activeEntry: null, queueClosing: true, generation: ++this._userInputGenerationSeed };
		// D2.6/D5: state-tracking subscription (never forwards events).
		record.unsubscribe = session.subscribe((event) => {
			this._onBackgroundSessionEvent(record, event as AgentSessionEvent);
		});
		this._backgroundSessions.set(path, record);
		// D2.7: broadcast the new live set.
		this._broadcastSessionsState();
		// D2.8: cap enforcement is fire-and-forget so the switch is not blocked
		// by the eviction's close sequence.
		void this._evictOverflowBackgroundSessions();
		return true;
	}

	/**
	 * Stage B D3: re-attach a backgrounded session as the active one. Restores
	 * the migrated fields and re-aliases the generation accumulator; NEVER
	 * calls _activateSession - its history rebuild would double-count a
	 * generation that kept accumulating in the background, and
	 * planController.restoreFromHistory is untested against a live controller.
	 * Plan event forwarding is re-synced by ipc-handlers after the
	 * switch command returns (existing resync hooks).
	 */
	private _attachBackgroundSession(record: BackgroundLiveSession): void {
		this._backgroundSessions.delete(record.path);
		// Stop the D5 tracking subscription first so it cannot race the
		// restored bridge fields.
		record.unsubscribe();
		record.unsubscribe = () => {};
		const session = record.session;
		this._session = session;
		this._sessionManager = record.sessionManager;
		this._generation = record.generation;
		// D3.2: re-mount the forwarding subscription. _setupEventSubscription
		// resets the compaction/queue counters, so the record's values are
		// restored after it (D3.1).
		this._setupEventSubscription(session);
		this._isCompacting = record.isCompacting;
		this._pendingMessageCount = record.pendingCount;
		this._validSoloSessionRecorded = record.validSoloSessionRecorded;
		this._auxiliaryUsage = record.generation.auxiliaryUsage;
		this._eyeUsage = record.eyeUsage;
		this._userInputState = record.userInput;
		// D3.3: the suspended active request is re-sent once (the renderer has
		// no card after the switch); queued items pump through the normal FIFO
		// now that the state is active again.
		const suspended = record.userInput.activeEntry;
		if (suspended && suspended.state === "active") {
			for (const listener of this._userInputRequestListeners) {
				try {
					listener(suspended.request);
				} catch (err) {
					console.error("[SessionBridge] User input request listener error:", err);
				}
			}
		} else {
			this._pumpUserInputQueue(record.userInput);
		}
		// D3.6: broadcast the removal.
		this._broadcastSessionsState();
	}

	/**
	 * Stage B D5: state tracking for one backgrounded session. Updates only
	 * the record - never the bridge's active fields - and auto-finalizes when
	 * the run drains (waiting_input blocks finalize; H5).
	 */
	private _onBackgroundSessionEvent(record: BackgroundLiveSession, event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				// Both states are sticky across a new run: "running" stays
				// "running", and "waiting_input" keeps its suspended request
				// (a re-triggered delivery turn must not clear the badge), so
				// agent_start itself never transitions the record.
				return;
			case "queue_update":
				record.pendingCount = (event.steering?.length ?? 0) + (event.followUp?.length ?? 0);
				return;
			case "compaction_start":
				record.isCompacting = true;
				return;
			case "compaction_end":
				record.isCompacting = false;
				this._scheduleBackgroundFinalize(record);
				return;
			case "agent_end":
				this._scheduleBackgroundFinalize(record);
				return;
		}
	}

	/** D5: schedule the one-macrotask-delayed close-style finalize, re-entry guarded. */
	private _scheduleBackgroundFinalize(record: BackgroundLiveSession): void {
		if (record.finalizeScheduled) {
			return;
		}
		if (this._backgroundSessions.get(record.path) !== record) {
			return;
		}
		if (this._isBackgroundSessionDrained(record)) {
			record.finalizeScheduled = true;
			setTimeout(() => {
				void this._finalizeBackgroundSession(record);
			}, 0);
		}
	}

	/**
	 * Drained = no queued steering/follow-up, no compaction, no streaming run
	 * and no pending user input. The SDD gate (pendingCount + activeEntry) is
	 * widened by queue length and isStreaming so a re-triggered run or a
	 * never-displayed queued request can never be finalized away mid-flight.
	 */
	private _isBackgroundSessionDrained(record: BackgroundLiveSession): boolean {
		return (
			record.pendingCount === 0 &&
			!record.isCompacting &&
			!record.session.isStreaming &&
			record.userInput.activeEntry === null &&
			record.userInput.queue.length === 0
		);
	}

	private async _finalizeBackgroundSession(record: BackgroundLiveSession): Promise<void> {
		try {
			if (this._backgroundSessions.get(record.path) !== record) {
				return;
			}
			if (!this._isBackgroundSessionDrained(record)) {
				record.finalizeScheduled = false;
				return;
			}
			this._backgroundSessions.delete(record.path);
			await this._closeBackgroundSession(record, "quit");
		} catch (err) {
			console.error("[SessionBridge] Error finalizing background session:", err);
		} finally {
			this._broadcastSessionsState();
		}
	}

	/**
	 * Stage B "real close" for one backgrounded record (D5 finalize / D2.8
	 * eviction / D8 bridge-level close). The caller has already removed the
	 * record from the map; this runs the _closeCurrentSession order against it.
	 */
	private _closeBackgroundSession(
		record: BackgroundLiveSession,
		reason: SessionShutdownEvent["reason"],
		options: { abort?: boolean } = {},
	): Promise<void> {
		const closing = this._disposeBackgroundSession(record, reason, options);
		this._closingBackgroundSessions.add(closing);
		return closing.finally(() => this._closingBackgroundSessions.delete(closing));
	}

	private async _disposeBackgroundSession(
		record: BackgroundLiveSession,
		reason: SessionShutdownEvent["reason"],
		options: { abort?: boolean } = {},
	): Promise<void> {
		// D5: unsubscribe the state-tracking subscription first.
		record.unsubscribe();
		record.unsubscribe = () => {};
		try {
			record.sessionManager.flushIfHasUserMessages();
		} catch (err) {
			console.warn("[SessionBridge] Failed to flush unpersisted user messages:", err);
		}
		record.generation.suspendDelivery();
		// Eviction/bridge-level close abort the running loop first so the turn
		// lands on disk with stopReason "aborted" before the dispose.
		if (options.abort) {
			try {
				await record.session.abort();
			} catch (err) {
				console.warn("[SessionBridge] Error aborting background session:", err);
			}
		}
		await this._closeTarget(
			{
				session: record.session,
				generation: record.generation,
				userInput: record.userInput,
			},
			reason,
			undefined,
			() => {},
		);
	}

	/** Stage B D2.8: evict the oldest backgrounded RUNNING sessions past the cap. */
	private async _evictOverflowBackgroundSessions(): Promise<void> {
		const running = [...this._backgroundSessions.values()].filter((record) => record.state === "running");
		if (running.length <= BACKGROUND_RUNNING_SESSION_CAP) {
			return;
		}
		const overflow = running.slice(0, running.length - BACKGROUND_RUNNING_SESSION_CAP);
		for (const record of overflow) {
			if (this._backgroundSessions.get(record.path) !== record) {
				continue;
			}
			this._backgroundSessions.delete(record.path);
			await this._closeBackgroundSession(record, "quit", { abort: true });
		}
		this._broadcastSessionsState();
	}

	/** Stage B D8: close every backgrounded live session (abort included). */
	private async _closeAllBackgroundSessions(abort: boolean): Promise<void> {
		const records = [...this._backgroundSessions.values()];
		this._backgroundSessions.clear();
		for (const record of records) {
			await this._closeBackgroundSession(record, "quit", { abort });
		}
		await Promise.all(this._closingBackgroundSessions);
		if (records.length > 0) this._broadcastSessionsState();
	}

	/**
	 * Keep a backgrounded record's waiting_input state in sync with its FIFO:
	 * any pending entry (active or queued) means the session waits for input;
	 * draining back to running broadcasts the transition.
	 */
	private _syncBackgroundUserInputState(state: UserInputSessionState): void {
		for (const record of this._backgroundSessions.values()) {
			if (record.userInput !== state) {
				continue;
			}
			const next: BackgroundSessionState =
				state.activeEntry !== null || state.queue.length > 0 ? "waiting_input" : "running";
			if (record.state !== next) {
				record.state = next;
				this._broadcastSessionsState();
			}
			return;
		}
	}

	/** Stage B D7: snapshot of the backgrounded live sessions (the active session is never listed). */
	getSessionsState(): SessionsStatePayload {
		return {
			sessions: [...this._backgroundSessions.values()].map((record) => ({
				path: record.path,
				state: record.state,
				pendingCount: record.pendingCount,
			})),
		};
	}

	/** Stage B D7: subscribe to sessions-state broadcasts (detach/attach/state change/finalize). */
	onSessionsState(listener: (payload: SessionsStatePayload) => void): () => void {
		this._sessionsStateListeners.push(listener);
		return () => {
			const idx = this._sessionsStateListeners.indexOf(listener);
			if (idx !== -1) {
				this._sessionsStateListeners.splice(idx, 1);
			}
		};
	}

	private _broadcastSessionsState(): void {
		const payload = this.getSessionsState();
		for (const listener of this._sessionsStateListeners) {
			try {
				listener(payload);
			} catch (err) {
				console.error("[SessionBridge] Sessions-state listener error:", err);
			}
		}
	}

	private _createSettingsManager(cwd: string): SettingsManager {
		// S8 settings parse cache: SettingsManager instances stay per-generation
		// (modified-field trackers and the write queue are generation state),
		// but the settings.json disk reads are served from the stat-validated
		// cache. Paths mirror the core FileSettingsStorage layout exactly
		// (piConfig.configDir is ".pi" for this install).
		const agentDir = getAgentDir();
		const globalPath = join(resolve(agentDir), "settings.json");
		const projectPath = join(resolve(cwd), ".pi", "settings.json");
		const globalStat = statFingerprint(globalPath);
		const projectStat = statFingerprint(projectPath);

		let entry = settingsParseCache.find(
			(cacheEntry) =>
				cacheEntry.cwd === cwd &&
				sameStatFingerprint(cacheEntry.globalStat, globalStat) &&
				sameStatFingerprint(cacheEntry.projectStat, projectStat),
		);
		if (!entry) {
			entry = {
				cwd,
				globalStat,
				projectStat,
				globalContent: readSettingsUnderLock(globalPath),
				projectContent: readSettingsUnderLock(projectPath),
			};
			const existingIndex = settingsParseCache.findIndex((cacheEntry) => cacheEntry.cwd === cwd);
			if (existingIndex >= 0) {
				settingsParseCache[existingIndex] = entry;
			} else {
				if (settingsParseCache.length >= SETTINGS_PARSE_CACHE_CAPACITY) {
					settingsParseCache.shift();
				}
				settingsParseCache.push(entry);
			}
		}

		const settingsManager = SettingsManager.fromStorage(
			new CachedSettingsFileStorage(globalPath, projectPath, entry),
		);
		const overrides: Parameters<SettingsManager["applyOverrides"]>[0] = {};

		if (this._guiSettings?.defaultProvider) {
			overrides.defaultProvider = this._guiSettings.defaultProvider;
		}
		if (this._guiSettings?.defaultModel) {
			overrides.defaultModel = this._guiSettings.defaultModel;
		}
		if (this._guiSettings?.defaultThinkingLevel) {
			overrides.defaultThinkingLevel = this._guiSettings.defaultThinkingLevel;
		}

		settingsManager.applyOverrides(overrides);
		return settingsManager;
	}

	private async _bindExtensions(): Promise<void> {
		const commandContextActions: ExtensionCommandContextActions = {
			waitForIdle: () => this._getSession().agent.waitForIdle(),
			newSession: async (options) => {
				const result = await this.newSession(options?.parentSession);
				await this._runWithReplacementContext(options?.withSession);
				return result;
			},
			fork: async (entryId, options) => {
				const result = await this.fork(entryId, options?.position ?? "before");
				await this._runWithReplacementContext(options?.withSession);
				return result;
			},
			navigateTree: async (targetId, options) => {
				const result = await this._getSession().navigateTree(targetId, {
					summarize: options?.summarize,
					customInstructions: options?.customInstructions,
					replaceInstructions: options?.replaceInstructions,
					label: options?.label,
				});
				return { cancelled: result.cancelled };
			},
			switchSession: async (sessionPath, options) => {
				const result = await this.switchSession(sessionPath);
				await this._runWithReplacementContext(options?.withSession);
				return result;
			},
			reload: async () => {
				await this._getSession().reload();
			},
		};

		await this._getSession().bindExtensions({
			commandContextActions,
			onError: (error) => {
				this._emitLifecycle("error", new Error(this._formatExtensionError(error)));
			},
		});
	}

	private async _runWithReplacementContext(
		withSession: WithSessionCallback | undefined,
	): Promise<void> {
		if (withSession) {
			await withSession(this._getSession().createReplacedSessionContext());
		}
	}

	private _setupEventSubscription(session: AgentSession): void {
		this._isCompacting = false;
		this._pendingMessageCount = 0;

		this._unsubscribe = session.subscribe((event) => {
			const sessionEvent = event as AgentSessionEvent;
			this._emitSessionEvent(sessionEvent);
		});
	}

	private _emitSessionEvent(event: AgentSessionEvent): void {
		this._updateTrackedState(event);

		for (const listener of this._eventListeners) {
			try {
				listener(event);
			} catch (err) {
				console.error("[SessionBridge] Event listener error:", err);
			}
		}
	}

	private _updateTrackedState(event: AgentSessionEvent): void {
		switch (event.type) {
			case "compaction_start":
				this._isCompacting = true;
				break;
			case "compaction_end":
				this._isCompacting = false;
				break;
			case "queue_update":
				this._pendingMessageCount = (event.steering?.length ?? 0) + (event.followUp?.length ?? 0);
				break;
		}
	}

	/**
	 * Accept either a ProjectLocation or a legacy Windows path string. String
	 * inputs are treated as Windows projects (preserving existing callers in
	 * ipc-handlers until S9 migrates them to ProjectLocation).
	 */
	private _coerceLocation(location: ProjectLocation | string): ProjectLocation {
		if (typeof location === "string") {
			return {
				path: location,
				physicalPath: location,
				name: basename(location),
				environment: { kind: "windows" },
			};
		}
		return location;
	}

	/**
	 * Translate a session's stored cwd into the model-visible logical cwd.
	 * A displayPath translator is used when present. A leftover WSL location
	 * falls back to its logical path; local projects return the stored path.
	 */
	private _toLogicalCwd(
		storedCwd: string | undefined,
		location: ProjectLocation,
		displayPath?: (physical: string) => string,
	): string {
		const physical = storedCwd || location.physicalPath;
		if (displayPath) return displayPath(physical);
		if (location.environment.kind === "wsl") return location.path;
		return physical;
	}

	private _assertProjectDirectory(location: ProjectLocation): void {
		const physicalPath = location.physicalPath;
		if (!physicalPath) {
			throw new Error("Project directory is required.");
		}
		// Check the host-visible physical path and report location.path.
		if (!existsSync(physicalPath)) {
			throw new Error(`Project directory does not exist: ${location.path}`);
		}
		if (!statSync(physicalPath).isDirectory()) {
			throw new Error(`Project path is not a directory: ${location.path}`);
		}
	}

	private _formatExtensionError(error: ExtensionError): string {
		return `${error.extensionPath} (${error.event}): ${error.error}`;
	}

	private _emitLifecycle<TEvent extends LifecycleEvent>(event: TEvent, ...args: LifecycleEvents[TEvent]): void {
		for (const listener of this._lifecycleListeners[event]) {
			try {
				listener(...args);
			} catch (err) {
				console.error(`[SessionBridge] Lifecycle listener error (${event}):`, err);
			}
		}
	}

	// =========================================================================
	// Side questions (/btw, PiX 1.5.0)
	// =========================================================================

	/** 发起侧问；自动中止上一个在途侧问。不产生任何 AgentSessionEvent。 */
	async askSideQuestion(question: string): Promise<BtwAskResult> {
		if (!this.isRunning()) {
			return { status: "error", errorMessage: "会话未连接" };
		}
		const validationError = btwValidateQuestion(question);
		if (validationError !== null) {
			return { status: "error", errorMessage: validationError };
		}
		// 校验失败不中止在途请求；通过后才委托协调器（由其执行"新 ask 先 abort 旧"）。
		const coordinator =
			this._btwCoordinator ?? (this._btwCoordinator = createSideQuestionCoordinator(() => this._getSession()));
		return coordinator.ask(question);
	}

	/** 中止在途侧问（若有）。 */
	cancelSideQuestion(): void {
		this._btwCoordinator?.cancel();
	}
}
