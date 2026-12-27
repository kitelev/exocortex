import { MarkdownPostProcessorContext, TFile } from "obsidian";
import { container } from "tsyringe";
import { ILogger } from '@plugin/adapters/logging/ILogger';
import { LoggerFactory } from '@plugin/adapters/logging/LoggerFactory';
import React from "react";
import { ReactRenderer } from '@plugin/presentation/utils/ReactRenderer';
import { ExocortexSettings } from '@plugin/domain/settings/ExocortexSettings';
import { ActionButtonsGroup } from '@plugin/presentation/components/ActionButtonsGroup';
import { IVaultAdapter, MetadataExtractor, INotificationService } from "@kitelev/exocortex-core";
import { resolveDailyEffortVisibility } from "@kitelev/exocortex-core";
import { FolderRepairService } from "@kitelev/exocortex-core";
import { CommandResolver, PreconditionEvaluator, GroundingExecutor } from "@kitelev/exocortex-core";
import type { LayoutSelector, ITripleStore, LazyAssetGraphLoader } from "@kitelev/exocortex-core";
import { IRI, vaultPathToIRI, WikiLinkHelpers } from "@kitelev/exocortex-core";
import type { Layout, LayoutBlock, RelationRowContext } from "@kitelev/exocortex-core";
import { ObsidianQueryBodyResolver } from "@plugin/infrastructure/ObsidianQueryBodyResolver";
import type { ExoLayoutRepository } from "@plugin/infrastructure/repositories";
import { ExoLayoutRenderer, type ExoLayoutRendererDeps } from "./ExoLayoutRenderer";
import type { QueryTableProvider } from "./layout/QueryTableProvider";
import { collectDayEfforts } from "./helpers/DailyEffortsCollector";
import { BacklinksCacheManager } from '@plugin/adapters/caching/BacklinksCacheManager';
import { EventListenerManager } from '@plugin/adapters/events/EventListenerManager';
import { ButtonGroupsBuilder } from '@plugin/presentation/builders/ButtonGroupsBuilder';
import { PanelResolver } from '@plugin/application/services/PanelResolver';
import { DailyTasksRenderer } from "./DailyTasksRenderer";

import { AreaTreeRenderer } from "./layout/AreaTreeRenderer";
import {
  RELATIONS_ALL_SHOWN_TEXT,
  RelationsRenderer,
  UniversalLayoutConfig,
} from "./layout/RelationsRenderer";
import { createRelationRowContext } from "./layout/relationRowContext";
import { relationsBelowLayout } from "./layout/relationsBelowLayout";
import type { AssetRelation } from "./layout/types";
import type { DefaultViewRelations } from "./helpers/IncrementalUpdateHandler";
import { AssetMetadataService } from "./layout/helpers/AssetMetadataService";
import { LayoutSection, PropertyDependencyResolver } from '@plugin/application/services/PropertyDependencyResolver';
import { FrontmatterDeltaDetector } from '@plugin/application/services/FrontmatterDeltaDetector';
import {
  SectionStateManager,
  DailyNavigationRenderer,
  LayoutConfigParser,
  IncrementalUpdateHandler,
} from "./helpers";
import { ObsidianApp, ExocortexPluginInterface } from '@plugin/types';
import { LRUCache } from '@plugin/infrastructure/cache';
import {
  resolveCommandsRegionState,
  COMMANDS_SKELETON_TEXT,
} from "./commandsRegionState";

/**
 * Renders the UniversalLayout view with properties, buttons, daily sections, and relations.
 *
 * Uses specialized renderers for each section:
 * - ButtonGroupsBuilder: Action buttons
 * - DailyTasksRenderer: Daily note tasks section
 * - AreaTreeRenderer/RelationsRenderer: Asset relations
 */
export class UniversalLayoutRenderer {
  private logger: ILogger;
  private app: ObsidianApp;
  private settings: ExocortexSettings;
  private plugin: ExocortexPluginInterface;
  private eventListenerManager: EventListenerManager;
  private backlinksCacheManager: BacklinksCacheManager;
  private reactRenderer: ReactRenderer;
  private metadataExtractor: MetadataExtractor;
  private rootContainer: HTMLElement | null = null;
  private buttonGroupsBuilder!: ButtonGroupsBuilder;
  private dailyTasksRenderer!: DailyTasksRenderer;
  private vaultAdapter: IVaultAdapter;
  private metadataService: AssetMetadataService;
  private areaTreeRenderer!: AreaTreeRenderer;
  private relationsRenderer!: RelationsRenderer;
  private sectionStateManager: SectionStateManager;
  private dailyNavRenderer: DailyNavigationRenderer;
  private incrementalUpdateHandler!: IncrementalUpdateHandler;

