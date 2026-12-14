<script setup lang="ts">
/**
 * Custom Providers Settings Panel
 *
 * 第三方 provider 与中转站管理。读写 ~/.pi/agent/models.json，保存后热加载。
 * apiKey 经 IPC 脱敏为 SENTINEL：已配置时占位展示，留空不修改；清除按钮发 null。
 * 保存提交全部 providers（整体替换），由 main 层重读磁盘做留空保留。
 *
 * compat 采用「预设 + 结构化开关 + JSON 覆盖」三层：预设一键设定 thinkingFormat
 * 等 5 个关键字段（OpenAI/OpenRouter/Together/DeepSeek/Qwen/Zai/纯透传），开关可
 * 细调并自动回写预设为「自定义」，JSON 覆盖合并于其上。thinkingLevelMap 按模型分别
 * 配置，落实「模型自声明支持的推理档位」。
 */
import { ref, computed, watch, onMounted, nextTick } from "vue";
import SettingsRow from "./SettingsRow.vue";
import { useAuthStore } from "../../stores/auth-store";
import { useSettingsStore } from "../../stores/settings-store";
import { SENTINEL } from "../../../shared/custom-providers";
import type { CustomProviderConfig, CustomModelConfig, CustomApi } from "../../../shared/custom-providers";
import type { ProviderEdit } from "../../../shared/web-api";
import { toCandidateRows, mergeFetchedModels, type ModelCandidateRow } from "../../utils/provider-models";

interface SetCustomProvidersResult {
  schemaError?: string;
  sessionActive: boolean;
}

interface HeaderEntry {
  key: string;
  value: string;
}

type CompatPreset =
	| "openai"
	| "openrouter"
	| "together"
	| "deepseek"
	| "qwen"
	| "zai"
	| "passthrough"
	| "custom";

type MaxTokensField = "max_completion_tokens" | "max_tokens";

interface ModelDraft {
	id: string;
	name?: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMapJson: string;
	thinkingLevelMapError: string;
	showThinking: boolean;
	expanded: boolean;
}

interface ProviderDraft {
	/** providers map 的 key，即 provider 名 */
	key: string;
	originalKey: string;
	/** 活配置（apiKey/compat 已剥离，由独立字段管理）；保留 modelOverrides/name 等未暴露字段 */
	config: Omit<CustomProviderConfig, "models" | "compat" | "apiKey"> & { models: ModelDraft[] };
	/** 加载时 apiKey === SENTINEL，即已配置 */
	keyConfigured: boolean;
	apiKeyInput: string;
	apiKeyCleared: boolean;
	headerEntries: HeaderEntry[];
	compatPreset: CompatPreset;
	compatThinkingFormat: string;
	compatSupportsReasoningEffort: boolean;
	compatSupportsStore: boolean;
	compatSupportsDeveloperRole: boolean;
	compatMaxTokensField: MaxTokensField;
	compatOverrideJson: string;
	compatOverrideError: string;
	compatOverrideWarning: string;
	showAdvanced: boolean;
	headersOpen: boolean;
	compatOpen: boolean;
	expanded: boolean;
	/** 「从 API 获取模型」进行中（每张 provider 卡片独立）。 */
	fetchingModels: boolean;
	/** 「从 API 获取模型」的行内错误（空串 = 无错误）。 */
	fetchModelsError: string;
}

const settingsStore = useSettingsStore();
const authStore = useAuthStore();
const emit = defineEmits<{ "dirty-change": [dirty: boolean]; "saving-change": [saving: boolean]; saved: [] }>();
const providerList = ref<HTMLElement | null>(null);

const loading = ref(true);
const saving = ref(false);
const drafts = ref<ProviderDraft[]>([]);
const loadError = ref("");
const saveError = ref("");
const savedNotice = ref("");
const loadedDrafts = ref("");
const locked = computed(() => loading.value || saving.value || !loadedDrafts.value);
watch(saving, (value) => emit("saving-change", value), { flush: "sync" });
const draftSnapshot = computed(() => JSON.stringify(drafts.value, (key: string, value: unknown) =>
  ["expanded", "showAdvanced", "showThinking", "headersOpen", "compatOpen", "fetchingModels", "fetchModelsError", "compatOverrideError", "compatOverrideWarning", "thinkingLevelMapError"].includes(key) ? undefined : value));
const dirty = computed(() => loadedDrafts.value !== "" && draftSnapshot.value !== loadedDrafts.value);
watch(dirty, (value) => emit("dirty-change", value), { immediate: true });

const apiTypeItems: { title: string; value: CustomApi }[] = [
	{ title: "anthropic-messages", value: "anthropic-messages" },
	{ title: "openai-completions（最兼容）", value: "openai-completions" },
	{ title: "openai-responses", value: "openai-responses" },
	{ title: "google-generative-ai", value: "google-generative-ai" },
];

const inputItems = [
	{ title: "text", value: "text" },
	{ title: "image", value: "image" },
];

const presetItems: { title: string; value: CompatPreset }[] = [
	{ title: "OpenAI 标准", value: "openai" },
	{ title: "OpenRouter", value: "openrouter" },
	{ title: "Together", value: "together" },
	{ title: "DeepSeek", value: "deepseek" },
	{ title: "Qwen", value: "qwen" },
	{ title: "Zai", value: "zai" },
	{ title: "纯透传（不发 reasoning）", value: "passthrough" },
	{ title: "自定义", value: "custom" },
];

const thinkingFormatItems: { title: string; value: string }[] = [
	{ title: "openai（reasoning_effort）", value: "openai" },
	{ title: "openrouter（reasoning.effort）", value: "openrouter" },
	{ title: "together", value: "together" },
	{ title: "deepseek", value: "deepseek" },
	{ title: "zai（enable_thinking）", value: "zai" },
	{ title: "qwen（enable_thinking）", value: "qwen" },
	{ title: "qwen-chat-template", value: "qwen-chat-template" },
];

const maxTokensFieldItems: { title: string; value: MaxTokensField }[] = [
	{ title: "max_completion_tokens", value: "max_completion_tokens" },
	{ title: "max_tokens", value: "max_tokens" },
];

