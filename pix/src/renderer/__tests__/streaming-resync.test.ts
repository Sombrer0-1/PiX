/**
 * Composer running-state resync.
 *
 * agent_end clears isStreaming, but a get_state that started during the turn
 * can resolve later and write isStreaming back to true. Turn commands
 * (prompt/steer/follow_up/abort) also resync when they settle, so a missed
 * agent_end does not leave the stop button up.
 */

import { describe, expect, it } from "vitest";
import type { AgentSessionEvent, RpcCommand, RpcSessionState } from "@shared/types.js";
import { createRpcClient, type RpcTransport } from "../composables/useRpc";

const agentEnd: AgentSessionEvent = { type: "agent_end", messages: [] };
const agentStart: AgentSessionEvent = { type: "agent_start" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("streaming state resync", () => {
  it("ignores a stale get_state that still says the turn is running", async () => {
    let eventCallback: ((event: AgentSessionEvent) => void) | null = null;
    let getStateCalls = 0;
    const stale = deferred<{ success: boolean; data: Pick<RpcSessionState, "isStreaming"> }>();
    const transport: RpcTransport = {
      sendCommand: async (command: RpcCommand) => {
        if (command.type !== "get_state") return { success: true, data: {} };
        getStateCalls += 1;
        if (getStateCalls === 1) return { success: true, data: { isStreaming: false } };
        if (getStateCalls === 2) return stale.promise;
        return { success: true, data: { isStreaming: false } };
      },
      sendCommandAsync: async () => ({ success: true }),
      startRuntime: async () => ({ success: true }),
      stopRuntime: async () => ({ success: true }),
      isRuntimeRunning: async () => true,
      onEvent: (callback) => {
        eventCallback = callback;
        return () => {
          eventCallback = null;
        };
      },
      onReady: () => () => {},
      onExit: () => () => {},
      onError: () => () => {},
      onUserInputRequest: () => () => {},
      getBackgroundTasks: async () => [],
      stopBackgroundTask: async () => ({ found: false }),
      mcpGetServers: async () => [],
      mcpGetConfig: async () => ({ configPaths: [], errors: [] }),
      mcpListResources: async () => [],
      mcpReadResource: async () => ({ server: "", contents: [] }),
      setGuiSettings: async () => ({ success: true }),
      getExecutionEnvironment: async () => null,
    };

    const client = createRpcClient(transport, "streaming-resync");
    expect(await client.attachToRunningSession()).toBe(true);

    const inflight = client.refreshState();
    eventCallback?.(agentStart);
    expect(client.isStreaming.value).toBe(true);
    eventCallback?.(agentEnd);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.isStreaming.value).toBe(false);

    stale.resolve({ success: true, data: { isStreaming: true } });
    await inflight;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.isStreaming.value).toBe(false);
  });

  it("clears isStreaming when the prompt command settles without agent_end", async () => {
    let eventCallback: ((event: AgentSessionEvent) => void) | null = null;
    const transport: RpcTransport = {
      sendCommand: async (command: RpcCommand) => {
        if (command.type === "get_state") return { success: true, data: { isStreaming: false } };
        return { success: true, data: {} };
      },
      sendCommandAsync: async () => ({ success: true }),
      startRuntime: async () => ({ success: true }),
      stopRuntime: async () => ({ success: true }),
      isRuntimeRunning: async () => true,
      onEvent: (callback) => {
        eventCallback = callback;
        return () => {
          eventCallback = null;
        };
      },
      onReady: () => () => {},
      onExit: () => () => {},
      onError: () => () => {},
      onUserInputRequest: () => () => {},
      getBackgroundTasks: async () => [],
      stopBackgroundTask: async () => ({ found: false }),
      mcpGetServers: async () => [],
      mcpGetConfig: async () => ({ configPaths: [], errors: [] }),
      mcpListResources: async () => [],
      mcpReadResource: async () => ({ server: "", contents: [] }),
      setGuiSettings: async () => ({ success: true }),
      getExecutionEnvironment: async () => null,
    };

    const client = createRpcClient(transport, "streaming-resync");
    expect(await client.attachToRunningSession()).toBe(true);
    eventCallback?.(agentStart);
    expect(client.isStreaming.value).toBe(true);

    await client.sendCommandAsync({ type: "prompt", message: "hello" });
    expect(client.isStreaming.value).toBe(false);
  });
});
