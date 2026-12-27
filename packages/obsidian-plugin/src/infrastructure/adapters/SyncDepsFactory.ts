import type { App, DataAdapter } from "obsidian";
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
  PULL_ONLY_LIST_PATH,
  QuarantineResolver,
  SpaceSetRefusalError,
  SpaceSpecAccumulator,
  StructuredMerger,
  SyncEngine,
  WATERMARK_STORE_FILENAME,
  applyPullOnlyListText,
  classifySpaceDeclaration,
  mountMarkerPath,
  REMOVING_ROOT,
  REMOVAL_TAIL,
  pluginMountMarkerPath,
  type LocalFilesPort,
  type MaterializationCheckPort,
  type QuarantinePort,
  type Sha1Fn,
  type SyncRepoSpec,
  type WatermarkFileIO,
  type YamlCodec,
} from "@kitelev/exocortex-core";

import { GitSubmoduleOps } from "./GitSubmoduleOps";
import type { PluginLocalDataStore } from "./PluginLocalDataStore";
import {
  bindSyncHost,
  readExpectedHostText,
  syncRemoteFor,
  type SyncHostBinding,
} from "./SyncHostBinding";

/**
 * SyncDepsFactory — ExoSync Phase B plugin wiring (RFC 4e4dc453).
 *
 * Composes the platform-free {@link SyncEngine} (Phase A) from Obsidian
 * primitives, with ZERO engine edits (AC#2): the only platform-specific
 * pieces are the injected ports below.
 *
 *  - transport — the transport of the bound host (`SyncHostBinding`): GitHub
 *    — `GitHubRestClient.restTransport()`; GitLab — the GitLab `requestUrl`
 *    transport and the core GitLab provider of the remote port (RFC abf58840
 *    Ф5). Both ride Obsidian `requestUrl` (iOS-capable, no git binary). The
 *    engine wraps the transport in rate-limit backoff itself.
 *  - sha1 — WebCrypto `crypto.subtle.digest("SHA-1", …)` (available in the
 *    Obsidian renderer on both desktop Electron and mobile Capacitor;
 *    injectable for test environments without WebCrypto).
 *  - watermark store — {@link FileWatermarkStore} over `vault.adapter` at
 *    `<configDir>/plugins/<id>/exosync-watermarks.local.json` (the `.local.`
 *    infix is Obsidian-Sync-excluded AND `isSyncablePath`-refused, D8).
 *  - local files — `vault.adapter` scoped to the repo's mount path
 *    (`assetspaces/<owner>/<repo>`), atomic writes (tmp + remove + rename —
 *    `DataAdapter.rename` fails on an existing target on mobile, so the
 *    target is removed first; same order as `FileLogChannel.rotateIfNeeded`).
 *  - materialization gate (D19, degraded mobile form) — the REST/tarball
 *    mount layer keeps no manifest ("mount-state visibility is folder
 *    exists", `RestAssetSpaceMount`), so the check is: folder exists, is
 *    non-empty, no profile apply in flight (`_switchInProgress`, D11
 *    composition), and no staging dir is allocated for that AssetSpace
 *    (desktop mid-pull signal). Weaker than the CLI's manifest check by
 *    construction — documented in the RFC as the mobile floor.
 *  - merge layer — `GatedStructuredMerger` over js-yaml CORE_SCHEMA
 *    (date-like scalars MUST round-trip as strings per the YamlCodec
 *    contract). The optional SHACL merge-gate is NOT wired in Phase B —
 *    plugin-side ShapeRegistry/ClassHierarchy/triplesFor composition is a
 *    follow-up; unresolvable merges still quarantine (D17).
 *  - quarantine — the device-local `LocalConflictCacheStore` (offline-resolution
 *    foundation) is the SOLE quarantine sink: it persists the 3 versions of every
 *    conflict to a `.local.` (Sync-excluded) file so the resolver works offline.
 *    The synced git-repo quarantine store was retired (offline-resolution program);
 *    the cache is durable on its own (survives restart).
 */

