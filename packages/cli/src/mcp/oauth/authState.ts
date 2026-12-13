/**
 * Persistent state of the OAuth server of `exocortex mcp --http` (req 4153eb29).
 *
 * The state lives in an owner-only directory (`--auth-state`, mode 0700; every
 * file 0600, written atomically: a temp file in the same directory, then a
 * rename). Each operation reads its file fresh and writes it back before
 * returning, and every operation is synchronous, so two requests of the server
 * never interleave inside one read-modify-write.
 *
 * Two processes use the directory: the server and the administration commands
 * (`exocortex mcp-auth`). They never write the same file — the commands own
 * `totp.json`, `totp-unlock.json`, `enrolment.json` and `revocation.json`; the server owns the
 * rest — so a command cannot be overwritten by a request in flight. The
 * journal is appended by both (one short line per write).
 *
 * Tokens are stored only as SHA-256 hashes; a lookup compares every stored
 * hash in constant time.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join, resolve } from "path";
import { connect, createServer, type Server } from "net";
import type { JsonWebKey } from "crypto";
import { randomBytes } from "crypto";
import { base32Decode, base32Encode, constantTimeEqual, randomToken, tokenHash, verifyTotp } from "./crypto.js";
import type { RegisteredPasskey } from "./webauthn.js";

/** Lifetime of an access token. */
export const ACCESS_TOKEN_TTL_MS = 15 * 60_000;
/** Lifetime of a refresh token; each rotation issues a new one with a full lifetime. */
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
/**
 * How long after its rotation a refresh token may be presented again without
 * revoking its family: two refreshes sent at once with one token, or a repeat
 * after a lost answer. Only while no token issued for it has been used (its
 * refresh presented, or its access token accepted on /mcp); each repeat gets a
 * new pair of the same family. Once the refresh of one of the pairs issued for a
 * token is presented, the others stop working; past the window, of the unused
 * pairs only the newest, and only when none is in use, stays valid.
 */
export const REFRESH_REPLAY_WINDOW_MS = 60_000;
/**
 * Pairs issued for one spent refresh token, its rotation included. A repeat
 * beyond them inside the window is refused (invalid_grant) without revoking the
 * family, so a holder of the token cannot grow the token file or flood the
 * security journal with replays.
 */
export const REFRESH_REPLAY_MAX_PAIRS = 10;
/**
 * Registered clients kept at once (a client is about 300 bytes). At the cap an
 * idle client gives way (see {@link CLIENT_EVICTION_MIN_AGE_MS}), else registration is refused.
 */
export const MAX_CLIENTS = 200;
/** Lifetime of a passkey enrolment link. */
export const ENROLMENT_TTL_MS = 10 * 60_000;
/** Failed TOTP codes allowed in the hourly window; beyond, TOTP waits for the window. */
export const TOTP_HOURLY_LIMIT = 10;
export const TOTP_HOURLY_WINDOW_MS = 60 * 60_000;
/**
 * Failed TOTP codes in a row (since the last successful login or `mcp-auth
 * totp-unlock`) after which TOTP stays locked until one of those. The streak is
 * kept on disk, so a restart does not give a guesser a fresh budget: at most 20
 * guesses of a 6-digit code (±1 step) between two logins of the owner.
 */
export const TOTP_LOCKOUT_FAILURES = 20;
/** Each journal is rotated to `<name>.1` beyond this size. */
export const MAX_JOURNAL_BYTES = 1024 * 1024;
/**
 * A client younger than this is never evicted at the cap: a connector in the
 * middle of its first sign-in (a sign-in handle lives 10 minutes, its code 5).
 */
export const CLIENT_EVICTION_MIN_AGE_MS = 15 * 60_000;
/** Longest path of the lock socket (macOS limits a unix socket path to 104 bytes with its terminator). */
export const MAX_LOCK_PATH_BYTES = 103;

export const STATE_FILES = {
  clients: "clients.json",
  tokens: "tokens.json",
  totp: "totp.json",
  totpUsed: "totp-used.json",
  passkeys: "passkeys.json",
  enrolment: "enrolment.json",
  enrolmentUsed: "enrolment-used.json",
  revocation: "revocation.json",
  journal: "journal.jsonl",
  journalNoise: "journal-noise.jsonl",
  totpFailures: "totp-failures.json",
  totpUnlock: "totp-unlock.json",
  serverLock: "server.lock",
} as const;

