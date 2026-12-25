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

    if (provider.isLocal) {
      const { bridge } = auth.session;
      const info = await bridge.stat(target);
      if (!info.isFile) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const chunks = bridge.read(target);
      const first = await chunks.next(); // report "permission denied" before streaming
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (first.value) controller.enqueue(first.value);
          if (first.done) controller.close();
        },
        async pull(controller) {
          const { value, done } = await chunks.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
      });
      return new NextResponse(body, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${basename.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
        },
      });
    }

    // SFTP mode
    const { content, size } = await provider.readFile(target);
    return new NextResponse(content, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${basename.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
        "Content-Length": String(size),
      },
    });
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Download failed" }, { status: 500 });
  }
}
