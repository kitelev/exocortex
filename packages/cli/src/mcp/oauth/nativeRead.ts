/**
 * NativeReadOAuthBootstrapV1 (87d4eb6d). Separate, ephemeral native read-only
 * grant registry. Not an ordinary client registration or refresh-token family.
 * The HTTP router must bind this registry to its exact opted-in A1 realm;
 * this module alone does not start, enable or serve any endpoint.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "fs";
import { join } from "path";
import {
  ACCESS_TOKEN_TTL_MS,
  SENSITIVE_SESSION_MS,
  STATE_FILES,
  type AuthStore,
  type AccessGrant,
} from "./authState.js";
import {
  isAdmitted,
  isPlainObject,
  isSensitive,
  POLICY_NAME,
  repeatedKey,
  type AccessPolicy,
} from "./accessPolicy.js";
import {
  constantTimeEqual,
  isPkceVerifier,
  pkceChallenge,
  randomToken,
  tokenHash,
} from "./crypto.js";

export const NATIVE_READ_SCOPE = "exocortex.read.v1";
export const NATIVE_READ_CLIENT_FILE = "native-read-client.json";
const CODE_TTL = 5 * 60_000;
const MAX_ENTRIES = 256;
const MAX_CONFIG_BYTES = 4096;
const NATIVE_CLIENT = /^native-v1\.[A-Za-z0-9_-]{16,64}$/;
const NATIVE_CODE = /^native-code-v1\.[A-Za-z0-9_-]{43}$/;
const NATIVE_ACCESS = /^native-access-v1\.[A-Za-z0-9_-]{43}$/;
const SEGMENT = /^[A-Za-z0-9._~-]+$/;

export interface NativeReadClient {
  version: 1;
  realm: string;
  clientId: string;
  redirectUri: string;
  revision: string;
}

function refused(): never {
  // Do not disclose arbitrary configuration content or credential values.
  throw new Error("native read client configuration refused");
}

/** Exact private-use reverse-domain scheme and path, never a normalized alias. */
function exactNativeRedirect(value: string): boolean {
  if (value.length > 256) return false;
  const match = /^([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){2,}):\/(.+)$/.exec(
    value,
  );
  if (!match) return false;
  const parts = match[2].split("/");
  if (
    parts.some((part) => part === "." || part === ".." || !SEGMENT.test(part))
  )
    return false;
  try {
    return new URL(value).toString() === value;
  } catch {
    return false;
  }
}

/** Strict, explicit public client; no DCR, owner identity or grant here. */
export function parseNativeReadClient(text: string): NativeReadClient {
  try {
    if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) refused();
    const raw: unknown = JSON.parse(text);
    if (!isPlainObject(raw) || repeatedKey(text) !== undefined) refused();
    const keys = Object.keys(raw).sort().join(",");
    if (
      keys !== "clientId,realm,redirectUri,version" ||
      raw.version !== 1 ||
      typeof raw.realm !== "string" ||
      !POLICY_NAME.test(raw.realm) ||
      typeof raw.clientId !== "string" ||
      !NATIVE_CLIENT.test(raw.clientId) ||
      typeof raw.redirectUri !== "string" ||
      !exactNativeRedirect(raw.redirectUri)
    )
      refused();
    return {
      version: 1,
      realm: raw.realm,
      clientId: raw.clientId,
      redirectUri: raw.redirectUri,
      revision: tokenHash(text),
    };
  } catch {
    return refused();
  }
}

/** Read only the pinned owner-only file under the canonical auth state.
 * Nonblocking/no-follow, bounded read and stable inode/metadata proof; refuse
 * unsafe aliases instead of chmod, repairing or following any configuration.
 */
