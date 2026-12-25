import type { App, DataAdapter } from "obsidian";
import { GitHubRestClient } from "./GitHubRestClient";
import { parseGitHubURL } from "./AssetSpaceManager";
import {
  validateVaultPathArg,
  type GitmodulesEntry,
} from "./GitSubmoduleOps";
import {
  mountAssetSpaceFiles,
  stripGitmodulesEntry,
  parkedPathFor,
  REMOVAL_TAIL,
  REMOVING_ROOT,
  removalCopyPath,
  removalOwnerRepoOf,
  mountMarkerPath,
  mountStagingPath,
  GITHUB_HOST,
  parseMountMarker,
  MOUNT_STAGING_ROOT,
  type MountMarker,
  describeRemovalLosses,
  type RemovalLoss,
  deriveUrl,
  SYNC_BRANCH,
  type FileSystemPort,
  type AssetSpaceHttpClient,
  type MountBaseStorePort,
  type MountFile,
  type MountResult,
  type MountProgressPhase,
  type MountFileProgress,
} from "@kitelev/exocortex-core";

/**
 * RestAssetSpaceMount — cross-platform (incl. iOS) AssetSpace mount/unmount
 * via the GitHub REST tarball API, RFC 01a83de8 Phase 3 (T1).
 *
 * ## Thin adapter over the shared mount core (Issue #3423)
 *
 * The mount/unmount pipeline (fetch tarball → discover `<owner>-<repo>-<sha>/`
 * wrapper → extract SHA → zip-slip validate → materialise files) lives ONCE in
 * `exocortex`'s {@link mountAssetSpaceFiles}. This adapter supplies the two
 * Obsidian-coupled ports:
 *
 * ## RFC 0005 Phase 1 — no `.gitmodules` on a git-free vault
 *
 * A git-free vault (iPhone, and post-#3567 every canonical desktop vault) no
 * longer carries a `.gitmodules` sidecar at all: {@link mount} stops writing it,
 * and {@link listMountedAssetSpaces} reconstructs the mounted set by enumerating
 * the canonical `assetspaces/<owner>/<repo>` folders and re-deriving each URL
 * with {@link deriveUrl} (the pure inverse of `derivePath` under the
 * github-https invariant). {@link unmount} still strips a *pre-existing* legacy
 * `.gitmodules` stanza (hygiene for vaults bootstrapped on an older version) —
 * it is a no-op when the file is absent. The desktop git-submodule path
 * (`GitSubmoduleOps`) keeps its committed `.gitmodules` (git vaults, out of
 * scope — RFC 0005 Phase 2, N/A).
 *
 *   - **{@link FileSystemPort}** over `vault.adapter` — `materialize()` writes
 *     files **additively** (overwrite collisions, leave files absent from the
 *     tarball; callers needing a pristine tree {@link unmount} first), the same
 *     direct-write strategy this adapter has always used. No `.git/modules` /
 *     `.git/config` state — mount-state visibility is "folder exists".
 *   - **{@link AssetSpaceHttpClient}** over {@link GitHubRestClient} — a
 *     rate-limit-gated `requestUrl` tarball fetch.
 *
 * Desktop keeps the git-binary path as a gated fallback (RFC v9 EV4); this
 * adapter is the mobile-capable path that Phase 3 T2 wires into the profile
 * switch / mount-state visibility orchestration.
 *
 * ## Security shape (inherited + local)
 *
 *   - Repo URL allowlist via {@link GitHubRestClient.validateRepoURL}.
 *   - Submodule path validated via {@link validateVaultPathArg}.
 *   - PAT redaction + rate-limit gate handled inside `GitHubRestClient`.
 *   - The core rejects sym/hard links + `..` traversal + non-wrapper entries;
 *     `materialize()` adds a defense-in-depth check that each resolved target
 *     stays under the mount folder before any `writeBinary`.
 *   - `.gitmodules` written as plain text (no shell) — the `[submodule "…"]`
 *     header path is the already-validated, metacharacter-free `submodulePath`.
 */
export interface RestAssetSpaceMountOptions {
  app: App;
  client: GitHubRestClient;
  /**
   * #3590 — records the mounted commit SHA (the first-sync 3-way merge base)
   * keyed by `repoKey`, the instant the working tree is materialized. Optional:
   * absent ⇒ no base recorded ⇒ first-sync of a diverged repo stays the
   * conservative full-conflict (zero regression). See {@link MountBaseStorePort}.
   */
  mountBaseStore?: MountBaseStorePort;
}

/** Outcome of a successful {@link RestAssetSpaceMount.mount}. */
export type RestMountResult = MountResult;

const GITMODULES = ".gitmodules";
/** Vault-relative root all AssetSpaces mount under (`assetspaces/<owner>/<repo>`). */
const ASSETSPACES_DIR = "assetspaces";

export class RestAssetSpaceMount {
  private readonly app: App;
  private readonly client: GitHubRestClient;
  private readonly mountBaseStore?: MountBaseStorePort;

  constructor(opts: RestAssetSpaceMountOptions) {
    if (!opts || !opts.app) {
      throw new Error("RestAssetSpaceMount: app is required");
    }
    if (!opts.client) {
      throw new Error("RestAssetSpaceMount: client is required");
    }
    this.app = opts.app;
    this.client = opts.client;
    this.mountBaseStore = opts.mountBaseStore;
  }

  private get adapter(): DataAdapter {
    return this.app.vault.adapter;
  }

