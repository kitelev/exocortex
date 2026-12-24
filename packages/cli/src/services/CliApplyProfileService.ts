/**
 * CLI-side apply-profile orchestrator (Issue #3416 — UI↔CLI parity).
 *
 * Turns the `apply-profile` scaffold into a real mount-state switch: tears down
 * AssetSpaces NOT in the target profile's effective set and materialises those
 * that ARE, via the GitHub REST tarball path (no `git` binary). Mirrors the
 * plugin's mount-state model (the profile-apply manager REST switch):
 *
 *   - "an AssetSpace is materialised iff its derived folder exists on disk"
 *     (`derivePath(_source)` → `assetspaces/<owner>/<repo>`)
 *   - R24 TS-floor guard — the target profile's *declared* set (pre-floor) must
 *     explicitly include every floor AssetSpace; otherwise the switch refuses
 *     before any mutation (anti-self-brick, "explicit intent")
 *
 * Reuses the existing CLI Node-native mount mechanics
 * ({@link BootstrapAssetSpaceService.pullAssetSpace} +
 * `ensureGitmodulesEntry` / `unmountAssetSpace`) — already shipped + battle-
 * tested by the `bootstrap` command — instead of importing the Obsidian-coupled
 * `RestAssetSpaceMount`. The hexagonal core-extraction that would unify the
 * plugin + CLI mount paths behind one ports-based core is a DEFERRED follow-up
 * (the dual-mount drift surface is pre-existing from `bootstrap`, not introduced
 * here).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join, relative, sep } from "node:path";

import type { ApplyPlan } from "@kitelev/exocortex-core";
import {
  derivePath,
  deriveUrl,
  assertTsFloorReconciled,
  SDK_FLOOR,
  CATALOG_KEEP_NAMESPACES,
  TsFloorViolationError,
  parseYamlFrontmatterTolerant,
  classifyMountTransition,
  parkedPathFor,
  GITHUB_HOST,
  readSpacePlatform,
  sourceHostOf,
  SYNC_BRANCH,
  unsentLocalChanges,
  gitBlobSha,
  redactTokens,
  RepositoryAudienceError,
  RepositoryAudiencesUnreadableError,
  type AssetSpaceStore,
  type MountBaseStorePort,
  type MountState,
  type UnsentLocalChange,
  type WatermarkStorePort,
} from "@kitelev/exocortex-core";

import {
  ASSET_SPACE_CLASS_UID,
  PROFILE_CLASS_UID,
  parseWikilinkArray,
  type ResolveFilterResult,
} from "./CliProfileResolver.js";
import {
  BootstrapAssetSpaceService,
  REMOVING_ROOT,
  type RemoteTreeReader,
} from "./BootstrapAssetSpaceService.js";
import {
  OfflineMountError,
  chooseOfflineRevision,
  type MountAudienceGate,
} from "./store/mountPipeline.js";
import { nodeStoreSha1 } from "./store/cliStore.js";
import {
  VaultLockBusyError,
  withVaultLock,
  type VaultLockOptions,
} from "./store/vaultLock.js";
import { nodeWatermarkStore } from "./store/mountContext.js";
import { nodeMountBaseStore } from "../commands/exosync-sync.js";

/**
 * R24 TS-floor guard error. Re-exported from the `exocortex` core
 * ({@link exocortex/src/domain/profile/TsFloorGuard}) so the single class
 * identity is shared across plugin + CLI — `e instanceof TsFloorViolationError`
 * works regardless of import path. Retained as a named export here for
 * backward-compat with the `apply-profile` command.
 */
export { TsFloorViolationError };

/** AssetSpace descriptor metadata needed for the mount-state diff. */
export interface AssetSpaceInfo {
  /** `exo__Asset_uid` of the AssetSpace descriptor. */
  uid: string;
  /** Repo URL — `exo__AssetSpace_source` ?? legacy `exo__AssetSpace_git`. */
  git: string;
  /**
   * Derived vault-relative mount folder — `derivePath(git)` (Maven-style,
   * traversal-safe `assetspaces/<owner>/<repo>`). Descriptors whose source is
   * un-derivable (`derivePath` → null) are skipped by `scanVault` rather than
   * falling back to a guessed folder, because this folder feeds a destructive
   * `rmSync` on tear-down (see scanVault safety note).
   */
  folderName: string;
  /** Display label — `exo__AssetSpace_namespace` ?? derived ?? uid prefix. */
  label: string;
  /**
   * `exo__AssetSpace_namespace` (empty string when absent). The fork-safe
   * floor identity (issue #3511): the EKA central registry mints a NEW
   * descriptor UID for the same `$exo` AssetSpace, so the R24 floor guard
   * matches by namespace as well as by legacy UID.
   */
  namespace: string;
  /**
   * req `18ecf16f` / `d4ccc901` — RAW `exo__AssetSpace_dependsOnKind`: what
   * depending on THIS AssetSpace means. Kept uninterpreted so
   * `resolveDependencyKind`'s safe default (`tbox`) applies to every unreadable
   * form. Decides park vs destroy when this AssetSpace leaves the effective set.
   */
  dependsOnKind?: string;
  /**
   * RFC abf58840 Ф2 — why this descriptor is NOT a GitHub one (platform
   * GitLab, an unreadable platform value, a source host other than
   * github.com), or absent for a GitHub descriptor. `apply-profile` is a
   * GitHub-only command: a non-GitHub descriptor in the target set is refused,
   * never rewritten to a github.com address.
   */
  nonGitHubReason?: string;
  /**
   * RFC daa1988f Ч2 — the host the descriptor's source names (lower case;
   * `(unreadable)` when it names none). The removal check matches the vault's
   * watermark and stored revisions against it. Absent — github.com.
   */
  host?: string;
}

/**
 * `apply-profile` refused before any mount-state change (RFC abf58840 Ф2,
 * §Ч4): the target set holds a descriptor that is not on GitHub. Rewriting its
 * address to github.com (the historical `toHttpsGitHubUrl`) would pull another
 * repository from another host.
 */
