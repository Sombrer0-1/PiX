<script setup lang="ts">
/**
 * CenterPanel - Main workspace column
 *
 * Owns the main session layout and team-mode split view.
 */
import { computed, ref, watch, nextTick, onMounted } from "vue";
import { storeToRefs } from "pinia";
import { useWorkspaceSessionStore } from "../../composables/useWorkspaceSessionStore";
import { useWorkspaceRpc } from "../../composables/useWorkspaceRpc";
import { useRpc } from "../../composables/useRpc";
import { useComposerStore } from "../../stores/composer-store";
import { useBtw } from "../../composables/useBtw";
import { useProjectStore } from "../../stores/project-store";
import TeamProtocolPanel from "../team/TeamProtocolPanel.vue";
import WindowTitlebar from "./WindowTitlebar.vue";
import SessionView from "../session/SessionView.vue";
import SessionTreeView from "../session/SessionTreeView.vue";
import ForkDialog from "../session/ForkDialog.vue";
import CommandPalette from "../input/CommandPalette.vue";
import BtwCard from "../input/BtwCard.vue";
import ModelSelector from "../input/ModelSelector.vue";
import ThinkingSelector from "../input/ThinkingSelector.vue";
import ClarificationCard from "../input/ClarificationCard.vue";
import ClarificationChip from "../input/ClarificationChip.vue";
import { deriveSessionTitle } from "@/utils/session-title";
import { useSettingsStore } from "../../stores/settings-store";
import { useTeamStore } from "../../stores/team-store";
import TeamDashboard from "../team/TeamDashboard.vue";
import WorkerStatusBar from "../team/WorkerStatusBar.vue";
import PlanModeToggle from "../plan/PlanModeToggle.vue";
import PlanCard from "../plan/PlanCard.vue";
import ComputerUseToggle from "../computer-use/ComputerUseToggle.vue";
import ComputerUseActivityBar from "../computer-use/ComputerUseActivityBar.vue";
import { usePlanStore } from "../../stores/plan-store";
import { useWorkflowStore } from "../../stores/workflow-store";
import { useTodoStore } from "../../stores/todo-store";
import { useAgentTaskStore } from "../../stores/agent-task-store";
import { useComputerUseStore } from "../../stores/computer-use-store";
import TaskCenterView from "../agent-task/TaskCenterView.vue";
import { btwValidateQuestion } from "@shared/types.js";
import type { AgentTaskInfo, PlanStatus } from "@shared/types.js";
import type { DeliverableVersion } from "@shared/team-types.js";
import type { RequestUserInputRequest, RequestUserInputQuestion, RpcSlashCommand } from "@/types/rpc";
import { thinkingLevelLabel } from "../../utils/thinking-labels";

const sessionStore = useWorkspaceSessionStore();
const rpc = useWorkspaceRpc();
const soloRpc = useRpc();
const btw = useBtw();
const projectStore = useProjectStore();
const settingsStore = useSettingsStore();
const teamStore = useTeamStore();
const planStore = usePlanStore();
const workflowStore = useWorkflowStore();
const todoStore = useTodoStore();
const agentTaskStore = useAgentTaskStore();
const computerUseStore = useComputerUseStore();

/** sessionId -> 会话名（任务中心行/详情来源展示）。team 模式下任务挂在 host
 *  运行时会话上，所以取团队会话列表；席位 session 与 agent-task 无关。 */
const agentTaskSessionNames = computed(() => {
  const names: Record<string, string> = {};
  const sessions = teamStore.teamMode ? projectStore.teamSessions : projectStore.sessions;
  for (const session of sessions) {
    if (session.name) names[session.id] = session.name;
  }
  return names;
});

/** 任务 tab 之外的会话视图切换：关闭任务中心并切回对应会话语义。 */
function switchSessionView(mode: ViewMode): void {
  agentTaskStore.closeTaskCenter();
  sessionViewMode.value = mode;
}

// Clarification props are driven by WorkspacePage request_user_input handling.
const props = defineProps<{
  leftOpen?: boolean;
  rightOpen?: boolean;
  reserveWindowControls?: boolean;
  pendingUserInput: RequestUserInputRequest | null;
  currentQuestionIndex: number;
  currentAnswer: string;
  currentQuestion: RequestUserInputQuestion | null;
  totalQuestions: number;
  answeredSummary: Array<{ field: string; value: string; checked: boolean; index: number }>;
}>();

const emit = defineEmits<{
  "update:currentAnswer": [value: string];
  advanceQuestion: [];
  jumpToQuestion: [index: number];
  cancelClarification: [];
  "toggle-left": [];
  "toggle-right": [];
}>();

type ViewMode = "session" | "tree";
type ExecutionMode = "read-only" | "approval" | "unattended";
type WorkspaceMode = "solo" | "team";
/** 会话视图模式（打开任务中心前的视图；任务中心经 store.centerOpen 顶层渲染）。 */
const sessionViewMode = ref<ViewMode>("session");
const showExportMenu = ref(false);
const showForkDialog = ref(false);
const showSwitchToSoloConfirmDialog = ref(false);
const showExecutionModeMenu = ref(false);
const contentArea = ref<HTMLElement | null>(null);
/** SessionView 窗口化 API（仅 windowed 时生效；分支树视图下为 null）。 */
const sessionViewRef = ref<{
  hasHiddenPrefix: () => boolean;
  revealOlderWindow: () => void;
  pinToTail: () => void;
} | null>(null);
/** PlanCard 容器锚点：session-content 内的卡片滚动定位目标。 */
const planCardRoot = ref<HTMLElement | null>(null);
const shouldStickToBottom = ref(true);
/** 浮动回顶/回底按钮的可见性；由 handleContentScroll 持续维护。 */
const isNearBottom = ref(true);
const isNearTop = ref(true);

// Only the latest retryable API error is eligible for a retry button, and only
// while the agent is idle. Once a new turn starts this becomes null, so older
// error blocks render without an actionable button.
const activeRetryBlockId = computed(() =>
  sessionStore.isStreaming.value ? null : (sessionStore.lastRetryableError.value?.blockId ?? null),
);

async function retryLastTurn(): Promise<void> {
  void rpc.sendCommandAsync({ type: "retry" }).catch((error) => {
    console.error("[CenterPanel] retry failed:", error instanceof Error ? error.message : error);
  });
}

async function cancelRetry(): Promise<void> {
  void rpc.abortRetry().catch((error) => {
    console.error("[CenterPanel] abort retry failed:", error instanceof Error ? error.message : error);
  });
}

// Composer state. inputText/attachments live in the composer draft store so
// they survive CenterPanel unmounts; the textarea binds v-model="inputText"
// and no code writes its DOM value. Drafts are per session file so switching
// session / project / solo-team does not leak the previous input.
const composerStore = useComposerStore();
const { inputText, attachments } = storeToRefs(composerStore);
watch(
  () => [rpc.sessionState.value?.sessionFile, rpc.sessionState.value?.sessionId] as const,
  ([sessionFile, sessionId]) => {
    composerStore.bindSession(sessionFile, sessionId);
  },
  { immediate: true },
);
const searchQuery = ref("");
const showCommandPalette = ref(false);
const showModelSelector = ref(false);
const showThinkingSelector = ref(false);
const modelSelectorAnchor = ref<HTMLElement | null>(null);
const thinkingSelectorAnchor = ref<HTMLElement | null>(null);
const activeSelectorPanel = computed(() => {
  if (showModelSelector.value) return modelSelectorAnchor.value?.querySelector<HTMLElement>(".model-panel");
  if (showThinkingSelector.value) return thinkingSelectorAnchor.value?.querySelector<HTMLElement>(".thinking-panel");
  return null;
});
let selectorReturnFocus: HTMLElement | null = null;
watch([showModelSelector, showThinkingSelector], async ([model, thinking], [previousModel, previousThinking]) => {
  if ((model || thinking) && !previousModel && !previousThinking) selectorReturnFocus = document.activeElement as HTMLElement;
  await nextTick();
  if (model || thinking) {
    activeSelectorPanel.value?.querySelector<HTMLElement>(model ? ".search-input" : "button")?.focus({ preventScroll: true });
  } else {
    selectorReturnFocus?.focus({ preventScroll: true });
  }
});
function handleSelectorKey(event: KeyboardEvent): void {
  if (!showModelSelector.value && !showThinkingSelector.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    showModelSelector.value = false;
    showThinkingSelector.value = false;
  } else if (event.key === "Tab") {
    const controls = Array.from(activeSelectorPanel.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? []);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus({ preventScroll: true });
    }
  }
}
const isSending = ref(false);
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const isDraggingFiles = ref(false);
const AUTO_SCROLL_THRESHOLD_PX = 48;
/**
 * 程序化跳底时预期的 scrollTop（scrollHeight - clientHeight，浏览器会钳制）。
 * 流式输出时跳底自己的 scroll 事件可能在布局繁忙后才派发，单个 rAF 的标志位
 * 守卫会错过它并把"距底 > 阈值"误判成用户上滚，悄悄关掉自动跟随；改为按位置
 * 匹配：落在预期位置附近的滚动事件视为自己的跳底并消费掉，显著偏离的才是
 * 用户意图（滚轮/滚动条/键盘均覆盖）。无溢出时不会有 scroll 事件，用短超时兜底清除。
 */
let programmaticScrollTarget: number | null = null;
let programmaticScrollTimeout: number | null = null;
/** 展开旧窗口时的重入保护（滚动高度补偿会再次触发 scroll 事件）。 */
let revealingOlderBlocks = false;

const projectName = computed(() => projectStore.currentProject?.name || "");
const environmentLabel = computed(() => {
  const env = rpc.executionEnvironment.value;
  if (!env) return "";
  if (env.kind === "wsl") return `WSL · ${env.distro}`;
  return "Windows";
});
const sessionName = computed(() => {
  if (teamStore.teamMode) {
    // 圆桌是讨论面；host 会话名不是这一场的标题。
    return teamStore.roundtable?.name?.trim() || "圆桌讨论";
  }
  const explicitName = rpc.sessionState.value?.sessionName?.trim();
  if (explicitName) return explicitName;
  return deriveSessionTitle(projectStore.currentSession);
});
const canSend = computed(() =>
  (inputText.value.trim().length > 0 || attachments.value.length > 0) &&
  rpc.isConnected.value &&
  !isSending.value
);
const isStreaming = computed(() => rpc.isStreaming.value);
const isCompacting = computed(() => rpc.sessionState.value?.isCompacting === true);
const isBusy = computed(() => isStreaming.value || isCompacting.value);
/** 停止已发出但尚未落地（abort 乐观标志 + 仍在运行/压缩）：按钮转圈、状态条显示"停止中"。 */
const stopPending = computed(() => rpc.stopRequested.value && (isStreaming.value || isCompacting.value));