  /**
   * Mount an AssetSpace: fetch its GitHub tarball and materialise the content
   * directly into `<submodulePath>/...` inside the vault.
   *
   * RFC 0005 Phase 1 — writes **no** `.gitmodules`: a git-free vault carries no
   * such sidecar. The folder presence at `assetspaces/<owner>/<repo>` IS the
   * mount-state record, and {@link listMountedAssetSpaces} re-derives the URL
   * from that path via {@link deriveUrl}; rediscovery no longer needs a stored
   * URL registry.
   *
   * The mount is **additive** at the file level — colliding paths are
   * overwritten, but files present locally yet absent from the tarball are
   * left untouched. Callers that need a pristine tree should {@link unmount}
   * first (the profile-switch orchestrator does destroy-then-materialise).
   *
   * @throws on invalid URL / path, rate-limit exhaustion, network/HTTP
   *   failure, empty or malformed tarball, or zip-slip violation. Partial
   *   writes are NOT rolled back here — the orchestrator owns recovery.
   */
  public async mount(
    gitUrl: string,
    submodulePath: string,
    ref: string = "main",
    /**
     * Optional sub-phase progress sink (#al-activitylog-progress) — forwarded
     * into {@link mountAssetSpaceFiles} so a long mount surfaces fetch → extract
     * → materialize, finer than the caller's single "Mounting X" marker. The
     * `materialize` phase additionally carries a {@link MountFileProgress} payload
     * every N files for a large AssetSpace (al-mount-observability). Omitted by
     * bootstrap/fetch-tracked callers (zero cost).
     */
    onProgress?: (phase: MountProgressPhase, progress?: MountFileProgress) => void,
    /**
     * bug 48199d43 (review HIGH-1) — `intoFreePathOnly`: refuse with
     * {@link MountPathOccupiedError} when the mount path exists right before
     * the first write (after the download), instead of writing over it. The
     * profile apply passes it: its plan saw the path free, so anything there
     * now is not this mount's.
     *
     * `shouldContinue` (review round 2) is asked before the first write and
     * before every file; `false` stops the mount with {@link MountAbortedError}.
     * `onWriteStart` is called once, right before the first write — after the
     * occupied-path check — so the caller knows the path holds this mount's
     * bytes from then on.
     */
    opts?: {
      intoFreePathOnly?: boolean;
      shouldContinue?: () => boolean;
      onWriteStart?: () => void;
      /**
       * RFC daa1988f Ч2 (review MEDIUM-3 of PR #4774) — called with each file
       * right after it is written, so the caller knows what this mount put in
       * the folder (the base a rollback compares the folder with).
       */
      onFileWritten?: (relPath: string, content: Uint8Array) => void;
      /**
       * RFC daa1988f Ч2 (review r1, decisions A/B) — download into
       * `.exocortex/staging/<owner>/<repo>` under the mount marker
       * `<repo>.json` (the CLI's layout and marker), then one rename onto the
       * mount path: the mount path never holds a partial download, and a sync
       * of the repository is refused while the marker exists. A failed
       * download removes its staging and marker; an abandoned one leaves them
       * for {@link recoverInterruptedMounts}.
       */
      throughStaging?: boolean;
    },
  ): Promise<RestMountResult> {
    const safePath = validateVaultPathArg(submodulePath);
    // Allowlist + owner/repo extraction (throws on traversal / non-github).
    GitHubRestClient.validateRepoURL(gitUrl);
    const { owner, repo } = parseGitHubURL(gitUrl);

    const result = await mountAssetSpaceFiles({
      http: this.httpPort(),
      fs: this.fsPort(opts ?? {}),
      owner,
      repo,
      ref,
      targetPath: safePath,
      onProgress,
    });

    // #3590 — record the mounted commit SHA (correct-by-construction from the
    // tarball wrapper) as the first-sync 3-way merge base, keyed by the SAME
    // `repoKey` the sync engine reads (`<owner>/<repo>#<SYNC_BRANCH>`). Recorded
    // NOW, before the user can edit or the remote can advance, so the very
    // first ExoSync reconciles against a real base instead of false-conflicting.
    // Best-effort: a store write failure must NOT fail the mount (the worst
    // case is the conservative full-conflict on first sync, never data loss).
    if (this.mountBaseStore !== undefined) {
      try {
        await this.mountBaseStore.set(`${owner}/${repo}#${SYNC_BRANCH}`, result.sha);
      } catch {
        /* non-fatal — first-sync falls back to full-conflict, never a loss */
      }
    }

    // RFC daa1988f Ч2 — the base is recorded: the download is settled, the
    // marker goes (a failure keeps it: the next sweep records the base again
    // and removes it; until then a sync of the repository is refused).
    if (opts?.throughStaging === true) {
      try {
        await this.adapter.remove(mountMarkerPath(owner, repo));
        await pruneEmpty(this.adapter, MOUNT_STAGING_ROOT, async () => false);
      } catch {
        /* settled by the next sweep */
      }
    }

    // RFC 0005 Phase 1 — NO `.gitmodules` write. The git-free rediscovery flows
    // that used to read the recorded URL now reconstruct it from the folder path
    // via {@link deriveUrl} (the github-https invariant holds across the whole
    // ecosystem — RFC 0005 §3.2):
    //   - Bootstrap «clone-needs-fetch» — a present-but-empty
    //     `assetspaces/<owner>/<repo>` folder is filesystem-detectable, and its
    //     URL is `deriveUrl(folderPath)`; fully-absent AssetSpaces are
    //     re-materialised by apply-profile (descriptor-driven).
    //   - «Unmount assetspace» — {@link listMountedAssetSpaces} enumerates the
    //     mounted folders (+ derived URL) — the "what's mounted" registry.
    //   - apply-profile already keys mount-state on folder presence and sources
    //     URLs from the AssetSpace descriptors, never from `.gitmodules`.
    // ExoSync is descriptor-sourced and ignores `.gitmodules` entirely.
    return result;
  }

  /**
   * Materialise a revision that was already read file by file (req de7e45bc
   * п. 8 — the GitLab mount of RFC abf58840 Ф6: gitlab.com refuses the
   * repository archive to `requestUrl`, so the files arrive through the GitLab
   * provider's `revisionFiles`, not a tarball). The same additive
   * `vault.adapter` write and the same first-sync base record as {@link mount};
   * `owner/repo` names the sync key (`<owner>/<repo>#main`), not a host. Writes
   * no `.gitmodules`.
   *
   * The reader already refused unsafe paths; a `..`, empty or `.` segment, a
   * leading `/` or a backslash is refused here again BEFORE any write — the
   * materialiser's own check compares strings and would let `a/../../x` pass.
   */
  public async mountRevision(
    owner: string,
    repo: string,
    submodulePath: string,
    revision: { commitSha: string; files: MountFile[] },
  ): Promise<RestMountResult> {
    const safePath = validateVaultPathArg(submodulePath);
    for (const file of revision.files) {
      const rel = file.relPath;
      // NUL ends a file name on most file systems (req de7e45bc п. 8: the write
      // repeats every path check of the read).
      if (rel.includes("\u0000")) {
        throw new Error(
          `RestAssetSpaceMount.mountRevision: entry ${JSON.stringify(rel)} is not a safe relative path — nothing was written`,
        );
      }
      // An empty segment also catches the empty path and a leading `/`.
      if (rel.includes("\\") || rel.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
        throw new Error(
          `RestAssetSpaceMount.mountRevision: entry ${JSON.stringify(rel)} is not a safe relative path — nothing was written`,
        );
      }
    }
    // The group folder (`assetspaces/<group>`) is usually new on a first GitLab
    // mount: create the parent chain instead of relying on a recursive mkdir.
    await this.ensureParentDir(safePath);
    const fileCount = await this.fsPort().materialize(safePath, revision.files);
    if (this.mountBaseStore !== undefined) {
      try {
        await this.mountBaseStore.set(`${owner}/${repo}#${SYNC_BRANCH}`, revision.commitSha);
      } catch {
        /* non-fatal — first-sync falls back to full-conflict, never a loss */
      }
    }
    return { sha: revision.commitSha, fileCount };
  }

