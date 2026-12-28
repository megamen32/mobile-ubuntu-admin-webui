import type { ClientChannel } from "ssh2";
import type { BridgeStream } from "@/lib/bridge";
import { generateMockLogs } from "@/lib/mock-data";
import { hasJournalctl } from "@/lib/server-exec";
import type { ServerContext } from "@/lib/server-context";
import type { Session } from "@/lib/sessions";
import { shellQuote } from "@/lib/utils";

/** journalctl's --since for the UI's "15m", "1h", "7d"; other values go as they are. */
export function sinceArg(since: string): string {
  return `--since=${/^\d+[mhd]$/.test(since) ? "-" : ""}${since}`;
}

/** True when there is no journal to read and sample data is shown instead. Never for a remote server. */
export async function journalIsMock(ctx: ServerContext): Promise<boolean> {
  return ctx.mode === "local" && !(await hasJournalctl());
}

/** Follow `journalctl` on the selected server as server-sent events. */
export function streamJournal(
  req: Request,
  session: Session,
  ctx: ServerContext,
  args: string[],
  initialLines: number,
  unit?: string
): Response {
  const encoder = new TextEncoder();
  const command = ["journalctl", "-f", "--no-pager", "-n", String(initialLines), ...args];

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let child: BridgeStream | null = null;
      let channel: ClientChannel | null = null;
      let mockTimer: NodeJS.Timeout | null = null;

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch { /* client gone */ }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        child?.kill();
        channel?.close(); // the connection itself is pooled
        if (mockTimer) clearTimeout(mockTimer);
        try { controller.close(); } catch { /* already closed */ }
      };
      req.signal.addEventListener("abort", close);

      let rest = "";
      const onData = (chunk: Buffer) => {
        rest += chunk.toString("utf8");
        const lines = rest.split("\n");
        rest = lines.pop() || "";
        for (const line of lines) if (line.trim()) send("log", { line, ts: Date.now() });
      };
      const onStderr = (chunk: Buffer) => console.warn(`[journal ${ctx.serverName}]`, chunk.toString("utf8"));
      const onExit = (code: number | null) => { send("status", { status: "exited", code }); close(); };

      send("status", { status: "starting", server: ctx.serverName });

      if (await journalIsMock(ctx)) {
        send("status", { status: "mock", message: "journald not running, generating mock data" });
        const mock = (count: number) => {
          for (const line of generateMockLogs(count, unit).reverse()) send("log", { line, ts: Date.now(), mock: true });
        };
        const tick = () => { mock(1); if (!closed) mockTimer = setTimeout(tick, 1000 + Math.random() * 3000); };
        mock(initialLines);
        mockTimer = setTimeout(tick, 1500);
        if (closed) clearTimeout(mockTimer);
        return;
      }

      if (ctx.conn) {
        try {
          ctx.conn.exec(command.map(shellQuote).join(" "), (err, ch) => {
            if (err) { send("error", { error: err.message }); return close(); }
            channel = ch;
            ch.on("data", onData);
            ch.stderr.on("data", onStderr);
            ch.on("close", onExit);
            if (closed) ch.close(); // the client left while we were starting
          });
        } catch (e: any) {
          send("error", { error: e?.message });
          close();
        }
        return;
      }

      child = session.bridge.stream(command, { onData, onStderr, onExit }, session.bridge.admin);
      if (closed) child.kill();
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
