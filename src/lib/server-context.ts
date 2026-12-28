import { NextRequest, NextResponse } from "next/server";
import type { Client } from "ssh2";
import { db } from "@/lib/db";
import type { Session } from "@/lib/sessions";
import { getConnection, execCommand, testConnection, type SshServerConfig } from "@/lib/ssh-pool";

/**
 * Server context — determines which server a request targets.
 *
 * Two modes:
 *  1. "local" (default) — run commands on the host running this app
 *  2. "remote" — connect via SSH to a registered server
 *
 * The mode is determined by the `X-Server-Id` header (or ?server= query).
 * If absent or "local", we run locally. Otherwise we look up the server
 * config in the DB and SSH to it, or answer with an error if that fails.
 *
 * Local commands run as the signed-in Linux user. `execRoot` needs sudo rights,
 * and `execAdmin` uses them when the user has them.
 * Saved servers belong to the user who added them.
 */

export interface ServerContext {
  mode: "local" | "remote";
  serverId: string;
  serverName: string;
  /** Execute a shell command */
  exec: (cmd: string, opts?: { timeout?: number; cwd?: string }) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /** Execute as root through sudo; fails when the user has no sudo rights */
  execRoot: ServerContext["exec"];
  /** Execute as root when the user may, otherwise as the user */
  execAdmin: ServerContext["exec"];
  /** Remote only: the open connection, for terminals, SFTP and streams */
  conn?: Client;
  server?: SshServerConfig;
}

/** Local server — special ID for the host running this app */
export const LOCAL_SERVER_ID = "local";

function localContext(session: Session): ServerContext {
  const { bridge } = session;
  return {
    mode: "local",
    serverId: LOCAL_SERVER_ID,
    serverName: "local",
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

/**
 * The selected server, connected. `null` means this host was selected.
 *
 * A saved server that is gone or can't be reached is an error for the user to
 * see. Never fall back to this host: people would change the wrong machine.
 */
async function connectSelected(
  req: NextRequest,
  session: Session
): Promise<{ conn: Client; server: SshServerConfig } | null | NextResponse> {
  const serverId = requestedServerId(req);
  if (serverId === LOCAL_SERVER_ID) return null;
  const fail = (error: string) => NextResponse.json({ error, serverUnavailable: true }, { status: 502 });

  let server: SshServerConfig | null;
  try {
    server = await loadServer(serverId, session);
  } catch (e: any) {
    return fail(`Can't load the selected server: ${e?.message}`);
  }
  if (!server) return fail("The selected server is not in your list. Choose another one.");
  try {
    return { conn: await getConnection(server), server };
  } catch (e: any) {
    return fail(`Can't connect to ${server.name}: ${e?.message}`);
  }
}

/**
 * Where to run commands for this request, or the error response to return:
 *   const ctx = await getServerContext(req, session);
 *   if (ctx instanceof NextResponse) return ctx;
 */
export async function getServerContext(req: NextRequest, session: Session): Promise<ServerContext | NextResponse> {
  const selected = await connectSelected(req, session);
  if (selected instanceof NextResponse) return selected;
  if (!selected) return localContext(session);

  const { conn, server } = selected;
  const exec: ServerContext["exec"] = (cmd, opts) => execCommand(conn, cmd, opts);
  return {
    mode: "remote",
    serverId: server.id,
    serverName: server.name,
    exec,
    execRoot: (cmd, opts) => exec(`sudo ${cmd}`, opts),
    execAdmin: exec,
    conn,
    server,
  };
}

/** Try a saved server; null when this user has no such server. */
export async function testServer(id: string, session: Session) {
  try {
    const server = await loadServer(id, session);
    return server && (await testConnection(server));
  } catch (e: any) {
    return { ok: false, error: e?.message || "Connection failed" };
  }
}
