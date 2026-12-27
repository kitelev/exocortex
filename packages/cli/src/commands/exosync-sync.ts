/**
 * `exocortex exosync <sync|pull|push>` — ExoSync from the CLI (RFC 4e4dc453
 * Phase B parity, EKA M3.7 PA-exosync).
 *
 * Desktop counterpart to the plugin's «Exocortex: Sync / Pull / Push»
 * commands: it drives the SAME platform-free {@link SyncEngine} the plugin
 * composes in `SyncDepsFactory.buildSyncEngine`, but wires it from `node:fs`
 * instead of Obsidian's `vault.adapter`. ZERO engine edits — the only
 * platform-specific pieces are the injected ports below
 * (`nodeLocalFilesPort`, `nodeWatermarkFileIO`, `nodeMaterializationCheck`,
 * `nodeSha1`). The merge layer (`GatedStructuredMerger` + `StructuredMerger`),
 * quarantine sink (`LocalConflictCacheStore`), watermark store
 * (`FileWatermarkStore`) and sync-unit collection (`collectVaultSpecs`, shared
 * with `exosync-parity`) are reused verbatim from the core package.
 *
 * Directions (#3473): `sync` = full pull→merge→push cycle; `pull` applies
 * remote changes only (nothing leaves the device); `push` sends the local
 * delta only (remote changes are pinned to re-derive). Split runs never
 * resolve conflicts — they defer to a full `sync`.
 *
 * Unlike `exosync-parity` (read-only by construction) this command WRITES:
 *  - pulled remote changes land on disk through a writable `LocalFilesPort`
 *    (atomic temp+rename, parent-dir creation, no-op delete);
 *  - the per-device watermark (`exosync-watermarks.local.json`) is updated
 *    through a writable IO at the SAME path the plugin uses, so a subsequent
 *    plugin sync sees a consistent base.
 *
 * ⚠ Cross-process watermark caveat: the engine's D11 guard is per-process.
 * Do NOT run this while the plugin is mid-sync on the same vault — the
 * watermark write is last-writer-wins across processes (same limitation the
 * `exosync-parity` read-only IO documents).
 */

import { Command } from "commander";
import { promises as fsp, existsSync } from "node:fs";
import { randomUUID, webcrypto } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import * as yaml from "js-yaml";
import {
  CONFLICT_CACHE_STORE_FILENAME,
  FileLocalManifestStore,
  FileMountBaseStore,
  FileWatermarkStore,
  GatedStructuredMerger,
  LOCAL_MANIFEST_STORE_FILENAME,
  LocalConflictCacheStore,
  LocalOutboxStore,
  MOUNT_BASE_STORE_FILENAME,
  OUTBOX_STORE_FILENAME,
  StructuredMerger,
  SyncEngine,
  CONDITIONAL_STORE_FILENAME,
  WATERMARK_STORE_FILENAME,
  aggregateTimings,
  mountMarkerPath,
  REMOVING_ROOT,
  REMOVAL_TAIL,
  pluginMountMarkerPath,
  foreignWatermarkHost,
  formatQuota,
  formatRepoTimings,
  formatTimingsLine,
  orderChildrenFirst,
  syncProgressPhaseText,
  totalMs,
  type LocalFilesPort,
  type MaterializationCheckPort,
  type QuarantinePort,
  type RepoSyncResult,
  type RestCommitTransport,
  type Sha1Fn,
  type SyncDirection,
  type SyncProgressEvent,
  type SyncRepoSpec,
  type WatermarkFileIO,
  type YamlCodec,
  repositoryAudienceKey,
  RepositoryAudienceError,
  RepositoryAudiencesUnreadableError,
  GITHUB_HOST,
  checkRepositoryAudience,
} from "@kitelev/exocortex-core";
import { collectVaultSpecsOrRefuse } from "./exosync-parity.js";
import {
  EXOSYNC_TOKEN_FROM_GH_HELP,
  EXOSYNC_TOKEN_HELP,
  bindHostOrRefuse,
} from "../services/exosyncHostBinding.js";
import { registerQuarantineCommands } from "./exosync-quarantine.js";
import { RestPushService } from "../services/RestPushService.js";
import {
  appendSyncRunLog,
  runLogEntry,
  runLogPathFor,
} from "../services/syncRunLog.js";
import {
  nodeConditionalStoreIO,
  wireConditionalRequests,
  withSettledConditionalStores,
} from "../services/conditionalRequestTransport.js";
import { wireObjectCache } from "../services/objectCacheTransport.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { repoIsolatedGitEnv } from "../utils/repoIsolatedGitEnv.js";
import {
  registryVaultPath,
  resolveStoreRoot,
  storeContext,
  type StoreContext,
} from "../services/store/cliStore.js";
import { recoverInterruptedMounts } from "../services/store/mountPipeline.js";
import { replenishStoreAfterSync } from "../services/store/replenish.js";
import { withVaultLock } from "../services/store/vaultLock.js";

export interface ExosyncSyncOptions {
  vault: string;
  /** Obsidian config dir NAME (watermark + plugin-data location). */
  configDir?: string;
  json?: boolean;
  token?: string;
  tokenFromGh?: boolean;
  apiBase?: string;
  /** `false` from `--no-conditional-requests` (req af002ec4). Default on. */
  conditionalRequests?: boolean;
  /** `false` from `--no-object-cache` (req 086df113). Default on. */
  objectCache?: boolean;
  /**
   * `--repo <owner/name>` (repeatable, req 84033d13): limit the run to these
   * materialized repos. Absent / empty = every repo, exactly as before.
   */
  repo?: string[];
}

/**
 * req 84033d13 — pick the specs named by `--repo`. A name matches a spec when
 * it equals its `repoKey` (`owner/name#branch`) or that key without the
 * `#branch` suffix. Order of `specs` is preserved (the caller still applies
 * children-first ordering). Every name that matches nothing is returned in
 * `unknown` — the caller refuses the run rather than silently syncing less
 * than was asked for.
 */
export function selectReposForRun(
  specs: readonly SyncRepoSpec[],
  wanted: readonly string[] | undefined,
): { specs: SyncRepoSpec[]; unknown: string[] } {
  if (wanted === undefined || wanted.length === 0) {
    return { specs: [...specs], unknown: [] };
  }
  const matches = (spec: SyncRepoSpec, name: string): boolean =>
    spec.repoKey === name || spec.repoKey.split("#")[0] === name;
  const unknown = wanted.filter((name) => !specs.some((s) => matches(s, name)));
  return {
    specs: specs.filter((s) => wanted.some((name) => matches(s, name))),
    unknown,
  };
}

