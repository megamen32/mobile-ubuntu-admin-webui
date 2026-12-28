import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { createSession, makeSessionId, getSession } from "@/lib/pty-sessions";
import { getServerContext } from "@/lib/server-context";
import { rateLimiter, rateLimitedResponse, getClientIp } from "@/lib/rate-limiter";
import { recordAudit } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ptyLimiter = rateLimiter({
  windowMs: 60_000,
  max: 10,
  keyPrefix: "pty-connect",
});

/**
 * POST /api/pty/connect
 *   { cols, rows, sessionId? }
 * Returns { sessionId, shell, mode, serverName }
 *
 * Creates a new PTY session, or reuses sessionId if it is on the selected server.
 * If X-Server-Id is set, opens an SSH shell there.
 */
export async function POST(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok || !auth.username) return unauthorized();

  const ip = getClientIp(req);
  const rl = ptyLimiter.check(ip);
  if (!rl.ok) {
    return rateLimitedResponse(rl.retryAfterMs, "Too many PTY sessions created. Try again later.");
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  const cols = Number(body.cols) || 80;
  const rows = Number(body.rows) || 24;

  const ctx = await getServerContext(req, auth.session);
  if (ctx instanceof NextResponse) return ctx;

  // Reuse the terminal only if it is on the server that is selected now
  let session = body.sessionId ? getSession(String(body.sessionId), auth.username) : undefined;
  if (session?.serverId !== ctx.serverId) session = undefined;
  const isNew = !session;
  if (!session) {
    try {
      session = await createSession(makeSessionId(), auth.username, auth.session.bridge, cols, rows, ctx.server);
    } catch (e: any) {
      return NextResponse.json(
        { error: e?.message || "Failed to create PTY session" },
        { status: 500 }
      );
    }
  }
  const sessionId = session.id;

  if (isNew) {
    await recordAudit({
      username: auth.username,
      action: "pty.connect",
      target: sessionId,
      ip,
      meta: {
        cols, rows,
        mode: session.mode,
        server: session.serverName,
      },
    });
  }

  return NextResponse.json({
    sessionId,
    shell: session.serverName || auth.username,
    cols,
    rows,
    mode: session.mode,
    serverName: session.serverName,
  });
}