export class NonGitHubAssetSpaceError extends Error {
  constructor(readonly descriptors: { uid: string; reason: string }[]) {
    super(
      `apply-profile supports GitHub AssetSpaces only; refusing (no mount changed): ${descriptors
        .map((d) => `${d.uid} — ${d.reason}`)
        .join("; ")}`,
    );
    this.name = "NonGitHubAssetSpaceError";
  }
}

/**
 * Why `fm` (an AssetSpace descriptor whose address is `source`) is not a
 * GitHub one, or `undefined`. Same reading as the sync classifier: the
 * platform property decides; without it, a source host other than github.com
 * is not GitHub either.
 */
export function nonGitHubReasonOf(
  fm: Record<string, unknown>,
  source: string,
): string | undefined {
  const platform = readSpacePlatform(fm);
  if (!platform.ok) return platform.reason;
  if (platform.platform !== null && platform.platform !== "github") {
    return `exo__AssetSpace_platform is ${platform.platform}`;
  }
  // GitHub only when proven: an unreadable host is not GitHub either.
  const host = sourceHostOf(source.replace(/\.git$/i, ""));
  if (host !== GITHUB_HOST) {
    return `source host ${host ?? "(unreadable)"} is not ${GITHUB_HOST}`;
  }
  return undefined;
}

/**
 * RFC daa1988f Ч2 — the switch is refused as a whole, before its first
 * change: an asset space it would remove holds edits that have not reached
 * the remote (or no base shows it holds none), or — offline — an asset space
 * it would mount has no revision in the store.
 */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ApplyProfileRefusedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`no asset space changed: ${reasons.join("; ")}`);
    this.name = "ApplyProfileRefusedError";
  }
}

/**
 * RFC daa1988f Ч2 — the check repeated right before a removal found a file
 * not on the remote that appeared after the first check: that folder is kept
 * and nothing after it runs. `done` lists what the switch had already
 * changed (it is not rolled back — re-running reconciles).
 */
export class ApplyProfileStoppedError extends Error {
  constructor(
    readonly reason: string,
    readonly done: { destroyed: string[] },
  ) {
    super(`stopped: ${reason}`);
    this.name = "ApplyProfileStoppedError";
  }
}

/** A file of a mount folder a removal would lose. */
interface FolderLoss {
  path: string;
  kind: UnsentLocalChange["kind"] | "unreadable";
}

/** A folder read for the removal check. */
interface HashedFolder {
  files: Array<{ path: string; blobSha: string }>;
  unreadable: string[];
  missing: boolean;
}

/** What the first removal check established, reused right before the removal. */
interface RemovalCheck {
  base: ReadonlyArray<{ path: string; blobSha: string }>;
  fileMode: boolean;
  /** Files shown to be on the remote: complete stored revisions + remote trees read. */
  proven: Array<{ path: string; blobSha: string }>;
}

/** Paths named in a refusal for unsent edits; the count names the rest. */
const UNSENT_PATHS_SHOWN = 5;

/** A single AssetSpace scheduled for tear-down. */
export interface TearDownTarget {
  asUid: string;
  folderName: string;
  label: string;
  files: string[];
  /** The descriptor's host (RFC daa1988f Ч2); absent — github.com. */
  host?: string;
}

/** A single AssetSpace scheduled for materialisation. */
export interface MaterializeTarget {
  asUid: string;
  folderName: string;
  /** HTTPS GitHub URL used for the tarball pull (normalised from `git`). */
  httpsUrl: string;
  label: string;
  /**
   * req `d4ccc901` — how the bytes arrive. `"unpark"` = local rename back from
   * `.exocortex/parked/` (offline, no download); `"pull"` = GitHub tarball.
   * Both reach the SAME destination state through the same bookkeeping; this
   * discriminates the acquisition step only.
   */
  source: "pull" | "unpark";
}

/** Result of {@link CliApplyProfileService.buildDiff}. */
export interface ApplyProfileDiff {
  toDestroy: TearDownTarget[];
  /**
   * req `d4ccc901` — AssetSpaces leaving the effective set over a SOFT edge:
   * moved aside, not deleted. Disjoint from {@link ApplyProfileDiff.toDestroy}
   * by construction (one classification per AssetSpace).
   */
  toPark: TearDownTarget[];
  toMaterialize: MaterializeTarget[];
  plan: ApplyPlan;
}

/** Result of {@link CliApplyProfileService.execute}. */
export interface ApplyProfileExecResult {
  destroyed: string[];
  /** req `d4ccc901` — moved to `.exocortex/parked/`, NOT deleted. */
  parked: string[];
  /** Includes unparked AssetSpaces — they reach `active` through this path. */
  materialized: string[];
}

export interface CliApplyProfileServiceOptions {
  /** Absolute vault root. */
  vaultPath: string;
  /**
   * Mount mechanics provider. Defaults to a fresh `BootstrapAssetSpaceService`.
   * Tests inject one with a fake `fetchImpl` so materialisation needs no
   * network.
   */
  mount?: BootstrapAssetSpaceService;
  /** Git ref to pull on materialise. Default `main`. */
  ref?: string;
  /**
   * RFC daa1988f Ч2 — `--offline`: every AssetSpace the switch mounts must
   * have a revision in the store ({@link chooseOfflineRevision}); checked
   * for the whole plan before the first change. The mount itself is told by
   * the `mount` service (built with `offline: true`).
   */
  offline?: boolean;
  /** The store of the vault's audience; `null`/absent — the vault is outside the store. */
  store?: AssetSpaceStore | null;
  /**
   * Req f4d7a278 — the repository audience rule of the vault (the mount
   * pipeline's own gate): checked for every AssetSpace the switch mounts
   * before the first change, so a refused one never leaves the switch half
   * done. Absent — only each mount checks it.
   */
  audienceGate?: MountAudienceGate;
  /** The vault's watermark store; default — the vault's own file. */
  watermarkStore?: WatermarkStorePort;
  /**
   * The reader of remote trees for the removal check; default — the `mount`
   * service's, never used with `offline`.
   */
  remoteTrees?: (owner: string, repo: string) => RemoteTreeReader;
  /** The vault's mount-base store; default — the vault's own file. */
  mountBaseStore?: MountBaseStorePort;
  /**
   * RFC daa1988f Ч2 — options of the vault lock the removals and the sweep of
   * `.exocortex/removing/` take (its wait bound comes from `env`).
   */
  lock?: VaultLockOptions;
}

