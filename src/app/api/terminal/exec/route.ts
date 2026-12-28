import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { getServerContext } from "@/lib/server-context";
import { shellQuote } from "@/lib/utils";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/terminal/exec
 *   { cmd: string, cwd: string, sessionId: string }
 * Returns { stdout, stderr, exitCode, cwd }
 *
 * Each request spawns a fresh `bash -c "<cmd>"` as the signed-in
 * user, or over SSH on the selected server.
 * Stateless per-command execution — well-suited to mobile (no full PTY).
 * cwd is passed by the client and persisted in localStorage for continuity.
 */

const MAX_CMD_MS = 30_000;
const MAX_OUTPUT = 256 * 1024;

export async function POST(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  try {
    const ctx = await getServerContext(req, auth.session);
    if (ctx instanceof NextResponse) return ctx;
    const { stdout: home } = await ctx.exec("printf %s \"$HOME\"");
    const body = await req.json();
    const cmd = String(body.cmd ?? "");
    const cwd = String(body.cwd || home);

    // Always handle cd specially — never shell out for it
    const trimmed = cmd.trim();
    if (trimmed.startsWith("cd ") || trimmed === "cd") {
      const target = trimmed.slice(3).trim();
      let newCwd = cwd;
      if (target === "" || target === "~") {
        newCwd = home;
      } else if (target.startsWith("/")) {
        newCwd = target;
      } else {
        newCwd = cwd === "/" ? "/" + target : cwd + "/" + target;
      }
      const r = await ctx.exec(`cd ${shellQuote(newCwd)} 2>&1`);
      if (r.exitCode === 0) return NextResponse.json({ stdout: "", stderr: "", exitCode: 0, cwd: newCwd });
      return NextResponse.json({
        stdout: "",
        stderr: `bash: cd: ${target}: ${r.exitCode === 255 ? r.stderr : "No such directory or no access"}\n`,
        exitCode: 1,
        cwd,
      });
    }

    // Exit/logout
    if (trimmed === "exit" || trimmed === "logout") {
      return NextResponse.json({
        stdout: "logout\n",
        stderr: "",
        exitCode: 0,
        cwd,
        exit: true,
      });
    }

    // Clear screen sentinel
    if (trimmed === "clear") {
      return NextResponse.json({ stdout: "", stderr: "", exitCode: 0, cwd, clear: true });
    }

    const r = await ctx.exec(`bash -c ${shellQuote(cmd)}`, { timeout: MAX_CMD_MS, cwd });

    let stdout = r.stdout;
    let stderr = r.stderr;
    if (stdout.length > MAX_OUTPUT) stdout = stdout.slice(0, MAX_OUTPUT) + "\n... [truncated]";
    if (stderr.length > MAX_OUTPUT) stderr = stderr.slice(0, MAX_OUTPUT) + "\n... [truncated]";

    return NextResponse.json({
      stdout,
      stderr,
      exitCode: r.exitCode,
      cwd,
      ts: Date.now(),
    });
  } catch (e: any) {
    return NextResponse.json(
      { error: e?.message ?? "exec failed", stdout: "", stderr: "", exitCode: 1, cwd: "/" },
      { status: 500 }
    );
  }
}