  private commandResolver?: CommandResolver;
  private preconditionEvaluator?: PreconditionEvaluator;
  private groundingExecutor?: GroundingExecutor;
  private notificationService?: INotificationService;
  private tripleStore?: ITripleStore;
  private exoLayoutRepository: ExoLayoutRepository | null = null;
  private layoutSelector: LayoutSelector | null = null;
  private panelResolver: PanelResolver | null = null;
  // RFC c7da0bca Phase 3c-3 — dropped `fastResolver`,
  // `isFullPathReady`, `bindingsCache` private fields. They paired
  // with the legacy cold-start optimisation paths deleted in 3c-2.
  // RFC c7da0bca Phase 3b-main — on-demand asset-graph loader. When
  // present, render() ensure-loads the active file's frontmatter +
  // class chain + prototype chain before resolving button visibility.
  private lazyAssetGraphLoader?: LazyAssetGraphLoader;
  private prepareForRefresh?: (file: TFile) => Promise<void>;
  // RFC 0002 §3.8 P13 (#3588) — cold-start COMMANDS skeleton gate. Returns
  // true once the triple store finished initial indexing (`SPARQLApi.isReady`).
  // When omitted the renderer assumes "ready" → no skeleton (back-compat).
  private isStoreReady?: () => boolean;
  private exoLayoutRenderer!: ExoLayoutRenderer;
  /** RFC 40ac205a phase 1 — class reading of the core relation rules. */
  private relationContext!: RelationRowContext;
  /** RFC 40ac205a phase 1 — the SPARQL text of a query-table block's query. */
  private queryBody!: (queryUid: string) => Promise<string | null>;

  private dependencyResolver: PropertyDependencyResolver;
  private deltaDetector: FrontmatterDeltaDetector;
  // Use LRU cache with max 500 entries and 5-minute TTL to prevent unbounded growth
  // TTL ensures stale entries are evicted even if not accessed
  private metadataCache: LRUCache<string, Record<string, unknown>> = new LRUCache({
    maxEntries: 500,
    ttl: 5 * 60 * 1000, // 5 minutes
  });
  // `window.setTimeout` (the form the obsidianmd lint rule mandates, and the
  // one the mobile runtime needs) returns a DOM handle — `number`, not
  // `NodeJS.Timeout`. ⛔ `ReturnType<typeof window.setTimeout>` does NOT work
  // here: `window` is `Window & typeof globalThis`, so with @types/node loaded
  // the Node overload wins and the alias resolves straight back to `Timeout`.
  private debounceTimeout: number | null = null;
  private currentFilePath: string | null = null;
  private currentConfig: UniversalLayoutConfig = {};
  /**
   * Daily-efforts partitions claimed by the last full render's Layout, cached
   * for the INCREMENTAL path. `IncrementalUpdateHandler` re-renders the legacy
   * daily table on its own (a `pn__DailyNote_day` / `exo__Asset_archived` edit
   * on the open note), and it has no access to the Layout — without this the
   * re-render would drop `excludeActions` and resurrect the duplicate Actions
   * on the same page, no reload needed. Per-render state like
   * `currentFilePath`/`currentConfig`.
   *
   * ⛔ Assigned ONLY in the same synchronous block that commits
   * `currentFilePath` — never earlier. The renderer is a singleton shared by
   * every pane and takes its file from `getActiveFile()`, so a render of
   * file B can interleave with, or throw inside, a render of file A. Writing
   * this field before A's `currentFilePath` commit leaves the pair pointing
   * at two different files, and the incremental gate (`filePath ===
   * this.currentFilePath`) then passes while the partitions belong to B —
   * silently DROPPING A's own Actions. Keeping both writes in one block makes
   * that desync unrepresentable.
   */
  private currentClaimedDailyPartitions: ReadonlySet<string> = new Set();
  /**
   * RFC 40ac205a phase 1 — the Layout the last full render drew (`null`: none).
   * The incremental re-render of the Relations section computes its remainder
   * against THESE blocks — the ones on the page — not against a Layout
   * re-resolved from a frontmatter that may already have changed.
   */
  private currentRelationsLayout: Layout | null = null;