function readOwnerStateText(
  dir: string,
  fileName: string,
  allowMissing = false,
): string | null {
  let fd: number | undefined;
  try {
    if (realpathSync.native(dir) !== dir) refused();
    const parent = lstatSync(dir);
    const uid =
      typeof process.getuid === "function" ? process.getuid() : undefined;
    if (
      !parent.isDirectory() ||
      (parent.mode & 0o077) !== 0 ||
      (uid !== undefined && parent.uid !== uid)
    )
      refused();
    const file = join(dir, fileName);
    try {
      fd = openSync(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT")
        refused();
      const after = lstatSync(dir);
      if (
        after.dev !== parent.dev ||
        after.ino !== parent.ino ||
        after.mode !== parent.mode ||
        after.uid !== parent.uid
      )
        refused();
      return null;
    }
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      (before.mode & 0o077) !== 0 ||
      (uid !== undefined && before.uid !== uid) ||
      before.size < 1 ||
      before.size > MAX_CONFIG_BYTES
    )
      refused();
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let count = 0;
    while (count < bytes.length) {
      const part = readSync(fd, bytes, count, bytes.length - count, null);
      if (part === 0) break;
      count += part;
    }
    const after = fstatSync(fd);
    const current = lstatSync(file);
    const parentAfter = lstatSync(dir);
    const same = (left: typeof before, right: typeof before): boolean =>
      left.dev === right.dev &&
      left.ino === right.ino &&
      left.size === right.size &&
      left.mode === right.mode &&
      left.uid === right.uid &&
      left.nlink === right.nlink &&
      left.mtimeMs === right.mtimeMs &&
      left.ctimeMs === right.ctimeMs;
    if (
      count !== before.size ||
      count > MAX_CONFIG_BYTES ||
      !same(before, after) ||
      !same(before, current) ||
      parent.dev !== parentAfter.dev ||
      parent.ino !== parentAfter.ino ||
      parent.mode !== parentAfter.mode ||
      parent.uid !== parentAfter.uid
    )
      refused();
    const text = bytes.subarray(0, count).toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes.subarray(0, count))) refused();
    return text;
  } catch {
    return refused();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function readNativeReadClient(dir: string): NativeReadClient {
  const text = readOwnerStateText(dir, NATIVE_READ_CLIENT_FILE);
  return text === null ? refused() : parseNativeReadClient(text);
}
/** Native bootstrap never lowers an observed revoke-all watermark. The ordinary
 * store's backwards-compatible parser stays unchanged; malformed/unsafe marker
 * files must fail closed for this additional grant type. */
function nativeRevokedBefore(dir: string): number {
  const text = readOwnerStateText(dir, STATE_FILES.revocation, true);
  if (text === null) return -1;
  try {
    const raw: unknown = JSON.parse(text);
    if (
      !isPlainObject(raw) ||
      repeatedKey(text) !== undefined ||
      Object.keys(raw).length !== 1 ||
      typeof raw.revokedBefore !== "number" ||
      !Number.isSafeInteger(raw.revokedBefore) ||
      raw.revokedBefore < 0
    )
      refused();
    return raw.revokedBefore;
  } catch {
    return refused();
  }
}

interface NativeBinding {
  clientId: string;
  redirectUri: string;
  resource: string;
  scope: string;
}
export interface NativeCodeIssue extends NativeBinding {
  challenge: string;
  owner: string;
  authenticatedAt: number;
  revision: string;
}
export interface NativeCodeExchange extends NativeBinding {
  code: string;
  verifier: string;
}
interface CodeRecord extends NativeCodeIssue {
  expiresAt: number;
  issuedAt: number;
  used: boolean;
  access?: string; // hash, not a token
}
interface AccessRecord {
  owner: string;
  resource: string;
  revision: string;
  issuedAt: number;
  authenticatedAt: number;
  expiresAt: number;
}
export interface NativeAccessResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  resource: string;
  scope: typeof NATIVE_READ_SCOPE;
}

/**
 * Bounded memory-only registry; never creates a legacy client/token file or
 * refresh family. Restart/disabled mode cannot accept an earlier native token.
 * Every observed config drift (including missing/invalid) permanently closes
 * this instance; restoring old bytes cannot revive grants. Admin changes need
 * a deliberate restart and fresh sign-in. This is not continuous monitoring
 * of an unobserved out-and-back file edit.
 */
