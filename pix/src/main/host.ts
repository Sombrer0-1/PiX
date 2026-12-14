/**
 * Host abstractions formerly provided by Electron.
 *
 * IPC handlers and event forwarding talk to these interfaces so the backend
 * can sit behind HTTP/WebSocket without rewriting business logic.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Minimal invoke-event surface used by file-dialog / window handlers. */
export interface IpcInvokeEvent {
  sender: unknown;
}

/** Listener registered on ipcMain.handle (args stay loosely typed like Electron). */
export type IpcHandler = (event: IpcInvokeEvent, ...args: any[]) => unknown;

/** Minimal ipcMain.handle surface (matches adapters already used in tests). */
export interface IpcMainLike {
  handle(channel: string, listener: IpcHandler): void;
}

export interface WebContentsLike {
  send(channel: string, ...args: unknown[]): void;
}

export interface WindowLike {
  isDestroyed(): boolean;
  webContents: WebContentsLike;
  minimize(): void;
  maximize(): void;
  unmaximize(): void;
  isMaximized(): boolean;
  close(): void;
  on(event: "maximize" | "unmaximize" | "closed", listener: () => void): void;
  off(event: "maximize" | "unmaximize" | "closed", listener: () => void): void;
}

export type EventSink = (channel: string, args: unknown[]) => void;

export interface BroadcastWindow extends WindowLike {
  addEventSink(sink: EventSink): () => void;
}

/** In-process ipcMain stand-in. HTTP transport calls invoke(). */
export class InProcessIpcMain implements IpcMainLike {
  private readonly handlers = new Map<string, IpcHandler>();

  handle(channel: string, listener: IpcHandler): void {
    this.handlers.set(channel, listener);
  }

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = this.handlers.get(channel);
    if (!handler) {
      throw new Error("No IPC handler registered for channel: " + channel);
    }
    const event: IpcInvokeEvent = { sender: null };
    return handler(event, ...args);
  }

  has(channel: string): boolean {
    return this.handlers.has(channel);
  }

  channels(): string[] {
    return [...this.handlers.keys()];
  }
}

/** Shared bus used by the Node backend entry and registerIpcHandlers. */
export const ipcMain = new InProcessIpcMain();

/**
 * Window stub that fans webContents.send out to registered event sinks
 * (WebSocket clients). Desktop window chrome methods are no-ops.
 */
export function createBroadcastWindow(): BroadcastWindow {
  let destroyed = false;
  const listeners = new Map<string, Set<() => void>>();
  const sinks = new Set<EventSink>();

  return {
    isDestroyed: () => destroyed,
    webContents: {
      send(channel: string, ...args: unknown[]): void {
        for (const sink of sinks) {
          try {
            sink(channel, args);
          } catch (err) {
            console.warn("[host] event sink failed:", err);
          }
        }
      },
    },
    minimize(): void {},
    maximize(): void {},
    unmaximize(): void {},
    isMaximized: () => false,
    close(): void {
      if (destroyed) return;
      destroyed = true;
      for (const cb of listeners.get("closed") ?? []) cb();
    },
    on(event, listener): void {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event, listener): void {
      listeners.get(event)?.delete(listener);
    },
    addEventSink(sink: EventSink): () => void {
      sinks.add(sink);
      return () => {
        sinks.delete(sink);
      };
    },
  };
}

/** @deprecated use createBroadcastWindow */
export function createHeadlessWindow(): WindowLike {
  return createBroadcastWindow();
}

export async function openExternal(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "mailto:") {
    return;
  }
  if (process.platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", url]);
    return;
  }
  if (process.platform === "darwin") {
    await execFileAsync("open", [url]);
    return;
  }
  await execFileAsync("xdg-open", [url]);
}

/** Open a folder in the OS file manager. Returns an error string on failure. */
export async function openPath(targetPath: string): Promise<string> {
  try {
    if (process.platform === "win32") {
      await execFileAsync("explorer.exe", [targetPath]);
      return "";
    }
    if (process.platform === "darwin") {
      await execFileAsync("open", [targetPath]);
      return "";
    }
    await execFileAsync("xdg-open", [targetPath]);
    return "";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function getAppVersion(): string {
  return process.env.PIX_APP_VERSION || "0.0.0-dev";
}
