import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, globSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { NextRequest } from "next/server";
import ssh2 from "ssh2";

// A saved server must never be replaced by the host of the panel: not when it
// is down, not when it was deleted, and not because the UI forgot to name it.

const dir = mkdtempSync(path.join(tmpdir(), "ubuntu-admin-servers-"));
writeFileSync(path.join(dir, "su"), "#!/bin/sh\nread -r password\nexec sh -c \"$2\"\n");
writeFileSync(path.join(dir, "sudo"), "#!/bin/sh\nexit 1\n");
chmodSync(path.join(dir, "su"), 0o755);
chmodSync(path.join(dir, "sudo"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.AUDIT_LOG_ENABLED = "false";
process.env.DATABASE_URL = `file:${dir}/test.db`;

const root = path.resolve(import.meta.dirname, "..");
execFileSync(path.join(root, "node_modules/.bin/prisma"), ["db", "push", "--skip-generate"], { cwd: root, stdio: "ignore" });

const { db } = await import("@/lib/db");
const login = await import("@/app/api/auth/login/route");
const { SESSION_COOKIE } = await import("@/lib/sessions");

const file = path.join(dir, "local.txt");
const ids = { down: "", deleted: "no-such-server", up: "" };
let cookie = "";

// A remote server that reports the commands it gets instead of running them
const received: string[] = [];
const remote = new ssh2.Server({
  hostKeys: [generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey],
}, (client) => {
  client.on("error", () => { /* closed */ });
  client.on("authentication", (ctx) => ctx.accept());
  client.on("session", (accept) => accept().on("exec", (accept, _reject, { command }) => {
    received.push(command);
    const channel = accept();
    channel.write("from the remote server\n");
    channel.exit(0);
    channel.end();
  }));
});

const request = (url: string, serverId: string, init: { method?: string; body?: unknown } = {}) => {
  const form = init.body instanceof FormData;
  return new NextRequest(`http://panel.test${url}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { host: "panel.test", cookie, "x-server-id": serverId, ...(form ? {} : { "content-type": "application/json" }) },
    body: form ? (init.body as FormData) : init.body ? JSON.stringify(init.body) : undefined,
  });
};

before(async () => {
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
  const port = (remote.address() as AddressInfo).port;
  const server = (name: string, port: number) =>
    db.server.create({ data: { owner: "alice", name, host: "127.0.0.1", port, username: "x", authMethod: "password", password: "x" } });
  ids.down = (await server("down", 1)).id;
  ids.up = (await server("up", port)).id;
  const res = await login.POST(request("/api/auth/login", "local", { body: { username: "alice", password: "x" } }));
  cookie = `${SESSION_COOKIE}=${res.cookies.get(SESSION_COOKIE)!.value}`;
});
after(() => setTimeout(() => process.exit(), 200).unref());

// Routes about the panel itself, not about the selected server
const PANEL_ROUTES = /^(route|audit|auth|bookmarks|health|servers|sessions|notifications\/(subscribe|vapid)|pty\/(input|kill|output|resize))\b/;

test("a server that is down or deleted is an error in every section, and nothing happens on this host", async () => {
  const upload = () => {
    const form = new FormData();
    form.set("dest", dir);
    form.set("file", new File(["changed"], "local.txt"));
    return form;
  };
  const target = encodeURIComponent(file);
  const calls: Record<string, (() => [string, { method?: string; body?: unknown }?])[]> = {
    "files": [
      () => [`/api/files?path=${encodeURIComponent(dir)}`],
      () => ["/api/files", { body: { action: "delete", path: file } }],
      () => ["/api/files", { body: { action: "rename", path: file, newPath: `${file}.moved` } }],
      () => ["/api/files", { body: { action: "mkdir", path: path.join(dir, "made") } }],
    ],
    "files/download": [() => [`/api/files/download?path=${target}`]],
    "files/format": [() => ["/api/files/format", { body: { path: "a.json", content: "{}" } }]],
    "files/save": [() => ["/api/files/save", { body: { path: file, content: "changed" } }]],
    "files/upload": [() => ["/api/files/upload", { body: upload() }]],
    "logs": [() => ["/api/logs"]],
    "logs/stream": [() => ["/api/logs/stream"]],
    "notifications/failed-services": [() => ["/api/notifications/failed-services"]],
    "processes": [() => ["/api/processes"]],
    "processes/[pid]": [() => ["/api/processes/4194000", { method: "DELETE" }]],
    "pty/connect": [() => ["/api/pty/connect", { body: {} }]],
    "services": [() => ["/api/services"]],
    "services/[name]": [() => ["/api/services/ssh"], () => ["/api/services/ssh", { body: { action: "stop" } }]],
    "services/[name]/logs": [() => ["/api/services/ssh/logs"]],
    "services/[name]/logs/stream": [() => ["/api/services/ssh/logs/stream"]],
    "system": [() => ["/api/system"]],
    "terminal/complete": [() => ["/api/terminal/complete", { body: { line: "l" } }]],
    "terminal/exec": [() => ["/api/terminal/exec", { body: { cmd: `touch ${dir}/made` } }], () => ["/api/terminal/exec", { body: { cmd: "cd /" } }]],
    "ufw": [() => ["/api/ufw"], () => ["/api/ufw", { body: { action: "disable" } }]],
  };
  const routes = globSync("**/route.ts", { cwd: path.join(root, "src/app/api") })
    .map((f) => path.dirname(f)).filter((r) => r !== "." && !PANEL_ROUTES.test(r));
  assert.deepEqual(routes.sort(), Object.keys(calls).sort(), "every route that works on a server is covered here");

  writeFileSync(file, "untouched");
  for (const route of routes) {
    const handlers = await import(`@/app/api/${route}/route`);
    for (const call of calls[route]) {
      for (const id of [ids.down, ids.deleted]) {
        const [url, init] = call();
        const req = request(url, id, init);
        const res: Response = await handlers[req.method](req, { params: Promise.resolve({ name: "ssh", pid: "4194000" }) });
        assert.equal(res.status, 502, `${req.method} ${url}`);
        assert.match((await res.json()).error, id === ids.down ? /Can't connect to down/ : /not in your list/);
      }
    }
  }
  assert.equal(readFileSync(file, "utf8"), "untouched");
  assert.equal(existsSync(path.join(dir, "made")), false);
});

test("a server that is up gets the commands instead of this host", async () => {
  const exec = await import("@/app/api/terminal/exec/route");
  const res = await exec.POST(request("/api/terminal/exec", ids.up, { body: { cmd: `touch ${dir}/made`, cwd: "/$(id)" } }));
  assert.equal((await res.json()).stdout, "from the remote server\n");
  assert.match(received.at(-1)!, /^cd '\/\$\(id\)' && bash -c 'touch /);
  assert.equal(existsSync(path.join(dir, "made")), false);

  const files = await import("@/app/api/files/route");
  await files.POST(request("/api/files", ids.up, { body: { action: "delete", path: file } }));
  assert.match(received.at(-1)!, /^rm -r -- '.*local\.txt'/);
  assert.equal(existsSync(file), true);
});

test("another user's server is not available", async () => {
  await db.server.update({ where: { id: ids.up }, data: { owner: "bob" } });
  const system = await import("@/app/api/system/route");
  assert.equal((await system.GET(request("/api/system", ids.up))).status, 502);
});

test("this host works when it is selected", async () => {
  const system = await import("@/app/api/system/route");
  const info = await (await system.GET(request("/api/system", "local"))).json();
  assert.ok(info.hostname && info.totalMem > info.freeMem && info.cpus > 0 && info.disk.size, JSON.stringify(info));

  const download = await import("@/app/api/files/download/route");
  const bytes = Buffer.from([0, 255, 128, 10]);
  writeFileSync(file, bytes);
  const res = await download.GET(request(`/api/files/download?path=${encodeURIComponent(file)}`, "local"));
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
});

test("the UI names the server in every request that depends on it", () => {
  for (const f of globSync("src/{components,lib}/**/*.{ts,tsx}", { cwd: root })) {
    for (const [, url] of readFileSync(path.join(root, f), "utf8").matchAll(/\bfetch\(\s*["'`]\/api\/([^"'`]*)/g)) {
      assert.match(url, PANEL_ROUTES, `${f}: use serverFetch for /api/${url}`);
    }
  }
});
