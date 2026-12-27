import { App, TFile, EventRef, parseYaml } from "obsidian";
import {
  InMemoryTripleStore,
  NoteToRDFConverter,
  ApplicationErrorHandler,
  RDFSInferenceEngine,
  NonInheritablePropertyRegistry,
  PropertyCardinalityRegistry,
  PrototypeChainMaterializer,
  INFERRED_GRAPH,
  Namespace,
  NetworkError,
  ServiceError,
  isPathExcluded,
  normaliseExcludedFolders,
  discoverFileSpaceExclusions,
  frontmatterDeclaresFileSpace,
  type FileSpaceDiscoveryResult,
  type ILogger,
  type INotificationService,
  type IFile,
  IRI,
  frontmatterBlockBody,
  type DomainTriple,
  rdfTripleKey,
} from "@kitelev/exocortex-core";
import { ObsidianVaultAdapter } from '@plugin/adapters/ObsidianVaultAdapter';
import { LoggerFactory } from '@plugin/adapters/logging/LoggerFactory';
import { FileTripleContributionIndex } from './FileTripleContributionIndex';

/**
 * Outcome of the last FULL vault walk (Issue #3472).
 *
 * `total`/`indexed`/`skipped` come straight from
 * `NoteToRDFConverter.convertVaultWithValidation().summary` — `skipped` is
 * the Issue #3468 aggregated counter (invariant violations + invalid IRIs),
 * NOT a second parallel metric. `durationMs` covers the whole rebuild
 * (convertVault + addAll + inference), including retry attempts of the
 * indexer-internal `executeWithRetry` — it reports how long the user
 * actually waited, not how long the last attempt took. Known limitation:
 * `SPARQLQueryService` wraps `initialize()`/`refresh()` in a SECOND
 * `executeWithRetry`; if the inner layer exhausts its retries and the
 * outer layer re-invokes, the timer restarts and only the last outer
 * attempt is measured. `finishedAt` lets callers reject stats from a walk
 * that completed before THEIR walk was initiated (stale-stats guard for
 * the coalesced-refresh path).
 */
export interface VaultWalkStats {
  readonly total: number;
  readonly indexed: number;
  readonly skipped: number;
  readonly durationMs: number;
  readonly finishedAt: number;
}

export class VaultRDFIndexer {
  private tripleStore: InMemoryTripleStore;
  private converter: NoteToRDFConverter;
  private contributions = new FileTripleContributionIndex();
  /** All mutations of the store and its source ledger share one writer. */
  private mutationTail: Promise<void> = Promise.resolve();
  /** Disk wins over metadataCache for synced paths, including later refreshes. */
  private readonly diskAuthoritativePaths = new Set<string>();
  /** Inference writes to the default graph as well as named graphs. */
  private readonly inferredTriples = new Map<string, DomainTriple>();
  private vaultAdapter: ObsidianVaultAdapter;
  private isInitialized = false;
  private initializationInFlight: Promise<void> | null = null;
  private eventRefs: EventRef[] = [];
  private errorHandler: ApplicationErrorHandler;
  private logger: ILogger;
  /**
   * Snapshot of vault-relative folder prefixes whose files must not be
   * indexed. The plugin's settings tab passes the current list through the
   * constructor; this instance keeps a frozen copy so per-event handlers
   * (modify/rename/create) honour the same set as the initial walk.
   */
  private readonly excludedFolders: string[];
  /**
   * FileSpace mount prefixes derived from vault `exo__FileSpace`
   * declarations (onto-RFC 18808c73 Phase 5) — kept in sync with the latest
   * walk so live-edit events honour the same skip as `convertVault*`.
   * Unlike `excludedFolders` these are NOT settings — they re-derive from
   * RDF declarations on every walk and on declaration edits.
   */
  private fileSpacePrefixes: string[] = [];
  /** Vault paths of the FileSpace declaration assets themselves. */
  private fileSpaceDeclarations = new Set<string>();
  /**
   * In-flight full-reindex latch. Event handlers are fire-and-forget; a
   * declaration-triggered `refresh()` clears and rebuilds the whole store,
   * so concurrent per-file updates during that window would race
   * clear()/addAll() (duplicate or lost triples). Handlers await the
   * latch and RETURN — the refresh re-reads the current vault state, so
   * their work is already covered.
   */
  private refreshInFlight: Promise<void> | null = null;
  /**
   * Stats of the last completed FULL walk (initialize/refresh) — null until
   * the first walk succeeds. Incremental per-file updates do not touch it.
   * Consumed by the one-shot «indexing complete» notice (Issue #3472).
   */
  private lastWalkStats: VaultWalkStats | null = null;
  /**
   * Full rebuilds (`refresh()`) that completed — each leaves a complete store
   * (RFC 9821a379 decision 7: any successful full walk makes the index stable).
   */
  private completedRefreshes = 0;