/**
 * Convert any GitHub git URL form (HTTPS / SSH scp-like / git://) to the
 * canonical `https://github.com/<owner>/<repo>` form the tarball API needs.
 *
 * `derivePath` (url → `assetspaces/<owner>/<repo>`) composed with `deriveUrl`
 * (path → `https://github.com/<owner>/<repo>`) is the single source of truth for
 * the url→canonical-url reconstruction (RFC 0005 Phase 0 — the path→url half used
 * to be duplicated inline here). Falls back to the input unchanged when
 * `derivePath` cannot parse it (`deriveUrl` of a `derivePath` output never
 * returns null — the path is already validated).
 */
export function toHttpsGitHubUrl(git: string): string {
  // RFC abf58840 Ф2, §Ч4 — a non-GitHub address is refused, never rewritten:
  // `deriveUrl(derivePath(…))` would turn `https://gitlab.corp/g/r` into
  // `https://github.com/g/r`, another repository on another host.
  // An address whose host is not PROVEN github.com (`gl.corp/g/r`,
  // `//gl.corp/g/r`) is refused too — only an address that cannot be rewritten
  // at all (`derivePath` → null) passes through unchanged, as before.
  const folder = derivePath(git);
  const host = sourceHostOf(git);
  if (folder !== null && host !== GITHUB_HOST) {
    throw new Error(
      `refusing to rewrite a non-GitHub address to ${GITHUB_HOST}: ${git} (host ${host ?? "unreadable"})`,
    );
  }
  if (folder === null) return git;
  return deriveUrl(folder) ?? git;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".obsidian",
  ".exocortex",
  ".git",
]);

export class CliApplyProfileService {
  private readonly vaultPath: string;
  private readonly mount: BootstrapAssetSpaceService;
  private readonly ref: string;
  private readonly offline: boolean;
  private readonly store: AssetSpaceStore | null;
  private readonly audienceGate: MountAudienceGate | null;
  private readonly watermarkStore: WatermarkStorePort;
  private readonly mountBaseStore: MountBaseStorePort;
  private readonly remoteTrees: ((owner: string, repo: string) => RemoteTreeReader) | null;
  private readonly lock: VaultLockOptions;
  /** The first removal check of each folder (by folder name), kept for the recheck. */
  private readonly removalChecks = new Map<string, RemovalCheck>();

  constructor(opts: CliApplyProfileServiceOptions) {
    this.vaultPath = opts.vaultPath;
    this.mount = opts.mount ?? new BootstrapAssetSpaceService();
    this.ref = opts.ref ?? "main";
    this.offline = opts.offline === true;
    this.store = opts.store ?? null;
    this.audienceGate = opts.audienceGate ?? null;
    this.watermarkStore =
      opts.watermarkStore ?? nodeWatermarkStore(opts.vaultPath);
    this.mountBaseStore =
      opts.mountBaseStore ?? nodeMountBaseStore(opts.vaultPath);
    this.remoteTrees = this.offline
      ? null
      : (opts.remoteTrees ?? ((owner, repo) => this.mount.remoteTreeReader(owner, repo)));
    this.lock = opts.lock ?? {};
  }

