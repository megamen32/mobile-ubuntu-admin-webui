import { NextRequest, NextResponse } from "next/server";
import { checkAuth, sessionCookie, unauthorized } from "@/lib/api-auth";
import { SESSION_COOKIE, signOut } from "@/lib/sessions";
import { recordAudit } from "@/lib/audit";
import { getClientIp } from "@/lib/rate-limiter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/auth/logout — ends the session and every process it started. */
export async function POST(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  signOut(req.cookies.get(SESSION_COOKIE)?.value);
  await recordAudit({ username: auth.username, action: "logout", ip: getClientIp(req) });

  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { ...sessionCookie(req), maxAge: 0 });
  return res;
}