  constructor(
    app: ObsidianApp,
    settings: ExocortexSettings,
    plugin: ExocortexPluginInterface,
    vaultAdapter: IVaultAdapter,
    rfc009Services?: {
      commandResolver?: CommandResolver;
      preconditionEvaluator?: PreconditionEvaluator;
      groundingExecutor?: GroundingExecutor;
      notificationService?: INotificationService;
      tripleStore?: ITripleStore;
      exoLayoutRepository?: ExoLayoutRepository | null;
      layoutSelector?: LayoutSelector | null;
      panelResolver?: PanelResolver;
      // RFC c7da0bca Phase 3c-3 — dropped `fastResolver`,
      // `isFullPathReady`, `bindingsCache` ctor params.
      // RFC c7da0bca Phase 3b-main
      lazyAssetGraphLoader?: LazyAssetGraphLoader;
      /**
       * Called by `handleMetadataChange` BEFORE building the section delta
       * + running `IncrementalUpdateHandler.updateSections`. The BUTTONS
       * section's preconditions query the triple store via SPARQL ASK; if
       * the store still holds pre-mutation triples at that moment, the
       * preconditions silently return their old result and the buttons
       * don't refresh. This hook lets the wiring code refresh per-file
       * triples + invalidate command/precondition caches before the
       * sections-update pass starts.
       */
      prepareForRefresh?: (file: TFile) => Promise<void>;
      /**
       * RFC 0002 §3.8 P13 (#3588) — readiness probe for the cold-start
       * COMMANDS skeleton. Wire `() => sparql.isReady()`; while it returns
       * false (initial indexing in flight) an empty COMMANDS region shows an
       * "indexing… buttons will appear shortly" placeholder instead of a blank
       * layout. Omit to keep the legacy behaviour (no skeleton).
       */
      isStoreReady?: () => boolean;
      /**
       * RFC 9821a379 §Шаг 2 (ticket 058bad52) — rows of `query-table` blocks
       * and the «индекс стабилен» flag they wait on. Both forwarded to
       * {@link ExoLayoutRenderer}; absent ⇒ the block says so / treats the
       * index as stable.
       */
      queryTableProvider?: QueryTableProvider;
      indexStability?: ExoLayoutRendererDeps["indexStability"];
      /**
       * RFC 40ac205a phase 1 (req 48009c63) — the SPARQL text of a named
       * query, for the remainder of a `coexistsWithDefault` Layout (the groups
       * a query-table block binds to `$currentAsset`). Absent ⇒ read through
       * an own {@link ObsidianQueryBodyResolver}.
       */
      queryBody?: (queryUid: string) => Promise<string | null>;
    },
  ) {
    this.app = app;
    this.settings = settings;
    this.plugin = plugin;
    this.vaultAdapter = vaultAdapter;
    this.commandResolver = rfc009Services?.commandResolver;
    this.preconditionEvaluator = rfc009Services?.preconditionEvaluator;
    this.groundingExecutor = rfc009Services?.groundingExecutor;
    this.notificationService = rfc009Services?.notificationService;
    this.tripleStore = rfc009Services?.tripleStore;
    this.exoLayoutRepository = rfc009Services?.exoLayoutRepository ?? null;
    this.layoutSelector = rfc009Services?.layoutSelector ?? null;
    this.panelResolver = rfc009Services?.panelResolver ?? null;
    this.lazyAssetGraphLoader = rfc009Services?.lazyAssetGraphLoader;
    this.prepareForRefresh = rfc009Services?.prepareForRefresh;
    this.isStoreReady = rfc009Services?.isStoreReady;
    this.logger = LoggerFactory.create("UniversalLayoutRenderer");

    // Create ReactRenderer with ErrorBoundary enabled for graceful error handling.
    // All React components rendered through this instance will be wrapped with
    // ErrorBoundary, ensuring render errors don't crash the entire plugin UI.
    this.reactRenderer = new ReactRenderer({
      useErrorBoundary: true,
      onError: (error, errorInfo) => {
        this.logger.error("Layout component render error", {
          error: error.message,
          stack: error.stack,
          componentStack: errorInfo.componentStack,
          filePath: this.currentFilePath,
        });
      },
    });

    this.eventListenerManager = new EventListenerManager();
    this.backlinksCacheManager = new BacklinksCacheManager(this.app);
    this.metadataExtractor = new MetadataExtractor(this.vaultAdapter);
    this.metadataService = new AssetMetadataService(this.app);
    this.sectionStateManager = new SectionStateManager();
    this.dailyNavRenderer = new DailyNavigationRenderer(
      this.app, this.vaultAdapter, this.metadataExtractor, this.logger);

    this.initializeRenderers();
    this.dependencyResolver = new PropertyDependencyResolver();
    this.deltaDetector = new FrontmatterDeltaDetector();

    const exoLayoutRepo = this.exoLayoutRepository;
    this.relationContext = createRelationRowContext(this.app);
    const injectedQueryBody = rfc009Services?.queryBody;
    if (injectedQueryBody !== undefined) {
      this.queryBody = injectedQueryBody;
    } else {
      const ownQueryBodies = new ObsidianQueryBodyResolver(this.app);
      this.queryBody = (queryUid) => ownQueryBodies.resolveSparql(queryUid);
    }
    this.exoLayoutRenderer = new ExoLayoutRenderer({
      app: this.app,
      reactRenderer: this.reactRenderer,
      logger: this.logger,
      snapshotProvider: () =>
        exoLayoutRepo?.getSnapshot() ?? {
          layouts: [],
          blocks: [],
          blocksByUid: new Map(),
          blocksByLabel: new Map(),
        },
      // RFC pn__DailyNote toggles (req a38ac95b) — supplies the day's efforts
      // for `daily-efforts-by-class` blocks. Obsidian-core read-path only
      // (vault.adapter), no Platform gate → desktop↔mobile parity.
      dailyEffortsProvider: (file) =>
        collectDayEfforts(file, this.vaultAdapter, this.metadataExtractor),
      queryTableProvider: rfc009Services?.queryTableProvider,
      indexStability: rfc009Services?.indexStability,
      // RFC 40ac205a phase 1 (req 48009c63) — class reading for the core rules
      // of backlinks-table blocks (UUID → label, super classes).
      relationContext: this.relationContext,
    });
  }

