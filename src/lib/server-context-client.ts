"use client";

import { useSyncExternalStore } from "react";

/**
 * Client-side server context.
 *
 * The selected server ID is stored in localStorage and sent as
 * `X-Server-Id` header on every API request (serverFetch, apiClient).
 * A tab keeps the server it was opened with, even if another tab switches.
 *
 * Default: "local" (the host running this app).
 */

const STORAGE_KEY = "ub-admin:server-id";

let currentServerId: string = "local";
const listeners = new Set<() => void>();

function readFromStorage(): string {
  if (typeof window === "undefined") return "local";
  try {
    return localStorage.getItem(STORAGE_KEY) || "local";
  } catch {
    return "local";
  }
}

function writeToStorage(id: string) {
  currentServerId = id;
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(STORAGE_KEY, id);
    } catch { /* ignore */ }
  }
  listeners.forEach(fn => fn());
}

// Initialize from storage on module load (client-side)
if (typeof window !== "undefined") {
  currentServerId = readFromStorage();
}

export function getCurrentServerId(): string {
  return currentServerId;
}

export function setCurrentServerId(id: string) {
  writeToStorage(id);
  // Dispatch event so apiClient can pick up the change
  window.dispatchEvent(new CustomEvent("ub-admin:server-changed", { detail: { id } }));
}

export function subscribeToServer(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

// Routes that work on the selected server
const SERVER_ROUTES = /^\/api\/(files|logs|notifications\/failed-services|processes|pty|services|system|terminal|ufw)\b/;

let serverError: string | null = null;

function setServerError(message: string | null) {
  if (message === serverError) return;
  serverError = message;
  listeners.forEach(fn => fn());
}

/**
 * fetch() for everything that happens on the selected server. A plain fetch
 * doesn't name the server, so it would act on the host of the panel.
 */
export async function serverFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (currentServerId !== "local") headers.set("X-Server-Id", currentServerId);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 502) {
    const body = await res.clone().json().catch(() => null);
    if (body?.serverUnavailable) setServerError(body.error);
  } else if (res.ok && SERVER_ROUTES.test(url)) {
    setServerError(null);
  }
  return res;
}

/** Why the selected server can't be used right now, or null. */
export function useServerError(): string | null {
  return useSyncExternalStore(subscribeToServer, () => serverError, () => null);
}

/**
 * React hook — returns current server ID and a setter.
 * Re-renders when server changes.
 */
export function useCurrentServer(): [string, (id: string) => void] {
  const serverId = useSyncExternalStore(
    subscribeToServer,
    () => currentServerId,
    () => "local"
  );

  return [serverId, setCurrentServerId];
}
