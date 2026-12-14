/**
 * File Dialog Helpers
 *
 * Native Electron dialogs were removed with the desktop shell.
 * These stubs keep the IPC surface; a later web UI can replace them
 * with browser file inputs / server-side path APIs.
 */

/**
 * Open a directory picker. Unavailable without a desktop shell.
 */
export async function selectProjectDirectory(_parent?: unknown): Promise<string | null> {
  console.warn("[file-dialogs] selectProjectDirectory is unavailable without a desktop shell");
  return null;
}

/**
 * Open a session JSONL file picker. Unavailable without a desktop shell.
 */
export async function selectSessionFile(_parent?: unknown): Promise<string | null> {
  console.warn("[file-dialogs] selectSessionFile is unavailable without a desktop shell");
  return null;
}

/**
 * Open a multi-file picker for chat attachments. Unavailable without a desktop shell.
 */
export async function selectChatFiles(_parent?: unknown): Promise<string[]> {
  console.warn("[file-dialogs] selectChatFiles is unavailable without a desktop shell");
  return [];
}