/** Injectable dependencies (tests). */
export interface ExosyncSyncDeps {
  transportFactory?: (token: string, apiBase?: string) => RestCommitTransport;
  ghTokenRunner?: () => string;
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  /**
   * stderr sink (req c0810b83): the paths a pull-only mirror overwrote /
   * added / removed, and a pull-only-list refusal, are mirrored here so a
   * caller that discards stdout still sees what was erased.
   */
  err?: (line: string) => void;
}

/**
 * Git blob content addressing (NOT a security context): the remote IS git,
 * which addresses blobs by SHA-1. WebCrypto via `node:crypto`, mirroring the
 * plugin's `webCryptoSha1` and `exosync-parity`'s `nodeSha1` (the CLI and
 * plugin deliberately keep separate per-runtime impls of the same Sha1Fn).
 */
export const nodeSha1: Sha1Fn = async (bytes) => {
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

/** js-yaml CORE_SCHEMA codec — date-like scalars MUST round-trip as strings
 * (the YamlCodec contract the StructuredMerger relies on). Same codec the
 * plugin's `coreSchemaYamlCodec` and `exosync-parity` use. */
const coreSchemaYaml: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) =>
    yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

/** Token precedence mirrors `exosync-parity` / `experimental rest-push`.
 * Sync touches PRIVATE repos (404-hidden without a PAT) and pushes commits,
 * so a token is always required. */
export function resolveToken(
  opts: Pick<ExosyncSyncOptions, "token" | "tokenFromGh">,
  deps: ExosyncSyncDeps,
): string {
  if (opts.tokenFromGh === true) {
    return RestPushService.resolveGhToken(deps.ghTokenRunner);
  }
  const env = deps.env ?? process.env;
  const token = opts.token || env.GITHUB_TOKEN || env.GH_TOKEN || "";
  if (token.length === 0) {
    throw new Error(
      "A GitHub token is required (private sync units read as 404 and push needs write scope). Use --token-from-gh, --token <pat>, or set GITHUB_TOKEN / GH_TOKEN.",
    );
  }
  return token;
}

/** Parse `https://github.com/<owner>/<repo>` → {owner, repo}; throws on a
 * non-GitHub / malformed URL (same allowlist as the REST mount/quarantine
 * path). */
export function parseGitHubRepoUrl(url: string): { owner: string; repo: string } {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
    url.trim(),
  );
  if (m === null) {
    throw new Error(
      `Invalid quarantine repo URL (expected https://github.com/<owner>/<repo>): ${url}`,
    );
  }
  return { owner: m[1], repo: m[2] };
}

/** Parent directory of a forward-slash path; `""` if top-level. */
function parentDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "" : p.slice(0, i);
}

/**
 * WRITABLE `LocalFilesPort` over `node:fs`, scoped to one repo mount folder.
 * Repo-relative forward-slash paths (the engine's contract). Writes are
 * atomic (temp + rename) and create parent folders; deletes are no-ops when
 * the path is already absent — mirroring the plugin's `vaultLocalFilesPort`.
 */
