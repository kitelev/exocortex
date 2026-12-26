import type { App } from "obsidian";
import type {
  ApplyPlan,
  IConfirmGate,
  MountProgressPhase,
  MountState,
} from "@kitelev/exocortex-core";
import {
  derivePath,
  deriveLegacyFlatPath,
  assertTsFloorReconciled,
  PLUGIN_UI_FLOOR,
  CATALOG_KEEP_NAMESPACES,
  transitiveDependsOnClosure,
  TsFloorViolationError,
  isAssetSpaceFrontmatter,
  nonGitHubDescriptorReason,
  readSpacePlatform,
  classifyMountTransition,
  parkedPathFor,
  checkRemoval,
  formatRemovalRefusal,
  gitBlobSha,
  hashRemovalFolder,
  removalFolderLosses,
  removalLossesOf,
  removalOwnerRepoOf,
  sourceHostOf,
  SYNC_BRANCH,
  GITHUB_HOST,
  PLUGIN_MOUNTS_ROOT,
  OfflineMountError,
  pluginMountMarkerPath,
  watermarkForMountedTree,
  type MountFile,
  type RemovalCheck,
  type RemovalCheckPorts,
  type RemovalLoss,
  type RemovalWording,
} from "@kitelev/exocortex-core";

import {
  assertHardDependenciesSatisfied,
  detectUnmountedClosureMembers,
  formatClosureGapWarning,
} from "../../domain/profile/closureGap";
import { PluginLockManager } from "./PluginLockManager";
import { nodeFsPromises } from "./lazyNodeModules";
import type { AssetSpaceManager, AssetSpaceInfo } from "./AssetSpaceManager";
import type { ICacheLayer } from "./SwitchCacheLayer";
import type { GitSubmoduleOps } from "./GitSubmoduleOps";
import type { RestAssetSpaceMount } from "./RestAssetSpaceMount";
import {
  MountAbortedError,
  MountPathOccupiedError,
  ParkingConflictError,
  RemovalChangedError,
  RemovalMoveError,
  RemovalPathReappearedError,
  RemovalMarkError,
  removerAlive,
} from "./RestAssetSpaceMount";
import type { UncommittedChangesGuard } from "./UncommittedChangesGuard";
import type { OfflineChoice, OfflineSwitchSource } from "./OfflineStoreSource";
import type { PluginLocalDataStore } from "./PluginLocalDataStore";

/**
 * ProfileApplyManager — coordinates profile switching:
 *   1. acquire persistent lock (B.6)
 *   2. write journal entry «starting»
 *   3. compute effective ontology set (с TS-floor per Vision Lock #17)
 *   4. persist `settings.activeProfileUid` BEFORE filesystem changes (Architect #2)
 *   5. trigger RDF re-index with new filter
 *   6. clear in-progress flag
 *   7. write journal entry «completed»
 *
 * v3 backward-compat scope: NO destroy/pull (Phase C+D deferred). Only RDF
 * graph filter update via re-index. Filesystem state untouched.
 *
 * Recovery: at plugin load, call `recoverIfNeeded()`. If last journal entry
 * shows incomplete switch + `_switchInProgress=true`, idempotently re-trigger
 * the re-index (no destructive rollback needed in v3 — re-index is pure).
 *
 * Per RFC 0a0791c1 §B.4 + Vision Lock #17 + Architect #2.
 */

/**
 * `exo__Profile` class UID (frozen by RFC b6ba5595).
 *
 * RFC 01a83de8 Phase 2 unified the profile model onto this single `exo__Profile`
 * class; the mount-state switch ({@link applyProfile}) and effective-set
 * resolution both operate on it.
 */
export const PROFILE_CLASS_UID = "3de846cd-1f0e-4f98-8613-b8587aa15174";

/**
 * TS-floor (Vision Lock #17): ontology URIs that are ALWAYS in the effective
 * set, regardless of profile config. Hardcoded — never destroyable.
 *
 * floor = `{exo}` only (RFC 5aa2a73a / #3440 collapsed the floor to the SDK
 * core). `exocmd` and `shared-identities` are OPTIONAL — a profile may omit
 * them. Kept in sync with the AS-UID floor `TS_FLOOR_ASSETSPACE_UIDS={exo}`.
 * Prevents plugin self-brick if a user accidentally removes $exo from a profile.
 */
export const TS_FLOOR_ONTOLOGY_URIS: ReadonlySet<string> = new Set([
  "https://exocortex.my/ontology/exo",
]);

/**
 * Pattern для detecting "shared identities"-style ontologies. Ontology URIs
 * containing `shared-identities` или `shared-` prefix are auto-included
 * in the floor (R15 mitigation — `discoverSharedOntologies`).
 */
export const TS_FLOOR_SHARED_PATTERN = /(?:^|\/)shared-/;

export interface ProfileResolution {
  /** Profile UID. */
  uid: string;
  /**
   * Directly declared `exo__Profile_includes` — AssetSpace UIDs (RFC 01a83de8
   * Phase 2 retarget Ontology→AssetSpace). Consumed by the mount-state
   * hard/REST switch effective-set derivation (the query-time soft-filter that
   * also read these was removed in RFC 01a83de8 Phase 3 T3b).
   */
  includes: string[];
  /**
   * Parent profile UID (`exo__Profile_imports`, single-parent MVP 0..1; resolves
   * transitive). Field name `extends` retained internally to bound the rename
   * cascade. May be null/undefined.
   */
  extends?: string | null;
  /** Display label (used in user-facing Notice). */
  label?: string;
}

/**
 * Resolves a Profile asset by UID. Production implementation reads via
 * Obsidian metadataCache + vault.adapter; tests provide an in-memory map.
 */
export interface IProfileResolver {
  resolve(profileUid: string): Promise<ProfileResolution | null>;
  /**
   * Optional discovery hook — returns ALL ontology URIs matching the shared
   * identities pattern. Production scans vault triples; tests can return [].
   */
  discoverSharedOntologies(): Promise<string[]>;
}

export interface IRdfIndexer {
  /**
   * Re-index the RDF graph from the current vault state. Profile switching is
   * mount-state based (RFC 01a83de8 Phase 3 — the query-time soft-filter was
   * removed); the refresh re-indexes whatever AssetSpace folders are currently
   * materialised on disk.
   */
  refresh(): Promise<void>;
}

export interface SwitchSettings {
  /**
   * Last-applied profile cache (RFC 0a0791c1 Phase 5 T2). The former dual
   * Knowledge/Focus slots were retired together with the soft RDF filter.
   */
  activeProfileUid: string | null;
  _switchInProgress: boolean;
}

export interface ISettingsStore {
  load(): Promise<SwitchSettings>;
  save(s: SwitchSettings): Promise<void>;
}

/**
 * Journal entry shape — widened для apply phase events per RFC
 * 22b50a17 F2 (per-AS recovery granularity). Reindex-only path continues using
 * the three base phases (`starting`/`completed`/`failed`); apply
 * emits the extended phase set with `as` field for per-AS events.
 */
export interface SwitchJournalEntry {
  phase:
    | "starting"
    | "completed"
    | "failed"
    // Apply extended phases (RFC 22b50a17 §Solution Architecture):
    | "apply-starting"
    | "phase1-pulling"
    | "phase1-pulled"
    | "phase1-done"
    | "aborted-phase1"
    | "phase2-start"
    | "phase2-destroy-cached"
    | "phase2-destroyed"
    | "phase2-materializing"
    | "phase2-materialized"
    // req `d4ccc901` — parking gets its OWN stages rather than reusing
    // `phase2-destroy-cached` / `phase2-destroyed`. Not hygiene: the crash
    // classifier below reads `phase2-destroy-cached` as "this AssetSpace is in
    // the SwitchCacheLayer" and recovery answers it with `cacheLayer.restore()`.
    // A park writes no cache entry, so borrowing that stage would make recovery
    // look for an archive that does not exist and report the AssetSpace as
    // unrecoverable — while its bytes sit intact in `.exocortex/parked/`.
    // Data present, declared lost. These stages route to a rename-back instead.
    | "phase2-parked"
    | "phase2-unparked"
    | "phase2-done"
    | "git-commit-done"
    | "apply-completed"
    | "apply-failed"
    // #3548 — REST partial-failure rollback: a freshly-mounted AssetSpace was
    // unmounted to restore the pre-apply mount-state after a mid-apply failure.
    | "rest-rollback-unmounted"
    // bug 48199d43 — an unparked AssetSpace was moved back to parking by the
    // same rollback (a rename, not a delete).
    | "rest-rollback-parked"
    | "recovery-restoring"
    // #1d1bcde0 — REST-aware crash recovery resumed an interrupted apply by
    // re-running the idempotent REST apply to the target (mount-delta resume).
    | "recovery-resuming"
    | "recovery-completed";
  targetUid: string;
  ts: string; // ISO
  /**
   * RFC daa1988f Ч2 AC7 (requirement 41822a31) — on `apply-starting`: the
   * switch takes its downloads from the device store ("Apply profile
   * offline"), so its resume does too. Absent — the network (every journal
   * written before this command).
   */
  source?: "offline";
  /** Per-AS UID for phase2-destroy-cached / phase2-materialized etc. */
  as?: string;
  elapsedMs?: number;
  error?: string;
}

/**
 * Ephemeral per-AssetSpace progress event (activity-log materialize progress) —
 * emitted BEFORE each pull/mount/unmount so the activity log shows the apply is
 * actively progressing ("Mounting X (2 of 5)"), not just the post-completion
 * summary. The {@link SwitchJournalEntry} feed already records each op AFTER it
 * finishes; this adds the live "starting op N of M" feed in front of it.
 *
 * Deliberately DISTINCT from {@link SwitchJournalEntry}:
 *  - NOT persisted to the switch journal → never read by crash-recovery
 *    classification, so adding/removing it cannot change recovery semantics.
 *  - NOT routed through `notify` → activity-log-only, so a long apply never
 *    spams toasts (only the sparse final summary toasts).
 */
export type ApplyProgressEvent =
  | {
      /**
       * Which per-AssetSpace operation is about to start / progressing.
       *
       * req `d4ccc901` — `park` / `unpark` are distinct from `unmount` / `mount`
       * on purpose: they are the ops that DON'T touch the network and DON'T
       * delete anything, and the activity log is where a user sees which of the
       * two actually happened. Folding them into the existing verbs would make a
       * ~23 ms local rename indistinguishable from a multi-second download or a
       * deletion in the only running commentary the apply produces.
       */
      op: "pull" | "mount" | "unmount" | "park" | "unpark" | "check";
      /**
       * Optional sub-phase WITHIN the per-AS op (#al-activitylog-progress).
       * Absent = the 4b2bc60f baseline "starting op N of M" marker (emitted
       * BEFORE the op). Present = a finer within-AS step surfaced by the mount
       * core (`fetch` tarball → `extract` → `materialize` files), so a slow
       * mount shows WHICH phase it is in, not just that it started.
       */
      step?: MountProgressPhase;
      /** Target AssetSpace UID. */
      as: string;
      /** Human label of the AssetSpace (namespace / best-effort; may be the UID). */
      label: string;
      /** 1-based position within the current op batch. */
      index: number;
      /** Total count in the current op batch. */
      total: number;
      /**
       * Within-AS install progress (al-mount-observability) — files written so
       * far during the `materialize` step. Present only on throttled materialize
       * ticks for a large AssetSpace (> MATERIALIZE_PROGRESS_MIN_FILES); absent
       * on the baseline per-AS / sub-phase markers. Distinct from
       * {@link index}/{@link total} (which count AssetSpaces, not files).
       */
      fileProcessed?: number;
      /** Within-AS install progress — the AssetSpace's total file volume. */
      fileTotal?: number;
    }
  // Apply-tail RDF reindex (#al-activitylog-progress) — emitted BEFORE the
  // `rdfIndexer.refresh()` that follows mount/unmount, so the previously-silent
  // (and longest) phase of an apply is announced. The live N-of-M file counter
  // DURING this reindex comes from the indexer's own `onProgress` feed
  // (`convertVault`), not from this marker.
  | { op: "reindex" };

export interface ProfileApplyManagerOptions {
  app: App;
  lockMgr: PluginLockManager;
  resolver: IProfileResolver;
  rdfIndexer: IRdfIndexer;
  settingsStore: ISettingsStore;
  /** Journal path relative to vault root. Default `.exocortex/switch-journal.jsonl`. */
  journalPath?: string;
  /** Max `_extends` depth — guards against cycles. Default 5 (per RFC b6ba5595 validation). */
  maxExtendsDepth?: number;
  /** Injectable Date.now для deterministic tests. */
  now?: () => Date;
  /** User-facing notifier (typically `new Notice()`). */
  notify?: (message: string) => void;
  /**
   * Observability hook (#3540) — invoked for EVERY journal entry written, so an
   * in-memory activity stream can surface per-phase / per-AssetSpace progress in
   * real time. Independent of {@link notify} (which is sparse + user-facing).
   * Default no-op. Must not throw — failures are swallowed at the call site.
   */
  onPhase?: (entry: SwitchJournalEntry) => void;
  /**
   * Live per-AssetSpace progress sink (activity-log materialize progress) —
   * invoked BEFORE each pull/mount/unmount with N-of-M context so the activity
   * log shows a long apply is actively progressing, not only its post-fact
   * summary. Wire to the activity log; activity-log-only by design (NOT
   * `notify`), so it never spams toasts. Default no-op; must not throw —
   * failures are swallowed at the call site (mirrors {@link onPhase}).
   */
  onProgress?: (event: ApplyProgressEvent) => void;

  // --- Apply dependencies (RFC 22b50a17 Phase 3) ---
  /** AssetSpaceManager — provides pullAssetSpace + lookupAssetSpaceInfo. */
  assetSpaceManager?: AssetSpaceManager;
  /** Filesystem cache layer — destroy/restore tarballs (RFC §B.5). */
  cacheLayer?: ICacheLayer;
  /** Git submodule operations wrapper. */
  gitOps?: GitSubmoduleOps;
  /**
   * REST/tarball AssetSpace mount/unmount (RFC 01a83de8 Phase 3 T1). The
   * cross-platform (incl. iOS) materialisation path. When wired and running on
   * mobile, `applyProfile` delegates to {@link applyProfileViaRest}
   * (no git binary / staging / cache). Desktop keeps the git-binary path.
   *
   * Captured at onload — used to gate command registration + as a fallback.
   * Prefer {@link restMountFactory} for a fresh-PAT mount at switch time.
   */
  restMount?: RestAssetSpaceMount;
  /**
   * Factory building a {@link RestAssetSpaceMount} with the CURRENTLY stored
   * PAT. Preferred over {@link restMount} inside {@link applyProfileViaRest} so a
   * PAT configured AFTER onload is honoured without a reload (matches the
   * Issue #3382 fix for the Bootstrap/Add-AssetSpace puller). Falls back to the
   * captured {@link restMount} when absent.
   */
  restMountFactory?: () => Promise<RestAssetSpaceMount>;
  /**
   * Factory building an {@link AssetSpaceManager} (the desktop REST tarball
   * puller) with the CURRENTLY stored GitHub PAT. Preferred over the captured
   * {@link assetSpaceManager} inside the DESKTOP apply materialize path so a PAT
   * configured AFTER onload is honoured without a reload — the desktop analogue
   * of {@link restMountFactory} and the same Issue #3382 fix already applied to
   * Bootstrap / Add-AssetSpace. Falls back to the captured {@link assetSpaceManager}
   * when absent (tests / legacy wiring). Fixes Issue #3557: applying a profile
   * with PRIVATE AssetSpaces right after configuring the PAT (no reload) hit an
   * anonymous tarball request → HTTP 404.
   */
  assetSpaceManagerFactory?: () => Promise<AssetSpaceManager>;
  /** Uncommitted-changes guard (Vision Lock #5). */
  uncommittedGuard?: UncommittedChangesGuard;
  /** Confirmation gate — ModalConfirmGate в plugin runtime. */
  confirmGate?: IConfirmGate;
  /** Device-local data store (`_switchInProgress` flag, activeProfileUid). */
  localDataStore?: PluginLocalDataStore;
  /** Absolute path к vault root — required for git operations. */
  vaultRootPath?: string;
  /**
   * ExoSync mutual exclusion (RFC 4e4dc453 D11, Phase B composition): a
   * running sync vetoes apply — apply destroys/materialises the same folders
   * the sync engine is reading/writing. The sync side already vetoes on
   * `_switchInProgress`; this closes the opposite direction.
   */
  isSyncBusy?: () => boolean;
  /**
   * RFC daa1988f Ч2 (req 9000c1d8, leaf b34d65de) — the ports of the core
   * removal check, built per switch (a token set after onload is honoured).
   * Wired on BOTH platforms. With them, a REST switch refuses — before the
   * confirm card and any change — to remove a folder that holds a file not on
   * the remote, checks each folder again right before its removal, and a
   * rollback keeps a folder this run downloaded once it holds an edit.
   * Absent (tests, legacy wiring): nothing is checked.
   */
  removalCheckPorts?: () => Promise<RemovalCheckPorts>;
  /**
   * RFC daa1988f Ч2 AC7 (requirement 41822a31) — the device store as the
   * source of "Apply profile offline". `null` (or absent) — this device has
   * no store (the iPhone): an offline switch that needs a download refuses.
   */
  offlineSource?: () => Promise<OfflineSwitchSource | null>;
  /**
   * RFC daa1988f Ч2 (review r1 MEDIUM-3 of PR-2) — save and close the open
   * editors of files under the given folders; returns the files whose save
   * failed. Called after the confirm card, before the first folder is moved.
   */
  closeEditorsUnder?: (folders: string[]) => Promise<string[]>;
  /**
   * Overall deadline (ms) for the post-confirm apply critical section — lock
   * acquire → Phase 1 pull → Phase 2 destroy/materialize → git commit → RDF
   * refresh (and the REST/reindex equivalents).
   *
   * Issue #3532: on macOS desktop the apply-profile path hung forever AFTER the
   * confirm dialog — `_switchInProgress` never even flipped (the stall happened
   * before the mutation phase), no journal, 0 files cloned. The per-request
   * (`requestTimeoutMs`, #3531) + per-git-clone (`execFile` timeout) bounds only
   * cover the network/subprocess steps; the surrounding `vault.adapter` writes
   * (lock + journal), `rdfIndexer.refresh()`, and any other Obsidian-API await
   * have NO shared upper bound, so a single macOS-specific stall left the whole
   * promise pending. This watchdog races the entire critical section so it
   * REJECTS deterministically (clearing `_switchInProgress` + releasing the
   * lock) instead of hanging — the palette callsite then surfaces a Notice.
   *
   * The confirm-dialog wait is deliberately OUTSIDE this deadline — user
   * think-time must never expire.
   *
   * This is the PER-AssetSpace budget: the effective deadline scales as
   * `applyTimeoutMs × max(1, unitCount)` (AssetSpaces pull/clone/unmount
   * sequentially), so a healthy 16-18-AS EKA-alpha cold apply is never
   * false-positive-rejected (code-review MEDIUM). Default 600_000 (10 min/unit)
   * — comfortably longer than the slowest HEALTHY single AS (per-pull 120s +
   * per-clone 300s bounds, #3531, reject a genuinely stalled step far earlier
   * with a clear message; this is the coarse never-hang backstop). Set `0` to
   * disable (e.g. tests asserting the unbounded behaviour).
   */
  applyTimeoutMs?: number;
}

const DEFAULT_JOURNAL_PATH = ".exocortex/switch-journal.jsonl";
const DEFAULT_MAX_EXTENDS_DEPTH = 5;
/**
 * Default never-hang watchdog deadline for the post-confirm apply critical
 * section (Issue #3532). 10 min — generous vs a healthy apply, finite enough to
 * surface a macOS-desktop stall well before the user gives up.
 */
const DEFAULT_APPLY_TIMEOUT_MS = 600_000;

/** Apply dependencies resolved by {@link ProfileApplyManager.assertApplyDepsWired}. */
interface ResolvedApplyDeps {
  assetSpaceManager: AssetSpaceManager;
  cacheLayer: ICacheLayer;
  gitOps: GitSubmoduleOps;
  uncommittedGuard: UncommittedChangesGuard;
  confirmGate: IConfirmGate;
  localDataStore: PluginLocalDataStore;
  vaultRootPath: string;
}

/**
 * Post-confirm desktop apply mutation context — bundles the locals the extracted
 * {@link ProfileApplyManager.runApplyMutation} needs so the public
 * {@link ProfileApplyManager.applyProfile} can hand the whole critical section
 * to the never-hang watchdog (Issue #3532).
 */
interface DesktopApplyMutationContext {
  targetProfileUid: string;
  targetProfileLabel: string;
  startedAt: number;
  toDestroy: Array<{ asUid: string; submodulePath: string; label: string }>;
  toMaterialize: Array<{
    asUid: string;
    submodulePath: string;
    gitUrl: string;
    label: string;
    ref: string;
  }>;
  infoBySubmodulePath: Map<string, AssetSpaceInfo>;
  deps: ResolvedApplyDeps;
  /**
   * The AssetSpace puller for Phase-1 materialize — rebuilt from the CURRENT
   * PAT per apply (Issue #3557) so a PAT set after onload is honoured without a
   * reload. Falls back to the onload-captured `deps.assetSpaceManager`.
   */
  puller: AssetSpaceManager;
}

/** Post-confirm REST/mobile apply mutation context (Issue #3532 watchdog parity). */
interface RestApplyMutationContext {
  /**
   * bug 48199d43 (review LOW-5) — mount folders present before the switch.
   * Two descriptors of one repository share one folder; the one the mounted
   * state was recorded under is "active", the other "absent", and without
   * this set the second switch refused its own folder as occupied.
   */
  activeFolders: ReadonlySet<string>;
  targetProfileUid: string;
  targetProfileLabel: string;
  startedAt: number;
  toDestroy: Array<{ asUid: string; submodulePath: string; label: string }>;
  /** req `d4ccc901` — soft-edge departures: moved aside, not deleted. */
  toPark: Array<{ asUid: string; submodulePath: string; label: string }>;
  toMaterialize: Array<{
    asUid: string;
    submodulePath: string;
    gitUrl: string;
    label: string;
    ref: string;
    /** req `d4ccc901` — acquisition only; the destination state is identical. */
    source: "pull" | "unpark";
  }>;
  restMount: RestAssetSpaceMount;
  localDataStore: PluginLocalDataStore;
  /**
   * RFC daa1988f Ч2 — the removal check's ports and, per mount folder of
   * `toDestroy`, the check that allowed it (for the recheck right before the
   * removal). `null` — not wired: nothing is checked.
   */
  removal: { ports: RemovalCheckPorts; checks: ReadonlyMap<string, RemovalCheck> } | null;
  /**
   * RFC daa1988f Ч2 AC7 (requirement 41822a31) — the offline switch: the
   * downloads come from the store, per mount folder the revision chosen before
   * the confirm card. `null` — the network, as before.
   */
  offline: { source: OfflineSwitchSource | null; choices: ReadonlyMap<string, OfflineChoice> } | null;
}

/**
 * RFC daa1988f Ч2 — the plugin's words in a removal refusal (decision 1a of
 * the leaf's design gate): the plugin has no store, so a file sync never sends
 * is shown to be on the remote only by the remote tree.
 */
export const PLUGIN_REMOVAL_WORDING: RemovalWording = {
  syncFirst: 'run "Exocortex: Sync" first, then repeat the switch',
  pushFirst: 'push the edits first ("Exocortex: Sync")',
  notSynced: "move away the files sync never sends",
  notSyncedExtra: () => [],
};

/**
 * RFC daa1988f Ч2 AC7 (requirement 41822a31) — "Apply profile offline"
 * refused before the confirm card and any change: a folder to download cannot
 * be served from the store of this device.
 */
export class OfflineSwitchRefusedError extends Error {
  constructor(readonly refusals: string[]) {
    super(`Apply refused — no asset space changed: ${refusals.join("; ")}`);
    this.name = "OfflineSwitchRefusedError";
  }
}

/**
 * RFC daa1988f Ч2 (req 9000c1d8) — a REST switch refused before the confirm
 * card and any change: a folder it would remove holds a file not on the
 * remote, or has no base that shows it holds none.
 */
export class RemovalRefusedError extends Error {
  constructor(readonly refusals: string[]) {
    super(`Apply refused — no asset space changed: ${refusals.join("; ")}`);
    this.name = "RemovalRefusedError";
  }
}

/**
 * RFC daa1988f Ч2 (review r1 MEDIUM-3 of PR-2) — open notes under a folder
 * the switch would move could not be saved: no folder was moved.
 */
export class EditorsNotSavedError extends Error {
  constructor(readonly files: string[]) {
    super(
      `these open notes could not be saved before their folders were moved: ${files.map((f) => `"${f}"`).join(", ")}; no folder was removed or parked — save or close them, then repeat the switch`,
    );
    this.name = "EditorsNotSavedError";
  }
}

/**
 * R24 TS-floor guard error. Re-exported from the `exocortex` core
 * ({@link ../../../../../core/src/domain/profile/TsFloorGuard}) so the
 * single class identity is shared across plugin + CLI — `e instanceof
 * TsFloorViolationError` works regardless of import path. Retained as a named
 * export here for backward-compat with the profile command palette et al.
 */
export { TsFloorViolationError };

/**
 * A `file://` address with no platform value, or the GitHub one (req de7e45bc
 * п. 9): a local repository the desktop git path clones without any network
 * request — the only address the plugin's rule does not refuse although the
 * CLI's would (no host). A GitLab or unreadable platform value still refuses.
 */