/** Per-repo sync branch — re-exported from the core (ExoSync E1: the
 * constant moved to `spaceSpecCore` so the CLI shares it; see its docstring
 * for the repoKey/watermark-reset caveat). */
export { SYNC_BRANCH } from "@kitelev/exocortex-core";

/** Result of {@link collectSyncRepoSpecs}. */
export interface SyncSpecCollection {
  specs: SyncRepoSpec[];
  /** AssetSpace ABox uid per repoKey — staging-dir veto input (D19). */
  asUidByRepoKey: Map<string, string>;
  /** Skipped AssetSpaces (unparseable source). */
  warnings: string[];
  /**
   * The host the set is bound to (RFC abf58840 Ф5, req de7e45bc п. 1): decided
   * here, before any secret is read; the builders take it to pick the secret,
   * the transport and the remote factory. Required: a caller that drops it
   * must not compile (review HIGH of #4720 — an optional binding silently
   * fell back to github.com and sent the GitHub PAT there).
   */
  binding: SyncHostBinding;
  /**
   * FINDING-3 (al-ux-findings) — mount folders (`assetspaces/<owner>/<repo>`)
   * that exist on disk but match NO AssetSpace descriptor in the sync unit.
   * These are typically ad-hoc packs added via «Add a knowledge pack» by a URL
   * outside the registry: they mount (files pulled) but carry no `exo__AssetSpace`
   * descriptor, so ExoSync never pushes edits made in them. Surfaced as a notice
   * so the user is not silently surprised that their edits don't sync.
   */
  mountedNotDeclared: string[];
}

/**
 * Enumerate the sync unit (VL#4/D7): every AssetSpace ABox in the vault
 * whose derived mount folder (`assetspaces/<owner>/<repo>`) currently exists
 * on disk — i.e. the MATERIALIZED set. Unmounted AssetSpaces are excluded
 * here (not via the D19 gate) so each sync run is not flooded with
 * skipped-not-materialized warnings for spaces the device never mounted.
 *
 * Sources are classified by the core (`classifySpaceDeclaration`): a GitHub
 * source on github.com, or a GitLab source with `exo__AssetSpace_platform`.
 *
 * RFC abf58840 Ф5 (req de7e45bc п. 1; req bd51bdfc п. 9 as amended) — the set
 * is bound to ONE host here, BEFORE the stored secret is read and before any
 * request: anything the core classifier refuses (a host other than github.com
 * without the platform property, two hosts, one repo on two hosts, an
 * unreadable platform value), a malformed device pin
 * `.exocortex/exosync-host`, and a set on a host the device does not expect
 * make this function throw {@link SpaceSetRefusalError}; the callers build the
 * engine (and read the secret) only after collection, and surface the throw as
 * a failed run. A set on GitLab, with the pin naming its host, binds to GitLab.
 *
 * Per-declaration classification + dedupe live in the platform-free core
 * (`classifySpaceDeclaration` / `SpaceSpecAccumulator`, ExoSync E1) shared
 * with the CLI's `exosync-parity` collector — this function only supplies
 * the Obsidian walk (metadataCache frontmatter) and the existence check.
 */