  private initializeRenderers(): void {
    const services = this.resolveServices();

    this.areaTreeRenderer = new AreaTreeRenderer(
      this.app, this.reactRenderer, this.metadataExtractor,
      this.vaultAdapter, this.metadataService, this.logger);

    // RFC 93a0b2ee Task 1.2 — wire the reified-relation read-path deps without
    // touching ExocortexPlugin.ts (ctor-DI, not ExocortexPluginInterface → zero
    // overlap with parallel sessions). `notePathToIRI` comes from the lazy
    // loader's converter (same empty subjectIriPrefix the main indexer used to
    // emit the statements), so reified subjects key by the matching IRI form.
    const loader = this.lazyAssetGraphLoader;
    const notePathToIRI = loader
      ? (path: string) => loader.notePathToIRI(path)
      : undefined;
    this.relationsRenderer = new RelationsRenderer(
      this.app, this.settings, this.reactRenderer, this.backlinksCacheManager,
      this.metadataService, this.plugin, () => this.refresh(), this.vaultAdapter,
      this.tripleStore, this.isStoreReady, notePathToIRI);

    this.buttonGroupsBuilder = new ButtonGroupsBuilder({
      app: this.app,
      settings: this.settings,
      plugin: this.plugin,
      commandResolver: this.commandResolver,
      preconditionEvaluator: this.preconditionEvaluator,
      groundingExecutor: this.groundingExecutor,
      tripleStore: this.tripleStore,
      folderRepairService: services.folderRepair,
      metadataExtractor: this.metadataExtractor,
      logger: this.logger,
      refresh: () => this.refresh(),
      notificationService: this.notificationService,
      panelResolver: this.panelResolver ?? undefined,
    });

    this.dailyTasksRenderer = new DailyTasksRenderer(
      this.app, this.settings, this.plugin, this.logger,
      this.metadataExtractor, this.reactRenderer, () => this.refresh(),
      this.metadataService, this.vaultAdapter);

    this.incrementalUpdateHandler = new IncrementalUpdateHandler({
      buttonGroupsBuilder: this.buttonGroupsBuilder,
      dailyTasksRenderer: this.dailyTasksRenderer,
      getClaimedDailyPartitions: () => this.currentClaimedDailyPartitions,
      areaTreeRenderer: this.areaTreeRenderer,
      relationsRenderer: this.relationsRenderer,
      // RFC 40ac205a phase 1 — the incremental re-render of the Relations
      // section draws the same remainder as the full render.
      defaultViewRelations: (_file, relations) =>
        this.defaultViewRelations(this.currentRelationsLayout, relations),
      reactRenderer: this.reactRenderer,
      backlinksCacheManager: this.backlinksCacheManager,
      sectionStateManager: this.sectionStateManager,
      eventListenerManager: this.eventListenerManager,
    });
  }

