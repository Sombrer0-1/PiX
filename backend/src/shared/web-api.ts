import type { Cursor, WebFrame } from "./protocol.js";

export * from "./protocol.js";

export interface Feed {
  cursor(): Cursor;
  subscribe(listener: (value: Exclude<WebFrame, { type: "ready" }>) => void): () => void;
}
