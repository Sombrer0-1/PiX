/** Legacy IPC entry points are not part of the HTTP application. */
import type { WindowLike } from "./host.js";
import type { SessionBridge } from "./session-bridge.js";
import type { SettingsStore } from "./settings-store.js";

export function registerIpcHandlers(
  win: WindowLike,
  singleSessionBridge: SessionBridge,
  settingsStore: SettingsStore,
): void {
  void win;
  void singleSessionBridge;
  void settingsStore;
}

export function setupEventForwarding(
  getWin: () => WindowLike | null,
  singleSessionBridge: SessionBridge,
): void {
  void getWin;
  void singleSessionBridge;
}

export function teardownEventForwarding(): void {}

export {
  executeTodoCommand,
  isTodoCommand,
  registerTodoIpcHandlers,
  resyncTodoEventForwarding,
  subscribeTodoEventForwarding,
} from "./ipc-todo-adapters.js";