export function nodeLocalFilesPort(root: string): LocalFilesPort {
  const abs = (rel: string): string => path.join(root, rel);
  const walk = async (dir: string, out: string[]): Promise<void> => {
    let entries: Awaited<ReturnType<typeof fsp.readdir>>;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue; // submodule plumbing, never content
        await walk(full, out);
      } else if (entry.isFile()) {
        out.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  /** Atomic write: a temp of this write only (`.local.` infix — refused
   * by isSyncablePath) → rename. See {@link vaultFileTempPath}. */
  const writeAtomic = async (
    target: string,
    write: (tmp: string) => Promise<void>,
  ): Promise<void> => {
    const parent = path.dirname(target);
    await fsp.mkdir(parent, { recursive: true });
    await writeViaUniqueTemp(target, write, vaultFileTempPath(target));
  };
  return {
    async list(): Promise<string[]> {
      const out: string[] = [];
      if (existsSync(root)) await walk(root, out);
      return out;
    },
    read: (rel) => fsp.readFile(abs(rel), "utf-8"),
    async write(rel, content): Promise<void> {
      await writeAtomic(abs(rel), (tmp) => fsp.writeFile(tmp, content, "utf-8"));
    },
    async delete(rel): Promise<void> {
      await fsp.rm(abs(rel), { force: true });
    },
    async readBinary(rel): Promise<Uint8Array> {
      return new Uint8Array(await fsp.readFile(abs(rel)));
    },
    async writeBinary(rel, bytes): Promise<void> {
      const buf = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      await writeAtomic(abs(rel), (tmp) => fsp.writeFile(tmp, Buffer.from(buf)));
    },
    // mtime-manifest (perf): cheap metadata, no content read. `null` on ENOENT.
    async stat(rel): Promise<{ mtimeMs: number; size: number } | null> {
      try {
        const s = await fsp.stat(abs(rel));
        return { mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        return null;
      }
    },
  };
}

/** WRITABLE single-file watermark IO over `node:fs` (atomic temp + rename),
 * at the SAME `<configDir>/plugins/exocortex/exosync-watermarks.local.json`
 * the plugin writes — so plugin and CLI share one consistent base. */
export function nodeWatermarkFileIO(filePath: string): WatermarkFileIO {
  return {
    async read(): Promise<string | null> {
      try {
        return await fsp.readFile(filePath, "utf-8");
      } catch {
        return null;
      }
    },
    async writeAtomic(content: string): Promise<void> {
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await removeStaleTempFiles(filePath);
      await writeViaUniqueTemp(filePath, (tmp) =>
        fsp.writeFile(tmp, content, "utf-8"),
      );
    },
  };
}

/**
 * A temp of THIS write: no other writer — another exosync process on the
 * same vault, or a second store instance in this one — can share it.
 *
 * Bug 0920c2a5: every writer used one fixed `<target>.local.tmp`. Two
 * processes saving the same device-local store (a session's
 * `push --repo A` next to another's `push --repo B`, or the quiescent
 * deliverer) wrote into ONE temp: the first rename moved a file the other
 * process was still writing into place, and the second rename failed
 * ENOENT. The engine reports that as `error` before its push — on
 * 2026-12-04 a `push --repo kitelev/exoas-req` with 8 local changes ended
 * `pushed 0` (rc 1) while a `push --repo kitelev/exoas-exo-reqs` ran
 * alongside; the same command a minute later pushed all 8.
 *
 * `.local.tmp` stays the ending: `isSyncablePath` refuses the `.local.`
 * infix, so a leftover never enters the sync cycle.
 */
export function uniqueTempPath(target: string): string {
  return `${target}.${process.pid}-${randomUUID()}.local.tmp`;
}

/**
 * The temp of a VAULT file write: next to the target, its name independent of
 * the target's name. {@link uniqueTempPath} appends ~53 characters to the
 * name, and a file name is limited to 255 — a vault file named 203-245
 * characters, which the old `<name>.local.tmp` could still write, would fail
 * ENAMETOOLONG on every pull (review of PR #4722). Store files keep
 * {@link uniqueTempPath}: their names are short constants, and the orphan
 * sweep finds their temps by the store-name prefix.
 */
export function vaultFileTempPath(target: string): string {
  return path.join(
    path.dirname(target),
    `.exosync-${process.pid}-${randomUUID()}.local.tmp`,
  );
}

/**
 * Write through a temp of this write → rename. A failed write or rename
 * removes its own temp (best effort): each write has a new temp name, so a
 * leftover is no longer overwritten by the next write.
 */
export async function writeViaUniqueTemp(
  target: string,
  write: (tmp: string) => Promise<void>,
  tmp: string = uniqueTempPath(target),
): Promise<void> {
  try {
    await write(tmp);
    await fsp.rename(tmp, target);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * A store temp older than this is an orphan: its writer was killed between
 * the write and the rename. A store write takes well under a second, so a
 * younger temp may still be a live concurrent writer's (same cut-off as
 * `CacheManager`'s `STALE_TMP_MAX_AGE_MS`).
 */
export const STALE_STORE_TEMP_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * A store temp older than this is swept even when its pid names a live
 * process: pids get reused (another long-lived process, a container whose
 * CLI is pid 1 on every run), and without a ceiling such a leftover — tens
 * of MB for a watermark store — would stay forever. A real writer that slept
 * for a day mid-write then loses one run (rename ENOENT → rc 1), not data
 * (review round 2 of PR #4722).
 */
export const LIVE_WRITER_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** `<store>.<pid>-<uuid>.local.tmp` — the pid of the writer that owns it. */
const STORE_TEMP_PID = /^(\d+)-[0-9a-f-]{36}\.local\.tmp$/;

/**
 * True when a process with this pid exists (EPERM: it exists, not ours).
 * pid 0 is the caller's process group, never a writer.
 */
function processAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Remove orphaned temps of one store file — `<file>.<anything>.local.tmp`.
 * With a fixed temp name a killed writer left at most one, overwritten by
 * the next write; with a temp per write they would pile up (a watermark
 * store is tens of MB), so the store IO sweeps them before each write.
 *
 * A temp is removed when it is older than {@link STALE_STORE_TEMP_MAX_AGE_MS}
 * and its writer is gone. The writer is known only for this CLI's temps
 * (`<pid>-<uuid>` in the name): one whose pid is a live process is kept until
 * {@link LIVE_WRITER_TEMP_MAX_AGE_MS} — a machine that slept in the middle of
 * a write wakes up with an "old" temp that is still being written (review of
 * PR #4722). A temp without a pid — the plugin's fixed `<file>.local.tmp`, or
 * one left by an older CLI — is judged by its age alone. Best effort, never
 * throws.
 */
export async function removeStaleTempFiles(
  filePath: string,
  now: number = Date.now(),
): Promise<void> {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.`;
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  const cutoff = now - STALE_STORE_TEMP_MAX_AGE_MS;
  const liveCutoff = now - LIVE_WRITER_TEMP_MAX_AGE_MS;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".local.tmp")) continue;
    const owner = STORE_TEMP_PID.exec(name.slice(prefix.length));
    const writerAlive = owner !== null && processAlive(Number(owner[1]));
    const full = path.join(dir, name);
    try {
      const stat = await fsp.stat(full);
      if (stat.mtimeMs < (writerAlive ? liveCutoff : cutoff)) {
        await fsp.rm(full, { force: true });
      }
    } catch {
      // renamed or removed by its writer between readdir and stat — fine
    }
  }
}

/**
 * #3590 — node-backed mount-base store over the vault's device-local
 * `exosync-mountbase.local.json`. SINGLE source of the path convention so the
 * WRITE side (apply / mount commands) and the READ side (`exosync sync`) always
 * agree on the file — a mismatch would silently lose the recorded merge base
 * (safe, but the fix would not fire). `configDir` defaults to `.obsidian`,
 * matching the sync command's default.
 */
export function nodeMountBaseStore(
  vaultPath: string,
  configDir = ".obsidian",
): FileMountBaseStore {
  const filePath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    MOUNT_BASE_STORE_FILENAME,
  );
  return new FileMountBaseStore(nodeWatermarkFileIO(filePath));
}

const execFile = promisify(execFileCb);

/**
 * #3590 FULL fix — node-backed base BACKFILL source for AssetSpaces mounted
 * BEFORE the mount layer recorded their base (no `exosync-mountbase.local.json`
 * entry). Returns the commit SHA the submodule's working tree is checked out at
 * (`git submodule status <path>` → leading 40-hex SHA) — the genuine 3-way merge
 * base (local edits sit uncommitted on top; a true remote-head ancestor, which
 * the engine re-verifies before trusting — M1-safe). Returns `null` — never
 * throws — when the path is not an initialized submodule, git is unavailable, or
 * the output is unparseable; the engine then keeps its conservative
 * full-conflict fallback. Read-only `execFile` (no shell — injection-safe).
 */
export function nodeLocalBaseShaProvider(
  vaultPath: string,
): (spec: SyncRepoSpec) => Promise<string | null> {
  return async (spec) => {
    // A leading-dash localPath could be misread by git as an option — refuse it.
    if (spec.localPath.length === 0 || spec.localPath.startsWith("-")) {
      return null;
    }
    try {
      const { stdout } = await execFile(
        "git",
        ["-C", vaultPath, "submodule", "status", spec.localPath],
        // Run inside another repository's git hook, the inherited GIT_DIR /
        // GIT_INDEX_FILE would make git read THAT repository instead of the
        // vault (req 91b2c01a).
        {
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
          env: repoIsolatedGitEnv(process.env),
        },
      );
      const m = stdout.match(/^[ +\-U]?([0-9a-f]{40})\b/m);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  };
}

/**
 * CLI full-materialization gate (D19). The CLI has no plugin profile-apply /
 * staging state to consult, so the floor check is: mount folder exists +
 * (for non-file spaces) non-empty. An empty FileSpace folder is a legitimate
 * first-sync state (remote-wins pulls everything; no delete is inferred from
 * an empty synthetic base), so it is NOT vetoed.
 */
export function nodeMaterializationCheck(
  vaultPath: string,
): MaterializationCheckPort {
  return {
    async check(spec: SyncRepoSpec) {
      // RFC daa1988f Ф1 (req 5822b8f4) — a mount in progress, or one that
      // stopped before recording its watermark, owns the repository: no
      // deletion may be inferred from a folder whose base is not yet written.
      const marker = mountMarkerPath(spec.owner, spec.repo);
      if (existsSync(path.join(vaultPath, marker))) {
        return {
          fullyMaterialized: false,
          reason: `mount of ${spec.owner}/${spec.repo} is in progress or was interrupted (${marker})`,
        };
      }
      // RFC daa1988f Ч2 (review r2 of the plugin PR-2) — a download of the
      // plugin's profile switch has not finished: the folder may be partial.
      // The CLI does not settle it (the plugin does, at its next load or switch).
      const pluginMarker = pluginMountMarkerPath(spec.owner, spec.repo);
      if (existsSync(path.join(vaultPath, pluginMarker))) {
        return {
          fullyMaterialized: false,
          reason: `a download of ${spec.owner}/${spec.repo} by the Obsidian plugin has not finished (${pluginMarker}) — open the vault in Obsidian to settle it, or move ${spec.localPath} away and delete the marker by hand`,
        };
      }
      // RFC daa1988f Ч2 (review r1 of PR-2, decision A) — an unchecked copy of
      // this repository is under `.exocortex/removing/`: the folder on the
      // mount path may be a new one; no deletion may be inferred from it.
      const ownerDir = path.join(vaultPath, REMOVING_ROOT, spec.owner);
      if (existsSync(ownerDir)) {
        let names: string[] = [];
        try {
          names = await fsp.readdir(ownerDir);
        } catch {
          return {
            fullyMaterialized: false,
            reason: `${REMOVING_ROOT}/${spec.owner} could not be checked for an interrupted removal`,
          };
        }
        const copy = names.find(
          (n) => n.startsWith(`${spec.repo}.pending-`) && REMOVAL_TAIL.test(n),
        );
        if (copy !== undefined) {
          return {
            fullyMaterialized: false,
            reason: `an interrupted removal left ${REMOVING_ROOT}/${spec.owner}/${copy} unchecked — move it back or delete it by hand first`,
          };
        }
      }
      const dir = path.join(vaultPath, spec.localPath);
      if (!existsSync(dir)) {
        return {
          fullyMaterialized: false,
          reason: `mount folder ${spec.localPath} does not exist`,
        };
      }
      let entries = 0;
      try {
        entries = (await fsp.readdir(dir)).length;
      } catch {
        return {
          fullyMaterialized: false,
          reason: `mount folder ${spec.localPath} is not readable`,
        };
      }
      if (entries === 0 && spec.spaceKind !== "file") {
        return {
          fullyMaterialized: false,
          reason: `mount folder ${spec.localPath} is empty (mid-mount?)`,
        };
      }
      return { fullyMaterialized: true };
    },
  };
}

/**
 * req c0810b83 — one stdout line naming every path a pull-only mirror
 * touched, grouped by action: `pull-only mirror (local changes overwritten by
 * the remote head): restored a.md, b.md; added c.md; removed d.md`. `null`
 * when the repo is not pull-only or the mirror changed nothing.
 */
export function formatMirrorLine(r: RepoSyncResult): string | null {
  const m = r.mirrored;
  if (m === undefined) return null;
  const groups: string[] = [];
  if (m.restored.length > 0) groups.push(`restored ${m.restored.join(", ")}`);
  if (m.added.length > 0) groups.push(`added ${m.added.join(", ")}`);
  if (m.removed.length > 0) groups.push(`removed ${m.removed.join(", ")}`);
  if (groups.length === 0) return null;
  return `pull-only mirror (local changes overwritten by the remote head): ${groups.join("; ")}`;
}

/**
 * req c0810b83 — the same paths on stderr, ONE line per path
 * (`[ExoSync pull-only] <owner/repo>: <restored|added|removed> <path>`), so a
 * caller that discards stdout (or reads `--json`) still sees what the mirror
 * erased. Printed in BOTH output modes — stderr never corrupts the JSON blob.
 */
export function reportMirroredPaths(
  results: readonly RepoSyncResult[],
  err: (line: string) => void,
): void {
  for (const r of results) {
    const m = r.mirrored;
    if (m === undefined) continue;
    const repo = r.repoKey.split("#")[0];
    for (const p of m.restored) err(`[ExoSync pull-only] ${repo}: restored ${p}`);
    for (const p of m.added) err(`[ExoSync pull-only] ${repo}: added ${p}`);
    for (const p of m.removed) err(`[ExoSync pull-only] ${repo}: removed ${p}`);
  }
}

function printRepoResult(
  r: RepoSyncResult,
  out: (line: string) => void,
): void {
  const head = r.pushedSha !== undefined ? ` →@${r.pushedSha.slice(0, 7)}` : "";
  const resolvedSuffix =
    (r.outboxPushedCount ?? 0) > 0
      ? `, pushed ${r.outboxPushedCount} resolved`
      : "";
  const reconflictSuffix =
    (r.outboxReconflictedCount ?? 0) > 0
      ? `, ${r.outboxReconflictedCount} re-conflicted (remote moved)`
      : "";
  out(
    `${r.repoKey}${head}: ${r.status} — pulled ${r.pulledCount}, pushed ${r.pushedCount}, merged ${r.mergedCount}, quarantined ${r.quarantinedCount}${(r.pushedDeletes?.length ?? 0) > 0 ? `, deleted ${r.pushedDeletes!.length}` : ""}${resolvedSuffix}${reconflictSuffix}`,
  );
  if (r.detail !== undefined) out(`  ${r.detail}`);
  // req c0810b83 — what the pull-only mirror erased/restored, by path (the
  // per-path stderr lines are printed by `reportMirroredPaths`).
  const mirrorLine = formatMirrorLine(r);
  if (mirrorLine !== null) out(`  ${mirrorLine}`);
  for (const w of r.warnings) out(`  warn: ${w}`);
  // Surface the actual quarantined PATHS, not just the count — without this the
  // user only sees "quarantined N" and has no idea WHICH files need resolving
  // (finding a0a3d1d6). The resolver picks them up via `exosync quarantine list`.
  if ((r.quarantinedPaths?.length ?? 0) > 0) {
    out(
      `  quarantined (→ exosync quarantine resolve): ${r.quarantinedPaths!.join(", ")}`,
    );
  }
  if ((r.deferredPaths?.length ?? 0) > 0) {
    out(`  deferred (→ full sync): ${r.deferredPaths!.join(", ")}`);
  }
  if ((r.deferredDeletes?.length ?? 0) > 0) {
    out(`  deferred deletes: ${r.deferredDeletes.join(", ")}`);
  }
  // ExoSync Phase 0 (measure-first) — per-AS phase breakdown for desktop runs.
  if (r.timings !== undefined && totalMs(r.timings) > 0) {
    out(`  ${formatRepoTimings(r.repoKey, r.timings)}`);
  }
}

/** A repo result is a FAILURE (non-zero exit) when it left unresolved
 * divergence or could not run. `synced`, `skipped-not-materialized` and
 * `skipped-pull-only` (req c0810b83 — a bot pushing its whole vault must stay
 * green) are clean. */
function isFailureStatus(status: RepoSyncResult["status"]): boolean {
  return (
    status === "conflict" ||
    status === "full-conflict" ||
    status === "retry-exhausted" ||
    status === "busy" ||
    status === "auth-required" ||
    status === "error"
  );
}

/**
 * Core flow, exported for tests. Returns the intended exit code:
 * 0 = all repos clean; 1 = at least one repo unresolved/errored;
 * 2 = VACUOUS (no materialized sync units found — a green 0 here would be a
 * false certificate).
 *
 * Settles the ETag store this run wired before returning or re-throwing
 * (req 0700c0e0 — see `withSettledConditionalStores`).
 */
export async function runExosyncSync(
  direction: SyncDirection,
  opts: ExosyncSyncOptions,
  deps: ExosyncSyncDeps = {},
): Promise<number> {
  return withSettledConditionalStores(() =>
    runExosyncSyncUnsettled(direction, opts, deps),
  );
}

async function runExosyncSyncUnsettled(
  direction: SyncDirection,
  opts: ExosyncSyncOptions,
  deps: ExosyncSyncDeps = {},
): Promise<number> {
  const out = deps.out ?? ((line: string): void => console.log(line));
  const errOut = deps.err ?? ((line: string): void => console.error(line));
  // ticket 0b24c5d1 — under --json stdout carries ONLY the result array; every
  // diagnostic line (header, `warn:`, `--repo:`, refusals) goes to stderr, and
  // all of them are written before the array (it stays the last write).
  const diag = opts.json === true ? errOut : out;
  const vaultPath = path.resolve(opts.vault);
  if (!existsSync(vaultPath)) {
    throw new Error(`Vault path does not exist: ${vaultPath}`);
  }

  // RFC daa1988f Ф1 (req 5822b8f4) — an interrupted mount is completed or
  // rolled back under the vault lock BEFORE the materialized set is read, so a
  // vault whose only repository was mid-mount is cleaned up too. The sync's
  // own lock below repeats it (a mount may stop between the two).
  const recoveryConfigDir = opts.configDir ?? ".obsidian";
  await withVaultLock(
    vaultPath,
    `exosync ${direction} (recover)`,
    () =>
      recoverInterruptedMounts({
        vaultPath,
        watermarkStore: new FileWatermarkStore(
          nodeWatermarkFileIO(
            path.join(
              vaultPath,
              recoveryConfigDir,
              "plugins",
              "exocortex",
              WATERMARK_STORE_FILENAME,
            ),
          ),
        ),
        store: null,
        mountBaseStore: nodeMountBaseStore(vaultPath, recoveryConfigDir),
        sha1: nodeSha1,
        log: (line) => diag(line),
      }),
    { env: deps.env ?? process.env, mode: "shared" },
  );

  // req c0810b83 — a malformed pull-only list refuses the run (exit 2) before
  // any REST request: a line meant to protect a repo that does not parse must
  // never leave that repo silently two-way (its local edits would be pushed).
  const collected = collectVaultSpecsOrRefuse(
    vaultPath,
    opts.json === true ? () => undefined : out,
    errOut,
  );
  if (collected === null) {
    // A distinct local on purpose: the vacuous-exit journal block below is a
    // mutant anchor of exosync-sync.quota-journal.spec.json and must stay
    // the ONLY occurrence of its text.
    const refusalConfigDir = opts.configDir ?? ".obsidian";
    await appendSyncRunLog(
      runLogPathFor(vaultPath, refusalConfigDir),
      runLogEntry({
        command: "sync",
        vault: vaultPath,
        restCalls: 0,
        quota: undefined,
        exitCode: 2,
      }),
    );
    return 2;
  }
  const { specs: allSpecs, warnings } = collected;

  // RFC abf58840 Ф2 — bind the run to the device's expected host and read the
  // token for THAT host only now; a refusal makes no request and sends no
  // token (it was never read).
  const bound = bindHostOrRefuse({
    vaultPath,
    hosts: collected.hosts,
    opts,
    env: deps.env ?? process.env,
    resolveGitHubToken: () => resolveToken(opts, deps),
    out: opts.json !== true ? out : () => undefined,
    err: errOut,
    ...(opts.apiBase !== undefined ? { apiBase: opts.apiBase } : {}),
  });
  if (bound === null) {
    // A distinct local, as for the pull-only refusal above: the vacuous-exit
    // journal block below is a mutant anchor and must stay unique.
    const bindingRefusalConfigDir = opts.configDir ?? ".obsidian";
    await appendSyncRunLog(
      runLogPathFor(vaultPath, bindingRefusalConfigDir),
      runLogEntry({
        command: "sync",
        vault: vaultPath,
        restCalls: 0,
        quota: undefined,
        exitCode: 2,
      }),
    );
    return 2;
  }
  // RFC abf58840 Ф3 — a GitLab binding talks through the GitLab provider of the
  // remote port, over a GitLab-shaped transport on https://<host>/api/v4.
  const { token, remote } = bound;
  const pushService = new RestPushService({
    token,
    platform: remote.transport.platform,
    ...(remote.transport.apiBase !== undefined ? { apiBase: remote.transport.apiBase } : {}),
  });
  const rawTransport =
    deps.transportFactory?.(token, remote.transport.apiBase) ?? pushService.transport();

  for (const w of warnings) {
    // The helper has already put the pull-only warnings on stderr.
    if (opts.json === true && collected.pullOnlyWarnings.includes(w)) continue;
    diag(`warn: ${w}`);
  }
  if (allSpecs.length === 0) {
    diag(
      "Nothing to sync — no materialized AssetSpaces with a GitHub source found in this vault.",
    );
    // req e5e45283 — a finished run is journalled even when it did nothing.
    // `parity` already covers its own vacuous branch; leaving this one silent
    // would make "how many runs happened today" answerable only for one of the
    // two commands, which is the question the journal exists to answer.
    await appendSyncRunLog(
      runLogPathFor(vaultPath, opts.configDir ?? ".obsidian"),
      runLogEntry({
        command: "sync",
        vault: vaultPath,
        restCalls: 0,
        quota: undefined,
        exitCode: 2,
      }),
    );
    return 2;
  }

  // req 84033d13 — `--repo` scopes the run. An unknown name refuses the run
  // BEFORE any engine work (so no REST request is made): syncing a subset the
  // caller did not ask for, or nothing while reporting success, would both be
  // silent. The refusal names every rejected value and the available keys.
  const configDir = opts.configDir ?? ".obsidian";
  const selection = selectReposForRun(allSpecs, opts.repo);
  if (selection.unknown.length > 0) {
    diag(
      `❌ --repo: not among the ${allSpecs.length} materialized repo(s): ${selection.unknown.map((n) => JSON.stringify(n)).join(", ")}. Available: ${allSpecs
        .map((s) => s.repoKey.split("#")[0])
        .join(", ")}`,
    );
    await appendSyncRunLog(
      runLogPathFor(vaultPath, configDir),
      runLogEntry({
        command: "sync",
        vault: vaultPath,
        restCalls: 0,
        quota: undefined,
        exitCode: 2,
      }),
    );
    return 2;
  }
  const specs = selection.specs;

  const watermarkPath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    WATERMARK_STORE_FILENAME,
  );
  // mtime-manifest (perf) — sits next to the watermark in the same device-local
  // (`.local.`, Sync-excluded) store dir. Same single-file IO contract as the
  // watermark, so `nodeWatermarkFileIO` is reused verbatim.
  const manifestPath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    LOCAL_MANIFEST_STORE_FILENAME,
  );
  // Device-local conflict cache (offline-resolution foundation) — ALWAYS wired,
  // same `.local.` (Sync-excluded) store family as the watermark; reuses
  // `nodeWatermarkFileIO` verbatim. Captures the 3 versions of every conflict on
  // disk so the resolver works offline (PR-3) and conflicts are never dropped.
  const conflictCachePath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    CONFLICT_CACHE_STORE_FILENAME,
  );
  const conflictCache = new LocalConflictCacheStore({
    io: nodeWatermarkFileIO(conflictCachePath),
  });
  // Deferred-push outbox (PR-3b) — the engine flushes queued offline resolutions
  // on each non-pull sync (TOCTOU-guarded). Same `.local.` store family.
  const outboxPath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    OUTBOX_STORE_FILENAME,
  );
  const outbox = new LocalOutboxStore({ io: nodeWatermarkFileIO(outboxPath) });

  // The device-local conflict cache is the SOLE quarantine sink (the synced
  // git-repo quarantine store was retired — offline-resolution program).
  const quarantine: QuarantinePort = conflictCache;

  const watermarkStore = new FileWatermarkStore(nodeWatermarkFileIO(watermarkPath));
  // req af002ec4 — conditional Git Data reads. An unchanged repo answers 304
  // and GitHub does not charge the primary rate limit for it; an idle run over
  // 21 repos is 83 requests, ALL of them 304-able. Store sits next to the
  // watermark (device-local, `.local.` = Sync-excluded).
  // req af002ec4 × req 086df113 — ORDER MATTERS and the two do not overlap.
  // The SHA cache sits OUTSIDE: an immutable object it already holds costs no
  // request at all, so it must answer before a conditional request is even
  // built. Conditional reads sit INSIDE, for what the cache cannot serve —
  // mutable `git/refs`, and a SHA it has not seen.
  // The ETag store and the SHA cache key on GitHub URL shapes; a GitLab run
  // bypasses both (caches above the port are a later change).
  const { transport: conditionalTransport, cache: conditionalCache } =
    wireConditionalRequests(rawTransport, {
      ...(opts.conditionalRequests !== undefined
        ? { enabled: opts.conditionalRequests }
        : {}),
      ...(remote.gitlab ? { enabled: false } : {}),
      io: nodeConditionalStoreIO(
        path.join(
          vaultPath,
          configDir,
          "plugins",
          "exocortex",
          CONDITIONAL_STORE_FILENAME,
        ),
      ),
    });
  const { transport: readTransport, cache: objectCache } = wireObjectCache(
    conditionalTransport,
    {
      ...(opts.objectCache !== undefined ? { enabled: opts.objectCache } : {}),
      ...(remote.gitlab ? { enabled: false } : {}),
      sha1: nodeSha1,
    },
  );
  const engine = new SyncEngine({
    transport: readTransport,
    watermarkStore,
    // req bd51bdfc п. 11 — a record of another host is refused by naming this
    // file: deleting the repo's entry there is the CLI's way to start over.
    watermarkLocation: watermarkPath,
    // mtime-manifest local-hash skip (perf) — same IO/store family as the
    // watermark; skips reading+re-hashing unchanged asset files each sync.
    localManifestStore: new FileLocalManifestStore(
      nodeWatermarkFileIO(manifestPath),
    ),
    mountBaseStore: nodeMountBaseStore(vaultPath, configDir),
    localBaseShaProvider: nodeLocalBaseShaProvider(vaultPath),
    materializationCheck: nodeMaterializationCheck(vaultPath),
    localFilesFor: (spec) =>
      nodeLocalFilesPort(path.join(vaultPath, spec.localPath)),
    sha1: nodeSha1,
    redact: (m) => pushService.redact(m),
    commitMessage: (_spec, fileCount, deleteCount = 0) =>
      `exosync: ${fileCount} change(s)${deleteCount > 0 ? `, ${deleteCount} deletion(s)` : ""} (CLI)`,
    // GatedStructuredMerger without a SHACL gate still quarantines
    // unresolvable merges (D17) — parity with the plugin's Phase B wiring.
    mergeLayer: new GatedStructuredMerger(new StructuredMerger(coreSchemaYaml)),
    quarantine,
    outbox,
    ...(!remote.gitlab && opts.apiBase !== undefined ? { baseURL: opts.apiBase } : {}),
    // On a GitLab binding the history-base probes ride the same provider
    // (req 10ae04a4 п. 6, over the engine's backoff-free probe transport).
    ...(remote.remoteFor !== undefined ? { remoteFor: remote.remoteFor } : {}),
  });

  diag(
    `ExoSync ${direction}: ${specs.length} repo(s), vault ${vaultPath}`,
  );
  // req 84033d13 — a filtered run says what it LEFT OUT. A pending delta of an
  // unlisted repo is not sent by this run; without this line a caller with a
  // static list (a bot) would never learn that a newly mounted repo it writes
  // to is outside its list. The header above stays byte-identical (bot
  // harnesses parse it), so the scope goes on its own line.
  if (specs.length < allSpecs.length) {
    const left = allSpecs
      .filter((s) => !specs.includes(s))
      .map((s) => s.repoKey.split("#")[0]);
    diag(
      `--repo: ${specs.length} of ${allSpecs.length} materialized repo(s) in this run; not in this run (their pending delta is NOT sent): ${left.join(", ")}`,
    );
  }
  // Children before parents (deeper mount paths first) — D12 ordering.
  const ordered = orderChildrenFirst(specs);
  // Live in-flight trace so a long pull (the dominant restBlob phase) never
  // looks hung on the CLI, mirroring the plugin's step feed. `out` streams to
  // stdout as each phase fires. Suppressed under --json so the progress lines
  // never corrupt the machine-readable result blob.
  const onProgress =
    opts.json === true
      ? undefined
      : (event: SyncProgressEvent): void => {
          out(`[ExoSync] ${event.repoKey}: ${syncProgressPhaseText(event)}`);
        };
  // RFC daa1988f Ф1 (req 5822b8f4) — the vault lock a mount takes too: no
  // mount runs while this sync does, and an interrupted mount found under it
  // is completed or rolled back BEFORE the engine judges the materialized set.
  // A pull that leaves a repository clean stores its revision in the device
  // store when the vault is registered there (best-effort).
  const storeCtx = storeContext(resolveStoreRoot(undefined, deps.env ?? process.env), undefined, deps.env ?? process.env);
  // req f4d7a278 — a FIRST sync (no watermark yet) into a folder that already
  // exists brings the remote's files into the vault the way a mount does: the
  // same repository audience rule, before the lock and any request. A
  // repository synced before is left alone (an already mounted folder).
  const firstSyncRefusals =
    direction === "push" ? [] : await refuseFirstSyncs(ordered, watermarkStore, storeCtx, vaultPath);
  for (const r of firstSyncRefusals) diag(`[store] ${r.repoKey}: ${r.detail ?? "refused"}`);
  const toSync = ordered.filter(
    (s) => !firstSyncRefusals.some((r) => r.repoKey === s.repoKey),
  );
  const engineResults = await withVaultLock(vaultPath, `exosync ${direction}`, async () => {
    await recoverInterruptedMounts({
      vaultPath,
      watermarkStore,
      store: null,
      mountBaseStore: nodeMountBaseStore(vaultPath, configDir),
      sha1: nodeSha1,
      log: (line) => diag(line),
    });
    const synced = await engine.syncAll(toSync, direction, onProgress);
    if (direction !== "push") {
      const audience = await storeCtx.registry.audienceOf(registryVaultPath(vaultPath)).catch(() => null);
      if (audience !== null) {
        // req f4d7a278 — a repository declared for other audiences is not
        // stored here; declarations that cannot be read store nothing.
        const declared = await storeCtx.registry.listRepositories().catch((e: unknown) => {
          diag(`[store] nothing stored: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        });
        if (declared !== null) {
          const rules = new Map(declared.map((d) => [d.repository, d.audiences]));
          const rep = await replenishStoreAfterSync({
            vaultPath,
            store: storeCtx.open(audience),
            specs,
            results: synced,
            watermarkStore,
            allows: (host, owner, repo) => {
              let key: string;
              try {
                key = repositoryAudienceKey(host, owner, repo);
              } catch {
                return false; // a key the rule cannot read is never stored
              }
              const allowed = rules.get(key);
              return allowed === undefined || allowed.includes(audience);
            },
          });
          if (rep.stored.length > 0) {
            diag(`[store] stored ${rep.stored.length} revision(s) in the "${audience}" store: ${rep.stored.join(", ")}`);
          }
          if (rep.refused.length > 0) {
            diag(`[store] not stored in the "${audience}" store — declared for other audiences: ${rep.refused.join(", ")}`);
          }
        }
      }
    }
    return synced;
  }, { env: deps.env ?? process.env, mode: "shared" });
  const results: RepoSyncResult[] = [...firstSyncRefusals, ...engineResults];
  // Aggregated once and reused by BOTH the human summary and the run journal
  // (req e5e45283) — the journal must record the same numbers the user saw,
  // and recomputing them invites the two to drift.
  const aggTimings = aggregateTimings(results);
  // req c0810b83 — per-path stderr list of what pull-only mirrors changed,
  // in both output modes.
  reportMirroredPaths(results, errOut);

  if (opts.json === true) {
    out(JSON.stringify(results, null, 2));
  } else {
    for (const r of results) printRepoResult(r, out);
    const totals = results.reduce(
      (acc, r) => ({
        pulled: acc.pulled + r.pulledCount,
        pushed: acc.pushed + r.pushedCount,
        merged: acc.merged + r.mergedCount,
        quarantined: acc.quarantined + r.quarantinedCount,
      }),
      { pulled: 0, pushed: 0, merged: 0, quarantined: 0 },
    );
    // #4225 — pins left behind by push-only runs (deferred incoming changes)
    // are cleared only by a pull, and a push-only device never pulls, so they
    // accumulated unseen. The count rides in the Summary line itself: machine
    // readers parse that line and skip it as a known form, so the addition stays
    // silent for them and visible for a human. It counts EVERY pin, open
    // conflicts included — `quarantine list` breaks them down.
    const watermarks = await watermarkStore.getAll();
    let pinnedTotal = 0;
    for (const spec of specs) {
      const record = watermarks[spec.repoKey];
      // req bd51bdfc п. 11 — a record of another host is refused above and is
      // not this repo's base: its pins are not counted (`quarantine list`
      // does not list them either).
      if (record === undefined || foreignWatermarkHost(spec, record) !== null) continue;
      pinnedTotal += record.pinnedPaths?.length ?? 0;
    }
    const pinnedTail =
      pinnedTotal > 0 ? `, pinned ${pinnedTotal} (incl. conflicts; see \`exosync quarantine list\`)` : "";
    out(
      `Summary: ${results.length} repo(s) — pulled ${totals.pulled}, pushed ${totals.pushed}, merged ${totals.merged}, quarantined ${totals.quarantined}${pinnedTail}`,
    );
    // ExoSync Phase 0 (measure-first) — run-total per-phase breakdown so the
    // dominant phase is visible (which optimisation Phase 1 picks).
    if (totalMs(aggTimings) > 0) out(formatTimingsLine(aggTimings));
    // req 086df113 — make the saving OBSERVABLE. Without this line the cache
    // is invisible in normal use, and "did it help?" has no answer short of
    // counting packets.
    const objectStats = objectCache?.stats();
    if (objectStats !== undefined && objectStats.hits + objectStats.stores > 0) {
      out(
        `[ExoSync objects] ${objectStats.hits} served from cache, ${objectStats.misses} fetched, ${objectStats.stores} stored${objectStats.evictions > 0 ? `, ${objectStats.evictions} evicted` : ""}`,
      );
    }
    // req af002ec4 — сделать экономию НАБЛЮДАЕМОЙ. Без этой строки 304 не
    // отличим от 200 ни в одном пользовательском выводе: SyncPhaseTimer
    // считает ЛОГИЧЕСКИЕ вызовы транспорта (bumpRest срабатывает и на 304,
    // и на hit кэша), то есть «сколько запросов попросил алгоритм», а не
    // «сколько потрачено квоты». Счётчик самого механизма — единственная
    // величина, которая отвечает на вопрос «помогло ли».
    const condStats = conditionalCache?.stats();
    if (
      condStats !== undefined &&
      condStats.conditional + condStats.stored > 0
    ) {
      out(
        `[ExoSync conditional] ${condStats.notModified} not modified (304 — primary quota not spent) of ${condStats.conditional} validated, ${condStats.stored} validator(s) stored`,
      );
    }
    // req e5e45283 — cost AND remaining budget on one line, printed
    // unconditionally. The timings line above appears only when something was
    // timed, and the two lines above only when their mechanism did something —
    // so on a fast no-op run the quota would otherwise never be shown, which
    // is exactly the run whose spending nobody notices accumulating.
    out(
      `[ExoSync quota] ${aggTimings.counts.restCalls} REST | ${formatQuota(
        aggTimings.quota,
      )}`,
    );
  }

  const exitCode = results.some((r) => isFailureStatus(r.status)) ? 1 : 0;
  await appendSyncRunLog(
    runLogPathFor(vaultPath, configDir),
    runLogEntry({
      command: "sync",
      vault: vaultPath,
      restCalls: aggTimings.counts.restCalls,
      quota: aggTimings.quota,
      exitCode,
    }),
  );
  return exitCode;
}

