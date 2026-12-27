/**
 * CLI side of the device store of asset-space revisions (RFC daa1988f Ф1,
 * req 842520ce): where the store lives, the Node file-system port, the
 * vault → audience binding, and filling the store from a remote repository
 * through the remote-repository port (RFC abf58840).
 */

import { execFile } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import { realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import {
  AssetSpaceStore,
  StoreRegistry,
  createNodeStoreFs,
  isFullSha,
  type NodeFsPromisesLike,
  type PutRevisionResult,
  type RemoteRepository,
  type RevisionKey,
  type StoreFsPort,
  type StoreSha1,
} from "@kitelev/exocortex-core";

/** Environment variable that relocates the store (tests, isolated runs). */
export const STORE_ROOT_ENV = "EXOCORTEX_STORE_ROOT";

/** Environment variable bounding the wait for the registry's lock (ms). */
export const STORE_LOCK_WAIT_ENV = "EXOCORTEX_STORE_LOCK_WAIT_MS";

/**
 * `--store-root` > `EXOCORTEX_STORE_ROOT` > `<HOME>/.exocortex/store`, HOME
 * of the environment the command runs in (req 842520ce): a server run under
 * its own HOME — the connector — has its own store, never the device's.
 */
export function resolveStoreRoot(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromFlag = flag !== undefined && flag.length > 0 ? flag : undefined;
  const fromEnv = env[STORE_ROOT_ENV];
  const home =
    env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir();
  return path.resolve(
    fromFlag ??
      (fromEnv !== undefined && fromEnv.length > 0
        ? fromEnv
        : path.join(home, ".exocortex", "store")),
  );
}

/** The registry lock's wait bound from the environment; `undefined` — default. */
function storeLockWaitMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[STORE_LOCK_WAIT_ENV];
  const n = raw !== undefined && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** SHA-1 over bytes, lower-case hex (git blob sha computation). */
export const nodeStoreSha1: StoreSha1 = async (bytes) => {
  // Git addresses a blob by SHA-1 — content addressing, not security
  // (the same digest `exosync` computes through WebCrypto).
  const digest = await webcrypto.subtle.digest(
    "SHA-1",
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/** True when a process with `pid` exists (EPERM ⇒ exists, owned by another user). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The Node store port of the CLI. */
export function nodeStoreFs(): StoreFsPort {
  return createNodeStoreFs({
    fsp: fsp as unknown as NodeFsPromisesLike,
    path,
    execFile: (file, args) =>
      new Promise((resolveRun, rejectRun) => {
        execFile(file, args, { maxBuffer: 1024 * 1024 }, (err) =>
          err ? rejectRun(err) : resolveRun(),
        );
      }),
    platform: process.platform,
    randomHex: () => randomBytes(6).toString("hex"),
  });
}

/** Everything a store command needs, shared by the subcommands and tests. */
export interface StoreContext {
  root: string;
  fs: StoreFsPort;
  registry: StoreRegistry;
  open(audience: string): AssetSpaceStore;
}

export function storeContext(
  root: string,
  fs: StoreFsPort = nodeStoreFs(),
  env: NodeJS.ProcessEnv = process.env,
): StoreContext {
  const waitMs = storeLockWaitMs(env);
  return {
    root,
    fs,
    registry: new StoreRegistry(root, fs, undefined, {
      pid: process.pid,
      isProcessAlive,
      ...(waitMs !== undefined ? { lockWaitMs: waitMs } : {}),
    }),
    open: (audience) =>
      new AssetSpaceStore({
        root,
        audience,
        fs,
        sha1: nodeStoreSha1,
        pid: process.pid,
        isProcessAlive,
      }),
  };
}

/**
 * The audience `vault` uses: its registered one; with `requested` given an
 * unregistered vault is registered under it and a registered one must match.
 * `null` when the vault is unregistered and no audience is requested.
 */
export async function audienceForVault(
  ctx: StoreContext,
  vault: string,
  requested: string | undefined,
): Promise<string | null> {
  if (requested !== undefined) {
    await ctx.registry.bind(vault, requested);
    return requested;
  }
  return ctx.registry.audienceOf(vault);
}

/** A remote revision resolved to its full commit sha and tree id. */
export interface ResolvedRevision {
  sha: string;
  treeId: string;
}

/**
 * Resolve `ref` (a branch or a full sha) to the full commit sha and its tree
 * id — never an abbreviation (a store key is a full sha).
 */
export async function resolveRevision(
  remote: RemoteRepository,
  ref: string,
): Promise<ResolvedRevision> {
  const sha = isFullSha(ref.toLowerCase())
    ? ref.toLowerCase()
    : (await remote.headSha(ref)).toLowerCase();
  if (!isFullSha(sha)) {
    throw new Error(
      `store: the remote answered "${sha}" for ${ref}, not a full commit sha`,
    );
  }
  const commit = await remote.commit(sha);
  return { sha, treeId: commit.treeId };
}

export interface FetchIntoStoreResult extends PutRevisionResult {
  key: RevisionKey;
  /** `true` — the archive was downloaded; `false` — the store already had it. */
  downloaded: boolean;
}

/**
 * Put `host/owner/repo@<ref>` into `store`: the ref is resolved to a full sha
 * first; a revision already held costs no archive request.
 */
export async function fetchIntoStore(params: {
  store: AssetSpaceStore;
  remote: RemoteRepository;
  host: string;
  owner: string;
  repo: string;
  ref: string;
  maxBytes: number;
  resolved?: ResolvedRevision;
}): Promise<FetchIntoStoreResult> {
  const { store, remote } = params;
  const resolved =
    params.resolved ?? (await resolveRevision(remote, params.ref));
  const key: RevisionKey = {
    host: params.host,
    owner: params.owner,
    repo: params.repo,
    sha: resolved.sha,
  };
  const held = await store.readManifest(key);
  // RFC daa1988f Ч2 — a revision stored from a vault folder holds its synced
  // files only: a fetch downloads the archive and stores it complete.
  if (held !== null && held.complete) {
    return {
      key,
      manifest: held,
      created: false,
      written: 0,
      downloaded: false,
    };
  }
  const archive = await remote.archive(resolved.sha, {
    maxBytes: params.maxBytes,
  });
  const wrapperSha = archive.commitSha.toLowerCase();
  if (
    wrapperSha.length > 0 &&
    !resolved.sha.startsWith(wrapperSha) &&
    !wrapperSha.startsWith(resolved.sha)
  ) {
    throw new Error(
      `store: the archive of ${params.owner}/${params.repo}@${resolved.sha} names commit ${archive.commitSha}`,
    );
  }
  const put = await store.putFiles(
    key,
    archive.files.map((f) => ({ path: f.relPath, content: f.content })),
    { treeId: resolved.treeId, complete: true, source: "archive" },
  );
  return { ...put, key, downloaded: true };
}

/**
 * The key a vault has in the store registry: its real path (`store fetch`
 * binds by it), so a symbolic link or another spelling reaches the same
 * binding. A path that cannot be resolved is used as given.
 */
export function registryVaultPath(vault: string): string {
  try {
    return realpathSync(vault);
  } catch {
    return vault;
  }
}
