<script setup lang="ts">
/**
 * Workspace Page — single-agent three-panel layout.
 */
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useRouter } from "vue-router";
import { useSessionStore } from "../stores/session-store";
import { useRpc } from "../composables/useRpc";
import { subscribeLiveSessions, unsubscribeLiveSessions } from "../composables/useLiveSessions";
import { useProjectStore } from "../stores/project-store";
import { useAuthStore } from "../stores/auth-store";
import AppLayout from "../components/layout/AppLayout.vue";
import LeftPanel from "../components/layout/LeftPanel.vue";
import CenterPanel from "../components/layout/CenterPanel.vue";
import RightPanel from "../components/layout/RightPanel.vue";
import { toPlain } from "../utils/plain";
import type { AgentMessage, RequestUserInputDismissal, RequestUserInputRequest } from "@/types/rpc";

const router = useRouter();
const sessionStore = useSessionStore();
const projectStore = useProjectStore();
const authStore = useAuthStore();
const rpc = useRpc();

let unsubscribeEvent: (() => void) | null = null;
let unsubscribeUserInput: (() => void) | null = null;
let unsubscribeUserInputDismissed: (() => void) | null = null;
let userInputSubscriptionToken = 0;
let userInputEventRevision = 0;

const pendingUserInput = ref<RequestUserInputRequest | null>(null);
const userInputAnswers = ref<Record<string, string>>({});
const currentQuestionIndex = ref(0);
const currentAnswer = ref("");
const subscriptionsReady = ref(false);
const startupError = ref<string | null>(null);

const currentQuestion = computed(() => {
  const req = pendingUserInput.value;
  if (!req || currentQuestionIndex.value >= req.questions.length) return null;
  return req.questions[currentQuestionIndex.value];
});

const totalQuestions = computed(() => pendingUserInput.value?.questions.length ?? 0);

const answeredSummary = computed(() => {
  const req = pendingUserInput.value;
  if (!req) return [];
  return req.questions.map((q, i) => ({
    field: q.header,
    value: userInputAnswers.value[q.id] || "",
    checked: !!userInputAnswers.value[q.id]?.trim(),
    index: i,
  }));
});

function openUserInputRequest(request: RequestUserInputRequest): void {
  pendingUserInput.value = request;
  currentQuestionIndex.value = 0;
  const next: Record<string, string> = {};
  for (const question of request.questions) {
    next[question.id] = "";
  }
  userInputAnswers.value = next;
  currentAnswer.value = "";
}

async function respondUserInput(cancelled = false): Promise<void> {
  const request = pendingUserInput.value;
  if (!request) return;
  const response = {
    id: request.id,
    answers: { ...userInputAnswers.value },
    cancelled,
  };
  pendingUserInput.value = null;
  userInputAnswers.value = {};
  currentQuestionIndex.value = 0;
  currentAnswer.value = "";
  try {
    await rpc.sendCommand({ type: "respond_user_input", response });
  } catch (err) {
    console.error("[WorkspacePage] Failed to respond to user input:", err);
  }
}

function discardUserInput(): void {
  pendingUserInput.value = null;
  userInputAnswers.value = {};
  currentQuestionIndex.value = 0;
  currentAnswer.value = "";
}

function advanceToNextQuestion(): void {
  const question = currentQuestion.value;
  if (!question) return;
  userInputAnswers.value[question.id] = currentAnswer.value.trim();
  currentAnswer.value = "";
  if (currentQuestionIndex.value < totalQuestions.value - 1) {
    currentQuestionIndex.value++;
    const nextQ = pendingUserInput.value!.questions[currentQuestionIndex.value];
    currentAnswer.value = userInputAnswers.value[nextQ.id] || "";
  } else {
    void respondUserInput(false);
  }
}

function jumpToQuestion(index: number): void {
  const curQ = currentQuestion.value;
  if (curQ) {
    userInputAnswers.value[curQ.id] = currentAnswer.value.trim();
  }
  currentQuestionIndex.value = index;
  const targetQ = pendingUserInput.value!.questions[index];
  currentAnswer.value = userInputAnswers.value[targetQ.id] || "";
}

function cancelClarification(): void {
  void respondUserInput(true);
}

async function syncWorkspaceState(options: { loadMessagesIfEmpty?: boolean } = {}): Promise<void> {
  await Promise.all([rpc.refreshState(), rpc.refreshSessionStats()]);
  await projectStore.listSessions();
  projectStore.syncCurrentSession(
    rpc.sessionState.value?.sessionFile,
    rpc.sessionState.value?.sessionId,
  );
  if (options.loadMessagesIfEmpty && sessionStore.displayBlocks.length === 0) {
    const messages = await rpc.getMessages();
    if (Array.isArray(messages) && messages.length > 0) {
      sessionStore.loadMessages(messages as AgentMessage[]);
    }
  }
}

function clearSessionSubscriptions(): void {
  userInputSubscriptionToken++;
  unsubscribeEvent?.();
  unsubscribeEvent = null;
  unsubscribeUserInput?.();
  unsubscribeUserInput = null;
  unsubscribeUserInputDismissed?.();
  unsubscribeUserInputDismissed = null;
}