/** Shared option wiring for the three direction subcommands. */
function withSyncOptions(cmd: Command): Command {
  return cmd
    .requiredOption("--vault <path>", "Vault root path")
    .option(
      "--config-dir <name>",
      "Obsidian config dir name (watermark location)",
      ".obsidian",
    )
    .option("--token <pat>", EXOSYNC_TOKEN_HELP)
    .option("--token-from-gh", EXOSYNC_TOKEN_FROM_GH_HELP)
    .option(
      "--json",
      "Print the full per-repo result array as JSON — the only thing on stdout; diagnostics go to stderr",
    )
    .option("--api-base <url>", "GitHub API base (testing)")
    .option(
      "--no-conditional-requests",
      "Do not send If-None-Match on Git Data reads (a 304 costs no primary quota)",
    )
    .option(
      "--no-object-cache",
      "Do not serve immutable git objects (commits/trees/blobs) from the local cache",
    )
    .option(
      "--repo <owner/name>",
      "Limit the run to this materialized repo (repeatable; owner/name or owner/name#branch). Default: every repo. Runs with different --repo on one vault are NOT safe in parallel (shared watermark/cache files)",
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    );
}

function makeDirectionAction(direction: SyncDirection) {
  return async (options: ExosyncSyncOptions): Promise<void> => {
    try {
      process.exitCode = await runExosyncSync(direction, options);
    } catch (error) {
      ErrorHandler.handle(error as Error, { command: `exosync ${direction}` });
      process.exitCode = 1;
    }
  };
}

