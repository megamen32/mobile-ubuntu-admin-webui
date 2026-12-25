#!/usr/bin/env node
"use strict";
/**
 * Session bridge: the process that does the work for one signed-in user.
 *
 * The web server never touches the system on a user's behalf. On sign-in it
 * runs `su -c "node bridge.cjs <nonce>" -- <user>`, so PAM checks the password
 * and this process starts with that user's uid, groups and limits. Everything
 * the user does in the UI is sent here as one JSON message per line on stdin,
 * and the answers go back on stdout.
 *
 * Root is reached only through sudo: the "elevate" message starts a second
 * copy of this file under sudo, and messages marked `root` are passed to it.
 *
 * Plain CommonJS with no build step, because it runs outside Next.js.
 */
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const nonce = process.argv[2] || "";
const isRootBridge = process.argv[3] === "--root";
const MAX_OUTPUT = 10 * 1024 * 1024;

if (process.getuid() === 0 && !isRootBridge) process.exit(4);

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const streams = new Map(); // id -> { input?, resize?, kill }
let root = null; // the bridge running under sudo
let ready = false;

const home = os.userInfo().homedir;
try { process.chdir(home); } catch { process.chdir("/"); }

/* ---------- operations ---------- */

function exec({ cmd, cwd, timeout }) {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", cmd], {
      cwd: cwd || undefined,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const out = { stdout: [], stderr: [] };
    let size = 0;
    let timedOut = false;
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout || 30_000);
    for (const name of ["stdout", "stderr"]) {
      child[name].on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) kill();
        else out[name].push(chunk);
      });
    }
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout: "", stderr: err.message, exitCode: 1 });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(out.stdout).toString("utf8"),
        stderr: timedOut ? "Timeout" : Buffer.concat(out.stderr).toString("utf8"),
        exitCode: timedOut ? 124 : code ?? 1,
      });
    });
  });
}

/** Long-running command whose output is streamed, e.g. `journalctl -f`. */
function stream({ id, argv }) {
  const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const end = (code) => {
    if (streams.delete(id)) send({ id, event: "exit", code });
  };
  child.stdout.on("data", (d) => send({ id, event: "data", data: d.toString("base64") }));
  child.stderr.on("data", (d) => send({ id, event: "stderr", data: d.toString("base64") }));
  child.on("error", () => end(127));
  child.on("close", (code) => end(code ?? 0));
  streams.set(id, { kill: () => process.kill(-child.pid, "SIGTERM") });
  return {};
}

/** Interactive login shell on a pseudo-terminal. */
function openPty({ id, cols, rows }) {
  const pty = require("node-pty");
  const shell = os.userInfo().shell || "/bin/bash";
  const proc = pty.spawn(shell, ["-l"], {
    name: "xterm-256color",
    cols: cols || 80,
    rows: rows || 24,
    cwd: home,
    env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", SHLVL: "0" },
  });
  proc.onData((data) => send({ id, event: "data", data: Buffer.from(data).toString("base64") }));
  proc.onExit(({ exitCode }) => {
    if (streams.delete(id)) send({ id, event: "exit", code: exitCode });
  });
  streams.set(id, {
    input: (data) => proc.write(data),
    resize: (c, r) => proc.resize(c, r),
    kill: () => proc.kill(),
  });
  return { shell };
}

const expand = (p) => (p === "~" || p.startsWith("~/") ? path.join(home, p.slice(1)) : p);