export async function collectSyncRepoSpecs(
  app: App,
): Promise<SyncSpecCollection> {
  const acc = new SpaceSpecAccumulator();

  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    const fm = cache?.frontmatter as Record<string, unknown> | undefined;
    if (!fm) continue;

    const verdict = classifySpaceDeclaration(fm, file.path);
    if (verdict.kind === "not-space") continue;
    if (verdict.kind === "refuse") {
      acc.refuse(verdict.reason);
      continue;
    }
    if (verdict.warning !== undefined) acc.warnings.push(verdict.warning);
    if (verdict.kind === "skip") continue;

    const spec = acc.offer(verdict.candidate);
    if (spec === null) continue;

    let exists = false;
    try {
      exists = await app.vault.adapter.exists(spec.localPath);
    } catch {
      // adapter error → treat as not materialized (fail-closed, D19 spirit)
    }
    if (!exists) continue;

    acc.commit(verdict.candidate);
  }

  // RFC abf58840 Ф5 — refuse before the secret is read: core refusals first,
  // then bind the declared host set (mounted or not — the set the vault
  // declares is what a later run would reach) to the device's expected host.
  const refusals = acc.refusalReasons();
  if (refusals.length > 0) throw new SpaceSetRefusalError(refusals);
  const binding = bindSyncHost(
    acc.hostSet(),
    await readExpectedHostText(app.vault.adapter),
  );

  // req c0810b83 — mark pull-only sync units from the device-local list
  // `.exocortex/exosync-pull-only` through the SAME core helper the CLI
  // collector calls (one meaning on every surface). A malformed line throws
  // `PullOnlyListError` — the sync command surfaces it as a failed run rather
  // than silently pushing a repo the list meant to protect.
  const pullOnlyWarnings = applyPullOnlyListText(
    acc.specs,
    (await app.vault.adapter.exists(PULL_ONLY_LIST_PATH))
      ? await app.vault.adapter.read(PULL_ONLY_LIST_PATH)
      : null,
  );

  // FINDING-3 — detect mounted-but-undeclared packs: enumerate physical mount
  // folders and subtract the declared+materialized set. A folder present on
  // disk with no descriptor is an ad-hoc add (pulled by URL, never registered)
  // → it won't sync. Best-effort: any adapter error yields an empty list so a
  // listing failure never blocks the sync.
  const declaredPaths = new Set(acc.specs.map((s) => s.localPath));
  const mountFolders = await enumerateMountFolders(app);
  const mountedNotDeclared = mountFolders.filter((p) => !declaredPaths.has(p));

  return {
    specs: acc.specs,
    asUidByRepoKey: acc.asUidByRepoKey,
    warnings: [...acc.warnings, ...pullOnlyWarnings],
    mountedNotDeclared,
    binding,
  };
}

/**
 * Enumerate physical AssetSpace mount folders — `assetspaces/<owner>/<repo>`,
 * the canonical two-level layout `derivePath` produces. Pure filesystem walk
 * over `vault.adapter` (desktop + mobile). Best-effort: a missing `assetspaces`
 * dir or any list error yields `[]` (a detection helper must never throw into
 * the sync path).
 */
async function enumerateMountFolders(app: App): Promise<string[]> {
  const root = "assetspaces";
  const out: string[] = [];
  try {
    if (!(await app.vault.adapter.exists(root))) return out;
    const owners = (await app.vault.adapter.list(root)).folders;
    for (const owner of owners) {
      try {
        const repos = (await app.vault.adapter.list(owner)).folders;
        out.push(...repos);
      } catch {
        // one owner dir unreadable → skip it, keep the rest
      }
    }
  } catch {
    // assetspaces missing / unreadable → no mounts to report
  }
  return out;
}

