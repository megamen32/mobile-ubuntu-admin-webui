import { NextRequest } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import type { BridgeStream } from "@/lib/bridge";
import { hasJournalctl, hasSystemd } from "@/lib/server-exec";
import { generateMockLogs } from "@/lib/mock-data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 3600;

/**
 * GET /api/services/[name]/logs/stream?lines=50
 *
 * SSE stream of journalctl -u <name> -f output.
 * Same wire format as /api/logs/stream.
 */

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ name: string }> }
) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const { name } = await params;
  const safeName = name.replace(/[^a-zA-Z0-9_.@-]/g, "");
  if (!safeName) {
    return new Response(JSON.stringify({ error: "Invalid unit name" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const sp = req.nextUrl.searchParams;
  const initialLines = Math.min(500, Math.max(0, Number(sp.get("lines") || 50)));

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let child: BridgeStream | null = null;
      let mockTimer: NodeJS.Timeout | null = null;

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
          controller.enqueue(encoder.encode(payload));
        } catch { /* client gone */ }
      };

      const close = () => {
        if (closed) return;
        closed = true;
        if (child) {
          try { child.kill(); } catch { /* ignore */ }
          child = null;
        }
        if (mockTimer) {
          clearTimeout(mockTimer);
          mockTimer = null;
        }
        try { controller.close(); } catch { /* already closed */ }
      };

      send("status", { status: "starting", unit: safeName, lines: initialLines });

      (async () => {
        const onJournal = await hasJournalctl();
        const onSystemd = await hasSystemd();

        if (!onJournal || !onSystemd) {
          send("status", { status: "mock", message: "journald not running, generating mock data" });

          const backlog = generateMockLogs(initialLines, safeName);
          for (const line of backlog.reverse()) {
            send("log", { line, ts: Date.now(), mock: true });
          }
          send("status", { status: "following", mock: true });

          const tick = () => {
            if (closed) return;
            const newLogs = generateMockLogs(1, safeName);
            for (const line of newLogs) {
              send("log", { line, ts: Date.now(), mock: true });
            }
            mockTimer = setTimeout(tick, 1000 + Math.random() * 3000);
          };
          mockTimer = setTimeout(tick, 1500);
          return;
        }

        const args = ["journalctl", "-f", "-u", safeName, "--no-pager", "-o", "cat", "-n", String(initialLines)];

        send("status", { status: "following", mock: false });
        let buffer = "";
        const { bridge } = auth.session;
        child = bridge.stream(args, {
          onData(chunk) {
            buffer += chunk.toString("utf8");
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const line of lines) {
              if (line.trim()) send("log", { line, ts: Date.now() });
            }
          },
          onStderr(chunk) {
            console.warn("[sse logs] journalctl stderr:", chunk.toString("utf8"));
          },
          onExit(code) {
            send("status", { status: "exited", code });
            close();
          },
        }, bridge.admin);
        if (closed) child.kill(); // the client left while we were starting
      })();

      req.signal.addEventListener("abort", () => close());
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