/**
 * Make `dir` the state directory: created with mode 0700 when missing; an
 * existing one must be a real directory owned by this user and closed to
 * group and others (it is not ours to chmod).
 */
export function ensureStateDir(dir: string): string {
  const path = resolve(dir);
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
  const stats = lstatSync(path);
  if (!stats.isDirectory()) throw new Error(`--auth-state ${path} is not a directory`);
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(`--auth-state ${path} belongs to another user`);
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(`--auth-state ${path} is open to group or others; run chmod 700 on it`);
  }
  return path;
}

function readJson<T>(dir: string, name: string): T | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // A broken file is an error, never an empty state: an empty token store would
  // silently drop revocations, an empty revocation marker would revive tokens.
  return JSON.parse(text) as T;
}

/** Write JSON atomically with mode 0600. */
export function writeJsonAtomic(dir: string, name: string, value: unknown): void {
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, join(dir, name));
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Nothing to clean.
    }
    throw error;
  }
}

/** Whether a server answers on the unix socket at `path`. */
function socketIsLive(path: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolvePromise(true);
    });
    probe.once("error", () => resolvePromise(false));
  });
}

function listenOwnerOnly(path: string): Promise<Server> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((socket) => socket.destroy());
    const previousUmask = process.umask(0o177);
    server.once("error", (error) => {
      process.umask(previousUmask);
      reject(error);
    });
    server.listen(path, () => {
      process.umask(previousUmask);
      server.unref();
      resolvePromise(server);
    });
  });
}

/**
 * Take the server lock of the state directory: a unix socket the server keeps
 * listening on. Two servers on one state would overwrite each other's token
 * writes (a revocation could be lost). The operating system closes the socket
 * when the process dies, so a lock left by a crash is seen as stale (nothing
 * answers) and taken over; a reused pid cannot fake a live holder. Returns the
 * release function (closing the socket removes its file).
 */