  /**
   * RFC daa1988f Ч2 (req 9000c1d8) — remove a mounted AssetSpace through
   * `.exocortex/removing/<owner>/<repo>`: check → move (`.pending-…`, with a
   * record of the watermark the repository had) → check the moved copy →
   * mark it checked (`.checked-…`) → strip the legacy `.gitmodules` stanza →
   * delete. A stop at any step leaves either the folder whole on its mount
   * path or a copy no sync and no vault loader sees — never a partial folder a
   * sync would read as deletions. `shouldContinue` is asked before every
   * change; a run told to stop right after its move puts the folder back.
   * Idempotent when nothing is mounted (only the stanza is stripped).
   */
  public async unmount(submodulePath: string, opts: RemovalOptions = {}): Promise<RemovalOutcome> {
    const safePath = validateVaultPathArg(submodulePath);
    const stopped = (): boolean => opts.shouldContinue !== undefined && !opts.shouldContinue();
    const goOn = (): void => {
      if (stopped()) throw new MountAbortedError(safePath, 0);
    };
    if (opts.lossesOf !== undefined) {
      const losses = await opts.lossesOf(safePath);
      if (losses.length > 0) throw new RemovalChangedError(safePath, losses, "kept");
    }
    goOn();
    const staged = await this.stageRemoval(
      safePath,
      opts.pid ?? removerPid(),
      opts.time ?? Date.now(),
      opts.lastSyncedSha,
    );
    if (staged === null) {
      // Gone before its removal: nothing to lose, only the stanza remains.
      goOn();
      await this.removeGitmodulesEntry(safePath);
      return { leftCopy: null };
    }
    if (stopped()) {
      // Review r1 MEDIUM-9 of PR-2 — a run abandoned while its move was in
      // flight puts the folder back (the newer switch planned with it there);
      // an occupied path keeps the copy, which the sweep names.
      await this.restoreRemoval(safePath, staged).catch(() => undefined);
      throw new MountAbortedError(safePath, 0);
    }
    if (opts.lossesOf !== undefined) {
      const moved = await opts.lossesOf(staged);
      if (moved.length > 0) {
        await this.restoreRemoval(safePath, staged);
        throw new RemovalChangedError(safePath, moved, "moved-back");
      }
    }
    goOn();
    const checked = await this.markRemovalChecked(safePath, staged);
    try {
      await this.deleteRemovalCopy(checked);
    } catch {
      // The mount path is already free; the checked copy is deleted by the
      // next sweep (it was checked before its removal).
      return { leftCopy: checked };
    }
    return { leftCopy: null };
  }

  /**
   * req `d4ccc901` — PARK an AssetSpace: strip its `.gitmodules` entry, then
   * MOVE its folder to `.exocortex/parked/<owner>/<repo>` instead of removing
   * it. The AssetSpace leaves the vault (so Obsidian stops indexing it and
   * ExoSync stops enumerating it — req `4eca4900`) while its bytes stay on the
   * device, making the return a rename rather than a download.
   *
   * ⛔ Deliberately NOT routed through the desktop `SwitchCacheLayer`
   * tar-then-destroy sequence: taring the folder before moving it would put a
   * second full copy on disk and turn a ~23 ms rename into seconds of archiving
   * — the exact cost parking exists to avoid. The cache keeps its own job
   * (`absent`-state restores + destroy-path crash recovery); parking bypasses it
   * and carries its own journal stages so recovery routes to a rename-back
   * rather than a cache lookup that would miss.
   *
   * Stanza-first ordering mirrors {@link unmount}: an interrupted park leaves
   * either a stanza-less mount or a completed park, both of which a re-run of
   * Apply reconciles.
   *
   * Idempotent when nothing is mounted. REFUSES when a parked copy already
   * exists — two copies of one AssetSpace is a crash artefact, and picking a
   * winner silently could discard whichever holds unpushed edits.
   */
  public async park(submodulePath: string): Promise<void> {
    const safePath = validateVaultPathArg(submodulePath);
    const parkedPath = validateVaultPathArg(parkedPathFor(safePath));
    if (!(await this.adapter.exists(safePath))) return;
    if (await this.adapter.exists(parkedPath)) {
      throw new ParkingConflictError(
        "parked-copy-exists",
        safePath,
        parkedPath,
        `park: refusing to park "${safePath}" — a parked copy already exists at "${parkedPath}". Resolve by hand: one of the two holds work the other does not.`,
      );
    }
    await this.removeGitmodulesEntry(safePath);
    await this.ensureParentDir(parkedPath);
    await this.adapter.rename(safePath, parkedPath);
  }

  /**
   * req `d4ccc901` — UNPARK: move the folder back from `.exocortex/parked/` onto
   * its mount path.
   *
   * Deliberately does NOT re-add the `.gitmodules` stanza: the caller does that
   * through the SAME registration step a network mount uses, so both ways of
   * arriving at `active` share one piece of bookkeeping and cannot drift.
   *
   * @throws if nothing is parked (caller's plan was stale) or the mount path is
   *   already occupied (would clobber a live mount).
   */
  public async unpark(submodulePath: string): Promise<void> {
    const safePath = validateVaultPathArg(submodulePath);
    const parkedPath = validateVaultPathArg(parkedPathFor(safePath));
    if (!(await this.adapter.exists(parkedPath))) {
      throw new ParkingConflictError(
        "nothing-parked",
        safePath,
        parkedPath,
        `unpark: nothing parked at "${parkedPath}" for "${safePath}"`,
      );
    }
    if (await this.adapter.exists(safePath)) {
      throw new ParkingConflictError(
        "mount-path-occupied",
        safePath,
        parkedPath,
        `unpark: refusing to unpark onto existing mount "${safePath}"`,
      );
    }
    await this.ensureParentDir(safePath);
    await this.adapter.rename(parkedPath, safePath);
  }

