import assert from "node:assert/strict";
import { chmodSync, existsSync, globSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";

// A stand-in for su(1): reads the password from stdin like PAM does, accepts
// only alice, and runs the command as the current user.
const dir = mkdtempSync(path.join(tmpdir(), "ubuntu-admin-test-"));
const PASSWORD = "correct:horse $(battery)";
writeFileSync(path.join(dir, "su"), `#!/bin/sh
IFS= read -r password
[ "$4" = alice ] && [ "$password" = '${PASSWORD}' ] || exit 1
exec sh -c "$2"
`);
writeFileSync(path.join(dir, "sudo"), "#!/bin/sh\nexit 1\n");
chmodSync(path.join(dir, "su"), 0o755);
chmodSync(path.join(dir, "sudo"), 0o755);
const realPath = process.env.PATH;
process.env.PATH = `${dir}:${realPath}`;
process.env.AUDIT_LOG_ENABLED = "false";
process.env.DATABASE_URL = `file:${dir}/none.db`;
process.env.RATE_LIMIT_LOGIN_PER_WINDOW = "3";

const login = await import("@/app/api/auth/login/route");
const logout = await import("@/app/api/auth/logout/route");
const exec = await import("@/app/api/terminal/exec/route");
const files = await import("@/app/api/files/route");
const { SESSION_COOKIE } = await import("@/lib/sessions");

let ip = 0;
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://panel.test${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "panel.test", ...headers },
    body: JSON.stringify(body),
  });
const signIn = (username: string, password: string, from = `10.0.0.${++ip}`) =>
  login.POST(post("/api/auth/login", { username, password }, { "x-forwarded-for": from }));
const cookieOf = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";
const run = (cmd: string, headers = {}) => exec.POST(post("/api/terminal/exec", { cmd }, headers));

after(() => setTimeout(() => process.exit(), 200).unref());

test("a wrong, empty or missing password does not sign in", async () => {
  for (const [user, password, status] of [
    ["alice", "wrong", 401],
    ["alice", "", 400],
    ["bob", PASSWORD, 401],
    ["-l", PASSWORD, 401],
    ["alice", `${PASSWORD}\nx`, 401],
  ] as const) {
    const res = await signIn(user, password);
    assert.equal(res.status, status, `${user} / ${password}`);
    assert.equal(res.headers.get("set-cookie"), null);
  }
});

test("root can not sign in directly", async () => {
  assert.equal((await signIn("root", PASSWORD)).status, 401);
});

test("a password never reaches a shell", async () => {
  const marker = path.join(dir, "marker");
  assert.equal((await signIn("alice", `$(touch ${marker})\`touch ${marker}\``)).status, 401);
  assert.equal(existsSync(marker), false);
});

test("sign-in is refused when the password can not be checked", async () => {
  process.env.PATH = "/nonexistent";
  try {
    assert.equal((await signIn("alice", PASSWORD)).status, 401);
  } finally {
    process.env.PATH = `${dir}:${realPath}`;
  }
});

test("repeated attempts are blocked", async () => {
  for (let i = 0; i < 3; i++) await signIn("alice", `guess ${i}`, "10.9.9.9");
  assert.equal((await signIn("alice", "guess 4", "10.9.9.9")).status, 429);
});

test("the API needs a live session", async () => {
  const basic = "Basic " + Buffer.from(`alice:${PASSWORD}`).toString("base64");
  for (const headers of [{}, { authorization: basic }, { cookie: `${SESSION_COOKIE}=made-up` }]) {
    assert.equal((await run("echo ran", headers)).status, 401);
  }
  const query = new NextRequest(`http://panel.test/api/files?path=/&u=alice&p=${encodeURIComponent(PASSWORD)}`);
  assert.equal((await files.GET(query)).status, 401);
});

test("the right password opens a session, and signing out ends it", async () => {
  const res = await signIn("alice", PASSWORD);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie")!, /HttpOnly/i);
  assert.match(res.headers.get("set-cookie")!, /SameSite=strict/i);
  assert.equal((await res.json()).admin, false);
  const cookie = cookieOf(res);

  const ran = await run("echo 'it runs'; exit 3", { cookie });
  assert.deepEqual(await ran.json().then((r) => [r.stdout, r.exitCode]), ["it runs\n", 3]);

  // another site can not use the cookie
  assert.equal((await run("echo ran", { cookie, "sec-fetch-site": "same-site" })).status, 401);
  assert.equal((await run("echo ran", { cookie, origin: "https://evil.test" })).status, 401);
  assert.equal((await run("echo ran", { cookie, origin: "http://panel.test" })).status, 200);

  assert.equal((await logout.POST(post("/api/auth/logout", {}, { cookie }))).status, 200);
  assert.equal((await run("echo ran", { cookie })).status, 401);
});

test("every API route checks the session before anything else", () => {
  const open = ["route.ts", "health/route.ts", "auth/login/route.ts"];
  const root = path.resolve(import.meta.dirname, "../src/app/api");
  for (const file of globSync("**/route.ts", { cwd: root })) {
    if (open.includes(file)) continue;
    const handlers = readFileSync(path.join(root, file), "utf8").split(/export async function (?=GET|POST|PUT|PATCH|DELETE)/).slice(1);
    assert.ok(handlers.length > 0, file);
    for (const body of handlers) {
      assert.match(body, /\{\n  const auth = checkAuth\(req\);\n  if \(!auth\.ok[^\n]*\) return unauthorized\(\);/, file);
    }
  }
});