/** Default `Sha1Fn` over WebCrypto (renderer-safe on desktop AND iOS). */
export const webCryptoSha1: Sha1Fn = async (
  bytes: Uint8Array,
): Promise<string> => {
  const digest = await crypto.subtle.digest(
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

/**
 * Atomic write over `vault.adapter`: write to a temp path, remove the
 * target if present, then rename. Target-removal-first mirrors
 * `FileLogChannel.rotateIfNeeded` — `DataAdapter.rename` onto an existing
 * path fails on mobile.
 *
 * The `.local.tmp` suffix keeps a crash-leftover temp file out of the SYNC
 * ENGINE via `isSyncablePath` (non-`.md` suffix AND `.local.` infix — both
 * refused symmetrically). Obsidian Sync's own `.local.` exclusion applies
 * to plugin-dir artifacts (data.local.json convention); inside the vault
 * proper a leftover could replicate depending on the user's file-type sync
 * settings — harmless, since it can never enter the sync cycle.
 */
async function writeAtomic(
  adapter: DataAdapter,
  path: string,
  content: string,
): Promise<void> {
  const tmp = `${path}.local.tmp`;
  await adapter.write(tmp, content);
  if (await adapter.exists(path)) {
    await adapter.remove(path);
  }
  await adapter.rename(tmp, path);
}

/** Parent directory of a vault-relative path; `""` if top-level. */
function parentDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "" : p.slice(0, i);
}

async function ensureDirChain(
  adapter: DataAdapter,
  dir: string,
): Promise<void> {
  if (dir.length === 0) return;
  if (await adapter.exists(dir)) return;
  const parent = parentDir(dir);
  if (parent.length > 0) await ensureDirChain(adapter, parent);
  await adapter.mkdir(dir);
}

/**
 * `LocalFilesPort` over `vault.adapter`, scoped to one repo mount folder.
 * Paths are repo-relative forward-slash (the engine's contract); the adapter
 * joins them under `rootPath`. Writes are atomic and create parent folders
 * (a pulled remote file may live in a brand-new subfolder).
 */
export function vaultLocalFilesPort(
  adapter: DataAdapter,
  rootPath: string,
): LocalFilesPort {
  const abs = (rel: string): string => `${rootPath}/${rel}`;
  const port: LocalFilesPort = {
    async list(): Promise<string[]> {
      const out: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        const listing = await adapter.list(dir);
        for (const f of listing.files) {
          out.push(f.slice(rootPath.length + 1));
        }
        for (const sub of listing.folders) {
          await walk(sub);
        }
      };
      if (await adapter.exists(rootPath)) {
        await walk(rootPath);
      }
      return out;
    },
    async read(path: string): Promise<string> {
      return adapter.read(abs(path));
    },
    async write(path: string, content: string): Promise<void> {
      const target = abs(path);
      const parent = parentDir(target);
      if (parent.length > 0) await ensureDirChain(adapter, parent);
      await writeAtomic(adapter, target, content);
    },
    async delete(path: string): Promise<void> {
      const target = abs(path);
      if (await adapter.exists(target)) {
        await adapter.remove(target);
      }
    },
    // Phase C byte-exact pair (file-mode repos). `DataAdapter.readBinary/
    // writeBinary` speak ArrayBuffer; the engine speaks Uint8Array.
    async readBinary(path: string): Promise<Uint8Array> {
      return new Uint8Array(await adapter.readBinary(abs(path)));
    },
    async writeBinary(path: string, bytes: Uint8Array): Promise<void> {
      const target = abs(path);
      const parent = parentDir(target);
      if (parent.length > 0) await ensureDirChain(adapter, parent);
      // Same atomic shape as writeAtomic: tmp (.local. infix — refused by
      // both syncable predicates) → remove target → rename.
      const tmp = `${target}.local.tmp`;
      const buf = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      await adapter.writeBinary(tmp, buf);
      if (await adapter.exists(target)) {
        await adapter.remove(target);
      }
      await adapter.rename(tmp, target);
    },
  };
  // mtime-manifest (perf): expose `stat` ONLY when the underlying adapter
  // supports it. Real Obsidian `DataAdapter.stat` is cheap metadata (no content
  // read) and works on desktop AND mobile; an adapter without it (an older
  // host, a partial test double) simply disables the optimisation — the engine
  // falls back to reading+hashing every file (status quo, zero regression),
  // never a crash.
  const rawStat = (
    adapter as {
      stat?: (
        path: string,
      ) => Promise<{ type?: string; mtime: number; size: number } | null>;
    }
  ).stat;
  if (typeof rawStat === "function") {
    port.stat = async (
      path: string,
    ): Promise<{ mtimeMs: number; size: number } | null> => {
      const s = await rawStat.call(adapter, abs(path));
      if (s === null || s === undefined || s.type !== "file") return null;
      return { mtimeMs: s.mtime, size: s.size };
    };
  }
  return port;
}