// ── 后台任务提示条（R4c）：solo 空闲 + 当前会话仍有活跃后台任务 ──
const currentSessionId = computed(() => rpc.sessionState.value?.sessionId ?? null);
/** 会话范围过滤（activeTasks/waitingTasks 是全工作区镜像，须按会话裁剪，
 *  与 AgentTaskLauncher 的 parentSessionId 过滤同口径；会话未定时回退全局）。 */
function sessionTaskFilter(task: AgentTaskInfo): boolean {
  return currentSessionId.value === null || task.parentSessionId === currentSessionId.value;
}
const backgroundTaskCount = computed(() =>
  !teamStore.teamMode && !isBusy.value
    ? agentTaskStore.activeTasks.filter(sessionTaskFilter).length +
      agentTaskStore.waitingTasks.filter(sessionTaskFilter).length
    : 0,
);
const isEmptySession = computed(() => sessionStore.displayBlocks.value.length === 0);
const acpEnabled = computed(() => rpc.sessionState.value?.acp?.enabled === true);
const acpLocked = computed(() => rpc.sessionState.value?.acp?.locked === true);
const showAcpToggle = computed(() => isEmptySession.value && rpc.isConnected.value);

// 电脑操控：前台会话切换时拉取一次权威快照，
// 让开关与活动条反映新会话（真相在主进程；此处只触发刷新，快照由 store 镜像）。
watch(currentSessionId, () => {
  void computerUseStore.refresh();
});

async function onAcpToggle(enabled: boolean | null): Promise<void> {
  if (acpLocked.value) return;
  try {
    await rpc.setAcp(enabled === true);
  } catch (err) {
    // sendCommandOrThrow already surfaced the failure in the global error card.
    // Resync so the switch reflects the authoritative session state.
    console.error("[CenterPanel] setAcp failed:", err);
    await rpc.refreshState();
  }
}
/** 实际发出的思考档位（映射后值）；off 或无映射时为空。 */
const streamingEffortLabel = computed(() => {
  const level = rpc.sessionState.value?.thinkingLevel;
  if (!level || level === "off") return "";
  const model = rpc.sessionState.value?.model;
  if (!model) return "";
  const info = rpc.availableModels.value.find((m) => m.provider === model.provider && m.id === model.id);
  const mapped = info?.thinkingLevelMap?.[level];
  return typeof mapped === "string" ? mapped : level;
});
const canUseTeamMode = computed(() => Boolean(projectStore.currentProject && rpc.isConnected.value));

/** 本地 /btw 命令条目（命令面板同款来源标记）。 */
const btwCommand: RpcSlashCommand = {
  name: "btw",
  description: "不打断主流程的快速提问",
  source: "builtin",
  sourceInfo: {},
};
/** 命令面板条目：本地 /btw 注入列表头部（去重）。composer 只在 solo 挂载。 */
const paletteCommands = computed(() => [
  btwCommand,
  ...rpc.commands.value.filter((command) => command.name !== "btw"),
]);

const composerPlaceholder = computed(() => {
  if (isCompacting.value) return "正在压缩上下文，消息将在压缩后发送...";
  if (rpc.isStreaming.value) return "AI 正在运行，可输入消息调整方向...";
  return "输入任务，或按 / 使用命令...";
});

// Plan mode (PiX 1.4.0): the toggle only arms the current Solo composer; no
// IPC fires on toggle, and enter_planning is sent once on the next non-empty
// submit (§5.1). The status pill + toggle + PlanCard form the three explicit
// plan indicators.
const PLAN_PHASE_PILL_TEXT: Partial<Record<PlanStatus, string>> = {
  planning: "规划中",
  planning_failed: "规划失败",
  awaiting_approval: "待批准",
  revising: "修订中",
  approved: "已批准",
  executing: "执行中",
  paused: "已暂停",
};
const PLAN_PHASE_PILL_CLASS: Partial<Record<PlanStatus, string>> = {
  planning: "status-running",
  revising: "status-running",
  executing: "status-running",
};

const planArmed = ref(false);

/** Solo 会话的当前 plan phase（团队模式无 Plan）。 */
const soloPlanPhase = computed(() => (teamStore.teamMode ? null : planStore.planPhase));

/** Solo 会话的当前 plan（团队模式无 Plan）；从未进入规划时为 null。 */
const soloPlan = computed(() => (teamStore.teamMode ? null : planStore.currentPlan));

/** 计划处于活跃中间态（终态后允许再次进入规划）。 */
const planEntryBlocked = computed(() => {
  const phase = soloPlanPhase.value;
  if (phase == null) return false;
  return phase !== "completed" && phase !== "cancelled" && phase !== "failed";
});

/** 仅空闲且 armed 的 Solo composer 提交才走 enter_planning（一次）。 */
const shouldEnterPlanning = computed(
  () => planArmed.value && !teamStore.teamMode && !isBusy.value && !planEntryBlocked.value,
);

const planToggleDisabled = computed(
  () => teamStore.teamMode || isBusy.value || planEntryBlocked.value || !rpc.isConnected.value,
);

const planToggleDisableReason = computed(() => {
  if (teamStore.teamMode) return "团队模式不支持规划";
  if (isCompacting.value) return "压缩中不可切换规划";
  if (isStreaming.value) return "运行中不可切换规划";
  if (soloPlanPhase.value === "planning_failed") return "规划失败，请先重试或放弃";
  if (planEntryBlocked.value) return "计划进行中，请先批准或放弃";
  if (!rpc.isConnected.value) return "未连接会话";
  return null;
});

const planPillText = computed(() => {
  const phase = soloPlanPhase.value;
  return phase ? (PLAN_PHASE_PILL_TEXT[phase] ?? "") : "";
});

const planPillClass = computed(() => {
  const phase = soloPlanPhase.value;
  return phase ? (PLAN_PHASE_PILL_CLASS[phase] ?? "") : "";
});

/** team 模式的状态来自圆桌生命周期（host 会话状态不是讨论状态）。 */
const teamLifecycleText = computed(() => {
  switch (teamStore.lifecycle) {
    case "active": return "讨论中";
    case "paused": return "已暂停";
    case "stopped": return "已归档";
    default: return "未开始";
  }
});

const teamLifecycleClass = computed(() => {
  switch (teamStore.lifecycle) {
    case "active": return "status-running";
    case "paused": return "status-compacting";
    default: return "status-idle";
  }
});

const statusText = computed(() => {
  if (teamStore.teamMode) return teamLifecycleText.value;
  const planStatus = planPillText.value;
  if (planStatus) return planStatus;
  if (stopPending.value) return "停止中";
  if (rpc.isStreaming.value) return streamingEffortLabel.value ? `运行中 · ${streamingEffortLabel.value}` : "运行中";
  if (rpc.sessionState.value?.isCompacting) return "压缩中";
  return "空闲";
});

const statusClass = computed(() => {
  if (teamStore.teamMode) return teamLifecycleClass.value;
  const planClass = planPillClass.value;
  if (planClass) return planClass;
  if (stopPending.value) return "status-compacting";
  if (rpc.isStreaming.value) return "status-running";
  if (rpc.sessionState.value?.isCompacting) return "status-compacting";
  return "status-idle";
});

const modelDisplay = computed(() => {
  const model = rpc.sessionState.value?.model;
  return model ? `${model.provider}/${model.id}` : "未选择模型";
});

const thinkingDisplay = computed(() => thinkingLevelLabel(rpc.sessionState.value?.thinkingLevel || "medium"));

const modelButtonDisplay = computed(() => {
  const model = rpc.sessionState.value?.model;
  if (!model) return "未选择模型";
  return `${model.provider}/${model.id} / ${thinkingDisplay.value}`;
});

const currentModelInfo = computed(() => {
  const model = rpc.sessionState.value?.model;
  if (!model) return null;
  return rpc.availableModels.value.find((item) => item.provider === model.provider && item.id === model.id) ?? null;
});

const modelOnlyDisplay = computed(() => {
  const model = rpc.sessionState.value?.model;
  return model ? `${model.provider}/${model.id}` : "未选择模型";
});

const cleanThinkingDisplay = computed(() => thinkingLevelLabel(rpc.sessionState.value?.thinkingLevel || "medium"));
const thinkingButtonDisplay = computed(() => `思考：${cleanThinkingDisplay.value}`);
const thinkingButtonDisabled = computed(() => !rpc.sessionState.value?.model);

const takeHerEyesEnabled = computed(() => settingsStore.settings.takeHerEyes?.enabled ?? false);
const takeHerEyesConfigured = computed(() =>
  takeHerEyesEnabled.value &&
  !!settingsStore.settings.takeHerEyes?.provider &&
  !!settingsStore.settings.takeHerEyes?.modelId
);
const currentModelSupportsImages = computed(() => currentModelInfo.value?.input?.includes("image") ?? false);
const imagesBlocked = computed(() => rpc.sessionState.value?.blockImages ?? false);
const eyeIndicatorVisible = computed(() => takeHerEyesEnabled.value);
const eyeIndicatorActive = computed(() => takeHerEyesConfigured.value && !currentModelSupportsImages.value && !imagesBlocked.value);
const eyeIndicatorTitle = computed(() => {
  if (!takeHerEyesConfigured.value) return "尚未配置视觉桥接模型。";
  if (imagesBlocked.value) return "当前会话已禁止发送图片。";
  if (currentModelSupportsImages.value) return "当前模型可直接处理图片。";
  return "视觉桥接已启用。";
});

const executionModes: Array<{ value: ExecutionMode; label: string; description: string; icon: string }> = [
  { value: "read-only", label: "只读", description: "仅允许读取和检查。", icon: "mdi-eye-outline" },
  { value: "approval", label: "需要审批", description: "高风险操作前请求确认。", icon: "mdi-shield-check-outline" },
  { value: "unattended", label: "自动执行", description: "工具调用无需逐次确认。", icon: "mdi-lightning-bolt-outline" },
];
const executionMode = computed<ExecutionMode>(() => rpc.sessionState.value?.executionMode ?? "approval");
const currentExecutionMode = computed(() =>
  executionModes.find((mode) => mode.value === executionMode.value) ?? executionModes[1]
);
const isSwitchingExecutionMode = ref(false);

// Auto-scroll
watch(
  () => sessionStore.displayBlocks.value,
  async () => {
    await nextTick();
    if (shouldStickToBottom.value) {
      scrollContentToBottom();
    }
  },
  { deep: true }
);

watch(canUseTeamMode, (available) => {
  if (teamStore.isLoading) return;
  if (!available && teamStore.teamMode) {
    void teamStore.toggleTeamMode(projectStore.currentProject ?? undefined);
  }
});

