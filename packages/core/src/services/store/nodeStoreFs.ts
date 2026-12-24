/**
 * Desktop implementation of {@link StoreFsPort} over Node modules handed in by
 * the caller (RFC daa1988f Ф1). Core imports no Node built-in (ADR MOBILE-001):
 * the CLI passes `node:fs/promises` & co directly, the desktop plugin passes
 * its lazily-required ones — so this file is safe in the mobile bundle and
 * only ever runs where Node exists.
 *
 * The copy-on-write clone is a `cp -Rc` process (macOS `clonefile(2)`): the
 * Ф1 spike measured that Node's `copyFileSync(…, COPYFILE_FICLONE)` copies the
 * bytes on this platform (a 300 MB file cost 307 MB of free space) while
 * `cp -c` cloned it in 2 ms for 0 bytes, and `cp -Rc` cloned a 6 281-file tree
 * in about a second. `cp -c` falls back to a byte copy by itself where no
 * clone is possible (another volume, not APFS) and still succeeds, so
 * `cloned: true` means "copied by `cp -c`", not "no bytes were copied". When
 * `cp` itself fails (absent, an error), the tree is copied with `fs.cp` —
 * slower, same result.
 */

import type { StoreDirEntry, StoreFsPort } from "./storeTypes";

/** The subset of `node:fs/promises` the port uses. */
export interface NodeFsPromisesLike {
  readFile(p: string): Promise<Uint8Array>;
  readFile(p: string, enc: "utf8"): Promise<string>;
  writeFile(
    p: string,
    data: Uint8Array | string,
    opts?: { mode?: number; flag?: string },
  ): Promise<void>;
  readdir(
    p: string,
    opts: { withFileTypes: true },
  ): Promise<
    Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>
  >;
  stat(p: string): Promise<{ size: number; mode: number; isFile(): boolean }>;
  lstat(
    p: string,
  ): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
  mkdir(p: string, opts: { recursive: true }): Promise<unknown>;
  rm(p: string, opts: { recursive: true; force: true }): Promise<void>;
  rename(a: string, b: string): Promise<void>;
  link(existing: string, created: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
  cp(
    src: string,
    dst: string,
    opts: { recursive: true; errorOnExist: true; force: false },
  ): Promise<void>;
}

/** The subset of `node:path` the port uses. */
export interface NodePathLike {
  join(...parts: string[]): string;
  dirname(p: string): string;
}

export interface NodeStoreFsDeps {
  fsp: NodeFsPromisesLike;
  path: NodePathLike;
  /** Run a program, resolve on exit 0, reject otherwise (no shell). */
  execFile(file: string, args: string[]): Promise<void>;
  /** `process.platform` of the caller. */
  platform: string;
  /** Random hex for temp names. */
  randomHex(): string;
}

function isNotFound(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function createNodeStoreFs(deps: NodeStoreFsDeps): StoreFsPort {
  const { fsp, path } = deps;

  async function walkFiles(
    dir: string,
    visit: (abs: string, mode: number) => Promise<void>,
  ): Promise<void> {
    const stack = [dir];
    for (;;) {
      const next = stack.pop();
      if (next === undefined) return;
      let entries: Array<{
        name: string;
        isFile(): boolean;
        isDirectory(): boolean;
      }>;
      try {
        entries = await fsp.readdir(next, { withFileTypes: true });
      } catch (err) {
        if (isNotFound(err)) continue;
        throw err;
      }
      for (const e of entries) {
        const abs = path.join(next, e.name);
        if (e.isDirectory()) stack.push(abs);
        else if (e.isFile()) await visit(abs, (await fsp.stat(abs)).mode);
      }
    }
  }

  const port: StoreFsPort = {
    join: (...parts) => path.join(...parts),
    dirname: (p) => path.dirname(p),

    async exists(p) {
      try {
        await fsp.stat(p);
        return true;
      } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
      }
    },

    async readText(p) {
      try {
        return await fsp.readFile(p, "utf8");
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },

    async writeTextAtomic(p, text) {
      await fsp.mkdir(path.dirname(p), { recursive: true });
      const tmp = `${p}.${deps.randomHex()}.tmp`;
      try {
        await fsp.writeFile(tmp, text);
        await fsp.rename(tmp, p);
      } catch (err) {
        await fsp
          .rm(tmp, { recursive: true, force: true })
          .catch(() => undefined);
        throw err;
      }
    },

    async readBytes(p) {
      const b = await fsp.readFile(p);
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    },

    async writeBytes(p, bytes) {
      await fsp.mkdir(path.dirname(p), { recursive: true });
      await fsp.writeFile(p, bytes);
    },

    async list(dir) {
      let entries: Array<{
        name: string;
        isFile(): boolean;
        isDirectory(): boolean;
      }>;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (isNotFound(err)) return [];
        throw err;
      }
      const out: StoreDirEntry[] = [];
      for (const e of entries) {
        if (e.isDirectory()) out.push({ name: e.name, kind: "dir" });
        else if (e.isFile())
          out.push({
            name: e.name,
            kind: "file",
            size: (await fsp.stat(path.join(dir, e.name))).size,
          });
        else out.push({ name: e.name, kind: "other" });
      }
      return out;
    },

    async mkdirp(dir) {
      await fsp.mkdir(dir, { recursive: true });
    },

    async remove(p) {
      await fsp.rm(p, { recursive: true, force: true });
    },

    async rename(from, to) {
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(from, to);
    },

    async cloneTree(src, dst) {
      // The source itself must be a real directory: `cp -R` copies a link as
      // a link, and a later chmod walk would follow it out of the store.
      if (!(await fsp.lstat(src)).isDirectory()) {
        throw new Error(
          `store: clone source ${src} is not a directory (a symbolic link?)`,
        );
      }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      if (deps.platform === "darwin") {
        try {
          await deps.execFile("cp", ["-Rc", src, dst]);
          return { cloned: true };
        } catch {
          // No `cp`, or it failed: fall back to a byte copy of a clean
          // target.
          await fsp.rm(dst, { recursive: true, force: true });
        }
      }
      await fsp.cp(src, dst, {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
      return { cloned: false };
    },

    async setFilesWritable(dir, writable) {
      await walkFiles(dir, async (abs, mode) => {
        const next = writable
          ? (mode | 0o200) & 0o7777
          : mode & ~0o222 & 0o7777;
        if (next !== (mode & 0o7777)) await fsp.chmod(abs, next);
      });
    },

    randomSuffix: () => deps.randomHex(),

    async createExclusive(p, text) {
      // The content goes to a temp file first and a hard link publishes it:
      // a reader never sees a half-written lock, and EEXIST means it is held.
      await fsp.mkdir(path.dirname(p), { recursive: true });
      const tmp = `${p}.${deps.randomHex()}.tmp`;
      await fsp.writeFile(tmp, text);
      try {
        await fsp.link(tmp, p);
        return true;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "EEXIST") return false;
        // A file system without hard links (FAT, exFAT, some network mounts):
        // an exclusive create still refuses a held lock; a reader that comes
        // before the write ends reads an unreadable lock and waits.
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP")
          throw err;
        try {
          await fsp.writeFile(p, text, { flag: "wx" });
          return true;
        } catch (err2) {
          if ((err2 as { code?: string } | null)?.code === "EEXIST") return false;
          throw err2;
        }
      } finally {
        await fsp
          .rm(tmp, { recursive: true, force: true })
          .catch(() => undefined);
      }
    },
  };
  return port;
}
