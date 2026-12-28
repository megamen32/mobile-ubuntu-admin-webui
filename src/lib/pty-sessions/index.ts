import { randomUUID } from "crypto";
import type { ClientChannel } from "ssh2";
import type { Bridge } from "@/lib/bridge";
import { getConnection, openShell, type SshServerConfig } from "@/lib/ssh-pool";

/**
 * In-process PTY session manager — supports both local (user's bridge) and remote (SSH shell).
 *
 * Each session has an abstract "transport" with a uniform interface:
 *  - write(data): send keystrokes
 *  - resize(cols, rows): resize terminal
 *  - kill(): terminate
 *  - onData(cb): receive output
 *  - onExit(cb): process exited
 *
 * Local transport is a PTY opened by the user's bridge, so the shell is theirs.
 * Remote transport uses ssh2 shell() channel.
 *
 * Sessions are keyed by sessionId. Buffer + waiters work the same for both.
 */

interface PtyTransport {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (code: number | null, signal?: string) => void): void;
}

export interface PtySession {
  id: string;
  username: string;
  mode: "local" | "remote";
  serverId: string;
  serverName?: string;
  transport: PtyTransport;
  buffer: string;
  waiters: Array<{
    resolve: (data: string) => void;
    timer: NodeJS.Timeout;
  }>;
  exitCode: number | null;
  lastActivity: number;
  createdAt: number;
}

const MAX_BUFFER = 64 * 1024;
const POLL_TIMEOUT_MS = 25_000;
const IDLE_REAP_MS = 30 * 60 * 1000;

const sessions = new Map<string, PtySession>();

let reaperStarted = false;
function startReaper() {
  if (reaperStarted) return;
  reaperStarted = true;
  setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.lastActivity > IDLE_REAP_MS) {
        try { s.transport.kill(); } catch { /* ignore */ }
        sessions.delete(id);
      }
    }
  }, 60_000).unref();
}

/** Create a local PTY session in the user's bridge */
async function createLocalTransport(bridge: Bridge, cols: number, rows: number): Promise<PtyTransport> {
  let emitData: (data: string) => void = () => {};
  let emitExit: (code: number | null) => void = () => {};
  const early: string[] = [];
  let hasListener = false;
  const decoder = new TextDecoder();
  const pty = await bridge.pty(cols, rows, {
    onData: (chunk) => {
      const data = decoder.decode(chunk, { stream: true });
      if (hasListener) emitData(data);
      else early.push(data);
    },
    onExit: (code) => emitExit(code),
  });
  return {
    write: pty.write,
    resize: pty.resize,
    kill: pty.kill,
    onData: (cb) => {
      emitData = cb;
      hasListener = true;
      early.splice(0).forEach(cb);
    },
    onExit: (cb) => { emitExit = cb; },
  };
}

/** Create a remote PTY session using ssh2 shell channel */
async function createRemoteTransport(
  server: SshServerConfig,
  cols: number,
  rows: number
): Promise<PtyTransport> {
  const conn = await getConnection(server);
  const stream = await openShell(conn, {
    cols: cols || 80,
    rows: rows || 24,
  });

  return {
    write: (data) => {
      try { stream.write(data); } catch { /* ignore */ }
    },
    resize: (cols, rows) => {
      try {
        // ssh2 uses setWindow on the channel
        (stream as ClientChannel).setWindow(rows, cols, 480, 640);
      } catch { /* ignore */ }
    },
    kill: () => {
      try { stream.close(); } catch { /* ignore */ }
      try { stream.destroy(); } catch { /* ignore */ }
    },
    onData: (cb) => {
      stream.on("data", (chunk: Buffer) => cb(chunk.toString("utf8")));
    },
    onExit: (cb) => {
      stream.on("close", (code: number, signal: any) => {
        cb(code ?? 0, signal ? String(signal) : undefined);
      });
      stream.on("exit", (code: number, signal: any) => {
        cb(code ?? 0, signal ? String(signal) : undefined);
      });
    },
  };
}

/** Create a new session (local or remote) */
export async function createSession(
  id: string,
  username: string,
  bridge: Bridge,
  cols: number,
  rows: number,
  server?: SshServerConfig
): Promise<PtySession> {
  if (sessions.has(id)) throw new Error("Terminal session id is already in use");

  let transport: PtyTransport;
  let mode: "local" | "remote" = "local";
  let serverName: string | undefined;

  if (server) {
    mode = "remote";
    serverName = server.name;
    transport = await createRemoteTransport(server, cols, rows);
  } else {
    transport = await createLocalTransport(bridge, cols, rows);
  }

  const session: PtySession = {
    id,
    username,
    mode,
    serverId: server?.id ?? "local",
    serverName,
    transport,
    buffer: "",
    waiters: [],
    exitCode: null,
    lastActivity: Date.now(),
    createdAt: Date.now(),
  };
  sessions.set(id, session);

  // Wire up transport events
  session.transport.onData((data) => {
    session.lastActivity = Date.now();
    session.buffer += data;
    if (session.buffer.length > MAX_BUFFER) {
      session.buffer = session.buffer.slice(-MAX_BUFFER);
    }
    while (session.waiters.length > 0) {
      const w = session.waiters.shift()!;
      clearTimeout(w.timer);
      w.resolve(data);
    }
  });

  session.transport.onExit((exitCode) => {
    session.exitCode = exitCode ?? -1;
    while (session.waiters.length > 0) {
      const w = session.waiters.shift()!;
      clearTimeout(w.timer);
      w.resolve("");
    }
    setTimeout(() => sessions.delete(id), 60_000).unref();
  });

  startReaper();
  return session;
}

/** Find a terminal, but only for the user who opened it. */
export function getSession(id: string, username: string): PtySession | undefined {
  const s = sessions.get(id);
  return s?.username === username ? s : undefined;
}

export function writeInput(id: string, data: string): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.lastActivity = Date.now();
  try {
    s.transport.write(data);
    return true;
  } catch {
    return false;
  }
}

export function resizeSession(id: string, cols: number, rows: number): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  try {
    s.transport.resize(cols, rows);
    return true;
  } catch {
    return false;
  }
}

export function killSession(id: string): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  try { s.transport.kill(); } catch { /* ignore */ }
  while (s.waiters.length > 0) {
    const w = s.waiters.shift()!;
    clearTimeout(w.timer);
    w.resolve("");
  }
  sessions.delete(id);
  return true;
}

export function pollOutput(id: string): Promise<{ data: string; exit: boolean; remaining: string }> {
  return new Promise((resolve) => {
    const s = sessions.get(id);
    if (!s) {
      resolve({ data: "", exit: true, remaining: "" });
      return;
    }
    if (s.buffer.length > 0) {
      const data = s.buffer;
      s.buffer = "";
      resolve({ data, exit: s.exitCode !== null, remaining: "" });
      return;
    }
    if (s.exitCode !== null) {
      resolve({ data: "", exit: true, remaining: "" });
      return;
    }
    const timer = setTimeout(() => {
      const idx = s.waiters.findIndex(w => w.timer === timer);
      if (idx >= 0) s.waiters.splice(idx, 1);
      resolve({ data: "", exit: s.exitCode !== null, remaining: "" });
    }, POLL_TIMEOUT_MS);

    s.waiters.push({
      resolve: (data: string) => {
        const buffered = s.buffer;
        s.buffer = "";
        resolve({ data: data + buffered, exit: s.exitCode !== null, remaining: "" });
      },
      timer,
    });
  });
}

export function makeSessionId(): string {
  return randomUUID();
}