// 任务中心开关走 v-if 链，session-content 容器被销毁重建后 scrollTop 归零。
// 本 watcher 在渲染前触发（打开时旧元素仍在），先捕获位置；关闭后容器回来时，
// 跟随中则跳到底部，否则恢复原位置。
let savedSessionScrollTop = 0;
watch(
  () => agentTaskStore.centerOpen,
  (open) => {
    if (open) {
      savedSessionScrollTop = contentArea.value?.scrollTop ?? 0;
      return;
    }
    void nextTick(() => {
      const el = contentArea.value;
      if (!el) return;
      if (shouldStickToBottom.value) {
        scrollContentToBottom();
      } else {
        void restoreScrollPosition(savedSessionScrollTop);
      }
    });
  }
);

// PlanCard 自动展开跃迁（phase 变为 awaiting_approval/planning_failed 或生成
// 失败，且未被手动折叠）时把卡片滚进视野。卡片是 session-content 的最后一个
// 元素，block:"nearest" 只在卡片不可见时最小滚动：落点贴近底部时与底部跟随
// 闩锁兼容；落点离开底部则由既有 handleContentScroll 语义停止跟随（用户注意
// 力已移到卡片），不与跳底机件抢滚动。
watch(
  () => planStore.isCardExpanded,
  async (expanded, wasExpanded) => {
    if (!expanded || wasExpanded) return;
    await nextTick();
    scrollPlanCardIntoView();
  },
);

// 子代理与 workflow 子进程以独立的 AgentTask 计费，主会话在整段工具调用期间
// 不产生任何会刷新 token 面板的会话事件（useRpc 只监听主会话流事件）。任务
// 转为终态正是其 usage 落账的时刻，对终态计数做 watcher 补上这条刷新链路。
const AGENT_TASK_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const terminalAuxTaskCount = computed(
  () => agentTaskStore.tasks.filter((task) => AGENT_TASK_TERMINAL_STATUSES.has(task.status)).length
);
watch(terminalAuxTaskCount, () => {
  rpc.scheduleSessionStatsRefresh();
});

// Scroll to bottom on mount when there are existing blocks (e.g. navigating back from settings)
onMounted(async () => {
  // Plan event mirror: subscribe once here so the PlanCard (v-if'ed on the
  // plan phase) never misses pushes; a remount replaces the subscription (§5.1).
  planStore.subscribeToEvents();
  // Workflow run mirror: same subscription-point reasoning - the panel is
  // v-if'ed on tool results, so subscribe next to the plan mirror; a remount
  // replaces the subscription and get_snapshot re-syncs after session switch.
  workflowStore.subscribeToEvents();
  // Todo mirror: same reasoning, and load-bearing for the TodoCard - the card
  // is v-if'ed on hasVisibleContent (initially false), so a card-owned
  // subscription would never attach and the first todo_state would be missed
  // (the card would then never appear). CenterPanel subscribes instead.
  todoStore.subscribeToEvents();
  if (sessionStore.displayBlocks.value.length > 0) {
    await nextTick();
    scrollContentToBottom();
  }
});

function scrollContentToBottom(): void {
  if (!contentArea.value) return;
  // 窗口化时先把窗口钉回尾部，再在下一帧按新高度跳底（pinToTail 的 DOM
  // 更新要等一次渲染，直接读 scrollHeight 会拿到旧值）。
  sessionViewRef.value?.pinToTail?.();
  void nextTick(() => {
    const el = contentArea.value;
    if (!el) return;
    programmaticScrollTarget = el.scrollHeight - el.clientHeight;
    el.scrollTop = el.scrollHeight;
    if (programmaticScrollTimeout !== null) window.clearTimeout(programmaticScrollTimeout);
    programmaticScrollTimeout = window.setTimeout(() => {
      programmaticScrollTarget = null;
      programmaticScrollTimeout = null;
    }, 200);
  });
}

/** 触顶时向前展开一个窗口，并补偿滚动高度（保持视觉位置不变）。 */
async function revealOlderBlocks(): Promise<void> {
  const el = contentArea.value;
  const view = sessionViewRef.value;
  if (!el || !view || revealingOlderBlocks) return;
  if (!view.hasHiddenPrefix()) return;
  revealingOlderBlocks = true;
  try {
    const before = el.scrollHeight;
    view.revealOlderWindow();
    await nextTick();
    el.scrollTop = el.scrollHeight - before + el.scrollTop;
  } finally {
    revealingOlderBlocks = false;
  }
}

function handleContentScroll(): void {
  const el = contentArea.value;
  if (!el) return;
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
  isNearBottom.value = distance <= AUTO_SCROLL_THRESHOLD_PX;
  const hiddenPrefix = sessionViewRef.value?.hasHiddenPrefix?.() === true;
  // 仍有折叠的更早记录时「回到顶部」按钮必须保持可见，否则用户无法取回历史。
  isNearTop.value = el.scrollTop <= AUTO_SCROLL_THRESHOLD_PX && !hiddenPrefix;
  if (
    programmaticScrollTarget !== null &&
    Math.abs(programmaticScrollTarget - el.scrollTop) <= AUTO_SCROLL_THRESHOLD_PX
  ) {
    // 自己的跳底在收尾（可能是布局繁忙后迟到的事件）：消费掉，跟随闩锁不动。
    if (programmaticScrollTimeout !== null) window.clearTimeout(programmaticScrollTimeout);
    programmaticScrollTarget = null;
    programmaticScrollTimeout = null;
    return;
  }
  shouldStickToBottom.value = isNearBottom.value;
  if (hiddenPrefix && el.scrollTop <= AUTO_SCROLL_THRESHOLD_PX) {
    void revealOlderBlocks();
  }
}

/** 回到底部并恢复自动跟随（浮动按钮入口）。 */
function jumpToBottom(): void {
  shouldStickToBottom.value = true;
  scrollContentToBottom();
}

/** 回到顶部并停止自动跟随（浮动按钮入口）。 */
function jumpToTop(): void {
  shouldStickToBottom.value = false;
  const view = sessionViewRef.value;
  if (view) {
    // 有界循环：每次 revealOlderWindow 至少前进一个 WINDOW_TAIL。
    // 这里是显式用户动作，允许一次性展开全量历史。
    let guard = 0;
    while (view.hasHiddenPrefix() && guard < 512) {
      view.revealOlderWindow();
      guard += 1;
    }
  }
  void nextTick(() => {
    const el = contentArea.value;
    if (el) el.scrollTop = 0;
  });
}

/** 恢复 scrollTop：窗口化时先按需要展开旧窗口，并用高度增量补偿。 */
async function restoreScrollPosition(saved: number): Promise<void> {
  const el = contentArea.value;
  if (!el) return;
  const view = sessionViewRef.value;
  if (!view) {
    el.scrollTop = saved;
    return;
  }
  let guard = 0;
  while (view.hasHiddenPrefix() && el.scrollHeight - el.clientHeight < saved && guard < 512) {
    const before = el.scrollHeight;
    view.revealOlderWindow();
    await nextTick();
    el.scrollTop = el.scrollHeight - before + el.scrollTop;
    guard += 1;
  }
  // 展开到足够高度后，剩余偏差在最后一个窗口内按绝对位置收口（近似恢复）。
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  el.scrollTop = Math.min(saved, maxScroll);
}

/** 把 PlanCard 滚到可见（卡片在 session-content 内，随内容滚动）。 */
function scrollPlanCardIntoView(): void {
  const el = planCardRoot.value;
  if (!el || typeof el.scrollIntoView !== "function") return;
  el.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/** 状态 pill 点击（plan 活跃时可点）：展开计划卡并滚到可见。 */
function onStatusPillClick(): void {
  if (soloPlanPhase.value == null) return;
  planStore.setCardExpanded(true);
  void nextTick(() => scrollPlanCardIntoView());
}

// Session ops
async function setExecutionMode(mode: ExecutionMode): Promise<void> {
  if (isSwitchingExecutionMode.value) return;
  if (executionMode.value === mode) {
    showExecutionModeMenu.value = false;
    return;
  }
  isSwitchingExecutionMode.value = true;
  try {
    await rpc.setPiSetting("executionMode", mode);
    await rpc.refreshState();
  } catch (err) {
    console.error("[CenterPanel] Failed to toggle execution mode:", err);
  } finally {
    isSwitchingExecutionMode.value = false;
    showExecutionModeMenu.value = false;
  }
}

async function setWorkspaceMode(mode: WorkspaceMode): Promise<void> {
  const nextTeamMode = mode === "team";
  if (teamStore.teamMode === nextTeamMode || teamStore.isLoading) return;

  // Switching Team -> Solo disbands the running team and interrupts live
  // worker work (only the on-disk snapshot survives). The dashboard's
  // explicit "Stop Team" requires confirmation; the topbar toggle should not
  // silently do the same. Confirm before disbanding an active team.
  if (!nextTeamMode && teamStore.isTeamActive) {
    showSwitchToSoloConfirmDialog.value = true;
    return;
  }

  const ok = await teamStore.toggleTeamMode(projectStore.currentProject ?? undefined);
  if (!ok) {
    // toggleTeamMode returns false on failure (it does not throw) and records
    // the cause in teamStore.lastError. TeamDashboard renders lastError, but
    // it is not mounted while still in solo mode, so surface the failure here
    // instead of leaving the button looking non-functional.
    alert(`启动团队失败：${teamStore.lastError || "未知错误"}`);
  }
}

async function confirmSwitchToSolo(): Promise<void> {
  showSwitchToSoloConfirmDialog.value = false;
  const ok = await teamStore.toggleTeamMode(projectStore.currentProject ?? undefined);
  if (!ok) {
    alert(`切换到单人模式失败：${teamStore.lastError || "未知错误"}`);
  }
}

// ==========================================================================
// 移交（§4.15 / H15）：绑定一个具体交付物版本，切前台到 solo 后交出
// ==========================================================================

/** 可移交的交付物版本：整理完成（ready）的最新一版；drafting 不交。 */
function resolveHandoffVersion(): DeliverableVersion | null {
  return teamStore.deliverables.find((version) => version.status === "ready") ?? null;
}

const handoffBusy = ref(false);

/**
 * 等待单人运行环境就绪。切前台后 single 可能仍在启动（WSL 还要预热），
 * 就绪前的 newSession / enter_planning 会打到空的运行环境上。
 */
async function waitForSingleReady(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (soloRpc.isConnected.value) return true;
    const status = soloRpc.piStatus.value;
    if (status === "error" || status === "stopped") return false;
    await new Promise((resolve) => window.setTimeout(resolve, 100));
  }
  return soloRpc.isConnected.value;
}

/** 切前台到单人。团队运行环境停下，圆桌记录/未决项/交付物都留在盘上。 */
async function leaveTeamMode(): Promise<boolean> {
  const location = projectStore.currentProject;
  if (!location) {
    alert("移交前需要先打开项目目录");
    return false;
  }
  const switched = await teamStore.toggleTeamMode(location);
  if (!switched) {
    alert(`切换到单人模式失败：${teamStore.lastError || "未知错误"}`);
    return false;
  }
  if (!(await waitForSingleReady())) {
    alert("单人运行环境未就绪，移交已中止。");
    return false;
  }
  return true;
}