/** Single-file `WatermarkFileIO` over `vault.adapter` (D8 store). */
export function vaultWatermarkFileIO(
  adapter: DataAdapter,
  filePath: string,
): WatermarkFileIO {
  return {
    async read(): Promise<string | null> {
      if (!(await adapter.exists(filePath))) return null;
      return adapter.read(filePath);
    },
    async writeAtomic(content: string): Promise<void> {
      const parent = parentDir(filePath);
      if (parent.length > 0) await ensureDirChain(adapter, parent);
      await writeAtomic(adapter, filePath, content);
    },
  };
}

export interface MaterializationCheckOptions {
  adapter: DataAdapter;
  /** D11 composition — a profile apply in flight vetoes every repo. */
  isSwitchInProgress: () => boolean;
  /** AssetSpace uids with an allocated staging dir (desktop mid-pull). */
  getStagingAsUids: () => Promise<ReadonlySet<string>>;
  /** From {@link collectSyncRepoSpecs} — repoKey → AssetSpace ABox uid. */
  asUidByRepoKey: ReadonlyMap<string, string>;
}

/**
 * Degraded mobile D19 gate (see module docstring): folder exists + non-empty
 * + no apply in flight + no staging allocation for this AssetSpace. Deletes
 * are never inferred for a vetoed repo — the engine skips it with a warning.
 */
export function vaultMaterializationCheck(
  opts: MaterializationCheckOptions,
): MaterializationCheckPort {
  return {
    async check(spec: SyncRepoSpec) {
      if (opts.isSwitchInProgress()) {
        return {
          fullyMaterialized: false,
          reason: "profile apply in progress (D11) — sync after it finishes",
        };
      }
      // RFC daa1988f Ф1 (req 5822b8f4) — a CLI mount of this repository is in
      // progress, or stopped before recording its watermark: no deletion may
      // be inferred from a folder whose base is not yet written. Read through
      // the vault adapter, so the same gate holds on desktop and mobile.
      try {
        if (await opts.adapter.exists(mountMarkerPath(spec.owner, spec.repo))) {
          return {
            fullyMaterialized: false,
            reason: `mount of ${spec.owner}/${spec.repo} is in progress or was interrupted`,
          };
        }
      } catch {
        // Fail closed: an unanswerable marker check must not let a delete be
        // inferred — the repository is skipped with a warning this cycle.
        return {
          fullyMaterialized: false,
          reason: `mount marker of ${spec.owner}/${spec.repo} could not be checked`,
        };
      }
      // RFC daa1988f Ч2 (review r2 of PR-2) — a download of the profile switch
      // has not finished (or stopped): its folder is partial.
      try {
        if (await opts.adapter.exists(pluginMountMarkerPath(spec.owner, spec.repo))) {
          return {
            fullyMaterialized: false,
            reason: `the download of ${spec.owner}/${spec.repo} by a profile switch has not finished — the next switch (or a reload) settles it`,
            tellUser: true,
          };
        }
      } catch {
        return {
          fullyMaterialized: false,
          reason: `the download marker of ${spec.owner}/${spec.repo} could not be checked`,
          tellUser: true,
        };
      }
      // RFC daa1988f Ч2 (review r1 of PR-2, decision A) — an unchecked copy of
      // this repository is under `.exocortex/removing/`: a folder now on the
      // mount path may be a new one, and a sync would delete on the remote
      // every file it lacks. Refused until the copy is moved back or deleted.
      try {
        const ownerDir = `${REMOVING_ROOT}/${spec.owner}`;
        if (await opts.adapter.exists(ownerDir)) {
          const pendingPrefix = `${ownerDir}/${spec.repo}.pending-`;
          const listed = await opts.adapter.list(ownerDir);
          const copy = listed.folders.find((f) => f.startsWith(pendingPrefix) && REMOVAL_TAIL.test(f));
          if (copy !== undefined) {
            return {
              fullyMaterialized: false,
              reason: `an interrupted removal left ${copy} unchecked — the next switch (or a reload) settles it`,
              tellUser: true,
            };
          }
        }
      } catch {
        return {
          fullyMaterialized: false,
          reason: `${REMOVING_ROOT}/${spec.owner} could not be checked for an interrupted removal`,
          tellUser: true,
        };
      }
      const asUid = opts.asUidByRepoKey.get(spec.repoKey);
      if (asUid !== undefined) {
        try {
          const staging = await opts.getStagingAsUids();
          if (staging.has(asUid)) {
            return {
              fullyMaterialized: false,
              reason:
                "a staging dir is allocated for this AssetSpace (mid-pull)",
            };
          }
        } catch {
          // staging registry unreadable → don't veto on it (best-effort)
        }
      }
      let entries = 0;
      try {
        if (!(await opts.adapter.exists(spec.localPath))) {
          return {
            fullyMaterialized: false,
            reason: `mount folder ${spec.localPath} does not exist`,
          };
        }
        const listing = await opts.adapter.list(spec.localPath);
        entries = listing.files.length + listing.folders.length;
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
      // File-mode exception (Phase C, advisor C1): an empty FileSpace
      // folder is a legitimate first-sync state — the remote-wins
      // first-sync layer pulls everything; no delete inference can fire
      // (the synthetic base is empty, so nothing reads as locally deleted).
      return { fullyMaterialized: true };
    },
  };
}

/** js-yaml CORE_SCHEMA codec — date-like scalars round-trip as strings. */
export const coreSchemaYamlCodec: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) =>
    yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

