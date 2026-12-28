import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { streamJournal } from "@/lib/journal";
import { getServerContext } from "@/lib/server-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

/**
 * GET /api/services/[name]/logs/stream?lines=50
 *
 * SSE stream of `journalctl -u <name> -f`, in the format of /api/logs/stream.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ name: string }> }
) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const ctx = await getServerContext(req, auth.session);
  if (ctx instanceof NextResponse) return ctx;

  const unit = (await params).name.replace(/[^a-zA-Z0-9_.@-]/g, "");
  if (!unit) return NextResponse.json({ error: "Invalid unit name" }, { status: 400 });
  const lines = Math.min(500, Math.max(0, Number(req.nextUrl.searchParams.get("lines") || 50)));

  return streamJournal(req, auth.session, ctx, [`--unit=${unit}`, "-o", "cat"], lines, unit);
}