  /**
   * RFC daa1988f Ч2 — the first step of a removal: MOVE the mount folder to
   * `.exocortex/removing/<owner>/<repo>.pending-<pid>-<time>` with one rename.
   * Neither a sync nor the vault loader looks there (both skip `.`-folders),
   * and a sync of the repository is refused while such a copy exists.
   *
   * `lastSyncedSha` (the repository's watermark at the move; `null` — none)
   * is recorded next to the copy BEFORE the move: the sweep moves a copy back
   * only while the watermark is still the same (review r1 HIGH-2). Absent —
   * unknown — no record, and the copy is never moved back by itself.
   *
   * A rename that moved the folder and still reported an error (review r1
   * MEDIUM-8) counts as a move; one that moved nothing leaves the folder where
   * it was ({@link RemovalMoveError}).
   *
   * @returns the moved copy's path, or `null` when nothing is mounted.
   */
  public async stageRemoval(
    submodulePath: string,
    pid: number,
    time: number,
    lastSyncedSha?: string | null,
  ): Promise<string | null> {
    const safePath = validateVaultPathArg(submodulePath);
    if (!(await this.adapter.exists(safePath))) return null;
    const { owner, repo } = removalOwnerRepoOf(safePath);
    const staged = validateVaultPathArg(removalCopyPath(owner, repo, "pending", pid, time));
    await this.ensureParentDir(staged);
    if (lastSyncedSha !== undefined) {
      const record: RemovalRecord = {
        version: 1,
        repoKey: `${owner}/${repo}#${SYNC_BRANCH}`,
        lastSyncedSha,
        movedAt: new Date(time).toISOString(),
      };
      await this.adapter.write(removalRecordPath(staged), JSON.stringify(record));
    }
    try {
      await this.adapter.rename(safePath, staged);
    } catch (err) {
      const movedAnyway =
        (await this.adapter.exists(staged).catch(() => false)) &&
        !(await this.adapter.exists(safePath).catch(() => true));
      if (movedAnyway) return staged;
      await this.dropRecord(staged);
      throw new RemovalMoveError(safePath, err);
    }
    return staged;
  }

  /**
   * RFC daa1988f Ч2 — undo {@link stageRemoval}: move the copy back onto its
   * mount path. Refuses — overwriting nothing — when a folder appeared there
   * in the meantime: both are kept ({@link RemovalPathReappearedError}).
   */
  public async restoreRemoval(submodulePath: string, staged: string): Promise<void> {
    const safePath = validateVaultPathArg(submodulePath);
    const copy = validateVaultPathArg(staged);
    if (await this.adapter.exists(safePath)) throw new RemovalPathReappearedError(safePath, copy);
    await this.ensureParentDir(safePath);
    await this.adapter.rename(copy, safePath);
    await this.dropRecord(copy);
    await this.pruneRemovingRoot().catch(() => undefined);
  }

  /**
   * RFC daa1988f Ч2 — the copy passed its check: mark it checked (a rename),
   * then strip the `.gitmodules` stanza of the mount path (legacy hygiene;
   * after the rename, so a stop in between never strips the stanza of a folder
   * still pending — review r1 MEDIUM-7). A folder that appeared at the mount
   * path meanwhile stops it before any change: the copy stays pending
   * ({@link RemovalPathReappearedError}); a failed rename names the pending
   * copy ({@link RemovalMarkError}).
   *
   * @returns the checked copy's path.
   */
  public async markRemovalChecked(submodulePath: string, staged: string): Promise<string> {
    const safePath = validateVaultPathArg(submodulePath);
    const copy = validateVaultPathArg(staged);
    const tail = REMOVAL_TAIL.exec(copy);
    if (tail === null || tail[1] !== "pending") {
      throw new Error(`markRemovalChecked: ${copy} is not a copy moved for a removal`);
    }
    if (await this.adapter.exists(safePath)) throw new RemovalPathReappearedError(safePath, copy);
    const checked = `${copy.slice(0, tail.index)}.checked-${tail[2]}-${tail[3]}`;
    try {
      await this.adapter.rename(copy, checked);
    } catch (err) {
      throw new RemovalMarkError(safePath, copy, err);
    }
    await this.dropRecord(copy);
    await this.removeGitmodulesEntry(safePath).catch(() => undefined);
    return checked;
  }

  /**
   * RFC daa1988f Ч2 — delete a moved copy under `.exocortex/removing/`, then
   * the owner folder and `.exocortex/removing` itself when they are left empty
   * (an empty folder there is no leftover and no reason for a later sweep).
   */
  public async deleteRemovalCopy(copyPath: string): Promise<void> {
    const copy = validateVaultPathArg(copyPath);
    if (!copy.startsWith(`${REMOVING_ROOT}/`) || REMOVAL_TAIL.exec(copy) === null) {
      throw new Error(`deleteRemovalCopy: ${copy} is not a copy moved for a removal`);
    }
    if (await this.adapter.exists(copy)) await this.adapter.rmdir(copy, true);
    await this.dropRecord(copy);
    // Cosmetic: an empty owner folder left behind costs nothing and never
    // turns a done delete into "a copy was left".
    await this.pruneRemovingRoot().catch(() => undefined);
  }

  /**
   * Remove records whose copy is gone, empty owner folders under
   * `.exocortex/removing/`, then the root if empty.
   */
  public async pruneRemovingRoot(): Promise<void> {
    await pruneEmpty(this.adapter, REMOVING_ROOT, async (file) => {
      if (!file.endsWith(REMOVAL_RECORD_SUFFIX)) return false;
      const copy = file.slice(0, -REMOVAL_RECORD_SUFFIX.length);
      return !(await this.adapter.exists(copy));
    });
  }