  /**
   * Told which file was deleted, once the deletion has changed the store (RFC
   * 9821a379 AC10, ticket 058bad52 — founder's decision 2026-10-30: an open
   * page re-renders when a note its query reads is deleted). Only deletions
   * that changed the store: an edit re-renders through
   * `metadataCache.on("changed")`, and a file without triples (an
   * attachment, an excluded folder) changes no query answer.
   */
  private readonly fileRemovedListeners = new Set<(path: string) => void>();

  /**
   * Periodic per-file progress sink for FULL walks (#al-activitylog-progress).
   * Forwarded into `convertVaultWithValidation({ onProgress })` from both
   * `initialize()` and `refresh()` so a long cold-start index AND a
   * profile-apply reindex both visibly advance in the activity log. Optional —
   * omitted in unit tests / non-plugin contexts. Per-file incremental updates
   * (`updateFile`) deliberately do NOT emit (single-file, instant).
   */
  private readonly onIndexProgress?: (processed: number, total: number) => void;

  constructor(
    private app: App,
    logger?: ILogger,
    notifier?: INotificationService,
    excludedFolders: string[] = [],
    /** Injectable clock for deterministic duration tests. */
    private readonly now: () => number = () => Date.now(),
    onIndexProgress?: (processed: number, total: number) => void,
  ) {
    this.onIndexProgress = onIndexProgress;
    this.tripleStore = new InMemoryTripleStore();
    this.vaultAdapter = new ObsidianVaultAdapter(
      app.vault,
      app.metadataCache,
      app
    );
    this.converter = new NoteToRDFConverter(this.vaultAdapter, logger || LoggerFactory.create("NoteToRDFConverter"));
    this.excludedFolders = normaliseExcludedFolders(excludedFolders);

    const defaultLogger = LoggerFactory.create("VaultRDFIndexer");
    this.logger = logger || {
      debug: defaultLogger.debug.bind(defaultLogger),
      info: defaultLogger.info.bind(defaultLogger),
      warn: defaultLogger.warn.bind(defaultLogger),
      error: defaultLogger.error.bind(defaultLogger),
    };

    const defaultNotifier: INotificationService = {
      info: () => {},
      warn: () => {},
      error: () => {},
      success: () => {},
      confirm: async () => false,
    };

    this.errorHandler = new ApplicationErrorHandler(
      {},
      this.logger,
      notifier || defaultNotifier
    );
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) return;
    if (this.initializationInFlight !== null) return this.initializationInFlight;
    // Prepare the cold walk outside the writer: command-binding lazy loads
    // must remain available before the full vault is indexed.
    const run = this.initializeFromWalk();
    this.initializationInFlight = run;
    try {
      await run;
    } finally {
      this.initializationInFlight = null;
    }
  }

  private async initializeFromWalk(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    try {
      const startedAt = this.now();
      const walkConverter = new NoteToRDFConverter(this.vaultAdapter, this.logger);
      const result = await this.errorHandler.executeWithRetry(
        () => this.walkWithContributions([], walkConverter, false),
        { context: "VaultRDFIndexer.initialize", operation: "convertVault" }
      );
      await this.serializeMutation(async () => {
        // Re-read synced paths at commit time: a sync may finish during walk.
        await this.replayDiskContributions(result.contributions, result.walk.fileSpaces.prefixes);
        // Early lazy loads may have read newer metadata than the staged
        // cold walk. Re-read just those already-published paths before
        // committing its ledger, without blocking lazy loads during walk.
        await this.replayEarlyContributions(result.contributions, result.walk.fileSpaces.prefixes);
        this.applyFileSpaceDiscovery(result.walk.fileSpaces);
        if (this.contributions.size > 0) {
          // Discard only obsolete explicit assertions from early lazy loads,
          // not independent runtime status triples in the shared store.
          await this.tripleStore.removeAll(
            this.contributions.allTriples().filter((triple) => !result.contributions.hasSource(triple)),
          );
        }
        await this.tripleStore.addAll(result.contributions.allTriples());
        this.contributions = result.contributions;
        await this.runInference();
        this.recordWalkStats(result.walk.summary, startedAt);
        this.registerEventListeners();
        this.isInitialized = true;
      });
    } catch (error) {
      throw new ServiceError("failed to initialize vault rdf indexer", {
        service: "VaultRDFIndexer",
        operation: "initialize",
        originalError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(operation);
    this.mutationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async walkWithContributions(
    additionalDiskPaths: readonly string[] = [],
    converter = this.converter,
    replayDisk = true,
  ) {
    const contributions = new FileTripleContributionIndex();
    let observed = 0;
    const result = await converter.convertVaultWithValidation({
      excludedFolders: this.excludedFolders,
      onProgress: this.onIndexProgress,
      onFileTriples: (file, triples) => {
        contributions.replace(file.path, triples);
        observed += triples.length;
      },
    });
    // onFileTriples is a best-effort observer for other callers. Here its
    // completeness is mandatory: otherwise a later purge could leak edges.
    if (observed !== result.triples.length) {
      throw new Error("Incomplete file triple provenance after vault walk");
    }
    // Prepare the authoritative replay before mutating the visible store.
    // If reading a synced file fails, the prior complete store and ledger
    // remain intact rather than publishing a stale cache-only rebuild.
    if (replayDisk) {
      await this.replayDiskContributions(contributions, result.fileSpaces.prefixes, additionalDiskPaths);
    }
    return { walk: result, contributions };
  }

  private async replayDiskContributions(
    contributions: FileTripleContributionIndex,
    prefixes: string[],
    additionalDiskPaths: readonly string[] = [],
  ): Promise<void> {
    const paths = new Set([...this.diskAuthoritativePaths, ...additionalDiskPaths]);
    for (const path of paths) {
      if (!path.endsWith(".md")) continue;
      const triples = await this.convertDiskContribution(path, prefixes);
      contributions.replace(path, triples);
    }
  }

  private async replayEarlyContributions(
    result: FileTripleContributionIndex,
    prefixes: string[],
  ): Promise<void> {
    const files: IFile[] = [];
    for (const path of this.contributions.paths()) {
      if (this.diskAuthoritativePaths.has(path)) continue;
      // Drop staged contributions for deleted or newly-invalid files.
      // A validated subset walk will replace only accepted candidates.
      result.replace(path, []);
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) files.push(file as IFile);
    }
    if (files.length === 0) return;
    let observed = 0;
    const replay = await this.converter.convertVaultWithValidation({
      files,
      excludedFolders: this.excludedFolders,
      fileSpacePrefixes: prefixes,
      onFileTriples: (file, triples) => {
        result.replace(file.path, triples);
        observed += triples.length;
      },
    });
    if (observed !== replay.triples.length) {
      throw new Error("Incomplete file triple provenance after early replay");
    }
  }

  private registerEventListeners(): void {
    this.eventRefs.push(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) {
          void (async () => {
            try {
              await this.updateFile(file);
            } catch (error) {
              this.handleFileError("modify", file.path, error);
            }
          })();
        }
      })
    );

    this.eventRefs.push(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) {
          void (async () => {
            try {
              await this.removeFile(file);
            } catch (error) {
              this.handleFileError("delete", file.path, error);
            }
          })();
        }
      })
    );

    this.eventRefs.push(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile) {
          void (async () => {
            try {
              await this.updateFile(file);
            } catch (error) {
              this.handleFileError("create", file.path, error);
            }
          })();
        }
      })
    );

    this.eventRefs.push(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) {
          void (async () => {
            try {
              await this.renameFile(file, oldPath);
            } catch (error) {
              this.handleFileError("rename", file.path, error, { oldPath });
            }
          })();
        }
      })
    );
  }

  private handleFileError(
    operation: string,
    filePath: string,
    error: unknown,
    context?: Record<string, unknown>
  ): void {
    const networkError = new NetworkError(
      `failed to ${operation} file in rdf index`,
      {
        service: "VaultRDFIndexer",
        operation,
        filePath,
        ...context,
        originalError: error instanceof Error ? error.message : String(error),
      }
    );
    this.errorHandler.handle(networkError);
  }

  async updateFile(file: TFile): Promise<void> {
    if (this.refreshInFlight !== null) {
      await this.refreshInFlight;
      // A synced path's disk replay may already have read its old state
      // when a live edit arrives. Reapply that event behind the rebuild.
      if (!this.diskAuthoritativePaths.has(file.path)) return;
    }
    return this.serializeMutation(() => this.updateFileUnderLock(file));
  }

  private async updateFileUnderLock(file: TFile): Promise<void> {
    if (file.extension !== "md") {
      return;
    }

    // A FileSpace declaration changed or appeared — recompute the exclusion
    // set. A changed mount set requires a full reindex: newly-excluded
    // content must be purged AND previously-excluded files may need
    // indexing (declaration removed/retargeted). `refresh()` re-derives
    // the discovery itself, so this returns right after.
    if (
      this.fileSpaceDeclarations.has(file.path) ||
      this.isFileSpaceDeclaration(file)
    ) {
      if (await this.rediscoverFileSpaces()) {
        await this.refreshUnderLock();
        return;
      }
    }

    // The low-level adapter may have advanced beyond metadataCache. Subsequent
    // live edits to a synced path must not regress to cached frontmatter.
    if (this.diskAuthoritativePaths.has(file.path)) {
      await this.updateFileFromDisk(file.path);
      await this.runInference();
      return;
    }

    // Honour folder-exclusion settings for live-edit events too. Without
    // this guard a file inside an excluded folder would still be indexed
    // when the user edited it (the initial walk in `initialize()` excludes
    // it, but `vault.on("modify")` would re-introduce it). To keep the
    // store consistent with the configured exclusion set we also remove
    // any stale triples that may exist for the path (e.g. files that were
    // indexed before the user added their folder to the exclusion list).
    if (isPathExcluded(file.path, this.excludedFolders)) {
      await this.removeFileTriples(file.path);
      return;
    }

    // FileSpace skip for live edits (onto-RFC 18808c73 Phase 5): content
    // inside a FileSpace mount must never (re-)enter the triple store.
    if (isPathExcluded(file.path, this.fileSpacePrefixes)) {
      await this.removeFileTriples(file.path);
      return;
    }

    // Issue #3936: a reified `exo__Statement` note emits a materialized LOGICAL
    // EDGE `<subject> <predicate> <object>` (convertLegacyNote, EKA D5) whose
    // SUBJECT is the statement's referent — NOT this file's IRI. So the
    // incremental path below (`removeFileTriples` is subject-scoped to the file
    // IRI) cannot purge the OLD edge on re-index, leaving it stale alongside the
    // freshly-emitted one after any edit to the statement's subject/predicate/
    // object. A graph edit is graph-wide; mirror the FileSpace-declaration
    // branch above and do a full `refresh()` (clear + rebuild), which purges the
    // stale edge. Detected from the CURRENT (pre-edit) store state — the file
    // still carries its `exo:Statement_subject` triple there (req ebbe3db4: the
    // slot, not `rdf:type exo#Statement`, so a SUBCLASS statement is caught too)
    // — so this also covers the removal case
    // (edited to no longer be a statement, whose old edge would otherwise
    // linger). Reified statements are rare, so the full-refresh cost is
    // acceptable (same trade-off as the FileSpace branch). (Enum `rdf:type`
    // shadow triples are NOT covered here on purpose: they are globally-true,
    // idempotent facts about the enum instance, never stale-divergent. The A2
    // symbolic superclass edges the issue also cited do not exist on this
    // branch — their PR #3935 was closed, not merged.)
    if (await this.wasReifiedStatement(file.path)) {
      await this.refreshUnderLock();
      return;
    }

    await this.errorHandler.executeWithRetry(
      async () => {
        const fileIRI = new IRI(`obsidian://vault/${encodeURI(file.path)}`);
        const isPrototype = await this.hasInstances(fileIRI);

        const triples = await this.converter.convertNote(file as IFile);
        await this.replaceFileContribution(file.path, triples);

        if (isPrototype) {
          await this.runInference();
        }
      },
      { context: "VaultRDFIndexer.updateFile", filePath: file.path }
    );
  }

  private async hasInstances(fileIRI: IRI): Promise<boolean> {
    const prototypePredicate = Namespace.EXO.term("Asset_prototype");
    const instances = await this.tripleStore.match(undefined, prototypePredicate, fileIRI);
    return instances.length > 0;
  }

  /**
   * Issue #3936: is `path` CURRENTLY indexed as a reified `exo__Statement`?
   *
   * req ebbe3db4 (RFC 14217015 AC1c): recognised by the file's
   * `exo:Statement_subject` triple, NOT by `rdf:type exo#Statement`. A statement
   * whose class is a SUBCLASS of exo__Statement («Тезис» `exoization__Thesis`)
   * is typed by its own class, yet the converter materializes its edge too — the
   * type test would route it to the incremental path and leave the old edge
   * stale. The slot triple is a strict superset: the edge needs a resolved
   * subject, and that subject is exactly this triple's object. A slot carrier
   * that is not a statement at all also takes the full refresh — harmless, and
   * rare (every carrier in the live vaults, 2026-10-11, was a statement).
   *
   * A reified statement emits an extra materialized edge on a NON-file-IRI
   * subject that the subject-scoped `removeFileTriples` cannot evict, so an
   * incremental re-index leaves the OLD edge stale. Callers route such a file
   * to a full `refresh()` instead. Reading the PRE-mutation store state means
   * this also fires when a statement is edited to no longer BE a statement (its
   * old edge must still be purged) and when a statement is deleted.
   */
  private async wasReifiedStatement(path: string): Promise<boolean> {
    const fileIRI = new IRI(`obsidian://vault/${encodeURI(path)}`);
    const statementSubject = Namespace.EXO.term("Statement_subject");
    const slots = await this.tripleStore.match(fileIRI, statementSubject);
    return slots.length > 0;
  }

  /**
   * Subscribe to deletions that changed the store; the listener runs AFTER
   * the file's triples are gone (after the in-flight rebuild, if one was
   * running). Returns the unsubscribe function.
   */
  onFileRemoved(listener: (path: string) => void): () => void {
    this.fileRemovedListeners.add(listener);
    return () => {
      this.fileRemovedListeners.delete(listener);
    };
  }

  async removeFile(file: TFile): Promise<void> {
    if (await this.removeFileFromStore(file)) {
      this.notifyFileRemoved(file.path);
    }
  }

  private notifyFileRemoved(path: string): void {
    for (const listener of [...this.fileRemovedListeners]) {
      try {
        listener(path);
      } catch (error) {
        this.logger.warn("file-removed listener failed", {
          filePath: path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Drops a deleted file from the store; true when the store changed. */
  private async removeFileFromStore(file: TFile): Promise<boolean> {
    if (this.refreshInFlight !== null) {
      await this.refreshInFlight;
      // The rebuild lists the vault once, at its start: a file deleted after
      // the walk read it keeps its triples. Drop them below — unless the path
      // exists again (re-created; its own events index it).
      if (this.app.vault.getAbstractFileByPath(file.path) !== null) {
        return false;
      }
    }
    return this.serializeMutation(() => this.removeFileUnderLock(file));
  }

  private async removeFileUnderLock(file: TFile): Promise<boolean> {
    // Deleting a FileSpace declaration un-excludes its mount — previously
    // skipped files must be indexed, which only a full reindex can do.
    if (this.fileSpaceDeclarations.has(file.path)) {
      if (await this.rediscoverFileSpaces()) {
        await this.refreshUnderLock();
        return true;
      }
    }
    // Issue #3936: deleting a reified exo__Statement leaves its materialized
    // logical edge (non-file-IRI subject) stale — subject-scoped
    // removeFileTriples cannot evict it. Full refresh purges it (same rationale
    // as updateFile).
    if (!this.diskAuthoritativePaths.has(file.path) && await this.wasReifiedStatement(file.path)) {
      await this.refreshUnderLock();
      return true;
    }
    const removed = await this.errorHandler.executeWithRetry(
      async () => this.removeFileTriples(file.path),
      { context: "VaultRDFIndexer.removeFile", filePath: file.path }
    );
    if (this.diskAuthoritativePaths.has(file.path) && removed > 0) {
      await this.runInference();
    }
    return removed > 0;
  }

  async renameFile(file: TFile, oldPath: string): Promise<void> {
    if (this.refreshInFlight !== null) {
      await this.refreshInFlight;
      // A disk-authoritative source must migrate even if the refresh
      // already staged the old path: its tombstone/new path are not
      // guaranteed to be in the cache-backed walk.
      if (!this.diskAuthoritativePaths.has(oldPath) && !this.diskAuthoritativePaths.has(file.path)) return;
    }
    return this.serializeMutation(() => this.renameFileUnderLock(file, oldPath));
  }

  private async renameFileUnderLock(file: TFile, oldPath: string): Promise<void> {
    // A renamed declaration changes the declaration set (and possibly the
    // exclusion set, e.g. moved into its own mount) — recompute first.
    if (this.fileSpaceDeclarations.has(oldPath)) {
      if (await this.rediscoverFileSpaces()) {
        await this.refreshUnderLock();
        return;
      }
    }
    await this.errorHandler.executeWithRetry(
      async () => {
        await this.removeFileTriples(oldPath);
        if (this.diskAuthoritativePaths.has(oldPath)) this.diskAuthoritativePaths.add(file.path);
        await this.updateFileUnderLock(file);
      },
      { context: "VaultRDFIndexer.renameFile", filePath: file.path, oldPath }
    );
  }

  /**
   * Post-sync targeted reindex of the paths ExoSync just mutated on disk
   * (RFC 8f93ff95). ExoSync writes via the low-level `vault.adapter.write`,
   * which fires NO Obsidian vault/metadataCache event, so nothing reindexes
   * the store and pulled assets stay invisible in Layouts until restart. This
   * is the explicit trigger — exactly like `ProfileApplyManager` calling
   * `refresh()` after its own adapter writes.
   *
   * Each path is re-read STRAIGHT FROM DISK (not metadataCache): present ⇒
   * re-index from disk, absent ⇒ remove its triples (a synced deletion). Then
   * a SINGLE `runInference()` re-materializes RDFS + prototype-chain triples
   * for the whole batch (per-file inference is intentionally skipped — review
   * MEDIUM-3 mitigation). Unlike {@link refresh} it does NOT `clear()` the
   * store, so a mid-batch failure leaves a partial-but-non-empty store (no
   * blank-Layout risk); the command layer surfaces an explicit Notice on throw.
   *
   * A full reindex in flight is waited out, then the batch is replayed from
   * disk (the full walk might have read stale metadataCache). A mutated
   * KNOWN FileSpace declaration falls back to a full {@link refresh} (a changed
   * mount set must purge/admit content a targeted update cannot).
   *
   * @param paths - Vault-relative paths mutated by one sync run
   *   (`RepoSyncResult.pulledPaths` ∪ `mergedPaths`). De-duplicated internally.
   */
  async reindexPathsFromDisk(paths: string[]): Promise<void> {
    const unique = [...new Set(paths)];
    if (unique.length === 0) {
      return;
    }

    // Wait for every earlier writer, including a full refresh; it may have
    // read cached frontmatter, so the disk batch must still be replayed.
    return this.serializeMutation(async () => {
      await this.reindexBatchUnderLock(unique);
    });
  }

  private async reindexBatchUnderLock(unique: string[]): Promise<void> {
    // A mutated KNOWN FileSpace declaration changes the mount set (newly
    // excluded content must be purged, previously-excluded admitted); only a
    // full rebuild does that correctly. New declarations remain Tier-1 gap.
    if (unique.some((p) => this.fileSpaceDeclarations.has(p))) {
      if (await this.rediscoverFileSpaces()) {
        await this.refreshUnderLock(unique);
        return;
      }
    }

    // Do not mark a failed read authoritative: it would poison future full
    // refreshes. Successful earlier paths remain valid if a later path fails.
    try {
      for (const path of unique) {
        if (!path.endsWith(".md")) continue;
        await this.updateFileFromDisk(path);
        this.diskAuthoritativePaths.add(path);
      }
    } finally {
      // A partially successful batch still needs its derived graph updated.
      await this.runInference();
    }
  }

  /**
   * Reindex one path read from disk (RFC 8f93ff95). Needs no `TFile` and does
   * NOT read frontmatter from metadataCache: the content comes from the
   * low-level `vault.adapter` (mobile-safe, the same seam ExoSync writes
   * through) and the frontmatter is parsed from it. That makes a just-synced
   * asset visible even when metadataCache has not caught up.
   *
   * Dispatch is by disk presence — a readable path is re-indexed, an absent
   * path (synced deletion) has its triples removed. Does NOT run inference;
   * the batch driver {@link reindexPathsFromDisk} runs it once afterwards.
   */
  private async updateFileFromDisk(path: string): Promise<void> {
    if (!path.endsWith(".md")) return;
    const triples = await this.convertDiskContribution(path);
    // Conversion can fail. Do not discard the last good contribution first.
    await this.replaceFileContribution(path, triples);
  }

  private async convertDiskContribution(
    path: string,
    fileSpacePrefixes = this.fileSpacePrefixes,
  ): Promise<DomainTriple[]> {
    if (
      isPathExcluded(path, this.excludedFolders) ||
      isPathExcluded(path, fileSpacePrefixes)
    ) return [];
    const content = await this.readFromDisk(path);
    const frontmatter = content === null ? null : this.parseFrontmatterFromContent(content);
    return frontmatter === null
      ? []
      : this.converter.convertNoteFromFrontmatter(this.syntheticFile(path), frontmatter);
  }

  /** Disk absence is a deletion; I/O failure on a present path is not. */
  private async readFromDisk(path: string): Promise<string | null> {
    try {
      return await this.app.vault.adapter.read(path);
    } catch (error) {
      if (!(await this.app.vault.adapter.exists(path))) return null;
      throw error;
    }
  }

  /**
   * Parse the YAML frontmatter block from raw file content (disk-read path).
   * Mirrors `ObsidianVaultAdapter.extractFrontmatter` — `null` when there is
   * no block, it is empty, or the YAML is invalid.
   *
   * ⛤ CRLF fences and a single leading BOM are tolerated — and since req
   * `1dfbd427` (#4453) by the SAME shared predicate the other two plugin sites
   * use, not by a mechanism of its own. This site was ALREADY tolerant, but
   * incidentally so: it normalised the whole content (`\uFEFF` strip + `\r\n`
   * → `\n`) before matching an LF-only regex, which no test pinned, so a future
   * refactor of that normalisation could have regressed it silently. The
   * observable behaviour is unchanged; what changed is that it can no longer
   * drift from the predicate the read paths use.
   *
   * ⚠ ONE consequence named rather than left implicit: the YAML body handed to
   * the parser now RETAINS `\r` where it previously received `\n`. YAML treats
   * `\r\n` as a line break, so the mapping is the same — pinned by an axis.
   *
   * This is the SOLE frontmatter parser on the post-sync reindex path (no
   * metadataCache fallback). A CRLF/BOM asset that failed to parse
   * would not just stay stale, it would silently VANISH from the store until
   * restart. Plugin/CLI/Obsidian write LF, so this is defensive against
   * foreign-tool edits, not the common case.
   */
  private parseFrontmatterFromContent(
    content: string,
  ): Record<string, unknown> | null {
    const body = frontmatterBlockBody(content);
    if (body === null) {
      return null;
    }
    const yaml = body;
    if (!yaml || yaml.trim() === "") {
      return null;
    }
    try {
      const parsed = parseYaml(yaml);
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Minimal {@link IFile} from a vault path — only `path`/`basename` are read
   * by the converter on the disk-read reindex path, so a synthetic identity
   * (no `TFile` lookup) is sufficient and mobile-safe.
   */
  private syntheticFile(path: string): IFile {
    const name = path.split("/").pop() ?? path;
    return { path, basename: name.replace(/\.md$/, ""), name, parent: null };
  }

  /** Adopt a walk's discovery result as the live-event exclusion set. */
  private applyFileSpaceDiscovery(discovery: FileSpaceDiscoveryResult): void {
    this.fileSpacePrefixes = discovery.prefixes;
    this.fileSpaceDeclarations = new Set(discovery.declarationPaths);
  }

  /**
   * Re-run FileSpace discovery against the current vault state. Returns
   * `true` when the exclusion PREFIX set changed (caller must `refresh()`
   * to purge/index accordingly); the declaration set is always adopted.
   */
  private async rediscoverFileSpaces(): Promise<boolean> {
    const discovered = discoverFileSpaceExclusions(this.vaultAdapter);
    const changed =
      JSON.stringify([...discovered.prefixes].sort()) !==
      JSON.stringify([...this.fileSpacePrefixes].sort());
    this.applyFileSpaceDiscovery(discovered);
    return changed;
  }

  /**
   * Cheap per-event probe: does this file's frontmatter declare
   * `exo__FileSpace` membership in UUID-wikilink form? (Label-form links
   * resolve during full walks; per-event detection stays cheap by design.)
   */
  private isFileSpaceDeclaration(file: TFile): boolean {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    return frontmatterDeclaresFileSpace(fm);
  }

  /** Updates the source ledger and removes assertions with no remaining source. */
  private async replaceFileContribution(
    path: string,
    triples: DomainTriple[],
    cleanupUnowned = true,
  ): Promise<number> {
    const obsolete = this.contributions.replace(path, triples);
    // Retain the legacy subject cleanup for unowned runtime/inferred triples,
    // but do not evict any explicit assertion that another file supports.
    const fileIRI = new IRI(`obsidian://vault/${encodeURI(path)}`);
    const unowned = cleanupUnowned
      ? (await this.tripleStore.match(fileIRI)).filter((triple) => !this.contributions.hasSource(triple))
      : [];
    const removed = await this.tripleStore.removeAll([...obsolete, ...unowned]);
    await this.tripleStore.addAll(triples);
    return removed;
  }

  private async removeFileTriples(filePath: string): Promise<number> {
    return this.replaceFileContribution(filePath, []);
  }

  /** The lazy loader shares the authoritative, serialized file contribution. */
  async ensureFileContribution(
    file: IFile,
    isCurrent: () => boolean = () => true,
  ): Promise<DomainTriple[]> {
    return this.serializeMutation(async () => {
      // A render can be invalidated while waiting behind a delete, rename
      // or refresh. Never let an obsolete load replace its newer source.
      if (!isCurrent()) return [];
      // For synced paths, the latest contribution (including a deletion
      // tombstone) is more authoritative than Obsidian's metadataCache.
      if (this.diskAuthoritativePaths.has(file.path)) {
        const existing = this.contributions.get(file.path);
        if (existing !== undefined) return existing;
        const triples = await this.convertDiskContribution(file.path);
        if (!isCurrent()) return [];
        await this.replaceFileContribution(file.path, triples);
        return this.contributions.get(file.path) ?? [];
      }
      // Ordinary lazy loads still refresh on metadataCache.changed: a live
      // modify event can precede metadata parsing. Do not freeze that cache.
      const triples =
        isPathExcluded(file.path, this.excludedFolders) ||
        isPathExcluded(file.path, this.fileSpacePrefixes)
          ? []
          : await this.converter.convertNote(file);
      if (!isCurrent()) return [];
      const previous = this.contributions.get(file.path);
      const before = new Set(previous?.map(rdfTripleKey));
      const after = new Set(triples.map(rdfTripleKey));
      const changed = before.size !== after.size || [...after].some((key) => !before.has(key));
      // Lazy reads must not drop runtime triples or inferred defaults that
      // happen to have this file as subject.
      await this.replaceFileContribution(file.path, triples, false);
      if (changed && this.isInitialized) await this.runInference();
      return triples;
    });
  }

  /**
   * Clear the triple store and rebuild from the current vault state.
   *
   * Signature matches {@link IRdfIndexer.refresh} so a
   * `ProfileApplyManager` instance can drive a profile-switch reindex
   * by calling `await rdfIndexer.refresh()` directly. Profile switching is
   * now mount-state based (RFC 01a83de8 Phase 3 — the query-time soft-filter
   * was removed); the refresh re-indexes whatever AssetSpace folders are
   * currently materialised on disk.
   */
  async refresh(): Promise<void> {
    if (this.refreshInFlight !== null) return this.refreshInFlight;
    return this.trackRefresh(this.serializeMutation(() => this.rebuild()));
  }

  /** Internal callers already hold the writer; do not enqueue behind ourselves. */
  private async refreshUnderLock(additionalDiskPaths: readonly string[] = []): Promise<void> {
    const run = this.rebuild(additionalDiskPaths);
    return this.refreshInFlight === null ? this.trackRefresh(run) : run;
  }

  private trackRefresh(run: Promise<void>): Promise<void> {
    const tracked = run.finally(() => {
      if (this.refreshInFlight === latch) this.refreshInFlight = null;
    });
    const latch = tracked.then(() => undefined, () => undefined);
    this.refreshInFlight = latch;
    return tracked;
  }

  private async rebuild(additionalDiskPaths: readonly string[] = []): Promise<void> {
    const startedAt = this.now();
    await this.errorHandler.executeWithRetry(
      async () => {
        const result = await this.walkWithContributions(additionalDiskPaths);
        await this.tripleStore.clear();
        this.inferredTriples.clear();
        this.applyFileSpaceDiscovery(result.walk.fileSpaces);
        await this.tripleStore.addAll(result.contributions.allTriples());
        this.contributions = result.contributions;
        for (const path of additionalDiskPaths) {
          if (path.endsWith(".md")) this.diskAuthoritativePaths.add(path);
        }
        await this.runInference();
        this.recordWalkStats(result.walk.summary, startedAt);
        this.completedRefreshes += 1;
      },
      { context: "VaultRDFIndexer.refresh", operation: "refresh" }
    );
  }

  private async runInference(): Promise<void> {
    if (this.tripleStore.clearGraph) {
      await this.tripleStore.clearGraph(INFERRED_GRAPH);
      for (const graph of await (this.tripleStore.getNamedGraphs?.() ?? Promise.resolve([]))) {
        if (graph.value.startsWith(INFERRED_GRAPH.value + "/")) {
          await this.tripleStore.clearGraph(graph);
        }
      }
    }
    if (this.inferredTriples.size > 0) {
      await this.tripleStore.removeAll([...this.inferredTriples.values()].filter((triple) => !this.contributions.hasSource(triple)));
    }
    this.inferredTriples.clear();
    // Record the actual inference emissions, not a global before/after scan
    // (which can also mistake a concurrent runtime status write for inference).
    const onDerived = (triple: DomainTriple) => {
      this.inferredTriples.set(rdfTripleKey(triple), triple);
    };

    const engine = new RDFSInferenceEngine();
    await engine.materialize(this.tripleStore, onDerived);

    const registry = new NonInheritablePropertyRegistry();
    await registry.initialize(this.tripleStore);
    const cardinalityRegistry = new PropertyCardinalityRegistry();
    await cardinalityRegistry.initialize(this.tripleStore);
    const materializer = new PrototypeChainMaterializer(registry, cardinalityRegistry);
    await materializer.materialize(this.tripleStore, onDerived);
  }

  getTripleStore(): InMemoryTripleStore {
    return this.tripleStore;
  }

  /**
   * RFC 9821a379 decision 7 — true while a FULL rebuild (`refresh()`) is in
   * flight: the store was cleared and is being refilled, so a query answers
   * from a partial graph. Incremental per-file updates do not count.
   */
  isRefreshing(): boolean {
    return this.refreshInFlight !== null;
  }

  /**
   * Resolves once the in-flight full rebuild (if any) has settled — success
   * or failure alike (the latch never rejects). Immediately when none runs.
   */
  whenRefreshSettled(): Promise<void> {
    return this.refreshInFlight ?? Promise.resolve();
  }

  /** Number of full rebuilds (`refresh()`) that completed successfully. */
  getCompletedRefreshCount(): number {
    return this.completedRefreshes;
  }

  /**
   * Stats of the last completed FULL vault walk, or null if no walk has
   * succeeded yet. See {@link VaultWalkStats} for field semantics.
   */
  getLastWalkStats(): VaultWalkStats | null {
    // Shallow copy — the accessor is re-exported through the public
    // SPARQLApi; handing out the internal reference would let API
    // consumers mutate plugin-internal state.
    return this.lastWalkStats === null ? null : { ...this.lastWalkStats };
  }

  private recordWalkStats(
    summary: { total: number; indexed: number; skipped: number },
    startedAt: number,
  ): void {
    const finishedAt = this.now();
    this.lastWalkStats = {
      total: summary.total,
      indexed: summary.indexed,
      skipped: summary.skipped,
      durationMs: finishedAt - startedAt,
      finishedAt,
    };
  }

  dispose(): void {
    for (const ref of this.eventRefs) {
      this.app.vault.offref(ref);
    }
    this.eventRefs = [];
    this.isInitialized = false;
    this.diskAuthoritativePaths.clear();
  }
}