export function exosyncCommand(): Command {
  const cmd = new Command("exosync").description(
    "ExoSync over the GitHub REST API: sync/pull/push the materialized AssetSpace set (CLI parity with the plugin; RFC 4e4dc453 Phase B). Read-only divergence check: `exosync-parity`.",
  );

  withSyncOptions(
    cmd
      .command("sync")
      .description("Full pull→merge→push cycle for every materialized repo"),
  ).action(makeDirectionAction("sync"));

  withSyncOptions(
    cmd
      .command("pull")
      .description(
        "Apply remote changes only (nothing leaves the device; local changes re-derive)",
      ),
  ).action(makeDirectionAction("pull"));

  withSyncOptions(
    cmd
      .command("push")
      .description(
        "Send the local delta only (remote changes are pinned to re-derive on the next pull/sync)",
      ),
  ).action(makeDirectionAction("push"));

  // Quarantine resolver + dedup-uids (finding a0a3d1d6) — kept in a sibling
  // module so this file stays focused on the sync directions.
  registerQuarantineCommands(cmd);

  return cmd;
}

/**
 * req f4d7a278 — the specs of a first sync (no watermark) the repository
 * audience rule refuses for this vault, as `error` results that name why.
 */
async function refuseFirstSyncs(
  specs: readonly SyncRepoSpec[],
  watermarkStore: { getAll(): Promise<Record<string, unknown>> },
  storeCtx: StoreContext,
  vaultPath: string,
): Promise<RepoSyncResult[]> {
  // One read of the watermark file, not one per repository.
  const synced = await watermarkStore.getAll();
  const firsts = specs.filter((spec) => synced[spec.repoKey] === undefined);
  if (firsts.length === 0) return [];
  let audience: string | null = null;
  let registryProblem: string | undefined;
  try {
    audience = await storeCtx.registry.audienceOf(registryVaultPath(vaultPath));
  } catch (e) {
    registryProblem = e instanceof Error ? e.message : String(e);
  }
  const refused: RepoSyncResult[] = [];
  for (const spec of firsts) {
    const host = spec.host ?? GITHUB_HOST;
    try {
      checkRepositoryAudience({
        repository: repositoryAudienceKey(host, spec.owner, spec.repo),
        allowed: await storeCtx.registry.repositoryAudiences(host, spec.owner, spec.repo),
        audience,
        vault: vaultPath,
        ...(registryProblem !== undefined ? { registryProblem } : {}),
      });
    } catch (e) {
      if (
        !(e instanceof RepositoryAudienceError) &&
        !(e instanceof RepositoryAudiencesUnreadableError)
      )
        throw e;
      refused.push({
        repoKey: spec.repoKey,
        status: "error",
        pulledCount: 0,
        pushedCount: 0,
        mergedCount: 0,
        quarantinedCount: 0,
        warnings: [],
        deferredDeletes: [],
        detail: `first sync refused — ${e.message}`,
      });
    }
  }
  return refused;
}