export class NativeReadRegistry {
  private readonly initial: NativeReadClient;
  private readonly codeRecords = new Map<string, CodeRecord>();
  private readonly accesses = new Map<string, AccessRecord>();
  readonly resource: string;
  private disabled = false;
  private lastNow: number;
  private revokedWatermark: number;
  constructor(
    private readonly store: AuthStore,
    readonly realm: string,
    readonly issuer: string,
    private readonly now: () => number = Date.now,
    private readonly maxEntries: number = MAX_ENTRIES,
  ) {
    this.initial = readNativeReadClient(store.dir);
    const parsed = new URL(issuer);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.toString() !== issuer ||
      !parsed.pathname.endsWith("/p/" + realm) ||
      !POLICY_NAME.test(realm) ||
      this.initial.realm !== realm ||
      !Number.isInteger(maxEntries) ||
      maxEntries < 1 ||
      maxEntries > MAX_ENTRIES
    )
      refused();
    const policy = store.policy();
    if (
      !policy.explicit ||
      policy.legacy?.profile === realm ||
      !Object.prototype.hasOwnProperty.call(policy.profiles, realm)
    )
      refused();
    this.resource = issuer + "/mcp";
    this.lastNow = now();
    if (!Number.isSafeInteger(this.lastNow)) refused();
    this.revokedWatermark = nativeRevokedBefore(store.dir);
  }

  /** Reserved mode namespaces cannot fall through to ordinary auth state. */
  static hasNativeClientNamespace(value: string): boolean {
    return value.startsWith("native-v1.");
  }
  static hasNativeCodeNamespace(value: string): boolean {
    return value.startsWith("native-code-v1.");
  }
  static hasNativeAccessNamespace(value: string): boolean {
    return value.startsWith("native-access-v1.");
  }
  isBoundTo(store: AuthStore, realm: string, issuer: string): boolean {
    return (
      this.store === store && this.realm === realm && this.issuer === issuer
    );
  }
  static isNativeClient(value: string): boolean {
    return NATIVE_CLIENT.test(value);
  }
  static isNativeCode(value: string): boolean {
    return NATIVE_CODE.test(value);
  }
  static isNativeAccess(value: string): boolean {
    return NATIVE_ACCESS.test(value);
  }

  private invalidate(): void {
    this.disabled = true;
    this.codeRecords.clear();
    this.accesses.clear();
  }
  private clock(): number | null {
    const now = this.now();
    if (this.disabled || !Number.isSafeInteger(now) || now < this.lastNow) {
      this.invalidate();
      return null;
    }
    this.lastNow = now;
    return now;
  }
  /** Notify the bound registry of the root router's trusted policy read,
   * including reads which deny before a profile view can be constructed.
   * This never changes or revokes ordinary persisted grants. */
  observePolicy(policy: AccessPolicy): boolean {
    const now = this.clock();
    if (now === null) return false;
    try {
      if (
        !policy.explicit ||
        policy.legacy?.profile === this.realm ||
        !Object.prototype.hasOwnProperty.call(policy.profiles, this.realm)
      ) {
        this.invalidate();
        return false;
      }
      const revoked = nativeRevokedBefore(this.store.dir);
      if (revoked < this.revokedWatermark) {
        this.invalidate();
        return false;
      }
      this.revokedWatermark = revoked;
      this.prune(now);
      // Every observed admission removal applies to all that owner's native
      // codes and grants, not merely the particular token being requested.
      for (const [key, record] of this.codeRecords)
        if (
          !this.recordStanding(
            record.owner,
            record.authenticatedAt,
            record.issuedAt,
            now,
            policy,
          )
        )
          this.codeRecords.delete(key);
      for (const [key, record] of this.accesses)
        if (
          !this.recordStanding(
            record.owner,
            record.authenticatedAt,
            record.issuedAt,
            now,
            policy,
          )
        )
          this.accesses.delete(key);
      return true;
    } catch {
      this.invalidate();
      return false;
    }
  }
  observeInvalidPolicy(): void {
    this.invalidate();
  }
  observeCurrentState(): void {
    this.current();
  }
  private current(): NativeReadClient | null {
    if (this.clock() === null) return null;
    try {
      const client = readNativeReadClient(this.store.dir);
      if (
        client.revision !== this.initial.revision ||
        client.realm !== this.realm
      ) {
        this.invalidate();
        return null;
      }
      return this.observePolicy(this.store.policy()) ? client : null;
    } catch {
      this.invalidate();
      return null;
    }
  }
  currentClient(realm: string | null, issuer: string): NativeReadClient | null {
    if (realm !== this.realm || issuer !== this.issuer) return null;
    return this.current();
  }
  private matches(binding: NativeBinding, client: NativeReadClient): boolean {
    return (
      binding.clientId === client.clientId &&
      binding.redirectUri === client.redirectUri &&
      binding.resource === this.resource &&
      binding.scope === NATIVE_READ_SCOPE
    );
  }
  private recordStanding(
    owner: string,
    authenticatedAt: number,
    issuedAt: number,
    now: number,
    policy: AccessPolicy,
  ): boolean {
    return (
      Number.isSafeInteger(authenticatedAt) &&
      Number.isSafeInteger(issuedAt) &&
      authenticatedAt <= issuedAt &&
      issuedAt <= now &&
      authenticatedAt > this.revokedWatermark &&
      issuedAt > this.revokedWatermark &&
      isAdmitted(policy, owner, this.realm) &&
      (!isSensitive(policy, this.realm) ||
        now < authenticatedAt + SENSITIVE_SESSION_MS)
    );
  }
  private standing(
    owner: string,
    authenticatedAt: number,
    issuedAt: number,
  ): { now: number; policy: AccessPolicy } | null {
    try {
      const policy = this.store.policy();
      if (!this.observePolicy(policy)) return null;
      // Synchronous policy/marker reads take time; use the latest observed
      // clock after those reads, not the caller's earlier timestamp.
      const now = this.clock();
      return now !== null &&
        this.recordStanding(owner, authenticatedAt, issuedAt, now, policy)
        ? { now, policy }
        : null;
    } catch {
      this.invalidate();
      return null;
    }
  }
  private prune(now: number): void {
    for (const [key, code] of this.codeRecords)
      if (code.expiresAt <= now) this.codeRecords.delete(key);
    for (const [key, access] of this.accesses)
      if (access.expiresAt <= now) this.accesses.delete(key);
  }

  issue(input: NativeCodeIssue): string | null {
    const client = this.current(),
      now = this.clock();
    if (
      !client ||
      now === null ||
      !this.matches(input, client) ||
      input.revision !== client.revision ||
      !/^[A-Za-z0-9_-]{43}$/.test(input.challenge)
    )
      return null;
    const observed = this.standing(input.owner, input.authenticatedAt, now);
    if (!observed) return null;
    this.prune(observed.now);
    if (this.codeRecords.size >= this.maxEntries) return null;
    const code = "native-code-v1." + randomToken();
    const key = tokenHash(code);
    if (this.codeRecords.has(key)) return null;
    this.codeRecords.set(key, {
      ...input,
      issuedAt: observed.now,
      expiresAt: observed.now + CODE_TTL,
      used: false,
    });
    return code;
  }

  exchange(input: NativeCodeExchange): NativeAccessResponse | null {
    return this.redeem(input).response;
  }
  /** Separate known state transitions from unauthenticated noise so a flood
   * of unknown codes cannot rotate the security journal. No raw values. */
  redeem(input: NativeCodeExchange): {
    response: NativeAccessResponse | null;
    outcome: "noise" | "consumed" | "reuse" | "issued";
  } {
    const noise = { response: null, outcome: "noise" } as const;
    const consumed = { response: null, outcome: "consumed" } as const;
    const client = this.current(),
      now = this.clock();
    if (!client || now === null || !NativeReadRegistry.isNativeCode(input.code))
      return noise;
    this.prune(now);
    const codeKey = tokenHash(input.code),
      record = this.codeRecords.get(codeKey);
    if (!record) return noise;
    if (record.used) {
      // Repeated presentation refuses and invalidates only its exact access.
      if (record.access !== undefined && this.accesses.delete(record.access))
        return { response: null, outcome: "reuse" };
      return noise;
    }
    // Consume synchronously before any verification or issue; no second grant.
    record.used = true;
    if (
      !this.matches(input, client) ||
      record.revision !== client.revision ||
      record.clientId !== input.clientId ||
      record.redirectUri !== input.redirectUri ||
      record.resource !== input.resource ||
      record.scope !== input.scope ||
      !isPkceVerifier(input.verifier) ||
      !constantTimeEqual(pkceChallenge(input.verifier), record.challenge)
    )
      return consumed;
    const observed = this.standing(
      record.owner,
      record.authenticatedAt,
      record.issuedAt,
    );
    // Re-observation may prune this exact code while we held its old reference.
    if (
      !observed ||
      this.codeRecords.get(codeKey) !== record ||
      record.expiresAt <= observed.now ||
      this.accesses.size >= this.maxEntries
    )
      return consumed;
    try {
      const expiresAt = Math.min(
        observed.now + ACCESS_TOKEN_TTL_MS,
        isSensitive(observed.policy, this.realm)
          ? record.authenticatedAt + SENSITIVE_SESSION_MS
          : Number.MAX_SAFE_INTEGER,
      );
      const expiresIn = Math.floor((expiresAt - observed.now) / 1000);
      if (expiresIn < 1) return consumed;
      const access = "native-access-v1." + randomToken(),
        key = tokenHash(access);
      if (this.accesses.has(key)) return consumed;
      this.accesses.set(key, {
        owner: record.owner,
        resource: record.resource,
        revision: record.revision,
        authenticatedAt: record.authenticatedAt,
        issuedAt: observed.now,
        expiresAt,
      });
      record.access = key;
      return {
        outcome: "issued",
        response: {
          access_token: access,
          token_type: "Bearer",
          expires_in: expiresIn,
          resource: this.resource,
          scope: NATIVE_READ_SCOPE,
        },
      };
    } catch {
      return consumed;
    }
  }

  verify(
    token: string,
    realm: string | null,
    issuer: string,
  ): AccessGrant | null {
    if (
      realm !== this.realm ||
      issuer !== this.issuer ||
      !NativeReadRegistry.isNativeAccess(token)
    )
      return null;
    const client = this.current(),
      now = this.clock();
    if (!client || now === null) return null;
    this.prune(now);
    const key = tokenHash(token),
      access = this.accesses.get(key);
    if (!access) return null;
    const observed = this.standing(
      access.owner,
      access.authenticatedAt,
      access.issuedAt,
    );
    if (
      access.resource !== this.resource ||
      access.revision !== client.revision ||
      !observed ||
      this.accesses.get(key) !== access ||
      access.expiresAt <= observed.now
    ) {
      this.accesses.delete(key);
      return null;
    }
    return {
      client: client.clientId,
      owner: access.owner,
      profile: this.realm,
    };
  }
}
