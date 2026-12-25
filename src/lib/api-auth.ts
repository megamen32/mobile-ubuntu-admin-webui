import { NextRequest, NextResponse } from "next/server";
import { findSession, SESSION_COOKIE, type Session } from "@/lib/sessions";

/**
 * Every API route calls this first. A request is accepted only with the cookie
 * of a live session, which exists only after PAM accepted the password.
 */
export function checkAuth(
  req: NextRequest
): { ok: true; username: string; session: Session } | { ok: false; username?: undefined; session?: undefined } {
  if (!isSameOrigin(req)) return { ok: false };
  const session = findSession(req.cookies.get(SESSION_COOKIE)?.value);
  return session ? { ok: true, username: session.username, session } : { ok: false };
}

/** Cookies are sent automatically, so changes must come from our own pages. */
function isSameOrigin(req: NextRequest): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = req.headers.get("origin");
  if (!origin) return true; // not a browser
  try {
    return new URL(origin).host === req.headers.get("host");
  } catch {
    return false;
  }
}

/** Cookie settings shared by sign-in and sign-out. */
export function sessionCookie(req: NextRequest) {
  const proto = req.headers.get("x-forwarded-proto") || req.nextUrl.protocol.replace(":", "");
  return { httpOnly: true, sameSite: "strict", secure: proto === "https", path: "/" } as const;
}

export function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
