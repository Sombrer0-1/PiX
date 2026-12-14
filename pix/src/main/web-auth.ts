/**
 * 进程内登录票据。令牌比对、限速、Cookie 与淘汰都在这里。
 * 不读取转发头，不保存模型密钥。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { WEB_LIMITS, SESSION_COOKIE, type ErrorCode } from "../shared/web-api.js";
import { WebFault } from "./web-contracts.js";

const TOKEN_CHARS = /^[A-Za-z0-9_-]{43}$/;

export interface LoginDenial {
  ok: false;
  status: number;
  code: ErrorCode;
  error: string;
  retryable: boolean;
  retryAfter?: number;
}

export interface LoginGrant {
  ok: true;
  ticket: string;
  expiresAt: number;
  cookie: string;
  evict: string[];
}

export type LoginResult = LoginGrant | LoginDenial;

export interface LogoutGrant {
  ok: true;
  cookie: string;
  /** 仍在表中的票据。调用方关闭它的连接。已经注销过则为 null。 */
  revoke: string | null;
}

export interface LogoutDenial {
  ok: false;
  status: number;
  code: ErrorCode;
  error: string;
  retryable: boolean;
}

export type LogoutResult = LogoutGrant | LogoutDenial;

export type Identity =
  | { state: "valid"; ticket: string; expiresAt: number }
  | { state: "expired"; ticket: string }
  | { state: "none" };

export interface WebAuth {
  readonly origin: string;
  readonly host: string;
  readonly secure: boolean;
  login(presented: string, now: number): LoginResult;
  logout(ticket: string | null): LogoutResult;
  identify(ticket: string | null, now: number): Identity;
}

interface Ticket {
  expiresAt: number;
}

/** 32 字节无填充 base64url。格式不对返回 null。 */
export function canonicalToken(token: string): Buffer | null {
  if (!TOKEN_CHARS.test(token)) return null;
  const bytes = Buffer.from(token, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== token) return null;
  return bytes;
}

export function readSessionCookie(header: string | undefined): string | null {
  if (!header) return null;
  let found: string | null = null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    if (found !== null) return null;
    found = part.slice(eq + 1).trim();
  }
  return found;
}

function loopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

function readOrigin(origin: string): { origin: string; host: string; secure: boolean } {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new WebFault("BAD_CONFIG", "浏览器入口无效。");
  }
  if (url.origin !== origin || url.username !== "" || url.password !== "") {
    throw new WebFault("BAD_CONFIG", "浏览器入口无效。");
  }
  if (url.protocol === "http:") {
    if (!loopback(url.hostname)) {
      throw new WebFault("BAD_CONFIG", "只有本机回环开发地址可以使用 HTTP。");
    }
    return { origin: url.origin, host: url.host, secure: false };
  }
  if (url.protocol !== "https:") {
    throw new WebFault("BAD_CONFIG", "浏览器入口无效。");
  }
  return { origin: url.origin, host: url.host, secure: true };
}

function sameToken(expected: Buffer, presented: string): boolean {
  const got = canonicalToken(presented);
  if (!got || got.length !== expected.length) return false;
  return timingSafeEqual(expected, got);
}

function retryAfter(now: number, until: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}

function cookie(value: string, maxAge: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function createWebAuth(token: string, origin: string): WebAuth {
  const expected = canonicalToken(token);
  if (!expected) throw new WebFault("BAD_CONFIG", "访问令牌格式不正确。");
  const gate = readOrigin(origin);
  const active = new Map<string, Ticket>();
  const revoked = new Set<string>();
  let failures = 0;
  let lockedUntil = 0;
  const maxAge = Math.floor(WEB_LIMITS.sessionMaxAgeMs / 1000);

  function clearCookie(): string {
    return cookie("", 0, gate.secure);
  }

  function issue(now: number): { ticket: string; expiresAt: number; evict: string[] } {
    const evict: string[] = [];
    for (const [id, row] of active) {
      if (now >= row.expiresAt) {
        active.delete(id);
        revoked.add(id);
        evict.push(id);
      }
    }
    while (active.size >= WEB_LIMITS.maxTickets) {
      const oldest = active.keys().next().value;
      if (typeof oldest !== "string") break;
      active.delete(oldest);
      revoked.add(oldest);
      evict.push(oldest);
    }
    let ticket = "";
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const next = randomBytes(32).toString("base64url");
      if (!active.has(next) && !revoked.has(next)) {
        ticket = next;
        break;
      }
    }
    if (ticket === "") ticket = randomBytes(32).toString("base64url");
    const expiresAt = now + WEB_LIMITS.sessionMaxAgeMs;
    active.set(ticket, { expiresAt });
    return { ticket, expiresAt, evict };
  }

  return {
    origin: gate.origin,
    host: gate.host,
    secure: gate.secure,
    login(presented: string, now: number): LoginResult {
      if (now < lockedUntil) {
        return {
          ok: false,
          status: 429,
          code: "RATE_LIMIT",
          error: "尝试次数过多，请稍后再试。",
          retryable: true,
          retryAfter: retryAfter(now, lockedUntil),
        };
      }
      if (!sameToken(expected, presented)) {
        failures += 1;
        if (failures >= WEB_LIMITS.loginFailures) {
          failures = 0;
          lockedUntil = now + WEB_LIMITS.loginLockSeconds * 1000;
          return {
            ok: false,
            status: 429,
            code: "RATE_LIMIT",
            error: "尝试次数过多，请稍后再试。",
            retryable: true,
            retryAfter: WEB_LIMITS.loginLockSeconds,
          };
        }
        return {
          ok: false,
          status: 401,
          code: "UNAUTHENTICATED",
          error: "访问口令不正确。",
          retryable: false,
        };
      }
      failures = 0;
      lockedUntil = 0;
      const issued = issue(now);
      return {
        ok: true,
        ticket: issued.ticket,
        expiresAt: issued.expiresAt,
        cookie: cookie(issued.ticket, maxAge, gate.secure),
        evict: issued.evict,
      };
    },
    logout(ticket: string | null): LogoutResult {
      if (ticket === null || ticket.length === 0) {
        return {
          ok: false,
          status: 401,
          code: "UNAUTHENTICATED",
          error: "请先登录。",
          retryable: false,
        };
      }
      if (active.has(ticket)) {
        active.delete(ticket);
        revoked.add(ticket);
        return { ok: true, cookie: clearCookie(), revoke: ticket };
      }
      if (revoked.has(ticket)) {
        return { ok: true, cookie: clearCookie(), revoke: null };
      }
      return {
        ok: false,
        status: 401,
        code: "UNAUTHENTICATED",
        error: "请先登录。",
        retryable: false,
      };
    },
    identify(ticket: string | null, now: number): Identity {
      if (ticket === null || ticket.length === 0) return { state: "none" };
      const row = active.get(ticket);
      if (!row) return { state: "none" };
      if (now >= row.expiresAt) {
        active.delete(ticket);
        revoked.add(ticket);
        return { state: "expired", ticket };
      }
      return { state: "valid", ticket, expiresAt: row.expiresAt };
    },
  };
}
