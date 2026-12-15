/**
 * The vault's inter-process lock (RFC daa1988f Ч1, req 5822b8f4), a
 * readers-writer lock: a mount takes it ALONE (exclusive); the runs of the
 * sync command take it TOGETHER (shared) — concurrent sync runs on one vault
 * keep working side by side (req 0920c2a5), while no mount runs beside any of
 * them. Before it the sync engine's lock was in-process only, so a mount
 * racing a sync of another process could hand the sync a folder whose
 * watermark was still the old one.
 *
 * Exclusive: a file `<vault>/.exocortex/exosync.lock` created with `wx`,
 * holding `{pid, purpose, since}`; after creating it the mount waits for the
 * shared holders to leave. Shared: one file per holder in
 * `<vault>/.exocortex/exosync.shared/`; a shared holder backs off while an
 * exclusive file exists, and re-checks it after writing its own entry. A
 * holder that is no longer alive is taken over (exclusive) or ignored and
 * removed (shared); a live one is waited for up to a bound, then the caller is
 * refused with a message naming it.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join } from "node:path";
import { isProcessAlive } from "./cliStore.js";

/** Vault-relative path of the exclusive lock file. */
export const VAULT_LOCK_REL = ".exocortex/exosync.lock";

/** Vault-relative folder of the shared holders' entries. */
export const VAULT_SHARED_LOCK_REL = ".exocortex/exosync.shared";

/** Environment variable bounding the wait for a held lock (ms). */
export const VAULT_LOCK_WAIT_ENV = "EXOCORTEX_VAULT_LOCK_WAIT_MS";

/** Default wait for a held lock. */
export const VAULT_LOCK_DEFAULT_WAIT_MS = 120_000;

/** An exclusive lock file nobody can read for this long is taken over. */
export const VAULT_LOCK_UNREADABLE_STALE_MS = 30_000;

export interface VaultLockHolder {
  pid: number;
  purpose: string;
  since: string;
}

export class VaultLockBusyError extends Error {
  constructor(
    readonly vault: string,
    readonly holder: VaultLockHolder | null,
    readonly waitedMs: number,
  ) {
    super(
      `vault ${vault} is locked by ${holder !== null ? `pid ${holder.pid} (${holder.purpose}, since ${holder.since})` : "an unreadable lock file"} — waited ${Math.round(waitedMs / 1000)} s; retry when it finishes (lock: ${join(vault, VAULT_LOCK_REL)})`,
    );
    this.name = "VaultLockBusyError";
  }
}

export interface VaultLockOptions {
  /** Upper bound of the wait for a live holder (default: env or 120 s). */
  waitMs?: number;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
  now?: () => Date;
  pid?: number;
  env?: NodeJS.ProcessEnv;
}

function readHolder(path: string): VaultLockHolder | null {
  try {
    const h = JSON.parse(
      readFileSync(path, "utf8"),
    ) as Partial<VaultLockHolder>;
    if (
      typeof h.pid === "number" &&
      typeof h.purpose === "string" &&
      typeof h.since === "string"
    ) {
      return { pid: h.pid, purpose: h.purpose, since: h.since };
    }
  } catch {
    /* unreadable or half-written */
  }
  return null;
}

function waitBound(opts: VaultLockOptions): number {
  if (opts.waitMs !== undefined) return opts.waitMs;
  const raw = (opts.env ?? process.env)[VAULT_LOCK_WAIT_ENV];
  const n = raw !== undefined && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : VAULT_LOCK_DEFAULT_WAIT_MS;
}

/**
 * Create the exclusive lock file whole or not at all: the content goes to a
 * temp file first, and a hard link publishes it (EEXIST when held).
 */
