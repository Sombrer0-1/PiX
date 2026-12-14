import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WEB_LIMITS, type FileRef, type WebFrame } from "@shared/web-api";
import { createWebClient, WebResultError, WebUnknownResultError } from "../utils/web-bridge";

class MockSocket {
  static instances: MockSocket[] = [];
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockSocket.instances.push(this);
  }

  send(): void {}

  close(code = 1000): void {
    const event = new CloseEvent("close");
    Object.defineProperty(event, "code", { value: code });
    this.onclose?.(event);
  }

  emit(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function storageDump(): string {
  const parts: string[] = [];
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index);
    if (key) parts.push(key, sessionStorage.getItem(key) ?? "");
  }
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key) parts.push(key, localStorage.getItem(key) ?? "");
  }
  return parts.join("\n");
}

const fileRef: FileRef = { id: "F", name: "笔记.txt", kind: "text", size: 2, source: "upload" };

beforeEach(() => {
  MockSocket.instances = [];
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("WebSocket", MockSocket);
  window.WebSocket = MockSocket as unknown as typeof WebSocket;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("web client", () => {
  it("用相对地址和 Cookie 登录，成功解包 data，密钥不进存储", async () => {
    const token = "login-token-SECRET";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, {
      success: true,
      data: { expiresAt: "2026-12-14T00:00:00.000Z" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createWebClient();
    await expect(client.login(token)).resolves.toEqual({ expiresAt: "2026-12-14T00:00:00.000Z" });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("/api/login");
    expect(String(url)).not.toContain(token);
    expect(init?.credentials).toBe("same-origin");
    expect(JSON.parse(String(init?.body))).toEqual({ token });
    expect(storageDump()).not.toContain(token);
  });

  it("业务失败带 code、message、retryable", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(409, {
      success: false,
      code: "BUSY",
      error: "上一条还在处理。草稿已保留。",
      retryable: true,
    })));
    const client = createWebClient();
    await expect(client.command({
      type: "prompt",
      sessionId: "S",
      requestId: "R",
      base: null,
      message: "你好",
      fileIds: [],
    })).rejects.toMatchObject({
      name: "WebResultError",
      code: "BUSY",
      message: "上一条还在处理。草稿已保留。",
      retryable: true,
    });
  });

  it("网络中断是结果未知，不伪造业务拒绝", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch")));
    const client = createWebClient();
    const err = await client.state().then(() => null, (caught: unknown) => caught);
    expect(err).toBeInstanceOf(WebUnknownResultError);
    expect(err).not.toBeInstanceOf(WebResultError);
  });

  it("取消使用 AbortError", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    })));
    const client = createWebClient();
    const pending = client.upload("S", new File(["a"], "a.txt"), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("上传使用 octet-stream，并编码原文件名", async () => {
    const file = new File(["hi"], "笔记.txt");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(201, { success: true, data: fileRef }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createWebClient();
    await expect(client.upload("S", file, new AbortController().signal)).resolves.toEqual(fileRef);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(String(url)).toBe("/api/files?sessionId=S");
    expect(String(url)).not.toContain("笔记");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(file);
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("x-pix-name")).toBe(encodeURIComponent("笔记.txt"));
  });

  it("下载检查状态、类型和大小，用建议文件名保存并释放对象 URL", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=\"talk.docx\"; filename*=UTF-8''%E8%AE%B2%E7%A8%BF.docx",
      },
    })));
    const created: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      created.push("blob:mock");
      return "blob:mock";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(String(url));
    });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const client = createWebClient();
    await client.download("S", { id: "F", name: "fallback.docx", kind: "file", size: 3, source: "result" }, new AbortController().signal);
    expect(names).toEqual(["讲稿.docx"]);
    expect(created).toEqual(["blob:mock"]);
    expect(revoked).toEqual(["blob:mock"]);
  });

  it("下载遇到 JSON 错误或 HTML 时不保存文件", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(404, { success: false, code: "NOT_FOUND", error: "没有这个文件", retryable: false }))
      .mockResolvedValueOnce(new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    const create = vi.spyOn(URL, "createObjectURL");
    const client = createWebClient();
    const target: FileRef = { id: "F", name: "a.bin", kind: "file", size: 1, source: "result" };
    await expect(client.download("S", target, new AbortController().signal)).rejects.toMatchObject({ code: "NOT_FOUND", message: "没有这个文件" });
    await expect(client.download("S", target, new AbortController().signal)).rejects.toBeInstanceOf(WebUnknownResultError);
    expect(create).not.toHaveBeenCalled();
  });

  it("下载拒绝超过上限的响应", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array([1]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(WEB_LIMITS.publishBytes + 1),
      },
    })));
    const client = createWebClient();
    await expect(client.download(
      "S",
      { id: "F", name: "big.bin", kind: "file", size: 1, source: "result" },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("订阅至多一个，旧连接晚到的帧被丢弃", () => {
    const client = createWebClient();
    const first: WebFrame[] = [];
    client.connect((frame) => first.push(frame), () => {});
    const old = MockSocket.instances[0];
    const second: WebFrame[] = [];
    client.connect((frame) => second.push(frame), () => {});
    expect(MockSocket.instances).toHaveLength(2);
    old?.emit({ type: "ready", bootId: "old", seq: 1 });
    expect(first).toEqual([]);
    expect(second).toEqual([]);
    const live = MockSocket.instances[1];
    live?.emit({ type: "ready", bootId: "B", seq: 2 });
    expect(second.map((frame) => frame.bootId)).toEqual(["B"]);
    expect(live?.url.endsWith("/ws")).toBe(true);
    expect(live?.url.includes("?")).toBe(false);
  });

  it("断线按 1、2、4、8、15 秒重连，同一时刻只有一个计时器", async () => {
    const client = createWebClient();
    const statuses: string[] = [];
    client.connect(() => {}, (status) => statuses.push(status));
    const delays = [1000, 2000, 4000, 8000, 15000, 15000];
    for (const delay of delays) {
      const count = MockSocket.instances.length;
      const timers = vi.getTimerCount();
      MockSocket.instances.at(-1)?.close(1006);
      expect(statuses.at(-1)).toBe("offline");
      expect(vi.getTimerCount()).toBe(timers + 1);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(MockSocket.instances).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(MockSocket.instances).toHaveLength(count + 1);
    }
    const live = MockSocket.instances.at(-1);
    live?.emit({ type: "ready", bootId: "B", seq: 3 });
    live?.close(1006);
    const count = MockSocket.instances.length;
    await vi.advanceTimersByTimeAsync(999);
    expect(MockSocket.instances).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockSocket.instances).toHaveLength(count + 1);
  });

  it("关闭码 4401 通知 unauthorized 且不再重连", async () => {
    const client = createWebClient();
    const statuses: string[] = [];
    client.connect(() => {}, (status) => statuses.push(status));
    const timers = vi.getTimerCount();
    MockSocket.instances[0]?.close(4401);
    expect(statuses).toEqual(["unauthorized"]);
    expect(vi.getTimerCount()).toBe(timers);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(MockSocket.instances).toHaveLength(1);
  });

  it("HTTP 401 通知 unauthorized", async () => {
    const client = createWebClient();
    const statuses: string[] = [];
    client.connect(() => {}, (status) => statuses.push(status));
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(401, {
      success: false,
      code: "UNAUTHENTICATED",
      error: "请重新登录",
      retryable: false,
    })));
    const timers = vi.getTimerCount();
    await expect(client.state()).rejects.toMatchObject({ code: "UNAUTHENTICATED", message: "请重新登录" });
    expect(statuses).toContain("unauthorized");
    expect(vi.getTimerCount()).toBe(timers);
  });
});