  private resolveServices() {
    return {
      folderRepair: container.resolve(FolderRepairService),
    };
  }

  public invalidateBacklinksCache(): void {
    this.backlinksCacheManager.invalidate();
  }

  cleanup(): void {
    if (this.debounceTimeout) {
      window.clearTimeout(this.debounceTimeout);
      this.debounceTimeout = null;
    }
    this.eventListenerManager.cleanup();
    this.reactRenderer.cleanup();
    this.backlinksCacheManager.cleanup();
    this.metadataCache.cleanup();
    this.sectionStateManager.cleanup();
    this.currentFilePath = null;
    this.currentClaimedDailyPartitions = new Set();
    this.rootContainer = null;
  }

  /**
   * RFC 0002 §3.8 P13 (#3588) — cold-start COMMANDS placeholder. Rendered in
   * place of the (empty) buttons section while initial indexing is in flight,
   * so a first-run user is not staring at a blank layout. Pure DOM (no React,
   * no Node/fs) → identical on desktop and mobile. Disappears on the next
   * re-render once the store is ready and real buttons resolve.
   */
  private renderCommandsSkeleton(el: HTMLElement): void {
    const container = el.createDiv({ cls: "exocortex-buttons-section" });
    const skeleton = container.createDiv({
      cls: "exocortex-commands-skeleton",
      text: COMMANDS_SKELETON_TEXT,
    });
    skeleton.setAttribute("role", "status");
    skeleton.setAttribute("aria-busy", "true");
  }

  public async handleMetadataChange(filePath: string): Promise<void> {
    if (this.debounceTimeout) window.clearTimeout(this.debounceTimeout);

    this.debounceTimeout = window.setTimeout(() => {
      void this.applyMetadataChange(filePath);
    }, 50);
  }

  /**
   * The debounced body of {@link handleMetadataChange}. A method of its own so the
   * timer callback stays synchronous (eslint-plugin-obsidianmd `no-misused-promises`):
   * the callback starts this promise and returns, exactly as the former `async`
   * callback did — the timer never awaited it.
   */
  private async applyMetadataChange(filePath: string): Promise<void> {
    if (!this.rootContainer || filePath !== this.currentFilePath) return;

    // Use app.vault to get proper TFile instance (not IFile from adapter)
    const abstractFile = this.app.vault.getAbstractFileByPath(filePath);
    if (!abstractFile || !(abstractFile instanceof TFile)) return;
    const currentFile = abstractFile;

    const oldMetadata = this.metadataCache.get(filePath) || {};
    const newMetadata = this.metadataExtractor.extractMetadata(currentFile);
    const delta = this.deltaDetector.detectChanges(oldMetadata, newMetadata);
    const changedProps = this.deltaDetector.getAllChangedProperties(delta);

    if (changedProps.length === 0) return;

    this.metadataCache.set(filePath, newMetadata);
    const affectedSections = this.dependencyResolver.getAffectedSections(changedProps);

    // Refresh per-file triples + drop cached precondition results BEFORE
    // re-rendering the BUTTONS section. The BUTTONS section's preconditions
    // read from the triple store; without this, `updateButtons` would call
    // `buildCategoryGroups` against pre-mutation triples and reach the
    // same precondition decision as the previous render — the user-
    // visible "click does nothing" symptom on `ems__Task_zone`-gated
    // criticality buttons (Issue followup to #3279 button restore).
    //
    // Gated on `BUTTONS in affectedSections` so non-tracked frontmatter
    // changes (timestamp bumps from ai-task workflows, claimedAt/claimedBy
    // writes) continue to early-return at `changedProps.length === 0` /
    // pay no triple-store + global-cache-wipe cost. The companion +150ms
    // `scheduleHotReindex` in ExocortexPlugin still runs for the full
    // cache-invalidation path on every "changed" event.
    if (
      affectedSections.includes(LayoutSection.BUTTONS) &&
      this.prepareForRefresh
    ) {
      try {
        await this.prepareForRefresh(currentFile);
      } catch (err) {
        this.logger.warn(
          `[handleMetadataChange] prepareForRefresh failed for ${filePath}: ${String(err)}`,
        );
      }
    }

    await this.incrementalUpdateHandler.updateSections(
      this.rootContainer, currentFile, affectedSections, this.currentConfig);
  }