  /**
   * Single vault walk collecting AssetSpace descriptors (class match by UID,
   * consistent with `CliProfileResolver`) and Profile labels. The
   * descriptor's *location* is irrelevant to the mount folder — a registry-
   * hosted descriptor (e.g. `exoas-kitelev-registry`) still describes an
   * AssetSpace that mounts at `derivePath(_source)`, so the descriptor survives
   * an unmount and provides the URL for switch-back.
   */
  scanVault(): {
    infos: AssetSpaceInfo[];
    profileLabels: Map<string, string>;
  } {
    const infos: AssetSpaceInfo[] = [];
    const profileLabels = new Map<string, string>();
    const seen = new Set<string>();
    const stack: string[] = [this.vaultPath];

    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
          stack.push(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const fm = this.readFrontmatter(full);
        if (fm === null) continue;
        const uid = fm["exo__Asset_uid"];
        if (typeof uid !== "string" || uid.length === 0) continue;

        const classes = parseWikilinkArray(fm["exo__Instance_class"]);

        if (classes.includes(ASSET_SPACE_CLASS_UID)) {
          if (seen.has(uid)) continue;
          // Dual-read `_source ?? _git` (RFC 01a83de8 v10 T3).
          const source =
            typeof fm["exo__AssetSpace_source"] === "string"
              ? (fm["exo__AssetSpace_source"] as string)
              : "";
          const git =
            source ||
            (typeof fm["exo__AssetSpace_git"] === "string"
              ? (fm["exo__AssetSpace_git"] as string)
              : "");
          // `git` is essential for both folder derivation and materialise.
          // `namespace` is NOT required: real registry descriptors (Maven-
          // style, e.g. testlib) legitimately omit it — gating on it would
          // silently drop them from the switch. Label falls back gracefully.
          if (git.length === 0) continue;
          // Destructive-op safety: the mount folder MUST be DERIVABLE from the
          // source URL (`assetspaces/<owner>/<repo>` — always traversal-safe,
          // see AssetSpacePathDeriver). The plugin falls back to the
          // descriptor's own parent folder when `derivePath` fails, but for the
          // CLI's destructive `rmSync` that fallback would tear down the
          // descriptor's registry/location — or the VAULT ROOT for a root-level
          // descriptor (empty folder). Skip undeterminable descriptors entirely.
          const folderName = derivePath(git);
          if (folderName === null) continue;
          const namespace =
            typeof fm["exo__AssetSpace_namespace"] === "string"
              ? (fm["exo__AssetSpace_namespace"] as string)
              : "";
          const label =
            namespace || lastSegment(folderName) || uid.slice(0, 8);
          const rawKind = fm["exo__AssetSpace_dependsOnKind"];
          const dependsOnKind =
            typeof rawKind === "string"
              ? rawKind
              : Array.isArray(rawKind) && typeof rawKind[0] === "string"
                ? (rawKind[0] as string)
                : undefined;
          seen.add(uid);
          const nonGitHubReason = nonGitHubReasonOf(fm, git);
          infos.push({
            uid,
            git,
            folderName,
            label,
            namespace,
            dependsOnKind,
            host: (sourceHostOf(git.replace(/\.git$/i, "")) ?? "(unreadable)").toLowerCase(),
            ...(nonGitHubReason !== undefined ? { nonGitHubReason } : {}),
          });
        }

        if (classes.includes(PROFILE_CLASS_UID)) {
          const label = fm["exo__Asset_label"];
          if (typeof label === "string" && label.length > 0) {
            profileLabels.set(uid, label);
          }
        }
      }
    }
    return { infos, profileLabels };
  }

  /**
   * R24 TS-floor guard. The profile's *declared* AssetSpace set (pre-floor —
   * `result.declaredOntologies` intersected with known AssetSpace UIDs) must
   * contain every floor AssetSpace, otherwise the apply would tear one
   * down and brick the engine.
   *
   * EV8 — delegates to the single named guard in `exocortex`. The CLI/headless
   * engine enforces the **SDK floor** = `{exo}` (RFC 5aa2a73a / #3440):
   * `$shared-identities` and `$exocmd` are optional, so a bare SDK vault
   * legitimately omits them. Tests live in `packages/core/tests/domain/profile/`.
   *
   * Issue #3511 (EKA Alpha) — the floor is matched by legacy UID OR
   * `exo__AssetSpace_namespace`, so a central-registry vault whose `$exo`
   * descriptor carries a different UID (but namespace `"exo"`) still satisfies
   * the floor. `declaredNamespaces` is the set of namespaces of the declared
   * (closure ∩ known) AssetSpaces.
   *
   * @throws {TsFloorViolationError} if the SDK floor is satisfied by neither
   *   a declared UID nor a declared namespace.
   */
  assertTsFloor(
    declaredAsUids: ReadonlySet<string>,
    declaredNamespaces: ReadonlySet<string>,
  ): void {
    assertTsFloorReconciled(declaredAsUids, declaredNamespaces, SDK_FLOOR);
  }

  /**
   * Compute the mount-state diff + the `ApplyPlan` from the resolver's
   * engaged result. Pure (no filesystem mutation) — `existsSync` reads only.
   */
  buildDiff(params: {
    targetProfileUid: string;
    targetProfileLabel: string;
    sourceProfileUid: string | null;
    sourceProfileLabel: string;
    result: ResolveFilterResult;
    infos: AssetSpaceInfo[];
  }): ApplyProfileDiff {
    const { targetProfileUid, targetProfileLabel, sourceProfileUid, sourceProfileLabel, result, infos } =
      params;

    const infoByUid = new Map<string, AssetSpaceInfo>();
    for (const info of infos) infoByUid.set(info.uid, info);
    const knownAsUids = new Set(infoByUid.keys());

    // R24 — declared (pre-floor) AssetSpace set the user explicitly intends.
    // `result.declaredOntologies` is the `_includes` chain expanded by the
    // `exo__AssetSpace_dependsOn` closure (issue #3511), so a leaf-only profile's
    // transitive floor dependency (e.g. exoas-exo) is part of the declared set.
    const declaredAsUids = new Set<string>();
    const declaredNamespaces = new Set<string>();
    for (const uid of result.declaredOntologies) {
      if (knownAsUids.has(uid)) {
        declaredAsUids.add(uid);
        const ns = infoByUid.get(uid)?.namespace;
        if (ns !== undefined && ns.length > 0) declaredNamespaces.add(ns);
      }
    }
    this.assertTsFloor(declaredAsUids, declaredNamespaces);

    // Effective set for the mount-state diff. `result.effective` derives folder
    // membership from the resolver's own (1-level `parentFolderRelative`)
    // folderMap, which can drop a declared AssetSpace whose descriptor lives
    // under a Maven 2-level mount (`assetspaces/<owner>/<repo>`). scanVault's
    // `knownAsUids` use derivePath (the canonical mount-folder deriver), so we
    // union the user's DECLARED-and-known AS in to honour explicit intent.
    // Necessary after issue #3426: with exocmd removed from the SDK floor it is
    // no longer auto-injected, so a profile that explicitly includes exocmd
    // must still retain it here (SDK-floor members survive via result.effective
    // regardless).
    const effective = new Set<string>([...result.effective, ...declaredAsUids]);

    // RFC abf58840 Ф2, §Ч4 — `apply-profile` is not part of the GitLab
    // delivery: a non-GitHub descriptor in the target set is refused here,
    // while the diff is still pure — before any mount changes and before any
    // request.
    const nonGitHub = infos
      .filter((i) => effective.has(i.uid) && i.nonGitHubReason !== undefined)
      .map((i) => ({ uid: i.uid, reason: i.nonGitHubReason as string }));
    if (nonGitHub.length > 0) throw new NonGitHubAssetSpaceError(nonGitHub);

    // req `d4ccc901` — mount-state is now THREE-valued. `active` keeps its
    // historical definition (the derived folder exists); `parked` means the
    // folder was moved under `.exocortex/parked/` and the bytes are still on
    // this device; `absent` means neither. `active` wins if both paths somehow
    // exist — the live mount is the copy in use, and `parkAssetSpace` refuses
    // that collision rather than resolving it silently.
    const stateByUid = new Map<string, MountState>();
    for (const info of infos) {
      const state: MountState = existsSync(join(this.vaultPath, info.folderName))
        ? "active"
        : existsSync(join(this.vaultPath, parkedPathFor(info.folderName)))
          ? "parked"
          : "absent";
      stateByUid.set(info.uid, state);
    }
    const materializedUids = new Set<string>(
      [...stateByUid].filter(([, s]) => s === "active").map(([uid]) => uid),
    );

    // EKA Alpha (issue #3511) — never tear down the catalog AssetSpaces
    // (central registry + profiles) that supply descriptors/profiles for
    // resolution. Keep any already-materialised one so a leaf-profile apply
    // can't `rm` the registry that holds every descriptor (one-level
    // self-brick). NOT force-materialised — a vault without them is unaffected.
    for (const info of infos) {
      if (
        CATALOG_KEEP_NAMESPACES.has(info.namespace) &&
        materializedUids.has(info.uid)
      ) {
        effective.add(info.uid);
      }
    }

    // req `d4ccc901` — one classification pass over every known AssetSpace.
    // Departures PARTITION: an AssetSpace goes to `toDestroy` XOR `toPark`,
    // never both, because parking moves the whole mount folder. That partition
    // is what keeps the confirm-gate honest — `filesToDestroy` is derived from
    // `toDestroy` alone, so a parked AssetSpace's files are absent from the
    // "N files to remove" count instead of being reported twice under two
    // different verbs.
    const toDestroy: TearDownTarget[] = [];
    const toPark: TearDownTarget[] = [];
    const toMaterialize: MaterializeTarget[] = [];

    for (const info of infos) {
      const transition = classifyMountTransition({
        state: stateByUid.get(info.uid) ?? "absent",
        inEffectiveSet: effective.has(info.uid),
        dependsOnKind: info.dependsOnKind,
      });
      switch (transition) {
        case "none":
          break;
        case "destroy":
          toDestroy.push({
            asUid: info.uid,
            folderName: info.folderName,
            label: info.label,
            files: this.enumerateFilesUnder(info.folderName),
            ...(info.host !== undefined ? { host: info.host } : {}),
          });
          break;
        case "park":
          toPark.push({
            asUid: info.uid,
            folderName: info.folderName,
            label: info.label,
            files: this.enumerateFilesUnder(info.folderName),
          });
          break;
        // `unpark` and `materialize` are the same destination — `active` — and
        // travel one list so they share the post-acquisition bookkeeping
        // (`.gitmodules` registration). Only `source` differs, and it decides
        // one thing: whether the bytes come off this device or the network.
        case "unpark":
        case "materialize":
          toMaterialize.push({
            asUid: info.uid,
            folderName: info.folderName,
            httpsUrl: toHttpsGitHubUrl(info.git),
            label: info.label,
            source: transition === "unpark" ? "unpark" : "pull",
          });
          break;
      }
    }

    const filesToDestroy = new Map<string, string[]>();
    for (const t of toDestroy) filesToDestroy.set(t.asUid, t.files);

    const unparkedUids = new Set(
      toMaterialize.filter((t) => t.source === "unpark").map((t) => t.asUid),
    );

    const plan: ApplyPlan = {
      targetProfileUid,
      targetProfileLabel,
      sourceProfileUid,
      sourceProfileLabel,
      filesToDestroy,
      assetSpacesBeingTornDown: toDestroy.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
        fileCount: t.files.length,
      })),
      assetSpacesBeingParked: toPark.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
        fileCount: t.files.length,
      })),
      assetSpacesBeingMaterialized: toMaterialize.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
      })),
      assetSpacesBeingUnparked: toMaterialize
        .filter((t) => unparkedUids.has(t.asUid))
        .map((t) => ({ asUid: t.asUid, asLabel: t.label })),
    };

    return { toDestroy, toPark, toMaterialize, plan };
  }

  /**
   * Execute the diff: unmount each tear-down target, then materialise each
   * AssetSpace via REST tarball pull + `.gitmodules` append. Tear-down before
   * materialise mirrors the plugin's destroy-then-materialise ordering.
   *
   * No rollback (mount-state is self-describing — re-running reconciles to the
   * target). Idempotent at the per-AS level: a target already in the desired
   * state would not appear in the diff.
   */
  async execute(diff: ApplyProfileDiff): Promise<ApplyProfileExecResult> {
    // RFC daa1988f Ч2 — every refusal before the first change.
    await this.preflight(diff);
    const destroyed: string[] = [];
    const parked: string[] = [];
    const materialized: string[] = [];

    // RFC daa1988f Ч2 — the removals run under the vault's lock, the one a
    // mount and the CLI sync take: a sync reads a folder twice (its changes,
    // then its file list), and a removal moving the folder between the two
    // would hand it an empty list. The mounts below take the lock themselves,
    // so it is released before them.
    if (diff.toDestroy.length > 0) {
      try {
        await withVaultLock(
          this.vaultPath,
          "apply-profile (remove)",
          () => this.removeAll(diff, destroyed),
          this.lock,
        );
      } catch (err) {
        if (err instanceof VaultLockBusyError) {
          throw new ApplyProfileRefusedError([`remove-refused: ${err.message}`]);
        }
        throw err;
      }
    }

    // req `d4ccc901` — parking runs with the other departures, before any
    // arrival, so a mount folder is always vacated before it could be claimed.
    for (const target of diff.toPark) {
      this.mount.parkAssetSpace(this.vaultPath, target.folderName);
      parked.push(target.asUid);
    }

    for (const target of diff.toMaterialize) {
      // req `d4ccc901` — ONE arrival path. `source` selects how the bytes are
      // acquired and nothing else: the `.gitmodules` registration and the
      // `materialized` bookkeeping below are shared, so an unparked AssetSpace
      // cannot end up in a half-registered state that a pulled one avoids.
      if (target.source === "unpark") {
        // req f4d7a278 — again right before the move (a declaration made since
        // the preflight applies too); a pull checks it inside the pipeline.
        if (this.audienceGate !== null) {
          const { owner, repo } = ownerRepoOf(target.folderName);
          await this.audienceGate.check(GITHUB_HOST, owner, repo);
        }
        this.mount.unparkAssetSpace(this.vaultPath, target.folderName);
      } else {
        const absTarget = join(this.vaultPath, target.folderName);
        await this.mount.pullAssetSpace(target.httpsUrl, this.ref, absTarget);
      }
      this.mount.ensureGitmodulesEntry(
        this.vaultPath,
        target.folderName,
        target.httpsUrl,
      );
      materialized.push(target.asUid);
    }

    return { destroyed, parked, materialized };
  }

  /**
   * RFC daa1988f Ч2 — each removal of the plan, in order, under the caller's
   * lock: the folder may have changed since the first check, so it is checked
   * again against the same base and proofs, with no request; moved aside;
   * checked once more as moved; and only then deleted.
   */
  private async removeAll(diff: ApplyProfileDiff, destroyed: string[]): Promise<void> {
    for (const target of diff.toDestroy) {
      const { owner, repo } = ownerRepoOf(target.folderName);
      const stop = (why: string): never => {
        throw new ApplyProfileStoppedError(why, { destroyed: [...destroyed] });
      };
      const check = this.removalChecks.get(target.folderName);
      if (check === undefined) stop(`${owner}/${repo} was not checked before its removal`);
      const before = await this.folderLosses(target.folderName, check as RemovalCheck);
      if (before.length > 0) {
        stop(
          `${owner}/${repo} holds ${before.length} file(s) not on the remote since the first check: ${describeChanges(before)}`,
        );
      }
      let staged: string | null = null;
      try {
        staged = this.mount.stageRemoval(this.vaultPath, target.folderName);
      } catch (err) {
        stop(`${owner}/${repo}: ${messageOf(err)}`);
      }
      if (staged === null) {
        this.mount.unmountAssetSpace(this.vaultPath, target.folderName);
      } else {
        const after = await this.folderLosses(staged, check as RemovalCheck);
        if (after.length > 0) {
          const lost = `${owner}/${repo} holds ${after.length} file(s) not on the remote since the first check: ${describeChanges(after)}`;
          try {
            this.mount.restoreRemoval(this.vaultPath, target.folderName, staged);
          } catch (err) {
            stop(`${lost}; ${messageOf(err)}`);
          }
          stop(`${lost}; the folder was moved back`);
        }
        try {
          this.mount.finishRemoval(this.vaultPath, target.folderName, staged);
        } catch (err) {
          stop(`${owner}/${repo}: ${messageOf(err)}`);
        }
      }
      destroyed.push(target.asUid);
    }
  }

  /**
   * RFC daa1988f Ч2 — what an interrupted earlier removal left under
   * `.exocortex/removing/` (see {@link BootstrapAssetSpaceService.sweepRemovals}),
   * under the vault's lock. A held lock leaves the rest for the next run.
   */
  async sweepRemovals(): Promise<string[]> {
    if (!existsSync(join(this.vaultPath, REMOVING_ROOT))) return [];
    try {
      return await withVaultLock(
        this.vaultPath,
        "apply-profile (sweep)",
        async () => this.mount.sweepRemovals(this.vaultPath),
        this.lock,
      );
    } catch (err) {
      if (err instanceof VaultLockBusyError) {
        return [`what interrupted removals left under ${REMOVING_ROOT} is left for the next run: ${err.message}`];
      }
      throw err;
    }
  }

  /**
   * RFC daa1988f Ч2 — the checks that refuse the whole switch before any
   * change: (1) every AssetSpace it removes holds zero unsent edits against
   * its base (with or without `--offline`); (2) every AssetSpace it mounts
   * is allowed in the vault's audience (req f4d7a278); (3) offline, every
   * AssetSpace it mounts from the network has a revision in the store. Reads
   * only.
   *
   * @throws {ApplyProfileRefusedError} with one reason per refused AssetSpace.
   */
  async preflight(diff: ApplyProfileDiff): Promise<void> {
    const reasons: string[] = [];
    this.removalChecks.clear();
    // req f4d7a278 — the audience rule first: it reads only the store, while
    // a removal check below may ask the remote for a tree.
    if (this.audienceGate !== null) {
      // Every arrival — a mount from the network or the store, and an
      // unparked copy, which bypasses the mount pipeline and its gate.
      for (const target of diff.toMaterialize) {
        const { owner, repo } = ownerRepoOf(target.folderName);
        try {
          await this.audienceGate.check(GITHUB_HOST, owner, repo);
        } catch (err) {
          if (
            !(err instanceof RepositoryAudienceError) &&
            !(err instanceof RepositoryAudiencesUnreadableError)
          )
            throw err;
          reasons.push(`audience-refused: ${err.message}`);
        }
      }
      // Refused before any request: the removal checks below may ask the remote.
      if (reasons.length > 0) throw new ApplyProfileRefusedError(reasons);
    }
    for (const target of diff.toDestroy) {
      if (target.host === "(unreadable)") {
        const { owner, repo } = ownerRepoOf(target.folderName);
        reasons.push(
          `remove-refused: ${owner}/${repo} — its descriptor (${target.asUid}) names no source address whose host can be read, so neither a watermark nor a stored revision can be matched to it; correct the address in the descriptor first`,
        );
        continue;
      }
      const { reason, check } = await this.removalRefusal(
        target.folderName,
        target.host ?? GITHUB_HOST,
      );
      if (reason !== null) reasons.push(reason);
      else if (check !== null) this.removalChecks.set(target.folderName, check);
    }
    if (this.offline) {
      for (const target of diff.toMaterialize) {
        if (target.source !== "pull") continue;
        const { owner, repo } = ownerRepoOf(target.folderName);
        try {
          const chosen = await chooseOfflineRevision({
            store: this.store,
            watermarkStore: this.watermarkStore,
            mountBaseStore: this.mountBaseStore,
            host: GITHUB_HOST,
            owner,
            repo,
          });
          const damage = await this.storedTreeDamage({ host: GITHUB_HOST, owner, repo, sha: chosen.sha });
          if (damage !== null) {
            reasons.push(
              `offline: ${GITHUB_HOST}/${owner}/${repo} — the stored revision ${chosen.sha.slice(0, 12)} is damaged (${damage}); run \`exocortex-cli store verify --vault ${this.vaultPath}\``,
            );
          }
        } catch (err) {
          if (!(err instanceof OfflineMountError)) throw err;
          reasons.push(err.message);
        }
      }
    }
    if (reasons.length > 0) throw new ApplyProfileRefusedError(reasons);
  }

  /**
   * Why `folderName` may not be removed (`reason`), or the check that allows
   * it (`check`, kept for the recheck right before the removal). Every file
   * of the folder is looked at:
   *
   *   - a synced file against the base — the vault's watermark of the
   *     repository, else the stored revision its mount base records — with no
   *     request; no base ⇒ refused;
   *   - a file sync never sends (not operating-system litter) must be shown to
   *     be on the remote as it is: by a complete stored revision; else, online
   *     only, by the remote tree of the base's commit, then — for paths still
   *     unproven — of the mount base's commit (at most two trees; a failed
   *     request or a truncated listing proves nothing); offline ⇒ refused with
   *     a hint to store the revision;
   *   - a file that cannot be read and a symbolic link are never proven.
   */
  private async removalRefusal(
    folderName: string,
    host: string,
  ): Promise<{ reason: string | null; check: RemovalCheck | null }> {
    const { owner, repo } = ownerRepoOf(folderName);
    const name = `${owner}/${repo}`;
    const repoKey = `${owner}/${repo}#${SYNC_BRANCH}`;
    const wm = await this.watermarkStore.get(repoKey);
    // A watermark without a host is a GitHub one (the label is absent for
    // github.com); a watermark of another host is not this repository's base.
    const watermark =
      wm !== null && (wm.host ?? GITHUB_HOST).toLowerCase() === host ? wm : null;
    const fileMode = watermark?.spaceKind === "file";
    // Stored revisions of the repository: the base without a watermark, and —
    // the complete ones — the proof that a file sync never sends is on the
    // remote as it is.
    const stored =
      this.store === null
        ? []
        : (await this.store.listManifests()).filter(
            (m) =>
              m.host === host &&
              m.owner === owner.toLowerCase() &&
              m.repo === repo.toLowerCase(),
          );
    const mb = await this.mountBaseStore.get(repoKey).catch(() => null);
    const mountBase = mb !== null && mb.length >= 7 ? mb.toLowerCase() : null;
    let base: ReadonlyArray<{ path: string; blobSha: string }> | null = null;
    let baseRev: { sha: string; treeId?: string } | null = null;
    if (watermark !== null) {
      base = watermark.files;
      baseRev = {
        sha: watermark.lastSyncedSha,
        ...(watermark.rootTreeSha ? { treeId: watermark.rootTreeSha } : {}),
      };
    } else if (mountBase !== null) {
      // The mount base names one stored revision, or none (an ambiguous
      // prefix is no base).
      const hits = stored.filter((m) => m.sha.startsWith(mountBase));
      if (hits.length === 1) {
        base = hits[0].files;
        baseRev = { sha: hits[0].sha, ...(hits[0].treeId ? { treeId: hits[0].treeId } : {}) };
      }
    }
    if (base === null || baseRev === null) {
      return {
        reason: `remove-refused: ${name} — no watermark and no stored revision of its mount base, so nothing shows it holds no unsent edits; sync it first (\`exocortex-cli exosync sync\`)`,
        check: null,
      };
    }
    const check: RemovalCheck = {
      base,
      fileMode,
      proven: stored.filter((m) => m.complete).flatMap((m) => m.files),
    };
    const hashed = await this.hashFolder(folderName);
    let losses = this.lossesOf(hashed, check);
    let remoteFailure: string | null = null;
    // Online and on GitHub only, the remote proves what the store did not —
    // lazily, at most two trees: the base's commit, then the mount base's.
    const unproven = (): boolean => losses.some((l) => l.kind === "not-synced");
    if (unproven() && this.remoteTrees !== null && host === GITHUB_HOST) {
      const reader = this.remoteTrees(owner, repo);
      const revisions: Array<{ sha: string; treeId?: string }> = [];
      if (baseRev.sha.length >= 7 || (baseRev.treeId ?? "").length > 0) revisions.push(baseRev);
      if (mountBase !== null && !baseRev.sha.toLowerCase().startsWith(mountBase)) {
        revisions.push({ sha: mountBase });
      }
      for (const rev of revisions) {
        if (!unproven()) break;
        try {
          check.proven.push(...(await reader.treeOf(rev.sha, rev.treeId)));
        } catch (err) {
          remoteFailure = `the remote tree of ${rev.sha.slice(0, 12)} could not be read (${redactTokens(err instanceof Error ? err.message : String(err)).slice(0, 200)})`;
          break;
        }
        losses = this.lossesOf(hashed, check);
      }
    }
    if (losses.length === 0) return { reason: null, check };
    const kinds = new Set(losses.map((l) => l.kind));
    const hints: string[] = [];
    if (kinds.has("edited") || kinds.has("added")) {
      hints.push("push the edits first (`exocortex-cli exosync sync`)");
    }
    if (kinds.has("deleted")) {
      const gone = losses.filter((l) => l.kind === "deleted").map((l) => l.path);
      hints.push(
        `a sync of the vault would DELETE ${gone.length === 1 ? gone[0] : `these ${gone.length} files`} on the remote too — restore ${gone.length === 1 ? "it" : "them"} first unless the deletion is meant`,
      );
    }
    if (kinds.has("not-synced")) {
      hints.push("move away the files sync never sends, or store a complete revision that holds them");
      const fetchArg =
        host === GITHUB_HOST ? name : `https://${host}/${name} --platform gitlab`;
      if (this.offline) {
        hints.push(
          `offline, only a complete stored revision shows such a file is on the remote (\`exocortex-cli store fetch ${fetchArg} --vault ${this.vaultPath}\`, or run the switch online)`,
        );
      } else if (host !== GITHUB_HOST) {
        hints.push(
          `on ${host} only a complete stored revision shows such a file is on the remote — the remote tree is read on ${GITHUB_HOST} only (\`exocortex-cli store fetch ${fetchArg} --vault ${this.vaultPath}\`)`,
        );
      }
    }
    if (kinds.has("unreadable")) {
      hints.push("a file that cannot be read or a symbolic link is never shown to be on the remote");
    }
    if (remoteFailure !== null) hints.push(remoteFailure);
    return {
      reason: `remove-refused: ${name} holds ${losses.length} file(s) not on the remote: ${describeChanges(losses)}; ${hints.join("; ")}`,
      check: null,
    };
  }

  /**
   * What a removal of the folder would lose, against `check`: its files as
   * they are now (hashed one by one), never requesting anything. A folder that
   * is gone holds nothing to lose.
   */
  private async folderLosses(folder: string, check: RemovalCheck): Promise<FolderLoss[]> {
    return this.lossesOf(await this.hashFolder(folder), check);
  }

  private lossesOf(hashed: HashedFolder, check: RemovalCheck): FolderLoss[] {
    if (hashed.missing) return [];
    const changes: FolderLoss[] = unsentLocalChanges({
      files: hashed.files,
      base: check.base,
      remoteFiles: check.proven,
      fileMode: check.fileMode,
    });
    for (const p of hashed.unreadable) changes.push({ path: p, kind: "unreadable" });
    changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    return changes;
  }

  /**
   * Every file of a vault-relative folder with its git blob sha — read and
   * hashed one at a time, never the folder in memory — and the paths that
   * could not be read: a symbolic link, a special file, an unreadable file or
   * directory. `missing` — the folder itself is gone.
   */
  private async hashFolder(folder: string): Promise<HashedFolder> {
    const root = join(this.vaultPath, folder);
    const files: Array<{ path: string; blobSha: string }> = [];
    const unreadable: string[] = [];
    const rel = (abs: string): string => relative(root, abs).split(sep).join("/");
    const stack = [root];
    for (;;) {
      const dir = stack.pop();
      if (dir === undefined) return { files, unreadable, missing: false };
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (dir === root && (err as NodeJS.ErrnoException).code === "ENOENT") {
          return { files: [], unreadable: [], missing: true };
        }
        unreadable.push(dir === root ? "." : rel(dir));
        continue;
      }
      for (const e of entries) {
        const abs = join(dir, e.name);
        if (e.isDirectory()) {
          stack.push(abs);
          continue;
        }
        if (!e.isFile()) {
          unreadable.push(rel(abs));
          continue;
        }
        try {
          const b = await fsp.readFile(abs);
          files.push({
            path: rel(abs),
            blobSha: await gitBlobSha(
              new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
              nodeStoreSha1,
            ),
          });
        } catch {
          unreadable.push(rel(abs));
        }
      }
    }
  }

  /**
   * RFC daa1988f Ч2 — what is wrong with the tree of a stored revision, or
   * `null`: the directory must hold exactly the manifest's paths, each with
   * its size. No blob is re-hashed here, nor by the mount (materialize checks
   * the file count and sizes again); `store verify` re-hashes them.
   */
  private async storedTreeDamage(key: {
    host: string;
    owner: string;
    repo: string;
    sha: string;
  }): Promise<string | null> {
    if (this.store === null) return "the vault is outside the store";
    const manifest = await this.store.readManifest(key);
    if (manifest === null) return "no manifest";
    const root = this.store.treeDir(key);
    const sizes = new Map<string, number>();
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return dir === root ? "its directory is missing" : `${relative(root, dir)} cannot be read`;
      }
      for (const e of entries) {
        const abs = join(dir, e.name);
        if (e.isDirectory()) stack.push(abs);
        else {
          const st = await fsp.lstat(abs).catch(() => null);
          sizes.set(relative(root, abs).split(sep).join("/"), st?.isFile() ? st.size : -1);
        }
      }
    }
    if (sizes.size !== manifest.files.length) {
      return `${sizes.size} file(s) on disk, ${manifest.files.length} in the manifest`;
    }
    for (const f of manifest.files) {
      const size = sizes.get(f.path);
      if (size === undefined) return `${f.path} is missing`;
      if (size !== f.size) return `${f.path} has ${size} bytes, the manifest says ${f.size}`;
    }
    return null;
  }

  // ───────────────────────────── internals ─────────────────────────────

  /** Recursive walk of a mount folder → vault-relative file paths. */
  private enumerateFilesUnder(folderName: string): string[] {
    const out: string[] = [];
    const abs = join(this.vaultPath, folderName);
    const stack: string[] = [abs];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".")) continue;
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        out.push(relativeVaultPath(full, this.vaultPath));
      }
    }
    return out;
  }

  private readFrontmatter(filePath: string): Record<string, unknown> | null {
    let content: string;
    try {
      content = readFileSync(filePath, "utf-8");
    } catch {
      return null;
    }
    if (!content.startsWith("---")) return null;
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (match === null) return null;
    try {
      // Tolerant parse (#3901 / #3800): a duplicated YAML key resolves last-wins
      // instead of throwing (which the bare `yaml.load` did → caught → null),
      // so a dup-key asset still resolves. Non-dup input is byte-identical.
      const parsed = parseYamlFrontmatterTolerant(match[1], filePath);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
}

/** Normalise an absolute path to a forward-slash vault-relative path. */
function relativeVaultPath(absPath: string, vaultRoot: string): string {
  const normRoot = vaultRoot.endsWith("/") ? vaultRoot : vaultRoot + "/";
  const rel = absPath.startsWith(normRoot)
    ? absPath.slice(normRoot.length)
    : absPath;
  return rel.split("\\").join("/");
}

/** `assetspaces/<owner>/<repo>` → owner and repo (the derived mount folder). */
function ownerRepoOf(folderName: string): { owner: string; repo: string } {
  const parts = folderName.split("/").filter((s) => s.length > 0);
  return { owner: parts[parts.length - 2] ?? "", repo: parts[parts.length - 1] ?? "" };
}

/** Up to {@link UNSENT_PATHS_SHOWN} changes, then the count of the rest. */
function describeChanges(changes: ReadonlyArray<FolderLoss>): string {
  const shown = changes
    .slice(0, UNSENT_PATHS_SHOWN)
    .map((c) => `${c.path} (${c.kind})`)
    .join(", ");
  const rest = changes.length - UNSENT_PATHS_SHOWN;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** Last `/`-segment of a vault-relative folder (used as a label fallback). */
function lastSegment(folder: string): string {
  const parts = folder.split("/").filter((s) => s.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}