export interface BuildSyncEngineOptions {
  app: App;
  localDataStore: PluginLocalDataStore;
  /** repoKey → AssetSpace uid map from {@link collectSyncRepoSpecs}. */
  asUidByRepoKey: ReadonlyMap<string, string>;
  /** From {@link collectSyncRepoSpecs} — required (no silent github.com default). */
  binding: SyncHostBinding;
  /** Test seam — defaults to {@link webCryptoSha1}. */
  sha1?: Sha1Fn;
}

export interface BuiltSyncEngine {
  engine: SyncEngine;
  /** Secret of the bound platform at build time; null ⇒ caller surfaces the R8 prompt. */
  pat: string | null;
  /**
   * Error-text masking of the bound platform — on GitLab it masks the stored
   * token VALUE too (a self-managed token need not carry a known prefix); the
   * command handlers apply it to every notice (req de7e45bc п. 5).
   */
  redact: (message: string) => string;
  /**
   * #3495 — whether the engine was built with a durable quarantine sink. Now
   * ALWAYS `true`: the device-local conflict cache is wired unconditionally and
   * is itself durable (survives restart), so conflicts are never silently
   * dropped. Retained so the caller's one-shot "no sink" warning stays inert.
   */
  quarantineConfigured: boolean;
}

/**
 * Build a fresh SyncEngine from the CURRENTLY stored PAT (Issue #3382
 * fresh-credential pattern — a PAT configured after onload is honoured
 * without a reload). NOTE: the engine instance is per-invocation, so its
 * internal D11 guard does NOT span invocations — the command handler keeps
 * its own `running` flag for cross-invocation exclusion.
 */