  public async render(source: string, el: HTMLElement, _ctx: MarkdownPostProcessorContext): Promise<void> {
    // RFC 9821a379 §Шаг 2 — a page render of this root starts: it supersedes
    // the pending query-table fills of every earlier render of the same root,
    // with or without a Layout, even if an earlier render finishes later.
    const pageGeneration = this.exoLayoutRenderer.beginPage(el);
    try {
      this.rootContainer = el;
      const config = LayoutConfigParser.parse(source);
      const currentFile = this.app.workspace.getActiveFile();

      if (!currentFile) {
        el.createDiv({ text: "No active file", cls: "exocortex-message" });
        return;
      }

      this.dailyNavRenderer.render(el, currentFile);

      const renderHeader = (c: HTMLElement, id: string, t: string) =>
        this.sectionStateManager.renderHeader(c, id, t, this.eventListenerManager);

      // RFC exo__Layout Phase 2 — resolve the Layout once (reused below for
      // both the daily-tasks suppression decision and block rendering).
      // RFC pn__DailyNote toggles (req a38ac95b; narrowed by req f56eef78,
      // #3910) — when the active layout carries a daily-efforts-by-class block
      // with partition `tasks`, that block renders the day's Tasks, so the
      // legacy catch-all DailyTasksRenderer is suppressed to avoid a duplicate
      // "Tasks" section. Daily navigation (rendered above) is preserved.
      // A layout carrying ONLY other partitions (Actions / Projects / Closed)
      // does NOT suppress: those feeds are orthogonal to the time-table, and
      // suppressing on them removed its columns, sorting and empty slots from a
      // layout that never claimed them. Back-compat: no layout, or a layout
      // without daily-efforts blocks (the common case — no exo__Layout asset
      // targets pn__DailyNote), runs the legacy renderer exactly as before.
      const layout = this.resolveLayoutForFile(currentFile);
      const layoutActive =
        layout !== null && this.settings.enableExoLayoutRenderer;
      this.currentRelationsLayout = layoutActive ? layout : null;
      const claimedDailyPartitions =
        layoutActive && layout !== null
          ? this.layoutClaimedDailyPartitions(layout, currentFile)
          : new Set<string>();
      // The legacy table's own set is «the day's efforts EXCEPT Project», i.e.
      // exactly `tasks ∪ actions`. A `tasks` block claims the bulk of it, so the
      // table steps aside entirely; an `actions` block claims only the Actions,
      // so the table keeps running and merely DROPS them — otherwise every
      // Action would render twice (once here, once in the block).
      const dailyTasksBlockActive = claimedDailyPartitions.has("tasks");

      // RFC c7da0bca Phase 3b-main — ensure the active file + its class
      // chain + prototype chain are in the triple store before button
      // resolution. The loader is idempotent + cycle-safe; per-render
      // cost is bounded by the chain depth (typically 3-5 hops).
      // Failure here is non-fatal — the existing fast/full-path chain
      // still feeds the same triples on its own schedule, so a thrown
      // ensure just means buttons render against whatever is already
      // in the store.
      if (this.lazyAssetGraphLoader) {
        try {
          await this.lazyAssetGraphLoader.ensureLoadedByIRI(
            new IRI(vaultPathToIRI(currentFile.path)),
          );
        } catch (err) {
          this.logger.warn(
            `[lazy-loader] ensureLoadedByIRI failed for ${currentFile.path}: ${String(err)}`,
          );
        }
      }

      const buttonGroups = await this.buttonGroupsBuilder.build(currentFile);
      // RFC 0002 §3.8 P13 (#3588) — when the COMMANDS region is empty AND the
      // triple store is still indexing, render a transient "indexing…" skeleton
      // instead of a blank layout. Once indexing completes an empty result is
      // trusted as genuine (no skeleton). `isStoreReady` absent → assume ready.
      const regionState = resolveCommandsRegionState(
        buttonGroups.length,
        this.isStoreReady ? this.isStoreReady() : true,
      );
      if (regionState === "buttons") {
        const buttonsContainer = el.createDiv({ cls: "exocortex-buttons-section" });
        this.reactRenderer.render(buttonsContainer, React.createElement(ActionButtonsGroup, { groups: buttonGroups }));
      } else if (regionState === "skeleton") {
        this.renderCommandsSkeleton(el);
      }

      if (!dailyTasksBlockActive) {
        await this.dailyTasksRenderer.render(el, currentFile, renderHeader, this.sectionStateManager.isCollapsed("daily-tasks"), {
          excludeActions: claimedDailyPartitions.has("actions"),
        });
      }

      const relations = await this.relationsRenderer.getAssetRelations(currentFile, config);

      // RFC exo__Layout Phase 2 — render the resolved Layout's blocks (when the
      // feature flag is on). If the layout's `coexistsWithDefault` is false,
      // skip the default AreaTree + Relations sections (full replace mode).
      // Properties block and action buttons are always preserved per RFC §62.
      if (layoutActive && layout !== null) {
        await this.exoLayoutRenderer.render(
          el,
          currentFile,
          layout,
          relations,
          pageGeneration,
        );
        if (!layout.coexistsWithDefault) {
          this.currentFilePath = currentFile.path;
          this.currentClaimedDailyPartitions = claimedDailyPartitions;
          this.currentConfig = config;
          this.metadataCache.set(
            currentFile.path,
            this.metadataExtractor.extractMetadata(currentFile),
          );
          el.addClass("exocortex-layout-rendered");
          this.logger.info(
            `Rendered ExoLayout ${layout.uid} (replace) for ${currentFile.path}`,
          );
          return;
        }
      }

      // RFC 40ac205a phase 1 (req 48009c63) — below a coexisting Layout the
      // Relations table shows the remainder: without the assets its
      // backlinks blocks matched and the groups its query blocks show. The
      // AreaTree keeps every relation (it is a tree of the area, not a table).
      const defaultRelations = await this.defaultViewRelations(
        layoutActive ? layout : null,
        relations,
      );

      await this.areaTreeRenderer.render(el, currentFile, relations, renderHeader, this.sectionStateManager.isCollapsed("area-tree"));
      if (defaultRelations !== null) {
        await this.relationsRenderer.render(el, defaultRelations.rows, config, renderHeader, this.sectionStateManager.isCollapsed("relations"), currentFile, defaultRelations.emptyText);
      }

      this.currentFilePath = currentFile.path;
      this.currentClaimedDailyPartitions = claimedDailyPartitions;
      this.currentConfig = config;
      this.metadataCache.set(currentFile.path, this.metadataExtractor.extractMetadata(currentFile));

      el.addClass("exocortex-layout-rendered");
      this.logger.debug(`Rendered UniversalLayout with ${relations.length} asset relations`);
    } catch (error) {
      this.logger.error("Failed to render UniversalLayout", { error });
      el.createDiv({ text: `Error: ${error instanceof Error ? error.message : String(error)}`, cls: "exocortex-error-message" });
    }
  }