/**
 * 移交一版交付物（FR-12 / H15）：只走既有出口，绑定一版具体交付物。
 * solo → 新建单人会话，把该版 Markdown 当第一条用户消息；
 * plan → 既有 enter_planning，字段名是 `requestText`。
 * PlanController / AgentTask 不变。
 */
async function runHandoff(target: "solo" | "plan"): Promise<void> {
  if (handoffBusy.value) return;
  const version = resolveHandoffVersion();
  if (version === null) {
    alert("还没有可移交的交付物版本：先「整理」出一版（整理完成后才可移交）。");
    return;
  }
  handoffBusy.value = true;
  try {
    const payload = await teamStore.buildHandoff(version.id, target);
    if (payload === null) {
      alert(`生成移交失败：${teamStore.lastError || "未知错误"}`);
      return;
    }
    const text = payload.text;
    if (!(await leaveTeamMode())) return;

    if (target === "plan") {
      const result = await planStore.enterPlanning({ requestText: text, source: "configured" });
      if (!result.success) {
        alert(`进入规划失败：${result.error || "未知错误"}`);
      }
      return;
    }

    const created = await soloRpc.newSession();
    if (!created || created.cancelled) {
      alert(`新建单人会话失败：${soloRpc.lastError.value || "未知错误"}`);
      return;
    }
    sessionStore.clearSession();
    // 新会话文件不在上一次 listSessions 的结果里：先列表再定位当前会话。
    await projectStore.listSessions();
    projectStore.syncCurrentSession(
      soloRpc.sessionState.value?.sessionFile,
      soloRpc.sessionState.value?.sessionId,
    );
    const blockId = sessionStore.appendOptimisticUserMessage(text);
    try {
      await soloRpc.sendCommandAsync({ type: "prompt", message: text });
    } catch (err) {
      sessionStore.failOptimisticUserMessage(blockId, sendErrorMessage(err));
      alert(`移交消息发送失败：${sendErrorMessage(err)}`);
    }
  } finally {
    handoffBusy.value = false;
  }
}

async function exportHtml(): Promise<void> {
  try {
    const result = await rpc.exportHtml();
    if (result) alert(`会话已导出到：${result}`);
  } catch (err) {
    console.error("[CenterPanel] Export HTML failed:", err);
  }
}

async function exportJsonl(): Promise<void> {
  try {
    const result = await rpc.exportJsonl();
    if (result) alert(`会话已导出到：${result}`);
  } catch (err) {
    console.error("[CenterPanel] Export JSONL failed:", err);
  }
}

async function handleFork(entryId: string, label?: string): Promise<void> {
  const mode = teamStore.teamMode;
  try {
    const result = await rpc.forkSession(entryId, "before", label);
    // forkSession returns null on failure (it does not throw) and records the
    // cause in rpc.lastError. Without this check a failed fork would silently
    // close the dialog, clear the session display, and reload the unchanged
    // current session, leaving the user with no actionable feedback. Keep the
    // dialog open and surface the error so the user can retry or cancel.
    if (!result) {
      alert(`创建分支失败：${rpc.lastError.value || "未知错误"}`);
      return;
    }
    if (result.cancelled) return;
    if (teamStore.teamMode !== mode) return;
    showForkDialog.value = false;
    sessionStore.clearSession();
    await rpc.getMessages().then((msgs: unknown) => {
      if (Array.isArray(msgs)) {
        sessionStore.loadMessages(msgs as Array<{ role: string; content: unknown }>);
      }
    });
    await rpc.refreshState();
    if (mode) {
      await projectStore.listTeamLeaderSessions();
      projectStore.syncCurrentTeamSession(
        rpc.sessionState.value?.sessionFile,
        rpc.sessionState.value?.sessionId,
      );
    } else {
      await projectStore.listSessions();
      projectStore.syncCurrentSession(
        rpc.sessionState.value?.sessionFile,
        rpc.sessionState.value?.sessionId
      );
    }
  } catch (err) {
    console.error("[CenterPanel] Fork failed:", err);
  }
}

// Composer methods
// v-model 负责把输入同步进 inputText；本函数只做斜杠命令面板探测与高度自适应。
function handleInput(e: Event): void {
  const target = e.target as HTMLTextAreaElement;
  void nextTick(autoResize);

  const cursorPos = target.selectionStart;
  const textBeforeCursor = target.value.slice(0, cursorPos);
  const lastSlashIndex = textBeforeCursor.lastIndexOf("/");

  if (lastSlashIndex !== -1) {
    const charBefore = textBeforeCursor[lastSlashIndex - 1];
    if (lastSlashIndex === 0 || charBefore === " " || charBefore === "\n") {
      const query = textBeforeCursor.slice(lastSlashIndex + 1);
      if (query.length <= 20 && !query.includes(" ")) {
        searchQuery.value = query;
        showCommandPalette.value = true;
      } else {
        showCommandPalette.value = false;
      }
    } else {
      showCommandPalette.value = false;
    }
  } else {
    showCommandPalette.value = false;
  }
}

function handleKeydown(e: KeyboardEvent): void {
  // IME 组合中的 Enter 是确认候选词，不是发送。
  if (e.isComposing) return;
  if (e.key === "Enter" && !e.shiftKey) {
    if (showCommandPalette.value) return;
    e.preventDefault();
    sendMessage();
  }
}

