import { spawn, type ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import path from "path";

/**
 * Client for bridge/bridge.cjs, the per-login process that runs as the
 * signed-in Linux user. See that file for the design.
 */

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface BridgeStream {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

interface StreamHandlers {
  onData(data: Buffer): void;
  onStderr?(data: Buffer): void;
  onExit(code: number | null): void;
}

interface Pending {
  root: boolean;
  resolve(value: any): void;
  reject(err: Error): void;
}

const LOGIN_TIMEOUT_MS = 15_000;
const CHUNK = 512 * 1024;
const NOBODY = 65534;
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class Bridge {
  /** True once sudo has accepted this user. */
  admin = false;
  closed = false;
  onClose: (() => void) | null = null;

  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private streams = new Map<number, StreamHandlers & { root: boolean }>();

  private constructor(child: ChildProcess) {
    this.child = child;
  }

  /**
   * Check the password with PAM and start a bridge as that user.
   * Returns null whenever anything at all goes wrong: no bridge, no login.
   */
  static async login(username: string, password: string): Promise<Bridge | null> {
    if (!/^[^\s:\0/-][^\s:\0/]*$/.test(username) || !password || /[\0\r\n]/.test(password)) return null;

    const nonce = randomBytes(16).toString("hex");
    const script = path.join(process.cwd(), "bridge", "bridge.cjs");
    const command = `exec ${quote(process.execPath)} ${quote(script)} ${nonce}`;

    // PAM lets root use `su` without a password, so when the panel itself runs
    // as root the check has to be started from an unprivileged uid.
    const asNobody = process.getuid?.() === 0 ? { uid: NOBODY, gid: NOBODY } : {};
    let child: ChildProcess;
    try {
      child = spawn("su", ["-c", command, "--", username], {
        stdio: ["pipe", "pipe", "pipe"],
        // Nothing from the panel's own environment reaches the user's session.
        // SHLVL stops bash from reading .bashrc because stdin is a socket.
        env: {
          PATH: process.env.PATH || DEFAULT_PATH,
          LANG: process.env.LANG || "C.UTF-8",
          SHLVL: "1",
        } as unknown as NodeJS.ProcessEnv,
        ...asNobody,
      });
    } catch {
      return null;
    }

    const bridge = new Bridge(child);
    const ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), LOGIN_TIMEOUT_MS);
      const settle = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
      child.once("error", () => settle(false));
      child.once("exit", () => settle(false));
      child.stderr!.resume();
      bridge.listen((line) => { if (line === `ready ${nonce}`) settle(true); });
    });
    child.stdin!.on("error", () => { /* reported through exit */ });
    child.stdin!.write(password + "\n");

    // The bridge exits here if the password line was never read by PAM.
    const ok = (await ready) && (await bridge.call("ping").then(() => true, () => false));
    if (!ok) {
      bridge.close();
      return null;
    }
    bridge.admin = await bridge.call("elevate", { password }).then((r) => r.admin, () => false);
    return bridge;
  }

  private listen(onPlainLine: (line: string) => void) {
    let rest: Buffer[] = [];
    this.child.stdout!.on("data", (chunk: Buffer) => {
      let start = 0;
      let nl: number;
      while ((nl = chunk.indexOf(10, start)) !== -1) {
        rest.push(chunk.subarray(start, nl));
        const line = Buffer.concat(rest).toString("utf8");
        rest = [];
        start = nl + 1;
        let msg: any = null;
        try { msg = JSON.parse(line); } catch { /* shell or PAM text */ }
        if (msg && typeof msg === "object") this.dispatch(msg);
        else onPlainLine(line);
      }
      if (start < chunk.length) rest.push(chunk.subarray(start));
    });
    const gone = () => this.handleClose();
    this.child.on("exit", gone);
    this.child.on("error", gone);
  }

  private dispatch(msg: any) {
    if (msg.event === "root-gone") {
      this.admin = false;
      this.failAll(new Error("sudo session ended"), true);
      return;
    }
    if (msg.event) {
      const s = this.streams.get(msg.id);
      if (msg.event === "data") s?.onData(Buffer.from(msg.data, "base64"));
      else if (msg.event === "stderr") s?.onStderr?.(Buffer.from(msg.data, "base64"));
      else if (msg.event === "exit") {
        this.streams.delete(msg.id);
        s?.onExit(msg.code);
      }
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error !== undefined) p.reject(Object.assign(new Error(msg.error), { code: msg.code }));
    else p.resolve(msg.result);
  }

  private failAll(err: Error, rootOnly = false) {
    for (const [id, p] of this.pending) {
      if (!rootOnly || p.root) { this.pending.delete(id); p.reject(err); }
    }
    for (const [id, s] of this.streams) {
      if (!rootOnly || s.root) { this.streams.delete(id); s.onExit(null); }
    }
  }

  private handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("Session ended"));
    this.onClose?.();
  }

  private request(id: number, op: string, args: object, root: boolean): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Session ended"));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { root, resolve, reject });
      this.child.stdin!.write(JSON.stringify({ ...args, id, op, root }) + "\n");
    });
  }

  private call(op: string, args: object = {}, root = false): Promise<any> {
    return this.request(this.nextId++, op, args, root);
  }

  /** Run as the user; when that is not permitted and sudo is available, as root. */
  private async callEscalating(op: string, args: object): Promise<any> {
    try {
      return await this.call(op, args);
    } catch (err: any) {
      if (this.admin && (err.code === "EACCES" || err.code === "EPERM")) return this.call(op, args, true);
      throw err;
    }
  }

  close() {
    this.child.stdin?.end();
    this.handleClose();
  }

  /** Run a shell command as the user, or as root through sudo. */
  exec(cmd: string, opts: { timeout?: number; cwd?: string; root?: boolean } = {}): Promise<ExecResult> {
    const { root = false, ...args } = opts;
    return this.call("exec", { cmd, ...args }, root)
      .catch((err: Error) => ({ stdout: "", stderr: err.message, exitCode: 1 }));
  }

  /** Follow a long-running command. */
  stream(argv: string[], handlers: StreamHandlers, root = false): BridgeStream {
    return this.openStream("stream", { argv }, handlers, root).stream;
  }

  /** Open the user's login shell on a pseudo-terminal. */
  async pty(cols: number, rows: number, handlers: StreamHandlers): Promise<BridgeStream & { shell: string }> {
    const { stream, started } = this.openStream("pty", { cols, rows }, handlers, false);
    const { shell } = await started;
    return { ...stream, shell };
  }

  private openStream(op: string, args: object, handlers: StreamHandlers, root: boolean) {
    const id = this.nextId++;
    this.streams.set(id, { ...handlers, root });
    const started = this.request(id, op, args, root);
    started.catch(() => { if (this.streams.delete(id)) handlers.onExit(null); });
    const tell = (o: string, a: object = {}) => { this.call(o, { target: id, ...a }, root).catch(() => {}); };
    const stream: BridgeStream = {
      write: (data) => tell("input", { data }),
      resize: (cols, rows) => tell("resize", { cols, rows }),
      kill: () => tell("kill"),
    };
    return { stream, started };
  }

  stat(p: string): Promise<{ size: number; mtime: number; isDir: boolean; isFile: boolean }> {
    return this.callEscalating("stat", { path: p });
  }

  async list(p: string): Promise<{ name: string; isDir: boolean; size: number; mtime: number; mode: string }[]> {
    return (await this.callEscalating("list", { path: p })).entries;
  }

  async *read(p: string): AsyncGenerator<Buffer> {
    for (let offset = 0; ; ) {
      const { data } = await this.callEscalating("read", { path: p, offset, length: CHUNK });
      if (!data) return;
      const buf = Buffer.from(data, "base64");
      offset += buf.length;
      yield buf;
    }
  }

  async readFile(p: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.read(p)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async writeFile(p: string, content: string | Buffer): Promise<void> {
    const buf = Buffer.from(content as any);
    let offset = 0;
    do {
      const data = buf.subarray(offset, offset + CHUNK).toString("base64");
      await this.callEscalating("write", { path: p, data, append: offset > 0 });
      offset += CHUNK;
    } while (offset < buf.length);
  }

  async mkdir(p: string): Promise<void> { await this.callEscalating("mkdir", { path: p }); }
  async remove(p: string): Promise<void> { await this.callEscalating("remove", { path: p }); }
  async rename(p: string, to: string): Promise<void> { await this.callEscalating("rename", { path: p, to }); }
}