  /**
   * RFC daa1988f Ч2 — the copies an interrupted removal left under
   * `.exocortex/removing/<owner>/`: each named with its state, the remover's
   * pid and time (only the TAIL of the name is read), and the record written
   * next to it (`null` — none or unreadable). Anything else is not listed.
   */
  public async listRemovalCopies(): Promise<RemovalCopy[]> {
    if (!(await this.adapter.exists(REMOVING_ROOT))) return [];
    const out: RemovalCopy[] = [];
    for (const ownerDir of (await this.adapter.list(REMOVING_ROOT)).folders) {
      const owner = ownerDir.slice(ownerDir.lastIndexOf("/") + 1);
      for (const copy of (await this.adapter.list(ownerDir)).folders) {
        const name = copy.slice(copy.lastIndexOf("/") + 1);
        const tail = REMOVAL_TAIL.exec(name);
        if (tail === null) continue;
        const path = `${REMOVING_ROOT}/${owner}/${name}`;
        out.push({
          path,
          owner,
          repo: name.slice(0, tail.index),
          state: tail[1] as "pending" | "checked",
          pid: Number(tail[2]),
          record: await this.readRecord(path),
        });
      }
    }
    return out;
  }

  /**
   * RFC daa1988f Ч2 (review r1 HIGH-1 of PR-2) — move a folder this switch
   * downloaded, and that now holds an edit, out of the mount path to
   * `.exocortex/kept/<owner>/<repo>-<time>`: no sync and no sweep looks there,
   * nothing deletes or returns it, and the path is named to the user.
   *
   * @returns the kept copy's path.
   */
  public async keepAside(submodulePath: string, time: number = Date.now()): Promise<string> {
    const safePath = validateVaultPathArg(submodulePath);
    const { owner, repo } = removalOwnerRepoOf(safePath);
    const kept = validateVaultPathArg(`${KEPT_ROOT}/${owner}/${repo}-${time}`);
    await this.ensureParentDir(kept);
    await this.adapter.rename(safePath, kept);
    return kept;
  }

  /**
   * RFC daa1988f Ч2 (review r1, decision A) — settle the downloads of this
   * vault that stopped before they finished: `.exocortex/staging/<owner>/<repo>`
   * with its marker `<repo>.json` (the layout and marker the CLI writes too, so
   * either side settles the other's). The download whose process still runs
   * is left alone. Staging still there ⇒ the download never reached its mount
   * path: staging and marker go. No staging and a non-empty mount folder ⇒ the
   * final rename happened: its base is recorded and the marker goes. Neither ⇒
   * the marker goes. An unreadable marker stays — a sync of the repository
   * stays refused — and is named.
   *
   * @returns one line per marker settled or named.
   */
  public async recoverInterruptedMounts(): Promise<string[]> {
    const notes: string[] = [];
    if (!(await this.adapter.exists(MOUNT_STAGING_ROOT))) return notes;
    for (const ownerDir of (await this.adapter.list(MOUNT_STAGING_ROOT)).folders) {
      const owner = ownerDir.slice(ownerDir.lastIndexOf("/") + 1);
      for (const file of (await this.adapter.list(ownerDir)).files) {
        if (!file.endsWith(".json")) continue;
        const repo = file.slice(file.lastIndexOf("/") + 1, -".json".length);
        const markerPath = mountMarkerPath(owner, repo);
        const marker = parseMountMarker(await this.adapter.read(markerPath).catch(() => null));
        if (marker === null) {
          notes.push(
            `the mount marker ${markerPath} cannot be read; ${owner}/${repo} is not synced while it exists — delete it by hand once assetspaces/${owner}/${repo} is checked`,
          );
          continue;
        }
        if (removerAlive(marker.pid)) continue;
        const staging = mountStagingPath(owner, repo);
        if (await this.adapter.exists(staging)) {
          await this.adapter.rmdir(staging, true);
          await this.adapter.remove(markerPath);
          notes.push(`an interrupted download of ${owner}/${repo} was discarded (it never reached ${marker.target})`);
        } else if (
          (await this.adapter.exists(marker.target)) &&
          (await this.adapter.list(marker.target).then((l) => l.files.length + l.folders.length > 0))
        ) {
          if (this.mountBaseStore !== undefined && marker.sha.length >= 7) {
            await this.mountBaseStore.set(marker.repoKey, marker.sha).catch(() => undefined);
          }
          await this.adapter.remove(markerPath);
          notes.push(`an interrupted download of ${owner}/${repo} had reached ${marker.target}; its base was recorded`);
        } else {
          await this.adapter.remove(markerPath);
        }
      }
    }
    await pruneEmpty(this.adapter, MOUNT_STAGING_ROOT, async () => false).catch(() => undefined);
    return notes;
  }

  /** Remove the record next to a moved copy, if there is one (best-effort). */
  private async dropRecord(copy: string): Promise<void> {
    const record = removalRecordPath(copy);
    try {
      if (await this.adapter.exists(record)) await this.adapter.remove(record);
    } catch {
      /* a stale record is pruned with its folder */
    }
  }

  /** The record next to a moved copy; `null` — none or unreadable. */
  private async readRecord(copy: string): Promise<RemovalRecord | null> {
    const record = removalRecordPath(copy);
    try {
      return (await this.adapter.exists(record)) ? parseRemovalRecord(await this.adapter.read(record)) : null;
    } catch {
      return null;
    }
  }

  /** Create the parent chain of a vault-relative path (rename needs it present). */
  private async ensureParentDir(vaultRelPath: string): Promise<void> {
    const segments = vaultRelPath.split("/");
    segments.pop();
    let acc = "";
    for (const seg of segments) {
      acc = acc.length === 0 ? seg : `${acc}/${seg}`;
      if (!(await this.adapter.exists(acc))) await this.adapter.mkdir(acc);
    }
  }