export async function buildSyncEngine(
  opts: BuildSyncEngineOptions,
): Promise<BuiltSyncEngine> {
  const { app, localDataStore } = opts;
  const sha1 = opts.sha1 ?? webCryptoSha1;
  // RFC abf58840 Ф5 — the secret, transport and remote factory of the bound
  // host (GitHub: the stored PAT and `GitHubRestClient.restTransport()`, as
  // before; GitLab: `gitlab-pat`, the GitLab transport and provider).
  const remote = await syncRemoteFor(app, opts.binding);
  const pat = remote.token;
  const transport = remote.transport;
  const adapter = app.vault.adapter;
  const configDir = app.vault.configDir;
  const watermarkPath = `${configDir}/plugins/exocortex/${WATERMARK_STORE_FILENAME}`;
  // #3590 — first-sync merge base, recorded at apply/mount time by
  // `RestAssetSpaceMount` under the SAME path convention (same vault.adapter,
  // same `.local.`-infix file).
  const mountBasePath = `${configDir}/plugins/exocortex/${MOUNT_BASE_STORE_FILENAME}`;
  // mtime-manifest (perf) — device-local, `.local.`-infix, same store family as
  // the watermark; skips reading+re-hashing unchanged asset files each sync
  // (the dominant iPhone cost on a 14-AS / ~6304-file vault).
  const manifestPath = `${configDir}/plugins/exocortex/${LOCAL_MANIFEST_STORE_FILENAME}`;

  // Device-local conflict cache (offline-resolution foundation) — ALWAYS wired,
  // same `.local.` (Sync-excluded) store family as the watermark. It captures
  // the 3 versions of every conflict on disk so the resolver can work offline
  // (PR-3). It is also a durable sink in its own right (survives restart), so
  // conflicts are NEVER silently dropped — the #3495 degraded-mode is gone.
  const conflictCachePath = `${configDir}/plugins/exocortex/${CONFLICT_CACHE_STORE_FILENAME}`;
  const conflictCache = new LocalConflictCacheStore({
    io: vaultWatermarkFileIO(adapter, conflictCachePath),
  });
  // Deferred-push outbox (PR-3b) — the engine flushes queued offline resolutions
  // on each non-pull sync (TOCTOU-guarded). Same `.local.` store family.
  const outboxPath = `${configDir}/plugins/exocortex/${OUTBOX_STORE_FILENAME}`;
  const outbox = new LocalOutboxStore({
    io: vaultWatermarkFileIO(adapter, outboxPath),
  });

  // The device-local conflict cache is the SOLE quarantine sink (the synced
  // git-repo quarantine store was retired — offline-resolution program). It is
  // durable on its own (survives restart) and feeds the offline resolver.
  const quarantine: QuarantinePort = conflictCache;

  // #3590 FULL fix — base BACKFILL source for AssetSpaces mounted BEFORE the
  // mount layer began recording their base (or by any path that never recorded
  // one): they have no `exosync-mountbase.local.json` entry, so the v16.98.7
  // recording fix could not fire and every first-sync false-conflicted (the
  // work-MacBook trigger). The provider returns the commit the local working
  // tree is based on — read AUTHORITATIVELY from the git submodule's checked-out
  // HEAD on desktop. On mobile (no git binary / no filesystem root → empty
  // basePath) it is simply absent: the engine keeps the conservative
  // full-conflict fallback (no regression). Same engine code path on both
  // platforms — the source degrades to null, no Platform.isMobile branch. The
  // engine verifies the SHA is a genuine ancestor before trusting it (M1-safe).
  let localBaseShaProvider:
    | ((spec: SyncRepoSpec) => Promise<string | null>)
    | undefined;
  const vaultRootPath =
    (adapter as unknown as { basePath?: string }).basePath ?? "";
  if (vaultRootPath.length > 0) {
    try {
      const gitOps = new GitSubmoduleOps({ vaultRootPath });
      localBaseShaProvider = (spec) => gitOps.submoduleHeadSha(spec.localPath);
    } catch {
      // git/node primitives unavailable → no backfill source (conservative).
      localBaseShaProvider = undefined;
    }
  }

  const engine = new SyncEngine({
    transport,
    watermarkStore: new FileWatermarkStore(
      vaultWatermarkFileIO(adapter, watermarkPath),
    ),
    // mtime-manifest local-hash skip (perf) — same vault.adapter IO/store
    // family as the watermark. The port's `stat` (added above) gates it.
    localManifestStore: new FileLocalManifestStore(
      vaultWatermarkFileIO(adapter, manifestPath),
    ),
    mountBaseStore: new FileMountBaseStore(
      vaultWatermarkFileIO(adapter, mountBasePath),
    ),
    ...(localBaseShaProvider !== undefined ? { localBaseShaProvider } : {}),
    materializationCheck: vaultMaterializationCheck({
      adapter,
      isSwitchInProgress: () => localDataStore.isSwitchInProgress(),
      getStagingAsUids: async () => {
        const entries = await localDataStore.readActiveStagingDirs();
        return new Set(entries.map((e) => e.asUid));
      },
      asUidByRepoKey: opts.asUidByRepoKey,
    }),
    localFilesFor: (spec) => vaultLocalFilesPort(adapter, spec.localPath),
    sha1,
    redact: remote.redact,
    ...(remote.remoteFor !== undefined ? { remoteFor: remote.remoteFor } : {}),
    // SHACL merge-gate deferred (follow-up): GatedStructuredMerger without
    // a gate still quarantines unresolvable merges (D17).
    mergeLayer: new GatedStructuredMerger(
      new StructuredMerger(coreSchemaYamlCodec),
    ),
    quarantine,
    outbox,
  });

  // A durable quarantine sink is now ALWAYS present (the device-local conflict
  // cache) — conflicts are always saved, so the #3495 "no sink" warning is moot.
  return { engine, pat, redact: remote.redact, quarantineConfigured: true };
}

