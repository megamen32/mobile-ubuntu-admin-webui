import { NextRequest, NextResponse } from "next/server";
import { checkAuth, unauthorized } from "@/lib/api-auth";
import { getServerContext } from "@/lib/server-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One value or line per item, in the order read below.
const SCRIPT = `
uname -n; uname -sr; uname -m
cat /proc/uptime /proc/loadavg
getconf _NPROCESSORS_ONLN
awk '/^MemTotal:/{print $2}' /proc/meminfo
awk '/^MemAvailable:/{print $2}' /proc/meminfo
df -hP / | tail -1
. /etc/os-release && echo "$PRETTY_NAME"
`;

/**
 * GET /api/system
 *   Returns basic system info (hostname, uptime, load, memory, disk) of the selected server.
 */
export async function GET(req: NextRequest) {
  const auth = checkAuth(req);
  if (!auth.ok) return unauthorized();

  const ctx = await getServerContext(req, auth.session);
  if (ctx instanceof NextResponse) return ctx;

  const r = await ctx.exec(SCRIPT, { timeout: 10_000 });
  const [hostname, platform, arch, uptime, load, cpus, totalKb, availableKb, df, distro] = r.stdout.split("\n");
  if (!df) return NextResponse.json({ error: r.stderr || "Can't read system info" }, { status: 500 });
  const [, size, used, avail, percent] = df.split(/\s+/);

  return NextResponse.json({
    hostname,
    platform,
    arch,
    uptime: parseFloat(uptime),
    loadavg: load.split(" ").slice(0, 3).map(Number),
    cpus: Number(cpus),
    totalMem: Number(totalKb) * 1024,
    freeMem: Number(availableKb) * 1024,
    disk: { size, used, avail, percent },
    distro: distro || undefined,
    ts: Date.now(),
  });
}
