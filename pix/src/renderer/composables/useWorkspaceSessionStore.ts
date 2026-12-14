import { storeToRefs } from "pinia";
import { useSessionStore } from "../stores/session-store";
import type { AgentMessage } from "@/types/rpc";

/**
 * The workspace's solo session conversation store.
 *
 * Uses storeToRefs so in-place DisplayBlock mutations from the assembler
 * stay reactive (a computed(() => store.displayBlocks) would return the
 * same array reference and skip notifying dependents).
 */
export function useWorkspaceSessionStore() {
  const store = useSessionStore();
  const { displayBlocks, isStreaming, errorMessage, lastRetryableError } = storeToRefs(store);

  return {
    displayBlocks,
    isStreaming,
    errorMessage,
    lastRetryableError,
    appendOptimisticUserMessage: (
      text: string,
      filePaths?: string[],
      clipboardImages?: Array<{ mimeType: string }>,
    ): string | null =>
      store.appendOptimisticUserMessage(text, filePaths, clipboardImages),
    failOptimisticUserMessage: (blockId: string | null, message: string): void =>
      store.failOptimisticUserMessage(blockId, message),
    loadMessages: (messages: AgentMessage[]): void => store.loadMessages(messages),
    clearSession: (): void => store.clearSession(),
  };
}
