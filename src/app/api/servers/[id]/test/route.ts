import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { testServer } from "@/lib/server-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/servers/[id]/test — connect and report { ok, latencyMs } or { ok: false, error } */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const { id } = await params;
  const result = await testServer(id, auth.session);
  if (!result) return NextResponse.json({ ok: false, error: "Server not found" }, { status: 404 });
  await db.server.update({
    where: { id },
    data: { lastOk: result.ok, ...(result.ok && { lastSeen: new Date() }) },
  }).catch(() => { /* deleted meanwhile */ });
  return NextResponse.json(result);
}
