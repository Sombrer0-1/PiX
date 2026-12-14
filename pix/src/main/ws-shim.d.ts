declare module "ws" {
  import type { IncomingMessage } from "node:http";
  import type { Duplex } from "node:stream";

  export interface WebSocket {
    readonly OPEN: number;
    readonly readyState: number;
    send(data: string): void;
    close(): void;
    on(event: "close" | "error" | "message", listener: (...args: any[]) => void): void;
  }

  export class WebSocketServer {
    constructor(options: { noServer: true });
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      callback: (ws: WebSocket) => void,
    ): void;
    emit(event: "connection", ws: WebSocket, req: IncomingMessage): boolean;
    on(event: "connection", listener: (ws: WebSocket, req: IncomingMessage) => void): void;
    close(cb?: () => void): void;
  }
}