function fileNameFromPath(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

function addAttachmentPaths(paths: string[]): void {
  const existing = new Set(attachments.value.map((file) => file.path));
  const next = [...attachments.value];

  for (const path of paths) {
    const trimmed = path.trim();
    if (!trimmed || existing.has(trimmed)) continue;
    next.push({ path: trimmed, name: fileNameFromPath(trimmed) });
    existing.add(trimmed);
  }

  attachments.value = next;
}

function removeAttachment(path: string): void {
  attachments.value = attachments.value.filter((file) => file.path !== path);
}

async function pickFiles(): Promise<void> {
  try {
    const paths = await window.pixApi.selectChatFiles();
    if (paths.length > 0) {
      addAttachmentPaths(paths);
      textareaRef.value?.focus();
      return;
    }
    // Browser fallback: <input type=file> + upload to backend.
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.onchange = () => {
      void (async () => {
        const files = Array.from(input.files ?? []);
        const uploaded: string[] = [];
        const upload = (window.pixApi as { uploadAttachment?: (f: File) => Promise<string> }).uploadAttachment;
        for (const file of files) {
          if (file.type.startsWith("image/")) {
            await addImageFiles([file]);
            continue;
          }
          if (upload) {
            try {
              uploaded.push(await upload(file));
            } catch (err) {
              console.error("[CenterPanel] upload failed", err);
            }
          }
        }
        if (uploaded.length > 0) addAttachmentPaths(uploaded);
        textareaRef.value?.focus();
      })();
    };
    input.click();
  } catch (err) {
    console.error("[CenterPanel] Select files failed:", err);
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Remove data:image/xxx;base64, prefix
      const base64 = result.split(",")[1] || "";
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function addImageFiles(files: File[]): Promise<void> {
  const existing = new Set(attachments.value.map((file) => file.path));
  const next = [...attachments.value];

  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    const key = `clipboard-${file.name}-${file.size}-${file.lastModified}`;
    if (existing.has(key)) continue;

    try {
      const base64 = await fileToBase64(file);
      next.push({
        path: key,
        name: file.name || `image.${file.type.split("/")[1] || "png"}`,
        base64,
        mimeType: file.type,
      });
      existing.add(key);
    } catch (err) {
      console.error("[CenterPanel] Failed to convert image to base64:", err);
    }
  }

  attachments.value = next;
}

function hasDraggedFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

function handleDragEnter(e: DragEvent): void {
  if (!hasDraggedFiles(e)) return;
  e.preventDefault();
  isDraggingFiles.value = true;
}

function handleDragOver(e: DragEvent): void {
  if (!hasDraggedFiles(e)) return;
  e.preventDefault();
  isDraggingFiles.value = true;
}

function handleDragLeave(e: DragEvent): void {
  const target = e.currentTarget as HTMLElement | null;
  const related = e.relatedTarget as Node | null;
  if (!target || !related || !target.contains(related)) {
    isDraggingFiles.value = false;
  }
}

function handleDrop(e: DragEvent): void {
  if (!hasDraggedFiles(e)) return;
  e.preventDefault();
  isDraggingFiles.value = false;

  const files = Array.from(e.dataTransfer?.files ?? []);
  const imageFiles = files.filter((file) => file.type.startsWith("image/"));
  const nonImageFiles = files.filter((file) => !file.type.startsWith("image/"));

  // Handle non-image files: upload to backend (web) or use desktop paths.
  if (nonImageFiles.length > 0) {
    void (async () => {
      const paths: string[] = [];
      for (const file of nonImageFiles) {
        const direct = window.pixApi.getPathForFile(file);
        if (direct) {
          paths.push(direct);
          continue;
        }
        const upload = (window.pixApi as { uploadAttachment?: (f: File) => Promise<string> }).uploadAttachment;
        if (upload) {
          try {
            paths.push(await upload(file));
          } catch (err) {
            console.error("[CenterPanel] upload failed", err);
          }
        }
      }
      if (paths.length > 0) addAttachmentPaths(paths);
    })();
  }

  // Handle image files via base64
  if (imageFiles.length > 0) {
    void addImageFiles(imageFiles);
  }
}

function handlePaste(e: ClipboardEvent): void {
  const items = Array.from(e.clipboardData?.items ?? []);
  const imageItems = items.filter((item) => item.type.startsWith("image/"));

  if (imageItems.length === 0) return;

  e.preventDefault();

  const files: File[] = [];
  for (const item of imageItems) {
    const file = item.getAsFile();
    if (file) files.push(file);
  }

  if (files.length > 0) {
    void addImageFiles(files);
  }
}

function sendErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sendMessage(): Promise<void> {
  const text = inputText.value.trim();
  if (!text && attachments.value.length === 0) return;
  if (!canSend.value) return;

  // /btw 侧问拦截（仅 solo 模式，大小写敏感；团队模式下按普通文本走既有路径）：
  // 命中则清空输入框与附件，不进入主消息通道（不 appendOptimisticUserMessage、
  // 不发送 prompt）。
  if (!teamStore.teamMode && /^\/btw(\s|$)/.test(text)) {
    composerStore.clearDraft();
    if (textareaRef.value) {
      textareaRef.value.style.height = "auto";
    }
    const question = text.replace(/^\/btw\s*/, "");
    // 统一校验口径（trim 后按码点计数），与主进程守卫一致；错误文案即时提示（PRD §5.2）。
    const validationError = btwValidateQuestion(question);
    if (validationError !== null) {
      btw.showUsage(validationError);
    } else {
      btw.ask(question);
    }
    return;
  }

  // 正常主消息路径：销毁侧问卡片并中止在途侧问（PRD：发送下一条主消息时销毁）。
  btw.destroy();

  isSending.value = true;
  const originalText = text;
  const originalAttachments = [...attachments.value];

  // Separate file paths and clipboard images
  const filePaths: string[] = [];
  const clipboardImages: Array<{ mimeType: string; base64: string }> = [];

  for (const attachment of attachments.value) {
    if (attachment.base64 && attachment.mimeType) {
      clipboardImages.push({ mimeType: attachment.mimeType, base64: attachment.base64 });
    } else {
      filePaths.push(attachment.path);
    }
  }

  // Clear the live draft (and its slot) immediately while the request is sent.
  composerStore.clearDraft();
  if (textareaRef.value) {
    textareaRef.value.style.height = "auto";
  }

  const allFilePaths = filePaths.length > 0 ? filePaths : undefined;
  const allImages = clipboardImages.length > 0 ? clipboardImages : undefined;

  let optimisticBlockId: string | null = null;
  try {
    optimisticBlockId = sessionStore.appendOptimisticUserMessage(text, filePaths, clipboardImages);
    // Armed solo submit with an empty requestText (attachment-only) must NOT
    // enter planning: the controller rejects empty_request, so it falls back
    // to the ordinary prompt path (§4.9: first armed submit requires
    // non-empty requestText). `text` is the pre-clear trimmed input.
    if (shouldEnterPlanning.value && text !== "") {
      // Armed solo submit: one enter_planning carrying text + attachments;
      // main writes the single user message for the planning turn (§5.1).
      const result = await planStore.enterPlanning({
        requestText: text,
        filePaths: allFilePaths,
        images: allImages,
        source: "configured",
      });
      if (!result.success) {
        throw new Error(result.error || "进入规划失败");
      }
    } else {
      const commandType = isStreaming.value ? "steer" : isCompacting.value ? "follow_up" : "prompt";
      void rpc.sendCommandAsync({ type: commandType, message: text, filePaths: allFilePaths, images: allImages }).catch((error) => {
        sessionStore.failOptimisticUserMessage(optimisticBlockId, sendErrorMessage(error));
      });
    }
  } catch (error) {
    // enter_planning failed: restore the composer and keep armed; the
    // optimistic block is marked failed so no duplicate user message forms.
    sessionStore.failOptimisticUserMessage(optimisticBlockId, sendErrorMessage(error));
    inputText.value = originalText;
    attachments.value = originalAttachments;
    void nextTick(autoResize);
  } finally {
    isSending.value = false;
  }
}

async function stopAgent(): Promise<void> {
  await rpc.abort();
}

function onCommandSelected(commandName: string): void {
  if (textareaRef.value) {
    const cursorPos = textareaRef.value.selectionStart;
    const textBeforeCursor = inputText.value.slice(0, cursorPos);
    const lastSlashIndex = textBeforeCursor.lastIndexOf("/");
    if (lastSlashIndex !== -1) {
      const before = inputText.value.slice(0, lastSlashIndex);
      const after = inputText.value.slice(cursorPos);
      inputText.value = before + "/" + commandName + " " + after;
    }
  }
  showCommandPalette.value = false;
  textareaRef.value?.focus();
}

/** 侧问卡片经 Esc/× 关闭（BtwCard emit closed）后归还焦点给主输入框（PRD §5.3）。 */
function onBtwCardClosed(): void {
  textareaRef.value?.focus();
}

function autoResize(): void {
  if (textareaRef.value) {
    textareaRef.value.style.height = "auto";
    textareaRef.value.style.height = Math.min(textareaRef.value.scrollHeight, 200) + "px";
  }
}

// New-session onboarding (solo composer only — the team surface has its own
// composer and its own empty state inside the roundtable).
const onboardingHints = [
  { icon: "mdi-code-braces", label: "开发功能", prompt: "实现一个范围明确的功能，并通过测试进行验证。" },
  { icon: "mdi-bug-outline", label: "修复问题", prompt: "查明这个问题的原因，完成修复并说明改动。" },
  { icon: "mdi-file-tree-outline", label: "了解项目", prompt: "阅读项目结构并概述主要架构。" },
  { icon: "mdi-test-tube", label: "补充测试", prompt: "为当前改动新增或完善测试。" },
];

function sendQuickStart(prompt: string): void {
  inputText.value = prompt;
  void sendMessage();
}

</script>

<template>
  <div class="center-panel" @keydown="handleSelectorKey">
    <!-- TopBar -->
    <WindowTitlebar class="center-topbar" :reserve-window-controls="reserveWindowControls">
      <div class="topbar-left">
        <button class="panel-toggle" aria-label="切换会话列表" :aria-expanded="leftOpen" @click="emit('toggle-left')"><v-icon icon="mdi-dock-left" size="18" /></button>
        <span class="topbar-brand">{{ teamStore.teamMode ? "圆桌讨论" : "Agent 对话" }}</span>
        <template v-if="projectName">
          <span class="topbar-sep">&rsaquo;</span>
          <span class="topbar-path">{{ projectName }}</span>
        </template>
        <span v-if="environmentLabel" class="topbar-env-badge" :title="environmentLabel">{{ environmentLabel }}</span>
        <template v-if="sessionName">
          <span class="topbar-sep">&rsaquo;</span>
          <span class="topbar-path">{{ sessionName }}</span>
        </template>
        <span
          class="status-pill"
          :class="[statusClass, { 'status-pill-plan': soloPlanPhase != null }]"
          :title="soloPlanPhase != null ? '查看计划' : undefined"
          @click="onStatusPillClick"
        >
          <span class="status-dot"></span>
          {{ statusText }}
        </span>
      </div>


      <div class="topbar-right">
        <!-- 移交：绑定最新一版可移交交付物，切前台到 solo 后交出（FR-12 / H15）。 -->
        <v-menu v-if="teamStore.teamMode" location="bottom end">
          <template #activator="{ props: menuProps }">
            <button
              class="topbar-action handoff-action"
              type="button"
              :disabled="handoffBusy"
              title="把交付物交给单人会话或规划（绑定一版具体交付物）"
              v-bind="menuProps"
            >
              <v-icon icon="mdi-export-variant" size="13" />
              <span>{{ handoffBusy ? "移交中..." : "移交" }}</span>
            </button>
          </template>
          <v-list density="compact">
            <v-list-item title="新建单人会话" subtitle="把交付物作为第一条消息" @click="runHandoff('solo')" />
            <v-list-item title="进入规划" subtitle="作为规划请求文本" @click="runHandoff('plan')" />
          </v-list>
        </v-menu>
        <div v-if="canUseTeamMode" class="workspace-mode-toggle" role="group" aria-label="工作区模式">
          <button
            class="workspace-mode-option"
            :class="{ active: !teamStore.teamMode }"
            type="button"
            title="单人工作区"
            :disabled="teamStore.isLoading"
            @click="setWorkspaceMode('solo')"
          >
            <v-icon icon="mdi-account-outline" size="14" />
            <span>单人</span>
          </button>
          <button
            class="workspace-mode-option"
            :class="{ active: teamStore.teamMode }"
            type="button"
            title="团队工作区"
            :disabled="teamStore.isLoading"
            @click="setWorkspaceMode('team')"
          >
            <v-icon icon="mdi-account-group-outline" size="14" />
            <span>团队</span>
            <span v-if="teamStore.pendingProtocolCount > 0" class="team-tab-badge">
              {{ teamStore.pendingProtocolCount }}
            </span>
          </button>
        </div>
        <v-menu v-model="showExecutionModeMenu" location="bottom end" :close-on-content-click="false">
          <template #activator="{ props: menuProps }">
            <button
              class="execution-mode-select"
              :class="executionMode"
              type="button"
              :title="currentExecutionMode.description"
              :aria-label="`执行模式：${currentExecutionMode.label}`"
              :disabled="isSwitchingExecutionMode"
              v-bind="menuProps"
            >
              <v-icon :icon="currentExecutionMode.icon" size="14" />
              <span>{{ currentExecutionMode.label }}</span>
              <v-icon icon="mdi-chevron-down" size="13" />
            </button>
          </template>
          <div class="execution-mode-menu">
            <button
              v-for="mode in executionModes"
              :key="mode.value"
              class="execution-mode-option"
              :class="{ active: executionMode === mode.value }"
              type="button"
              @click="setExecutionMode(mode.value)"
            >
              <span class="mode-option-icon" :class="mode.value">
                <v-icon :icon="mode.icon" size="16" />
              </span>
              <span class="mode-option-text">
                <span class="mode-option-label">{{ mode.label }}</span>
                <span class="mode-option-desc">{{ mode.description }}</span>
              </span>
              <v-icon v-if="executionMode === mode.value" icon="mdi-check" size="15" />
            </button>
          </div>
        </v-menu>
        <button class="panel-toggle" aria-label="切换上下文面板" :aria-expanded="rightOpen" @click="emit('toggle-right')"><v-icon icon="mdi-dock-right" size="18" /></button>
      </div>
    </WindowTitlebar>

      <nav class="workspace-toolbar" aria-label="会话视图">
        <button
          class="view-tab"
          :class="{ active: !agentTaskStore.centerOpen && sessionViewMode === 'session' }"
          @click="switchSessionView('session')"
        >会话</button>
        <button
          class="view-tab"
          :class="{ active: !agentTaskStore.centerOpen && sessionViewMode === 'tree' }"
          @click="switchSessionView('tree')"
        >分支树</button>
        <button
          class="view-tab"
          :class="{ active: agentTaskStore.centerOpen }"
          @click="agentTaskStore.openTaskCenter()"
        >任务</button>
        <button class="topbar-action create-branch-action" @click="showForkDialog = true">创建分支</button>
        <!-- 导出走 host 会话（solo）；圆桌的记录导出在交付物面板里。 -->
        <v-menu v-if="!teamStore.teamMode" v-model="showExportMenu" :close-on-content-click="true" location="bottom end">
          <template #activator="{ props: menuProps }">
            <button class="topbar-action" v-bind="menuProps">导出</button>
          </template>
          <v-list density="compact">
            <v-list-item @click="exportHtml(); showExportMenu = false" title="导出为 HTML" />
            <v-list-item @click="exportJsonl(); showExportMenu = false" title="导出为 JSONL" />
          </v-list>
        </v-menu>
      </nav>

    <!-- 任务中心:顶层渲染于 team/solo 两分支之上(假设 6:team 模式同样生效);
         打开前记住会话视图模式,关闭后回打开前视图(假设 5 期间隐藏 composer 与
         会话区,计划卡随 session-pane 一并隐藏)。 -->
    <TaskCenterView v-if="agentTaskStore.centerOpen" :session-names="agentTaskSessionNames" />

    <!-- Team mode: the roundtable itself is the main surface (seat strip +
         timeline + attention + composer). There is no leader conversation pane
         and no SessionView here — the host runtime is not a discussion
         participant. -->
    <template v-else-if="teamStore.teamMode">
      <!-- Sticky seat strip -->
      <WorkerStatusBar />

      <div class="team-middle">
        <TeamDashboard v-if="sessionViewMode === 'session'" />
        <!-- The host runtime session is not the discussion tree; SessionTreeView
             renders that notice for itself in team mode. -->
        <SessionTreeView v-else />
      </div>
    </template>

    <!-- Session content (normal mode) -->
    <template v-else>
      <div class="session-pane">
        <div class="session-content" ref="contentArea" @scroll="handleContentScroll">
          <div class="conversation-inner" :class="{ 'conversation-empty': isEmptySession && sessionViewMode === 'session', 'conversation-tree': sessionViewMode === 'tree' }">
          <header v-if="!isEmptySession && sessionViewMode === 'session'" class="conversation-heading">
            <h1>{{ sessionName }}</h1>
            <span>{{ projectName }} · {{ modelOnlyDisplay }}</span>
          </header>
          <div v-if="isEmptySession && sessionViewMode === 'session'" class="empty-state">
            <div class="empty-orbit" aria-hidden="true">
              <span class="empty-planet"></span>
              <span class="empty-ring"></span>
              <span class="empty-star empty-star-a"></span>
              <span class="empty-star empty-star-b"></span>
            </div>
            <p class="empty-title">新会话</p>
            <p class="empty-hint">在下方描述任务即可开始使用 Pi。</p>
            <v-switch
              v-if="showAcpToggle"
              :model-value="acpEnabled"
              :disabled="acpLocked"
              :readonly="acpLocked"
              data-test="acp-session-toggle"
              hide-details
              density="compact"
              color="primary"
              class="empty-acp-toggle"
              label="主动压缩"
              @update:model-value="onAcpToggle"
            />
          </div>

          <SessionView v-if="sessionViewMode === 'session'" ref="sessionViewRef" :blocks="sessionStore.displayBlocks.value" :active-retry-block-id="activeRetryBlockId" windowed @retry="retryLastTurn" @cancel="cancelRetry" />
          <SessionTreeView v-else />
          </div>
          <!-- PlanCard 随内容滚动（Stage A）：session-content 内、SessionView 之后，
               不再是消息区与 composer 之间的固定夹层。控制器初始快照的 phase
               "cancelled" 且无 plan 是未进入过规划的哨兵，仅该情况隐藏；真正
               取消过的计划仍渲染。任务中心打开时整个 session-pane 不渲染（假设 5）。 -->
          <div
            v-if="!agentTaskStore.centerOpen && soloPlanPhase != null && !(soloPlanPhase === 'cancelled' && soloPlan == null)"
            ref="planCardRoot"
            class="session-plan-card"
          >
            <PlanCard />
          </div>
        </div>
        <!-- 浮动导航（TeamTimeline 同款 absolute 定位）：距顶/距底超过阈值时出现。 -->
        <button
          v-if="sessionViewMode === 'session' && !isNearTop"
          type="button"
          class="scroll-float-btn scroll-float-top"
          title="回到顶部"
          aria-label="回到顶部"
          @click="jumpToTop"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>
        </button>
        <button
          v-if="sessionViewMode === 'session' && !isNearBottom"
          type="button"
          class="scroll-float-btn scroll-float-bottom"
          title="回到底部"
          aria-label="回到底部"
          @click="jumpToBottom"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
        </button>
      </div>
    </template>

    <!-- Composer 容器在 solo 常驻（与 TaskCenterView 同级的持久层）：
         输入区只在任务中心关闭时渲染（任务中心为完整中心视图），但容器
         保持挂载，让电脑操控活动条（唯一 UI 停止入口）在任务中心
         打开时仍可见可用。团队模式的输入是圆桌的 RoundtableComposer，它走
         TeamCommand，绝不经过 host 会话的 prompt。 -->
    <div v-if="!teamStore.teamMode" class="center-composer" :class="{ 'requests-only': agentTaskStore.centerOpen }">
      <TeamProtocolPanel v-if="teamStore.pendingProtocolCount > 0" />
      <!-- 电脑操控活动条：composer 上方，
           会话开启且持有租约/有活动时自显示（可见性在组件内判定，
           非活动时渲染为空，故容器常驻不产生视觉占位）。 -->
      <ComputerUseActivityBar />
      <div
        v-if="!agentTaskStore.centerOpen"
        class="composer-inner"
        :class="{ 'dragging-files': isDraggingFiles }"
        @dragenter="handleDragEnter"
        @dragover="handleDragOver"
        @dragleave="handleDragLeave"
        @drop="handleDrop"
      >
        <!-- 后台任务提示条（R4c）：solo 空闲 + 当前会话有活跃后台任务时显示，点击打开任务中心 -->
        <button
          v-if="backgroundTaskCount > 0"
          type="button"
          class="bg-task-strip"
          data-test="bg-task-strip"
          @click="agentTaskStore.openTaskCenter()"
        >
          {{ backgroundTaskCount }} 个后台任务运行中 · 查看
        </button>

        <CommandPalette
          v-if="showCommandPalette"
          :search="searchQuery"
          :commands="paletteCommands"
          @select="onCommandSelected"
          @close="showCommandPalette = false"
        />

        <!-- 侧问卡片：绝对定位于 composer 上方，仅卡片激活时渲染；关闭（Esc/×）后归还焦点给主输入框 -->
        <BtwCard v-if="btw.card.value.kind !== 'idle'" @closed="onBtwCardClosed" />

        <!-- Clarification section: summary chips + current question card -->
        <div v-if="pendingUserInput" class="clarification-section">
          <div v-if="answeredSummary.some(s => s.checked)" class="clarification-chips">
            <ClarificationChip
              v-for="item in answeredSummary.filter(s => s.checked)"
              :key="item.field"
              :field="item.field"
              :value="item.value"
              @edit="emit('jumpToQuestion', item.index)"
            />
          </div>
          <ClarificationCard
            v-if="currentQuestion"
            :question="currentQuestion"
            :question-index="currentQuestionIndex + 1"
            :total-questions="totalQuestions"
            :answer="currentAnswer"
            @update:answer="emit('update:currentAnswer', $event)"
            @next="emit('advanceQuestion')"
            @cancel="emit('cancelClarification')"
          />
        </div>

        <!-- New-session onboarding hints -->
        <div
          v-if="!pendingUserInput && isEmptySession && !isStreaming"
          class="onboarding-hints"
        >
          <span class="onboarding-label">从常见任务开始：</span>
          <div class="onboarding-chips">
            <button
              v-for="hint in onboardingHints"
              :key="hint.label"
              type="button"
              class="onboarding-chip"
              @click="sendQuickStart(hint.prompt)"
            >
              <v-icon :icon="hint.icon" size="16" />
              <span>{{ hint.label }}</span>
            </button>
          </div>
        </div>

        <div v-if="attachments.length > 0" class="attachment-list">
          <span
            v-for="file in attachments"
            :key="file.path"
            class="attachment-chip"
            :title="file.path"
          >
            <span class="attachment-icon">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
            </span>
            <span class="attachment-name">{{ file.name }}</span>
            <button class="attachment-remove" @click="removeAttachment(file.path)" title="移除附件" aria-label="移除附件">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </span>
        </div>

        <div v-if="!pendingUserInput" class="composer-topline">{{ isBusy ? statusText : "描述任务" }}</div>
        <textarea
          v-if="!pendingUserInput"
          ref="textareaRef"
          v-model="inputText"
          class="composer-textarea"
          aria-label="输入任务"
          :placeholder="composerPlaceholder"
          @input="handleInput"
          @keydown="handleKeydown"
          @paste="handlePaste"
          rows="2"
          spellcheck="true"
        ></textarea>

        <div v-if="!pendingUserInput" class="composer-controls">
          <div class="composer-left">
            <PlanModeToggle
              v-if="!pendingUserInput && !teamStore.teamMode"
              class="plan-toggle-in-composer"
              :armed="planArmed"
              :disabled="planToggleDisabled"
              :disable-reason="planToggleDisableReason"
              @update:armed="planArmed = $event"
            />
            <ComputerUseToggle />
            <button
              class="composer-icon-btn"
              @click="pickFiles"
              title="添加附件"
              aria-label="添加附件"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
            </button>
            <span ref="modelSelectorAnchor" class="selector-anchor">
              <button
                class="model-btn"
                :title="modelOnlyDisplay"
                :aria-expanded="showModelSelector"
                aria-haspopup="dialog"
                @click="showModelSelector = !showModelSelector; showThinkingSelector = false"
              >
                <span>{{ modelOnlyDisplay }}</span>
                <span class="model-btn-chevron">&#9660;</span>
              </button>
              <ModelSelector v-if="showModelSelector" @close="showModelSelector = false" />
            </span>
            <span ref="thinkingSelectorAnchor" class="selector-anchor">
              <button
                class="thinking-btn"
                :title="thinkingButtonDisplay"
                :aria-expanded="showThinkingSelector"
                aria-haspopup="dialog"
                :disabled="thinkingButtonDisabled"
                @click="showThinkingSelector = !showThinkingSelector; showModelSelector = false"
              >
                <v-icon icon="mdi-brain" size="14" />
                <span>{{ cleanThinkingDisplay }}</span>
                <span class="model-btn-chevron">&#9660;</span>
              </button>
              <ThinkingSelector v-if="showThinkingSelector" @close="showThinkingSelector = false" />
            </span>
            <span
              v-if="eyeIndicatorVisible"
              class="eye-indicator"
              :class="{ active: eyeIndicatorActive, inactive: !eyeIndicatorActive }"
              :title="eyeIndicatorTitle"
            >
              <v-icon :icon="eyeIndicatorActive ? 'mdi-eye-outline' : 'mdi-eye-off-outline'" size="14" />
            </span>
          </div>
          <div class="composer-right">
            <button class="composer-icon-btn" aria-label="使用斜杠命令" title="使用斜杠命令" @click="showCommandPalette = !showCommandPalette; searchQuery = ''; textareaRef?.focus()">/</button>
            <button
              v-if="isBusy"
              class="composer-action-btn primary-action"
              type="button"
              :disabled="!canSend"
              :title="isCompacting ? '排队到压缩完成后发送' : '发送引导消息'"
              :aria-label="isCompacting ? '排队到压缩完成后发送' : '发送引导消息'"
              @click="sendMessage"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M22 2 11 13" />
                <path d="m22 2-7 20-4-9-9-4Z" />
              </svg>
            </button>
            <button
              v-if="isBusy"
              class="composer-action-btn stop-action"
              :class="{ stopping: stopPending }"
              type="button"
              :title="stopPending ? '正在停止...' : isCompacting ? '取消压缩' : '停止'"
              :aria-label="stopPending ? '正在停止...' : isCompacting ? '取消压缩' : '停止'"
              @click="stopAgent"
            >
              <span v-if="stopPending" class="stop-spinner" aria-hidden="true"></span>
              <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
            <button
              v-else
              class="composer-action-btn primary-action"
              type="button"
              :disabled="!canSend"
              title="发送"
              aria-label="发送"
              @click="sendMessage"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M22 2 11 13" />
                <path d="m22 2-7 20-4-9-9-4Z" />
              </svg>
            </button>
          </div>
        </div>
      </div>
      <p v-if="!agentTaskStore.centerOpen && !pendingUserInput" class="composer-help">Enter 发送 · Shift + Enter 换行</p>
    </div>

    <ForkDialog v-if="showForkDialog" @close="showForkDialog = false" @fork="handleFork" />

    <v-dialog v-model="showSwitchToSoloConfirmDialog" max-width="400">
      <v-card class="confirm-dialog-card">
        <div class="confirm-dialog-title">切换到单人模式</div>
        <div class="confirm-dialog-text">
          切换后团队运行环境会停下（<strong>{{ teamStore.teamName || "当前圆桌" }}</strong> 这一场不会解散）：时间线、未决项与交付物都保留在盘上，随时可以回到团队继续。确定继续？
        </div>
        <v-card-actions class="confirm-dialog-actions">
          <v-spacer />
          <v-btn variant="text" @click="showSwitchToSoloConfirmDialog = false">取消</v-btn>
          <v-btn color="primary" variant="tonal" @click="confirmSwitchToSolo">切换到单人</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.panel-toggle { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 6px; flex-shrink: 0; -webkit-app-region: no-drag; }
.panel-toggle:hover { background: var(--pix-accent-light); }
.workspace-toolbar { min-height: 44px; display: flex; align-items: center; padding: 0 24px; border-bottom: 1px solid var(--pix-border-light); flex-shrink: 0; overflow-x: auto; }
.create-branch-action { margin-left: auto; }
.conversation-inner { width: 100%; min-height: 100%; max-width: var(--pix-content-max-width); margin: 0 auto; padding: 24px 28px 30px; }
.conversation-empty { display: flex; flex-direction: column; }
.conversation-tree { height: 100%; }
.conversation-heading { margin-bottom: 26px; }
.conversation-heading h1 { font-size: 22px; line-height: 1.45; font-weight: 600; overflow-wrap: anywhere; }
.conversation-heading > span { display: block; margin-top: 8px; color: var(--pix-text-muted); font-size: 12px; overflow-wrap: anywhere; }
.composer-topline { font-size: 12px; color: var(--pix-accent); }
.composer-help { margin-top: 8px; color: var(--pix-text-muted); font-size: 12px; }
.center-composer.requests-only { padding-top: 0; padding-bottom: 0; }


.center-panel {
  display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; container-type: inline-size; container-name: center-panel; background: white;
}

/* Topbar */
.center-topbar {
  --pix-titlebar-padding: 24px;
  user-select: none;
  gap: 12px;
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: var(--pix-space-sm);
  min-width: 0;
  overflow: hidden;
  flex-shrink: 1;
}

.topbar-brand {
  font-size: 14px; font-weight: 500; flex-shrink: 0;
}

.topbar-sep {
  font-size: var(--pix-text-md);
  color: #b7bdce;
  flex-shrink: 0;
  line-height: 1;
}

.topbar-path {
  font-size: var(--pix-text-sm);
  color: var(--pix-text-secondary);
  font-weight: var(--pix-weight-medium);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.topbar-env-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: var(--pix-radius-sm);
  background: var(--pix-bg-code);
  color: var(--pix-text-secondary);
  font-size: 10px;
  font-weight: var(--pix-weight-semibold);
  letter-spacing: 0;
  flex-shrink: 0;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.topbar-breadcrumb {
  display: flex;
  align-items: center;
  gap: var(--pix-space-xs);
}

/* Status pill */
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 12px;
  font-size: var(--pix-text-xs);
  font-weight: var(--pix-weight-medium);
  flex-shrink: 0;
  margin-left: var(--pix-space-sm);
}
.status-pill .status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.status-pill.status-idle {
  background: var(--pix-bg-hover);
  color: var(--pix-text-secondary);
}
.status-pill.status-idle .status-dot {
  background: var(--pix-text-secondary);
}
.status-pill.status-running {
  background: var(--pix-accent-light);
  color: var(--pix-accent);
}
.status-pill.status-running .status-dot {
  background: var(--pix-accent);
  animation: status-pulse 1.5s ease-in-out infinite;
}
.status-pill.status-compacting {
  background: var(--pix-warning-bg);
  color: var(--pix-warning);
}
.status-pill.status-compacting .status-dot {
  background: var(--pix-warning);
}

/* plan 活跃时状态 pill 可点：展开并定位计划卡 */
.status-pill.status-pill-plan {
  cursor: pointer;
}

.status-pill.status-pill-plan:hover {
  box-shadow: var(--pix-shadow-xs);
}

@keyframes status-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}


/* View mode tabs */
.view-tab {
  align-self: stretch; padding: 0 1px; margin-right: 18px; border-bottom: 2px solid transparent; font-size: 14px; color: var(--pix-text-primary); white-space: nowrap;
}

.view-tab:hover {
  background: #ffffff;
  color: var(--pix-text-primary);
}

.view-tab.active {
  color: var(--pix-accent); border-bottom-color: var(--pix-accent); font-weight: 500;
}

.team-tab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 15px;
  height: 15px;
  margin-left: 4px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--pix-error);
  color: #ffffff;
  font-size: 10px;
  font-weight: var(--pix-weight-semibold);
  line-height: 1;
  vertical-align: 1px;
}