  /**
   * What the default Relations table shows (RFC 40ac205a phase 1): all
   * relations without an active Layout; below a `coexistsWithDefault` Layout
   * the remainder ({@link relationsBelowLayout}) — with the «shown above»
   * empty text when the blocks took every relation; `null` — no table — below
   * a Layout that replaces the default view (defensive: that render never
   * reaches here, and its page has no Relations section to update).
   * Shared by the full render and the incremental re-render.
   */
  private async defaultViewRelations(
    layout: Layout | null,
    relations: AssetRelation[],
  ): Promise<DefaultViewRelations | null> {
    if (layout === null) return { rows: relations };
    if (!layout.coexistsWithDefault) return null;
    const snapshot = this.exoLayoutRepository?.getSnapshot();
    if (snapshot === undefined) return { rows: relations };
    const resolveBlock = (rawRef: string): LayoutBlock | null => {
      const normalized = WikiLinkHelpers.normalize(rawRef);
      if (!normalized) return null;
      return (
        snapshot.blocksByUid.get(normalized) ??
        snapshot.blocksByLabel.get(normalized) ??
        null
      );
    };
    const below = await relationsBelowLayout(
      layout,
      relations,
      resolveBlock,
      this.relationContext,
      this.queryBody,
    );
    return below.allShown
      ? { rows: below.rows, emptyText: RELATIONS_ALL_SHOWN_TEXT }
      : { rows: below.rows };
  }

