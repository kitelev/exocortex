/**
 * Device registry of the store (RFC daa1988f Ч1, req 842520ce): which vault
 * belongs to which audience. One JSON file `<store>/registry.json`.
 *
 * The binding is the audience boundary of the store: a vault takes revisions
 * only from the root of its own audience, and a vault once bound to one
 * audience is never silently moved to another (work content stays out of a
 * personal vault). It is also the list of roots `store gc` reads — every
 * registered vault's watermark and mount base keep their revisions alive.
 *
 * Every change — a binding, its removal, a repository's audiences (req
 * f4d7a278, kept beside it in `repository-audiences.json`) — is a read,
 * modify and write of a file, so it runs under the registry's lock
 * `<store>/registry.lock` (req 842520ce): two processes binding at once keep
 * both entries. A lock left by a process that is gone is taken over; a live
 * holder is waited for, then the change is refused naming it.
 *
 * ⛔ Any new field of `repository-audiences.json` means `version: 2`: this
 * version rewrites the file on every declaration and would drop a field it
 * does not know, while a newer version is refused as unreadable.
 */

import {
  REPOSITORY_AUDIENCES_FILENAME,
  RepositoryAudiencesUnreadableError,
  repositoryAudienceKey,
} from "./repositoryAudience";
import { assertAudience, type StoreFsPort } from "./storeTypes";

/** File name of the registry inside the store root. */
export const STORE_REGISTRY_FILENAME = "registry.json";

/** File name of the registry's lock inside the store root. */
export const STORE_REGISTRY_LOCK_FILENAME = "registry.lock";

/** Default wait for a live holder of the registry's lock. */
export const STORE_REGISTRY_LOCK_DEFAULT_WAIT_MS = 30_000;

/**
 * A lock older than this is stale whatever its pid says: a registry change
 * takes milliseconds, and a pid can be reused by an unrelated process.
 */
export const STORE_REGISTRY_LOCK_STALE_MS = 10 * 60_000;

/** A takeover guard older than this was left by a taker that is gone. */
const TAKEOVER_STALE_MS = 30_000;

/**
 * Nonces of the registry locks this process holds right now, shared by every
 * registry instance of the process: a lock naming this pid with a nonce not
 * in it was left by an earlier holder of the pid and is stale.
 */
const HELD_NONCES = new Set<string>();

/** One declared repository (req f4d7a278). */
export interface DeclaredRepository {
  /** `<host>/<owner>/<repo>`, lower-cased. */
  repository: string;
  audiences: string[];
  declaredAt: string;
}

interface RepositoryAudiencesShape {
  version: 1;
  repositories: Record<string, { audiences: string[]; declaredAt: string }>;
}

/** Process facts the registry's lock needs. */
export interface StoreRegistryOptions {
  /** This process id — names the lock holder (required to change the registry). */
  pid?: number;
  /** Liveness of another process; absent ⇒ every holder is treated as alive. */
  isProcessAlive?: (pid: number) => boolean;
  /** Upper bound of the wait for a live holder (default 30 s). */
  lockWaitMs?: number;
  pollMs?: number;
  /** Milliseconds clock of the wait (tests). */
  clock?: () => number;
}

interface LockHolder {
  pid: number;
  purpose: string;
  since: string;
  nonce: string;
}

function parseHolder(text: string | null): LockHolder | null {
  if (text === null) return null;
  try {
    const h = JSON.parse(text) as Partial<LockHolder> | null;
    if (
      h !== null &&
      typeof h.pid === "number" &&
      typeof h.purpose === "string" &&
      typeof h.since === "string" &&
      typeof h.nonce === "string"
    ) {
      return { pid: h.pid, purpose: h.purpose, since: h.since, nonce: h.nonce };
    }
  } catch {
    /* not a lock this code wrote */
  }
  return null;
}

/** The registry's lock stayed held by a live process (or an unreadable file). */
export class StoreRegistryBusyError extends Error {
  constructor(
    readonly lock: string,
    holder: LockHolder | null,
    waitedMs: number,
  ) {
    super(
      holder !== null
        ? `store: the registry is locked by pid ${holder.pid} (${holder.purpose}, since ${holder.since}) — waited ${Math.round(waitedMs / 1000)} s; retry when it finishes (lock: ${lock})`
        : `store: the registry lock ${lock} cannot be read (not a lock of this version, or it vanished while read) — waited ${Math.round(waitedMs / 1000)} s; if no exocortex-cli process is running, remove it by hand`,
    );
    this.name = "StoreRegistryBusyError";
  }
}

/** One registered vault. */
export interface RegisteredVault {
  /** Absolute vault path. */
  vault: string;
  audience: string;
  registeredAt: string;
}