export interface BuildQuarantineResolverOptions {
  app: App;
  /** From {@link collectSyncRepoSpecs} — required (no silent github.com default). */
  binding: SyncHostBinding;
  sha1?: Sha1Fn;
}

export interface BuiltQuarantineResolver {
  resolver: QuarantineResolver;
  /** Secret of the bound platform at build time; null ⇒ caller surfaces the R8 prompt. */
  pat: string | null;
  /** Error-text masking of the bound platform (see {@link BuiltSyncEngine.redact}). */
  redact: (message: string) => string;
}

/**
 * Build a fresh {@link QuarantineResolver} from the CURRENTLY stored PAT
 * (Issue #3382 fresh-credential pattern). The resolver reads the AssetSpace
 * head + commits resolutions over the SAME `restCommit` transport the engine
 * uses, and reads/writes the SAME device-local watermark
 * (`exosync-watermarks.local.json`) — so a resolution the plugin applies is the
 * exact base a subsequent CLI sync sees.
 */
export async function buildQuarantineResolver(
  opts: BuildQuarantineResolverOptions,
): Promise<BuiltQuarantineResolver> {
  const { app } = opts;
  const sha1 = opts.sha1 ?? webCryptoSha1;
  const remote = await syncRemoteFor(app, opts.binding);
  const pat = remote.token;
  const transport = remote.transport;
  const adapter = app.vault.adapter;
  const configDir = app.vault.configDir;
  const watermarkPath = `${configDir}/plugins/exocortex/${WATERMARK_STORE_FILENAME}`;
  // Device-local conflict cache (PR-2) — the resolver's OFFLINE source for a
  // conflict's remote+base versions (same `.local.` store the engine writes).
  const conflictCachePath = `${configDir}/plugins/exocortex/${CONFLICT_CACHE_STORE_FILENAME}`;
  const conflictCache = new LocalConflictCacheStore({
    io: vaultWatermarkFileIO(adapter, conflictCachePath),
  });
  // Deferred-push outbox (PR-3b) — resolve() queues offline resolutions here;
  // the engine flushes them on the next sync.
  const outboxPath = `${configDir}/plugins/exocortex/${OUTBOX_STORE_FILENAME}`;
  const outbox = new LocalOutboxStore({
    io: vaultWatermarkFileIO(adapter, outboxPath),
  });

  const resolver = new QuarantineResolver({
    transport,
    watermarkStore: new FileWatermarkStore(
      vaultWatermarkFileIO(adapter, watermarkPath),
    ),
    localFilesFor: (spec) => vaultLocalFilesPort(adapter, spec.localPath),
    sha1,
    redact: remote.redact,
    ...(remote.remoteFor !== undefined ? { remoteFor: remote.remoteFor } : {}),
    conflictCache,
    outbox,
  });
  return { resolver, pat, redact: remote.redact };
}
