import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { getFsProvider } from "@/lib/fs-provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/files?path=/etc/nginx
 *   Returns directory listing or file content.
 *   Supports multi-server via X-Server-Id (SFTP for remote).
 *
 * POST /api/files
 *   { action: "mkdir"|"delete"|"rename", path, newPath? }
 */

// Local errors carry an errno name, SFTP errors a status number.
const isMissing = (e: any) => e?.code === "ENOENT" || e?.code === 2;
const isDenied = (e: any) => ["EACCES", "EPERM", 3].includes(e?.code);

export async function GET(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const sp = req.nextUrl.searchParams;
  let target = sp.get("path") || "/";
  if (!target.startsWith("/")) target = "/" + target;
  // Normalize — simple version that works for both local and SFTP paths
  target = target.replace(/\/+/g, "/").replace(/\/$/, "") || "/";

  try {
    const provider = await getFsProvider(req, auth.session);
    if (provider instanceof NextResponse) return provider;

    try {
      const entries = await provider.listDir(target);
      return NextResponse.json({ path: target, entries, mock: false, ts: Date.now() });
    } catch (listErr: any) {
      if (isMissing(listErr) || isDenied(listErr)) throw listErr;
      // Not a directory — maybe it's a file
      const { content, size, mtime } = await provider.readFile(target);
      return NextResponse.json({ path: target, content, size, mtime, isFile: true, mock: false, ts: Date.now() });
    }
  } catch (e: any) {
    if (isDenied(e)) return NextResponse.json({ error: `Permission denied: ${target}` }, { status: 403 });
    if (isMissing(e)) return NextResponse.json({ error: `Path not found: ${target}` }, { status: 404 });
    return NextResponse.json({ error: e?.message || "Can't read the path" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  try {
    const body = await req.json();
    const action = String(body.action || "");
    const target = String(body.path || "/");
    const newPath = body.newPath ? String(body.newPath) : undefined;

    const provider = await getFsProvider(req, auth.session);
    if (provider instanceof NextResponse) return provider;

    if (action === "mkdir") {
      await provider.mkdir(target);
      return NextResponse.json({ ok: true, ts: Date.now() });
    }
    if (action === "delete") {
      await provider.unlink(target);
      return NextResponse.json({ ok: true, ts: Date.now() });
    }
    if (action === "rename" && newPath) {
      await provider.rename(target, newPath);
      return NextResponse.json({ ok: true, ts: Date.now() });
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message ?? "File operation failed" }, { status: 500 });
  }
}