interface RegistryShape {
  version: 1;
  vaults: Record<string, { audience: string; registeredAt: string }>;
}

/** Thrown when a vault bound to one audience is asked to use another. */
export class AudienceMismatchError extends Error {
  constructor(
    readonly vault: string,
    readonly registered: string,
    readonly requested: string,
  ) {
    super(
      `store: vault ${vault} is registered with audience "${registered}", not "${requested}" — a vault never moves between audiences`,
    );
    this.name = "AudienceMismatchError";
  }
}

export class StoreRegistry {
  constructor(
    private readonly root: string,
    private readonly fs: StoreFsPort,
    private readonly now: () => Date = (): Date => new Date(),
    private readonly opts: StoreRegistryOptions = {},
  ) {}

  path(): string {
    return this.fs.join(this.root, STORE_REGISTRY_FILENAME);
  }

  lockPath(): string {
    return this.fs.join(this.root, STORE_REGISTRY_LOCK_FILENAME);
  }

  repositoriesPath(): string {
    return this.fs.join(this.root, REPOSITORY_AUDIENCES_FILENAME);
  }

  /** The audience `vault` is bound to, or `null` when it is not registered. */
  async audienceOf(vault: string): Promise<string | null> {
    return (await this.read()).vaults[vault]?.audience ?? null;
  }

  /** Every registered vault. */
  async list(): Promise<RegisteredVault[]> {
    const shape = await this.read();
    return Object.entries(shape.vaults)
      .map(([vault, v]) => ({
        vault,
        audience: v.audience,
        registeredAt: v.registeredAt,
      }))
      .sort((a, b) => (a.vault < b.vault ? -1 : a.vault > b.vault ? 1 : 0));
  }

  /**
   * Bind `vault` to `audience`. Registering it again with the same audience
   * is a no-op; with another audience it is refused.
   */
  async bind(
    vault: string,
    audience: string,
  ): Promise<"registered" | "already"> {
    assertAudience(audience);
    return this.withLock(`bind ${vault}`, () => this.bindLocked(vault, audience));
  }

  /**
   * Remove the binding of `vault`: the store no longer counts it among its
   * vaults, and `store gc` no longer reads its records. `absent` when it was
   * not registered.
   */
  async unbind(vault: string): Promise<"removed" | "absent"> {
    return this.withLock(`unbind ${vault}`, async () => {
      const shape = await this.read();
      if (shape.vaults[vault] === undefined) return "absent";
      delete shape.vaults[vault];
      await this.fs.writeTextAtomic(this.path(), JSON.stringify(shape, null, 2));
      return "removed";
    });
  }

  /**
   * The audiences `host/owner/repo` is declared for, or `null` when it is not
   * declared (req f4d7a278).
   *
   * @throws {RepositoryAudiencesUnreadableError} when the declarations file
   *   exists but cannot be read — an unknown rule is never "no rule".
   */
  async repositoryAudiences(
    host: string,
    owner: string,
    repo: string,
  ): Promise<string[] | null> {
    const key = repositoryAudienceKey(host, owner, repo);
    const rec = (await this.readRepositories()).repositories[key];
    return rec === undefined ? null : [...rec.audiences];
  }

  /** Every declared repository, sorted. */
  async listRepositories(): Promise<DeclaredRepository[]> {
    const shape = await this.readRepositories();
    return Object.entries(shape.repositories)
      .map(([repository, r]) => ({
        repository,
        audiences: [...r.audiences],
        declaredAt: r.declaredAt,
      }))
      .sort((a, b) =>
        a.repository < b.repository ? -1 : a.repository > b.repository ? 1 : 0,
      );
  }

  /**
   * Declare the audiences `host/owner/repo` may live in (replacing an earlier
   * declaration). `already` — the same set was declared.
   */
  async declareRepository(
    host: string,
    owner: string,
    repo: string,
    audiences: readonly string[],
  ): Promise<"declared" | "changed" | "already"> {
    const set = [...new Set(audiences)].sort();
    if (set.length === 0) {
      throw new Error(
        "store: a repository is declared for at least one audience",
      );
    }
    for (const a of set) assertAudience(a);
    const key = repositoryAudienceKey(host, owner, repo);
    return this.withLock(`declare ${key}`, async () => {
      const shape = await this.readRepositories();
      const current = shape.repositories[key];
      if (
        current !== undefined &&
        current.audiences.length === set.length &&
        current.audiences.every((a, i) => a === set[i])
      )
        return "already";
      shape.repositories[key] = {
        audiences: set,
        declaredAt: this.now().toISOString(),
      };
      await this.fs.writeTextAtomic(
        this.repositoriesPath(),
        JSON.stringify(shape, null, 2),
      );
      return current === undefined ? "declared" : "changed";
    });
  }