.topbar-action {
  padding: 5px 10px;
  border-radius: var(--pix-radius-md);
  font-size: var(--pix-text-sm);
  font-family: var(--pix-font-ui);
  color: var(--pix-text-secondary);
  cursor: pointer;
  transition: background var(--pix-transition-fast), color var(--pix-transition-fast);
}

.topbar-action:hover {
  background: #ffffff;
  color: var(--pix-text-primary);
}

/* 移交：圆桌顶栏入口，与导出/创建分支同级（安静蓝反馈、无边框）。 */
.handoff-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.handoff-action:disabled {
  color: var(--pix-text-muted);
  cursor: not-allowed;
}

.handoff-action:disabled:hover {
  background: transparent;
  color: var(--pix-text-muted);
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: var(--pix-space-sm);
  flex-shrink: 0;
  margin-left: auto;
  -webkit-app-region: no-drag;
}

.workspace-mode-toggle {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--pix-border-subtle);
  border-radius: var(--pix-radius-lg);
  background: var(--pix-bg-hover);
}

.workspace-mode-option {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 28px; padding: 3px 7px; border-radius: 5px; font-size: 14px; color: var(--pix-text-primary);
}

.workspace-mode-option:hover:not(:disabled) {
  color: var(--pix-text-primary);
}

.workspace-mode-option.active {
  color: var(--pix-accent);
  background: #ffffff;
  box-shadow: var(--pix-shadow-xs);
}