const COMPAT_PRESETS: Record<Exclude<CompatPreset, "custom">, {
	thinkingFormat: string;
	supportsReasoningEffort: boolean;
	supportsStore: boolean;
	supportsDeveloperRole: boolean;
	maxTokensField: MaxTokensField;
}> = {
	openai: { thinkingFormat: "openai", supportsReasoningEffort: true, supportsStore: true, supportsDeveloperRole: true, maxTokensField: "max_completion_tokens" },
	openrouter: { thinkingFormat: "openrouter", supportsReasoningEffort: true, supportsStore: true, supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" },
	together: { thinkingFormat: "together", supportsReasoningEffort: false, supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" },
	deepseek: { thinkingFormat: "deepseek", supportsReasoningEffort: true, supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" },
	qwen: { thinkingFormat: "qwen", supportsReasoningEffort: true, supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" },
	zai: { thinkingFormat: "zai", supportsReasoningEffort: false, supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_completion_tokens" },
	passthrough: { thinkingFormat: "openai", supportsReasoningEffort: false, supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" },
};

const STRUCTURED_COMPAT_KEYS = ["thinkingFormat", "supportsReasoningEffort", "supportsStore", "supportsDeveloperRole", "maxTokensField"];

// Union of every compat field name the kernel recognizes across all api types
// (OpenAICompletionsCompat ∪ OpenAIResponsesCompat ∪ AnthropicMessagesCompat).
// Used to surface a non-blocking warning on unknown override keys. The TypeBox
// schema does not set additionalProperties:false, so unknown keys do not hard-
// fail validation, but they are silently inert -- warn so the user notices.
const KNOWN_COMPAT_KEYS = new Set<string>([
	// OpenAICompletionsCompat
	"supportsStore", "supportsDeveloperRole", "supportsReasoningEffort", "supportsUsageInStreaming",
	"maxTokensField", "requiresToolResultName", "requiresAssistantAfterToolResult", "requiresThinkingAsText",
	"requiresReasoningContentOnAssistantMessages", "thinkingFormat", "openRouterRouting", "vercelGatewayRouting",
	"zaiToolStream", "supportsStrictMode", "cacheControlFormat", "sendSessionAffinityHeaders", "supportsLongCacheRetention",
	// OpenAIResponsesCompat
	"sendSessionIdHeader", "supportsReasoningEffort",
	// AnthropicMessagesCompat
	"supportsEagerToolInputStreaming", "supportsCacheControlOnTools", "supportsTemperature", "forceAdaptiveThinking", "allowEmptySignature",
]);

// baseUrl contract differs per api: anthropic SDK appends /v1/messages (so
// baseUrl must NOT include /v1); openai-completions/responses append
// /chat/completions (baseUrl MUST include /v1); google uses /v1beta.
function baseUrlHints(api: CustomApi | undefined): { placeholder: string; hint: string } {
	switch (api) {
		case "anthropic-messages":
			return { placeholder: "https://proxy.example.com", hint: "不要含 /v1（SDK 自动追加 /v1/messages）；保存时自动去除尾部斜杠。" };
		case "google-generative-ai":
			return { placeholder: "https://generativelanguage.googleapis.com/v1beta", hint: "须含版本路径（如 /v1beta）；保存时自动去除尾部斜杠。" };
		case "openai-completions":
		case "openai-responses":
			return { placeholder: "https://api.example.com/v1", hint: "须含版本路径（如 /v1）；保存时自动去除尾部斜杠。" };
		default:
			return { placeholder: "https://api.example.com/v1", hint: "须含版本路径（如 /v1）；保存时自动去除尾部斜杠。" };
	}
}

// The 5 structured compat fields + presets are consumed ONLY by openai-completions.
// For other api types the structured section is hidden; this note lists the
// compat fields that api type actually reads, so the user knows what the
// override JSON can usefully set.
function nonOpenAiCompatNote(api: CustomApi | undefined): string {
	switch (api) {
		case "anthropic-messages":
			return "上方 5 个开关主要面向 openai-completions，对 anthropic-messages 多为无效；其专属 compat 字段在下方「覆盖 JSON」配置：supportsEagerToolInputStreaming、supportsLongCacheRetention、sendSessionAffinityHeaders、supportsCacheControlOnTools、supportsTemperature、forceAdaptiveThinking、allowEmptySignature。";
		case "openai-responses":
			return "openai-responses 读取 supportsReasoningEffort（上方开关）以及 sendSessionIdHeader、supportsLongCacheRetention（下方「覆盖 JSON」）；其余开关对 openai-responses 无效。";
		case "google-generative-ai":
			return "google-generative-ai 不读取 compat，上方开关与覆盖 JSON 均不生效。";
		default:
			return "";
	}
}

// auth.json wins over models.json apiKey (model-registry getApiKeyAndHeaders
// resolves authStorage FIRST). source==="stored" means auth.json holds a key
// for this provider name, so the models.json apiKey edited here will NOT take
// effect and the auth.json key is what reaches the relay baseUrl.
function authJsonOverridesKey(draft: ProviderDraft): boolean {
	return authStore.authStatus[draft.key]?.source === "stored";
}

function compatToDraftState(cfg: CustomProviderConfig): {
	preset: CompatPreset;
	thinkingFormat: string;
	supportsReasoningEffort: boolean;
	supportsStore: boolean;
	supportsDeveloperRole: boolean;
	maxTokensField: MaxTokensField;
	overrideJson: string;
} {
	const c = (cfg.compat ?? {}) as Record<string, unknown>;
	const thinkingFormat = typeof c.thinkingFormat === "string" ? c.thinkingFormat : "openai";
	const supportsReasoningEffort = c.supportsReasoningEffort !== false;
	const supportsStore = c.supportsStore !== false;
	const supportsDeveloperRole = c.supportsDeveloperRole !== false;
	const maxTokensField: MaxTokensField = c.maxTokensField === "max_tokens" ? "max_tokens" : "max_completion_tokens";
	let preset: CompatPreset = "custom";
	for (const [key, p] of Object.entries(COMPAT_PRESETS)) {
		if (
			thinkingFormat === p.thinkingFormat &&
			supportsReasoningEffort === p.supportsReasoningEffort &&
			supportsStore === p.supportsStore &&
			supportsDeveloperRole === p.supportsDeveloperRole &&
			maxTokensField === p.maxTokensField
		) {
			preset = key as CompatPreset;
			break;
		}
	}
	// The 5 structured fields are captured by the switches (shown for every api
	// type); keep only the non-structured keys in the override JSON so it holds
	// the api-specific extras (e.g. anthropic's forceAdaptiveThinking).
	const override: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(c)) {
		if (STRUCTURED_COMPAT_KEYS.includes(k)) continue;
		override[k] = v;
	}
	const overrideJson = Object.keys(override).length ? JSON.stringify(override, null, 2) : "";
	return { preset, thinkingFormat, supportsReasoningEffort, supportsStore, supportsDeveloperRole, maxTokensField, overrideJson };
}

function applyPreset(draft: ProviderDraft, preset: CompatPreset): void {
	draft.compatPreset = preset;
	if (preset === "custom") return;
	const p = COMPAT_PRESETS[preset];
	draft.compatThinkingFormat = p.thinkingFormat;
	draft.compatSupportsReasoningEffort = p.supportsReasoningEffort;
	draft.compatSupportsStore = p.supportsStore;
	draft.compatSupportsDeveloperRole = p.supportsDeveloperRole;
	draft.compatMaxTokensField = p.maxTokensField;
}

function syncPreset(draft: ProviderDraft): void {
	for (const [key, p] of Object.entries(COMPAT_PRESETS)) {
		if (
			draft.compatThinkingFormat === p.thinkingFormat &&
			draft.compatSupportsReasoningEffort === p.supportsReasoningEffort &&
			draft.compatSupportsStore === p.supportsStore &&
			draft.compatSupportsDeveloperRole === p.supportsDeveloperRole &&
			draft.compatMaxTokensField === p.maxTokensField
		) {
			draft.compatPreset = key as CompatPreset;
			return;
		}
	}
	draft.compatPreset = "custom";
}

function toDraft(key: string, cfg: CustomProviderConfig): ProviderDraft {
	const configured = cfg.apiKey === SENTINEL;
	const cs = compatToDraftState(cfg);
	const draft: ProviderDraft = {
		key,
		originalKey: key,
		config: {
			name: cfg.name,
			baseUrl: cfg.baseUrl ?? "",
			api: cfg.api,
			authHeader: cfg.authHeader ?? false,
			headers: cfg.headers,
			modelOverrides: cfg.modelOverrides,
			models: (cfg.models ?? []).map((m) => ({
				id: m.id ?? "",
				name: m.name,
				reasoning: m.reasoning ?? false,
				input: m.input ? [...m.input] : [],
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				thinkingLevelMapJson: m.thinkingLevelMap ? JSON.stringify(m.thinkingLevelMap, null, 2) : "",
				thinkingLevelMapError: "",
				showThinking: false,
				expanded: false,
			})),
		},
		keyConfigured: configured,
		apiKeyInput: "",
		apiKeyCleared: false,
		headerEntries: Object.entries(cfg.headers ?? {}).map(([k, v]) => ({ key: k, value: v })),
		compatPreset: cs.preset,
		compatThinkingFormat: cs.thinkingFormat,
		compatSupportsReasoningEffort: cs.supportsReasoningEffort,
		compatSupportsStore: cs.supportsStore,
		compatSupportsDeveloperRole: cs.supportsDeveloperRole,
		compatMaxTokensField: cs.maxTokensField,
		compatOverrideJson: cs.overrideJson,
		compatOverrideError: "",
		compatOverrideWarning: "",
		showAdvanced: false,
		headersOpen: false,
		compatOpen: false,
		expanded: false,
		fetchingModels: false,
		fetchModelsError: "",
	};
	// Surface override warnings (unknown / structured keys) immediately on load.
	validateOverride(draft);
	return draft;
}

async function load(preserveDrafts = false): Promise<void> {
	loading.value = true;
	loadError.value = "";
	try {
		const result = await settingsStore.getCustomProviders();
		if (!result) throw new Error("读取提供商配置失败，请重试。");
		if (!preserveDrafts) {
			const previous = new Map(drafts.value.map((draft) => [draft.key.trim(), draft]));
			drafts.value = Object.entries(result.providers).map(([key, cfg]) => {
				const draft = toDraft(key, cfg);
				const old = previous.get(key);
				if (old) {
					draft.expanded = old.expanded;
					draft.showAdvanced = old.showAdvanced;
					draft.headersOpen = old.headersOpen;
					draft.compatOpen = old.compatOpen;
					for (const model of draft.config.models) {
						const oldModel = old.config.models.find((item) => item.id.trim() === model.id);
						model.showThinking = oldModel?.showThinking ?? false;
						model.expanded = oldModel?.expanded ?? false;
					}
				}
				return draft;
			});
			loadedDrafts.value = draftSnapshot.value;
		}
		if (result.schemaError) loadError.value = result.schemaError;
	} catch (err) {
		loadError.value = err instanceof Error ? err.message : String(err);
	} finally {
		loading.value = false;
	}
}

async function addDraft(): Promise<void> {
	if (locked.value) return;
	drafts.value.push({
		key: "",
		originalKey: "",
		config: {
			api: "openai-completions",
			baseUrl: "",
			authHeader: false,
			models: [],
		},
		keyConfigured: false,
		apiKeyInput: "",
		apiKeyCleared: false,
		headerEntries: [],
		compatPreset: "openai",
		compatThinkingFormat: "openai",
		compatSupportsReasoningEffort: true,
		compatSupportsStore: true,
		compatSupportsDeveloperRole: true,
		compatMaxTokensField: "max_completion_tokens",
		compatOverrideJson: "",
		compatOverrideError: "",
		compatOverrideWarning: "",
		showAdvanced: false,
		headersOpen: false,
		compatOpen: false,
		expanded: true,
		fetchingModels: false,
		fetchModelsError: "",
	});
	await nextTick();
	const input = providerList.value?.querySelector<HTMLInputElement>('.provider-card:last-child input[aria-label="提供商名称"]');
	input?.scrollIntoView({ behavior: "smooth", block: "center" });
	input?.focus({ preventScroll: true });
}

function toggleExpand(idx: number): void {
	drafts.value[idx].expanded = !drafts.value[idx].expanded;
}

function clearKey(draft: ProviderDraft): void {
	draft.apiKeyCleared = true;
	draft.apiKeyInput = "";
}

function addModel(draft: ProviderDraft): void {
	draft.config.models.push({
		id: "",
		reasoning: false,
		input: ["text"],
		thinkingLevelMapJson: "",
		thinkingLevelMapError: "",
		showThinking: false,
		expanded: true,
	});
}

function removeModel(draft: ProviderDraft, idx: number): void {
	draft.config.models.splice(idx, 1);
}

function addHeader(draft: ProviderDraft): void {
	draft.headerEntries.push({ key: "", value: "" });
}

function removeHeader(draft: ProviderDraft, idx: number): void {
	draft.headerEntries.splice(idx, 1);
}

function validateOverride(draft: ProviderDraft): void {
	const text = draft.compatOverrideJson.trim();
	draft.compatOverrideError = "";
	draft.compatOverrideWarning = "";
	if (!text) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (e) {
		draft.compatOverrideError = e instanceof Error ? e.message : String(e);
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		draft.compatOverrideError = "覆盖 JSON 必须是对象";
		return;
	}
	const obj = parsed as Record<string, unknown>;
	const warnings: string[] = [];
	// #16: the 5 structured fields are switch-controlled; a same-named key in
	// the override would silently win on save, so it is ignored there (see
	// buildAndValidate) -- warn the user it has no effect.
	const structured = Object.keys(obj).filter((k) => STRUCTURED_COMPAT_KEYS.includes(k));
	if (structured.length) {
		warnings.push(`结构化字段（${structured.join("、")}）由上方开关控制，覆盖 JSON 中的同名键将被忽略。`);
	}
	// #13: unknown compat keys are inert (schema has no additionalProperties:
	// false) but almost always a mistake -- surface a non-blocking warning.
	const unknown = Object.keys(obj).filter((k) => !KNOWN_COMPAT_KEYS.has(k));
	if (unknown.length) {
		warnings.push(`未知 compat 字段（${unknown.join("、")}），可能不被内核识别。`);
	}
	draft.compatOverrideWarning = warnings.join(" ");
}

function validateThinkingLevelMap(m: ModelDraft): void {
	const text = m.thinkingLevelMapJson.trim();
	m.thinkingLevelMapError = "";
	if (!text) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (e) {
		m.thinkingLevelMapError = e instanceof Error ? e.message : String(e);
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		m.thinkingLevelMapError = "thinkingLevelMap 必须是 JSON 对象";
		return;
	}
	// ThinkingLevelMapValueSchema = string | null. A non-string/non-null value
	// fails whole-config validation and drops ALL custom providers, so validate
	// per-value here and give a field-level error naming the offending keys.
	const obj = parsed as Record<string, unknown>;
	const bad = Object.entries(obj).filter(([, v]) => v !== null && typeof v !== "string").map(([k]) => k);
	if (bad.length) {
		m.thinkingLevelMapError = `thinkingLevelMap 的值必须为字符串或 null，以下键的值非法：${bad.join("、")}`;
	}
}

function toNum(v: unknown): number | undefined {
	if (typeof v === "number") return v > 0 ? v : undefined;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? n : undefined;
	}
	return undefined;
}

function buildAndValidate(): { record: Record<string, ProviderEdit> } | { error: string } {
	const record: Record<string, ProviderEdit> = {};
	const seen = new Set<string>();
	// #12: collect ALL validation errors across providers instead of aborting on
	// the first, so one invalid provider does not hide the others. Save still
	// aborts if any error exists (cannot write a config that would fail whole-
	// config validation), but the user sees every problem at once.
	const errors: string[] = [];
	for (const draft of drafts.value) {
		const key = draft.key.trim();
		if (!key) { errors.push("提供商名称不能为空。"); continue; }
		if (seen.has(key)) { errors.push(`提供商名称「${key}」重复。`); continue; }
		seen.add(key);

		const baseUrl = (draft.config.baseUrl ?? "").trim().replace(/\/+$/, "");
		if (!baseUrl) errors.push(`提供商「${key}」的接口地址不能为空。`);

		// compat：5 个结构化字段由开关控制（所有 api 类型），覆盖 JSON 合并其上的额外
		// 字段（如各 api 类型的专属 compat）；同名结构化键跳过，开关始终是唯一真相源（#16）。
		let compat: Record<string, unknown> | undefined;
		const overrideText = draft.compatOverrideJson.trim();
		let overrideParsed: Record<string, unknown> | undefined;
		if (overrideText) {
			try {
				const parsed = JSON.parse(overrideText);
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
					errors.push(`提供商「${key}」的兼容覆盖 JSON 必须是对象。`);
				} else {
					overrideParsed = parsed as Record<string, unknown>;
				}
			} catch (e) {
				errors.push(`提供商「${key}」的 compat 覆盖 JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
			}
		}
		const structured: Record<string, unknown> = {
			thinkingFormat: draft.compatThinkingFormat,
			supportsReasoningEffort: draft.compatSupportsReasoningEffort,
			supportsStore: draft.compatSupportsStore,
			supportsDeveloperRole: draft.compatSupportsDeveloperRole,
			maxTokensField: draft.compatMaxTokensField,
		};
		if (overrideParsed) {
			for (const [k, v] of Object.entries(overrideParsed)) {
				if (!STRUCTURED_COMPAT_KEYS.includes(k)) structured[k] = v;
			}
		}
		compat = structured;

		// 模型（按模型 thinkingLevelMap）
		const models: CustomModelConfig[] = [];
		for (const m of draft.config.models) {
			const id = (m.id ?? "").trim();
			if (!id) continue;
			const out: CustomModelConfig = { id, reasoning: m.reasoning };
			if (m.name?.trim()) out.name = m.name.trim();
			if (m.input && m.input.length) out.input = m.input;
			const cw = toNum(m.contextWindow);
			if (cw !== undefined) out.contextWindow = cw;
			const mt = toNum(m.maxTokens);
			if (mt !== undefined) out.maxTokens = mt;
			const tlmText = m.thinkingLevelMapJson.trim();
			if (tlmText) {
				try {
					const parsed = JSON.parse(tlmText);
					if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
						errors.push(`提供商「${key}」模型「${id}」的 thinkingLevelMap 必须是 JSON 对象。`);
					} else {
						// #7: defend ThinkingLevelMapValueSchema (string | null) at build time
						// too, so a stale draft that was never blurred cannot ship an invalid
						// map that drops ALL custom providers.
						const tlmObj = parsed as Record<string, unknown>;
						const badTlm = Object.entries(tlmObj)
							.filter(([, v]) => v !== null && typeof v !== "string")
							.map(([k]) => k);
						if (badTlm.length) {
							errors.push(`提供商「${key}」模型「${id}」的 thinkingLevelMap 值必须为字符串或 null，非法键：${badTlm.join("、")}。`);
						} else {
							out.thinkingLevelMap = tlmObj as Record<string, string | null>;
						}
					}
				} catch (e) {
					errors.push(`提供商「${key}」模型「${id}」的 thinkingLevelMap JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
				}
			}
			models.push(out);
		}

		const headers: Record<string, string> = {};
		for (const h of draft.headerEntries) {
			const hk = h.key.trim();
			if (hk) headers[hk] = h.value;
		}

		const cfg: ProviderEdit = {
			baseUrl,
			api: draft.config.api,
			authHeader: draft.config.authHeader,
			headers,
			models,
		};
		if (compat && Object.keys(compat).length) cfg.compat = compat;
		if (draft.config.name) cfg.name = draft.config.name;
		if (draft.config.modelOverrides) cfg.modelOverrides = draft.config.modelOverrides;

		// apiKey：清除发 null；输入新值发原值；已配置未改发 SENTINEL（留空保留）；否则不设字段
		if (draft.apiKeyCleared) {
			cfg.apiKey = null;
		} else if (draft.apiKeyInput.trim()) {
			cfg.apiKey = draft.apiKeyInput.trim();
		} else if (draft.keyConfigured) {
			cfg.apiKey = SENTINEL;
		} else {
			delete cfg.apiKey;
		}

		if (draft.originalKey && key !== draft.originalKey &&
			(cfg.apiKey === SENTINEL || Object.values(headers).includes(SENTINEL) ||
				Object.values(cfg.modelOverrides ?? {}).some((model) => model.headers))) {
			errors.push(`「${key}」已改名，原凭据不会迁移。请重新输入或清除密钥和请求头，或者保留原名称。`);
			continue;
		}
		record[key] = cfg;
	}
	if (errors.length) return { error: errors.join("\n") };
	return { record };
}

async function saveAll(): Promise<boolean> {
	if (locked.value) return false;
	saveError.value = "";
	savedNotice.value = "";
	const built = buildAndValidate();
	if ("error" in built) {
		saveError.value = built.error;
		return false;
	}
	saving.value = true;
	try {
		const result: SetCustomProvidersResult = await settingsStore.setCustomProviders(built.record);
		try {
			await authStore.refreshStatus();
		} catch {
			saveError.value = "已写入配置，但可用模型未能刷新。请重新打开设置核对。";
		}
		await load();
		emit("saved");
		if (result.schemaError) {
			savedNotice.value = "已保存，模型配置有误";
			if (loadError.value !== result.schemaError) saveError.value = result.schemaError;
		} else if (result.sessionActive === false) {
			savedNotice.value = "配置已保存，将在下次启动会话时校验。";
		} else {
			savedNotice.value = "提供商配置已保存。";
		}
		return true;
	} catch (err) {
		saveError.value = err instanceof Error ? err.message : String(err);
		return false;
	} finally {
		saving.value = false;
	}
}

const pendingDeleteDraft = ref<ProviderDraft | null>(null);
const deleteDialogOpen = computed({
	get: () => pendingDeleteDraft.value !== null,
	set: (open: boolean) => { if (!open) pendingDeleteDraft.value = null; },
});
const deleteTargetName = computed(() => pendingDeleteDraft.value?.key || "（未命名）");

function requestDelete(idx: number): void {
	if (!loading.value && !saving.value) pendingDeleteDraft.value = drafts.value[idx];
}

async function confirmDelete(): Promise<void> {
	if (loading.value || saving.value) return;
	const target = pendingDeleteDraft.value;
	pendingDeleteDraft.value = null;
	const idx = target === null ? -1 : drafts.value.indexOf(target);
	if (idx < 0) {
		saveError.value = "提供商配置已重新加载，请重新选择要删除的 Provider。";
		return;
	}
	await deleteProvider(idx);
}

async function deleteProvider(idx: number): Promise<void> {
	const [removed] = drafts.value.splice(idx, 1);
	const persisted = await saveAll();
	if (!persisted && removed) drafts.value.splice(idx, 0, removed);
}

// ============================================================================
// 从 API 获取模型（OpenAI 兼容 GET {baseUrl}/models，dsh discovery 对齐）
// ============================================================================

// 仅 openai 兼容协议有可读的 /models 列表（与主进程 LISTABLE_APIS 保持一致）。
const FETCHABLE_APIS = new Set<CustomApi>(["openai-completions", "openai-responses"]);

/** 按钮禁用原因（空串 = 可点击）。 */
function fetchModelsBlockedReason(draft: ProviderDraft): string {
	if (!(draft.config.baseUrl ?? "").trim()) return "先填写接口地址才能从 API 获取模型";
	if (draft.config.api === undefined || !FETCHABLE_APIS.has(draft.config.api)) {
		return "仅 openai-completions / openai-responses 支持获取模型列表";
	}
	return "";
}

/** 候选对话框：目标 provider 草稿的对象引用（null = 关闭）。存引用而非下标：重连触发的 load() 会重建 drafts 数组，下标可能指向另一张卡片或越界，引用则天然失效（确认时按同一性校验）。 */
const fetchTargetDraft = ref<ProviderDraft | null>(null);
const fetchCandidates = ref<ModelCandidateRow[]>([]);
const fetchDialogOpen = computed({
	get: () => fetchTargetDraft.value !== null,
	set: (open: boolean) => { if (!open) closeFetchDialog(); },
});
const fetchPickedCount = computed(() => fetchCandidates.value.filter((c) => c.picked && !c.exists).length);

function closeFetchDialog(): void {
	fetchTargetDraft.value = null;
	fetchCandidates.value = [];
}

async function fetchModelsFromApi(draft: ProviderDraft): Promise<void> {
	const api = draft.config.api;
	const baseUrl = (draft.config.baseUrl ?? "").trim();
	if (!api || !FETCHABLE_APIS.has(api) || !baseUrl || draft.fetchingModels) return;
	draft.fetchModelsError = "";
	draft.fetchingModels = true;
	try {
		// 表单里已输入的密钥优先（用户在测试的正是它）；已配置未改动时把 provider 名
		// 交给主进程回读真实密钥（渲染层只见 SENTINEL 掩码，读不到明文）。
		const apiKeyInput = draft.apiKeyInput.trim();
		const result = await settingsStore.fetchProviderModels({
			baseUrl,
			api,
			apiKey: apiKeyInput || undefined,
			providerName: draft.keyConfigured && draft.key.trim() === draft.originalKey && !draft.apiKeyCleared && !apiKeyInput
				? draft.originalKey : undefined,
		});
		if (result.models.length === 0) {
			draft.fetchModelsError = "API 未返回任何模型";
			return;
		}
		// 保存/删除会经 load() 重建 drafts；此时旧 draft 对象已脱离列表，丢弃本次
		// 结果（其引用不再指向任何卡片，确认时无目标可合并）。
		if (drafts.value.indexOf(draft) === -1) return;
		// 另一张卡片的拉取先到且对话框已打开（模态中无法再点按钮，故这只发生在
		// 对话框打开前连点了两张卡片）：丢弃迟到的结果，避免换掉正在查看的候选。
		if (fetchTargetDraft.value !== null) {
			draft.fetchModelsError = "已有候选列表待确认，请先处理后再获取";
			return;
		}
		fetchCandidates.value = toCandidateRows(
			result.models,
			draft.config.models.map((m) => (m.id ?? "").trim()).filter((id) => id !== ""),
		);
		fetchTargetDraft.value = draft;
	} catch (err) {
		draft.fetchModelsError = err instanceof Error ? err.message : String(err);
	} finally {
		draft.fetchingModels = false;
	}
}

/** 确认导入：勾选且未配置的候选追加进草稿（默认值与「添加模型」一致）；已存在行不动。目标草稿已因重连重建而失效时丢弃候选（合并进错误卡片比丢失一次拉取结果更糟）。 */
function confirmImportModels(): void {
	const draft = fetchTargetDraft.value;
	if (draft === null) return;
	if (drafts.value.indexOf(draft) !== -1) {
		mergeFetchedModels(
			draft.config.models,
			fetchCandidates.value,
			(candidate) => ({
				id: candidate.id,
				name: candidate.name,
				reasoning: false,
				input: ["text" as const],
				contextWindow: candidate.contextWindow,
				maxTokens: candidate.maxTokens,
				thinkingLevelMapJson: "",
				thinkingLevelMapError: "",
				showThinking: false,
				expanded: false,
			}),
		);
	}
	closeFetchDialog();
}

/** 候选行副标题：显示名（若有且不同于 id）+ 上下文窗口 / 最大输出（K 缩写）。 */
function candidateSubtitle(c: ModelCandidateRow): string {
	const parts: string[] = [];
	if (c.name && c.name !== c.id) parts.push(c.name);
	if (c.contextWindow !== undefined) parts.push(`上下文 ${formatTokenCount(c.contextWindow)}`);
	if (c.maxTokens !== undefined) parts.push(`最大输出 ${formatTokenCount(c.maxTokens)}`);
	return parts.join(" · ");
}

function formatTokenCount(n: number): string {
	return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);
}

onMounted(load);

// #15: only onMounted loads; a session-less invalid write's deferred schemaError
// would not surface until a remount. SettingsPage renders this panel with v-show
// (always mounted while on /settings), so if a session becomes active while the
// panel stays mounted, re-run load() so the now-available schemaError surfaces.
// Guards false->true only (a stopping session has no deferred schemaError) and
// skips while a save/load is in flight to avoid clobbering in-progress work.
watch(
	() => settingsStore.connected,
	(connected, prev) => {
		if (connected && !prev && !saving.value && !loading.value) {
			void load(dirty.value);
		}
	},
);
watch(
	() => authStore.sensitiveNonce,
	() => {
		for (const draft of drafts.value) {
			draft.apiKeyInput = "";
			draft.apiKeyCleared = false;
		}
	},
);
</script>

<template>
  <div class="section-panel">
    <div class="provider-heading">
      <div>
        <h1 class="section-title">自定义提供商</h1>
        <p class="section-desc">连接第三方模型服务或自建接口。配置保存在服务器上。</p>
      </div>
      <div class="provider-toolbar">
        <v-btn color="primary" :loading="saving" :disabled="locked" @click="saveAll">保存全部</v-btn>
        <v-btn color="primary" variant="outlined" prepend-icon="mdi-plus" :disabled="locked" @click="addDraft">
          添加提供商
        </v-btn>
      </div>
    </div>

    <div v-if="drafts.length" class="inline-hint mb-3">
      点击保存会同时更新所有提供商。
      <span v-if="dirty">有未保存的修改。</span>
    </div>

    <v-alert v-if="loadError" type="error" closable density="compact" class="mb-4">
      {{ loadError }}
      <button class="provider-retry" @click="load(dirty)">重试</button>
    </v-alert>
    <v-alert v-if="saveError" type="error" closable density="compact" class="mb-4">
      {{ saveError }}
    </v-alert>
    <v-alert v-if="savedNotice" type="info" closable density="compact" class="mb-4">
      {{ savedNotice }}
    </v-alert>

    <div v-if="loading && drafts.length === 0" class="mb-4">
      <v-skeleton-loader v-for="i in 2" :key="i" type="card" class="mb-3" />
    </div>

    <p v-else-if="drafts.length === 0 && !loadError && !saveError" class="provider-empty mb-4">
      还没有自定义提供商。点击「添加提供商」，填写接口地址、密钥和模型。
    </p>

    <v-form v-if="drafts.length > 0" :disabled="loading || saving" @submit.prevent>
      <div ref="providerList" class="provider-list mb-4" :inert="loading || saving">
        <v-card
          v-for="(draft, idx) in drafts"
          :key="idx"
          variant="outlined"
          :border="draft.keyConfigured ? 'success' : undefined"
          class="provider-card mb-3"
        >
          <div class="provider-header" role="button" tabindex="0" :aria-expanded="draft.expanded" @keydown.enter="toggleExpand(idx)" @keydown.space.prevent="toggleExpand(idx)" @click="toggleExpand(idx)">
            <div class="provider-info">
              <span class="provider-name">{{ draft.key || "（未命名）" }}</span>
              <v-chip v-if="draft.config.api" size="x-small" variant="tonal" :text="draft.config.api" label />
              <span class="provider-baseurl">
                {{ draft.config.baseUrl || "未设置接口地址" }}
              </span>
            </div>
            <div class="provider-meta">
              <v-icon
                size="small"
                :color="draft.keyConfigured ? 'success' : undefined"
                :icon="draft.keyConfigured ? 'mdi-check-circle' : 'mdi-circle-outline'"
              />
              <span>{{ draft.keyConfigured ? "已配置" : "未配置" }}</span>
              <span>{{ draft.config.models?.length ?? 0 }} 个模型</span>
              <v-icon size="small" class="ml-2">{{ draft.expanded ? "mdi-chevron-up" : "mdi-chevron-down" }}</v-icon>
            </div>
          </div>

          <div v-if="draft.expanded" class="provider-edit">
            <SettingsRow title="提供商名称" description="填写 anthropic / openai 可覆盖内置服务并走中转；填写新名称则新增独立提供商。">
              <v-text-field
                v-model="draft.key"
                aria-label="提供商名称"
                required
                density="compact"
                hide-details="auto"
              />
            </SettingsRow>
            <SettingsRow title="接口地址" :description="baseUrlHints(draft.config.api).hint">
              <v-text-field
                v-model="draft.config.baseUrl"
                aria-label="接口地址"
                required
                :placeholder="baseUrlHints(draft.config.api).placeholder"
                density="compact"
                hide-details="auto"
              />
            </SettingsRow>
            <SettingsRow title="API 类型" description="openai-completions 最兼容，适配大多数中转站与 OpenAI 兼容服务器。">
              <v-select
                v-model="draft.config.api"
                :items="apiTypeItems"
                aria-label="API 类型"
                density="compact"
                hide-details="auto"
              />
            </SettingsRow>

            <v-alert
              v-if="authJsonOverridesKey(draft)"
              type="warning"
              density="compact"
              variant="tonal"
              class="mb-3"
            >
              「{{ draft.key }}」已有内置密钥。使用这个名称会将<strong>内置密钥发送到上面的接口地址</strong>。
              如需单独使用中转密钥，请使用新的提供商名称。
            </v-alert>

            <div class="field-row mb-3">
              <v-text-field
                v-if="!draft.apiKeyCleared"
                v-model="draft.apiKeyInput"
                type="password"
                :label="`API Key${draft.keyConfigured ? '（已配置）' : ''}`"
                :placeholder="draft.keyConfigured ? '留空不修改；输入新值替换' : '粘贴 API 密钥或 $ENV_VAR'"
                hint="可粘贴密钥，或填 $ENV_VAR 引用环境变量（不落盘更安全）。"
                persistent-hint
                density="comfortable"
              />
              <div v-else class="key-cleared-note">
                <v-icon size="small" icon="mdi-alert-circle-outline" />
                <span>密钥已标记清除，保存后生效。</span>
                <v-btn size="x-small" variant="text" @click="draft.apiKeyCleared = false">恢复</v-btn>
              </div>
              <v-btn
                v-if="draft.keyConfigured && !draft.apiKeyCleared"
                size="small"
                variant="text"
                color="error"
                @click="clearKey(draft)"
              >
                清除密钥
              </v-btn>
            </div>
            <div v-if="draft.keyConfigured && !draft.apiKeyCleared && !draft.apiKeyInput.trim()" class="key-configured-hint mb-3">
              <v-icon size="small" color="success" icon="mdi-check-circle" />
              <span>当前名称下已保存密钥。保留原名称并留空即可继续使用。</span>
            </div>

            <SettingsRow title="使用 Bearer 认证头 (authHeader)" description="仅 anthropic 中转站且代理期望 Authorization: Bearer 而非 x-api-key 时开启。">
              <v-switch
                v-model="draft.config.authHeader"
                aria-label="使用 Bearer 认证头 (authHeader)"
                density="compact"
                hide-details="auto"
              />
            </SettingsRow>

            <details class="subsection mb-3" :open="draft.headersOpen" @toggle="draft.headersOpen = ($event.target as HTMLDetailsElement).open">
              <summary class="subsection-title">Headers（可选）</summary>
              <div class="inline-hint mb-2">
                已保存的请求头以掩码显示。输入新值可替换，清空可删除。
              </div>
              <div v-for="(h, hIdx) in draft.headerEntries" :key="hIdx" class="kv-row">
                <v-text-field v-model="h.key" label="Header 名" density="comfortable" hide-details />
                <v-text-field
                  v-model="h.value"
                  label="Header 值"
                  type="password"
                  density="comfortable"
                  hide-details
                />
                <v-btn size="small" variant="text" color="error" aria-label="删除 Header" icon="mdi-delete" @click="removeHeader(draft, hIdx)" />
              </div>
              <v-btn size="small" variant="text" prepend-icon="mdi-plus" @click="addHeader(draft)">添加 Header</v-btn>
            </details>

            <details class="subsection mb-3" :open="draft.compatOpen" @toggle="draft.compatOpen = ($event.target as HTMLDetailsElement).open">
              <summary class="subsection-title">兼容性 (compat)</summary>
              <v-alert v-if="draft.config.api === 'openai-completions'" type="info" density="compact" variant="tonal" class="mb-3">
                报错 503/400 或 <code>unknown variant `developer`</code>？非 OpenAI 官方的中转站通常不支持 <code>developer</code> 角色与 <code>reasoning_effort</code> 字段。切换「兼容预设」或关掉对应开关：OpenRouter 走 <code>reasoning.effort</code> 嵌套；DeepSeek/Qwen/Zai 走各自 <code>enable_thinking</code>；完全不支持 reasoning 则选「纯透传」或关掉模型「推理」。
              </v-alert>
              <div v-if="draft.config.api !== 'openai-completions'" class="inline-hint mb-2">
                {{ nonOpenAiCompatNote(draft.config.api) }}
              </div>
              <v-select
                :model-value="draft.compatPreset"
                :items="presetItems"
                label="兼容预设"
                hint="一键设定下方 5 个关键字段；选「自定义」可手动细调。"
                persistent-hint
                density="comfortable"
                class="mb-3"
                @update:model-value="applyPreset(draft, $event)"
              />
              <div class="compat-grid mb-2">
                <SettingsRow title="thinkingFormat">
                  <v-select
                    v-model="draft.compatThinkingFormat"
                    :items="thinkingFormatItems"
                    aria-label="thinkingFormat"
                    density="compact"
                    hide-details
                    @update:model-value="syncPreset(draft)"
                  />
                </SettingsRow>
                <SettingsRow title="maxTokensField">
                  <v-select
                    v-model="draft.compatMaxTokensField"
                    :items="maxTokensFieldItems"
                    aria-label="maxTokensField"
                    density="compact"
                    hide-details
                    @update:model-value="syncPreset(draft)"
                  />
                </SettingsRow>
              </div>
              <div class="compat-switches mb-2">
                <SettingsRow title="supportsReasoningEffort">
                  <v-switch v-model="draft.compatSupportsReasoningEffort" aria-label="supportsReasoningEffort" density="compact" hide-details @update:model-value="syncPreset(draft)" />
                </SettingsRow>
                <SettingsRow title="supportsStore">
                  <v-switch v-model="draft.compatSupportsStore" aria-label="supportsStore" density="compact" hide-details @update:model-value="syncPreset(draft)" />
                </SettingsRow>
                <SettingsRow title="supportsDeveloperRole">
                  <v-switch v-model="draft.compatSupportsDeveloperRole" aria-label="supportsDeveloperRole" density="compact" hide-details @update:model-value="syncPreset(draft)" />
                </SettingsRow>
              </div>
              <div class="advanced-section">
                <v-btn
                  size="small"
                  variant="text"
                  @click="draft.showAdvanced = !draft.showAdvanced"
                >
                  <v-icon size="small">{{ draft.showAdvanced ? "mdi-chevron-up" : "mdi-chevron-down" }}</v-icon>
                  高级：compat 覆盖 JSON
                </v-btn>
                <div v-if="draft.showAdvanced">
                  <v-textarea
                    v-model="draft.compatOverrideJson"
                    aria-label="compat 覆盖 JSON"
                    rows="3"
                    density="comfortable"
                    placeholder='{ "requiresToolResultName": true }'
                    hint="合并到上述 5 个字段之上，用于预设未覆盖的 compat 字段（如各 API 类型的专属字段）；同名结构化键会被忽略。"
                    persistent-hint
                    :error-messages="draft.compatOverrideError ? [draft.compatOverrideError] : []"
                    @blur="validateOverride(draft)"
                  />
                  <div v-if="draft.compatOverrideWarning" class="compat-warn-hint">
                    <v-icon size="small" icon="mdi-alert-outline" />
                    <span>{{ draft.compatOverrideWarning }}</span>
                  </div>
                </div>
              </div>
            </details>

            <div class="subsection mb-3">
              <div class="subsection-title">模型列表</div>
              <div class="inline-hint mb-2">覆盖内置服务时留空模型列表即保留全部内置模型。每个模型可单独配置思考档位映射。</div>
              <details v-for="(model, mIdx) in draft.config.models" :key="mIdx" class="model-block" :open="model.expanded" @toggle="model.expanded = ($event.target as HTMLDetailsElement).open">
                <summary>{{ model.name || model.id || "新模型" }}<span v-if="model.name && model.name !== model.id">{{ model.id }}</span></summary>
                <div class="model-row">
                  <v-text-field v-model="model.id" label="模型 ID" placeholder="填写服务商提供的模型 ID" density="comfortable" hide-details class="model-id-field" />
                  <v-text-field v-model="model.name" label="显示名" density="comfortable" hide-details />
                  <v-switch v-model="model.reasoning" label="推理" density="compact" hide-details />
                  <v-select v-model="model.input" :items="inputItems" label="输入" multiple chips density="comfortable" hide-details />
                  <v-text-field v-model.number="model.contextWindow" label="上下文窗口" type="number" density="comfortable" hide-details />
                  <v-text-field v-model.number="model.maxTokens" label="最大输出" type="number" density="comfortable" hide-details />
                  <v-btn size="small" variant="text" color="error" aria-label="删除模型" icon="mdi-delete" @click="removeModel(draft, mIdx)" />
                </div>
                <div class="model-thinking">
                  <v-btn size="x-small" variant="text" @click="model.showThinking = !model.showThinking">
                    <v-icon size="small">{{ model.showThinking ? "mdi-chevron-up" : "mdi-chevron-down" }}</v-icon>
                    思考档位映射 thinkingLevelMap
                  </v-btn>
                  <div v-if="model.showThinking" class="thinking-section">
                    <v-textarea
                      v-model="model.thinkingLevelMapJson"
                      aria-label="思考档位映射 JSON"
                      rows="3"
                      density="comfortable"
                      placeholder='{ "low": null, "medium": null, "high": "high", "xhigh": "max" }'
                      hint="把 pi 档位映射到该模型接受的 reasoning 值。未列出的档位默认显示并按原值发送；要隐藏某档位必须显式写 null（如 &quot;low&quot;: null）。xhigh 需在此声明才出现最高档。仅对该模型生效。"
                      persistent-hint
                      :error-messages="model.thinkingLevelMapError ? [model.thinkingLevelMapError] : []"
                      @blur="validateThinkingLevelMap(model)"
                    />
                  </div>
                </div>
              </details>
              <div class="model-list-actions">
                <v-btn size="small" variant="text" prepend-icon="mdi-plus" @click="addModel(draft)">添加模型</v-btn>
                <!-- disabled 的 v-btn 不参与命中测试（.v-btn--disabled{pointer-events:none}），tooltip 必须挂在包裹元素上才能在禁用态显示原因 -->
                <v-tooltip location="top" :disabled="!fetchModelsBlockedReason(draft)">
                  <template #activator="{ props: tooltipProps }">
                    <span v-bind="tooltipProps">
                      <v-btn
                        size="small"
                        variant="text"
                        prepend-icon="mdi-cloud-download-outline"
                        :loading="draft.fetchingModels"
                        :disabled="!!fetchModelsBlockedReason(draft) || saving"
                        @click="fetchModelsFromApi(draft)"
                      >
                        从 API 获取模型
                      </v-btn>
                    </span>
                  </template>
                  {{ fetchModelsBlockedReason(draft) }}
                </v-tooltip>
              </div>
              <div v-if="draft.fetchModelsError" class="fetch-error-hint">
                <v-icon size="small" icon="mdi-alert-circle-outline" />
                <span>{{ draft.fetchModelsError }}</span>
              </div>
            </div>

            <div class="provider-actions">
              <v-btn color="primary" variant="tonal" :loading="saving" :disabled="loading || saving" @click="saveAll">保存</v-btn>
              <v-btn color="error" variant="text" :disabled="loading || saving" @click="requestDelete(idx)">删除</v-btn>
            </div>
          </div>
        </v-card>
      </div>
    </v-form>

    <v-dialog v-model="deleteDialogOpen" max-width="420" persistent>
      <v-card>
        <v-card-title class="text-h6">删除提供商</v-card-title>
        <v-card-text>
          确定删除「{{ deleteTargetName }}」？确认后无法撤销，其他提供商的修改也会一起保存。
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" :disabled="saving" @click="deleteDialogOpen = false">取消</v-btn>
          <v-btn color="error" variant="tonal" :loading="saving" :disabled="loading || saving" @click="confirmDelete">确认删除</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="fetchDialogOpen" max-width="600" persistent>
      <v-card>
        <v-card-title class="text-h6">从 API 获取模型{{ fetchTargetDraft ? ` - ${fetchTargetDraft.key}` : "" }}</v-card-title>
        <v-card-text>
          <div class="inline-hint mb-2">
            勾选要导入的模型（新模型默认全选）；标注「已存在」的模型不参与导入，已有配置不会被覆盖。导入后需点击「保存」才会写入磁盘。
          </div>
          <v-list density="compact" lines="two" class="candidate-list">
            <v-list-item v-for="c in fetchCandidates" :key="c.id">
              <template #prepend>
                <v-checkbox-btn v-model="c.picked" :aria-label="`导入 ${c.id}`" :disabled="c.exists" class="mr-2" />
              </template>
              <template #append>
                <v-chip v-if="c.exists" size="x-small" variant="tonal" label>已存在</v-chip>
              </template>
              <v-list-item-title class="candidate-id">{{ c.id }}</v-list-item-title>
              <v-list-item-subtitle v-if="candidateSubtitle(c)">{{ candidateSubtitle(c) }}</v-list-item-subtitle>
            </v-list-item>
          </v-list>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="closeFetchDialog">取消</v-btn>
          <v-btn color="primary" variant="tonal" :disabled="fetchPickedCount === 0" @click="confirmImportModels">
            导入所选{{ fetchPickedCount > 0 ? `（${fetchPickedCount}）` : "" }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.provider-heading, .provider-toolbar, .provider-header, .provider-info, .provider-meta,
.key-cleared-note, .key-configured-hint, .model-list-actions, .provider-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.provider-heading, .provider-header { justify-content: space-between; }
.provider-heading { margin-bottom: 22px; }
.provider-heading .section-desc { margin-bottom: 0; }
.provider-card {
  padding: 0 22px;
  border: 1px solid var(--pix-border-light);
  border-radius: 16px !important;
  background: var(--pix-bg-card);
}
.provider-card:hover { border-color: var(--pix-accent-soft); }
.provider-header {
  cursor: pointer;
  user-select: none;
  padding: 16px 0;
  min-height: 70px;
}
.provider-header:focus-visible { outline-offset: -2px; }
.provider-info { min-width: 0; overflow-wrap: anywhere; }
.provider-name { font-weight: 600; font-size: 15px; }
.provider-baseurl, .provider-meta {
  color: var(--pix-text-muted);
  font-size: 14px;
}
.provider-baseurl { max-width: 32ch; }
.provider-meta { gap: 7px; }
.provider-edit { padding-bottom: 16px; border-top: 1px solid var(--pix-border-light); }
.field-row, .kv-row, .fetch-error-hint, .compat-warn-hint {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}
.field-row { margin-top: 12px; }
.kv-row { margin-bottom: 12px; }
.key-cleared-note, .key-configured-hint, .inline-hint, .compat-warn-hint, .fetch-error-hint {
  overflow-wrap: anywhere;
  font-size: 15px;
  line-height: 1.65;
  color: var(--pix-text-secondary);
}
.key-configured-hint { color: var(--pix-accent); }
.subsection { padding: 10px 0; border-top: 1px solid var(--pix-border-light); }
.subsection-title { font-size: 16px; font-weight: 600; }
.subsection summary {
  cursor: pointer;
  min-height: 44px;
  padding: 9px 0;
  font-size: 16px;
  overflow-wrap: anywhere;
}
.subsection[open] > summary { margin-bottom: 12px; }
.model-block {
  border: 1px solid var(--pix-border-light);
  border-radius: 10px;
  padding: 5px 14px;
  margin-bottom: 10px;
}
.model-block summary { font-weight: 600; }
.model-block summary span { font-size: 14px; font-weight: 400; color: var(--pix-text-muted); margin-left: 12px; }
.model-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; padding-top: 14px; }
.model-row > *, .provider-edit :deep(.v-input) { min-width: 0; }
.model-thinking, .thinking-section, .advanced-section, .fetch-error-hint, .compat-warn-hint { margin-top: 8px; }
.advanced-section, .model-thinking { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.advanced-section > div, .thinking-section { width: 100%; }
.compat-warn-hint { color: var(--pix-warning); }
.fetch-error-hint { color: var(--pix-error); }
.provider-empty {
  padding: 26px 20px;
  border: 1px dashed var(--pix-border);
  border-radius: 14px;
  background: white;
  color: var(--pix-text-muted);
  font-size: 16px;
  line-height: 1.7;
}
.provider-actions { padding-top: 16px; justify-content: flex-end; border-top: 1px solid var(--pix-border-light); }
.provider-retry { color: var(--pix-accent); margin-left: 12px; min-height: 44px; }
.candidate-list {
  border: 1px solid var(--pix-border-light);
  border-radius: 10px;
  max-height: min(420px, 52vh);
  overflow-y: auto;
}
.candidate-id { font-weight: 500; font-size: 15px; overflow-wrap: anywhere; }
.provider-list :deep(.v-btn) { max-width: 100%; min-height: 44px; font-size: 15px; }
.provider-list :deep(.v-btn__content) { white-space: normal; overflow-wrap: anywhere; }
.provider-list :deep(.setting-copy) { overflow-wrap: anywhere; }
@media (max-width: 980px) {
  .provider-card { padding-inline: 14px; }
  .model-row { grid-template-columns: minmax(0, 1fr); }
  .kv-row, .field-row { flex-wrap: wrap; }
  .kv-row > .v-input, .field-row > .v-input { flex: 1 1 100%; }
  .provider-toolbar { gap: 6px; }
  .provider-list :deep(.v-btn) { padding-inline: 8px; }
}
</style>