  /**
   * List the currently-mounted AssetSpaces by enumerating the canonical
   * `assetspaces/<owner>/<repo>` folders on disk and reconstructing each URL
   * with {@link deriveUrl} (RFC 0005 Phase 1 — replaces reading the
   * `.gitmodules` URL-registry, which a git-free vault no longer writes). A
   * folder that is present on disk IS a mounted (or clone-needs-fetch, present-
   * but-empty) AssetSpace; its URL is `https://github.com/<owner>/<repo>`.
   *
   * Only canonical two-level Maven paths are returned: a non-conforming folder
   * (one level, or an out-of-charset / traversal segment) yields
   * `deriveUrl → null` and is **skipped** (it cannot be a github AssetSpace —
   * RFC 0005 §10.1; legacy flat mounts are deprecated, #3538). A missing
   * `assetspaces/` dir yields `[]`.
   *
   * ⚠ **Known limitation (deprecated layout).** The enum assumes the canonical
   * Maven shape `assetspaces/<owner>/<repo>/...`. A pre-#3538 **flat** mount
   * (`assetspaces/<repo>/...`) whose content sits in a namespace subdir would
   * have its `assetspaces/<repo>/<namespace>` read as a fake `<owner>/<repo>`
   * pair — there is no cheap filesystem signal to tell a flat repo from an
   * owner. This only affects the «Unmount» picker on a vault still carrying a
   * deprecated flat mount (apply-profile + ExoSync are descriptor/presence
   * sourced and never call this; `fetchTrackedAssetSpaces` only clones in
   * clone-needs-fetch, where a flat-with-content mount is already `bootstrapped`
   * and so never re-fetched). On canonical (EKA) vaults every AssetSpace is
   * two-level, so this does not arise; migrate any flat mount per #3538.
   *
   * Used by the cross-platform Bootstrap / Add-AssetSpace flow
   * ({@link BootstrapAssetSpaceCommands}) to classify the vault state (empty vs
   * clone-needs-fetch vs bootstrapped) and by «Unmount assetspace» to list what
   * is mounted — all without the desktop-only `GitSubmoduleOps` and without any
   * `.gitmodules` sidecar.
   */
  public async listMountedAssetSpaces(): Promise<GitmodulesEntry[]> {
    const out: GitmodulesEntry[] = [];
    if (!(await this.adapter.exists(ASSETSPACES_DIR))) return out;
    let owners: { files: string[]; folders: string[] };
    try {
      owners = await this.adapter.list(ASSETSPACES_DIR);
    } catch {
      return out;
    }
    for (const ownerDir of owners.folders) {
      let repos: { files: string[]; folders: string[] };
      try {
        repos = await this.adapter.list(ownerDir);
      } catch {
        continue; // unreadable owner dir — skip, keep enumerating
      }
      for (const repoDir of repos.folders) {
        const url = deriveUrl(repoDir);
        if (url === null) continue; // non-conforming → not a github AssetSpace
        out.push({ submodulePath: repoDir, url });
      }
    }
    return out;
  }

  // ───────────────────────────── ports ─────────────────────────────

  /**
   * Rate-limit-gated `requestUrl` tarball fetch. The PAT (D3 REST-push reuse)
   * lives inside `client`; an insufficient scope surfaces as a redacted HTTP
   * 401/404 from `fetchTarballBuffer`.
   */
  private httpPort(): AssetSpaceHttpClient {
    const client = this.client;
    return {
      async fetchTarball(owner, repo, ref): Promise<Uint8Array> {
        // Pre-flight rate-limit gate — fetchTarballBuffer is one REST call.
        await client.ensureRateLimit(1);
        const blob = await client.fetchTarballBuffer(owner, repo, ref);
        return new Uint8Array(blob);
      },
    };
  }

  /**
   * `vault.adapter`-backed file-system port. `materialize()` keeps this
   * adapter's historic **additive direct-write** strategy verbatim (ensure the
   * mount folder + each parent chain, then `writeBinary` each file).
   */
  private fsPort(
    guard: {
      intoFreePathOnly?: boolean;
      shouldContinue?: () => boolean;
      onWriteStart?: () => void;
      onFileWritten?: (relPath: string, content: Uint8Array) => void;
      throughStaging?: boolean;
    } = {},
  ): FileSystemPort {
    const ensureParent = (p: string): Promise<void> => this.ensureParentDir(p);
    const adapter = this.adapter;
    return {
      exists: (p) => adapter.exists(p),
      read: (p) => adapter.read(p),
      write: (p, c) => adapter.write(p, c),
      removeDir: (p) => adapter.rmdir(p, true),
      async materialize(
        targetPath: string,
        files: MountFile[],
        onFileWritten?: (processed: number) => void,
        revision?: { sha: string },
      ): Promise<number> {
        const ensureDir = async (dir: string): Promise<void> => {
          if (dir.length === 0) return;
          if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
        };
        const created = new Set<string>([targetPath]);
        const ensureDirChain = async (dir: string): Promise<void> => {
          if (dir.length === 0 || created.has(dir)) return;
          const parent = parentDir(dir);
          if (parent.length > 0) await ensureDirChain(parent);
          if (!created.has(dir)) {
            await ensureDir(dir);
            created.add(dir);
          }
        };

        // bug 48199d43 (review HIGH-1) — the last moment before the first write:
        // a folder that appeared during the download is not ours to write over.
        if (guard.intoFreePathOnly === true && (await adapter.exists(targetPath))) {
          throw new MountPathOccupiedError(targetPath);
        }
        if (guard.shouldContinue !== undefined && !guard.shouldContinue()) {
          throw new MountAbortedError(targetPath, 0);
        }
        // RFC daa1988f Ч2 — through staging: the files go to
        // `.exocortex/staging/<owner>/<repo>` under the marker, then one rename.
        let root = targetPath;
        let marker: { path: string; staging: string } | null = null;
        if (guard.throughStaging === true) {
          const { owner, repo } = removalOwnerRepoOf(targetPath);
          const staging = mountStagingPath(owner, repo);
          const markerPath = mountMarkerPath(owner, repo);
          if ((await adapter.exists(staging)) || (await adapter.exists(markerPath))) {
            throw new MountInterruptedEarlierError(`${owner}/${repo}`, markerPath);
          }
          guard.onWriteStart?.();
          const record: MountMarker = {
            version: 1,
            host: GITHUB_HOST,
            owner,
            repo,
            sha: revision?.sha ?? "",
            treeId: "",
            target: targetPath,
            repoKey: `${owner}/${repo}#${SYNC_BRANCH}`,
            startedAt: new Date().toISOString(),
            pid: removerPid(),
          };
          await ensureDirChain(parentDir(markerPath));
          await adapter.write(markerPath, JSON.stringify(record, null, 2));
          root = staging;
          marker = { path: markerPath, staging };
        } else {
          guard.onWriteStart?.();
        }
        let count = 0;
        try {
          if (parentDir(root).length > 0) await ensureDirChain(parentDir(root));
          await ensureDir(root);
          created.add(root);
          for (const file of files) {
            if (guard.shouldContinue !== undefined && !guard.shouldContinue()) {
              throw new MountAbortedError(targetPath, count);
            }
            const target = `${root}/${file.relPath}`;
            // Defense-in-depth — the core already rejected `..` / non-wrapper
            // entries; confirm the joined target stays under the mount folder.
            if (target !== root && !target.startsWith(root + "/")) {
              throw new Error(
                `RestAssetSpaceMount.materialize: entry "${file.relPath}" escapes mount folder "${targetPath}"`,
              );
            }
            const parent = parentDir(target);
            if (parent.length > 0) await ensureDirChain(parent);
            await adapter.writeBinary(target, toArrayBuffer(file.content));
            guard.onFileWritten?.(file.relPath, file.content);
            count++;
            // Per-file install progress tick (al-mount-observability) — the core
            // throttles this to every N files for a large AssetSpace.
            onFileWritten?.(count);
          }
          if (marker !== null) {
            if (guard.shouldContinue !== undefined && !guard.shouldContinue()) {
              throw new MountAbortedError(targetPath, count);
            }
            // The mount path is checked again right before the rename: what
            // appeared there during the download is not ours to replace.
            if (await adapter.exists(targetPath)) throw new MountPathOccupiedError(targetPath);
            await ensureParent(targetPath);
            await adapter.rename(marker.staging, targetPath);
          }
        } catch (err) {
          // A failed download removes its own staging and marker; an abandoned
          // one touches nothing (a newer switch may be using the same staging
          // path) — the next sweep settles it.
          if (marker !== null && !(err instanceof MountAbortedError)) {
            try {
              if (await adapter.exists(marker.staging)) await adapter.rmdir(marker.staging, true);
              await adapter.remove(marker.path);
              await pruneEmpty(adapter, MOUNT_STAGING_ROOT, async () => false);
            } catch {
              // The marker stays: a sync of the repository stays refused until
              // the next sweep discards the staging folder. Named by the caller
              // (the message of the error is kept as it is).
              if (typeof err === "object" && err !== null) {
                Object.assign(err, { stagingLeft: marker.staging });
              }
            }
          }
          throw err;
        }
        return count;
      },
    };
  }

