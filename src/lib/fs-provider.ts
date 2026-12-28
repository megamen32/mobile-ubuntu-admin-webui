import { Client } from "ssh2";
import { Readable } from "stream";
import { execCommand } from "@/lib/ssh-pool";
import { getServerContext } from "@/lib/server-context";
import { shellQuote } from "@/lib/utils";
import { NextRequest, NextResponse } from "next/server";
import type { Session } from "@/lib/sessions";
import type { Bridge } from "@/lib/bridge";

/**
 * File system abstraction — works for both local fs and remote SFTP.
 *
 * Used by /api/files/* routes. When X-Server-Id header is set, all operations
 * go through SFTP via the SSH connection pool. Otherwise, the local fs with the
 * rights of the signed-in user.
 */

export interface DirEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: number;
  mode: string;
}

export interface FsProvider {
  isLocal: boolean;
  /** List directory contents */
  listDir(path: string): Promise<DirEntry[]>;
  /** Read file content as string */
  readFile(path: string): Promise<{ content: string; size: number; mtime: number }>;
  /** Stream a regular file byte for byte; fails before the first byte if it can't be read */
  download(path: string): Promise<ReadableStream<Uint8Array>>;
  /** Write file content */
  writeFile(path: string, content: string | Buffer): Promise<void>;
  /** Create directory */
  mkdir(path: string): Promise<void>;
  /** Delete file or directory */
  unlink(path: string): Promise<void>;
  /** Rename/move */
  rename(oldPath: string, newPath: string): Promise<void>;
}

/** Files of the selected server, or the error response to return if it can't be reached. */
export async function getFsProvider(req: NextRequest, session: Session): Promise<FsProvider | NextResponse> {
  const ctx = await getServerContext(req, session);
  if (ctx instanceof NextResponse) return ctx;
  return ctx.conn ? new SftpProvider(ctx.conn) : new LocalFsProvider(session.bridge);
}

/** Local filesystem, reached through the user's bridge */
class LocalFsProvider implements FsProvider {
  isLocal = true;
  private bridge: Bridge;

  constructor(bridge: Bridge) {
    this.bridge = bridge;
  }

  async listDir(dirPath: string): Promise<DirEntry[]> {
    const out = await this.bridge.list(dirPath);
    return out.sort((a, b) => (b.isDir ? 1 : 0) - (a.isDir ? 1 : 0) || a.name.localeCompare(b.name));
  }

  async readFile(filePath: string): Promise<{ content: string; size: number; mtime: number }> {
    const s = await this.bridge.stat(filePath);
    const content = (await this.bridge.readFile(filePath)).toString("utf8");
    return { content, size: s.size, mtime: s.mtime };
  }

  async download(filePath: string): Promise<ReadableStream<Uint8Array>> {
    if (!(await this.bridge.stat(filePath)).isFile) throw new Error("Not a file");
    return streamOf(this.bridge.read(filePath));
  }

  writeFile(filePath: string, content: string | Buffer) { return this.bridge.writeFile(filePath, content); }
  mkdir(dirPath: string) { return this.bridge.mkdir(dirPath); }
  unlink(path: string) { return this.bridge.remove(path); }
  rename(oldPath: string, newPath: string) { return this.bridge.rename(oldPath, newPath); }
}

/** SFTP provider — uses ssh2 sftp() channel */
class SftpProvider implements FsProvider {
  isLocal = false;
  private sftp: any;
  private conn: Client;

  constructor(conn: Client) {
    this.conn = conn;
  }

  private async getSftp(): Promise<any> {
    if (this.sftp) return this.sftp;
    return new Promise((resolve, reject) => {
      this.conn.sftp((err, sftp) => {
        if (err) reject(err);
        else { this.sftp = sftp; resolve(sftp); }
      });
    });
  }

  async listDir(dirPath: string): Promise<DirEntry[]> {
    const sftp = await this.getSftp();
    return new Promise((resolve, reject) => {
      sftp.readdir(dirPath, (err: any, list: any[]) => {
        if (err) { reject(err); return; }
        const out: DirEntry[] = (list || []).map(entry => ({
          name: entry.filename,
          isDir: (entry.attrs.mode & 0o170000) === 0o040000, // S_IFDIR
          size: entry.attrs.size || 0,
          mtime: (entry.attrs.mtime || 0) * 1000,
          mode: "0" + ((entry.attrs.mode & 0o777) || 0o644).toString(8),
        }));
        out.sort((a, b) => (b.isDir ? 1 : 0) - (a.isDir ? 1 : 0) || a.name.localeCompare(b.name));
        resolve(out);
      });
    });
  }

  async readFile(filePath: string): Promise<{ content: string; size: number; mtime: number }> {
    const sftp = await this.getSftp();
    // stat first
    const statResult = await new Promise<any>((resolve, reject) => {
      sftp.stat(filePath, (err: any, stats: any) => {
        if (err) reject(err);
        else resolve(stats);
      });
    });

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(filePath);
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        const content = Buffer.concat(chunks).toString("utf8");
        resolve({
          content,
          size: statResult.size || content.length,
          mtime: (statResult.mtime || 0) * 1000,
        });
      });
      stream.on("error", reject);
    });
  }

  async download(filePath: string): Promise<ReadableStream<Uint8Array>> {
    const sftp = await this.getSftp();
    const stats = await new Promise<any>((resolve, reject) => {
      sftp.stat(filePath, (err: any, s: any) => (err ? reject(err) : resolve(s)));
    });
    if (!stats.isFile()) throw new Error("Not a file");
    return streamOf((sftp.createReadStream(filePath) as Readable)[Symbol.asyncIterator]());
  }

  async writeFile(filePath: string, content: string | Buffer): Promise<void> {
    const sftp = await this.getSftp();
    return new Promise((resolve, reject) => {
      const stream = sftp.createWriteStream(filePath);
      stream.on("finish", () => resolve());
      stream.on("error", reject);
      stream.end(content);
    });
  }

  mkdir(dirPath: string) { return this.run(`mkdir -p -- ${shellQuote(dirPath)}`); }
  unlink(path: string) { return this.run(`rm -r -- ${shellQuote(path)}`); }

  private async run(cmd: string): Promise<void> {
    const r = await execCommand(this.conn, `${cmd} </dev/null`);
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "Failed");
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const sftp = await this.getSftp();
    return new Promise((resolve, reject) => {
      sftp.rename(oldPath, newPath, (err: any) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
}

/** Turn chunks into a response body, waiting for the first one so that errors come before it. */
async function streamOf(chunks: AsyncIterator<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  let next: IteratorResult<Uint8Array> | null = await chunks.next();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = next ?? (await chunks.next());
      next = null;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() { await chunks.return?.(); },
  });
}
