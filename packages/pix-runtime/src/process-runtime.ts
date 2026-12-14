import { closeAllMcpConnections } from "pi-mcp-adapter";

/** Lite process cleanup: close MCP connections only. */
export function createPixProcessRuntime() {
  let closing: Promise<void> | undefined;
  return {
    close(): Promise<void> {
      return (closing ??= closeAllMcpConnections());
    },
  };
}

export type PixProcessRuntime = ReturnType<typeof createPixProcessRuntime>;
