"use client";

/**
 * What the browser remembers about the sign-in, for display only.
 *
 * The session itself is an HttpOnly cookie that scripts can't read, and the
 * password is never stored. The server ends a session after 30 days without
 * activity; `lastActivity` mirrors that for the UI.
 */

const STORAGE_KEY = "ub-admin:auth";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface AuthState {
  username: string;
  lastActivity: number; // epoch ms
  serverLabel?: string; // optional hostname label
}

export function getAuth(): AuthState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthState;
    if (!parsed.username) return null;
    if ("password" in parsed) {
      // left by versions that kept the password here
      localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    const age = Date.now() - (parsed.lastActivity ?? 0);
    if (age > SESSION_TTL_MS) {
      // expired — clear and force re-login
      localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function setAuth(username: string, serverLabel?: string) {
  const state: AuthState = {
    username,
    lastActivity: Date.now(),
    serverLabel,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  // Notify other tabs/components
  window.dispatchEvent(new Event("ub-admin:auth-changed"));
  return state;
}

export function touchAuth() {
  const cur = getAuth();
  if (!cur) return;
  cur.lastActivity = Date.now();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cur));
}

export function clearAuth() {
  localStorage.removeItem(STORAGE_KEY);
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("ub-admin:cache:")) localStorage.removeItem(key);
  }
  // API answers the service worker kept for offline use
  if ("caches" in window) {
    caches.keys().then((names) => names.filter((n) => n.includes("runtime")).forEach((n) => caches.delete(n)));
  }
  window.dispatchEvent(new Event("ub-admin:auth-changed"));
}

export async function signOut() {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => { /* offline */ });
  clearAuth();
}

/** Stable id of this browser, so that signing in again replaces its session. */
export function getDeviceId(): string {
  const KEY = "ub-admin:device-id";
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = `${navigator.userAgent.slice(0, 20)}-${Date.now().toString(36)}`;
    localStorage.setItem(KEY, id);
  }
  return id;
}

export function msUntilExpiry(): number {
  const a = getAuth();
  if (!a) return 0;
  const expires = a.lastActivity + SESSION_TTL_MS;
  return Math.max(0, expires - Date.now());
}

export const SESSION_TTL = SESSION_TTL_MS;
