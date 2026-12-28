import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { getFsProvider } from "@/lib/fs-provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/files/download?path=/etc/nginx/nginx.conf
 *   Returns file content as downloadable blob.
 *   Supports multi-server via SFTP.
 */
export async function GET(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const sp = req.nextUrl.searchParams;
  const target = sp.get("path") || "/";
  const basename = target.split("/").pop() || "file.txt";

  try {
    const provider = await getFsProvider(req, auth.session);
    if (provider instanceof NextResponse) return provider;

    return new NextResponse(await provider.download(target), {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${basename.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
      },
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Download failed" }, { status: 500 });
  }
}