.workspace-mode-option:disabled {
  opacity: 0.55;
  cursor: wait;
}

.execution-mode-select {
  display: inline-flex; align-items: center; gap: 5px; padding: 5px; border-radius: 6px; color: var(--pix-text-primary); font-size: 14px; white-space: nowrap;
}

.execution-mode-select:hover {
  background: var(--pix-accent-light);
  border-color: var(--pix-border);
  color: var(--pix-text-primary);
}

.execution-mode-select:disabled {
  opacity: 0.65;
  cursor: wait;
}

.execution-mode-select.read-only {
  color: #2563eb;
  background: #eff6ff;
  border-color: #dbeafe;
}

.execution-mode-select.approval {
  color: var(--pix-warning);
  background: var(--pix-warning-bg);
  border-color: var(--pix-warning-light);
}

.execution-mode-select.unattended {
  color: var(--pix-success);
  background: var(--pix-success-bg);
  border-color: var(--pix-success-light);
}

.execution-mode-menu {
  width: 244px;
  padding: var(--pix-space-xs);
  border: 1px solid var(--pix-border-light);
  border-radius: var(--pix-radius-xl);
  background: rgba(255, 255, 255, 0.98);
  box-shadow: var(--pix-shadow-xl);
}

.execution-mode-option {
  display: flex;
  align-items: center;
  gap: var(--pix-space-sm);
  width: 100%;
  min-height: 52px;
  padding: var(--pix-space-sm);
  border-radius: var(--pix-radius-lg);
  text-align: left;
  color: var(--pix-text-primary);
}

.execution-mode-option:hover,
.execution-mode-option.active {
  background: var(--pix-bg-hover);
}

.mode-option-icon {
  width: 30px;
  height: 30px;
  border-radius: var(--pix-radius-md);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--pix-bg-code);
  color: var(--pix-text-secondary);
}

.mode-option-icon.read-only {
  background: #eff6ff;
  color: #2563eb;
}

.mode-option-icon.approval {
  background: var(--pix-warning-bg);
  color: var(--pix-warning);
}

.mode-option-icon.unattended {
  background: var(--pix-success-bg);
  color: var(--pix-success);
}

.mode-option-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.mode-option-label {
  font-size: var(--pix-text-sm);
  font-weight: var(--pix-weight-semibold);
}

.mode-option-desc {
  font-size: var(--pix-text-xs);
  color: var(--pix-text-muted);
  line-height: 1.35;
}

/* Team mode layout: 圆桌主表面独占中心区（席位条在其上方）。 */
.team-middle {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  background: var(--pix-bg-content);
}

.team-middle > * {
  flex: 1;
  min-height: 0;
}

@media (max-width: 1100px) {
  .center-topbar {
    --pix-titlebar-padding: 14px;
  }

  .topbar-path:last-of-type {
    display: none;
  }
}

@media (max-width: 900px) {
  .topbar-left .status-pill,
  .execution-mode-select span {
    display: none;
  }

}

/* Session content */
.session-pane {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}

.session-content {
  flex: 1; min-width: 0; overflow-y: auto;
}

/* PlanCard 容器：随内容滚动，与 transcript 保持一段间距 */
.session-plan-card {
  max-width: var(--pix-content-max-width);
  padding: 0 28px 30px;
  margin: 0 auto;
}

.scroll-float-btn {
  position: absolute;
  right: var(--pix-space-lg);
  z-index: 4;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid var(--pix-border-light);
  background: var(--pix-bg-content);
  color: var(--pix-text-secondary);
  box-shadow: var(--pix-shadow-xs);
  cursor: pointer;
}

.scroll-float-btn:hover {
  border-color: var(--pix-border);
  background: var(--pix-bg-hover);
  color: var(--pix-text-primary);
}

.scroll-float-top {
  top: var(--pix-space-md);
}

.scroll-float-bottom {
  bottom: var(--pix-space-md);
}

