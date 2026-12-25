import { NextRequest, NextResponse } from "next/server";
import { signIn, SESSION_COOKIE } from "@/lib/sessions";
import { sessionCookie } from "@/lib/api-auth";
import { rateLimiter, rateLimitedResponse, getClientIp } from "@/lib/rate-limiter";
import { recordAudit, getRequestInfo } from "@/lib/audit";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 5 failed attempts per 15 min per IP
const loginLimiter = rateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_LOGIN_PER_WINDOW) || 5,
  keyPrefix: "login",
});

/**
 * POST /api/auth/login
 * Body: { username, password, deviceId? }
 *
 * Signs in a Linux user of this host through PAM and sets the session cookie.
 * Root can not sign in directly; use an account with sudo. Rate-limited per IP.
 * Records to audit log on both success and failure.
 */
export async function POST(req: NextRequest) {
  const ip = getClientIp(req);

  // Rate limit check
  const rl = loginLimiter.check(ip);
  if (!rl.ok) {
    return rateLimitedResponse(rl.retryAfterMs, "Too many login attempts. Try again later.");
  }

  try {
    const body = await req.json();
    const { username, password, deviceId } = body;
    if (!username || !password) {
      return NextResponse.json({ error: "Username and password required" }, { status: 400 });
    }

    const signedIn =
      username === "root" ? null : await signIn(String(username), String(password), String(deviceId || "default"));

    if (!signedIn) {
      // Record failed attempt (but don't reset rate limiter — let it block)
      await recordAudit({
        username: String(username),
        action: "login.failed",
        ip,
        deviceId,
        result: "error",
        error: "invalid credentials",
      });
      return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
    }

    loginLimiter.reset(ip);

    // Register/update device session
    try {
      const { userAgent } = getRequestInfo(req);
      await db.deviceSession.upsert({
        where: {
          username_deviceId: {
            username: String(username),
            deviceId: deviceId || "default",
          },
        },
        update: {
          lastSeen: new Date(),
          ip,
          userAgent,
        },
        create: {
          username: String(username),
          deviceId: deviceId || "default",
          userAgent,
          ip,
        },
      });
    } catch { /* the device list is informational */ }

    await recordAudit({
      username: String(username),
      action: "login.success",
      ip,
      deviceId,
    });

    const res = NextResponse.json({ ok: true, username, admin: signedIn.admin, ts: Date.now() });
    // The server decides when the session ends; 400 days is the browser maximum.
    res.cookies.set(SESSION_COOKIE, signedIn.token, { ...sessionCookie(req), maxAge: 400 * 24 * 60 * 60 });
    return res;
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "Login failed" }, { status: 500 });
  }
}