  // ───────────────────────────── .gitmodules cleanup (legacy) ─────────────────

  /**
   * Strip a `.gitmodules` stanza over `vault.adapter`, reusing the shared
   * {@link stripGitmodulesEntry} text transform. No-op when `.gitmodules` is
   * absent or has no matching stanza. RFC 0005 Phase 1 stops *writing*
   * `.gitmodules`, but {@link unmount} still strips a *pre-existing* legacy
   * stanza (vaults bootstrapped on an older plugin version) — pure hygiene.
   */
  private async removeGitmodulesEntry(submodulePath: string): Promise<void> {
    if (!(await this.adapter.exists(GITMODULES))) return;
    const original = await this.adapter.read(GITMODULES);
    const rewritten = stripGitmodulesEntry(original, submodulePath);
    if (rewritten === original) return;
    await this.adapter.write(GITMODULES, rewritten);
  }
}

/** RFC daa1988f Ч2 — where an edited download of a failed switch is kept (named, never swept). */
export const KEPT_ROOT = ".exocortex/kept";

/** RFC daa1988f Ч2 (review r1 HIGH-2) — the record next to a moved copy: `<copy>.json`. */
export const REMOVAL_RECORD_SUFFIX = ".json";

/** What a removal recorded next to its moved copy, before the move. */
export interface RemovalRecord {
  version: 1;
  /** Watermark key of the repository (`owner/repo#branch`). */
  repoKey: string;
  /** The repository's `lastSyncedSha` at the move; `null` — it had no watermark. */
  lastSyncedSha: string | null;
  movedAt: string;
}

/** One copy under `.exocortex/removing/`. */
export interface RemovalCopy {
  path: string;
  owner: string;
  repo: string;
  state: "pending" | "checked";
  pid: number;
  /** The record written next to it before the move; `null` — none or unreadable. */
  record: RemovalRecord | null;
}

export const removalRecordPath = (copy: string): string => `${copy}${REMOVAL_RECORD_SUFFIX}`;

export function parseRemovalRecord(text: string | null): RemovalRecord | null {
  if (text === null) return null;
  try {
    const r = JSON.parse(text) as Partial<RemovalRecord> | null;
    if (
      r === null ||
      typeof r !== "object" ||
      r.version !== 1 ||
      typeof r.repoKey !== "string" ||
      (r.lastSyncedSha !== null && typeof r.lastSyncedSha !== "string")
    ) {
      return null;
    }
    return r as RemovalRecord;
  } catch {
    return null;
  }
}

/**
 * Remove, bottom-up under `root`, the files `drop` accepts and the folders
 * left empty, `root` included when it ends empty.
 */
async function pruneEmpty(
  adapter: DataAdapter,
  root: string,
  drop: (file: string) => Promise<boolean>,
): Promise<void> {
  if (!(await adapter.exists(root))) return;
  const visit = async (dir: string): Promise<boolean> => {
    const listed = await adapter.list(dir);
    let left = 0;
    for (const f of listed.files) {
      if (await drop(f)) await adapter.remove(f);
      else left++;
    }
    for (const d of listed.folders) {
      if (await visit(d)) await adapter.rmdir(d, false);
      else left++;
    }
    return left === 0;
  };
  if (await visit(root)) await adapter.rmdir(root, false);
}

/** iPhone: no process id — a value no live process has (the CLI reads it as gone). */
export const NO_PROCESS_REMOVER_PID = 2147483647;

/**
 * RFC daa1988f Ч2 — the pid a removal writes into its moved copy's name: the
 * renderer's on the desktop (the CLI leaves the copy alone while Obsidian
 * runs), {@link NO_PROCESS_REMOVER_PID} where there is no process id. Never 0
 * or 1: the CLI reads pid 0 as alive.
 */
export function removerPid(): number {
  const pid = (globalThis as { process?: { pid?: unknown } }).process?.pid;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 ? pid : NO_PROCESS_REMOVER_PID;
}

/**
 * Whether the remover `pid` still runs: a copy of a live process is a removal
 * in progress (the CLI's, on the desktop). This process and the iPhone value
 * are never "another live remover"; without `process.kill` (iPhone) nothing is.
 */
export function removerAlive(pid: number): boolean {
  if (pid === removerPid() || pid === NO_PROCESS_REMOVER_PID) return false;
  const kill = (globalThis as { process?: { kill?: (pid: number, signal: number) => unknown } }).process?.kill;
  if (typeof kill !== "function") return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === "EPERM";
  }
}