.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 0;
  text-align: center;
  padding-bottom: 9vh;
}

.empty-orbit {
  position: relative;
  width: 92px;
  height: 78px;
  margin-bottom: var(--pix-space-lg);
}

.empty-planet {
  position: absolute;
  left: 25px;
  top: 12px;
  width: 50px;
  height: 50px;
  border-radius: 50%;
  background:
    radial-gradient(circle at 32% 26%, rgba(255, 255, 255, 0.88), transparent 28%),
    linear-gradient(145deg, #c7c0ff 0%, #7567f5 72%);
  box-shadow: 0 18px 38px rgba(98, 84, 243, 0.23);
}

.empty-ring {
  position: absolute;
  left: 12px;
  top: 22px;
  width: 78px;
  height: 34px;
  border: 4px solid rgba(188, 151, 235, 0.28);
  border-left-color: rgba(98, 84, 243, 0.72);
  border-radius: 50%;
  transform: rotate(-24deg);
}

.empty-star {
  position: absolute;
  width: 7px;
  height: 7px;
  color: var(--pix-accent-soft);
}

.empty-star::before,
.empty-star::after {
  content: "";
  position: absolute;
  background: currentColor;
  border-radius: 999px;
}

.empty-star::before {
  left: 3px;
  top: 0;
  width: 1px;
  height: 7px;
}

.empty-star::after {
  left: 0;
  top: 3px;
  width: 7px;
  height: 1px;
}

.empty-star-a {
  left: 9px;
  top: 20px;
}

.empty-star-b {
  right: 5px;
  bottom: 18px;
}

.empty-title {
  font-size: var(--pix-text-xl);
  font-weight: var(--pix-weight-semibold);
  color: var(--pix-text-primary);
  margin-bottom: var(--pix-space-xs);
}

.empty-hint {
  font-size: var(--pix-text-sm);
  color: var(--pix-text-secondary);
}

.empty-acp-toggle {
  margin-top: var(--pix-space-md);
  max-width: 220px;
}

/* Composer */
.center-composer {
  flex-shrink: 0; padding: 12px 24px 14px; width: 100%; max-width: var(--pix-content-max-width); margin: 0 auto;
}

.composer-inner {
  position: relative; display: flex; flex-direction: column; gap: 8px; background: white; border: 1px solid #dadce7; border-radius: 12px; padding: 12px 14px; box-shadow: 0 2px 10px #26213c03;
}

.composer-inner:focus-within {
  border-color: var(--pix-accent); box-shadow: 0 0 0 2px var(--pix-accent-light);
}

/* 后台任务提示条（R4c）：composer 顶部全宽细条，hover 提亮 */
.bg-task-strip {
  display: block;
  width: 100%;
  padding: 4px 10px;
  border: none;
  border-radius: var(--pix-radius-md);
  background: var(--pix-accent-light);
  color: var(--pix-accent);
  font-size: var(--pix-text-xs);
  font-family: var(--pix-font-ui);
  font-weight: var(--pix-weight-medium);
  text-align: left;
  cursor: pointer;
  transition: background var(--pix-transition-base), color var(--pix-transition-base);
}

.bg-task-strip:hover {
  background: var(--pix-accent-light-hover);
  color: var(--pix-accent);
}

.composer-inner.dragging-files {
  border-color: var(--pix-accent);
  background: var(--pix-accent-light);
}

.attachment-list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--pix-space-xs);
  padding: 0 var(--pix-space-xs);
}

.attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 220px;
  padding: 4px 6px;
  border-radius: var(--pix-radius-md);
  background: var(--pix-bg-hover);
  color: var(--pix-text-secondary);
  font-size: var(--pix-text-xs);
}

.attachment-icon {
  display: inline-flex;
  color: var(--pix-text-secondary);
  flex-shrink: 0;
}

.attachment-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.attachment-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: var(--pix-radius-xs);
  color: var(--pix-text-secondary);
  flex-shrink: 0;
}

.attachment-remove:hover {
  background: var(--pix-bg-active);
  color: var(--pix-text-primary);
}

/* Clarification section */
.clarification-section {
  display: flex;
  flex-direction: column;
  gap: var(--pix-space-sm);
  padding: 0 var(--pix-space-xs);
}

.clarification-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--pix-space-xs);
  padding-bottom: 2px;
}

/* New-session onboarding */
.onboarding-hints {
  display: flex;
  flex-direction: column;
  gap: var(--pix-space-sm);
  padding: 0 var(--pix-space-xs);
  animation: card-enter 220ms ease-out;
}

@keyframes card-enter {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

.onboarding-label {
  font-size: var(--pix-text-sm);
  color: var(--pix-text-secondary);
  font-weight: var(--pix-weight-medium);
}

.onboarding-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--pix-space-xs);
}

.onboarding-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 14px;
  border: 1px solid var(--pix-border-light);
  border-radius: 20px;
  background: var(--pix-bg-content);
  color: var(--pix-text-primary);
  font-family: var(--pix-font-ui);
  font-size: var(--pix-text-sm);
  cursor: pointer;
  transition:
    background var(--pix-transition-fast),
    border-color var(--pix-transition-fast),
    box-shadow var(--pix-transition-fast),
    transform var(--pix-transition-fast);
}

.onboarding-chip:hover {
  background: var(--pix-accent-light);
  border-color: var(--pix-accent-soft);
  box-shadow: 0 2px 8px rgba(98, 84, 243, 0.12);
  transform: translateY(-1px);
}

.hint-icon {
  font-size: var(--pix-text-base);
  line-height: 1;
}

.composer-textarea {
  width: 100%; padding: 0; border: none; font-size: 14px; line-height: 1.6; background: transparent; resize: none; min-height: 52px;
}

.composer-textarea:focus {
  outline: none;
}

.composer-textarea::placeholder {
  color: var(--pix-text-muted);
}

.composer-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--pix-space-sm);
  min-width: 0;
  padding: 0 2px;
}

.composer-left {
  display: flex; gap: 4px; position: relative; align-items: center; min-width: 0; flex: 1; flex-wrap: wrap;
}

.composer-right {
  display: flex;
  gap: var(--pix-space-xs);
  align-items: center;
  flex-shrink: 0;
}

/* Composer */
.composer-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: var(--pix-radius-md);
  color: var(--pix-text-secondary);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--pix-transition-fast), color var(--pix-transition-fast);
}

.composer-icon-btn:focus-visible {
  outline: 2px solid var(--pix-border-focus);
  outline-offset: 2px;
}

.composer-icon-btn:hover {
  background: var(--pix-accent-light);
  color: var(--pix-text-primary);
}

.selector-anchor {
  position: static;
  display: inline-flex;
  align-items: center;
  min-width: 0;
}

.plan-toggle-in-composer {
  flex-shrink: 0;
}

/* Composer */
.model-btn,
.thinking-btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 7px; min-height: 32px; max-width: 180px; color: var(--pix-text-primary); flex-shrink: 0; background: transparent; border-radius: 6px; font-size: 13px; white-space: nowrap;
}

.thinking-btn {
  max-width: 148px;
  flex-shrink: 0;
  color: var(--pix-text-secondary);
  background: transparent;
}

.thinking-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.model-btn span:first-child,
.thinking-btn span:first-of-type {
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  white-space: nowrap;
}

.model-btn:hover,
.thinking-btn:hover:not(:disabled) {
  background: var(--pix-bg-hover);
  color: var(--pix-text-primary);
}

.model-btn-chevron {
  font-size: 10px;
  color: var(--pix-text-secondary);
  transition: transform var(--pix-transition-fast);
}

.eye-indicator {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid var(--pix-border-light);
  border-radius: var(--pix-radius-md);
  background: #ffffff;
  color: var(--pix-text-muted);
  flex-shrink: 0;
}

.eye-indicator.active {
  color: #2563eb;
  background: #eff6ff;
  border-color: #dbeafe;
}

.eye-indicator.inactive {
  color: var(--pix-text-muted);
  background: var(--pix-bg-hover);
}

/* Send / Stop icon actions */
.composer-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: var(--pix-radius-lg);
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background var(--pix-transition-fast),
    box-shadow var(--pix-transition-fast),
    opacity var(--pix-transition-fast),
    transform var(--pix-transition-fast);
  border: none;
}

.composer-action-btn.primary-action {
  background: var(--pix-accent); color: white;
}

.composer-action-btn.primary-action:hover:not(:disabled) {
  background: var(--pix-accent-hover);
}

.composer-action-btn.primary-action:disabled {
  background: var(--pix-bg-hover);
  color: var(--pix-text-secondary);
  cursor: not-allowed;
  box-shadow: none;
  opacity: 0.62;
}

.composer-action-btn.stop-action {
  background: var(--pix-error-bg);
  color: var(--pix-error);
}

.composer-action-btn.stop-action:hover {
  background: var(--pix-error-light);
  transform: translateY(-1px);
}

/* 停止已发出、等待 agent_end 落地：可点击（abort 幂等），光标转忙碌态 */
.composer-action-btn.stop-action.stopping {
  cursor: progress;
}

.stop-spinner {
  width: 14px;
  height: 14px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: stop-spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes stop-spin {
  to { transform: rotate(360deg); }
}

.confirm-dialog-card {
  padding: var(--pix-space-lg);
  border-radius: var(--pix-radius-xl) !important;
}

.confirm-dialog-title {
  margin-bottom: var(--pix-space-sm);
  color: var(--pix-text-primary);
  font-size: var(--pix-text-md);
  font-weight: var(--pix-weight-semibold);
}

.confirm-dialog-text {
  color: var(--pix-text-secondary);
  font-size: var(--pix-text-sm);
  line-height: 1.5;
}

.confirm-dialog-actions {
  padding: var(--pix-space-sm) 0 0 !important;
}

@container center-panel (max-width: 720px) {
  .model-btn {
    max-width: 160px;
  }

  .thinking-btn {
    max-width: 120px;
  }
}
@container center-panel (max-width: 620px) {
  .topbar-left .topbar-sep, .topbar-left .topbar-path, .topbar-env-badge, .topbar-left .status-pill { display: none; }
  .center-topbar { --pix-titlebar-padding: 14px; gap: 8px; }
  .execution-mode-select > span { display: none; }
  .workspace-toolbar { padding: 0 16px; }
  .conversation-inner { padding: 24px 18px; }
  .center-composer { padding: 10px 14px 14px; }
  .composer-controls { align-items: flex-end; }
  .model-btn { max-width: 155px; }
}
@container center-panel (max-width: 450px) {
  .topbar-brand { display: none; }
  .topbar-right { gap: 6px; }
  .workspace-mode-option > span:not(.team-tab-badge) { display: none; }
  .workspace-mode-option { width: 28px; padding: 3px; }
  .model-btn { max-width: 125px; }
  .thinking-btn { max-width: 100px; }
}
</style>