function subscribeToEvents(): void {
  clearSessionSubscriptions();
  const token = ++userInputSubscriptionToken;

  const onUserInputRequest = (request: RequestUserInputRequest): void => {
    userInputEventRevision++;
    if (pendingUserInput.value && pendingUserInput.value.id === request.id) return;
    if (pendingUserInput.value) discardUserInput();
    openUserInputRequest(request);
  };

  const onUserInputDismissed = (event: RequestUserInputDismissal): void => {
    userInputEventRevision++;
    if (pendingUserInput.value && pendingUserInput.value.id === event.id) {
      discardUserInput();
    }
  };

  unsubscribeEvent = window.pixApi.onPiEvent((event) => {
    sessionStore.addEvent(event);
    const shouldRefreshSessions =
      event.type === "agent_start" ||
      event.type === "agent_end" ||
      event.type === "session_info_changed" ||
      (event.type === "message_end" && event.message.role === "user");
    if (shouldRefreshSessions) void syncWorkspaceState();
  });
  unsubscribeUserInput = window.pixApi.onUserInputRequest((request) => {
    onUserInputRequest(request);
  });
  unsubscribeUserInputDismissed = window.pixApi.onUserInputDismissed((event) => {
    onUserInputDismissed(event);
  });

  const snapshotRevision = userInputEventRevision;
  window.pixApi
    .getPendingUserInputRequest()
    .then((request) => {
      if (userInputSubscriptionToken !== token) return;
      if (userInputEventRevision !== snapshotRevision) return;
      if (request) onUserInputRequest(request);
    })
    .catch((err: unknown) => {
      console.error("[WorkspacePage] Failed to query pending user input request:", err);
    });
}

onMounted(async () => {
  void toPlain(projectStore.currentProject);
  if (!rpc.isConnected.value) {
    const attached = await rpc.attachToRunningSession();
    if (!attached) {
      await router.push("/");
      return;
    }
  }

  await authStore.refreshStatus().catch(() => {});
  await syncWorkspaceState({ loadMessagesIfEmpty: true });
  subscribeLiveSessions();
  subscribeToEvents();
  subscriptionsReady.value = true;
});

onUnmounted(() => {
  subscriptionsReady.value = false;
  clearSessionSubscriptions();
  unsubscribeLiveSessions();
  if (pendingUserInput.value) void respondUserInput(true);
});
</script>

<template>
  <div class="workspace-page">
    <div v-if="startupError" class="startup-error-banner" role="alert">
      <span class="startup-error-icon">
        <v-icon icon="mdi-alert-circle-outline" size="16" />
      </span>
      <span class="startup-error-text">启动失败：{{ startupError }}</span>
      <button class="startup-error-btn" type="button" @click="startupError = null">关闭</button>
    </div>
    <AppLayout>
    <template #left>
      <LeftPanel />
    </template>
    <template #center="{ toggleLeft, toggleRight, leftOpen, rightOpen, reserveWindowControls }">
      <CenterPanel
        :left-open="leftOpen"
        :right-open="rightOpen"
        :reserve-window-controls="reserveWindowControls"
        @toggle-left="toggleLeft"
        @toggle-right="toggleRight"
        :pending-user-input="pendingUserInput"
        :current-question-index="currentQuestionIndex"
        :current-answer="currentAnswer"
        :current-question="currentQuestion"
        :total-questions="totalQuestions"
        :answered-summary="answeredSummary"
        @update:current-answer="currentAnswer = $event"
        @advance-question="advanceToNextQuestion"
        @jump-to-question="jumpToQuestion"
        @cancel-clarification="cancelClarification"
      />
    </template>
    <template #right>
      <RightPanel />
    </template>
    </AppLayout>
  </div>
</template>


<style scoped>
.workspace-page {
  display: flex;
  flex-direction: column;
  height: 100%;
}

/* The child AppLayout keeps its own height:100% rule; as a flex item it is
   shrunk by the banner instead of overflowing. */
.workspace-page > .app-layout {
  flex: 1 1 0;
  min-height: 0;
  height: auto;
}

.startup-error-banner {
  display: flex;
  align-items: center;
  gap: var(--pix-space-sm);
  margin: calc(var(--pix-window-controls-height) + 4px) 12px 0;
  padding: var(--pix-space-sm) var(--pix-space-md);
  border: 1px solid var(--pix-error-light);
  border-radius: var(--pix-radius-lg);
  background: var(--pix-error-bg);
  color: var(--pix-error);
  flex-shrink: 0;
}

.startup-error-icon {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.startup-error-text {
  flex: 1;
  min-width: 0;
  font-size: var(--pix-text-sm);
  line-height: var(--pix-leading-base);
  word-break: break-word;
  white-space: pre-wrap;
}

.startup-error-btn {
  flex-shrink: 0;
  padding: 3px 10px;
  border: 1px solid var(--pix-error-light);
  border-radius: var(--pix-radius-md);
  background: rgba(255, 255, 255, 0.8);
  color: var(--pix-error);
  font-size: var(--pix-text-xs);
  font-weight: var(--pix-weight-medium);
  font-family: var(--pix-font-ui);
  cursor: pointer;
}

.startup-error-btn:hover {
  background: #ffffff;
}
</style>