  private resolveLayoutForFile(
    file: TFile,
  ): import("@kitelev/exocortex-core").Layout | null {
    if (this.layoutSelector === null) return null;
    const cache = this.app.metadataCache.getFileCache(file);
    const raw = cache?.frontmatter?.["exo__Instance_class"];
    const classes = Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === "string")
      : typeof raw === "string"
        ? [raw]
        : [];
    if (classes.length === 0) return null;
    return this.layoutSelector.resolve(classes);
  }

  /**
   * RFC pn__DailyNote toggles (req a38ac95b; narrowed by req f56eef78, #3910) —
   * whether the resolved layout claims the legacy time-table's territory, i.e.
   * carries a `daily-efforts-by-class` block with partition `tasks`. ONLY that
   * partition suppresses the legacy DailyTasksRenderer: its catch-all "Tasks"
   * would duplicate a Tasks block, but it does NOT duplicate an Actions /
   * Projects / Closed block — those are orthogonal feeds, and suppressing on
   * them took the table's columns, sorting and empty slots from a layout that
   * never asked for it. Resolves block refs against the ExoLayout snapshot;
   * returns false when the repository is absent (back-compat).
   */
  private layoutClaimedDailyPartitions(
    layout: import("@kitelev/exocortex-core").Layout,
    file: TFile,
  ): ReadonlySet<string> {
    const claimed = new Set<string>();
    const snapshot = this.exoLayoutRepository?.getSnapshot();
    if (snapshot === undefined) return claimed;
    // ⛔ A partition counts as claimed only if its block will ACTUALLY render.
    // `ExoLayoutRenderer` skips a block resolved as not-visible entirely (no
    // DOM, no React render) — so a gate that ignores visibility hands the
    // partition to a block that draws nothing while the legacy table steps
    // aside, and the day's efforts appear NOWHERE. Same helper, same
    // frontmatter source as the renderer, so the two sides cannot disagree.
    const noteFrontmatter = (this.app.metadataCache.getFileCache(file)
      ?.frontmatter ?? null) as Record<string, unknown> | null;
    for (const rawRef of layout.blocks) {
      const normalized = WikiLinkHelpers.normalize(rawRef);
      if (!normalized) continue;
      const block =
        snapshot.blocksByUid.get(normalized) ??
        snapshot.blocksByLabel.get(normalized);
      if (block !== undefined && block.kind === "daily-efforts-by-class") {
        if (
          !resolveDailyEffortVisibility(
            block.partition,
            noteFrontmatter,
            block.visible,
          )
        ) {
          continue;
        }
        claimed.add(block.partition);
      }
    }
    return claimed;
  }

  public async refresh(_el?: HTMLElement): Promise<void> {
    if (!this.rootContainer) {
      this.logger.error("Cannot refresh: root container not set");
      return;
    }

    const scrollParent = this.rootContainer.closest(".cm-scroller") ||
      this.rootContainer.closest(".markdown-preview-view") ||
      this.rootContainer.closest(".workspace-leaf-content");
    const scrollTop = scrollParent?.scrollTop || 0;

    const source = this.rootContainer.getAttribute("data-source") || "";
    this.rootContainer.empty();
    await this.render(source, this.rootContainer, {} as MarkdownPostProcessorContext);

    window.setTimeout(() => { if (scrollParent) scrollParent.scrollTop = scrollTop; }, 50);
  }
}