  /** Remove the declaration of `host/owner/repo`; `absent` when it had none. */
  async clearRepository(
    host: string,
    owner: string,
    repo: string,
  ): Promise<"cleared" | "absent"> {
    const key = repositoryAudienceKey(host, owner, repo);
    return this.withLock(`clear ${key}`, async () => {
      const shape = await this.readRepositories();
      if (shape.repositories[key] === undefined) return "absent";
      delete shape.repositories[key];
      await this.fs.writeTextAtomic(
        this.repositoriesPath(),
        JSON.stringify(shape, null, 2),
      );
      return "cleared";
    });
  }

  /**
   * Run `fn` under the registry's lock. The lock file is published whole
   * (temp file + hard link); it names its holder and carries a nonce, so only
   * the holder releases it. A stale lock ({@link isStale}) is taken over
   * under a takeover guard ({@link takeOver}); a live one is waited for up to
   * the bound. A lock that vanishes or cannot be read while judged counts
   * toward the same bound.
   */
  private async withLock<T>(purpose: string, fn: () => Promise<T>): Promise<T> {
    const pid = this.opts.pid;
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
      throw new Error(
        "store: the registry needs a real process id to take its lock",
      );
    }
    const clock = this.opts.clock ?? ((): number => Date.now());
    const bound = this.opts.lockWaitMs ?? STORE_REGISTRY_LOCK_DEFAULT_WAIT_MS;
    const pollMs = this.opts.pollMs ?? 50;
    const lock = this.lockPath();
    const nonce = `${pid}-${this.fs.randomSuffix()}`;
    const content = JSON.stringify({
      pid,
      purpose,
      since: this.now().toISOString(),
      nonce,
    });
    const started = clock();
    for (;;) {
      if (await this.fs.createExclusive(lock, content)) break;
      const seen = await this.fs.readText(lock).catch(() => null);
      const holder = parseHolder(seen);
      if (
        seen !== null &&
        holder !== null &&
        this.isStale(holder) &&
        (await this.takeOver(lock, seen))
      )
        continue;
      const waited = clock() - started;
      if (waited >= bound) throw new StoreRegistryBusyError(lock, holder, waited);
      await new Promise((r) => setTimeout(r, pollMs));
    }
    HELD_NONCES.add(nonce);
    try {
      return await fn();
    } finally {
      HELD_NONCES.delete(nonce);
      // Release only our own lock: after a stall another process may have
      // taken it over, and its lock must not be undone by us.
      const now = await this.fs.readText(lock).catch(() => null);
      if (now === content) await this.fs.remove(lock);
    }
  }

  /**
   * A lock is stale when its holder is gone, when it names this pid with a
   * nonce no holder in this process has (an earlier owner of the pid), or
   * when it is older than {@link STORE_REGISTRY_LOCK_STALE_MS} (a reused pid
   * looks alive).
   */
  private isStale(holder: LockHolder): boolean {
    if (holder.pid === this.opts.pid) return !HELD_NONCES.has(holder.nonce);
    const alive = this.opts.isProcessAlive ?? ((): boolean => true);
    if (!alive(holder.pid)) return true;
    const since = Date.parse(holder.since);
    return (
      Number.isFinite(since) &&
      this.now().getTime() - since > STORE_REGISTRY_LOCK_STALE_MS
    );
  }

  /**
   * Remove the stale lock `seen` — only under the takeover guard
   * `<lock>.takeover`, and only if the lock still is `seen`: a lock another
   * taker already replaced is never removed, so two takers cannot each end up
   * with a lock. `false` — not removed (the guard is held by another taker, or
   * the lock changed). A guard left by a taker that is gone (dead pid, older
   * than 30 s, unreadable) is removed for the next round. Left open: a taker
   * stalled for more than 30 s between its re-read and its removal.
   */
  private async takeOver(lock: string, seen: string): Promise<boolean> {
    const guard = `${lock}.takeover`;
    const mine = JSON.stringify({
      pid: this.opts.pid,
      purpose: "takeover",
      since: this.now().toISOString(),
      nonce: `${this.opts.pid}-${this.fs.randomSuffix()}`,
    });
    if (!(await this.fs.createExclusive(guard, mine))) {
      const text = await this.fs.readText(guard).catch(() => null);
      if (text === null) return false;
      const other = parseHolder(text);
      const alive = this.opts.isProcessAlive ?? ((): boolean => true);
      const gone =
        other === null ||
        !alive(other.pid) ||
        !(this.now().getTime() - Date.parse(other.since) <= TAKEOVER_STALE_MS);
      if (gone && (await this.fs.readText(guard).catch(() => null)) === text)
        await this.fs.remove(guard).catch(() => undefined);
      return false;
    }
    try {
      if ((await this.fs.readText(lock).catch(() => null)) !== seen) return false;
      await this.fs.remove(lock);
      return true;
    } finally {
      if ((await this.fs.readText(guard).catch(() => null)) === mine)
        await this.fs.remove(guard).catch(() => undefined);
    }
  }

  private async bindLocked(
    vault: string,
    audience: string,
  ): Promise<"registered" | "already"> {
    const shape = await this.read();
    const current = shape.vaults[vault];
    if (current !== undefined) {
      if (current.audience !== audience) {
        throw new AudienceMismatchError(vault, current.audience, audience);
      }
      return "already";
    }
    shape.vaults[vault] = { audience, registeredAt: this.now().toISOString() };
    await this.fs.writeTextAtomic(this.path(), JSON.stringify(shape, null, 2));
    return "registered";
  }

  private async read(): Promise<RegistryShape> {
    const text = await this.fs.readText(this.path());
    if (text === null) return { version: 1, vaults: {} };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(
        `store: registry ${this.path()} is not valid JSON — fix or remove it by hand`,
      );
    }
    const r = raw as Partial<RegistryShape> | null;
    if (
      r === null ||
      typeof r !== "object" ||
      r.version !== 1 ||
      r.vaults === null ||
      typeof r.vaults !== "object"
    ) {
      throw new Error(
        `store: registry ${this.path()} has an unknown shape — fix or remove it by hand`,
      );
    }
    const vaults: RegistryShape["vaults"] = {};
    for (const [k, v] of Object.entries(r.vaults)) {
      if (
        v !== null &&
        typeof v === "object" &&
        typeof v.audience === "string" &&
        typeof v.registeredAt === "string"
      ) {
        vaults[k] = { audience: v.audience, registeredAt: v.registeredAt };
      }
    }
    return { version: 1, vaults };
  }

  private async readRepositories(): Promise<RepositoryAudiencesShape> {
    const file = this.repositoriesPath();
    let text: string | null;
    try {
      text = await this.fs.readText(file);
    } catch (err) {
      throw new RepositoryAudiencesUnreadableError(
        file,
        err instanceof Error ? err.message : String(err),
      );
    }
    if (text === null) return { version: 1, repositories: {} };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new RepositoryAudiencesUnreadableError(file, "not valid JSON");
    }
    const r = raw as Partial<RepositoryAudiencesShape> | null;
    if (
      r === null ||
      typeof r !== "object" ||
      r.version !== 1 ||
      r.repositories === null ||
      typeof r.repositories !== "object" ||
      Array.isArray(r.repositories)
    ) {
      throw new RepositoryAudiencesUnreadableError(file, "unknown shape");
    }
    const repositories: RepositoryAudiencesShape["repositories"] = {};
    for (const [k, v] of Object.entries(r.repositories)) {
      // An entry this version cannot read refuses like the whole file: a
      // dropped entry would read as "not declared" — unrestricted.
      if (
        v === null ||
        typeof v !== "object" ||
        !Array.isArray(v.audiences) ||
        v.audiences.length === 0 ||
        !v.audiences.every((a) => typeof a === "string") ||
        typeof v.declaredAt !== "string"
      ) {
        throw new RepositoryAudiencesUnreadableError(
          file,
          `entry "${k}" has an unknown shape`,
        );
      }
      // A key no mount can match would read as "not declared" too, so a key
      // that is not the canonical form refuses the file, and so do two
      // entries of one repository and an audience name that is not one.
      const parts = k.split("/");
      let canonical: string | null = null;
      if (parts.length === 3 && !/\.git$/i.test(parts[2])) {
        try {
          canonical = repositoryAudienceKey(parts[0], parts[1], parts[2]);
        } catch {
          canonical = null;
        }
      }
      if (canonical === null || canonical !== k.toLowerCase()) {
        throw new RepositoryAudiencesUnreadableError(
          file,
          `entry "${k}" is not a canonical host/owner/repo key`,
        );
      }
      if (repositories[canonical] !== undefined) {
        throw new RepositoryAudiencesUnreadableError(
          file,
          `two entries for ${canonical}`,
        );
      }
      for (const a of v.audiences) {
        try {
          assertAudience(a);
        } catch {
          throw new RepositoryAudiencesUnreadableError(
            file,
            `entry "${k}" names an invalid audience "${a}"`,
          );
        }
      }
      repositories[canonical] = {
        audiences: [...v.audiences],
        declaredAt: v.declaredAt,
      };
    }
    return { version: 1, repositories };
  }
}