function isLocalGitHubPathSource(fm: Record<string, unknown>, source: string): boolean {
  if (!/^file:\/\//i.test(source.trim())) return false;
  const platform = readSpacePlatform(fm);
  return platform.ok && (platform.platform === null || platform.platform === "github");
}

/**
 * Apply profile refused before the lock, any write and any request (req
 * de7e45bc п. 9, bug 1cdcf0a8; the plugin's twin of the CLI's
 * `NonGitHubAssetSpaceError`): the target set holds a descriptor that is not
 * on GitHub. Each descriptor is named with its reason.
 */
export class NonGitHubProfileError extends Error {
  constructor(readonly descriptors: Array<{ uid: string; reason: string }>) {
    super(
      `Apply profile supports GitHub knowledge packs only; refusing (no mount changed, no request made): ${descriptors
        .map((d) => `${d.uid} — ${d.reason}`)
        .join("; ")}`,
    );
    this.name = "NonGitHubProfileError";
  }
}

/**
 * Custom error thrown by Vision Lock #5 uncommitted abort.
 */
export class UncommittedChangesAbortError extends Error {
  readonly affectedFiles: ReadonlyArray<{
    asUid: string;
    submodulePath: string;
    files: ReadonlyArray<string>;
  }>;
  constructor(
    message: string,
    affectedFiles: ReadonlyArray<{
      asUid: string;
      submodulePath: string;
      files: ReadonlyArray<string>;
    }>,
  ) {
    super(message);
    this.name = "UncommittedChangesAbortError";
    this.affectedFiles = affectedFiles;
  }
}

/**
 * Custom error thrown when the user declines the apply ConfirmGate.
 */
export class ApplyAbortedByUser extends Error {
  constructor(message = "Apply aborted by user") {
    super(message);
    this.name = "ApplyAbortedByUser";
  }
}

/**
 * Thrown by {@link ProfileApplyManager.undoLastApply} when there is no recorded
 * previous profile to revert to (RFC 0002 §3.10) — no apply has switched
 * profile yet on this device. The command-palette handler maps it to a friendly
 * «nothing to undo» Notice; the command itself is hidden via `checkCallback`
 * until {@link ProfileApplyManager.getUndoTargetProfileUid} is non-null, so this
 * is only a defensive guard against a race.
 */
export class NoPreviousProfileError extends Error {
  constructor(message = "No previous profile to undo to") {
    super(message);
    this.name = "NoPreviousProfileError";
  }
}

/**
 * bug 48199d43 — a folder the REST apply put on a mount path THIS run, and how
 * it got there. The rollback of a failed apply reads `source` to decide between
 * a move back to parking (`unpark` — the bytes came from this device and may
 * hold edits that are not on the remote) and an unmount (`pull` — the bytes are
 * this run's download).
 */
interface RestMountedThisRun {
  asUid: string;
  submodulePath: string;
  source: "pull" | "unpark";
  /**
   * RFC daa1988f Ч2 (review MEDIUM-3 of PR #4774) — the files this run's
   * download wrote (path, blob sha): the base the rollback compares the folder
   * with. Absent when the removal check is not wired.
   */
  written?: Array<{ path: string; blobSha: string }>;
  /**
   * RFC daa1988f Ч2 AC7 (review r0 (2)) — an offline download replaced the
   * vault's watermark by an older stored revision: a rollback that takes the
   * folder off its mount path puts the previous watermark back.
   */
  restoreWatermark?: () => Promise<void>;
}

/** bug 48199d43 — defined next to the mount that throws them; re-exported here. */
export { MountPathOccupiedError, ParkingConflictError };

/**
 * bug 48199d43 (review HIGH-2) — a REST apply that the never-hang watchdog gave
 * up on noticed that a NEWER apply has started since. Its stuck step returned
 * late; everything it would do from here on — a rollback, a destroy, a park,
 * a journal entry, a state write — would undo or overwrite the newer apply's
 * result, so it stops without touching anything. Never shown to the user: the
 * watchdog already rejected this run's caller.
 */
class ApplyAbandonedError extends Error {
  constructor() {
    super("applyProfile: abandoned by the watchdog — a newer apply has started; this run stops without changes");
    this.name = "ApplyAbandonedError";
  }
}

/** bug 48199d43 (review LOW-7, MEDIUM-4) — what a REST rollback could not undo. */
interface RestRollbackLeftovers {
  /** Unparked folders that could not be moved back to parking (left in place). */
  notParked: string[];
  /** Downloads of this run that could not be deleted (part of a download remains). */
  notRemoved: string[];
  /**
   * RFC daa1988f Ч2 (review MEDIUM-3) — downloads of this run kept because a
   * file in them changed after the download (an edit made meanwhile).
   */
  keptEdited: Array<{ path: string; keptAt: string | null; losses: RemovalLoss[] }>;
  /** Checked copies under `.exocortex/removing/` the rollback could not delete. */
  leftCopies: string[];
}

export class ProfileApplyManager {
  private readonly app: App;
  private readonly lockMgr: PluginLockManager;
  private readonly resolver: IProfileResolver;
  private readonly rdfIndexer: IRdfIndexer;
  private readonly settingsStore: ISettingsStore;
  private readonly journalPath: string;
  private readonly maxExtendsDepth: number;
  private readonly now: () => Date;
  private readonly notify: (message: string) => void;
  private readonly onPhase: (entry: SwitchJournalEntry) => void;
  private readonly onProgress: (event: ApplyProgressEvent) => void;

  /**
   * req 6171f443 — memoized per-AssetSpace file counts backing the index-cost
   * preview (see {@link getIndexCostInputs}). `null` = not yet walked. Dropped
   * by {@link invalidateIndexCostCache} after any mount-state mutation.
   */
  private indexCostCache: Map<string, number> | null = null;

  // Apply dependencies (may be undefined when only reindex wired).
  private readonly assetSpaceManager?: AssetSpaceManager;
  private readonly cacheLayer?: ICacheLayer;
  private readonly gitOps?: GitSubmoduleOps;
  private readonly restMount?: RestAssetSpaceMount;
  private readonly restMountFactory?: () => Promise<RestAssetSpaceMount>;
  private readonly assetSpaceManagerFactory?: () => Promise<AssetSpaceManager>;
  private readonly uncommittedGuard?: UncommittedChangesGuard;
  private readonly confirmGate?: IConfirmGate;
  private readonly localDataStore?: PluginLocalDataStore;
  private readonly vaultRootPath?: string;
  private readonly isSyncBusy?: () => boolean;
  private readonly removalCheckPorts?: () => Promise<RemovalCheckPorts>;
  private readonly offlineSource?: () => Promise<OfflineSwitchSource | null>;
  private readonly closeEditorsUnder?: (folders: string[]) => Promise<string[]>;
  private readonly applyTimeoutMs: number;
  /**
   * Monotonic apply-attempt token (Issue #3532 watchdog, code-review LOW). Each
   * mutation claims a generation AFTER acquiring the lock; its `finally` releases
   * the lock / pings heartbeat ONLY while still the active generation. This
   * stops a watchdog-orphaned (stalled-then-resumed) mutation from releasing a
   * newer apply's lock or pinging on its behalf.
   */
  private applyGeneration = 0;
  /** The plugin unloaded: this manager changes nothing more. */
  private disposed = false;
  /** REST runs whose mutation has not returned yet (an abandoned one included). */
  private restRunsInFlight = 0;
  private readonly assertLoaded = (): void => {
    if (this.disposed) throw new ApplyAbandonedError();
  };

  constructor(options: ProfileApplyManagerOptions) {
    this.app = options.app;
    this.lockMgr = options.lockMgr;
    this.resolver = options.resolver;
    this.rdfIndexer = options.rdfIndexer;
    this.settingsStore = options.settingsStore;
    this.journalPath = options.journalPath ?? DEFAULT_JOURNAL_PATH;
    this.maxExtendsDepth = options.maxExtendsDepth ?? DEFAULT_MAX_EXTENDS_DEPTH;
    this.now = options.now ?? (() => new Date());
    this.notify = options.notify ?? (() => undefined);
    this.onPhase = options.onPhase ?? (() => undefined);
    this.onProgress = options.onProgress ?? (() => undefined);

    this.assetSpaceManager = options.assetSpaceManager;
    this.cacheLayer = options.cacheLayer;
    this.gitOps = options.gitOps;
    this.restMount = options.restMount;
    this.restMountFactory = options.restMountFactory;
    this.assetSpaceManagerFactory = options.assetSpaceManagerFactory;
    this.uncommittedGuard = options.uncommittedGuard;
    this.confirmGate = options.confirmGate;
    this.localDataStore = options.localDataStore;
    this.vaultRootPath = options.vaultRootPath;
    this.isSyncBusy = options.isSyncBusy;
    this.removalCheckPorts = options.removalCheckPorts;
    this.offlineSource = options.offlineSource;
    this.closeEditorsUnder = options.closeEditorsUnder;
    // Negative is meaningless — clamp to 0 (disabled). `0` keeps the unbounded
    // behaviour (tests that assert pre-watchdog semantics).
    this.applyTimeoutMs = Math.max(
      0,
      options.applyTimeoutMs ?? DEFAULT_APPLY_TIMEOUT_MS,
    );
  }

  /**
   * Reindex-only apply path (RFC 0a0791c1 Phase 5 T2 — replaces the retired
   * public query-time RDF-filter method). Records the target as the last-applied
   * profile cache (`activeProfileUid`) and rebuilds the RDF graph from the
   * currently-materialised mount-state. Does NOT mutate the filesystem.
   *
   * Used internally by the «Apply profile» mount path when the effective set
   * matches the current mount-state (no AssetSpace to add/remove — a no-op
   * mount diff still re-indexes + records the selection), and by
   * {@link recoverIfNeeded} crash recovery. Lock-guarded, journaled.
   *
   * Visibility is mount-state based (RFC 01a83de8 Phase 3 — the query-time
   * soft RDF filter was removed); this method indexes whatever AssetSpace
   * folders are currently on disk.
   */
  private async reindexMountState(
    targetProfileUid: string,
    noticeOverride?: string,
  ): Promise<void> {
    // Never-hang watchdog (Issue #3532) — the reindex path acquires a lock,
    // writes journal entries (`vault.adapter`), and calls `rdfIndexer.refresh()`,
    // none of which has a native upper bound. Race the whole section so a
    // macOS-desktop stall rejects deterministically instead of hanging.
    await this.withApplyDeadline(
      () => this.runReindexMountState(targetProfileUid, noticeOverride),
      `reindex ${targetProfileUid.slice(0, 8)}`,
      () => this.clearStuckSettingsState(),
      this.applyTimeoutMs,
    );
  }

  private async runReindexMountState(
    targetProfileUid: string,
    noticeOverride?: string,
  ): Promise<void> {
    // Ensure the `.exocortex/` parent exists before the lock/journal writes —
    // Obsidian's `vault.adapter.write` does NOT create parent dirs, so a fresh
    // vault would otherwise throw ENOENT on the first lock write (Issue #3532).
    await this.ensureExocortexDir();
    const acquired = await this.lockMgr.acquireLock(`switch-profile-${targetProfileUid}`);
    if (!acquired) {
      throw new Error(`Another switch is in progress (lock held). Try again shortly.`);
    }
    // Generation claim AFTER acquire (code-review LOW) — see runApplyMutation.
    const myGen = ++this.applyGeneration;

    const startedAt = this.now().getTime();
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    try {
      await this.appendJournal({
        phase: "starting",
        targetUid: targetProfileUid,
        ts: new Date(startedAt).toISOString(),
      });

      heartbeatTimer = setInterval(() => {
        // Best-effort heartbeat — swallow errors, lock manager logs them.
        if (this.applyGeneration !== myGen) return; // abandoned (see myGen)
        void this.lockMgr.heartbeat();
      }, 30_000);

      // Persist the last-applied profile cache BEFORE the re-index
      // (Architect #2 — atomicity invariant).
      const settings = await this.settingsStore.load();
      settings.activeProfileUid = targetProfileUid;
      settings._switchInProgress = true;
      await this.settingsStore.save(settings);

      // Rebuild the RDF graph from the currently-materialised mount-state.
      await this.rdfIndexer.refresh();

      // Clear in-progress flag
      settings._switchInProgress = false;
      await this.settingsStore.save(settings);

      const elapsedMs = this.now().getTime() - startedAt;
      await this.appendJournal({
        phase: "completed",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
        elapsedMs,
      });

      if (noticeOverride !== undefined) {
        this.notify(noticeOverride);
      } else {
        const profileLabel = await this.profileLabel(targetProfileUid);
        this.notify(`Applied ${profileLabel} (${elapsedMs}ms)`);
      }
    } catch (e) {
      await this.appendJournal({
        phase: "failed",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
        error: this.redactError(String(e)),
      });
      throw e;
    } finally {
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      // Release only if still the active generation (code-review LOW) — see
      // runApplyMutation.
      if (this.applyGeneration === myGen) await this.lockMgr.releaseLock();
    }
  }

  /**
   * Builds the user-facing notice for the no-op (empty-diff) apply branch.
   * Distinguishes a genuine «already matches» no-op from the case where the
   * vault layout yields 0 recognized mounted AssetSpaces (a likely
   * derivePath/layout mismatch where the strict-replace had nothing to act on).
   */
  private noChangeNotice(profileLabel: string, recognizedCount: number): string {
    return recognizedCount === 0
      ? `Apply "${profileLabel}": no changes — 0 AssetSpaces recognized as mounted (check vault layout).`
      : `Applied "${profileLabel}": no changes (${recognizedCount} AssetSpace(s) already match).`;
  }

  /** Whether the cross-platform REST mount is wired (desktop + mobile). */
  private restWired(): boolean {
    return this.restMount !== undefined || this.restMountFactory !== undefined;
  }

  /**
   * #1d1bcde0 — classify the in-flight (interrupted) switch from the journal
   * tail so recovery can route correctly:
   *
   *   - `reindex`   — a pure reindex-only switch (no filesystem mutation) was
   *     interrupted mid-reindex (`runReindexMountState` lifecycle:
   *     `starting`…`completed`). Safe to re-run {@link reindexMountState}.
   *   - `rest-apply` — the PRODUCTION REST apply path (#3567) was interrupted
   *     mid mount/unmount. Signature = `apply-starting` (+ `phase2-materialized`
   *     / `phase2-destroyed`) with NO git-only phase. Resume = drive the
   *     mount-delta to the target idempotently.
   *   - `git-apply`  — the desktop-git apply mutation was interrupted. Signature
   *     = any git-only phase (`phase2-start` / `phase2-destroy-cached` /
   *     `phase2-materializing` / `phase2-done` / `git-commit-done` /
   *     `phase1-done`). Recovery = cache-restore destroyed-not-materialized AS.
   *   - `none`       — no in-flight switch (last terminal event closed the window).
   *
   * Only events SINCE the last terminal apply (`apply-completed` /
   * `recovery-completed`) count — an earlier completed switch is irrelevant.
   */
  private async classifyInterruptedSwitch(): Promise<{
    kind: "none" | "reindex" | "rest-apply" | "git-apply";
    targetUid: string | null;
    /** RFC daa1988f Ч2 AC7 — a `rest-apply` the offline command started. */
    offline?: boolean;
    destroyed: Set<string>;
    materialized: Set<string>;
    parked: Set<string>;
  }> {
    // Git-only journal phases — present iff the desktop-git mutation ran. The
    // REST mutation emits ONLY `apply-starting` / `phase2-materialized` /
    // `phase2-destroyed`, so any of these uniquely marks the git path.
    //
    // req `d4ccc901` — ⛔ `phase2-parked` / `phase2-unparked` are deliberately
    // NOT in this set. Both apply paths emit them, so treating them as a git
    // marker would misroute an interrupted REST apply into git recovery (whose
    // repair is a cache-restore that would find nothing). The git path stays
    // correctly identified regardless: it always emits `phase2-start` before its
    // loops, so `gitMutation` is already true by the time any park is recorded.
    const GIT_ONLY_PHASES = new Set([
      "phase1-done",
      "phase2-start",
      "phase2-destroy-cached",
      "phase2-materializing",
      "phase2-done",
      "git-commit-done",
    ]);
    const events = await this.readJournalTail(200);
    let applyStarted = false;
    let reindexStarted = false;
    let restMutation = false;
    let gitMutation = false;
    let targetUid: string | null = null;
    let offline = false;
    const destroyed = new Set<string>();
    const materialized = new Set<string>();
    const parked = new Set<string>();
    for (const e of events) {
      // Review LOW-9 of PR #4774 — a REST run writes `apply-failed` after it
      // settled its own failure (rolled back, flag cleared, the user told):
      // nothing is left to resume, and a resume without the confirm card would
      // take whatever now sits on a mount path (a folder someone else put
      // there) for the AssetSpace. The git path keeps its cache-restore.
      const restFailed = e.phase === "apply-failed" && !gitMutation;
      if (e.phase === "apply-completed" || e.phase === "recovery-completed" || restFailed) {
        // Terminal — anything before was a finished/recovered switch; reset.
        applyStarted = reindexStarted = restMutation = gitMutation = offline = false;
        targetUid = null;
        destroyed.clear();
        materialized.clear();
        parked.clear();
        continue;
      }
      if (GIT_ONLY_PHASES.has(e.phase)) {
        gitMutation = true;
        if (typeof e.targetUid === "string") targetUid = e.targetUid;
        if (e.phase === "phase2-destroy-cached" && typeof e.as === "string") {
          destroyed.add(e.as);
        }
      }
      switch (e.phase) {
        case "apply-starting":
          applyStarted = true;
          // RFC daa1988f Ч2 AC7 — the latest start says where downloads come from.
          offline = e.source === "offline";
          if (typeof e.targetUid === "string") targetUid = e.targetUid;
          break;
        case "starting":
          reindexStarted = true;
          if (typeof e.targetUid === "string") targetUid = e.targetUid;
          break;
        case "phase2-materialized":
          restMutation = true;
          if (typeof e.as === "string") materialized.add(e.as);
          if (typeof e.targetUid === "string") targetUid = e.targetUid;
          break;
        case "phase2-destroyed":
          restMutation = true;
          if (typeof e.targetUid === "string") targetUid = e.targetUid;
          break;
        // req `d4ccc901` — record parks so recovery can undo them by RENAMING
        // BACK. Not added to `destroyed`: that set feeds `cacheLayer.restore()`,
        // and a parked AssetSpace has no cache entry to restore from.
        case "phase2-parked":
          if (typeof e.as === "string") parked.add(e.as);
          if (typeof e.targetUid === "string") targetUid = e.targetUid;
          break;
        // A park that was already reversed within the same apply (rollback)
        // needs no undo — drop it back out of the set.
        case "phase2-unparked":
          if (typeof e.as === "string") parked.delete(e.as);
          if (typeof e.targetUid === "string") targetUid = e.targetUid;
          break;
        default:
          break;
      }
    }
    if (targetUid === null)
      return { kind: "none", targetUid: null, destroyed, materialized, parked };
    if (gitMutation) return { kind: "git-apply", targetUid, destroyed, materialized, parked };
    // An apply that started (with or without a recorded mount yet) but emitted
    // no git-only phase is the REST path when the REST mount is wired (the
    // production routing since #3567). `restMutation` covers the case where the
    // first mount already landed; `applyStarted` covers a crash before it.
    if ((applyStarted || restMutation) && this.restWired()) {
      return { kind: "rest-apply", targetUid, destroyed, materialized, parked, offline };
    }
    if (applyStarted || restMutation) {
      // Apply interrupted but REST not wired — legacy desktop-git fallback.
      return { kind: "git-apply", targetUid, destroyed, materialized, parked };
    }
    if (reindexStarted) return { kind: "reindex", targetUid, destroyed, materialized, parked };
    return { kind: "none", targetUid: null, destroyed, materialized, parked };
  }

  /**
   * Plugin-load recovery: if the last journal entry shows an incomplete
   * reindex-only switch AND settings._switchInProgress=true, re-trigger the
   * re-index idempotently.
   *
   * Re-index is pure (no filesystem state to roll back), so we simply
   * re-run {@link reindexMountState} — it's safe and idempotent.
   *
   * #1d1bcde0 (F2) — an interrupted APPLY mutation (REST or desktop-git) is
   * NOT re-indexed here: doing so would persist `activeProfileUid = TARGET` +
   * clear the in-progress flag against a PARTIAL mount-state, prematurely
   * declaring an incomplete switch "Applied" while the disk does not match the
   * target. Apply-mutation interruptions are deferred to the dedicated
   * apply-recovery worker ({@link recoverIncompleteSwitch}), which drives the
   * mount-state to completion (REST resume / git cache-restore) and only then
   * declares the target applied.
   */
  async recoverIfNeeded(): Promise<{ recovered: boolean; targetUid: string | null }> {
    const lastEntry = await this.readLastJournalEntry();
    const settings = await this.settingsStore.load();

    if (!lastEntry) return { recovered: false, targetUid: null };
    if (lastEntry.phase === "completed") return { recovered: false, targetUid: null };
    if (!settings._switchInProgress) return { recovered: false, targetUid: null };

    // F2 — defer apply-mutation interruptions to recoverIncompleteSwitch.
    const interrupted = await this.classifyInterruptedSwitch();
    if (interrupted.kind === "rest-apply" || interrupted.kind === "git-apply") {
      return { recovered: false, targetUid: null };
    }

    // Pure reindex-only interruption: re-trigger the idempotent re-index.
    this.notify(`Recovering incomplete switch to ${lastEntry.targetUid}...`);
    await this.reindexMountState(lastEntry.targetUid);
    return { recovered: true, targetUid: lastEntry.targetUid };
  }

  /**
   * Compute the effective set for a given profile.
   *
   * = derived(profile) ∪ TS_FLOOR ∪ discoveredSharedOntologies
   *
   * Where derived = union of `_includes` along the `_imports*` single-parent
   * chain (RFC 01a83de8 Phase 2 — `_includes` are AssetSpace UIDs). The
   * mount-state hard/REST switch consumes these AssetSpace UIDs directly (the
   * query-time soft-filter consumer was removed in RFC 01a83de8 Phase 3 T3b).
   *
   * TS-floor (Vision Lock #17) — hardcoded `[$exo]` (floor={exo}, #3440) +
   * pattern match для shared-identities — guarantees the plugin keeps
   * functioning regardless of profile config.
   */
  async resolveEffectiveSet(profileUid: string): Promise<Set<string>> {
    const derived = await this.computeDerivedSet(profileUid);
    const sharedDiscovered = await this.resolver.discoverSharedOntologies();
    const result = new Set<string>();
    for (const u of derived) result.add(u);
    for (const u of TS_FLOOR_ONTOLOGY_URIS) result.add(u);
    for (const u of sharedDiscovered) {
      if (TS_FLOOR_SHARED_PATTERN.test(u)) result.add(u);
    }
    return result;
  }

  /**
   * Compute derived ontology set without TS-floor — useful для tests verifying
   * inheritance walk separately from floor enforcement.
   */
  async computeDerivedSet(profileUid: string): Promise<Set<string>> {
    const visited = new Set<string>();
    const result = new Set<string>();
    await this.walkProfileChain(profileUid, visited, result, 0);
    return result;
  }

  // === Apply orchestration (RFC 22b50a17 Phase 3) ===

  /**
   * Apply — destructive filesystem mutation of `assetspaces/<as>/`
   * directories. Tears down AssetSpaces NOT in the target profile's effective
   * set, materialises new ones from cache or fresh GitHub pull, commits
   * the resulting `.gitmodules`/`assetspaces/` changes.
   *
   * Algorithm (mirrors RFC §Solution Architecture pseudocode):
   *
   *   1. Resolve effective set for target.
   *   2. R24 TS-floor assert (refuse if target excludes any floor AS).
   *   3. Compute toDestroy / toMaterialize via .gitmodules diff.
   *   4. Vision Lock #5 — abort if uncommitted changes in any to-destroy AS.
   *   5. Build ApplyPlan + confirmGate.confirmApply(plan) — abort
   *      on user-decline.
   *   6. lockMgr.acquireLock + localDataStore.save({_switchInProgress: true}).
   *   7. Phase 1 — for each toMaterialize, pull tarball (or cache restore)
   *      to staging dir.
   *   8. Phase 2 — for each toDestroy: cache(X), journal destroy-cached(X),
   *      git submodule deinit X, rm .git/modules/X, rm <vault>/X. The
   *      `.gitmodules` entry is PRESERVED (Phase 6 Vision Lock #9
   *      amendment, RFC 13da049f v1.3) — serves as per-vault URL registry
   *      for switch-back. Then for each toMaterialize: if `.gitmodules`
   *      entry already exists (preserved post-destroy), re-init submodule
   *      and pull from preserved URL; else `git submodule add <url> X`.
   *      mv staging/X -> <vault>/X, journal materialized(X).
   *   9. git add .gitmodules, git add assetspaces/, git commit.
   *  10. Clear _switchInProgress, persist new activeProfileUid.
   *  11. rdfIndexer.refresh() to re-index the newly-materialised vault.
   *  12. Release lock + clear staging.
   *
   * On catch: attempt cache.restore(prevActiveProfileUid) для best-effort
   * rollback; rethrow.
   *
   * @throws TsFloorViolationError if target excludes any TS-floor AS.
   * @throws UncommittedChangesAbortError if dirty files in any to-destroy AS.
   * @throws ApplyAbortedByUser if confirmGate declines.
   */
  async applyProfile(targetProfileUid: string, opts?: { offline?: boolean }): Promise<void> {
    if (typeof targetProfileUid !== "string" || targetProfileUid.length === 0) {
      throw new Error("applyProfile: targetProfileUid is required");
    }
    const offline = opts?.offline === true;
    // req 6171f443 — an apply is precisely the operation that invalidates the
    // memoized per-AssetSpace file counts (it changes what is mounted), so drop
    // them here: the next picker open re-walks instead of pricing a stale set.
    this.invalidateIndexCostCache();
    // ExoSync D11 composition (RFC 4e4dc453 Phase B): refuse to start a
    // destructive mount-state switch while a sync run is reading/writing the
    // same folders. The sync side vetoes on `_switchInProgress` symmetrically.
    // Throw only (no notify here) — the palette callsite catches and surfaces
    // the message; notifying here too produced a double Notice.
    if (this.isSyncBusy?.() === true) {
      throw new Error(
        "applyProfile: ExoSync run in progress (D11 guard) — retry after it finishes",
      );
    }
    // #3538 follow-up — WARN (read-only, no FS mutation) when any AssetSpace is
    // still materialized at a LEGACY FLAT path (`assetspaces/<repo>`, pre-#3538)
    // whose canonical `derivePath` (`assetspaces/<owner>/<repo>`) differs. Both
    // apply paths below key materialization on the canonical path, so a
    // flat-mounted AS is invisible → re-materialized at the canonical path →
    // latent DOUBLE MOUNT of the same UID. Auto-migration (runtime directory
    // move + `.gitmodules` rewrite) is intentionally deferred (risky on the
    // apply core — cf. partial-failure atomicity boundary, #3548); this only
    // surfaces the gap and points to the manual migration guide. Placed before
    // the mobile/desktop split so the single warn covers both platforms.
    await this.warnLegacyFlatMounts();
    // #3567 (P0 alpha-blocker) — route the private-AS mount through the
    // git-free REST/tarball path on BOTH platforms whenever it is wired
    // (Desktop↔Mobile Command Parity Invariant). The legacy git-binary path
    // (`runApplyMutation` → `GitSubmoduleOps.submoduleAdd` → `execFile("git",…)`)
    // requires (a) a `git` binary AND (b) an enclosing `.git` repo with an
    // initial commit — neither of which a real desktop vault necessarily has.
    // A non-git vault hit `fatal: not a git repository`, masked in our e2e
    // harness by an upfront `git init` a real tester never performs.
    // `RestAssetSpaceMount` (RFC 01a83de8 Phase 3 T2, #3410) is fully git-free
    // (requestUrl tarball + `vault.adapter` materialize + TEXT `.gitmodules`
    // stanza) and has been wired on both platforms via `restMountFactory` since
    // #3410 — only the prior `Platform.isMobile &&` gate kept desktop on git.
    // The git path remains a tested fallback for legacy wiring that omits restMount.
    if (this.restMount !== undefined || this.restMountFactory !== undefined) {
      return offline
        ? this.applyProfileViaRest(targetProfileUid, { offline: true })
        : this.applyProfileViaRest(targetProfileUid);
    }
    // RFC daa1988f Ч2 AC7 — the offline switch exists on the REST path only.
    if (offline) {
      throw new Error("Apply profile offline needs the git-free mount of this plugin; it is not wired here");
    }
    const deps = this.assertApplyDepsWired();
    // #3557 — rebuild the puller from the CURRENTLY stored PAT so a PAT
    // configured AFTER onload is honoured on the desktop apply materialize path
    // without a reload (mirrors restMountFactory on mobile + the #3382
    // Bootstrap/Add fix). The onload-captured `deps.assetSpaceManager` froze an
    // empty-PAT client when the vault had no PAT at load — applying a profile
    // with PRIVATE AssetSpaces then made an anonymous tarball request → HTTP 404.
    // Falls back to the captured manager when no factory is wired (tests/legacy).
    const puller = this.assetSpaceManagerFactory
      ? await this.assetSpaceManagerFactory()
      : deps.assetSpaceManager;

    const startedAt = this.now().getTime();
    const prevActiveProfileUid = deps.localDataStore.getActiveProfileUid();
    const targetProfileLabel = await this.profileLabel(targetProfileUid);
    const sourceProfileLabel = prevActiveProfileUid !== null
      ? await this.profileLabel(prevActiveProfileUid)
      : "<unknown>";

    // R24 — assert TS-floor BEFORE any mutation. resolveDeclaredAndEffective
    // expands the profile's `_includes` by its `exo__AssetSpace_dependsOn`
    // closure (EKA D18, issue #3511), asserts the reconciled floor (UID OR
    // namespace), and returns the effective set (declared ∪ TS-floor). Uses the
    // declared (closure) set — NOT resolveEffectiveSet — so the floor URIs it
    // would inject don't mask a profile that legitimately omits a floor AS.
    const allInfos = this.listAllAssetSpaceInfos();
    const { declaredAsUids, effectiveAsUids } =
      await this.resolveDeclaredAndEffective(targetProfileUid, allInfos);

    // Compute toDestroy / toMaterialize via .gitmodules ∩ filesystem presence.
    // Phase 6 Vision Lock #9 amendment: `.gitmodules` entries persist post-destroy
    // (URL registry). Therefore materialization state ≠ `.gitmodules` membership.
    // Source of truth for «is currently materialized» = working tree dir exists.
    const currentSubmodulePaths = await deps.gitOps.readGitmodulesPaths();
    // Index by submodulePath for O(1) lookup.
    const infoBySubmodulePath = new Map<string, AssetSpaceInfo>();
    for (const info of allInfos) infoBySubmodulePath.set(info.folderName, info);

    // Currently-materialized AS UIDs: .gitmodules entries with working tree on disk.
    const currentAsUids = await this.derivePhysicallyMaterializedAsUids(
      currentSubmodulePaths,
      infoBySubmodulePath,
    );

    // EKA Alpha (issue #3511) — keep the catalog (registry/profiles) mounted.
    this.keepMaterializedCatalog(effectiveAsUids, allInfos, currentAsUids);

    const toDestroy: Array<{ asUid: string; submodulePath: string; label: string }> = [];
    const toMaterialize: Array<{ asUid: string; submodulePath: string; gitUrl: string; label: string; ref: string }> = [];

    // Iterate only over physically-materialized AS (working tree exists on disk).
    // Skips destroyed-but-`.gitmodules`-preserved entries — they're already gone.
    for (const asUid of currentAsUids) {
      const info = allInfos.find((i) => i.uid === asUid);
      if (info === undefined) continue; // Defensive
      if (!effectiveAsUids.has(info.uid)) {
        toDestroy.push({
          asUid: info.uid,
          submodulePath: info.folderName,
          label: info.namespace || info.uid.slice(0, 8),
        });
      }
    }
    for (const asUid of effectiveAsUids) {
      if (currentAsUids.has(asUid)) continue;
      const info = allInfos.find((i) => i.uid === asUid);
      if (info === undefined) {
        // AssetSpace declared in effective set but no ABox in vault — skip
        // (would happen if profile references AS not yet declared as ABox).
        continue;
      }
      toMaterialize.push({
        asUid: info.uid,
        submodulePath: info.folderName,
        gitUrl: info.git,
        label: info.namespace || info.uid.slice(0, 8),
        ref: "main",
      });
    }

    // Vision Lock #5 — uncommitted abort. Scope = only to-destroy AS.
    if (toDestroy.length > 0) {
      const uncommitted = await deps.uncommittedGuard.check(
        toDestroy.map((t) => ({ asUid: t.asUid, submodulePath: t.submodulePath })),
      );
      if (!uncommitted.clean) {
        const total = uncommitted.affectedFiles.reduce((s, a) => s + a.files.length, 0);
        throw new UncommittedChangesAbortError(
          `Apply aborted — ${total} uncommitted file(s) in ${uncommitted.affectedFiles.length} AssetSpace(s) this profile would remove. ` +
            `Commit or stash the vault before applying. On a fresh git-backed vault, Bootstrap / Add-AssetSpace leave the pulled ` +
            `assetspaces/ untracked — run \`git add -A && git commit -m "vault setup"\` first (and gitignore \`${this.app.vault.configDir}/\` + ` +
            `\`.exocortex/\` so your PAT is never committed). See docs/explanation/profile.md → "Apply on a git-backed vault (commit first)".`,
          uncommitted.affectedFiles,
        );
      }
    }

    // Build ApplyPlan + ConfirmGate.
    const filesToDestroyMap = new Map<string, string[]>();
    for (const target of toDestroy) {
      const files = await this.enumerateFilesUnder(target.submodulePath);
      filesToDestroyMap.set(target.asUid, files);
    }
    const plan: ApplyPlan = {
      targetProfileUid,
      targetProfileLabel,
      sourceProfileUid: prevActiveProfileUid,
      sourceProfileLabel,
      filesToDestroy: filesToDestroyMap,
      assetSpacesBeingTornDown: toDestroy.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
        fileCount: filesToDestroyMap.get(t.asUid)?.length ?? 0,
      })),
      assetSpacesBeingMaterialized: toMaterialize.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
      })),
      // req `d4ccc901` — the git path plans NO parks, deliberately and honestly.
      // Since #3410 the REST path is wired on BOTH platforms (see the branch at
      // the top of `applyProfile`: it delegates whenever a rest mount or its
      // factory exists), so this git branch is unreachable in production and
      // duplicating the park machinery here would add a second, untested copy of
      // it. Empty is the CORRECT value rather than a stub: this path genuinely
      // cannot park, so planning one would make the approval card promise "kept
      // on this device" while the folder was deleted — the surface describing the
      // opposite of the mechanism, which is precisely what `canPark` exists to
      // prevent (see `classifyMountTransition`).
      assetSpacesBeingParked: [],
      assetSpacesBeingUnparked: [],
    };
    const approved = await deps.confirmGate.confirmApply(plan);
    if (!approved) throw new ApplyAbortedByUser();

    // No-op early exit: no destroy + no materialize == mount-state already
    // matches the target. Re-index + record the selection (reindex-only path).
    // Still emit apply-completed so recoverIncompleteSwitch's tail-scan
    // has a clean cutoff for any prior aborted run (HIGH catch from review).
    // Bracketing journal writes go through `vault.adapter` (the #3532 stall
    // surface), so the whole branch — not just the inner reindex — runs under
    // the watchdog (code-review MEDIUM). Calls `runReindexMountState` directly to
    // avoid a redundant nested deadline.
    if (toDestroy.length === 0 && toMaterialize.length === 0) {
      await this.withApplyDeadline(
        async () => {
          await this.ensureExocortexDir();
          await this.appendJournal({
            phase: "apply-starting",
            targetUid: targetProfileUid,
            ts: new Date(startedAt).toISOString(),
          });
          await this.runReindexMountState(
            targetProfileUid,
            this.noChangeNotice(targetProfileLabel, currentAsUids.size),
          );
          // LOW #1 — record the undo target even on the no-op path so a switch
          // between two distinct profiles with an identical effective set still
          // offers «Undo» (the reindex above only persisted activeProfileUid).
          await this.recordNoOpUndoTarget(
            deps.localDataStore,
            prevActiveProfileUid,
            targetProfileUid,
          );
          await this.appendJournal({
            phase: "apply-completed",
            targetUid: targetProfileUid,
            ts: this.now().toISOString(),
            elapsedMs: this.now().getTime() - startedAt,
          });
        },
        targetProfileLabel,
        () => this.clearStuckSettingsState(),
        this.applyTimeoutMs,
      );
      return;
    }

    // Never-hang watchdog (Issue #3532): bound the whole post-confirm mutation
    // (lock acquire → Phase 1 pull → Phase 2 → git commit → RDF refresh). A
    // single stalled `vault.adapter` write / git step / refresh would otherwise
    // leave the apply pending forever (the macOS-desktop hang — `_switchInProgress`
    // never even flipped). On timeout the watchdog rejects + best-effort clears
    // `_switchInProgress` and releases the lock; the palette callsite surfaces
    // the resulting error as a Notice. The deadline scales with the unit count
    // (sequential per-AS pull+clone) so a healthy large cold apply is not
    // false-positive-rejected (code-review MEDIUM).
    await this.withApplyDeadline(
      () =>
        this.runApplyMutation({
          targetProfileUid,
          targetProfileLabel,
          startedAt,
          toDestroy,
          toMaterialize,
          infoBySubmodulePath,
          deps,
          puller,
        }),
      targetProfileLabel,
      () => this.clearStuckLocalState(deps.localDataStore),
      this.computeApplyDeadlineMs(toDestroy.length + toMaterialize.length),
    );
    // #3956 belt-and-suspenders — WARN on any dependsOn-closure member the
    // profile declares but apply could not materialize (no scanned descriptor).
    this.emitClosureGapWarning(
      declaredAsUids,
      allInfos,
      effectiveAsUids,
      `Profile "${targetProfileLabel}"`,
    );
  }

  /**
   * Compute the undo-target slot to persist after a successful apply
   * (RFC 0002 §3.10). The pre-apply active profile becomes the new undo target
   * ONLY when this apply genuinely switched profile (`priorActiveUid` is set and
   * differs from the target) — a re-apply of the same profile, or the very first
   * apply (no prior active), leaves the previous undo target untouched. Returns
   * `undefined` to mean "leave the persisted value as-is" (the store's
   * read-modify-write preserves it).
   */
  private computeUndoTarget(
    priorActiveUid: string | null,
    targetProfileUid: string,
    currentPrevious: string | null | undefined,
  ): string | null | undefined {
    if (priorActiveUid !== null && priorActiveUid !== targetProfileUid) {
      return priorActiveUid;
    }
    return currentPrevious;
  }

  /**
   * Record the undo target for the no-op (empty-diff) apply branches
   * (RFC 0002 §3.10 — code-review LOW #1). The MUTATING apply success-saves
   * record the undo target inline, but the no-op reindex path persists only
   * `activeProfileUid` (via the settings store), so a switch between two
   * DISTINCT profiles that happen to share an identical effective AssetSpace set
   * (→ empty mount diff → no-op) would otherwise leave «Undo» unavailable even
   * though the active profile IDENTITY changed. This persists
   * `previousProfileUid = prevActiveProfileUid` when this apply genuinely changed
   * identity (old ≠ new, old non-null); otherwise leaves the undo target intact.
   *
   * Best-effort — must run AFTER the reindex set `activeProfileUid = target` so
   * the spread preserves it; a failure here only loses the undo offer (never
   * corrupts state), so it is swallowed.
   */
  private async recordNoOpUndoTarget(
    localDataStore: PluginLocalDataStore,
    prevActiveProfileUid: string | null,
    targetProfileUid: string,
  ): Promise<void> {
    if (
      prevActiveProfileUid === null ||
      prevActiveProfileUid === targetProfileUid
    ) {
      return;
    }
    try {
      const snap = localDataStore.snapshot();
      await localDataStore.save({
        ...snap,
        previousProfileUid: prevActiveProfileUid,
      });
    } catch {
      // Undo-offer bookkeeping is additive — never surface as an apply error.
    }
  }

  /**
   * The undo target — the profile active immediately before the most recent
   * successful apply (RFC 0002 §3.10), or `null` when none is recorded / the
   * local data store is not wired. Synchronous (reads the in-memory cache) so
   * the command palette can gate «Undo last profile apply» visibility on it.
   */
  getUndoTargetProfileUid(): string | null {
    return this.localDataStore?.getPreviousProfileUid() ?? null;
  }

  /**
   * «Undo last profile apply» (RFC 0002 §3.10, resolves P15). Re-applies the
   * profile that was active immediately before the most recent apply so a wrong
   * profile choice is one click to revert.
   *
   * Implemented as a normal {@link applyProfile} of the previous profile — a
   * mount-state strict replace. This is **zero-data-loss by construction**: it
   * goes through the SAME confirm gate + uncommitted-changes guard + (on the
   * REST path) mount-before-unmount ordering as any apply, so it never destroys
   * un-pushed work. It is NOT a filesystem rollback — it re-materialises the
   * prior effective set and unmounts the rest.
   *
   * After the undo completes, the profile being undone FROM becomes the new undo
   * target (the apply success-save records it), so a second invocation toggles
   * back — a single-level undo/redo.
   *
   * @throws NoPreviousProfileError when no previous profile is recorded.
   */
  async undoLastApply(): Promise<void> {
    const previous = this.getUndoTargetProfileUid();
    if (previous === null) {
      throw new NoPreviousProfileError();
    }
    // LOW #2 — if the recorded previous profile was deleted from the vault,
    // applyProfile would resolve an empty effective set and throw a confusing
    // `TsFloorViolationError`. Pre-resolve so the user gets a clear "the
    // previous profile no longer exists" message instead.
    const resolved = await this.resolver.resolve(previous);
    if (resolved === null) {
      throw new NoPreviousProfileError(
        "the profile you'd revert to no longer exists in the vault",
      );
    }
    await this.applyProfile(previous);
  }

  /**
   * Post-confirm desktop apply mutation — extracted from {@link applyProfile}
   * so {@link withApplyDeadline} can race the whole critical section against a
   * deadline (Issue #3532). Acquire lock → Phase 1 pull → Phase 2
   * destroy/materialize → git commit → persist + RDF refresh. Its own
   * try/catch/finally clears `_switchInProgress` + releases the lock on any
   * error or on success; the watchdog's timeout handler repeats that best-effort
   * if this promise is still pending when the deadline fires (idempotent).
   */
  private async runApplyMutation(
    ctx: DesktopApplyMutationContext,
  ): Promise<void> {
    const {
      targetProfileUid,
      targetProfileLabel,
      startedAt,
      toDestroy,
      toMaterialize,
      infoBySubmodulePath,
      deps,
      puller,
    } = ctx;
    // Ensure `.exocortex/` exists before the lock/journal writes (Issue #3532) —
    // under the watchdog so even a stalled mkdir/exists is bounded.
    await this.ensureExocortexDir();
    // Acquire lock, set _switchInProgress.
    const acquired = await this.lockMgr.acquireLock(`apply-${targetProfileUid}`);
    if (!acquired) {
      throw new Error("Another apply is in progress (lock held). Try again shortly.");
    }
    // Claim a generation AFTER acquiring the lock (code-review LOW): the finally
    // releases the lock / the heartbeat pings ONLY while still active, so a
    // watchdog-orphaned mutation can't release a newer apply's lock.
    const myGen = ++this.applyGeneration;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const stagingPaths: Array<{ asUid: string; stagingPath: string }> = [];
    // Tracks AS that were successfully cached в Phase 2 — drives the
    // attemptCacheRollback list on catch so we only restore entries the cache
    // layer actually saw. Avoids spurious CacheMissError noise + double-restore
    // on partial-fail (HIGH catch from code-review).
    const cachedSuccessfully: Array<{ asUid: string; submodulePath: string }> = [];

    try {
      // ExoSync D11 re-check (code-reviewer MEDIUM, PR #3461): the entry
      // guard ran BEFORE the confirm gate + several awaits — a sync started
      // in that window would otherwise race the destructive switch. Re-check
      // immediately before the `_switchInProgress` flag is raised.
      if (this.isSyncBusy?.() === true) {
        throw new Error(
          "applyProfile: ExoSync run started during apply pre-flight (D11 guard) — retry after it finishes",
        );
      }
      await this.appendJournal({
        phase: "apply-starting",
        targetUid: targetProfileUid,
        ts: new Date(startedAt).toISOString(),
      });
      const localState = deps.localDataStore.snapshot();
      await deps.localDataStore.save({
        activeProfileUid: localState.activeProfileUid,
        _switchInProgress: true,
      });

      heartbeatTimer = setInterval(() => {
        if (this.applyGeneration !== myGen) return; // abandoned (see myGen)
        void this.lockMgr.heartbeat();
      }, 30_000);

      // ---- Phase 1: pull all to-materialize AS to staging ----
      await this.appendJournal({
        phase: "phase1-pulling",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
      });
      for (let i = 0; i < toMaterialize.length; i++) {
        const target = toMaterialize[i];
        // Live progress BEFORE the pull (desktop parity with the REST path).
        this.emitProgress({
          op: "pull",
          as: target.asUid,
          label: target.label,
          index: i + 1,
          total: toMaterialize.length,
        });
        try {
          // R28 — SHA-aware cache lookup. We don't know upstream SHA up-front,
          // so we pull. (R28 future optimization: HEAD probe before pull.)
          const result = await puller.pullAssetSpace(
            target.asUid,
            target.gitUrl,
            target.ref,
          );
          const stagingPath = result.stagingPath;
          stagingPaths.push({ asUid: target.asUid, stagingPath });
          await this.appendJournal({
            phase: "phase1-pulled",
            targetUid: targetProfileUid,
            as: target.asUid,
            ts: this.now().toISOString(),
          });
        } catch (e) {
          // R26 partial-fail — release already-allocated staging dirs.
          await this.releaseStagingPaths(stagingPaths);
          await this.appendJournal({
            phase: "aborted-phase1",
            targetUid: targetProfileUid,
            ts: this.now().toISOString(),
            error: this.redactError(String(e)),
          });
          throw e;
        }
      }
      await this.appendJournal({
        phase: "phase1-done",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
      });

      // ---- Phase 2: destroy + materialize per-AS ----
      await this.appendJournal({
        phase: "phase2-start",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
      });

      // F2 journal-write-BEFORE-destroy: cache first, journal, then destroy.
      for (let i = 0; i < toDestroy.length; i++) {
        const target = toDestroy[i];
        this.emitProgress({
          op: "unmount",
          as: target.asUid,
          label: target.label,
          index: i + 1,
          total: toDestroy.length,
        });
        const vaultAbsPath = deps.vaultRootPath + "/" + target.submodulePath;
        // F6 — cache verifies archive before returning; if cache fails,
        // throws CacheWriteError and destroy never starts.
        // Use pull SHA when available (lastPulledSha frontmatter), else literal
        // "unknown" timestamp-suffix to keep cache lookup useful.
        const info = infoBySubmodulePath.get(target.submodulePath);
        const sha = (info?.lastPulledSha ?? `unknown-${this.now().getTime()}`).slice(0, 40);
        await deps.cacheLayer.cache(target.asUid, vaultAbsPath, sha);
        cachedSuccessfully.push({ asUid: target.asUid, submodulePath: target.submodulePath });
        // CRITICAL: journal entry BEFORE rm -rf (F2 advisor catch).
        await this.appendJournal({
          phase: "phase2-destroy-cached",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
        await deps.gitOps.submoduleDeinit(target.submodulePath);
        await deps.gitOps.removeGitModulesDir(target.submodulePath);
        await deps.gitOps.removeWorkingTree(target.submodulePath);
        // Vision Lock #9 amendment (Phase 6 RFC 13da049f v1.3):
        // preserve `.gitmodules` entry through destroy phase. This enables
        // cold-bootstrap UX + switch-back URL recovery — the entry serves
        // as per-vault AssetSpace URL registry. Git semantic precedent:
        // `git submodule deinit` keeps `.gitmodules`. The previous
        // atomicGitmodulesEntryRemove call here was the Phase 5 lock #9
        // shipped behavior; Phase 6 reverses it after RFC 13da049f.
        await this.appendJournal({
          phase: "phase2-destroyed",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
      }

      // Snapshot preserved `.gitmodules` paths — to detect re-materialize-after-destroy
      // case (entry persists via Phase 6 amendment) where `submoduleAdd` would fail with
      // «already exists in .gitmodules». Snapshot taken once before loop to avoid races.
      const preservedGitmodulesPaths = new Set<string>(
        await deps.gitOps.readGitmodulesPaths(),
      );

      for (let i = 0; i < toMaterialize.length; i++) {
        const target = toMaterialize[i];
        // Live progress (N-of-M) BEFORE materializing — desktop parity with the
        // REST path; the `phase2-materializing` journal entry below has no count.
        this.emitProgress({
          op: "mount",
          as: target.asUid,
          label: target.label,
          index: i + 1,
          total: toMaterialize.length,
        });
        await this.appendJournal({
          phase: "phase2-materializing",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
        // Phase 6 amendment: if `.gitmodules` already has this path (preserved
        // from earlier destroy), strip entry first so `submodule add` works cleanly.
        // URL is preserved in `target.gitUrl` from AS ABox metadata — no data loss.
        if (preservedGitmodulesPaths.has(target.submodulePath)) {
          await deps.gitOps.atomicGitmodulesEntryRemove(target.submodulePath);
        }
        // git submodule add — populates `.gitmodules`, `.git/modules/<name>/`,
        // and `.git/config`. The target directory MUST not exist yet — Phase 1
        // staging is NOT under vault root, so this stays clean.
        await deps.gitOps.submoduleAdd(target.gitUrl, target.submodulePath);
        // submodule add already populates the working tree from the remote.
        // Overwrite with staging contents — staging may be ahead of remote.
        const stagingPath = stagingPaths.find((s) => s.asUid === target.asUid)?.stagingPath;
        if (stagingPath !== undefined) {
          // Wipe what `submodule add` populated; replace with staging contents.
          await deps.gitOps.removeWorkingTree(target.submodulePath);
          await deps.gitOps.renameIntoVault(stagingPath, target.submodulePath);
        }
        await this.appendJournal({
          phase: "phase2-materialized",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
      }

      await this.appendJournal({
        phase: "phase2-done",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
      });

      // ---- Git commit ----
      await deps.gitOps.add(".gitmodules");
      await deps.gitOps.add("assetspaces/");
      await deps.gitOps.commit(
        `chore(profile): apply к ${targetProfileLabel}`,
      );
      await this.appendJournal({
        phase: "git-commit-done",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
      });

      // ---- Persist new state + trigger RDF re-index ----
      // Record the applied profile as the last-applied cache, and the profile
      // active BEFORE this apply as the undo target (RFC 0002 §3.10) — only
      // when this apply genuinely switched profile (old ≠ new); otherwise keep
      // the prior undo target untouched.
      const persistState = deps.localDataStore.snapshot();
      const priorActiveUid = persistState.activeProfileUid;
      await deps.localDataStore.save({
        ...persistState,
        previousProfileUid: this.computeUndoTarget(
          priorActiveUid,
          targetProfileUid,
          persistState.previousProfileUid,
        ),
        activeProfileUid: targetProfileUid,
        _switchInProgress: false,
      });
      // Announce the apply-tail reindex (#al-activitylog-progress) — see the
      // REST path; mirrored here so the git fallback has the same visibility.
      this.emitProgress({ op: "reindex" });
      await this.rdfIndexer.refresh();

      const elapsedMs = this.now().getTime() - startedAt;
      await this.appendJournal({
        phase: "apply-completed",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
        elapsedMs,
      });
      this.notify(
        `Applied "${targetProfileLabel}": ${toMaterialize.length} mounted, ${toDestroy.length} unmounted (${elapsedMs}ms).`,
      );
    } catch (e) {
      // Rollback attempt: best-effort cache restore previously-destroyed AS.
      // This is partial — anything that was already added via `submodule add`
      // before commit will be untracked git state until the user manually
      // resets. We log + notify but rethrow.
      await this.appendJournal({
        phase: "apply-failed",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
        error: this.redactError(String(e)),
      });
      // Try to restore destroyed AS from cache — but only the ones we
      // successfully cached (HIGH catch from code-review: rolling back on
      // toDestroy.all would call restore on never-cached entries → noisy
      // CacheMissError plus risk of restoring stale entries from prior runs).
      try {
        await this.attemptCacheRollback(cachedSuccessfully);
      } catch {
        // Swallow — original error takes precedence.
      }
      // #3548 — actionable user-facing failure message (legacy git path; in
      // production #3567 routes desktop through the REST path, but this remains
      // the tested fallback for wiring that omits restMount). Unlike the REST
      // path this is NOT a full transactional rollback (cache-restore is
      // best-effort + any submodule added before the failure stays untracked),
      // so point the user at the recovery worker (reload) or a reconciling
      // re-run rather than promising a clean tree.
      this.notify(
        `Apply failed — the vault may be partially applied. Reload Obsidian ` +
          `(recovery restores unmounted AssetSpaces from cache) or re-run Apply to reconcile.`,
      );
      // Clear in-progress flag so subsequent operations не see stuck state.
      try {
        const s = deps.localDataStore.snapshot();
        await deps.localDataStore.save({
          activeProfileUid: s.activeProfileUid,
          _switchInProgress: false,
        });
      } catch {
        // Swallow.
      }
      throw e;
    } finally {
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      await this.releaseStagingPaths(stagingPaths);
      // Release the lock ONLY if still the active generation (code-review LOW):
      // a watchdog-orphaned mutation that resumes after a retry must not delete
      // the newer apply's lock. The timed-out apply's lock is released by the
      // watchdog's onTimeout handler instead.
      if (this.applyGeneration === myGen) await this.lockMgr.releaseLock();
    }
  }

  /**
   * Mobile-capable profile switch (RFC 01a83de8 Phase 3 T2). Materialises the
   * target profile's effective AssetSpace set via REST/tarball mount/unmount
   * (no git binary, staging dir, cache layer, or git commit). Delegated to by
   * {@link applyProfile} when running on mobile with `restMount`
   * wired; desktop keeps the git-binary path.
   *
   * Visibility is **mount-state**: an AssetSpace is "active" iff its derived
   * folder (`derivePath(_source)`) exists on disk. The soft RDF-filter remains
   * coexisting (RFC v9 EV4) — removed only after the iPhone verify gate (T3).
   *
   * Algorithm:
   *   1. Resolve declared ontology set → AssetSpace UIDs; assert TS-floor.
   *   2. Diff effective set vs currently-materialised (folder exists).
   *   3. ConfirmGate (destructive — unmount removes folders).
   *   4. Lock + journal; unmount toDestroy, mount toMaterialize via restMount.
   *   5. Persist active profile (+ Knowledge mirror) + RDF re-index.
   *
   * **Partial-failure / recovery**: like T1's primitive, this does
   * unmount-then-mount with NO rollback. On a mid-switch crash the catch block
   * clears `_switchInProgress` and leaves `activeProfileUid` at the pre-switch
   * value (the success-path save never ran). The desktop cache-restore worker
   * (`recoverIncompleteSwitch`) is desktop-only (cache/gitOps-gated), so mobile
   * has no auto cache-restore — but the state self-heals: mount-state is
   * self-describing (folder exists = active), T1 mount/unmount are per-op
   * idempotent, and re-running the switch reconciles to the target.
   *
   * @param opts.onMutationGate - called once, after planning and the confirm
   *   gate, right before this run first writes state (the no-op re-index or the
   *   mount/unmount critical section — both take the lock); never on a
   *   refusal. Lets the onload resume tell a refusal raised BEFORE this run
   *   touched anything from a failure past the gate, which keeps its base
   *   handling (bug 195a42b2).
   * @throws TsFloorViolationError if target excludes any TS-floor AS.
   * @throws ApplyAbortedByUser if confirmGate declines.
   */
  async applyProfileViaRest(
    targetProfileUid: string,
    opts?: {
      skipConfirm?: boolean;
      onMutationGate?: () => void;
      /** RFC daa1988f Ч2 AC7 — downloads from the device store, no request. */
      offline?: boolean;
    },
  ): Promise<void> {
    if (typeof targetProfileUid !== "string" || targetProfileUid.length === 0) {
      throw new Error("applyProfileViaRest: targetProfileUid is required");
    }
    const { confirmGate, localDataStore } = this.assertRestApplyWired();
    // Prefer the fresh-PAT factory (Issue #3382 pattern) over the onload-captured
    // mount, so a PAT set after onload is honoured without a reload.
    const restMount = this.restMountFactory
      ? await this.restMountFactory()
      : (this.restMount as RestAssetSpaceMount);
    // RFC daa1988f Ч2 — what an interrupted removal left under
    // `.exocortex/removing/` is settled before the plan reads the mount state.
    // The marker stays only while an abandoned run may still write.
    this.assertLoaded();
    await this.sweepRemovalLeftovers(restMount, this.restRunsInFlight > 0);
    this.assertLoaded();
    const startedAt = this.now().getTime();
    const prevActiveProfileUid = localDataStore.getActiveProfileUid();
    const targetProfileLabel = await this.profileLabel(targetProfileUid);
    const sourceProfileLabel =
      prevActiveProfileUid !== null
        ? await this.profileLabel(prevActiveProfileUid)
        : "<unknown>";

    // 1. Effective AssetSpace set (declared ontologies → AS UIDs + TS-floor).
    // Shares resolveDeclaredAndEffective with the desktop path (parity): expand
    // `_includes` by the dependsOn closure (EKA D18, issue #3511) + reconciled
    // R24 floor (UID OR namespace). Uses the declared (closure) set — NOT
    // resolveEffectiveSet — which would silently inject floor ontologies.
    const allInfos = this.listAllAssetSpaceInfos();
    const { declaredAsUids, effectiveAsUids } =
      await this.resolveDeclaredAndEffective(targetProfileUid, allInfos);

    // 2. Diff: materialised == folder exists on disk (mount-state, derivePath).
    const infoBySubmodulePath = new Map<string, AssetSpaceInfo>();
    for (const info of allInfos) infoBySubmodulePath.set(info.folderName, info);
    const currentAsUids = await this.derivePhysicallyMaterializedAsUids(
      allInfos.map((i) => i.folderName),
      infoBySubmodulePath,
    );
    // Review r2 of PR-2 — a folder whose download never finished (its marker
    // stayed after the sweep) is not a mounted asset space.
    for (const info of allInfos) {
      const { owner, repo } = removalOwnerRepoOf(info.folderName);
      if (await this.app.vault.adapter.exists(pluginMountMarkerPath(owner, repo)).catch(() => true)) {
        currentAsUids.delete(info.uid);
      }
    }

    // EKA Alpha (issue #3511) — keep the catalog (registry/profiles) mounted.
    this.keepMaterializedCatalog(effectiveAsUids, allInfos, currentAsUids);

    const toDestroy: Array<{ asUid: string; submodulePath: string; label: string }> = [];
    const toPark: Array<{ asUid: string; submodulePath: string; label: string }> = [];
    const toMaterialize: Array<{
      asUid: string;
      submodulePath: string;
      gitUrl: string;
      label: string;
      ref: string;
      /** req `d4ccc901` — `unpark` = local rename back, `pull` = network mount. */
      source: "pull" | "unpark";
    }> = [];
    // Iterate ALL declared AS (vs the desktop path's `currentAsUids` for the
    // destroy loop) — equivalent because `materialised` implies presence in
    // `currentAsUids`; this single loop also covers the materialise side.
    //
    // req `d4ccc901` — mount-state is three-valued now: `active` (folder on
    // disk), `parked` (folder under `.exocortex/parked/`), `absent`. Departures
    // PARTITION into destroy XOR park, so a parked AssetSpace's files never
    // reach `filesToDestroy` and the confirm card's "files to remove" count
    // stays literally true.
    const canPark = this.canPark();
    // bug 48199d43 (review MEDIUM-4) — a folder that is mounted while a parked
    // copy of it also exists (a refused unpark left both): nothing below moves
    // either, and the user has to choose by hand, so say so before the switch.
    const bothCopies = new Set<string>();
    // Review r3 L1 of PR #4774 (probe N10) — two descriptors may name one
    // repository and so one folder. A folder that a descriptor of the target
    // set needs is neither removed nor parked for the OTHER descriptor that
    // leaves the set.
    const targetFolders = new Set(
      allInfos.filter((i) => effectiveAsUids.has(i.uid)).map((i) => i.folderName),
    );
    for (const info of allInfos) {
      const state: MountState = currentAsUids.has(info.uid)
        ? "active"
        : (await this.isParkedOnDisk(info.folderName))
          ? "parked"
          : "absent";
      if (state === "active" && (await this.isParkedOnDisk(info.folderName))) {
        bothCopies.add(info.folderName);
      }
      const label = info.namespace || info.uid.slice(0, 8);
      const transition = classifyMountTransition({
        state,
        inEffectiveSet: effectiveAsUids.has(info.uid),
        dependsOnKind: info.dependsOnKind,
        canPark,
      });
      switch (transition) {
        case "none":
          break;
        case "destroy":
          if (!targetFolders.has(info.folderName)) {
            toDestroy.push({ asUid: info.uid, submodulePath: info.folderName, label });
          }
          break;
        case "park":
          if (!targetFolders.has(info.folderName)) {
            toPark.push({ asUid: info.uid, submodulePath: info.folderName, label });
          }
          break;
        case "unpark":
        case "materialize":
          toMaterialize.push({
            asUid: info.uid,
            submodulePath: info.folderName,
            gitUrl: info.git,
            label,
            ref: "main",
            source: transition === "unpark" ? "unpark" : "pull",
          });
          break;
      }
    }
    if (bothCopies.size > 0) {
      this.notify(
        `Exocortex: ${[...bothCopies]
          .map((folder) => `"${folder}" is mounted and a parked copy also exists at "${parkedPathFor(folder)}"`)
          .join("; ")} — one of the two may hold work the other does not; resolve by hand.`,
      );
    }

    // Vision Lock #5 parity (#3548) — uncommitted-changes abort on the REST
    // path. Post-#3567 the REST path runs on desktop too (git-backed vaults),
    // so honour the same uncommitted-edits guard the desktop git path enforces.
    // Scope = only the to-destroy AssetSpaces (their folders will be removed).
    // Guarded: the guard is desktop-only (gitOps-backed) and absent on mobile,
    // and even on desktop a vault the user never `git init`-ed makes
    // `git status` throw `fatal: not a git repository` — in either case we
    // cannot determine dirtiness, so we degrade gracefully and proceed (the
    // mount-before-unmount reorder below provides the atomicity guarantee on
    // git-free vaults). A genuine dirty result still aborts before any mutation.
    if (this.uncommittedGuard !== undefined && toDestroy.length > 0) {
      try {
        const uncommitted = await this.uncommittedGuard.check(
          toDestroy.map((t) => ({ asUid: t.asUid, submodulePath: t.submodulePath })),
        );
        if (!uncommitted.clean) {
          const total = uncommitted.affectedFiles.reduce((s, a) => s + a.files.length, 0);
          throw new UncommittedChangesAbortError(
            `Apply aborted — ${total} uncommitted file(s) in ${uncommitted.affectedFiles.length} AssetSpace(s) this profile would remove. ` +
              `Commit or stash the vault before applying. On a fresh git-backed vault, Bootstrap / Add-AssetSpace leave the pulled ` +
              `assetspaces/ untracked — run \`git add -A && git commit -m "vault setup"\` first (and gitignore \`${this.app.vault.configDir}/\` + ` +
              `\`.exocortex/\` so your PAT is never committed). See docs/explanation/profile.md → "Apply on a git-backed vault (commit first)".`,
            uncommitted.affectedFiles,
          );
        }
      } catch (e) {
        // A real dirty-tree abort must always propagate.
        if (e instanceof UncommittedChangesAbortError) throw e;
        // Otherwise: ONLY a git-unavailable error (the vault is not a git repo,
        // or no `git` binary) means "no commit concept → can't check → proceed"
        // (the mount-before-unmount reorder is the atomicity guarantee there).
        // Any OTHER error (e.g. transient `index.lock`, an unexpected guard bug)
        // leaves cleanliness INDETERMINATE — and silently proceeding could
        // discard uncommitted edits in a to-destroy AssetSpace. Per the zero-loss
        // mandate we fail loud instead so the user retries rather than lose work.
        if (!ProfileApplyManager.isGitUnavailableError(e)) throw e;
      }
    }

    // RFC daa1988f Ч2 (req 9000c1d8) — every folder this switch would remove
    // is shown to hold no file that is not on the remote, before the confirm
    // card and before any change; one that does refuses the whole switch.
    // Desktop and iPhone alike (the ports read `vault.adapter`): the guard
    // above sees only uncommitted git edits, and canonical vaults have no git.
    // RFC daa1988f Ч2 AC7 (requirement 41822a31) — offline: the store is the
    // only proof besides the watermark, and no remote tree is asked.
    const offlineSource = opts?.offline === true ? ((await this.offlineSource?.()) ?? null) : null;
    const removal = await this.checkRemovals(
      toDestroy,
      infoBySubmodulePath,
      opts?.offline === true ? { source: offlineSource } : null,
    );
    const offline =
      opts?.offline === true
        ? { source: offlineSource, choices: await this.chooseOfflineRevisions(toMaterialize, offlineSource) }
        : null;

    // 3. Build plan + ConfirmGate (destructive — unmount removes folders).
    const filesToDestroyMap = new Map<string, string[]>();
    for (const target of toDestroy) {
      filesToDestroyMap.set(
        target.asUid,
        await this.enumerateFilesUnder(target.submodulePath),
      );
    }
    // req `d4ccc901` — park file counts are gathered the same way (the folder is
    // still mounted at plan time) but into a SEPARATE bucket, so the same files
    // are never reported twice under two different verbs.
    const parkedFileCounts = new Map<string, number>();
    for (const target of toPark) {
      parkedFileCounts.set(
        target.asUid,
        (await this.enumerateFilesUnder(target.submodulePath)).length,
      );
    }
    const plan: ApplyPlan = {
      targetProfileUid,
      targetProfileLabel,
      sourceProfileUid: prevActiveProfileUid,
      sourceProfileLabel,
      filesToDestroy: filesToDestroyMap,
      assetSpacesBeingTornDown: toDestroy.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
        fileCount: filesToDestroyMap.get(t.asUid)?.length ?? 0,
      })),
      assetSpacesBeingParked: toPark.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
        fileCount: parkedFileCounts.get(t.asUid) ?? 0,
      })),
      assetSpacesBeingMaterialized: toMaterialize.map((t) => ({
        asUid: t.asUid,
        asLabel: t.label,
      })),
      assetSpacesBeingUnparked: toMaterialize
        .filter((t) => t.source === "unpark")
        .map((t) => ({ asUid: t.asUid, asLabel: t.label })),
      ...(offline !== null ? await this.offlinePlanLines(offline, toMaterialize, toDestroy) : {}),
    };
    // #1d1bcde0 — the onload crash-recovery resume passes `skipConfirm` because
    // the user ALREADY approved this apply before the reload; re-prompting on a
    // resume of an in-flight (interrupted) apply is wrong UX and the
    // to-destroy set is exactly what they consented to remove. A normal apply
    // always goes through the gate.
    const approved =
      opts?.skipConfirm === true ? true : await confirmGate.confirmApply(plan);
    if (!approved) throw new ApplyAbortedByUser();

    // bug 195a42b2 — planning is over; everything below takes the lock and
    // writes state, so a failure from here on is not a refusal.
    opts?.onMutationGate?.();

    // No-op early exit — mount-state already matches the target. Re-index +
    // record the selection (reindex-only path; already watchdog-wrapped).
    // req `d4ccc901` — `toPark` counts as work: an apply whose only change is a
    // park must still run, or a soft-edge departure would silently no-op.
    if (toDestroy.length === 0 && toPark.length === 0 && toMaterialize.length === 0) {
      await this.reindexMountState(
        targetProfileUid,
        this.noChangeNotice(targetProfileLabel, currentAsUids.size),
      );
      // LOW #1 — record the undo target on the no-op path too (desktop parity);
      // see recordNoOpUndoTarget. A distinct-profile switch with an identical
      // effective set must still offer «Undo».
      await this.recordNoOpUndoTarget(
        localDataStore,
        prevActiveProfileUid,
        targetProfileUid,
      );
      return;
    }

    // Never-hang watchdog (Issue #3532) — parity with the desktop path. Bound
    // the REST mount/unmount critical section so a stalled tarball mount /
    // `vault.adapter` write / refresh rejects deterministically instead of
    // hanging; the timeout handler clears `_switchInProgress` + releases the
    // lock. Deadline scales with the unit count (sequential per-AS mount).
    await this.withApplyDeadline(
      () =>
        this.runRestApplyMutation({
          targetProfileUid,
          targetProfileLabel,
          startedAt,
          toDestroy,
          toPark,
          toMaterialize,
          restMount,
          localDataStore,
          removal,
          offline,
          activeFolders: new Set(
            allInfos.filter((i) => currentAsUids.has(i.uid)).map((i) => i.folderName),
          ),
        }),
      targetProfileLabel,
      () => this.clearStuckLocalState(localDataStore),
      // Parks are local renames (~23 ms), but they are still per-AS work items
      // in the critical section — count them so the deadline scales with the
      // real op count rather than under-budgeting a park-heavy apply.
      this.computeApplyDeadlineMs(
        toDestroy.length + toPark.length + toMaterialize.length,
      ),
    );
    // #3956 belt-and-suspenders — WARN on any dependsOn-closure member the
    // profile declares but apply could not materialize (no scanned descriptor).
    this.emitClosureGapWarning(
      declaredAsUids,
      allInfos,
      effectiveAsUids,
      `Profile "${targetProfileLabel}"`,
    );
  }

  /**
   * Post-confirm REST/mobile apply mutation — extracted from
   * {@link applyProfileViaRest} so {@link withApplyDeadline} can race the whole
   * critical section against a deadline (Issue #3532 watchdog parity with the
   * desktop path). Own try/catch/finally clears `_switchInProgress` + releases
   * the lock on error/success; the watchdog repeats that best-effort on timeout.
   */
  private async runRestApplyMutation(
    ctx: RestApplyMutationContext,
  ): Promise<void> {
    const {
      targetProfileUid,
      targetProfileLabel,
      startedAt,
      toDestroy,
      toPark,
      toMaterialize,
      restMount,
      localDataStore,
      activeFolders,
      removal,
      offline,
    } = ctx;
    // Review round 3 B1 — the generation is read BEFORE the first await. A run
    // the watchdog gave up on while it waited for `.exocortex/` or for the lock
    // must not wake up, claim the newest generation and apply its old plan
    // over the switch that ran meanwhile.
    this.assertLoaded();
    const startGen = this.applyGeneration;
    // Ensure `.exocortex/` exists before the lock/journal writes (Issue #3532).
    await this.ensureExocortexDir();
    const acquired = await this.lockMgr.acquireLock(`apply-rest-${targetProfileUid}`);
    if (!acquired) {
      throw new Error("Another profile switch is in progress (lock held). Try again shortly.");
    }
    if (this.applyGeneration !== startGen) {
      // A newer apply started while this one waited: give the lock back and
      // stop. (Known limit: if that apply is still running, this late lock
      // write replaced its lock, and this release removes it.)
      await this.lockMgr.releaseLock().catch(() => undefined);
      throw new ApplyAbandonedError();
    }
    // Generation claim AFTER acquire (code-review LOW) — see runApplyMutation.
    const myGen = ++this.applyGeneration;
    this.restRunsInFlight++;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    // #3548 atomicity bookkeeping: AssetSpaces mounted THIS run (for rollback on
    // mount-failure) + whether the mount loop completed (so the catch surfaces
    // "rolled back to previous profile" vs "partially applied — re-run").
    //
    // bug 48199d43 — each entry carries HOW its folder arrived, because the
    // rollback may remove only what this run downloaded: an unparked folder goes
    // back to parking (its bytes may hold edits that are not on the remote), a
    // downloaded one is unmounted. Folders the rollback could not move back are
    // named in the failure message instead of being deleted.
    const mountedThisRun: RestMountedThisRun[] = [];
    // Review HIGH-1 — a failed network mount is part of the rollback only once
    // it began WRITING: a download that failed earlier put nothing on disk, so
    // whatever is at its path now is someone else's.
    // Review HIGH-2 — whether a newer apply has started since this one claimed
    // its generation (the watchdog released the lock and a retry ran). Checked
    // after every step that can return late and before every change.
    const abandoned = (): boolean => this.applyGeneration !== myGen;
    // Review round 2 — EVERY change this run makes (journal, state write,
    // mount, unmount, park, unpark, reindex, success notice, and the rollback's
    // own moves and deletes) goes through `guarded`: the generation is checked
    // before the change and right after its await. A run the watchdog gave up
    // on therefore stops at the first boundary it reaches; the mount itself
    // asks `shouldContinue` before every file. No change of this run is called
    // directly — that is how four unchecked places survived round 1.
    const guarded = async <T>(op: () => Promise<T>): Promise<T> => {
      if (abandoned()) throw new ApplyAbandonedError();
      const result = await op();
      if (abandoned()) throw new ApplyAbandonedError();
      return result;
    };
    const journalStep = (entry: SwitchJournalEntry): Promise<void> =>
      guarded(() => this.appendJournal(entry));
    const notifyStep = (message: string): Promise<void> =>
      guarded(async () => this.notify(message));
    let leftovers: RestRollbackLeftovers = { notParked: [], notRemoved: [], keptEdited: [], leftCopies: [] };
    // RFC daa1988f Ч2 — checked copies whose delete failed (the folder already
    // left its mount path; the next sweep deletes them).
    const leftCopies: string[] = [];
    // RFC daa1988f Ч2 (review r2 of PR-2) — the id this run writes into the
    // marker of each download (`.exocortex/plugin-mounts/`); only it removes it.
    const runId = `${myGen}-${startedAt}`;
    // A download that began writing and failed: its folder joins the rollback
    // (its own files go; a foreign edit sends the folder to .exocortex/kept/).
    let failedDownload: RestMountedThisRun | null = null;
    let mountsComplete = false;
    try {
      // ExoSync D11 re-check (code-reviewer MEDIUM, PR #3461) — same
      // pre-flag window as the desktop path; see applyProfile.
      if (this.isSyncBusy?.() === true) {
        throw new Error(
          "applyProfile: ExoSync run started during apply pre-flight (D11 guard) — retry after it finishes",
        );
      }
      await journalStep({
        phase: "apply-starting",
        targetUid: targetProfileUid,
        ts: new Date(startedAt).toISOString(),
        ...(offline !== null ? { source: "offline" as const } : {}),
      });
      const localState = localDataStore.snapshot();
      await guarded(() => localDataStore.save({
        activeProfileUid: localState.activeProfileUid,
        _switchInProgress: true,
      }));
      heartbeatTimer = setInterval(() => {
        if (this.applyGeneration !== myGen) return; // abandoned (see myGen)
        void this.lockMgr.heartbeat();
      }, 30_000);

      // #3548 — MOUNT-BEFORE-UNMOUNT for partial-failure atomicity. The new set
      // is materialized FIRST; the old set is torn down only once every new
      // AssetSpace is confirmed present. On a mount failure mid-loop nothing has
      // been unmounted yet, so the pre-apply mount-state is fully recoverable by
      // unmounting just what we added (zero data loss — only freshly-pulled
      // AssetSpaces are removed). This replaces the prior unmount-then-mount
      // ordering whose mount-failure window left the to-destroy set already gone
      // with no rollback (REST has no SwitchCacheLayer).
      // Mount new AssetSpaces (REST tarball → vault folder + .gitmodules entry).
      for (let i = 0; i < toMaterialize.length; i++) {
        const target = toMaterialize[i];
        // Review LOW-8 — two descriptors naming one repository share one mount
        // folder: the first of them already put it there in this run.
        if (
          mountedThisRun.some((m) => m.submodulePath === target.submodulePath) ||
          activeFolders.has(target.submodulePath)
        ) {
          continue;
        }
        // Live progress BEFORE the mount so a long apply shows "Mounting X
        // (2 of 5)" as it runs — the journal entry below only fires AFTER.
        this.emitProgress({
          op: target.source === "unpark" ? "unpark" : "mount",
          as: target.asUid,
          label: target.label,
          index: i + 1,
          total: toMaterialize.length,
        });
        // req `d4ccc901` — ONE arrival loop. An unpark differs only in how the
        // bytes are acquired (local rename vs tarball); everything downstream —
        // the rollback bookkeeping, the journal entry, `mountedThisRun` — is
        // shared, so an unparked AssetSpace cannot end up in a half-tracked
        // state that a mounted one avoids.
        //
        // bug 48199d43 — every failure below is rolled back ONCE, in the catch
        // of this try (review MEDIUM-5): an entry is recorded in
        // `mountedThisRun` before anything after it can throw (a journal write
        // included), so whatever fails, the rollback sees every folder this run
        // put on a mount path.
        if (target.source === "unpark") {
          try {
            await guarded(() => this.unparkAssetSpace(target.submodulePath));
          } catch (unparkErr) {
            // (а) A refusal moved nothing: whatever occupies the mount path
            // belongs to someone else. Any other failure came from the move
            // itself (review P4) — if the parked copy is gone and the mount
            // path is there, the folder did move and is ours to move back.
            if (
              !(unparkErr instanceof ParkingConflictError) &&
              !(await this.app.vault.adapter.exists(parkedPathFor(target.submodulePath))) &&
              (await this.app.vault.adapter.exists(target.submodulePath))
            ) {
              mountedThisRun.push({
                asUid: target.asUid,
                submodulePath: target.submodulePath,
                source: "unpark",
              });
            }
            throw unparkErr;
          }
          mountedThisRun.push({
            asUid: target.asUid,
            submodulePath: target.submodulePath,
            source: "unpark",
          });
          await journalStep({
            phase: "phase2-unparked",
            targetUid: targetProfileUid,
            as: target.asUid,
            ts: this.now().toISOString(),
          });
          continue;
        }
        // bug 48199d43 (б) — the plan saw this path free, but the confirm card
        // sits between the plan and here: a folder that appeared meanwhile is
        // not ours. Refused before the download; the mount repeats the check
        // right before its first write (`intoFreePathOnly`, review HIGH-1), for
        // a folder that appears during the download.
        if (await this.app.vault.adapter.exists(target.submodulePath)) {
          throw new MountPathOccupiedError(target.submodulePath);
        }
        let startedWriting = false;
        let mountReturned = false;
        // RFC daa1988f Ч2 (review MEDIUM-3) — what the download wrote, hashed as
        // it goes: the base a rollback compares the folder with.
        const hashing: Array<Promise<{ path: string; blobSha: string }>> = [];
        const sha1 = removal?.ports.sha1;
        // RFC daa1988f Ч2 AC7 (review r0 (2)) — set when an offline download
        // replaced the watermark; the rollback puts the previous one back.
        let restoreWatermark: (() => Promise<void>) | undefined;
        const writtenBase = async (): Promise<Array<{ path: string; blobSha: string }>> =>
          (await Promise.allSettled(hashing)).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
        try {
          // Finer within-AS progress (#al-activitylog-progress) — the mount core
          // reports fetch → extract → materialize so a slow mount shows its
          // current phase beyond the single "Mounting X (N of M)" marker above.
          // RFC daa1988f Ч2 AC7 — offline: the stored revision chosen before
          // the card, written through the same guard as the download.
          const offlineChoice = offline?.choices.get(target.submodulePath);
          const writeGuard = {
            intoFreePathOnly: true,
            // Review round 2 — asked before the first write and before
            // every file: an abandoned run writes nothing more.
            shouldContinue: () => !abandoned(),
            // RFC daa1988f Ч2 (review r2 of PR-2) — the files go straight to
            // the mount path (Obsidian sees them as before) under this run's
            // marker: no sync reads the repository until the download is
            // complete; one that stops is moved aside by the next sweep.
            runId,
            onWriteStart: () => {
              startedWriting = true;
            },
            ...(sha1 !== undefined
              ? {
                  onFileWritten: (relPath: string, content: Uint8Array) => {
                    hashing.push(gitBlobSha(content, sha1).then((blobSha) => ({ path: relPath, blobSha })));
                  },
                }
              : {}),
          };
          await guarded(() =>
            offline !== null
              ? this.mountOfflineRevision(restMount, offline.source, offlineChoice, target.submodulePath, writeGuard, (restore) => {
                  restoreWatermark = restore;
                }).then(() => {
                  mountReturned = true;
                })
              : restMount.mount(
            target.gitUrl,
            target.submodulePath,
            target.ref,
            (step, progress) => {
              this.emitProgress({
                op: "mount",
                step,
                as: target.asUid,
                label: target.label,
                index: i + 1,
                total: toMaterialize.length,
                // Within-AS install progress (al-mount-observability) — carried
                // only on throttled `materialize` ticks for a large AssetSpace.
                fileProcessed: progress?.processed,
                fileTotal: progress?.total,
              });
            },
            writeGuard,
            ).then(() => {
              mountReturned = true;
            }),
          );
        } catch (mountErr) {
          if (startedWriting && !mountReturned) {
            failedDownload = {
              asUid: target.asUid,
              submodulePath: target.submodulePath,
              source: "pull",
              ...(sha1 !== undefined ? { written: await writtenBase() } : {}),
              ...(restoreWatermark !== undefined ? { restoreWatermark } : {}),
            };
          }
          throw mountErr;
        }
        mountedThisRun.push({
          asUid: target.asUid,
          submodulePath: target.submodulePath,
          source: "pull",
          ...(sha1 !== undefined ? { written: await writtenBase() } : {}),
          ...(restoreWatermark !== undefined ? { restoreWatermark } : {}),
        });
        await journalStep({
          phase: "phase2-materialized",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
      }
      // Every new AssetSpace is present — now safe to unmount the old set. A
      // failure HERE leaves a SUPERSET (target ∪ not-yet-removed) — never data
      // loss (the un-removed AssetSpaces were slated for removal anyway), and
      // re-running Apply reconciles. Mark the boundary so the catch can surface
      // the right actionable message.
      mountsComplete = true;
      // RFC daa1988f Ч2 (review r1 MEDIUM-3 of PR-2) — before the first
      // folder moves: the open editors of its files are saved and closed; a
      // save that fails stops the cleanup with nothing moved.
      const leaving = [...toDestroy, ...toPark].map((t) => t.submodulePath);
      const closeEditors = this.closeEditorsUnder;
      if (closeEditors !== undefined && leaving.length > 0) {
        const unsaved = await guarded(() => closeEditors(leaving));
        if (unsaved.length > 0) throw new EditorsNotSavedError(unsaved);
      }
      // Unmount removed AssetSpaces (rm folder + strip .gitmodules stanza).
      for (let i = 0; i < toDestroy.length; i++) {
        const target = toDestroy[i];
        this.emitProgress({
          op: "unmount",
          as: target.asUid,
          label: target.label,
          index: i + 1,
          total: toDestroy.length,
        });
        // RFC daa1988f Ч2 — checked again with no request right before the
        // removal (the confirm card and the earlier removals sat in between),
        // and the moved copy once more; the removal goes through
        // `.exocortex/removing/` (see RestAssetSpaceMount.unmount).
        const check = removal?.checks.get(target.submodulePath);
        const lastSyncedSha = await this.lastSyncedShaOf(removal?.ports ?? null, target.submodulePath);
        const outcome = await guarded(() =>
          restMount.unmount(target.submodulePath, {
            ...(removal !== null && check !== undefined
              ? { lossesOf: (dir: string) => removalFolderLosses(removal.ports, dir, check) }
              : {}),
            ...(lastSyncedSha !== undefined ? { lastSyncedSha } : {}),
            shouldContinue: () => !abandoned(),
          }),
        );
        if (outcome?.leftCopy) leftCopies.push(outcome.leftCopy);
        await journalStep({
          phase: "phase2-destroyed",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
      }
      // req `d4ccc901` — park the soft-edge departures. Deliberately NOT routed
      // through the destroy sequence above: a park is a local rename (≈23 ms, 0
      // bytes), and entering `cache → phase2-destroy-cached → rm -rf` would both
      // pay a full tarball copy for bytes that never leave the device AND write a
      // journal stage whose recovery restores FROM THAT CACHE — so a crash would
      // send recovery hunting an archive that was never written while the folder
      // sat safe under `.exocortex/parked/`. `phase2-parked` carries its own
      // recovery branch (rename back), which is why it is a separate stage.
      for (let i = 0; i < toPark.length; i++) {
        const target = toPark[i];
        this.emitProgress({
          op: "park",
          as: target.asUid,
          label: target.label,
          index: i + 1,
          total: toPark.length,
        });
        // Journal BEFORE the move, mirroring the git destroy path's F2 ordering
        // (`phase2-destroy-cached` precedes `rm -rf`). A crash in the opposite
        // ordering would not lose bytes — a park is a rename, the folder sits
        // intact under `.exocortex/parked/`, and the classifier probes DISK
        // (`isParkedOnDisk`), not the journal, so the next apply reconciles it.
        // What it would lose is ROLLBACK: `recoverIncompleteSwitch` restores the
        // pre-apply mount-state from `interrupted.parked`, so an unjournalled
        // park leaves that one AssetSpace parked while its siblings are restored
        // — a half-applied state, which is exactly what recovery promises not to
        // leave. The inverse window is benign and self-announcing: if the move
        // then fails, recovery's `unpark` finds nothing parked, throws, and the
        // catch journals the error (same trade the destroy path already makes).
        await journalStep({
          phase: "phase2-parked",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
        });
        await guarded(() => this.parkAssetSpace(target.submodulePath));
      }

      // Persist the applied profile as last-applied cache + clear in-progress,
      // and record the pre-apply profile as the undo target (RFC 0002 §3.10)
      // when this apply genuinely switched profile (old ≠ new).
      const persistState = localDataStore.snapshot();
      const priorActiveUid = persistState.activeProfileUid;
      await guarded(() => localDataStore.save({
        ...persistState,
        previousProfileUid: this.computeUndoTarget(
          priorActiveUid,
          targetProfileUid,
          persistState.previousProfileUid,
        ),
        activeProfileUid: targetProfileUid,
        _switchInProgress: false,
      }));
      // Announce the apply-tail reindex (#al-activitylog-progress) — previously
      // silent and the longest phase. The live N-of-M file counter during this
      // refresh comes from the indexer's own convertVault progress feed.
      this.emitProgress({ op: "reindex" });
      await guarded(() => this.rdfIndexer.refresh());

      const elapsedMs = this.now().getTime() - startedAt;
      await journalStep({
        phase: "apply-completed",
        targetUid: targetProfileUid,
        ts: this.now().toISOString(),
        elapsedMs,
      });
      // req `d4ccc901` — the parked count is appended ONLY when non-zero, so the
      // pre-existing message stays byte-identical on every apply that parks
      // nothing. An always-on ", 0 parked" would be noise on the common path and
      // would churn assertions that have nothing to do with this feature.
      const parkedSuffix =
        toPark.length > 0 ? `, ${toPark.length} parked` : "";
      await notifyStep(
        `Applied "${targetProfileLabel}": ${mountedThisRun.length} mounted, ${toDestroy.length} unmounted${parkedSuffix} (${elapsedMs}ms, REST).` +
          (leftCopies.length > 0
            ? ` These removed folders could not be deleted from .exocortex/removing/ and are deleted by the next switch: ${leftCopies.map((c) => `"${c}"`).join(", ")}.`
            : ""),
      );
    } catch (e) {
      // Review HIGH-2 — a run the watchdog gave up on, whose late failure (or
      // late success) arrives after a newer apply started: a rollback here
      // would undo the newer apply's mounts, and a journal/state write would
      // overwrite its record. Stop without touching anything.
      if (abandoned()) {
        // An abandoned run touches neither the disk, nor the journal, nor the
        // flag. A download it began keeps its marker under
        // `.exocortex/plugin-mounts/` (RFC daa1988f Ч2): no sync reads that
        // folder, and the next sweep moves it aside whole.
        throw e;
      }
      // #3548 + bug 48199d43 — a failure before every arrival is in place is
      // rolled back here, and only here (review MEDIUM-5): one call, whatever
      // threw. The rollback never masks the original error.
      if (!mountsComplete) {
        try {
          leftovers = await this.rollbackRestMounts(
            restMount,
            failedDownload === null ? mountedThisRun : [...mountedThisRun, failedDownload],
            targetProfileUid,
            guarded,
            removal?.ports ?? null,
            () => !abandoned(),
            runId,
          );
        } catch {
          // rollbackRestMounts journals best-effort and does not throw; this
          // guard keeps the original error even if that ever changes.
        }
      }
      try {
        await journalStep({
          phase: "apply-failed",
          targetUid: targetProfileUid,
          ts: this.now().toISOString(),
          error: this.redactError(String(e)),
        });
      } catch {
        // The original error takes precedence over a failing journal.
      }
      // #3548 — actionable user-facing failure message describing the
      // partial-applied state + recovery action. `mountsComplete` distinguishes
      // the two outcomes: pre-unmount failure → rolled back to the previous
      // profile (nothing lost); post-mount failure → superset left mounted.
      try {
        await notifyStep(this.restApplyFailureMessage(e, mountsComplete, targetProfileLabel, leftovers));
      } catch {
        // Abandoned in the meantime: the newer apply speaks for the vault.
      }
      // Clear in-progress so subsequent operations don't see stuck state.
      try {
        const s = localDataStore.snapshot();
        await guarded(() => localDataStore.save({
          activeProfileUid: s.activeProfileUid,
          _switchInProgress: false,
        }));
      } catch {
        // Swallow — original error takes precedence.
      }
      throw e;
    } finally {
      this.restRunsInFlight--;
      if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
      // Release only if still the active generation (code-review LOW) — see
      // runApplyMutation.
      if (this.applyGeneration === myGen) await this.lockMgr.releaseLock();
    }
  }

  /**
   * RFC daa1988f Ч2 (req 9000c1d8) — the core removal check for every folder
   * the switch would remove, before the confirm card and any change. Returns
   * the ports and the checks that allowed each removal (kept for the recheck
   * right before it), or `null` when the check is not wired.
   *
   * @throws RemovalRefusedError naming every folder that may not be removed.
   */
  private async checkRemovals(
    toDestroy: ReadonlyArray<{ asUid: string; submodulePath: string; label: string }>,
    infoBySubmodulePath: ReadonlyMap<string, AssetSpaceInfo>,
    offline: { source: OfflineSwitchSource | null } | null = null,
  ): Promise<RestApplyMutationContext["removal"]> {
    if (this.removalCheckPorts === undefined) return null;
    const wired = await this.removalCheckPorts();
    // RFC daa1988f Ч2 AC7 (requirement 41822a31) — offline: the stored
    // revisions prove files sync never sends; no remote tree is asked.
    const source = offline?.source ?? null;
    const base: RemovalCheckPorts =
      offline === null
        ? wired
        : {
            ...wired,
            storedManifests: source === null ? async () => [] : () => source.storedManifests(),
            remoteTrees: null,
          };
    const pending = (await (this.restMountFactory !== undefined ? await this.restMountFactory() : this.restMount)?.listRemovalCopies()) ?? [];
    const checks = new Map<string, RemovalCheck>();
    const refusals: string[] = [];
    for (let i = 0; i < toDestroy.length; i++) {
      const target = toDestroy[i];
      // Visible progress: on a large folder the read takes seconds (iPhone);
      // review r1 LOW-3 — a count of the files read every 250.
      const progress = { op: "check" as const, as: target.asUid, label: target.label, index: i + 1, total: toDestroy.length };
      this.emitProgress(progress);
      let read = 0;
      const ports: RemovalCheckPorts = {
        ...base,
        folder: {
          list: (dir) => base.folder.list(dir),
          readBytes: async (file) => {
            const bytes = await base.folder.readBytes(file);
            read++;
            if (read % 250 === 0) this.emitProgress({ ...progress, fileProcessed: read });
            return bytes;
          },
        },
      };
      // Review r1 LOW-4 of PR-2 — a git checkout (`.git` file or folder: an
      // old submodule mount) is never removed by a switch; moving its files
      // away would break the checkout.
      if (await this.app.vault.adapter.exists(`${target.submodulePath}/.git`).catch(() => false)) {
        const { owner, repo } = removalOwnerRepoOf(target.submodulePath);
        refusals.push(
          `remove-refused: ${owner}/${repo} — ${target.submodulePath} is a git checkout (it has .git); a profile switch does not remove git checkouts — remove it with git on the desktop (a submodule: git submodule deinit -f, then git rm), then repeat the switch`,
        );
        continue;
      }
      const git = infoBySubmodulePath.get(target.submodulePath)?.git ?? "";
      const host = sourceHostOf(git.replace(/\.git$/i, ""));
      if (host === null) {
        const { owner, repo } = removalOwnerRepoOf(target.submodulePath);
        refusals.push(
          `remove-refused: ${owner}/${repo} — its descriptor (${target.asUid}) names no source address whose host can be read, so no watermark can be matched to it; correct the address in the descriptor first`,
        );
        continue;
      }
      // Review r1 MEDIUM-4 of PR-2 — a pending copy of the repository is still
      // under `.exocortex/removing/` (the sweep could not move it back): which
      // of the two holds the work is the user's call, not the check's.
      const { owner: o, repo: r } = removalOwnerRepoOf(target.submodulePath);
      const pendingCopy = pending.find((c) => c.owner === o && c.repo === r);
      if (pendingCopy !== undefined) {
        refusals.push(
          `remove-refused: ${o}/${r} — an interrupted removal left ${pendingCopy.path}, which the sweep could not settle; move it back or delete it by hand (a sync of ${o}/${r} is refused while it exists)`,
        );
        continue;
      }
      // Review r1 MEDIUM-2 of PR-2 — the plugin has no store: a folder with no
      // watermark takes its base from the tree of its mount base's commit
      // (public repositories are read without a token).
      const { refusal, check } = await checkRemoval(
        ports,
        { folderName: target.submodulePath, host: host.toLowerCase() },
        { mountBaseTreeAsBase: true },
      );
      if (refusal !== null) refusals.push(formatRemovalRefusal(refusal, PLUGIN_REMOVAL_WORDING));
      else if (check !== null) checks.set(target.submodulePath, check);
    }
    if (refusals.length > 0) throw new RemovalRefusedError(refusals);
    return { ports: base, checks };
  }

  /**
   * RFC daa1988f Ч2 AC7 (requirement 41822a31) — the stored revision of every
   * folder "Apply profile offline" downloads, chosen before the confirm card:
   * a folder the store cannot serve — no store on this device, a vault outside
   * the store, a revision it does not hold, another audience, a tree that does
   * not match its manifest — refuses the whole switch before any change.
   */
  private async chooseOfflineRevisions(
    toMaterialize: ReadonlyArray<{ submodulePath: string; gitUrl: string; source: "pull" | "unpark" }>,
    source: OfflineSwitchSource | null,
  ): Promise<Map<string, OfflineChoice>> {
    const choices = new Map<string, OfflineChoice>();
    const pulls = toMaterialize.filter((t) => t.source === "pull");
    if (pulls.length === 0) return choices;
    const names = pulls.map((t) => {
      const { owner, repo } = removalOwnerRepoOf(t.submodulePath);
      return `${owner}/${repo}`;
    });
    if (source === null) {
      throw new OfflineSwitchRefusedError([
        `offline: this device has no store of revisions, so nothing can be downloaded without the network: ${names.join(", ")}`,
      ]);
    }
    const refusals: string[] = [];
    for (const t of pulls) {
      const { owner, repo } = removalOwnerRepoOf(t.submodulePath);
      const host = (sourceHostOf(t.gitUrl.replace(/\.git$/i, "")) ?? GITHUB_HOST).toLowerCase();
      try {
        choices.set(t.submodulePath, await source.choose({ host, owner, repo }));
      } catch (err) {
        if (!(err instanceof OfflineMountError)) throw err;
        refusals.push(err.message);
      }
    }
    if (refusals.length > 0) throw new OfflineSwitchRefusedError(refusals);
    return choices;
  }

  /**
   * RFC daa1988f Ч2 AC7 — what the confirm card says of an offline switch:
   * the stored revision of every download, and which removed folders the
   * store cannot bring back.
   */
  private async offlinePlanLines(
    offline: NonNullable<RestApplyMutationContext["offline"]>,
    toMaterialize: ReadonlyArray<{ asUid: string; submodulePath: string; label: string }>,
    toDestroy: ReadonlyArray<{ asUid: string; submodulePath: string; label: string; }>,
  ): Promise<Pick<ApplyPlan, "offlineRevisions" | "offlineUnrecoverable">> {
    const offlineRevisions: Array<NonNullable<ApplyPlan["offlineRevisions"]>[number]> = [];
    for (const t of toMaterialize) {
      const c = offline.choices.get(t.submodulePath);
      if (c === undefined) continue;
      offlineRevisions.push({
        asUid: t.asUid,
        asLabel: t.label,
        sha: c.sha,
        storedAt: c.storedAt,
        olderThanSync: c.watermarkSha !== null ? c.watermarkSha !== c.sha.toLowerCase() : c.chosenBy !== "mount-base",
      });
    }
    const offlineUnrecoverable: Array<NonNullable<ApplyPlan["offlineUnrecoverable"]>[number]> = [];
    for (const t of toDestroy) {
      const { owner, repo } = removalOwnerRepoOf(t.submodulePath);
      const held =
        offline.source !== null &&
        (await offline.source.hasComplete({ host: GITHUB_HOST, owner, repo }).catch(() => false));
      if (!held) offlineUnrecoverable.push({ asUid: t.asUid, asLabel: t.label });
    }
    return { offlineRevisions, offlineUnrecoverable };
  }

  /**
   * RFC daa1988f Ч2 AC7 (requirement 41822a31) — write the stored revision
   * `choice` into `submodulePath` through the guard of the download. When it
   * is not the revision the vault's watermark records, the watermark is
   * replaced by it after the last file and the mount base and before this
   * run's marker goes (the marker keeps every sync away until then), so the
   * next sync reads the folder against the revision it holds — as the CLI's
   * offline mount does. Not when a parked copy of the repository holds its
   * own base.
   */
  private async mountOfflineRevision(
    restMount: RestAssetSpaceMount,
    source: OfflineSwitchSource | null,
    choice: OfflineChoice | undefined,
    submodulePath: string,
    guard: Parameters<RestAssetSpaceMount["mountRevision"]>[4],
    onReplaced: (restore: () => Promise<void>) => void = () => undefined,
  ): Promise<void> {
    if (source === null || choice === undefined) {
      throw new Error(`offline: no stored revision was chosen for ${submodulePath} before the confirm card`);
    }
    const revision: { commitSha: string; treeId: string; files: MountFile[] } = await source.read(choice);
    await restMount.mountRevision(choice.owner, choice.repo, submodulePath, revision, {
      ...guard,
      afterBase: async () => {
        const repoKey = `${choice.owner}/${choice.repo}#${SYNC_BRANCH}`;
        // Read again, not taken from the plan: the store answers `null` for a
        // failed read too, and a folder left beside a record of another
        // revision makes the next sync send deletions and old versions.
        const previous = await source.watermarks.get(repoKey);
        if (previous === null) {
          if (choice.watermarkSha === null) {
            // Review r2 A6 — an absent record, not a file that fails to read.
            const problem = (await source.watermarkFileProblem?.()) ?? null;
            if (problem !== null) throw new Error(`offline: the watermark file of this vault ${problem}`);
            return; // the mount base is the base
          }
          throw new Error(`offline: the watermark of ${choice.owner}/${choice.repo} could not be read again`);
        }
        if (previous.host !== undefined && previous.host.toLowerCase() !== choice.host.toLowerCase()) return;
        if (previous.lastSyncedSha.toLowerCase() === choice.sha.toLowerCase()) return;
        if (await this.app.vault.adapter.exists(parkedPathFor(submodulePath))) {
          throw new Error(`offline: a parked copy of ${choice.owner}/${choice.repo} appeared during the switch`);
        }
        const record = await watermarkForMountedTree({
          sha: choice.sha,
          treeId: choice.treeId,
          files: revision.files.map((f) => ({ path: f.relPath, content: f.content })),
          previous,
          sha1: source.sha1,
        });
        // Review r0 (1) — the hashing above may take seconds: a run abandoned
        // meanwhile must not write over a newer run's watermark.
        if (guard?.shouldContinue !== undefined && !guard.shouldContinue()) {
          throw new MountAbortedError(submodulePath, revision.files.length);
        }
        await source.watermarks.set(repoKey, record);
        onReplaced(() => source.watermarks.set(repoKey, previous));
      },
    });
  }

  /**
   * RFC daa1988f Ч2 (review r1 LOW-5 of PR-2) — run `fn` under the switch lock
   * (the «Unmount AssetSpace» command): its copy under `.exocortex/removing/`
   * is then never taken by a sweep for an interrupted removal's leftover.
   *
   * @throws when a switch holds the lock.
   */
  async withSwitchLock<T>(purpose: string, fn: () => Promise<T>): Promise<T> {
    await this.ensureExocortexDir();
    if (!(await this.lockMgr.acquireLock(purpose))) {
      throw new Error("a profile switch is running; try again after it finishes");
    }
    try {
      return await fn();
    } finally {
      await this.lockMgr.releaseLock().catch(() => undefined);
    }
  }

  /**
   * RFC daa1988f Ч2 (review r1 HIGH-2 of PR-2) — why a pending copy may NOT be
   * moved back by the sweep, or `null` when it may: it is the only pending
   * copy of its repository, the record next to it is readable, and the
   * repository's watermark is still the one recorded at the move (a sync or a
   * new download since makes the copy older than the remote it would return
   * over).
   */
  private async returnable(
    copy: { path: string; owner: string; repo: string; state: string; record: { lastSyncedSha: string | null } | null },
    all: ReadonlyArray<{ owner: string; repo: string; state: string }>,
    ports: RemovalCheckPorts | null,
  ): Promise<string | null> {
    if (all.filter((c) => c.state === "pending" && c.owner === copy.owner && c.repo === copy.repo).length > 1) {
      return `there are several unchecked copies of ${copy.owner}/${copy.repo}`;
    }
    if (copy.record === null) return "no record of the repository's watermark at the move was found next to it";
    if (ports === null) return "the repository's watermark cannot be read now";
    const now = await ports.watermarks
      .get(`${copy.owner}/${copy.repo}#${SYNC_BRANCH}`)
      .then((w) => w?.lastSyncedSha ?? null)
      .catch(() => undefined);
    if (now === undefined) return "the repository's watermark cannot be read now";
    if (now !== copy.record.lastSyncedSha) {
      return `the repository was synced since the move (watermark ${copy.record.lastSyncedSha?.slice(0, 12) ?? "none"} then, ${now?.slice(0, 12) ?? "none"} now)`;
    }
    return null;
  }

  /**
   * What an unchecked removal copy holds that the repository's watermark does
   * not; `null` — it cannot be checked (no ports, no watermark, unreadable).
   */
  private async copyLosses(
    copy: { path: string; owner: string; repo: string },
    ports: RemovalCheckPorts | null,
  ): Promise<RemovalLoss[] | null> {
    if (ports === null) return null;
    try {
      const wm = await ports.watermarks.get(`${copy.owner}/${copy.repo}#${SYNC_BRANCH}`);
      if (wm === null) return null;
      return removalLossesOf(await hashRemovalFolder(ports.folder, ports.sha1, copy.path), {
        base: wm.files,
        fileMode: wm.spaceKind === "file",
        proven: [],
      });
    } catch {
      return null;
    }
  }

  /**
   * The repository's `lastSyncedSha` for the record next to a moved copy:
   * `null` — no watermark; `undefined` — unknown (no ports, unreadable).
   */
  private async lastSyncedShaOf(
    ports: RemovalCheckPorts | null,
    submodulePath: string,
  ): Promise<string | null | undefined> {
    if (ports === null) return undefined;
    const { owner, repo } = removalOwnerRepoOf(submodulePath);
    try {
      return (await ports.watermarks.get(`${owner}/${repo}#${SYNC_BRANCH}`))?.lastSyncedSha ?? null;
    } catch {
      return undefined;
    }
  }

  /**
   * Review r3 C2 (4) and r4 R4-1 of PR-2 — the plugin unloads: every run of
   * this manager is abandoned (a download still in flight writes nothing more),
   * and the manager plans, sweeps and resumes nothing after it.
   */
  abandonRuns(): void {
    this.disposed = true;
    this.applyGeneration++;
  }

  /**
   * RFC daa1988f Ч2 — settle what an interrupted removal left under
   * `.exocortex/removing/`, at plugin load and before every REST switch, under
   * the switch lock (busy ⇒ left for the next time):
   *
   *   - a checked copy (checked right before its removal) is deleted;
   *   - a pending copy (moved, not yet checked) is moved back onto its free
   *     mount path when it is the only copy of its repository and the watermark
   *     is the one recorded at the move; otherwise it is checked against the
   *     watermark — nothing unsent ⇒ deleted, anything unsent or no check ⇒
   *     moved to `.exocortex/kept/` (review r2 B4);
   *   - a download that stopped is moved to `.exocortex/kept/` whole; its
   *     marker stays only while a run of this instance may still write
   *     (`keepMarkers`, review r4 R4-2), so the sync of that repository is
   *     refused no longer than that;
   *   - a copy whose remover still runs (the CLI, on the desktop) is left alone.
   *
   * Every outcome is named in one notice. Never throws: a failure is named and
   * the rest goes on.
   */
  async sweepRemovalLeftovers(restMountArg?: RestAssetSpaceMount, keepMarkers = false): Promise<string[]> {
    const notes: string[] = [];
    try {
      const restMount =
        restMountArg ??
        (this.restMountFactory !== undefined ? await this.restMountFactory() : this.restMount);
      if (restMount === undefined) return notes;
      // The lock is taken only when there is something to look at: an empty
      // vault never waits for it (LOW r3 (c) of PR #4772, plugin side).
      const copies = await restMount.listRemovalCopies();
      const markers = await this.app.vault.adapter.exists(PLUGIN_MOUNTS_ROOT).catch(() => false);
      if (copies.length === 0 && !markers) {
        await restMount.pruneRemovingRoot().catch(() => undefined);
        return notes;
      }
      await this.ensureExocortexDir();
      this.assertLoaded();
      if (!(await this.lockMgr.acquireLock("sweep-removals"))) return notes;
      try {
        notes.push(...(await restMount.settleInterruptedDownloads(keepMarkers, this.assertLoaded)));
        const listed = await restMount.listRemovalCopies();
        const ports = listed.some((c) => c.state === "pending") && this.removalCheckPorts !== undefined
          ? await this.removalCheckPorts().catch(() => null)
          : null;
        for (const copy of listed) {
          if (removerAlive(copy.pid)) {
            notes.push(`${copy.path} belongs to a removal still running (process ${copy.pid}); it is left as it is`);
            continue;
          }
          const mountPath = `assetspaces/${copy.owner}/${copy.repo}`;
          this.assertLoaded();
          try {
            if (copy.state === "checked") {
              await restMount.deleteRemovalCopy(copy.path);
              notes.push(`removed the rest of an interrupted removal: ${copy.path}`);
            } else if (
              !(await this.app.vault.adapter.exists(mountPath)) &&
              (await this.returnable(copy, listed, ports)) === null
            ) {
              await restMount.restoreRemoval(mountPath, copy.path);
              notes.push(`an interrupted removal was undone: ${copy.path} was moved back to ${mountPath}`);
            } else {
              // Review r2 B4 of PR-2 — not moved back (the mount path is taken,
              // the watermark moved on, several copies, no record): checked
              // against the watermark now. Nothing unsent — deleted; anything
              // unsent, or no check possible — to `.exocortex/kept/`, named.
              // Either way the copy stops refusing the repository's sync.
              const why = (await this.app.vault.adapter.exists(mountPath))
                ? `${mountPath} is there again`
                : await this.returnable(copy, listed, ports);
              const losses = await this.copyLosses(copy, ports);
              if (losses !== null && losses.length === 0) {
                await restMount.deleteRemovalCopy(copy.path);
                notes.push(`an interrupted removal left ${copy.path} (${why}); it holds nothing that is not on the remote and was deleted`);
              } else {
                const kept = await restMount.keepCopyAside(copy.path);
                notes.push(
                  `an interrupted removal left ${copy.path} (${why}); it ${losses === null ? "could not be checked" : `holds ${losses.length} file(s) not on the remote`} and was moved to ${kept} — take what you need from there`,
                );
              }
            }
          } catch (err) {
            if (err instanceof ApplyAbandonedError) throw err;
            notes.push(
              `could not settle the rest of an interrupted removal ${copy.path} (${this.redactError(err instanceof Error ? err.message : String(err))}); it is left as it is`,
            );
          }
        }
        await restMount.pruneRemovingRoot().catch(() => undefined);
      } finally {
        await this.lockMgr.releaseLock().catch(() => undefined);
      }
    } catch (err) {
      // Review r4 R4-1 — the plugin unloaded: stop without a notice.
      if (err instanceof ApplyAbandonedError) return notes;
      notes.push(
        `could not read .exocortex/removing/ (${this.redactError(err instanceof Error ? err.message : String(err))})`,
      );
    }
    if (notes.length > 0) this.notify(`Exocortex: ${notes.join("; ")}.`);
    return notes;
  }

  /**
   * #3548 — classify an {@link UncommittedChangesGuard} failure: was git simply
   * UNAVAILABLE (the vault is not a git repo, or no `git` binary on PATH), in
   * which case "uncommitted relative to HEAD" is undefined and the REST apply
   * proceeds (the mount-before-unmount reorder is the guarantee)? Any OTHER
   * error is treated as indeterminate → fail loud (caller re-throws). The guard
   * surfaces git stderr inside the thrown message (`… — stderr: fatal: not a git
   * repository …`), and a missing binary surfaces as `spawn git ENOENT`.
   */
  private static isGitUnavailableError(e: unknown): boolean {
    const msg = e instanceof Error ? e.message : String(e);
    return /not a git repository|spawn git|git:? not found|command not found|ENOENT/i.test(
      msg,
    );
  }

  /**
   * bug 48199d43 — the failure notice of a REST apply: what was rolled back,
   * and every folder the rollback could not undo, named.
   */
  private restApplyFailureMessage(
    e: unknown,
    mountsComplete: boolean,
    targetProfileLabel: string,
    leftovers: RestRollbackLeftovers,
  ): string {
    const both =
      "Both were left as they are; resolve by hand — one of the two may hold work the other does not.";
    let head: string;
    if (mountsComplete && e instanceof RemovalChangedError) {
      // RFC daa1988f Ч2 — the recheck right before a removal (or of the moved
      // copy) found a file not on the remote: that folder stays, nothing after
      // it ran; folders removed before it were each checked right before.
      head =
        `Apply stopped during cleanup of "${targetProfileLabel}" — ${e.message}; ` +
        `push the edits first ("Exocortex: Sync"), then repeat the switch. The new AssetSpaces are mounted; nothing after this folder was removed.`;
    } else if (
      mountsComplete &&
      (e instanceof RemovalMoveError ||
        e instanceof RemovalPathReappearedError ||
        e instanceof RemovalMarkError ||
        e instanceof EditorsNotSavedError)
    ) {
      head = `Apply stopped during cleanup of "${targetProfileLabel}" — ${e.message}. The new AssetSpaces are mounted; nothing after this folder was removed.`;
    } else if (mountsComplete) {
      head =
        e instanceof ParkingConflictError && e.reason === "parked-copy-exists"
          ? `Apply failed during cleanup of "${targetProfileLabel}" — "${e.mountPath}" could not be parked: a parked copy already exists at "${e.parkedPath}". ${both}`
          : `Apply failed during cleanup of "${targetProfileLabel}" — the new AssetSpaces are mounted but the old set was not fully removed. ` +
            `No data was lost; re-run Apply to reconcile.`;
    } else if (e instanceof MountPathOccupiedError) {
      head =
        `Apply failed — "${e.submodulePath}" appeared on disk after the plan was made; it was not mounted over and not removed. ` +
        `The rest of the vault was rolled back to the previous profile. Move that folder aside and re-run Apply.`;
    } else if (e instanceof ParkingConflictError && e.reason === "mount-path-occupied") {
      head =
        `Apply failed — "${e.mountPath}" is occupied, so the parked copy at "${e.parkedPath}" could not come back. ${both} ` +
        `The rest of the vault was rolled back to the previous profile.`;
    } else if (e instanceof ParkingConflictError && e.reason === "nothing-parked") {
      head =
        `Apply failed — there is no parked copy at "${e.parkedPath}" to bring back to "${e.mountPath}"; nothing was moved. ` +
        `The rest of the vault was rolled back to the previous profile.`;
    } else if (/^store: |^offline: /.test(e instanceof Error ? e.message : "")) {
      // RFC daa1988f Ч2 AC7 (review r1 LOW) — the device store failed, not the network.
      head =
        `Apply failed — vault rolled back to the previous profile (no changes applied). ` +
        `The device store could not serve a folder; check it ("exocortex-cli store verify") and re-run Apply.`;
    } else {
      head =
        `Apply failed — vault rolled back to the previous profile (no changes applied). ` +
        `Check your connection / GitHub token and re-run Apply.`;
    }
    const quote = (paths: string[]): string => paths.map((path) => `"${path}"`).join(", ");
    return (
      head +
      (leftovers.notParked.length > 0
        ? ` These folders could not be moved back to .exocortex/parked/ and were left in place: ${quote(leftovers.notParked)}.`
        : "") +
      (leftovers.notRemoved.length > 0
        ? ` These folders could not be removed and hold part of a download: ${quote(leftovers.notRemoved)} — delete them before re-running Apply.`
        : "") +
      (leftovers.keptEdited.length > 0
        ? ` These folders were downloaded by this switch and a file in them changed after the download: ${leftovers.keptEdited
            .map(
              (k) =>
                `"${k.path}" (${k.losses.map((l) => `${l.path} (${l.kind})`).slice(0, 5).join(", ")}) — ${k.keptAt !== null ? `kept at "${k.keptAt}"` : "left on its mount path (the move aside failed): do not sync it until it is checked"}`,
            )
            .join("; ")}; take your edits from there.`
        : "") +
      (leftovers.leftCopies.length > 0
        ? ` These downloads left their mount path but could not be deleted from .exocortex/removing/; the next switch deletes them: ${quote(leftovers.leftCopies)}.`
        : "")
    );
  }

  /**
   * #3548 — roll back AssetSpaces mounted during a REST apply that then failed.
   * A downloaded one (`source: "pull"`) is unmounted: each
   * {@link RestAssetSpaceMount.unmount} is idempotent (strips the `.gitmodules`
   * stanza + removes the folder, no-op if absent), so this safely cleans up both
   * fully-mounted and partially-materialized AssetSpaces. An unparked one
   * (`source: "unpark"`, bug 48199d43) is moved back to `.exocortex/parked/` —
   * its bytes came from this device, not from this run. Since the to-destroy set
   * is never touched until ALL mounts succeed, this restores the EXACT pre-apply
   * mount-state. Best-effort: a failed rollback step is journalled but never
   * masks the original error. Returns the mount paths of unparked folders that
   * could not be moved back — they stay where they are and the caller names
   * them (leaving a freshly-pulled AssetSpace in place is a benign superset that
   * a re-run reconciles — never user data loss).
   */
  private async rollbackRestMounts(
    restMount: RestAssetSpaceMount,
    mounted: ReadonlyArray<RestMountedThisRun>,
    targetProfileUid: string,
    guarded: <T>(op: () => Promise<T>) => Promise<T>,
    ports: RemovalCheckPorts | null = null,
    shouldContinue: () => boolean = () => true,
    runId?: string,
  ): Promise<RestRollbackLeftovers> {
    const leftInPlace: string[] = [];
    const notRemoved: string[] = [];
    const keptEdited: Array<{ path: string; keptAt: string | null; losses: RemovalLoss[] }> = [];
    const leftCopies: string[] = [];
    const journal = async (entry: SwitchJournalEntry): Promise<void> => {
      try {
        await guarded(() => this.appendJournal(entry));
      } catch (err) {
        if (err instanceof ApplyAbandonedError) throw err;
        // Best-effort (review MEDIUM-5): a failing journal must neither stop
        // the rollback nor replace the original apply error.
      }
    };
    for (const target of mounted) {
      // bug 48199d43 — an unparked folder was not downloaded by this run: move
      // it back to parking (a rename, its bytes untouched). If the move fails it
      // stays on the mount path and is NAMED — never deleted, because the bytes
      // may hold edits that are not on the remote.
      if (target.source === "unpark") {
        // The journal write is outside the move's try: a folder that WAS moved
        // back must not be reported as left in place because the log failed.
        let moveBackError: unknown;
        try {
          await guarded(() => restMount.park(target.submodulePath));
        } catch (err) {
          if (err instanceof ApplyAbandonedError) throw err;
          moveBackError = err;
          // Review LOW-6 — a move that threw may still have moved: the folder
          // is "left in place" only if it is still on the mount path.
          if (await this.app.vault.adapter.exists(target.submodulePath).catch(() => true)) {
            leftInPlace.push(target.submodulePath);
          }
        }
        await journal({
          phase: "rest-rollback-parked",
          targetUid: targetProfileUid,
          as: target.asUid,
          ts: this.now().toISOString(),
          ...(moveBackError !== undefined ? { error: this.redactError(String(moveBackError)) } : {}),
        });
        continue;
      }
      let removeError: unknown;
      // RFC daa1988f Ч2 (review MEDIUM-3 of PR #4774) — a folder this run
      // downloaded is removed only while it holds exactly what the download
      // wrote: an edit made in it meanwhile (while a later AssetSpace was
      // downloading) keeps it, named. Every file counts (file-space rule), a
      // file that cannot be read or a link keeps it too.
      const written = target.written;
      try {
        const outcome = await guarded(() =>
          restMount.unmount(target.submodulePath, {
            neverReturn: true,
            ...(ports !== null && written !== undefined
              ? {
                  lossesOf: async (dir: string) =>
                    removalLossesOf(await hashRemovalFolder(ports.folder, ports.sha1, dir), {
                      base: written,
                      fileMode: true,
                      proven: written,
                    }),
                }
              : {}),
            shouldContinue,
          }),
        );
        if (outcome?.leftCopy) leftCopies.push(outcome.leftCopy);
        // RFC daa1988f Ч2 AC7 (review r0 (2)) — the folder is off its mount
        // path: an offline download's watermark goes back to the previous one.
        if (target.restoreWatermark !== undefined) await guarded(target.restoreWatermark);
        if (runId !== undefined) await restMount.dropMountMarker(target.submodulePath, runId);
      } catch (err) {
        if (err instanceof ApplyAbandonedError) throw err;
        removeError = err;
        if (err instanceof RemovalChangedError) {
          // Review r1 HIGH-1 of PR-2 — an edited download leaves the mount
          // path whole: it goes to `.exocortex/kept/`, which no sync, no sweep
          // and no later switch touches, and the path is named.
          let keptAt: string | null = null;
          try {
            keptAt = await guarded(() => restMount.keepAside(target.submodulePath, Date.now(), () => {
              if (!shouldContinue()) throw new ApplyAbandonedError();
            }));
          } catch (keepErr) {
            if (keepErr instanceof ApplyAbandonedError) throw keepErr;
          }
          keptEdited.push({ path: target.submodulePath, keptAt, losses: err.losses });
          if (keptAt !== null && target.restoreWatermark !== undefined) {
            await guarded(target.restoreWatermark).catch((e: unknown) => {
              if (e instanceof ApplyAbandonedError) throw e;
            });
          }
          if (keptAt !== null && runId !== undefined) await restMount.dropMountMarker(target.submodulePath, runId);
        } else if (await this.app.vault.adapter.exists(target.submodulePath).catch(() => true)) {
          // Review LOW-7 — part of a download stays on the mount path; a re-run
          // would take it for a mounted AssetSpace, so the message names it.
          notRemoved.push(target.submodulePath);
        }
      }
      await journal({
        phase: "rest-rollback-unmounted",
        targetUid: targetProfileUid,
        as: target.asUid,
        ts: this.now().toISOString(),
        ...(removeError !== undefined ? { error: this.redactError(String(removeError)) } : {}),
      });
    }
    return { notParked: leftInPlace, notRemoved, keptEdited, leftCopies };
  }

  /**
   * bug 195a42b2 (review rounds 3–4) — whether a markdown file of the vault has
   * no metadata-cache entry: a NEW file still queued for the parser (Obsidian
   * 1.15.1 creates an empty record for it and `getCache` is null until the
   * worker has parsed it), or — rarely — a file the worker fails on every time.
   * A parsed file always has an entry (with or without frontmatter); a changed
   * file keeps its previous entry until re-parsed. A precise signal exists only
   * in Obsidian's private API (`inProgressTaskCount` / `isCacheClean`).
   * Called only on the refusal branch of the resume (one scan of the file
   * list, stops at the first null). A failure counts as "still parsing" — the
   * safe side keeps the base handling.
   */
  private metadataCacheStillParsing(): boolean {
    try {
      return this.app.vault
        .getMarkdownFiles()
        .some((f) => this.app.metadataCache.getFileCache(f) === null);
    } catch {
      return true;
    }
  }

  private assertRestApplyWired(): {
    confirmGate: IConfirmGate;
    localDataStore: PluginLocalDataStore;
  } {
    if (
      (this.restMount === undefined && this.restMountFactory === undefined) ||
      this.confirmGate === undefined ||
      this.localDataStore === undefined
    ) {
      throw new Error(
        "applyProfileViaRest: dependencies not wired (restMount|restMountFactory, confirmGate, localDataStore required)",
      );
    }
    return {
      confirmGate: this.confirmGate,
      localDataStore: this.localDataStore,
    };
  }

  /**
   * Recovery worker — call from plugin onload when an interrupted switch may be
   * pending. Resolves an incomplete apply to a consistent state:
   *
   *   - **REST apply** (production path since #3567): re-run the idempotent REST
   *     apply to the target so the mount-delta is driven to completion (mount
   *     not-yet-materialised AssetSpaces + unmount leftover source AssetSpaces).
   *     The user already approved the apply before the reload, so the confirm
   *     gate is skipped. Runs on BOTH platforms (restMount is wired on both).
   *   - **Desktop-git apply**: restore destroyed-but-not-materialized
   *     AssetSpaces from the SwitchCacheLayer (the original Phase-3 behaviour).
   *
   * `activeProfileUid` is declared TARGET only AFTER the mount-state matches it
   * (the resume's success save), so a partial disk never reports as Applied
   * (#1d1bcde0 F2).
   *
   * @returns `restored` — AS UIDs restored from cache (git path); `resumed` —
   *   whether an interrupted REST apply was resumed; `resumedTo` — the resumed
   *   target profile UID (or null).
   */
  async recoverIncompleteSwitch(): Promise<{
    restored: ReadonlyArray<string>;
    resumed: boolean;
    resumedTo: string | null;
  }> {
    const localDataStore = this.localDataStore;
    if (localDataStore === undefined) {
      throw new Error("recoverIncompleteSwitch: localDataStore not wired");
    }

    // Nothing-to-recover guard (#3571). On a vault that has never run a profile
    // switch there is no journal on disk AND no persisted `_switchInProgress`
    // flag, so recovery has nothing to do. Return early — skipping the
    // side-effect `recovery-completed` journal write below, which on a fresh
    // vault (where `.exocortex/` does not exist yet) throws ENOENT because
    // `vault.adapter.write` never creates parent dirs. That throw used to
    // propagate to the caller's catch and surface a scary
    // "[ExocortexPlugin] apply recovery failed" Notice on first launch. A REAL
    // incomplete switch always left a journal (and/or set the in-progress
    // flag), so this guard never suppresses a genuine recovery — or its
    // failure toast.
    // Defensive: a rejecting `exists` (Obsidian's spec resolves false for
    // missing paths, but be safe) must NOT itself surface the toast we're
    // removing. On a throw, assume the journal might exist and fall through to
    // the dir-ensured recovery path below (idempotent, never ENOENTs). Mirrors
    // the try/catch wrapping in readJournalTail/appendJournal/ensureExocortexDir.
    let journalExists = true;
    try {
      journalExists = await this.app.vault.adapter.exists(this.journalPath);
    } catch {
      journalExists = true;
    }
    if (!journalExists && !localDataStore.isSwitchInProgress()) {
      return { restored: [], resumed: false, resumedTo: null };
    }

    const interrupted = await this.classifyInterruptedSwitch();

    // Extended nothing-to-recover guard (#7c9074ce). The #3571 guard above only
    // short-circuits a FRESH vault (journal absent). On an established vault the
    // journal always exists, so a CLEAN reload used to fall through to the
    // unconditional `recovery-completed` write below — appending a vacuous
    // terminal on EVERY onload (the live journal grew to 95 such records), which
    // (a) grows without bound and (b) masks real recovery events. Short-circuit
    // when there is no actual recovery work for THIS worker to do:
    //   - no REST apply to resume (`rest-apply` target + REST wired), and
    //   - no destroyed-but-not-materialized AssetSpace to restore from cache
    //     (the only git-path work — `kind: none`/`reindex` never destroys; and a
    //     `reindex` resume is a SEPARATE worker, never re-run here), and
    //   - no stuck `_switchInProgress` flag to clear.
    // A genuine interrupted switch always leaves the in-progress flag set (a
    // crash skips the flag-clearing finally) OR a destroyed-not-materialized AS
    // in the journal, so this never suppresses a real recovery — it only stops
    // the no-op terminal that a clean reload kept appending.
    const destroyedToRestore = [...interrupted.destroyed].filter(
      (uid) => !interrupted.materialized.has(uid),
    );
    const needsRestResume =
      interrupted.kind === "rest-apply" &&
      interrupted.targetUid !== null &&
      this.restWired();
    if (
      !needsRestResume &&
      destroyedToRestore.length === 0 &&
      !localDataStore.isSwitchInProgress()
    ) {
      return { restored: [], resumed: false, resumedTo: null };
    }

    // Defensive (mirrors the apply paths at ll. 477/908/1334): we are past the
    // guard, so a real recovery is in flight. A genuine incomplete switch left
    // the journal — `.exocortex/` exists — but if `_switchInProgress` was set
    // in the crash window before the first journal write, ensure the dir so the
    // `recovery-completed` write can't ENOENT and mask the real outcome.
    await this.ensureExocortexDir();

    // #1d1bcde0 (F1) — REST-aware resume. An interrupted REST apply is driven to
    // the target idempotently by re-running the REST apply (skip the confirm
    // gate — already approved pre-crash). applyProfileViaRest persists
    // `activeProfileUid=target` + clears the in-progress flag + writes its own
    // `apply-completed` ONLY after the mount-state matches the target, so a
    // partial disk is never reported as Applied.
    if (interrupted.kind === "rest-apply" && interrupted.targetUid !== null && this.restWired()) {
      await this.appendJournal({
        phase: "recovery-resuming",
        targetUid: interrupted.targetUid,
        ts: this.now().toISOString(),
      });
      // The crashed apply's persistent lock survives the reload (its heartbeat
      // froze at crash time). A reload WITHIN the staleness window (5 min) leaves
      // a not-yet-stale FOREIGN-pid lock, so the resume's own `acquireLock` would
      // falsely report "another switch in progress". Reclaim only a foreign /
      // stale lock — a live same-session apply (this pid, fresh) is left intact
      // so the resume can't stomp a concurrent user-triggered apply (it would
      // instead fail to acquire and defer to the next reload — strictly safe).
      this.assertLoaded();
      await this.lockMgr.reclaimIfForeignOrStale().catch(() => {});
      let mutationGateReached = false;
      try {
        await this.applyProfileViaRest(interrupted.targetUid, {
          skipConfirm: true,
          // RFC daa1988f Ч2 AC7 — an offline switch resumes from the store.
          ...(interrupted.offline === true ? { offline: true } : {}),
          onMutationGate: () => {
            mutationGateReached = true;
          },
        });
      } catch (e) {
        // Past the gate this run took the lock and wrote state: keep the base
        // handling (rethrow; the next reload retries).
        if (mutationGateReached || e instanceof ApplyAbandonedError) throw e;
        // Review rounds 2–4: the resume runs at onLayoutReady. Obsidian's
        // `metadataCache.initialized` is already true there, but files NEW
        // since the last session (an empty / evicted IndexedDB cache, a fresh
        // device, files created while Obsidian was closed) are still queued for
        // the parser — `getFileCache` is null for them (a changed file keeps
        // its previous entry until re-parsed). A profile or a descriptor among
        // them reads as missing and the refusal (TS-floor, a hard dependency)
        // may be an artefact of the cold cache: keep the base handling then, so
        // the next reload judges it on a parsed cache. Not for the non-GitHub
        // refusal (#4734): it closes at once, as in v17.53.1. A descriptor not
        // parsed yet cannot raise it (a missing closure member fails the hard
        // dependency check first), but a stale entry of a CHANGED descriptor
        // still can — that matches the base, so it is not held either. The
        // same stale-entry case can fake a TS-floor / hard-dependency refusal
        // the probe cannot see (it only sees null) — named in the PR body.
        // Review r1 MEDIUM-1 of PR-2 — nor for the removal refusal: it reads
        // the folders on disk, not the metadata cache, and holding it would
        // keep the flag that refuses the very sync it advises (probe Q5).
        if (
          !(e instanceof NonGitHubProfileError || e instanceof RemovalRefusedError) &&
          this.metadataCacheStillParsing()
        ) {
          throw e;
        }
        // req de7e45bc п. 9 (bug 1cdcf0a8) and bug 195a42b2 — the resume was
        // refused BEFORE the lock and any mutation (a non-GitHub member, the
        // TS-floor, a hard dependency left out, uncommitted edits, a guard that
        // could not tell, the REST mount factory), i.e. before the only code
        // that clears the in-progress flag. Left as it is, the flag would stay
        // set on every reload and ExoSync (D11 veto) would refuse silently.
        // Close the window instead: clear the flag, record the refusal, tell
        // the user.
        //
        // The flag is cleared UNDER the lock (review rounds 1–2): a live apply
        // of this session that the user started while the resume was planning
        // holds the lock and owns the flag — clearing it would lift the D11
        // veto under that apply's unmount. Every apply takes the lock before it
        // sets the flag, so the two are serialised; lock held ⇒ rethrow, the
        // flag stays (base behaviour).
        if (!(await this.lockMgr.acquireLock(`recovery-close-${interrupted.targetUid}`))) throw e;
        const reason = this.redactError(
          e instanceof Error && e.message.trim() !== "" ? e.message : String(e),
        );
        try {
          const snap = localDataStore.snapshot();
          await localDataStore.save({ ...snap, _switchInProgress: false });
          await this.appendJournal({
            phase: "recovery-completed",
            targetUid: interrupted.targetUid,
            ts: this.now().toISOString(),
            error: this.redactError(String(e)),
          });
        } finally {
          // Review round 3 (LOW): a failed release must not hide the notice;
          // a lock left behind goes stale on its own (5 min).
          await this.lockMgr.releaseLock().catch(() => undefined);
        }
        // Review round 2 of #4734 (L-b): the refusal's own text («no mount
        // changed») is true of the resume only — the crashed run may have left
        // the vault partly switched, and the same profile is refused again.
        this.notify(
          e instanceof NonGitHubProfileError
            ? `The interrupted profile switch was not resumed: it targets knowledge packs that are not on GitHub (${e.descriptors
                .map((d) => `${d.uid} — ${d.reason}`)
                .join("; ")}). The vault may be partly switched; apply a profile without these packs to finish.`
            : `The interrupted profile switch was not resumed: ${reason.replace(/[\s.]+$/, "")}. The vault may be partly switched; apply a profile to finish.`,
        );
        return { restored: [], resumed: false, resumedTo: null };
      }
      // Close the recovery window + reconcile the last-applied cache to the
      // resumed target. The mutation path of applyProfileViaRest already does
      // this (writes `apply-completed` + persists `activeProfileUid=target`),
      // but an EMPTY-delta resume (disk already matched the target at recovery
      // time) takes its reindex-only exit, which writes `completed` (NOT a
      // window-resetting terminal) and persists via the settings store only.
      // Writing `recovery-completed` here prevents re-resume churn on every
      // subsequent reload, and the explicit save guarantees `localDataStore`
      // reflects the target regardless of which internal branch ran.
      const resumedSnap = localDataStore.snapshot();
      await localDataStore.save({
        ...resumedSnap,
        activeProfileUid: interrupted.targetUid,
        _switchInProgress: false,
      });
      await this.appendJournal({
        phase: "recovery-completed",
        targetUid: interrupted.targetUid,
        ts: this.now().toISOString(),
      });
      return { restored: [], resumed: true, resumedTo: interrupted.targetUid };
    }

    // Desktop-git cache-restore path — requires the cache layer + vault root.
    // When these are absent (mobile / REST-only wiring) there is no git apply to
    // recover; the REST branch above already handled any production interruption.
    // Just clear the stuck flag so the system never wedges in `_switchInProgress`.
    const cacheLayer = this.cacheLayer;
    const vaultRootPath = this.vaultRootPath;
    if (cacheLayer === undefined || vaultRootPath === undefined) {
      const snapshot = localDataStore.snapshot();
      await localDataStore.save({
        activeProfileUid: snapshot.activeProfileUid,
        _switchInProgress: false,
      });
      await this.appendJournal({
        phase: "recovery-completed",
        targetUid: snapshot.activeProfileUid ?? "<none>",
        ts: this.now().toISOString(),
      });
      return { restored: [], resumed: false, resumedTo: null };
    }

    const destroyedAsUids = interrupted.destroyed;
    const materializedAsUids = interrupted.materialized;

    const restored: string[] = [];
    for (const asUid of destroyedAsUids) {
      if (materializedAsUids.has(asUid)) continue;
      try {
        // Restore destination = vaultRoot/assetspaces/<namespace>. Look up
        // the AssetSpace info to determine submodulePath. If ABox missing
        // (deleted concurrently), fall back to `assetspaces/<asUid>` as
        // a safe diagnostic location.
        const info = this.listAllAssetSpaceInfos().find((i) => i.uid === asUid);
        const target = info !== undefined
          ? vaultRootPath + "/" + info.folderName
          : vaultRootPath + "/assetspaces/" + asUid;
        await this.appendJournal({
          phase: "recovery-restoring",
          targetUid: asUid,
          as: asUid,
          ts: this.now().toISOString(),
        });
        await cacheLayer.restore(asUid, target);
        restored.push(asUid);
      } catch (err) {
        await this.appendJournal({
          phase: "recovery-restoring",
          targetUid: asUid,
          as: asUid,
          ts: this.now().toISOString(),
          error: this.redactError(String(err)),
        });
      }
    }

    // req `d4ccc901` — undo interrupted PARKS by renaming back, symmetric to the
    // cache-restore above and for the same reason: an apply that never completed
    // should leave the user on the pre-apply mount-state, not half-way.
    //
    // ⛔ This is a SEPARATE loop, not an extension of `destroyedAsUids`. Parking
    // writes no `SwitchCacheLayer` archive, so routing a parked AssetSpace
    // through `cacheLayer.restore()` would miss and report it unrecoverable
    // while its bytes sit intact under `.exocortex/parked/`. The repair for a
    // move is a move.
    //
    // No intersect with `materialized` is needed (unlike the destroy loop): park
    // and unpark are mutually exclusive transitions for one AssetSpace within
    // one apply, and a same-apply reversal already removed it from the set.
    const unparked: string[] = [];
    for (const asUid of interrupted.parked) {
      const info = this.listAllAssetSpaceInfos().find((i) => i.uid === asUid);
      // Without a descriptor we cannot derive the mount path — and unlike the
      // destroy loop there is no safe diagnostic fallback, because renaming onto
      // a guessed path could clobber an unrelated folder. Leave it parked: the
      // bytes are intact and a later apply with the descriptor present will
      // reconcile it.
      if (info === undefined) continue;
      try {
        await this.appendJournal({
          phase: "phase2-unparked",
          targetUid: asUid,
          as: asUid,
          ts: this.now().toISOString(),
        });
        await this.unparkAssetSpace(info.folderName);
        unparked.push(asUid);
      } catch (err) {
        await this.appendJournal({
          phase: "phase2-unparked",
          targetUid: asUid,
          as: asUid,
          ts: this.now().toISOString(),
          error: this.redactError(String(err)),
        });
      }
    }

    // Clear stuck _switchInProgress flag.
    const snapshot = localDataStore.snapshot();
    await localDataStore.save({
      activeProfileUid: snapshot.activeProfileUid,
      _switchInProgress: false,
    });
    await this.appendJournal({
      phase: "recovery-completed",
      targetUid: snapshot.activeProfileUid ?? "<none>",
      ts: this.now().toISOString(),
    });
    if (restored.length > 0) {
      this.notify(`Recovered ${restored.length} AssetSpace(s) from cache after interrupted switch`);
    }
    if (unparked.length > 0) {
      this.notify(`Restored ${unparked.length} parked AssetSpace(s) after interrupted switch`);
    }
    return { restored, resumed: false, resumedTo: null };
  }

  /**
   * req `d4ccc901` — park/unpark helpers routed through the ONE implementation
   * ({@link RestAssetSpaceMount}), which owns both the vault adapter and the
   * `.gitmodules` writer. Both apply paths and crash recovery call these, so
   * there is a single place where "move aside" is defined.
   *
   * Returns `false` when no REST mount is reachable — the caller must then not
   * have PLANNED a park in the first place (see `canPark` in the classifier
   * input): planning a park and executing a destroy would make the approval card
   * describe an operation the user did not get.
   *
   * ⛔ Resolves the FACTORY when the eager field is absent, for the same reason
   * `canPark` uses {@link restWired}: production wires only the factory, so an
   * eager-field-only read would return `false` on the live path.
   */
  private async resolveRestMount(): Promise<RestAssetSpaceMount | undefined> {
    if (this.restMount !== undefined) return this.restMount;
    if (this.restMountFactory === undefined) return undefined;
    return await this.restMountFactory();
  }

  private async parkAssetSpace(submodulePath: string): Promise<boolean> {
    const mount = await this.resolveRestMount();
    if (mount === undefined) return false;
    await mount.park(submodulePath);
    return true;
  }

  private async unparkAssetSpace(submodulePath: string): Promise<boolean> {
    const mount = await this.resolveRestMount();
    if (mount === undefined) return false;
    await mount.unpark(submodulePath);
    return true;
  }

  /**
   * Whether this manager can park at all (a REST mount is reachable).
   *
   * ⛔ Must be {@link restWired}, NOT `this.restMount !== undefined`. Production
   * wires only `restMountFactory` (ExocortexPlugin passes a lazy closure so a PAT
   * set after onload is honoured without a reload); `this.restMount` is
   * `undefined` there and the real mount is resolved from the factory inside
   * `applyProfileViaRest`. Reading the eager field would answer "cannot park" on
   * the ONE path that actually runs — parking would plan zero parks forever,
   * while every test that wires `restMount` directly stayed green. Same predicate
   * as the delegation branch in `applyProfile`, deliberately.
   */
  private canPark(): boolean {
    return this.restWired();
  }

  /**
   * req `d4ccc901` — is a parked copy of this mount folder on disk?
   *
   * Wraps {@link parkedPathFor}, which THROWS on a malformed mount folder. That
   * throw is right at the mutation site (moving a directory to an
   * attacker-chosen path must fail loud), and wrong here: this runs while
   * BUILDING a plan, across every descriptor in the vault, so one malformed
   * folder would take down the whole apply — including the descriptors that are
   * fine. Answering `false` degrades that AssetSpace to `absent`, i.e. exactly
   * the pre-existing two-state behaviour, which is the safe direction.
   */
  private async isParkedOnDisk(folderName: string): Promise<boolean> {
    let parkedPath: string;
    try {
      parkedPath = parkedPathFor(folderName);
    } catch {
      return false;
    }
    return await this.app.vault.adapter.exists(parkedPath);
  }

  /**
   * Cross-device divergence reconcile — call from plugin onload.
   *
   * Detection: parse `.gitmodules` to get currently-materialized AS folders,
   * compare to effective set derived from local `activeProfileUid`. Mismatch
   * → call confirmGate (reusing IConfirmGate plan shape) to get user OK
   * before reconciling via applyProfile.
   *
   * Returns `null` if no divergence detected. Otherwise returns the action
   * taken: `"reconciled"` if user approved, `"declined"` if user declined.
   */
  async reconcileToLocal(): Promise<{
    outcome: "no-divergence" | "reconciled" | "declined" | "no-active-profile";
  }> {
    const localDataStore = this.localDataStore;
    const gitOps = this.gitOps;
    if (localDataStore === undefined || gitOps === undefined) {
      throw new Error("reconcileToLocal: apply dependencies not wired");
    }
    const activeProfileUid = localDataStore.getActiveProfileUid();
    if (activeProfileUid === null) {
      return { outcome: "no-active-profile" };
    }
    // Compute expected AS set for activeProfileUid.
    const declared = await this.resolveEffectiveSet(activeProfileUid);
    const folderToAsUid = await this.scanFolderToAsUid();
    const expectedAsUids = new Set<string>();
    const folderMapValues = new Set(folderToAsUid.values());
    // `_includes` are AssetSpace UIDs (RFC 01a83de8 Phase 2) → resolve directly
    // against the folder map. The TS-floor ontology URIs added by
    // resolveEffectiveSet are not AS UIDs; the AS-level floor is re-injected
    // AFTER materializedAsUids is computed (see addReconciledFloor below — issue
    // #3558: the floor must be resolved against the UIDs actually mounted). The
    // former Ontology→AS translation (containsOntology) is dead — removed in
    // Phase 3 T3b-cleanup.
    for (const uid of declared) {
      if (folderMapValues.has(uid)) {
        expectedAsUids.add(uid);
      }
    }

    // Materialized AS UIDs: ALL AssetSpace descriptor folders ∩
    // working-tree-on-disk — IDENTICAL to the apply paths
    // (`applyProfile` / `applyProfileViaRest`, which key materialization on
    // `allInfos.map(i => i.folderName)`). #D2 (GUI-BDD-CI Ф3, node c470f71d):
    // the prior `.gitmodules`-only scan (`gitOps.readGitmodulesPaths()`)
    // UNDER-reported materialization — a folder present on disk but absent from
    // `.gitmodules` (desktop git-free REST mount whose `.gitmodules` is written
    // via `vault.adapter`, or any unreadable/empty `.gitmodules`) was invisible
    // to the reconcile preview yet still torn down by the subsequent
    // `applyProfile`. The preview showed «Assetspaces to remove: (none)» while
    // the apply unmounted a personal AssetSpace (privacy-boundary surprise). The
    // on-disk descriptor-folder scan is the authoritative materialization signal
    // both the preview and the actual apply MUST share so their removal-deltas
    // agree. The `.gitmodules`-persists-post-destroy intersection (Phase 6
    // Vision Lock #9) still holds — `derivePhysicallyMaterializedAsUids` ANDs
    // each path with `vault.adapter.exists`, so a destroyed-but-stanza-preserved
    // entry whose folder is gone is still correctly excluded.
    const allInfos = this.listAllAssetSpaceInfos();
    const infoByPath = new Map<string, AssetSpaceInfo>();
    for (const info of allInfos) infoByPath.set(info.folderName, info);
    const materializedAsUids = await this.derivePhysicallyMaterializedAsUids(
      allInfos.map((i) => i.folderName),
      infoByPath,
    );

    // EKA Alpha (issue #3511) — match the apply paths: expand the expected set
    // by the `exo__AssetSpace_dependsOn` closure and keep the catalog mounted,
    // so transitive deps that applyProfile legitimately materialises don't show
    // up as `extra` and trigger a spurious divergence prompt.
    const dependsOnMap = new Map<string, string[]>();
    for (const info of allInfos) {
      if (info.dependsOn !== undefined && info.dependsOn.length > 0) {
        dependsOnMap.set(info.uid, info.dependsOn);
      }
    }
    for (const uid of transitiveDependsOnClosure(expectedAsUids, dependsOnMap)) {
      expectedAsUids.add(uid);
    }
    this.keepMaterializedCatalog(expectedAsUids, allInfos, materializedAsUids);

    // Floor reconcile (issue #3558): the plugin-UI floor ({exo}) is anchored by a
    // hardcoded legacy AssetSpace UID, but an EKA central-registry vault mounts
    // $exo under a DIFFERENT descriptor UID (same fork-safe namespace "exo").
    // Represent the floor by the UID actually materialized for its namespace so a
    // floor mounted under a registry UID is neither reported "missing" (the
    // perpetual false-positive «materialize exo» modal on every reload) nor torn
    // down as "extra" — falling back to the legacy anchor only when genuinely
    // absent (so a truly-missing floor still triggers reconcile).
    const namespaceByUid = new Map<string, string>();
    for (const info of allInfos) namespaceByUid.set(info.uid, info.namespace);
    ProfileApplyManager.addReconciledFloor(
      expectedAsUids,
      materializedAsUids,
      namespaceByUid,
    );

    // Diff.
    const missing = Array.from(expectedAsUids).filter((u) => !materializedAsUids.has(u));
    const extra = Array.from(materializedAsUids).filter((u) => !expectedAsUids.has(u));
    if (missing.length === 0 && extra.length === 0) {
      return { outcome: "no-divergence" };
    }

    // Surface modal — reuse ApplyPlan shape so ModalConfirmGate renders.
    const reconcilePlan = await this.buildReconcilePlan(
      activeProfileUid,
      missing,
      extra,
      allInfos,
    );
    const approved = this.confirmGate !== undefined
      ? await this.confirmGate.confirmApply(reconcilePlan)
      : true; // No gate wired (tests / headless) — proceed.
    if (!approved) return { outcome: "declined" };
    await this.applyProfile(activeProfileUid);
    return { outcome: "reconciled" };
  }

  /**
   * Build a ApplyPlan describing the reconcile operation — vault has
   * extra AS that local profile doesn't include OR missing AS that local
   * profile expects. Used for the confirm modal in `reconcileToLocal`.
   */
  private async buildReconcilePlan(
    activeProfileUid: string,
    missing: ReadonlyArray<string>,
    extra: ReadonlyArray<string>,
    allInfos: ReadonlyArray<AssetSpaceInfo>,
  ): Promise<ApplyPlan> {
    const targetLabel = await this.profileLabel(activeProfileUid);
    const infoByUid = new Map<string, AssetSpaceInfo>();
    for (const i of allInfos) infoByUid.set(i.uid, i);
    const filesToDestroy = new Map<string, string[]>();
    const tornDown: Array<{ asUid: string; asLabel: string; fileCount: number }> = [];
    for (const uid of extra) {
      const info = infoByUid.get(uid);
      const submodulePath = info?.folderName ?? `assetspaces/${uid}`;
      const files = await this.enumerateFilesUnder(submodulePath);
      filesToDestroy.set(uid, files);
      tornDown.push({
        asUid: uid,
        asLabel: info?.namespace ?? uid.slice(0, 8),
        fileCount: files.length,
      });
    }
    const materialized = missing.map((uid) => ({
      asUid: uid,
      asLabel: infoByUid.get(uid)?.namespace ?? uid.slice(0, 8),
    }));
    // req `d4ccc901` — the DELETION half of AC2 needs no branch here and is not
    // one: `extra` is derived from `materializedAsUids`, which is mount-folder
    // existence on disk, so a parked AssetSpace (folder moved under
    // `.exocortex/parked/`) is not materialized, cannot appear in `extra`, and
    // therefore never has a deletion computed for it. Structural, not a special
    // case — which is why nothing above needed changing.
    //
    // The ARRIVAL half does need marking. A parked AssetSpace the active profile
    // still expects DOES land in `missing`, and reconcile's whole job is to warn
    // the user before it acts. Announcing it under "materialize" alone would tell
    // a user on a metered connection to expect a download for what is a local
    // rename — the plan describing a mechanism it doesn't use.
    const unparked: Array<{ asUid: string; asLabel: string }> = [];
    for (const uid of missing) {
      const info = infoByUid.get(uid);
      if (info === undefined) continue;
      if (await this.isParkedOnDisk(info.folderName)) {
        unparked.push({ asUid: uid, asLabel: info.namespace || uid.slice(0, 8) });
      }
    }
    return {
      targetProfileUid: activeProfileUid,
      targetProfileLabel: `${targetLabel} (cross-device reconcile)`,
      sourceProfileUid: null,
      sourceProfileLabel: "<diverged remote>",
      filesToDestroy,
      assetSpacesBeingTornDown: tornDown,
      assetSpacesBeingMaterialized: materialized,
      // Reconcile itself never parks — it only ever adds back what the active
      // profile expects — so the park list is empty by construction, not stubbed.
      assetSpacesBeingParked: [],
      assetSpacesBeingUnparked: unparked,
    };
  }

  // === Apply helpers ===

  private assertApplyDepsWired(): ResolvedApplyDeps {
    if (
      this.assetSpaceManager === undefined ||
      this.cacheLayer === undefined ||
      this.gitOps === undefined ||
      this.uncommittedGuard === undefined ||
      this.confirmGate === undefined ||
      this.localDataStore === undefined ||
      this.vaultRootPath === undefined
    ) {
      throw new Error(
        "applyProfile: dependencies not wired (assetSpaceManager, cacheLayer, gitOps, uncommittedGuard, confirmGate, localDataStore, vaultRootPath required)",
      );
    }
    return {
      assetSpaceManager: this.assetSpaceManager,
      cacheLayer: this.cacheLayer,
      gitOps: this.gitOps,
      uncommittedGuard: this.uncommittedGuard,
      confirmGate: this.confirmGate,
      localDataStore: this.localDataStore,
      vaultRootPath: this.vaultRootPath,
    };
  }

  private assertTsFloor(
    declaredAsUids: ReadonlySet<string>,
    declaredNamespaces: ReadonlySet<string>,
  ): void {
    // EV8 — delegate to the single named guard in `exocortex`. The plugin
    // enforces the **plugin-UI floor** (= the SDK floor `{exo}`, #3440) so UI
    // commands never self-brick. Issue #3511 (EKA Alpha): the floor is matched
    // by legacy UID OR `exo__AssetSpace_namespace`, so a central-registry vault
    // whose $exo descriptor has a different UID (namespace "exo") still passes.
    assertTsFloorReconciled(declaredAsUids, declaredNamespaces, PLUGIN_UI_FLOOR);
  }

  /**
   * Add the plugin-UI TS-floor to a diff `target` set, reconciled by namespace
   * (issue #3558) — the AS-level analogue of {@link assertTsFloorReconciled}.
   *
   * The floor ({exo}) is anchored by a hardcoded legacy AssetSpace UID
   * ({@link TS_FLOOR_AS_UID_EXO}), but an EKA central-registry vault mints a
   * DISTINCT descriptor UID for the same `$exo` AssetSpace (same
   * `exo__AssetSpace_namespace: "exo"`, different `exo__Asset_uid`). Injecting
   * the raw anchor into an apply/reconcile diff makes a floor mounted under the
   * registry UID look "missing"/"to-materialize" (or its registry twin look
   * "extra"/"to-destroy") — the perpetual false-positive reconcile modal.
   *
   * For each floor identity, adds to `target`:
   *   - its hardcoded UID, when that UID is itself `present` (legacy
   *     self-describing vault — the anchor descriptor IS the one mounted/declared);
   *   - else the `present` UID whose namespace matches the floor (the registry
   *     twin actually mounted/declared for that namespace);
   *   - else the hardcoded UID (the floor is genuinely absent — keep the legacy
   *     anchor so a truly-missing floor still surfaces in the diff).
   *
   * `present` are the UIDs that exist in the relevant world (materialized AS for
   * reconcile, declared closure for apply); `namespaceByUid` maps every scanned
   * AssetSpace UID to its `exo__AssetSpace_namespace`.
   */
  private static addReconciledFloor(
    target: Set<string>,
    present: ReadonlySet<string>,
    namespaceByUid: ReadonlyMap<string, string>,
  ): void {
    const presentUidByNamespace = new Map<string, string>();
    for (const uid of present) {
      const ns = namespaceByUid.get(uid);
      if (ns !== undefined && ns.length > 0 && !presentUidByNamespace.has(ns)) {
        presentUidByNamespace.set(ns, uid);
      }
    }
    for (const f of PLUGIN_UI_FLOOR) {
      if (present.has(f.uid)) {
        target.add(f.uid);
      } else {
        target.add(presentUidByNamespace.get(f.namespace) ?? f.uid);
      }
    }
  }

  /**
   * Resolve the target profile's declared AssetSpace set, expanded by its
   * transitive `exo__AssetSpace_dependsOn` closure (EKA Alpha D18, issue #3511),
   * intersected with the known (scanned) AssetSpaces. Asserts the R24 TS-floor
   * (reconciled UID-or-namespace) then returns the effective set (declared ∪
   * TS-floor) for the mount-state diff. Shared by the desktop + REST apply paths
   * to keep the resolution logic identical (parity invariant).
   */
  /**
   * issue #3956 — the inputs a dependsOn-closure completeness check needs: the
   * scanned AssetSpace catalogue (`dependsOn` edges) + the UIDs currently
   * materialized on disk (their folder exists). Cross-platform (folder presence,
   * not `.gitmodules`). Exposed so the plugin's `Add AssetSpace by URL` command
   * can detect an incomplete mount-closure at add time (the exact subset-add gap
   * that left the alpha tester's homoiconic commands silently dead).
   */
  public async getClosureCheckInputs(): Promise<{
    infos: AssetSpaceInfo[];
    materializedUids: Set<string>;
  }> {
    const infos = this.listAllAssetSpaceInfos();
    const materializedUids = new Set<string>();
    for (const info of infos) {
      if (await this.app.vault.adapter.exists(info.folderName)) {
        materializedUids.add(info.uid);
      }
    }
    return { infos, materializedUids };
  }

  /**
   * req 6171f443 — the inputs an index-cost preview needs: the scanned
   * AssetSpace catalogue (`dependsOn` edges) + a per-AssetSpace file count for
   * every AssetSpace currently materialized on disk.
   *
   * The counts are **runtime-derived** from `vault.adapter` (exactly like
   * `exo__AssetSpace_materialized`) and never persisted to frontmatter, so a
   * manual `rm`/`cp` of an assetspaces directory cannot create stale state.
   * Counting uses only `vault.adapter.exists` + `vault.adapter.list` — the same
   * walk `applyProfile` already relies on — so it works unchanged on iOS where
   * `node:fs` does not exist (Desktop↔Mobile parity invariant).
   *
   * A non-materialized AssetSpace is simply ABSENT from the map: its files
   * cannot be walked, so its cost is unknown rather than zero. Callers surface
   * that as an explicit lower bound instead of silently under-reporting.
   *
   * Cached for the plugin session (the walk is the vault-wide one) and
   * invalidated by {@link invalidateIndexCostCache} after a mount changes.
   */
  public async getIndexCostInputs(): Promise<{
    infos: AssetSpaceInfo[];
    fileCountByUid: Map<string, number>;
  }> {
    const infos = this.listAllAssetSpaceInfos();
    if (this.indexCostCache !== null) {
      return { infos, fileCountByUid: this.indexCostCache };
    }
    const fileCountByUid = new Map<string, number>();
    for (const info of infos) {
      if (!(await this.app.vault.adapter.exists(info.folderName))) continue;
      const files = await this.enumerateFilesUnder(info.folderName);
      fileCountByUid.set(info.uid, files.length);
    }
    this.indexCostCache = fileCountByUid;
    return { infos, fileCountByUid };
  }

  /**
   * req 6171f443 — drop the memoized per-AssetSpace file counts so the next
   * preview re-walks. Called after any mount-state mutation (apply / unmount),
   * whose whole purpose is to change what those counts measure.
   */
  public invalidateIndexCostCache(): void {
    this.indexCostCache = null;
  }

  /**
   * issue #3956 — belt-and-suspenders: after an apply materializes, WARN (via
   * `notify`) for any `exo__AssetSpace_dependsOn`-closure member of `roots` left
   * unmaterialized (`materializedUids` is the set apply intended to mount — a
   * closure member with no scanned descriptor is silently dropped by
   * {@link resolveDeclaredAndEffective} and can never be materialized). Non-fatal
   * + best-effort: never changes the apply outcome. NO warning when the closure
   * is complete (no false-positive).
   */
  private emitClosureGapWarning(
    roots: Iterable<string>,
    allInfos: ReadonlyArray<AssetSpaceInfo>,
    materializedUids: ReadonlySet<string>,
    contextLabel: string,
  ): void {
    try {
      const missing = detectUnmountedClosureMembers(
        roots,
        allInfos,
        materializedUids,
      );
      const warning = formatClosureGapWarning(missing, contextLabel);
      if (warning !== null) this.notify(warning);
    } catch {
      // Best-effort diagnostic — never let a closure-gap check fail the apply.
    }
  }

  private async resolveDeclaredAndEffective(
    targetProfileUid: string,
    allInfos: ReadonlyArray<AssetSpaceInfo>,
  ): Promise<{
    declaredAsUids: Set<string>;
    declaredNamespaces: Set<string>;
    effectiveAsUids: Set<string>;
  }> {
    const declaredRoots = await this.computeDerivedSet(targetProfileUid);
    const dependsOnMap = new Map<string, string[]>();
    const folderMapValues = new Set<string>();
    const infoByUid = new Map<string, AssetSpaceInfo>();
    for (const info of allInfos) {
      folderMapValues.add(info.uid);
      infoByUid.set(info.uid, info);
      if (info.dependsOn !== undefined && info.dependsOn.length > 0) {
        dependsOnMap.set(info.uid, info.dependsOn);
      }
    }
    // RFC 01a83de8 Phase 2 — `_includes` are AssetSpace UIDs that resolve
    // directly against the folder map; EKA D18 expands them by the dependsOn
    // closure (leaf-only profiles resolve to their full dependency set).
    const declaredOntologySet = transitiveDependsOnClosure(
      declaredRoots,
      dependsOnMap,
    );
    const declaredAsUids = new Set<string>();
    const declaredNamespaces = new Set<string>();
    for (const uid of declaredOntologySet) {
      if (folderMapValues.has(uid)) {
        declaredAsUids.add(uid);
        const ns = infoByUid.get(uid)?.namespace;
        if (ns !== undefined && ns.length > 0) declaredNamespaces.add(ns);
      }
    }
    // R24 — assert BEFORE any mutation. Use the declared (closure) set so the
    // floor URIs that resolveEffectiveSet would inject don't mask a profile
    // that legitimately omits a floor AS — R24 must see the user's explicit
    // intent. Apply is destructive, so we require explicit intent.
    this.assertTsFloor(declaredAsUids, declaredNamespaces);
    const effectiveAsUids = new Set(declaredAsUids);
    // Floor reconcile (issue #3558) — represent the floor by the declared
    // registry UID for its namespace instead of always injecting the hardcoded
    // legacy anchor. On an EKA central-registry vault the $exo descriptor UID
    // differs from the anchor (namespace "exo" stays fork-safe), so injecting the
    // raw anchor would add a second, never-mounted floor UID to the effective set
    // and apply would try to re-materialize the already-mounted floor (duplicate
    // mount). assertTsFloor above guarantees the floor IS declared (UID OR
    // namespace), so this only normalises which UID represents it.
    const namespaceByUid = new Map<string, string>();
    for (const info of allInfos) namespaceByUid.set(info.uid, info.namespace);
    ProfileApplyManager.addReconciledFloor(
      effectiveAsUids,
      declaredAsUids,
      namespaceByUid,
    );
    // req 18ecf16f — REFUSE before any mutation when the effective set omits a
    // HARD-edge closure member (a class / command-definition provider). Runs
    // AFTER the floor reconcile so it judges the set apply will actually mount,
    // and beside assertTsFloor so both pre-mutation invariants live at one gate.
    // The closure is passed in (not recomputed) so the gate and the apply can
    // never disagree; a closure member with no scanned descriptor is exactly the
    // silent-drop path `declaredAsUids` filters out above, and counts as hard.
    assertHardDependenciesSatisfied(
      declaredOntologySet,
      effectiveAsUids,
      allInfos,
    );
    // req de7e45bc п. 9 (bug 1cdcf0a8) — Apply profile is GitHub-only, as the
    // CLI's `apply-profile` (RFC abf58840 §Ч4): a target set holding a
    // descriptor that is not on GitHub is refused HERE — both apply paths
    // (desktop git, REST on desktop and mobile) call this before the lock,
    // before any write and before the first request. Without it the REST path
    // mounted the members listed before the GitLab one from github.com and
    // failed late on `validateRepoURL` (rolled back).
    const nonGitHub = allInfos
      .filter((i) => effectiveAsUids.has(i.uid) && i.nonGitHubReason !== undefined)
      .map((i) => ({ uid: i.uid, reason: i.nonGitHubReason as string }));
    if (nonGitHub.length > 0) throw new NonGitHubProfileError(nonGitHub);
    return { declaredAsUids, declaredNamespaces, effectiveAsUids };
  }

  /**
   * EKA Alpha (issue #3511) — protect the catalog AssetSpaces (central registry
   * + profiles) from tear-down. A leaf-profile apply resolves to a dependsOn
   * closure that excludes them, so strict mount-state replace would `rm` the
   * registry that holds every descriptor (one-level self-brick). Add any
   * already-materialised catalog AssetSpace to the effective set so it survives.
   * NOT force-materialised (a vault without them is unaffected). Mutates
   * `effectiveAsUids` in place.
   */
  private keepMaterializedCatalog(
    effectiveAsUids: Set<string>,
    allInfos: ReadonlyArray<AssetSpaceInfo>,
    materializedAsUids: ReadonlySet<string>,
  ): void {
    for (const info of allInfos) {
      if (
        CATALOG_KEEP_NAMESPACES.has(info.namespace) &&
        materializedAsUids.has(info.uid)
      ) {
        effectiveAsUids.add(info.uid);
      }
    }
  }

  public listAllAssetSpaceInfos(): AssetSpaceInfo[] {
    // Single vault scan — extracts AssetSpace ABox metadata directly from
    // frontmatter. Independent of AssetSpaceManager (так apply tests
    // and recovery-only flows can call this without a wired manager).
    const out: AssetSpaceInfo[] = [];
    const seen = new Set<string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      const fm = cache?.frontmatter as Record<string, unknown> | undefined;
      if (!fm) continue;
      const uid = typeof fm["exo__Asset_uid"] === "string" ? (fm["exo__Asset_uid"] as string) : null;
      if (uid === null) continue;
      if (seen.has(uid)) continue;
      // Recognise AssetSpace descriptors by EITHER the canonical AssetSpace
      // class UID (`73bd00e4-…`, strict wikilink — same as AssetSpaceManager /
      // AssetSpaceMaterializationTracker / AssetSpaceLookupHelper / CLI) OR the
      // legacy label-form substring. The substring-only check SILENTLY skipped
      // UID-canon registry descriptors (`exo__Instance_class: [[73bd00e4-…]]`,
      // RFC UUID-canon TBox) → a leaf-profile apply got an empty effective set
      // → no-op apply (the EKA Obsidian-leg #3511 GUI regression). The OR keeps
      // the legacy label-form (`[[exo__AssetSpace]]`) recognised too, so this is
      // strictly additive — no behaviour change for existing label-form vaults.
      const instanceClass = fm["exo__Instance_class"];
      const classes: string[] = Array.isArray(instanceClass)
        ? instanceClass.filter((c): c is string => typeof c === "string")
        : typeof instanceClass === "string"
          ? [instanceClass]
          : [];
      const isAssetSpace =
        isAssetSpaceFrontmatter(fm) ||
        classes.some(
          (c) => c.includes("AssetSpace") && !c.includes("AssetSpaceManager"),
        );
      if (!isAssetSpace) continue;
      // Dual-read `_source ?? _git` (RFC 01a83de8 v10 T3) — new
      // `exo__AssetSpace_source` supersedes legacy `_git` during the transition.
      const source = typeof fm["exo__AssetSpace_source"] === "string"
        ? (fm["exo__AssetSpace_source"] as string)
        : "";
      const git = source || (typeof fm["exo__AssetSpace_git"] === "string"
        ? (fm["exo__AssetSpace_git"] as string)
        : "");
      const namespace = typeof fm["exo__AssetSpace_namespace"] === "string"
        ? (fm["exo__AssetSpace_namespace"] as string)
        : "";
      // `git` is essential (folder derivation + materialise). `namespace` is
      // OPTIONAL — real registry descriptors (Maven-style) may omit it, and the
      // CLI resolver keeps them too (parity, issue #3511 — gating on namespace
      // would silently shrink the plugin's dependsOn closure vs the CLI's).
      // Label/floor-namespace fall back gracefully on an empty namespace.
      if (!git) continue;
      const lastPulledSha = typeof fm["exo__AssetSpace_lastPulledSha"] === "string"
        ? (fm["exo__AssetSpace_lastPulledSha"] as string)
        : undefined;
      // EKA Alpha D18 dependsOn DAG (issue #3511) — transitive-dep edges so a
      // leaf-only profile can be expanded to its closure.
      const dependsOn = parseDependsOnWikilinks(fm["exo__AssetSpace_dependsOn"]);
      // req 18ecf16f — kept RAW; `resolveDependencyKind` interprets every form
      // the value can arrive in and defaults absent/unrecognised to HARD.
      const rawKind = fm["exo__AssetSpace_dependsOnKind"];
      const dependsOnKind = typeof rawKind === "string" ? rawKind : undefined;
      // RFC 01a83de8 Phase 1b T3 — folder = derived mount path
      // (`assetspaces/<owner>/<repo>`), not the descriptor's parent folder
      // (post-migration the descriptor lives in the registry). parentFolderOf
      // is a defensive fallback for unresolvable sources.
      const folderName = derivePath(git) ?? parentFolderOf(file.path);
      // req de7e45bc п. 9 (bug 1cdcf0a8) — the CLI's rule: the platform
      // property decides, else the address host (`resolveDeclaredAndEffective`
      // refuses a target set holding such a descriptor). One narrowing: a
      // `file://` address names a LOCAL repository (no host; the desktop git
      // path clones it without a network request) and is not refused — the
      // CLI cannot mount it at all, the plugin always could.
      const nonGitHubReason = isLocalGitHubPathSource(fm, git) ? undefined : nonGitHubDescriptorReason(fm, git);
      seen.add(uid);
      out.push({
        uid,
        git,
        namespace,
        folderName,
        lastPulledSha,
        dependsOn,
        dependsOnKind,
        ...(nonGitHubReason !== undefined ? { nonGitHubReason } : {}),
      });
    }
    return out;
  }

  private async scanFolderToAsUid(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const info of this.listAllAssetSpaceInfos()) {
      out.set(info.folderName, info.uid);
    }
    return out;
  }

  /**
   * #3538 follow-up — detect AssetSpaces materialized at a LEGACY FLAT path
   * (`assetspaces/<repo>`, pre-#3538 `deriveFolderName`) whose canonical
   * `derivePath` (`assetspaces/<owner>/<repo>`) differs and which still has its
   * flat folder on disk.
   *
   * Read-only (only `vault.adapter.exists`, no mutation). Both-platform — uses
   * neither `gitOps` (desktop-only) nor `.gitmodules`; the on-disk flat folder
   * is the authoritative signal regardless of how the entry was recorded.
   *
   * apply-profile keys materialization on the canonical `derivePath`
   * (`derivePhysicallyMaterializedAsUids` on desktop; `vault.adapter.exists` of
   * the canonical folder on mobile), so a flat-mounted AssetSpace is NOT
   * recognised as materialized → re-materialized at the canonical path →
   * latent DOUBLE MOUNT of the same AssetSpace UID. This surfaces the affected
   * AssetSpaces so the user can migrate them manually (see docs/explanation/profile.md);
   * auto-migration is deferred (risky runtime directory move).
   */
  private async detectLegacyFlatMounts(): Promise<
    Array<{ flat: string; canonical: string; label: string }>
  > {
    const out: Array<{ flat: string; canonical: string; label: string }> = [];
    const seenFlat = new Set<string>();
    for (const info of this.listAllAssetSpaceInfos()) {
      const flat = deriveLegacyFlatPath(info.git);
      // No legacy form, or the canonical path IS the flat path (un-derivable
      // source fell back to flat) → nothing to migrate.
      if (flat === null || flat === info.folderName) continue;
      if (seenFlat.has(flat)) continue;
      let exists: boolean;
      try {
        exists = await this.app.vault.adapter.exists(flat);
      } catch {
        // Best-effort detection — never let a probe failure block apply.
        continue;
      }
      if (!exists) continue;
      seenFlat.add(flat);
      out.push({
        flat,
        canonical: info.folderName,
        label: info.namespace || info.uid.slice(0, 8),
      });
    }
    return out;
  }

  /**
   * Emit a single user-facing Notice (via {@link notify}) when
   * {@link detectLegacyFlatMounts} finds any legacy flat-mount. No-op (no
   * Notice) when none — so fresh vaults bootstrapped on the canonical layout
   * never see this. Failures are swallowed: a detection problem must never
   * abort the apply itself.
   */
  private async warnLegacyFlatMounts(): Promise<void> {
    let legacy: Array<{ flat: string; canonical: string; label: string }>;
    try {
      legacy = await this.detectLegacyFlatMounts();
    } catch {
      return;
    }
    if (legacy.length === 0) return;
    const list = legacy
      .map((m) => `${m.label} (${m.flat} → ${m.canonical})`)
      .join(", ");
    this.notify(
      `⚠ ${legacy.length} AssetSpace(s) mounted at a legacy flat path: ${list}. ` +
        "apply-profile expects the canonical assetspaces/<owner>/<repo> layout — " +
        "migrate manually to avoid a double mount (see docs/explanation/profile.md → " +
        '"Legacy flat-mount migration").',
    );
  }

  /**
   * Derives currently-materialized AssetSpace UIDs by intersecting
   * `.gitmodules` entries with on-disk working-tree presence (via
   * `vault.adapter.exists`).
   *
   * Phase 6 Vision Lock #9 amendment (RFC 13da049f v1.3): `.gitmodules`
   * entries persist post-destroy as per-vault URL registry. Therefore
   * materialization state ≠ `.gitmodules` membership. Source of truth =
   * working tree directory exists in vault.
   *
   * Without this intersection, switch-back from B→A would see X's
   * `.gitmodules` entry, conclude «already materialized», and skip the
   * re-materialization that Phase 6.1 AC2 requires.
   */
  private async derivePhysicallyMaterializedAsUids(
    submodulePaths: Iterable<string>,
    infoBySubmodulePath: ReadonlyMap<string, AssetSpaceInfo>,
  ): Promise<Set<string>> {
    const result = new Set<string>();
    for (const submodulePath of submodulePaths) {
      const info = infoBySubmodulePath.get(submodulePath);
      if (info === undefined) continue;
      const exists = await this.app.vault.adapter.exists(submodulePath);
      if (exists) result.add(info.uid);
    }
    return result;
  }

  private async enumerateFilesUnder(submodulePath: string): Promise<string[]> {
    // Recursive walk via Obsidian vault.adapter.list. Returns vault-relative
    // paths. Apply needs total file counts up-front for the modal; can't
    // lazy-stream.
    const out: string[] = [];
    await this.walkVaultDir(submodulePath, out);
    return out;
  }

  private async walkVaultDir(dir: string, out: string[]): Promise<void> {
    try {
      const exists = await this.app.vault.adapter.exists(dir);
      if (!exists) return;
      const result = await this.app.vault.adapter.list(dir);
      for (const f of result.files) {
        if (f.endsWith("/")) continue;
        out.push(f);
      }
      for (const sub of result.folders) {
        // Skip dot-dirs to avoid `.git` traversal (defense-in-depth).
        const base = sub.split("/").pop() ?? sub;
        if (base.startsWith(".")) continue;
        await this.walkVaultDir(sub, out);
      }
    } catch {
      // Best-effort: directory may not exist or be inaccessible.
    }
  }

  private async releaseStagingPaths(
    stagingPaths: ReadonlyArray<{ asUid: string; stagingPath: string }>,
  ): Promise<void> {
    if (this.assetSpaceManager === undefined) return;
    const tracker = this.assetSpaceManager.stagingTracker;
    for (const { stagingPath } of stagingPaths) {
      if (tracker !== null) {
        await tracker.release(stagingPath).catch(() => undefined);
      } else {
        try {
          // Lazy accessor (Issue #3464) — this branch is desktop-only
          // (staging paths only exist after a desktop pull).
          const fs = nodeFsPromises();
          await fs.rm(stagingPath, { recursive: true, force: true });
        } catch {
          // best-effort
        }
      }
    }
  }

  private async attemptCacheRollback(
    toDestroy: ReadonlyArray<{ asUid: string; submodulePath: string }>,
  ): Promise<void> {
    const cacheLayer = this.cacheLayer;
    const vaultRootPath = this.vaultRootPath;
    if (cacheLayer === undefined || vaultRootPath === undefined) return;
    for (const target of toDestroy) {
      try {
        const targetPath = vaultRootPath + "/" + target.submodulePath;
        await cacheLayer.restore(target.asUid, targetPath);
      } catch {
        // Skip — partial rollback acceptable; user-facing notice covers gap.
      }
    }
  }

  private async readJournalTail(maxEntries: number): Promise<SwitchJournalEntry[]> {
    try {
      const exists = await this.app.vault.adapter.exists(this.journalPath);
      if (!exists) return [];
      const text = await this.app.vault.adapter.read(this.journalPath);
      const lines = text.split("\n").filter((l) => l.trim().length > 0);
      const tail = lines.slice(-maxEntries);
      const out: SwitchJournalEntry[] = [];
      for (const line of tail) {
        try {
          out.push(JSON.parse(line) as SwitchJournalEntry);
        } catch {
          // Skip malformed.
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  // === Helpers ===

  private async walkProfileChain(
    uid: string,
    visited: Set<string>,
    result: Set<string>,
    depth: number,
  ): Promise<void> {
    if (depth > this.maxExtendsDepth) {
      throw new Error(
        `Profile chain exceeds max depth ${this.maxExtendsDepth} at ${uid} — possible cycle`,
      );
    }
    if (visited.has(uid)) return; // cycle guard
    visited.add(uid);

    const profile = await this.resolver.resolve(uid);
    if (profile === null) return; // tolerate missing parent — leaf

    for (const u of profile.includes) result.add(u);

    if (typeof profile.extends === "string" && profile.extends.length > 0) {
      await this.walkProfileChain(profile.extends, visited, result, depth + 1);
    }
  }

  /**
   * Emit a live progress event (activity-log materialize progress). Isolated:
   * a bad observer must never break the apply — mirrors the `onPhase` guard in
   * {@link appendJournal}.
   */
  private emitProgress(event: ApplyProgressEvent): void {
    try {
      this.onProgress(event);
    } catch {
      // swallow — progress observability is best-effort, never blocks the apply.
    }
  }

  private async appendJournal(entry: SwitchJournalEntry): Promise<void> {
    // Observability fan-out (#3540) — surface every phase to the activity
    // stream BEFORE the disk write so the modal updates even if the journal
    // write later fails. Isolated: a bad observer must not break apply.
    try {
      this.onPhase(entry);
    } catch {
      // swallow — observability is best-effort, never blocks the switch.
    }
    const line = JSON.stringify(entry) + "\n";
    let existing = "";
    try {
      const exists = await this.app.vault.adapter.exists(this.journalPath);
      if (exists) existing = await this.app.vault.adapter.read(this.journalPath);
    } catch {
      existing = "";
    }
    await this.app.vault.adapter.write(this.journalPath, existing + line);
  }

  private async readLastJournalEntry(): Promise<SwitchJournalEntry | null> {
    try {
      const exists = await this.app.vault.adapter.exists(this.journalPath);
      if (!exists) return null;
      const text = await this.app.vault.adapter.read(this.journalPath);
      const lines = text.split("\n").filter((l) => l.trim().length > 0);
      if (lines.length === 0) return null;
      return JSON.parse(lines[lines.length - 1]) as SwitchJournalEntry;
    } catch {
      return null;
    }
  }

  private async profileLabel(uid: string): Promise<string> {
    try {
      const p = await this.resolver.resolve(uid);
      return p?.label ?? uid.slice(0, 8);
    } catch {
      return uid.slice(0, 8);
    }
  }

  /**
   * Never-hang watchdog (Issue #3532). Race `work()` against {@link applyTimeoutMs}.
   *
   * Obsidian's `vault.adapter` writes (lock + journal), `rdfIndexer.refresh()`,
   * and (pre-#3531) `requestUrl` have no shared upper bound — a single stalled
   * step on macOS desktop left the whole apply pending forever (the
   * `_switchInProgress`-never-flips signature in #3532). On timeout we REJECT
   * with a clear, PAT-free error AND run `onTimeout` (best-effort clear of the
   * persisted in-progress flag + lock release), because the stuck `work` promise
   * won't run its own `finally` while it's still pending. If `work` settles
   * normally (success OR a real error) `onTimeout` never runs — `work`'s own
   * try/catch/finally already cleaned up; the two are idempotent if both fire.
   *
   * The losing (stuck) promise cannot be cancelled, so it is left to settle and
   * its eventual result discarded; `clearTimeout` on the win path prevents a
   * leaked timer.
   */
  private async withApplyDeadline<T>(
    work: () => Promise<T>,
    label: string,
    onTimeout: () => Promise<void>,
    timeoutMs: number,
  ): Promise<T> {
    const workPromise = work();
    if (timeoutMs <= 0) return workPromise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        this.applyGeneration++;
        reject(
          new Error(
            `applyProfile "${label}" timed out after ${timeoutMs}ms — ` +
              `a step stalled (network / git / filesystem). The vault may be ` +
              `unchanged or partially applied; reload Obsidian and re-check. ` +
              `(Issue #3532)`,
          ),
        );
      }, timeoutMs);
      // Unref so a pending timer never keeps a Node test process alive; guarded
      // because Electron renderer / browser timers expose no `unref`.
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    try {
      return await Promise.race([workPromise, deadline]);
    } finally {
      clearTimeout(timer);
      if (timedOut) {
        await onTimeout().catch(() => undefined);
      }
    }
  }

  /**
   * Compute the never-hang watchdog deadline (Issue #3532, code-review MEDIUM)
   * scaled by the amount of work. The post-confirm loop pulls + clones each
   * AssetSpace SEQUENTIALLY (Phase 1 pull ≤120s + Phase 2 clone ≤300s per AS),
   * so a flat deadline would false-positive-reject a HEALTHY large cold apply
   * (EKA alpha mounts ~16-18 AssetSpaces). Allot a per-unit budget on top of the
   * configured base; `applyTimeoutMs <= 0` keeps the watchdog disabled.
   */
  private computeApplyDeadlineMs(unitCount: number): number {
    if (this.applyTimeoutMs <= 0) return 0;
    // `applyTimeoutMs` is the PER-UNIT budget; the overall deadline is it × the
    // number of AssetSpaces being pulled/cloned/unmounted (they run
    // sequentially). A single-AS apply gets the full base; a 16-18-AS EKA-alpha
    // cold apply gets proportionally more so a healthy run is never
    // false-positive-rejected. Finite either way (never-hang). Generous by
    // design — the tight per-step protection is #3531's 120s/300s bounds, which
    // reject a stalled network/git step (with a clear message) well before this
    // coarse backstop.
    return this.applyTimeoutMs * Math.max(1, unitCount);
  }

  /**
   * Best-effort recovery after a watchdog timeout on a path backed by
   * {@link PluginLocalDataStore} (desktop apply + REST apply). Clears the
   * persisted `_switchInProgress` flag and releases the lock so the next apply
   * is not blocked by a stuck state. All failures swallowed — this runs in a
   * degraded (stalled) environment.
   *
   * Invariant the unconditional `releaseLock` relies on: {@link withApplyDeadline}
   * `await`s this in its `finally` BEFORE the timeout rejection propagates, and
   * apply is user-driven (no internal concurrent caller), so this release cannot
   * race a retry's fresh `acquireLock`. The orphaned mutation's OWN release is
   * still generation-guarded (it could resume after a retry). Do NOT introduce a
   * programmatic auto-retry from inside `onTimeout` without generation-gating
   * these releases too.
   */
  private async clearStuckLocalState(
    localDataStore: PluginLocalDataStore,
  ): Promise<void> {
    try {
      const s = localDataStore.snapshot();
      await localDataStore.save({
        activeProfileUid: s.activeProfileUid,
        _switchInProgress: false,
      });
    } catch {
      // Swallow — best-effort in a degraded environment.
    }
    try {
      await this.lockMgr.releaseLock();
    } catch {
      // Swallow.
    }
  }

  /**
   * Best-effort recovery after a watchdog timeout on the reindex path, which
   * tracks `_switchInProgress` via {@link settingsStore} (not localDataStore).
   */
  private async clearStuckSettingsState(): Promise<void> {
    try {
      const s = await this.settingsStore.load();
      s._switchInProgress = false;
      await this.settingsStore.save(s);
    } catch {
      // Swallow.
    }
    try {
      await this.lockMgr.releaseLock();
    } catch {
      // Swallow.
    }
  }

  /**
   * Ensure the `.exocortex/` parent dir (holding the lock + journal files)
   * exists before the first write. Obsidian's `vault.adapter.write` does NOT
   * create parent directories, so on a fresh vault the very first lock/journal
   * write would throw ENOENT (Issue #3532 defensive; mirrors the Docker-e2e
   * manual `mkdir .exocortex/` workaround). Best-effort + idempotent: skips if
   * the dir already exists and swallows mkdir errors (a genuine failure surfaces
   * later as a clear write error rather than a confusing mkdir trace).
   */
  private async ensureExocortexDir(): Promise<void> {
    const idx = this.journalPath.lastIndexOf("/");
    if (idx <= 0) return;
    const dir = this.journalPath.slice(0, idx);
    try {
      if (await this.app.vault.adapter.exists(dir)) return;
      const adapter = this.app.vault.adapter as unknown as {
        mkdir?: (p: string) => Promise<void>;
      };
      if (typeof adapter.mkdir === "function") {
        await adapter.mkdir(dir);
      }
    } catch {
      // Best-effort — the subsequent write surfaces a clear error if needed.
    }
  }

  /**
   * Redact GitHub PAT shapes from error messages — defensive depth (same regex
   * as B.1 GitHubRestClient). Even though this class doesn't directly handle
   * PATs, downstream errors могут carry them through stacktrace.
   */
  private redactError(msg: string): string {
    return msg.replace(
      /(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,}_[A-Za-z0-9_]{59,})/g,
      "***REDACTED***",
    );
  }
}

function parentFolderOf(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx < 0 ? "" : filePath.slice(0, idx);
}

/**
 * Parse an `exo__AssetSpace_dependsOn` frontmatter value (a single wikilink, an
 * array of wikilinks, or undefined) to the bare UID portion of each entry
 * (`[[uid|alias]]` → `uid`). Used to build the EKA D18 dependsOn DAG (#3511).
 */
function parseDependsOnWikilinks(value: unknown): string[] {
  const arr: unknown[] = Array.isArray(value)
    ? value
    : value === undefined || value === null
      ? []
      : [value];
  const out: string[] = [];
  for (const raw of arr) {
    if (typeof raw !== "string") continue;
    const uid = raw
      .trim()
      .replace(/^\[\[/, "")
      .replace(/\]\]$/, "")
      .split("|")[0]
      .trim();
    if (uid.length > 0) out.push(uid);
  }
  return out;
}