export async function acquireServerLock(dir: string): Promise<() => void> {
  const path = join(dir, STATE_FILES.serverLock);
  if (Buffer.byteLength(path) > MAX_LOCK_PATH_BYTES) {
    throw new Error(`the auth state path is too long for its lock socket: ${path} is ${Buffer.byteLength(path)} bytes, at most ${MAX_LOCK_PATH_BYTES}; choose a shorter --auth-state`);
  }
  let server: Server;
  try {
    server = await listenOwnerOnly(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    if (await socketIsLive(path)) throw new Error(`another server uses the auth state ${dir}`);
    unlinkSync(path);
    server = await listenOwnerOnly(path);
  }
  return () => {
    server.close();
  };
}

/**
 * One journal line: never a token, code, secret or challenge. A `noise` entry —
 * what an unauthenticated request can produce without limit — goes to its own
 * journal, so a flood cannot rotate the security events away.
 */
export interface JournalEntry {
  event: "register" | "login" | "token" | "refresh" | "revoke" | "enrol";
  method: string | null;
  client: string | null;
  outcome: string;
  noise?: boolean;
}

export interface ClientRecord {
  redirectUris: string[];
  name: string | null;
  createdAt: number;
}

interface FamilyRecord {
  client: string;
  resource: string;
  createdAt: number;
  revoked: boolean;
}

interface RefreshRecord {
  family: string;
  issuedAt: number;
  expiresAt: number;
  rotated: boolean;
  /** When the token was rotated; a record without it (older state) has no replay window. */
  rotatedAt?: number;
  /** Hash of the refresh token this one was issued for (absent for the first of a family). */
  parent?: string;
  /** The token was presented (rotated), or its access token was accepted. */
  used?: boolean;
}

interface AccessRecord {
  family: string;
  issuedAt: number;
  expiresAt: number;
  resource: string;
  /** Hash of the refresh token issued with it. */
  refresh?: string;
}

interface TokenFile {
  families: Record<string, FamilyRecord>;
  refresh: Record<string, RefreshRecord>;
  access: Record<string, AccessRecord>;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  family: string;
}

export type RefreshOutcome =
  | { ok: true; tokens: IssuedTokens; client: string; replay: boolean }
  | { ok: false; error: "invalid_grant" | "invalid_target"; reused: boolean; client: string | null; family: string | null };

export interface StoredPasskey extends RegisteredPasskey {
  createdAt: number;
}

export interface FamilySummary {
  family: string;
  client: string;
  clientName: string | null;
  createdAt: string;
  lastIssuedAt: string;
  active: boolean;
}

/** Find the record whose key equals `hash`, comparing every key in constant time. */
function findByHash<T>(records: Record<string, T>, hash: string): [string, T] | undefined {
  let found: [string, T] | undefined;
  for (const [key, record] of Object.entries(records)) {
    if (constantTimeEqual(key, hash) && found === undefined) found = [key, record];
  }
  return found;
}

export class AuthStore {
  readonly dir: string;
  private readonly now: () => number;

  constructor(dir: string, now: () => number = Date.now) {
    this.dir = dir;
    this.now = now;
  }

  journal(entry: JournalEntry): void {
    const line = JSON.stringify({ ts: new Date(this.now()).toISOString(), event: entry.event, method: entry.method, client: entry.client, outcome: entry.outcome });
    const path = join(this.dir, entry.noise === true ? STATE_FILES.journalNoise : STATE_FILES.journal);
    // Each journal is bounded: one older generation is kept. Everything after
    // the size check goes through the open descriptor (no check-then-use on the
    // path): the full journal is copied to `<name>.1` atomically, then emptied.
    const fd = openSync(path, "a+", 0o600);
    try {
      if (fstatSync(fd).size > MAX_JOURNAL_BYTES) {
        const temp = `${path}.1.${randomToken(6)}.tmp`;
        try {
          writeFileSync(temp, readFileSync(fd), { mode: 0o600, flag: "wx" });
          renameSync(temp, `${path}.1`);
        } catch (error) {
          // A rotation that keeps failing must not leave a full copy behind on every call.
          try {
            unlinkSync(temp);
          } catch {
            // nothing was created
          }
          throw error;
        }
        ftruncateSync(fd, 0);
      }
      // writeFileSync on a descriptor loops until the whole line is written.
      writeFileSync(fd, line + "\n");
    } finally {
      closeSync(fd);
    }
  }

  // ---------------------------------------------------------------- clients

  private readClients(): Record<string, ClientRecord> {
    return readJson<{ clients: Record<string, ClientRecord> }>(this.dir, STATE_FILES.clients)?.clients ?? {};
  }

  /**
   * Register a public client. At the cap, the oldest client that never got a
   * token and is older than an hour gives way (registration is open, so a flood
   * must not lock the owner's connector out for good, nor push out a connector
   * in the middle of its first sign-in); `null` when no client qualifies.
   */
  registerClient(redirectUris: string[], name: string | null): { clientId: string; createdAt: number } | null {
    const clients = this.readClients();
    if (Object.keys(clients).length >= MAX_CLIENTS) {
      const withTokens = new Set(Object.values(this.readTokens().families).map((family) => family.client));
      const idle = Object.entries(clients)
        .filter(([id]) => !withTokens.has(id))
        .filter(([, client]) => client.createdAt + CLIENT_EVICTION_MIN_AGE_MS <= this.now())
        .sort((left, right) => left[1].createdAt - right[1].createdAt);
      if (idle.length === 0) return null;
      delete clients[idle[0][0]];
    }
    const clientId = randomToken(16);
    const createdAt = this.now();
    clients[clientId] = { redirectUris, name, createdAt };
    writeJsonAtomic(this.dir, STATE_FILES.clients, { clients });
    return { clientId, createdAt };
  }

  getClient(clientId: string): ClientRecord | undefined {
    const clients = this.readClients();
    return Object.prototype.hasOwnProperty.call(clients, clientId) ? clients[clientId] : undefined;
  }

  // ---------------------------------------------------------------- tokens

  /** Tokens issued at or before this moment are revoked (set by `mcp-auth revoke-all`). */
  revokedBefore(): number {
    return readJson<{ revokedBefore?: number }>(this.dir, STATE_FILES.revocation)?.revokedBefore ?? -1;
  }

  /** Revoke every token issued so far; returns the moment. */
  revokeAll(): number {
    const moment = this.now();
    writeJsonAtomic(this.dir, STATE_FILES.revocation, { revokedBefore: moment });
    this.journal({ event: "revoke", method: "all", client: null, outcome: "ok" });
    return moment;
  }

  private readTokens(): TokenFile {
    const file = readJson<TokenFile>(this.dir, STATE_FILES.tokens);
    return { families: file?.families ?? {}, refresh: file?.refresh ?? {}, access: file?.access ?? {} };
  }

  private writeTokens(state: TokenFile): void {
    const now = this.now();
    for (const [key, record] of Object.entries(state.access)) {
      if (record.expiresAt <= now) delete state.access[key];
    }
    for (const [key, record] of Object.entries(state.refresh)) {
      if (record.expiresAt <= now) delete state.refresh[key];
    }
    const live = new Set([...Object.values(state.access), ...Object.values(state.refresh)].map((record) => record.family));
    for (const family of Object.keys(state.families)) {
      if (!live.has(family)) delete state.families[family];
    }
    writeJsonAtomic(this.dir, STATE_FILES.tokens, state);
  }

  private addPair(state: TokenFile, family: string, resource: string, parent?: string): IssuedTokens {
    const now = this.now();
    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const refreshKey = tokenHash(refreshToken);
    state.access[tokenHash(accessToken)] = { family, issuedAt: now, expiresAt: now + ACCESS_TOKEN_TTL_MS, resource, refresh: refreshKey };
    state.refresh[refreshKey] = { family, issuedAt: now, expiresAt: now + REFRESH_TOKEN_TTL_MS, rotated: false, ...(parent === undefined ? {} : { parent }) };
    return { accessToken, refreshToken, expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000), family };
  }

  /** Whether the replay window of a rotated refresh token is open now. */
  private inReplayWindow(record: RefreshRecord): boolean {
    return record.rotatedAt !== undefined && this.now() - record.rotatedAt < REFRESH_REPLAY_WINDOW_MS;
  }

  /** The tokens issued for the refresh token stored under `parent`, oldest first. */
  private childrenOf(state: TokenFile, parent: string): Array<[string, RefreshRecord]> {
    return Object.entries(state.refresh).filter(([, record]) => record.parent === parent);
  }

  /**
   * Whether a refresh token is superseded by another pair issued for the same
   * token. Once the refresh of one pair has been presented, every other pair is,
   * inside the window too — so a family never splits into two branches that both
   * keep refreshing. Past the window, an unused pair is also superseded when
   * another one is in use or newer, so at most one unused pair of a family stays
   * valid.
   */
  private superseded(state: TokenFile, key: string, record: RefreshRecord): boolean {
    if (record.parent === undefined || record.rotated) return false;
    const siblings = this.childrenOf(state, record.parent);
    if (siblings.some(([, sibling]) => sibling.rotated)) return true;
    const parent = state.refresh[record.parent];
    if (parent !== undefined && this.inReplayWindow(parent)) return false;
    if (record.used === true) return false;
    if (siblings.some(([, sibling]) => sibling.used === true)) return true;
    return siblings[siblings.length - 1]?.[0] !== key;
  }

  /** Issue an access and a refresh token of a new family. */
  issueTokens(clientId: string, resource: string): IssuedTokens {
    const state = this.readTokens();
    const family = randomToken(12);
    state.families[family] = { client: clientId, resource, createdAt: this.now(), revoked: false };
    const tokens = this.addPair(state, family, resource);
    this.writeTokens(state);
    return tokens;
  }

  /** The client an access token was issued to, when it is valid for `resource`; `null` otherwise. */
  verifyAccess(token: string, resource: string): { client: string } | null {
    const state = this.readTokens();
    const found = findByHash(state.access, tokenHash(token));
    if (found === undefined) return null;
    const record = found[1];
    const family = state.families[record.family];
    if (family === undefined || family.revoked) return null;
    if (record.expiresAt <= this.now()) return null;
    if (record.issuedAt <= this.revokedBefore()) return null;
    if (record.resource !== resource) return null;
    const pair = record.refresh === undefined ? undefined : state.refresh[record.refresh];
    if (pair !== undefined && record.refresh !== undefined) {
      if (this.superseded(state, record.refresh, pair)) return null;
      if (pair.used !== true) {
        // The first accepted access token marks its pair used: from now on a
        // repeat of the token it was issued for is a theft, not a race.
        pair.used = true;
        this.writeTokens(state);
      }
    }
    return { client: family.client };
  }

  /**
   * Rotate a refresh token: the old one is spent, a new access and refresh
   * token of the same family are issued. A spent refresh token presented again
   * revokes the whole family — unless it comes within {@link REFRESH_REPLAY_WINDOW_MS}
   * of its rotation by its own client and no token issued for it has been used:
   * then it gets a new pair of the same family (a replay), up to
   * {@link REFRESH_REPLAY_MAX_PAIRS} pairs per spent token. A superseded token
   * presented is a reuse too.
   */
  refresh(token: string, clientId: string, resource: string, requested: string | undefined): RefreshOutcome {
    const state = this.readTokens();
    const found = findByHash(state.refresh, tokenHash(token));
    if (found === undefined) return { ok: false, error: "invalid_grant", reused: false, client: null, family: null };
    const record = found[1];
    const family = state.families[record.family];
    if (family === undefined || family.revoked) return { ok: false, error: "invalid_grant", reused: false, client: family?.client ?? null, family: record.family };
    // A replay: the family's own client repeats a token it rotated less than the
    // window ago, and nothing issued for that token has been used. A repeat by
    // another client stays a reuse, as before.
    const children = record.rotated ? this.childrenOf(state, found[0]) : [];
    const replay = record.rotated && family.client === clientId && this.inReplayWindow(record) && !children.some(([, child]) => child.used === true);
    if (replay && children.length >= REFRESH_REPLAY_MAX_PAIRS) {
      return { ok: false, error: "invalid_grant", reused: false, client: family.client, family: record.family };
    }
    if ((record.rotated && !replay) || this.superseded(state, found[0], record)) {
      family.revoked = true;
      this.writeTokens(state);
      return { ok: false, error: "invalid_grant", reused: true, client: family.client, family: record.family };
    }
    if (record.expiresAt <= this.now()) {
      return { ok: false, error: "invalid_grant", reused: false, client: family.client, family: record.family };
    }
    if (record.issuedAt <= this.revokedBefore()) {
      return { ok: false, error: "invalid_grant", reused: false, client: family.client, family: record.family };
    }
    if (family.client !== clientId) {
      return { ok: false, error: "invalid_grant", reused: false, client: family.client, family: record.family };
    }
    if (family.resource !== resource) {
      return { ok: false, error: "invalid_grant", reused: false, client: family.client, family: record.family };
    }
    if (requested !== undefined && requested !== resource) {
      return { ok: false, error: "invalid_target", reused: false, client: family.client, family: record.family };
    }
    if (!replay) {
      record.rotated = true;
      record.rotatedAt = this.now();
      record.used = true;
    }
    const tokens = this.addPair(state, found[1].family, resource, found[0]);
    this.writeTokens(state);
    return { ok: true, tokens, client: family.client, replay };
  }

  /** Revoke one family (a reused authorization code); a revoked one is not written again. */
  revokeFamily(family: string): void {
    const state = this.readTokens();
    const record = state.families[family];
    if (record === undefined || record.revoked) return;
    record.revoked = true;
    this.writeTokens(state);
  }

  /** Token families for `mcp-auth tokens`. */
  listFamilies(): FamilySummary[] {
    const state = this.readTokens();
    const clients = this.readClients();
    const revokedBefore = this.revokedBefore();
    const now = this.now();
    return Object.entries(state.families).map(([family, record]) => {
      const issued = [...Object.values(state.access), ...Object.values(state.refresh)].filter((token) => token.family === family);
      const lastIssuedAt = Math.max(record.createdAt, ...issued.map((token) => token.issuedAt));
      const active =
        !record.revoked &&
        Object.values(state.refresh).some((token) => token.family === family && !token.rotated && token.expiresAt > now && token.issuedAt > revokedBefore);
      return {
        family,
        client: record.client,
        clientName: clients[record.client]?.name ?? null,
        createdAt: new Date(record.createdAt).toISOString(),
        lastIssuedAt: new Date(lastIssuedAt).toISOString(),
        active,
      };
    });
  }

  // ---------------------------------------------------------------- TOTP

  private relevantTotpFailures(): number[] {
    const failures = readJson<{ failures: number[] }>(this.dir, STATE_FILES.totpFailures)?.failures ?? [];
    const unlockedAt = readJson<{ unlockedAt: number }>(this.dir, STATE_FILES.totpUnlock)?.unlockedAt ?? -1;
    return failures.filter((moment) => moment > unlockedAt);
  }

  /** Whether a TOTP code may be tried now: `locked` after a streak of failures, `hourly` while the window is full. */
  totpLimit(): "ok" | "hourly" | "locked" {
    const failures = this.relevantTotpFailures();
    if (failures.length >= TOTP_LOCKOUT_FAILURES) return "locked";
    const since = this.now() - TOTP_HOURLY_WINDOW_MS;
    if (failures.filter((moment) => moment > since).length >= TOTP_HOURLY_LIMIT) return "hourly";
    return "ok";
  }

  recordTotpFailure(): void {
    const failures = this.relevantTotpFailures();
    failures.push(this.now());
    writeJsonAtomic(this.dir, STATE_FILES.totpFailures, { failures: failures.slice(-100) });
  }

  /** A successful login (TOTP or passkey) ends the streak of failures. */
  clearTotpFailures(): void {
    if (this.relevantTotpFailures().length === 0) return;
    writeJsonAtomic(this.dir, STATE_FILES.totpFailures, { failures: [] });
  }

  /** `mcp-auth totp-unlock`: failures recorded so far no longer count. */
  unlockTotp(): void {
    writeJsonAtomic(this.dir, STATE_FILES.totpUnlock, { unlockedAt: this.now() });
    this.journal({ event: "enrol", method: "totp-unlock", client: null, outcome: "ok" });
  }

  hasTotp(): boolean {
    return readJson(this.dir, STATE_FILES.totp) !== undefined;
  }

  /** Create the TOTP secret (base32); refuses to replace one unless `force`. */
  createTotpSecret(force: boolean): string {
    if (!force && this.hasTotp()) throw new Error("a TOTP secret already exists; pass --force to replace it");
    const secret = base32Encode(randomBytes(20));
    writeJsonAtomic(this.dir, STATE_FILES.totp, { secret, id: randomToken(8), createdAt: new Date(this.now()).toISOString() });
    this.journal({ event: "enrol", method: "totp", client: null, outcome: "ok" });
    return secret;
  }

  /** Check a TOTP code; a code (and any older one) is accepted once. */
  checkTotp(code: string): boolean {
    const totp = readJson<{ secret: string; id: string }>(this.dir, STATE_FILES.totp);
    if (totp === undefined) return false;
    const used = readJson<{ id: string; lastStep: number }>(this.dir, STATE_FILES.totpUsed);
    const lastStep = used !== undefined && used.id === totp.id ? used.lastStep : -1;
    const step = verifyTotp(base32Decode(totp.secret), code, this.now(), lastStep);
    if (step === null) return false;
    writeJsonAtomic(this.dir, STATE_FILES.totpUsed, { id: totp.id, lastStep: step });
    return true;
  }

  // ---------------------------------------------------------------- passkeys

  listPasskeys(): StoredPasskey[] {
    return readJson<{ passkeys: StoredPasskey[] }>(this.dir, STATE_FILES.passkeys)?.passkeys ?? [];
  }

  addPasskey(passkey: RegisteredPasskey): void {
    const passkeys = this.listPasskeys().filter((existing) => existing.id !== passkey.id);
    passkeys.push({ id: passkey.id, jwk: passkey.jwk as JsonWebKey, signCount: passkey.signCount, createdAt: this.now() });
    writeJsonAtomic(this.dir, STATE_FILES.passkeys, { passkeys });
  }

  updateSignCount(id: string, signCount: number): void {
    const passkeys = this.listPasskeys();
    const passkey = passkeys.find((existing) => existing.id === id);
    if (passkey === undefined) return;
    passkey.signCount = signCount;
    writeJsonAtomic(this.dir, STATE_FILES.passkeys, { passkeys });
  }

  // ---------------------------------------------------------------- enrolment

  /** Create a one-time passkey enrolment token (replaces any earlier link). */
  createEnrolment(): { token: string; expiresAt: number } {
    const token = randomToken(32);
    const expiresAt = this.now() + ENROLMENT_TTL_MS;
    writeJsonAtomic(this.dir, STATE_FILES.enrolment, { tokenHash: tokenHash(token), expiresAt });
    return { token, expiresAt };
  }

  /** The hash of a valid, unexpired, unused enrolment token; `null` otherwise. */
  checkEnrolment(token: string): string | null {
    const enrolment = readJson<{ tokenHash: string; expiresAt: number }>(this.dir, STATE_FILES.enrolment);
    if (enrolment === undefined) return null;
    if (!constantTimeEqual(tokenHash(token), enrolment.tokenHash)) return null;
    if (enrolment.expiresAt <= this.now()) return null;
    const used = readJson<{ tokenHash: string }>(this.dir, STATE_FILES.enrolmentUsed);
    if (used !== undefined && used.tokenHash === enrolment.tokenHash) return null;
    return enrolment.tokenHash;
  }

  consumeEnrolment(hash: string): void {
    writeJsonAtomic(this.dir, STATE_FILES.enrolmentUsed, { tokenHash: hash });
  }
}