const files = {
  async stat({ path: p }) {
    const s = await fs.promises.stat(expand(p));
    return { size: s.size, mtime: s.mtimeMs, isDir: s.isDirectory(), isFile: s.isFile() };
  },
  async list({ path: p }) {
    const entries = [];
    for (const e of await fs.promises.readdir(expand(p), { withFileTypes: true })) {
      try {
        const s = await fs.promises.stat(path.join(expand(p), e.name));
        entries.push({
          name: e.name,
          isDir: s.isDirectory(),
          size: s.size,
          mtime: s.mtimeMs,
          mode: "0" + (s.mode & 0o777).toString(8),
        });
      } catch { /* dangling link or unreadable */ }
    }
    return { entries };
  },
  async read({ path: p, offset, length }) {
    const handle = await fs.promises.open(expand(p), "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return { data: buf.subarray(0, bytesRead).toString("base64") };
    } finally {
      await handle.close();
    }
  },
  async write({ path: p, data, append }) {
    await fs.promises.writeFile(expand(p), Buffer.from(data, "base64"), { flag: append ? "a" : "w" });
    return {};
  },
  async mkdir({ path: p }) {
    await fs.promises.mkdir(expand(p), { recursive: true });
    return {};
  },
  async remove({ path: p }) {
    await fs.promises.rm(expand(p), { recursive: true });
    return {};
  },
  async rename({ path: p, to }) {
    await fs.promises.rename(expand(p), expand(to));
    return {};
  },
};

/* ---------- sudo ---------- */

/**
 * Start the root bridge with sudo. The password is used once and not kept.
 * Resolves to false when this user may not use sudo.
 */
async function elevate({ password }) {
  const passwordless = (await exec({ cmd: "sudo -n true", timeout: 5000 })).exitCode === 0;
  const args = passwordless ? ["-n"] : ["-S", "-p", ""];
  return new Promise((resolve) => {
    const child = spawn("sudo", [...args, "--", process.execPath, __filename, nonce, "--root"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!ok) child.stdin.end(); // sudo runs as root, so it can't be killed from here
      resolve({ admin: ok });
    };
    const timer = setTimeout(() => finish(false), 10_000);
    child.stdin.on("error", () => {});
    child.on("error", () => finish(false));
    child.on("exit", () => {
      finish(false);
      if (root === child) { root = null; send({ event: "root-gone" }); }
    });
    readLines(child.stdout, (line) => {
      if (done) { process.stdout.write(line + "\n"); return; }
      if (line === `ready ${nonce}`) child.stdin.write(JSON.stringify({ id: 0, op: "ping" }) + "\n");
      else if (line.startsWith('{"id":0,')) { root = child; finish(true); }
    });
    if (!passwordless) child.stdin.write(password + "\n");
  });
}

/* ---------- protocol ---------- */

function readLines(input, onLine) {
  let rest = [];
  input.on("data", (chunk) => {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf(10, start)) !== -1) {
      rest.push(chunk.subarray(start, nl));
      onLine(Buffer.concat(rest).toString("utf8"));
      rest = [];
      start = nl + 1;
    }
    if (start < chunk.length) rest.push(chunk.subarray(start));
  });
}

const ops = {
  ping: () => ({ uid: process.getuid(), home }),
  exec, stream, elevate,
  pty: openPty,
  input: ({ target, data }) => { streams.get(target)?.input?.(data); return {}; },
  resize: ({ target, cols, rows }) => { streams.get(target)?.resize?.(cols, rows); return {}; },
  kill: ({ target }) => { try { streams.get(target)?.kill(); } catch { /* gone */ } return {}; },
  ...files,
};

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { msg = null; }
  if (!msg || typeof msg !== "object" || !Object.hasOwn(ops, msg.op)) {
    // Before the first valid message this line can only be the password, which
    // means PAM let the user in without asking for it. Refuse that.
    if (!ready) process.exit(3);
    return;
  }
  ready = true;
  if (msg.root && !isRootBridge) {
    if (root) root.stdin.write(line + "\n");
    else send({ id: msg.id, error: "Administrator access required", code: "ENOADMIN" });
    return;
  }
  try {
    send({ id: msg.id, result: await ops[msg.op](msg) });
  } catch (err) {
    send({ id: msg.id, error: err.message, code: err.code });
  }
}

function shutdown() {
  for (const s of streams.values()) { try { s.kill(); } catch { /* gone */ } }
  root?.stdin.end();
  process.exit(0);
}

readLines(process.stdin, handle);
process.stdin.on("end", shutdown);
process.stdin.on("error", shutdown);
process.stdout.on("error", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
process.stdout.write(`ready ${nonce}\n`);
