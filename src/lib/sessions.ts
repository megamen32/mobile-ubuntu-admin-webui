import { randomBytes } from "crypto";
import { Bridge } from "./bridge";

/**
 * Signed-in sessions. A session exists only while its bridge process does, and
 * the browser holds nothing but a random token in an HttpOnly cookie.
 */

export const SESSION_COOKIE = "ub_admin_session";
const IDLE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, renewed by every request

export interface Session {
  username: string;
  deviceId: string;
  bridge: Bridge;
  lastSeen: number;
}

// Next.js may load this module once per route bundle; the sessions must be shared.
const store = globalThis as unknown as { __ubAdminSessions?: Map<string, Session> };
const sessions = (store.__ubAdminSessions ??= new Map<string, Session>());

function end(token: string) {
  const s = sessions.get(token);
  if (!s) return;
  sessions.delete(token);
  s.bridge.close();
}

setInterval(() => {
  for (const [token, s] of sessions) if (Date.now() - s.lastSeen > IDLE_MS) end(token);
}, 60 * 60 * 1000).unref();

/** Check the password with PAM. Returns the new session token, or null. */
export async function signIn(username: string, password: string, deviceId = "default") {
  const bridge = await Bridge.login(username, password);
  if (!bridge) return null;
  endDevice(username, deviceId); // signing in again replaces the old session
  const token = randomBytes(32).toString("base64url");
  bridge.onClose = () => sessions.delete(token);
  sessions.set(token, { username, deviceId, bridge, lastSeen: Date.now() });
  return { token, admin: bridge.admin };
}

export function findSession(token: string | undefined): Session | null {
  const s = token ? sessions.get(token) : undefined;
  if (!s || s.bridge.closed) return null;
  if (Date.now() - s.lastSeen > IDLE_MS) {
    end(token!);
    return null;
  }
  s.lastSeen = Date.now();
  return s;
}

export function signOut(token: string | undefined) {
  if (token) end(token);
}

export function endDevice(username: string, deviceId: string) {
  for (const [token, s] of sessions) {
    if (s.username === username && s.deviceId === deviceId) end(token);
  }
}

export function activeDevices(username: string): Set<string> {
  return new Set([...sessions.values()].filter((s) => s.username === username).map((s) => s.deviceId));
}