/** How {@link RestAssetSpaceMount.unmount} checks and stops. */
export interface RemovalOptions {
  /**
   * What a removal of the folder would lose right now (no request) — asked
   * before the move and of the moved copy. Absent: nothing is checked.
   */
  lossesOf?: (dir: string) => Promise<RemovalLoss[]>;
  /** Asked before every change; `false` stops with {@link MountAbortedError}. */
  shouldContinue?: () => boolean;
  /**
   * The repository's `lastSyncedSha` now (`null` — no watermark), recorded
   * next to the moved copy; absent — unknown: the copy is never moved back
   * by the sweep.
   */
  lastSyncedSha?: string | null;
  /** Test seams — the pid and time written into the moved copy's name. */
  pid?: number;
  time?: number;
}

/** What a removal left behind. */
export interface RemovalOutcome {
  /** A checked copy under `.exocortex/removing/` whose delete failed (the next sweep deletes it). */
  leftCopy: string | null;
}

/**
 * RFC daa1988f Ч2 — a file not on the remote was found right before the
 * removal (`kept`: nothing moved) or in the moved copy (`moved-back`: the
 * folder is back on its mount path). Nothing after it runs.
 */
export class RemovalChangedError extends Error {
  constructor(
    readonly mountPath: string,
    readonly losses: RemovalLoss[],
    readonly stage: "kept" | "moved-back",
  ) {
    super(
      `"${mountPath}" was ${stage === "kept" ? "not removed" : "moved back"}: ${losses.length} file(s) not on the remote ${stage === "kept" ? "appeared after the check" : "appeared while it was being removed"} — ${describeRemovalLosses(losses)}`,
    );
    this.name = "RemovalChangedError";
  }
}

/**
 * RFC daa1988f Ч2 — a download of this repository stopped earlier and was not
 * settled yet (its staging folder or marker is still there): nothing is
 * written; the next switch's sweep settles it.
 */
export class MountInterruptedEarlierError extends Error {
  constructor(
    readonly name_: string,
    readonly markerPath: string,
  ) {
    super(
      `an earlier download of ${name_} stopped before it finished and is not settled yet (${markerPath}); repeat the switch — it settles that download first`,
    );
    this.name = "MountInterruptedEarlierError";
  }
}

/**
 * RFC daa1988f Ч2 (review r1 MEDIUM-6) — the moved copy was checked but could
 * not be marked checked: the folder is NOT on its mount path; the copy stays
 * pending under `.exocortex/removing/` and is named.
 */
export class RemovalMarkError extends Error {
  constructor(
    readonly mountPath: string,
    readonly copyPath: string,
    readonly reason: unknown,
  ) {
    super(
      `"${mountPath}" was moved to "${copyPath}" but could not be marked checked (${reason instanceof Error ? reason.message : String(reason)}); the copy is kept there and a sync of the repository is refused until it is moved back or deleted by hand`,
    );
    this.name = "RemovalMarkError";
  }
}

/** RFC daa1988f Ч2 — the folder could not be moved to `.exocortex/removing/`: it is where it was. */
export class RemovalMoveError extends Error {
  constructor(
    readonly mountPath: string,
    readonly reason: unknown,
  ) {
    super(
      `"${mountPath}" could not be moved to ${REMOVING_ROOT}/ (${reason instanceof Error ? reason.message : String(reason)}); it is where it was and nothing was deleted`,
    );
    this.name = "RemovalMoveError";
  }
}

/**
 * RFC daa1988f Ч2 — a folder appeared at the mount path while its moved copy
 * under `.exocortex/removing/` was being checked. Both are kept: a sync of the
 * vault would delete on the remote every file the new folder lacks.
 */
export class RemovalPathReappearedError extends Error {
  constructor(
    readonly mountPath: string,
    readonly copyPath: string,
  ) {
    super(
      `a new folder appeared at "${mountPath}" while its copy at "${copyPath}" was being checked; both are kept — do not sync the vault until this is resolved by hand: a sync would delete on the remote every file the new folder lacks`,
    );
    this.name = "RemovalPathReappearedError";
  }
}

/**
 * bug 48199d43 (review HIGH-1) — a network mount refused to write onto a mount
 * path that was free when the plan was made and is occupied now: something
 * wrote there while the confirm card was open or while the tarball was being
 * downloaded. Thrown BEFORE the first byte is written, so the folder at that
 * path is not this mount's, and a rollback must leave it alone.
 */
export class MountPathOccupiedError extends Error {
  constructor(public readonly submodulePath: string) {
    super(
      `mount: refusing to mount onto "${submodulePath}" — the folder appeared after the plan was made; nothing was written to it`,
    );
    this.name = "MountPathOccupiedError";
  }
}

/**
 * bug 48199d43 (review MEDIUM-4) — {@link RestAssetSpaceMount.park} or
 * {@link RestAssetSpaceMount.unpark} refused BEFORE moving anything. The two
 * paths are carried so the caller can name both copies: a refusal of this kind
 * always leaves a folder somewhere the user has to look at by hand.
 */
export class ParkingConflictError extends Error {
  constructor(
    public readonly reason: "nothing-parked" | "mount-path-occupied" | "parked-copy-exists",
    public readonly mountPath: string,
    public readonly parkedPath: string,
    message: string,
  ) {
    super(message);
    this.name = "ParkingConflictError";
  }
}

/**
 * bug 48199d43 (review round 2) — a network mount stopped before a write
 * because its caller said not to continue (`shouldContinue` returned false:
 * the profile apply that started it was abandoned by the watchdog and a newer
 * apply has started). `written` files were already on disk.
 */
export class MountAbortedError extends Error {
  constructor(
    public readonly submodulePath: string,
    public readonly written: number,
  ) {
    super(
      `mount: stopped writing "${submodulePath}" after ${written} file(s) — the apply that started it was abandoned`,
    );
    this.name = "MountAbortedError";
  }
}

/** Parent directory of a vault-relative path; `""` if top-level. */
function parentDir(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "" : p.slice(0, i);
}

/**
 * Convert a `Uint8Array` (possibly a view over a larger buffer, as the tarball
 * parser may emit) into a standalone `ArrayBuffer` for `DataAdapter.writeBinary`.
 */
function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(
    u8.byteOffset,
    u8.byteOffset + u8.byteLength,
  ) as ArrayBuffer;
}