async function createLockFile(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}-${randomUUID()}.tmp`;
  await fsp.writeFile(tmp, content);
  try {
    await fsp.link(tmp, path);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/**
 * Remove the exclusive lock of a holder seen dead (or unreadable). The file
 * is first moved aside and checked: if it is no longer the one judged — a
 * live process took the lock meanwhile — it is put back.
 */
async function takeOverLock(
  path: string,
  seen: VaultLockHolder | null,
): Promise<void> {
  const aside = `${path}.stale-${randomUUID()}`;
  try {
    await fsp.rename(path, aside);
  } catch {
    return; // gone already: someone else took it over
  }
  const moved = readHolder(aside);
  const same =
    seen === null
      ? moved === null
      : moved !== null && moved.pid === seen.pid && moved.since === seen.since;
  if (!same) {
    await fsp.link(aside, path).catch(() => undefined);
  }
  await fsp.rm(aside, { force: true });
}

/** True when the lock file has been unreadable for longer than the bound. */
async function unreadableAndStale(path: string): Promise<boolean> {
  if (readHolder(path) !== null) return false;
  try {
    const st = await fsp.stat(path);
    return Date.now() - st.mtimeMs > VAULT_LOCK_UNREADABLE_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Take the vault's lock; resolves to its release. A lock left by a dead
 * process is taken over; a live holder is waited for up to the bound.
 */
export async function acquireVaultLock(
  vault: string,
  purpose: string,
  opts: VaultLockOptions = {},
): Promise<() => Promise<void>> {
  const path = join(vault, VAULT_LOCK_REL);
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? isProcessAlive;
  const now = opts.now ?? ((): Date => new Date());
  const pollMs = opts.pollMs ?? 250;
  const bound = waitBound(opts);
  const started = Date.now();
  await fsp.mkdir(dirname(path), { recursive: true });
  for (;;) {
    try {
      await createLockFile(
        path,
        JSON.stringify({ pid, purpose, since: now().toISOString() }),
      );
      const release = async (): Promise<void> => {
        // Release only our own lock: a takeover by another process after a
        // stall must not be undone by us.
        if (readHolder(path)?.pid === pid) await fsp.rm(path, { force: true });
      };
      // Shared holders that came in before us leave first; new ones back off
      // while our file exists.
      for (;;) {
        const reader = await liveSharedHolder(vault, isAlive);
        if (reader === null) return release;
        const waited = Date.now() - started;
        if (waited >= bound) {
          await release();
          throw new VaultLockBusyError(vault, reader, waited);
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const holder = readHolder(path);
    if (holder !== null && holder.pid !== pid && !isAlive(holder.pid)) {
      // The holder died without releasing: take the lock over.
      await takeOverLock(path, holder);
      continue;
    }
    if (holder === null && (await unreadableAndStale(path))) {
      await takeOverLock(path, null);
      continue;
    }
    if (holder !== null && holder.pid === pid) {
      throw new Error(
        `vault ${vault} is already locked by this process (${holder.purpose})`,
      );
    }
    const waited = Date.now() - started;
    if (waited >= bound) throw new VaultLockBusyError(vault, holder, waited);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** The first live shared holder of the vault (dead ones are removed). */
async function liveSharedHolder(
  vault: string,
  isAlive: (pid: number) => boolean,
): Promise<VaultLockHolder | null> {
  const dir = join(vault, VAULT_SHARED_LOCK_REL);
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return null;
  }
  for (const n of names.sort()) {
    if (!n.endsWith(".json")) continue;
    const h = readHolder(join(dir, n));
    if (h === null) continue; // being written: its writer re-checks the mount's file
    if (isAlive(h.pid)) return h;
    await fsp.rm(join(dir, n), { force: true });
  }
  return null;
}

/**
 * Take the vault's lock SHARED (sync runs); resolves to its release. Waits
 * while a live mount holds it exclusively; a dead exclusive holder is taken
 * over (its file removed).
 */
export async function acquireSharedVaultLock(
  vault: string,
  purpose: string,
  opts: VaultLockOptions = {},
): Promise<() => Promise<void>> {
  const excl = join(vault, VAULT_LOCK_REL);
  const dir = join(vault, VAULT_SHARED_LOCK_REL);
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? isProcessAlive;
  const now = opts.now ?? ((): Date => new Date());
  const pollMs = opts.pollMs ?? 250;
  const bound = waitBound(opts);
  const started = Date.now();
  await fsp.mkdir(dir, { recursive: true });
  const own = join(dir, `${pid}-${randomUUID()}.json`);
  // A live exclusive holder blocks; a dead one is removed. `null` = free.
  const exclusiveHolder = async (): Promise<
    VaultLockHolder | "unreadable" | null
  > => {
    try {
      await fsp.access(excl);
    } catch {
      return null;
    }
    const h = readHolder(excl);
    if (h === null) {
      if (!(await unreadableAndStale(excl))) return "unreadable";
      await takeOverLock(excl, null);
      return null;
    }
    if (h.pid !== pid && !isAlive(h.pid)) {
      await takeOverLock(excl, h);
      return null;
    }
    return h;
  };
  for (;;) {
    let holder = await exclusiveHolder();
    if (holder === null) {
      await fsp.writeFile(
        own,
        JSON.stringify({ pid, purpose, since: now().toISOString() }),
      );
      // A mount that created its file meanwhile waits for us — unless we
      // leave: re-check and back off.
      holder = await exclusiveHolder();
      if (holder === null) {
        return async () => {
          await fsp.rm(own, { force: true });
        };
      }
      await fsp.rm(own, { force: true });
    }
    const waited = Date.now() - started;
    if (waited >= bound) {
      throw new VaultLockBusyError(
        vault,
        holder === "unreadable" ? null : holder,
        waited,
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Run `fn` under the vault's lock: exclusive (a mount) or shared (sync runs). */
export async function withVaultLock<T>(
  vault: string,
  purpose: string,
  fn: () => Promise<T>,
  opts: VaultLockOptions & { mode?: "exclusive" | "shared" } = {},
): Promise<T> {
  const release =
    opts.mode === "shared"
      ? await acquireSharedVaultLock(vault, purpose, opts)
      : await acquireVaultLock(vault, purpose, opts);
  try {
    return await fn();
  } finally {
    await release();
  }
}
