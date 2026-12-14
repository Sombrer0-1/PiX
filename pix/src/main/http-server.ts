/**
 * HTTP + WebSocket transport for the headless PiX backend.
 *
 * - POST /api/ipc  { channel, args }  -> ipcMain.invoke
 * - GET  /api/health
 * - POST /api/upload  multipart file -> saved under uploads dir, returns { path }
 * - WS   /ws  push events as { channel, args }
 * - static files from rendererDist when configured
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join, basename, extname } from "node:path";
import { createReadStream, existsSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { ipcMain, type BroadcastWindow } from "./host.js";

export interface HttpTransportOptions {
  port: number;
  host?: string;
  win: BroadcastWindow;
  uploadsDir: string;
  /** Optional directory of built renderer assets (production). */
  rendererDist?: string;
}

export interface HttpTransport {
  port: number;
  host: string;
  url: string;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, maxBytes = 32 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * If a session event cannot be JSON-encoded, still deliver its type. The
 * composer clears "running" from agent_end; dropping that event leaves the
 * stop button up after the reply is already visible.
 */
function encodeEvent(channel: string, args: unknown[]): string {
  try {
    return JSON.stringify({ channel, args });
  } catch (err) {
    console.warn("[http] event not fully serializable:", channel, err);
    const first = args[0];
    const type = first && typeof first === "object" && "type" in first ? (first as { type?: unknown }).type : undefined;
    const fallback = typeof type === "string" ? [{ type }] : [];
    return JSON.stringify({ channel, args: fallback });
  }
}

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}

function serveStatic(res: ServerResponse, filePath: string): void {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404).end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": contentTypeFor(filePath) });
  createReadStream(filePath).pipe(res);
}

/** Minimal multipart parser for a single file field named "file". */
function parseMultipartFile(buffer: Buffer, contentType: string): { filename: string; data: Buffer } | null {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!match) return null;
  const boundary = match[1] || match[2];
  const delim = Buffer.from("--" + boundary);
  let start = buffer.indexOf(delim);
  if (start < 0) return null;
  start += delim.length;
  if (buffer[start] === 13 && buffer[start + 1] === 10) start += 2;

  const next = buffer.indexOf(delim, start);
  if (next < 0) return null;
  let part = buffer.subarray(start, next - 2); // strip trailing CRLF

  const headerEnd = part.indexOf("\r\n\r\n");
  if (headerEnd < 0) return null;
  const headerText = part.subarray(0, headerEnd).toString("utf8");
  const data = part.subarray(headerEnd + 4);
  const nameMatch = /filename="([^"]+)"/i.exec(headerText);
  const filename = nameMatch?.[1] ? basename(nameMatch[1]) : "upload.bin";
  return { filename, data };
}

export async function startHttpTransport(options: HttpTransportOptions): Promise<HttpTransport> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port;
  await mkdir(options.uploadsDir, { recursive: true });

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://" + host);
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      });
      res.end();
      return;
    }

    try {
      if (req.method === "GET" && path === "/api/health") {
        sendJson(res, 200, { ok: true, channels: ipcMain.channels().length });
        return;
      }

      if (req.method === "POST" && path === "/api/ipc") {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString("utf8") || "{}") as { channel?: string; args?: unknown[] };
        if (!body.channel || typeof body.channel !== "string") {
          sendJson(res, 400, { success: false, error: "Missing channel" });
          return;
        }
        const args = Array.isArray(body.args) ? body.args : [];
        try {
          const data = await ipcMain.invoke(body.channel, ...args);
          sendJson(res, 200, { success: true, data });
        } catch (err) {
          sendJson(res, 200, {
            success: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (req.method === "POST" && path === "/api/upload") {
        const raw = await readBody(req, 64 * 1024 * 1024);
        const ct = req.headers["content-type"] || "";
        let filename = "upload.bin";
        let data: Buffer;

        if (ct.includes("multipart/form-data")) {
          const parsed = parseMultipartFile(raw, ct);
          if (!parsed) {
            sendJson(res, 400, { success: false, error: "Invalid multipart body" });
            return;
          }
          filename = parsed.filename;
          data = parsed.data;
        } else {
          // raw body with ?name= query
          filename = basename(url.searchParams.get("name") || "upload.bin");
          data = raw;
        }

        const safe = filename.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, "_") || "upload.bin";
        const stored = join(options.uploadsDir, randomUUID() + "-" + safe);
        await writeFile(stored, data);
        sendJson(res, 200, { success: true, path: stored, name: safe, size: data.length });
        return;
      }

      if (req.method === "GET" && options.rendererDist) {
        const rel = path === "/" ? "/index.html" : path;
        const filePath = join(options.rendererDist, rel);
        if (filePath.startsWith(options.rendererDist)) {
          if (existsSync(filePath) && statSync(filePath).isFile()) {
            serveStatic(res, filePath);
            return;
          }
          // SPA fallback
          const indexHtml = join(options.rendererDist, "index.html");
          if (existsSync(indexHtml)) {
            serveStatic(res, indexHtml);
            return;
          }
        }
      }

      res.writeHead(404).end("Not found");
    } catch (err) {
      console.error("[http] request error:", err);
      sendJson(res, 500, { success: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://" + host);
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.send(JSON.stringify({ channel: "transport-ready", args: [] }));
    ws.on("close", () => sockets.delete(ws));
    ws.on("error", () => sockets.delete(ws));
  });

  const removeSink = options.win.addEventSink((channel, args) => {
    const message = encodeEvent(channel, args);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(message);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  console.log("[http] listening on http://" + host + ":" + port);

  return {
    port,
    host,
    url: "http://" + host + ":" + port,
    close: async () => {
      removeSink();
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
