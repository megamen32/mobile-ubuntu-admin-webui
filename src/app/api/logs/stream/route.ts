import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { sinceArg, streamJournal } from "@/lib/journal";
import { getServerContext } from "@/lib/server-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

/**
 * GET /api/logs/stream?since=1h&priority=err&unit=nginx&lines=50
 *
 * SSE stream of `journalctl -f` on the selected server.
 */
export async function GET(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const ctx = await getServerContext(req, auth.session);
  if (ctx instanceof NextResponse) return ctx;

  const sp = req.nextUrl.searchParams;
  const lines = Math.min(500, Math.max(0, Number(sp.get("lines") || 50)));
  const unit = sp.get("unit")?.replace(/[^a-zA-Z0-9_.@-]/g, "");
  const priority = sp.get("priority");
  const args = ["-o", "short-iso", sinceArg(sp.get("since") || "1h")];
  if (priority) args.push(`--priority=${priority}`);
  if (unit) args.push(`--unit=${unit}`);

  return streamJournal(req, auth.session, ctx, args, lines, unit);
}
