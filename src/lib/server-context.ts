import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import type { Session } from "@/lib/sessions";
import { getConnection, execCommand, type SshServerConfig } from "@/lib/ssh-pool";

/**
 * Server context — determines which server a request targets.
 *
 * Two modes:
 *  1. "local" (default) — run commands on the host running this app
 *  2. "remote" — connect via SSH to a registered server
 *
 * The mode is determined by the `X-Server-Id` header (or ?server= query).
 * If absent or "local", we run locally. Otherwise we look up the server
 * config in the DB and SSH to it.
 *
 * Local commands run as the signed-in Linux user. `execRoot` needs sudo rights,
 * and `execAdmin` uses them when the user has them.
 * Saved servers belong to the user who added them.
 */

export interface ServerContext {
  mode: "local" | "remote";
  serverId?: string;
  serverName?: string;
  /** Execute a shell command */
  exec: (cmd: string, opts?: { timeout?: number; cwd?: string }) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /** Execute as root through sudo; fails when the user has no sudo rights */
  execRoot: ServerContext["exec"];
  /** Execute as root when the user may, otherwise as the user */
  execAdmin: ServerContext["exec"];
  /** Get connection (for PTY/SFTP operations that need raw SSH access) */
  getConnection?: () => Promise<any>;
}

/** Local server — special ID for the host running this app */
export const LOCAL_SERVER_ID = "local";

function localContext(session: Session, serverName = "local"): ServerContext {
  const { bridge } = session;
  return {
    mode: "local",
    serverId: LOCAL_SERVER_ID,
    serverName,
    exec: (cmd, opts) => bridge.exec(cmd, opts),
    execRoot: (cmd, opts) => bridge.exec(cmd, { ...opts, root: true }),
    execAdmin: (cmd, opts) => bridge.exec(cmd, { ...opts, root: bridge.admin }),
  };
}

function requestedServerId(req: NextRequest): string {
  return req.headers.get("x-server-id") || req.nextUrl.searchParams.get("server") || LOCAL_SERVER_ID;
}

/** Load a saved server of this user, with the SSH key read as this user. */
async function loadServer(id: string, session: Session): Promise<SshServerConfig | null> {
  const s = await db.server.findFirst({ where: { id, owner: session.username } });
  if (!s) return null;
  let privateKey: Buffer | undefined;
  if (s.authMethod === "key" && s.keyName) {
    const file = /^[/~]/.test(s.keyName) ? s.keyName : `~/.ssh/${s.keyName}`;
    privateKey = await session.bridge.readFile(file);
  }
  return {
    id: s.id,
    name: s.name,
    host: s.host,
    port: s.port,
    username: s.username,
    authMethod: s.authMethod as "password" | "key",
    password: s.password || undefined,
    privateKey,
    passphrase: s.passphrase || undefined,
  };
}

export async function getServerContext(req: NextRequest, session: Session): Promise<ServerContext> {
  const serverId = requestedServerId(req);
  if (serverId === LOCAL_SERVER_ID) return localContext(session);

  let server: SshServerConfig | null = null;
  try {
    server = await loadServer(serverId, session);
  } catch (e: any) {
    console.warn("[server-context] can't load server:", e?.message);
  }
  if (!server) return localContext(session, "local (fallback)");

  const exec: ServerContext["exec"] = async (cmd, opts) => execCommand(await getConnection(server!), cmd, opts);
  return {
    mode: "remote",
    serverId: server.id,
    serverName: server.name,
    exec,
    execRoot: (cmd, opts) => exec(`sudo ${cmd}`, opts),
    execAdmin: exec,
    getConnection: () => getConnection(server!),
  };
}

/** Helper for routes that need raw SSH connection (PTY, SFTP) */
export async function getSshConnection(
  req: NextRequest,
  session: Session
): Promise<{ conn: any; server: SshServerConfig } | null> {
  const serverId = requestedServerId(req);
  if (serverId === LOCAL_SERVER_ID) return null;
  try {
    const server = await loadServer(serverId, session);
    return server && { conn: await getConnection(server), server };
  } catch {
    return null;
  }
}
