import type { IFile, DomainTriple } from "@kitelev/exocortex-core";
import type { App, TFile } from "obsidian";
import {
  ExoQLParser,
  ExoQLAlgebraTranslator,
  AlgebraOptimizer,
  ExoQLQueryExecutor,
  type SPARQLQuery,
  type SolutionMapping,
  type AlgebraOperation,
  ValidationError,
  ServiceError,
  ApplicationErrorHandler,
  type ILogger,
  type INotificationService,
} from "@kitelev/exocortex-core";
import { VaultRDFIndexer, type VaultWalkStats } from '@plugin/infrastructure/VaultRDFIndexer';
import { LoggerFactory } from '@plugin/adapters/logging/LoggerFactory';

export class SPARQLQueryService {
  private indexer: VaultRDFIndexer;
  private parser: ExoQLParser;
  private translator: ExoQLAlgebraTranslator;
  private optimizer: AlgebraOptimizer;
  private executor: ExoQLQueryExecutor | null = null;
  private isInitialized = false;
  private errorHandler: ApplicationErrorHandler;
  private logger: ILogger;

  constructor(
    app: App,
    logger?: ILogger,
    notifier?: INotificationService,
    excludedFolders: string[] = [],
    /**
     * Periodic full-walk progress sink (#al-activitylog-progress) — forwarded
     * into {@link VaultRDFIndexer} so cold-start indexing AND profile-apply
     * reindex visibly advance in the activity log. Optional.
     */
    onIndexProgress?: (processed: number, total: number) => void,
  ) {
    const defaultLogger = LoggerFactory.create("SPARQLQueryService");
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

    this.indexer = new VaultRDFIndexer(
      app,
      this.logger,
      notifier,
      excludedFolders,
      undefined,
      onIndexProgress,
    );
    this.parser = new ExoQLParser();
    this.translator = new ExoQLAlgebraTranslator();
    this.optimizer = new AlgebraOptimizer();
  }

  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    try {
      await this.errorHandler.executeWithRetry(
        async () => this.indexer.initialize(),
        { context: "SPARQLQueryService.initialize", operation: "initializeIndexer" }
      );

      const tripleStore = this.indexer.getTripleStore();
      this.executor = new ExoQLQueryExecutor(tripleStore);

      this.isInitialized = true;
    } catch (error) {
      const serviceError = new ServiceError(
        "failed to initialize sparql query service",
        {
          service: "SPARQLQueryService",
          operation: "initialize",
          originalError: error instanceof Error ? error.message : String(error),
        }
      );
      this.errorHandler.handle(serviceError);
      throw serviceError;
    }
  }

  async query(queryString: string): Promise<SolutionMapping[]> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    if (!this.executor) {
      throw new ServiceError(
        "query executor not initialized",
        {
          service: "SPARQLQueryService",
          operation: "query",
        }
      );
    }

    try {
      const ast: SPARQLQuery = this.parser.parse(queryString);

      let algebra: AlgebraOperation = this.translator.translate(ast);
      algebra = this.optimizer.optimize(algebra);

      // ASK queries return boolean, not solution mappings
      if (this.executor.isAskQuery(algebra)) {
        await this.executor.executeAsk(algebra);
        return [];
      }

      return await this.executor.executeAll(algebra);
    } catch (error) {
      if (error instanceof ServiceError) {
        this.errorHandler.handle(error);
        throw error;
      }

      const errorMessage = error instanceof Error ? error.message : String(error);

      if (errorMessage.includes("parse") || errorMessage.includes("syntax")) {
        const validationError = new ValidationError(
          "invalid sparql query",
          {
            query: queryString,
            originalError: errorMessage,
          }
        );
        this.errorHandler.handle(validationError);
        throw validationError;
      }

      const serviceError = new ServiceError(
        "sparql query execution failed",
        {
          service: "SPARQLQueryService",
          operation: "query",
          query: queryString,
          originalError: errorMessage,
        }
      );
      this.errorHandler.handle(serviceError);
      throw serviceError;
    }
  }

  /**
   * Executes a SPARQL **ASK** query and returns its boolean result.
   *
   * Unlike {@link query} — whose contract is `SolutionMapping[]`, so for an ASK
   * it runs `executor.executeAsk(algebra)` and **discards** the boolean,
   * returning `[]` — this method surfaces the boolean the executor already
   * computes (`QueryExecutor.executeAsk → Promise<boolean>`). It exists to gate
   * `exo-layout` action buttons by their `exo__Precondition_sparql` ASK (#3654
   * Part 1): `true` ⇒ the button is shown, `false` ⇒ hidden.
   *
   * @param queryString - A SPARQL ASK query.
   * @returns the ASK boolean.
   * @throws {ValidationError} if the query is not a valid ASK query (or fails to parse).
   * @throws {ServiceError} if the service is not initialized or execution fails.
   */
  async ask(queryString: string): Promise<boolean> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    if (!this.executor) {
      throw new ServiceError(
        "query executor not initialized",
        {
          service: "SPARQLQueryService",
          operation: "ask",
        }
      );
    }

    try {
      const ast: SPARQLQuery = this.parser.parse(queryString);

      let algebra: AlgebraOperation = this.translator.translate(ast);
      algebra = this.optimizer.optimize(algebra);

      if (!this.executor.isAskQuery(algebra)) {
        throw new ValidationError(
          "ask() requires an ASK query",
          { query: queryString }
        );
      }

      return await this.executor.executeAsk(algebra);
    } catch (error) {
      // Pre-built domain errors (a non-ASK ValidationError above, or a
      // ServiceError) pass through unchanged; mirror query()'s normalisation
      // for everything else.
      if (error instanceof ServiceError || error instanceof ValidationError) {
        this.errorHandler.handle(error);
        throw error;
      }

      const errorMessage = error instanceof Error ? error.message : String(error);

      if (errorMessage.includes("parse") || errorMessage.includes("syntax")) {
        const validationError = new ValidationError(
          "invalid sparql query",
          {
            query: queryString,
            originalError: errorMessage,
          }
        );
        this.errorHandler.handle(validationError);
        throw validationError;
      }

      const serviceError = new ServiceError(
        "sparql ask execution failed",
        {
          service: "SPARQLQueryService",
          operation: "ask",
          query: queryString,
          originalError: errorMessage,
        }
      );
      this.errorHandler.handle(serviceError);
      throw serviceError;
    }
  }

  /**
   * Returns true once the underlying triple store is fully populated and
   * ready to execute SPARQL queries.
   *
   * The flag flips inside {@link initialize} after `convertVault()`
   * completes — exactly the window we want to avoid blocking the UI on.
   * Historically (Issue #3171) it selected `DynamicCommandButtonGroupBuilder`'s
   * cold-start fast path via `ExocmdFastResolver`; that fast path was removed
   * in Phase 3c (PR #3257).
   */
  isReady(): boolean {
    return this.isInitialized;
  }

  async refresh(): Promise<void> {
    await this.errorHandler.executeWithRetry(
      async () => this.indexer.refresh(),
      { context: "SPARQLQueryService.refresh", operation: "refreshIndexer" }
    );
  }

  async updateFile(file: TFile): Promise<void> {
    await this.errorHandler.executeWithRetry(
      async () => this.indexer.updateFile(file),
      { context: "SPARQLQueryService.updateFile", filePath: file.path }
    );
  }

  /**
   * Post-sync targeted disk-read reindex of the paths ExoSync mutated this run
   * (RFC 8f93ff95). Passthrough to {@link VaultRDFIndexer.reindexPathsFromDisk}
   * — re-indexes each changed path straight from disk into the shared store
   * (present ⇒ update, absent ⇒ remove) + one global inference.
   */
  async reindexPathsFromDisk(paths: string[]): Promise<void> {
    await this.errorHandler.executeWithRetry(
      async () => this.indexer.reindexPathsFromDisk(paths),
      { context: "SPARQLQueryService.reindexPathsFromDisk" }
    );
  }

  async ensureFileContribution(file: IFile, isCurrent?: () => boolean): Promise<DomainTriple[]> {
    return this.indexer.ensureFileContribution(file, isCurrent);
  }

  async dispose(): Promise<void> {
    this.indexer.dispose();
    this.executor = null;
    this.isInitialized = false;
  }

  /**
   * Get the underlying triple store for direct access.
   * Useful for debugging and advanced SPARQL operations.
   */
  getTripleStore() {
    return this.indexer.getTripleStore();
  }

  /**
   * Returns the underlying `VaultRDFIndexer`. Exposed to support B.4
   * `ProfileApplyManager` wiring (RFC 0a0791c1 #3322) — the
   * SwitchManager's `IRdfIndexer.refresh()` contract triggers a profile-switch
   * reindex via `VaultRDFIndexer.refresh()`. RFC 01a83de8 Phase 3 removed the
   * query-time soft-filter; profile switching is mount-state based. The adapter
   * sits in `infrastructure/adapters/PluginRdfIndexerAdapter.ts`.
   */
  getIndexer(): VaultRDFIndexer {
    return this.indexer;
  }

  /**
   * Stats of the last completed FULL vault walk (Issue #3472), or null if
   * no walk has succeeded yet. Read-only passthrough so consumers don't
   * need the full `VaultRDFIndexer` handle.
   */
  getLastWalkStats(): VaultWalkStats | null {
    return this.indexer.getLastWalkStats();
  }

  /** Passthrough to {@link VaultRDFIndexer.isRefreshing} (RFC 9821a379 decision 7). */
  isIndexRefreshing(): boolean {
    return this.indexer.isRefreshing();
  }

  /** Passthrough to {@link VaultRDFIndexer.whenRefreshSettled}. */
  whenIndexRefreshSettled(): Promise<void> {
    return this.indexer.whenRefreshSettled();
  }

  /** Passthrough to {@link VaultRDFIndexer.getCompletedRefreshCount}. */
  getCompletedIndexRefreshCount(): number {
    return this.indexer.getCompletedRefreshCount();
  }

  /** Passthrough to {@link VaultRDFIndexer.onFileRemoved} (RFC 9821a379 AC10). */
  onIndexFileRemoved(listener: (path: string) => void): () => void {
    return this.indexer.onFileRemoved(listener);
  }
}
