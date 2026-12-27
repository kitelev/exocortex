import { flushPromises, waitForCondition } from "./helpers/testHelpers";
import "reflect-metadata";
import { container } from "tsyringe";
import ExocortexPlugin from "../../src/ExocortexPlugin";
import { MarkdownView, TFile } from "obsidian";
import { LoggerFactory } from "../../src/adapters/logging/LoggerFactory";
import { ObsidianVaultAdapter } from "../../src/adapters/ObsidianVaultAdapter";
import { UniversalLayoutRenderer } from "../../src/presentation/renderers/UniversalLayoutRenderer";
import { CommandManager } from "../../src/application/services/CommandManager";
import { TaskStatusService, DI_TOKENS, registerCoreServices, resetContainer, IRI, Literal, Triple } from "@kitelev/exocortex-core";
import { TaskTrackingService } from "../../src/application/services/TaskTrackingService";
import { AliasSyncService } from "../../src/application/services/AliasSyncService";
import { ExocortexSettingTab } from "../../src/presentation/settings/ExocortexSettingTab";
import { DEFAULT_SETTINGS } from "../../src/domain/settings/ExocortexSettings";
import { type BurstThrottle, RESOLVED_RESCAN_INTERVAL_MS } from "../../src/infrastructure/timer";
import { ProfileApplyManager } from "../../src/infrastructure/adapters/ProfileApplyManager";

// Mock all dependencies
jest.mock("../../src/adapters/logging/LoggerFactory");
jest.mock("../../src/adapters/ObsidianVaultAdapter");
jest.mock("../../src/presentation/renderers/UniversalLayoutRenderer");
jest.mock("../../src/application/services/CommandManager");
jest.mock("../../src/application/services/TaskTrackingService");
jest.mock("../../src/application/services/AliasSyncService");
jest.mock("../../src/presentation/settings/ExocortexSettingTab");
jest.mock("../../src/infrastructure/di/PluginContainer", () => ({
  PluginContainer: {
    setup: jest.fn(),
    reset: jest.fn(),
  },
}));

describe("ExocortexPlugin", () => {
  let plugin: ExocortexPlugin;
  let mockApp: any;
  let mockLogger: any;
  let mockLayoutRenderer: any;
  let mockCommandManager: any;
  let mockTaskStatusService: any;
  let mockTaskTrackingService: any;
  let mockAliasSyncService: any;
  let mockWorkspace: any;
  let mockMetadataCache: any;
  let mockVault: any;
  let mockView: any;

  beforeEach(() => {
    jest.clearAllMocks();
    resetContainer();

    // Setup DI container with mock dependencies
    const mockVaultAdapterForDI = {
      create: jest.fn().mockResolvedValue({ path: "test.md", basename: "test", name: "test.md", parent: null }),
      read: jest.fn().mockResolvedValue(""),
      modify: jest.fn().mockResolvedValue(undefined),
      getAllFiles: jest.fn().mockReturnValue([]),
      getFrontmatter: jest.fn().mockReturnValue({}),
      exists: jest.fn().mockResolvedValue(true),
      updateFrontmatter: jest.fn().mockResolvedValue(undefined),
    };
    const mockLoggerForDI = {
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
    };
    container.register(DI_TOKENS.IVaultAdapter, { useValue: mockVaultAdapterForDI });
    container.register(DI_TOKENS.ILogger, { useValue: mockLoggerForDI });
    registerCoreServices();

    // Setup mock logger
    mockLogger = {
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
    };
    (LoggerFactory.create as jest.Mock).mockReturnValue(mockLogger);

    // Setup mock view
    mockView = {
      containerEl: document.createElement("div"),
      getMode: jest.fn().mockReturnValue("preview"), // Default to Reading Mode (preview)
    };

    // Create metadata container in view
    const metadataContainer = document.createElement("div");
    metadataContainer.className = "metadata-container";
    mockView.containerEl.appendChild(metadataContainer);

    // Setup mock workspace
    mockWorkspace = {
      getActiveViewOfType: jest.fn().mockReturnValue(mockView),
      getActiveFile: jest.fn(),
      getLeavesOfType: jest.fn().mockReturnValue([]),
      on: jest.fn().mockReturnValue({ unsubscribe: jest.fn() }),
      onLayoutReady: jest.fn().mockImplementation((cb: () => void) => cb()),
    };

    // Setup mock metadata cache
    mockMetadataCache = {
      on: jest.fn().mockReturnValue({ unsubscribe: jest.fn() }),
      offref: jest.fn(),
      getFileCache: jest.fn(),
    };

    // Setup mock vault
    mockVault = {
      on: jest.fn().mockReturnValue({ unsubscribe: jest.fn() }),
      getName: jest.fn().mockReturnValue("Test Vault"),
      getMarkdownFiles: jest.fn().mockReturnValue([]),
    };

    // Setup mock app
    mockApp = {
      workspace: mockWorkspace,
      metadataCache: mockMetadataCache,
      vault: mockVault,
    };

    // Setup mock layout renderer
    mockLayoutRenderer = {
      render: jest.fn().mockResolvedValue(undefined),
      invalidateBacklinksCache: jest.fn(),
      cleanup: jest.fn(),
    };
    (UniversalLayoutRenderer as jest.Mock).mockImplementation(() => mockLayoutRenderer);

    // Setup mock command manager
    mockCommandManager = {
      registerAllCommands: jest.fn(),
    };
    (CommandManager as jest.Mock).mockImplementation(() => mockCommandManager);

    // TaskStatusService is now resolved from DI container, spy on its methods
    mockTaskStatusService = container.resolve(TaskStatusService);
    jest.spyOn(mockTaskStatusService, 'syncEffortEndTimestamp').mockResolvedValue(undefined);
    jest.spyOn(mockTaskStatusService, 'shiftPlannedEndTimestamp').mockResolvedValue(undefined);

    // Setup mock task tracking service
    mockTaskTrackingService = {
      handleFileChange: jest.fn().mockResolvedValue(undefined),
    };
    (TaskTrackingService as jest.Mock).mockImplementation(() => mockTaskTrackingService);

    // Setup mock alias sync service
    mockAliasSyncService = {
      syncAliases: jest.fn().mockResolvedValue(undefined),
    };
    (AliasSyncService as jest.Mock).mockImplementation(() => mockAliasSyncService);

    // Setup mock settings tab
    (ExocortexSettingTab as jest.Mock).mockImplementation(() => ({}));

    // Create plugin instance with mocked app
    plugin = new ExocortexPlugin(mockApp, {} as any);

    // Mock plugin methods that interact with Obsidian API
    plugin.loadData = jest.fn().mockResolvedValue({});
    plugin.saveData = jest.fn().mockResolvedValue(undefined);
    plugin.registerEvent = jest.fn();
    plugin.addSettingTab = jest.fn();
    plugin.registerMarkdownCodeBlockProcessor = jest.fn();
    plugin.registerEditorExtension = jest.fn();
  });

  afterEach(() => {
    jest.clearAllMocks();
    resetContainer();
    // Clean up any DOM elements created during tests
    document.querySelectorAll(".exocortex-auto-layout").forEach(el => el.remove());
  });

  describe("onload", () => {
    it("should initialize all components successfully", async () => {
      // Arrange
      mockWorkspace.getActiveFile.mockReturnValue({ path: "test.md" });

      // Act
      await plugin.onload();

      // Assert
      expect(LoggerFactory.create).toHaveBeenCalledWith("ExocortexPlugin");
      expect(mockLogger.info).toHaveBeenCalledWith("Loading Exocortex Plugin");
      expect(plugin.loadData).toHaveBeenCalled();
      expect(ObsidianVaultAdapter).toHaveBeenCalledWith(mockVault, mockMetadataCache, mockApp);
      const rendererCall = (UniversalLayoutRenderer as jest.Mock).mock.calls[0];
      expect(rendererCall[0]).toBe(mockApp);
      expect(rendererCall[1]).toEqual(plugin.settings);
      expect(rendererCall[2]).toBe(plugin);
      expect(rendererCall[3]).toBe(plugin.vaultAdapter);
      // TaskStatusService is now resolved from DI container, not instantiated directly
      expect(TaskTrackingService).toHaveBeenCalledWith(mockApp, mockVault, mockMetadataCache);
      expect(CommandManager).toHaveBeenCalledWith(mockApp);
      expect(mockCommandManager.registerAllCommands).toHaveBeenCalled();
      expect(plugin.addSettingTab).toHaveBeenCalled();
      // 10 - 4 semantic search file events (create, modify, delete, rename) = 6
      // + 1 PrintNameRuleService refresh + 1 ThemeResolver invalidation (RFC-024 Phase 1) = 8
      // + 3 PanelResolver invalidations (RFC-024 Phase 3 — layout/binding `changed`, `deleted`, vault `rename`) = 11
      // + 3 ObsidianQueryBodyResolver cache invalidations (RFC c78cc5c8 Phase 1a — metadata `changed`, vault `delete`, vault `rename`) = 14
      // + 3 ExocmdFastResolver cache invalidations (Issue #3171 — metadata `changed`, vault `delete`, vault `rename`) = 17
      // + 3 LazyAssetGraphLoader.forget (RFC c7da0bca Phase 3b-main — metadata `changed`, vault `rename`, vault `delete`) = 20
      // - 3 exocmd-cache invalidation handlers (RFC c7da0bca Phase 3c-2 — metadata `changed`, vault `delete`, vault `rename` filtered to assetspaces/exocmd) = 17
      expect(plugin.registerEvent).toHaveBeenCalledTimes(17);
      expect(mockLogger.info).toHaveBeenCalledWith("Exocortex Plugin loaded successfully");
    });

    it("should register all event listeners", async () => {
      // Act
      await plugin.onload();

      // Assert
      expect(mockMetadataCache.on).toHaveBeenCalledWith("resolved", expect.any(Function));
      expect(mockMetadataCache.on).toHaveBeenCalledWith("changed", expect.any(Function));
      expect(mockWorkspace.on).toHaveBeenCalledWith("file-open", expect.any(Function));
      expect(mockWorkspace.on).toHaveBeenCalledWith("active-leaf-change", expect.any(Function));
      expect(mockWorkspace.on).toHaveBeenCalledWith("layout-change", expect.any(Function));
    });

    it("should handle initial render when active file exists", async () => {
      // Arrange
      mockWorkspace.getActiveFile.mockReturnValue({ path: "test.md" });

      // Act
      await plugin.onload();

      // Wait for setTimeout
      await flushPromises();

      // Assert
      expect(mockWorkspace.getActiveFile).toHaveBeenCalled();
    });

    it("should handle errors during initialization", async () => {
      // Arrange
      const error = new Error("Initialization failed");
      plugin.loadData = jest.fn().mockRejectedValue(error);

      // Act & Assert
      await expect(plugin.onload()).rejects.toThrow("Initialization failed");
      expect(mockLogger.error).toHaveBeenCalledWith("Failed to load Exocortex Plugin", error);
    });

    it("should not render initially when no active file", async () => {
      // Arrange
      mockWorkspace.getActiveFile.mockReturnValue(null);

      // Act
      await plugin.onload();

      // Wait for potential setTimeout
      await flushPromises();

      // Assert
      expect(mockWorkspace.getActiveFile).toHaveBeenCalled();
      // Layout should not be rendered
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();
    });
  });

  // RFC 9821a379 decision 4 (ticket 035da1eb, AC4) — the LayoutSelector built
  // in onload resolves a bare-UID class ref to its label through the
  // metadataCache, so a Layout with `targetClass: [[uid]]` applies to a note
  // whose class is written `[[pn__DailyNote]]`. Guards the WIRING: the core
  // axes (LayoutSelector.canonical.test.ts) cannot see whether onload passes
  // the resolver.
  describe("RFC 9821a379 — LayoutSelector wired with the metadataCache resolver", () => {
    it("W1 @req:ddd9b7f1-3f53-4514-ad8a-f764827fcbbe a Layout targeting [[uid]] is selected for a note whose class is [[pn__DailyNote]]", async () => {
      const dailyNoteUid = "b04e7a3e-6b49-4984-9f8d-b74e9f36818b";
      mockMetadataCache.getFirstLinkpathDest = jest.fn((linkpath: string) =>
        linkpath === dailyNoteUid ? { path: `classes/${dailyNoteUid}.md` } : null,
      );
      mockMetadataCache.getFileCache = jest.fn((file: { path?: string }) =>
        file?.path === `classes/${dailyNoteUid}.md`
          ? { frontmatter: { exo__Asset_label: "pn__DailyNote" } }
          : null,
      );

      await plugin.onload();

      const internals = plugin as unknown as {
        layoutSelector: { resolve(classes: readonly string[]): { uid: string } | null };
        exoLayoutRepository: { getSnapshot(): unknown };
      };
      const layout = {
        uid: "layout-daily",
        label: "Daily",
        targetClass: dailyNoteUid,
        blocks: ["b"],
        priority: 0,
        coexistsWithDefault: true,
        sourcePath: "layout-daily.md",
      };
      jest.spyOn(internals.exoLayoutRepository, "getSnapshot").mockReturnValue({
        layouts: [layout],
        blocks: [],
        blocksByUid: new Map(),
        blocksByLabel: new Map(),
      });

      expect(internals.layoutSelector.resolve(["[[pn__DailyNote]]"])?.uid).toBe("layout-daily");
      expect(internals.layoutSelector.resolve(["[[ems__Task]]"])).toBeNull();
    });
  });

  // RFC 9821a379 §Шаг 2 / decision 7 (ticket 058bad52) — the query-table row
  // provider and the «индекс стабилен» flag are wired in onload, and the flag
  // is marked at the two moments the plugin already treats as «indexing
  // complete» (#3472): a warm-cache eager walk, or the post-`resolved` refresh.
  describe("RFC 9821a379 — query-table provider and index stability wired in onload", () => {
    let resolvedHandler: (() => void) | undefined;
    let spies: jest.SpyInstance[] = [];

    beforeEach(async () => {
      resolvedHandler = undefined;
      mockMetadataCache.on.mockImplementation((event: string, cb: () => void) => {
        if (event === "resolved") resolvedHandler = cb;
        return { unsubscribe: jest.fn() };
      });
      const sparqlApiModule = await import("../../src/application/api/SPARQLApi");
      spies = [
        jest.spyOn(sparqlApiModule.SPARQLApi.prototype, "refresh").mockResolvedValue(undefined),
        jest.spyOn(sparqlApiModule.SPARQLApi.prototype, "query").mockResolvedValue({ bindings: [], count: 0 } as never),
      ];
    });

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
      delete mockMetadataCache.initialized;
    });

    it("W2 @req:23f10730-82f7-4037-b566-da79d5fa3378 the layout renderer receives the row provider and the plugin's index-stability flag", async () => {
      await plugin.onload();
      const options = (UniversalLayoutRenderer as jest.Mock).mock.calls[0][4];
      // An optional option, so TypeScript does not prove it is passed — the
      // wiring is what this axis checks (the provider itself: O1, O2).
      expect(options.queryTableProvider).toEqual(expect.any(Function));
      expect(options.indexStability).toBe(plugin.indexStability);
    });

    it("W3 @req:23f10730-82f7-4037-b566-da79d5fa3378 the index is not stable between 'resolved' and the end of the authoritative refresh; it is after", async () => {
      let finish!: () => void;
      spies[0].mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      await plugin.onload();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(false);
      resolvedHandler!();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(false);
      finish();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(true);
    });

    it("W4 @req:23f10730-82f7-4037-b566-da79d5fa3378 an eager walk over an already-resolved metadataCache makes the index stable without waiting for 'resolved'", async () => {
      mockMetadataCache.initialized = true;
      await plugin.onload();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(true);
    });

    it("W5 @req:23f10730-82f7-4037-b566-da79d5fa3378 a metadataCache that resolves DURING the eager walk does not make the partial store stable", async () => {
      let finishWalk!: () => void;
      spies[1].mockImplementation(
        () =>
          new Promise((resolve) => {
            finishWalk = () => resolve({ bindings: [], count: 0 });
          }),
      );
      await plugin.onload();
      await flushPromises();
      mockMetadataCache.initialized = true;
      finishWalk();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(false);
    });

    it("W6 @req:23f10730-82f7-4037-b566-da79d5fa3378 a failed authoritative refresh is reported to the blocks instead of an endless wait", async () => {
      spies[0].mockRejectedValue(new Error("walk failed"));
      await plugin.onload();
      await flushPromises();
      resolvedHandler!();
      await flushPromises();
      await flushPromises();
      await expect(plugin.indexStability.whenStable()).resolves.toEqual({
        kind: "failed",
        message: "walk failed",
      });
    });

    it("W8 @req:23f10730-82f7-4037-b566-da79d5fa3378 a completed full rebuild counted by the plugin's index makes it stable", async () => {
      await plugin.onload();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(false);
      jest
        .spyOn(plugin.sparql, "getCompletedIndexRefreshCount")
        .mockReturnValue(1);
      expect(plugin.indexStability.isStable()).toBe(true);
    });

    it("W9 @req:23f10730-82f7-4037-b566-da79d5fa3378 a failed eager walk over an already-resolved cache is reported (no post-resolve refresh may follow)", async () => {
      mockMetadataCache.initialized = true;
      spies[1].mockRejectedValue(new Error("eager failed"));
      await plugin.onload();
      await flushPromises();
      await expect(plugin.indexStability.whenStable()).resolves.toEqual({
        kind: "failed",
        message: "eager failed",
      });
    });

    it("W10 @req:23f10730-82f7-4037-b566-da79d5fa3378 a failed eager walk over a cold cache is not reported — the post-resolve refresh decides", async () => {
      spies[1].mockRejectedValue(new Error("eager failed"));
      await plugin.onload();
      await flushPromises();
      let outcome: unknown = "pending";
      void plugin.indexStability.whenStable().then((o) => {
        outcome = o;
      });
      await flushPromises();
      expect(outcome).toBe("pending");
      resolvedHandler!();
      await flushPromises();
      await flushPromises();
      expect(outcome).toEqual({ kind: "stable" });
    });

    it("W7 @req:23f10730-82f7-4037-b566-da79d5fa3378 the stability flag reads the plugin's index-rebuild state", async () => {
      mockMetadataCache.initialized = true;
      await plugin.onload();
      await flushPromises();
      expect(plugin.indexStability.isStable()).toBe(true);
      jest.spyOn(plugin.sparql, "isIndexRefreshing").mockReturnValue(true);
      expect(plugin.indexStability.isStable()).toBe(false);
    });

    // RFC 9821a379 AC10 (founder's decision 2026-10-30): a deletion changes no
    // other file's frontmatter, so only this subscription re-renders the page.
    async function deleteIndexedNote(): Promise<{
      scheduled: unknown[][];
      render: jest.SpyInstance;
    }> {
      await plugin.onload();
      await flushPromises();
      const internals = plugin as unknown as {
        timerManager: {
          setTimeout(name: string | null, cb: () => void, ms: number): unknown;
        };
        autoRenderLayout(): void;
      };
      const timers = jest
        .spyOn(internals.timerManager, "setTimeout")
        .mockReturnValue(null);
      const render = jest
        .spyOn(internals, "autoRenderLayout")
        .mockImplementation(() => undefined);
      await plugin.sparql.getTripleStore().add(
        new Triple(
          new IRI("obsidian://vault/episodes/e1.md"),
          new IRI("https://exocortex.my/ontology/exo#Asset_label"),
          new Literal("E1"),
        ),
      );
      const indexer = plugin.sparql.getRdfIndexer() as unknown as {
        removeFile(file: TFile): Promise<void>;
      };
      await indexer.removeFile({ path: "episodes/e1.md" } as TFile);
      return {
        scheduled: timers.mock.calls.filter(
          ([name]) => name === "auto-layout-delete",
        ),
        render,
      };
    }

    it("W11 @req:23f10730-82f7-4037-b566-da79d5fa3378 a note the index removed re-renders the open page", async () => {
      const { scheduled, render } = await deleteIndexedNote();
      expect(scheduled).toHaveLength(1);
      expect(render).not.toHaveBeenCalled();
      (scheduled[0][1] as () => void)();
      expect(render).toHaveBeenCalledTimes(1);
    });

    it("W13 @req:23f10730-82f7-4037-b566-da79d5fa3378 the re-render after a deletion is debounced 150 ms under one key", async () => {
      const { scheduled } = await deleteIndexedNote();
      expect(scheduled.map((call) => call[2])).toEqual([150]);
    });

    it("W12 @req:23f10730-82f7-4037-b566-da79d5fa3378 the re-render after a deletion is wired on mobile too (Desktop↔Mobile parity)", async () => {
      const obsidianMock = await import("obsidian");
      const platform = (
        obsidianMock as unknown as {
          Platform: { isMobile: boolean; isDesktop: boolean };
        }
      ).Platform;
      const originalIsMobile = platform.isMobile;
      const originalIsDesktop = platform.isDesktop;
      platform.isMobile = true;
      platform.isDesktop = false;
      try {
        const { scheduled } = await deleteIndexedNote();
        expect(scheduled).toHaveLength(1);
      } finally {
        platform.isMobile = originalIsMobile;
        platform.isDesktop = originalIsDesktop;
      }
    });
  });

  // RFC 0002 §3.8 P12 (#3588) — «Exocortex: Open logs». The command surfaces
  // the persisted log file (plugin data folder). Per the Desktop↔Mobile
  // Command Parity invariant it MUST register UNCONDITIONALLY — no
  // `Platform.isMobile ? null` gating — because it reads via the DataAdapter
  // and renders a pure-DOM modal that works on both platforms.
  describe("Issue #3588 §3.8 — «Open logs» command (Desktop↔Mobile parity)", () => {
    const registeredIds = (spy: jest.SpyInstance): (string | undefined)[] =>
      spy.mock.calls.map((c) => (c[0] as { id?: string }).id);

    it("registers `open-logs` on desktop", async () => {
      const addCommandSpy = jest.spyOn(plugin, "addCommand");
      await plugin.onload();
      expect(registeredIds(addCommandSpy)).toContain("open-logs");
    });

    it("registers `open-logs` on mobile (no Platform gating)", async () => {
      const obsidianMock = await import("obsidian");
      const platform = (
        obsidianMock as unknown as {
          Platform: { isMobile: boolean; isDesktop: boolean };
        }
      ).Platform;
      const originalIsMobile = platform.isMobile;
      const originalIsDesktop = platform.isDesktop;
      platform.isMobile = true;
      platform.isDesktop = false;
      const addCommandSpy = jest.spyOn(plugin, "addCommand");
      try {
        await plugin.onload();
        expect(registeredIds(addCommandSpy)).toContain("open-logs");
      } finally {
        platform.isMobile = originalIsMobile;
        platform.isDesktop = originalIsDesktop;
      }
    });
  });

  // RFC daa1988f Ч2 (req 9000c1d8) — the removal check of a profile switch is
  // wired on BOTH platforms (Desktop↔Mobile parity): its ports read
  // `vault.adapter` and `requestUrl`, nothing platform-only.
  describe("RFC daa1988f Ч2 — the removal check is wired into the profile switch", () => {
    const wired = (): { ports: unknown; editors: unknown } => {
      const mgr = plugin.profileApplyManager as unknown as {
        removalCheckPorts?: unknown;
        closeEditorsUnder?: unknown;
      } | null;
      return {
        ports: typeof mgr?.removalCheckPorts,
        editors: typeof mgr?.closeEditorsUnder,
      };
    };

    it("WR1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 wires the removal check on desktop", async () => {
      await plugin.onload();
      expect(wired()).toEqual({ ports: "function", editors: "function" });
    });

    it("WR3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 sweeps .exocortex/removing/ on load", async () => {
      const sweep = jest.spyOn(ProfileApplyManager.prototype, "sweepRemovalLeftovers");
      try {
        await plugin.onload();
        expect(sweep).toHaveBeenCalled();
      } finally {
        sweep.mockRestore();
      }
    });

    it("WR4 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 unloading abandons the runs of the profile switch (review r3 C2)", async () => {
      const abandon = jest.spyOn(ProfileApplyManager.prototype, "abandonRuns");
      try {
        await plugin.onload();
        expect(abandon).not.toHaveBeenCalled();
        plugin.onunload();
        expect(abandon).toHaveBeenCalledTimes(1);
      } finally {
        abandon.mockRestore();
      }
    });

    it("WR2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 wires the removal check on mobile (no Platform gating)", async () => {
      const obsidianMock = await import("obsidian");
      const platform = (
        obsidianMock as unknown as {
          Platform: { isMobile: boolean; isDesktop: boolean };
        }
      ).Platform;
      const originalIsMobile = platform.isMobile;
      const originalIsDesktop = platform.isDesktop;
      platform.isMobile = true;
      platform.isDesktop = false;
      try {
        await plugin.onload();
        expect(wired()).toEqual({ ports: "function", editors: "function" });
      } finally {
        platform.isMobile = originalIsMobile;
        platform.isDesktop = originalIsDesktop;
      }
    });
  });

  // Dedup «Open logs» ↔ «Open activity log» (interview decision (b), 2026-06-20).
  // The two commands are functionally distinct (live in-memory stream vs saved
  // file) but were easy to confuse in the palette; disambiguate their display
  // names with «(live)» / «(saved)» qualifiers. The command ids stay stable
  // (`open-activity-log` / `open-logs`) so existing hotkeys keep working.
  describe("Dedup logs — disambiguated command names (live / saved)", () => {
    const nameById = (spy: jest.SpyInstance): Map<string, string> =>
      new Map(
        spy.mock.calls.map((c) => {
          const cmd = c[0] as { id?: string; name?: string };
          return [cmd.id ?? "", cmd.name ?? ""];
        }),
      );

    it("registers «Open activity log (live)» under the stable `open-activity-log` id", async () => {
      const addCommandSpy = jest.spyOn(plugin, "addCommand");
      await plugin.onload();
      const names = nameById(addCommandSpy);
      expect(names.get("open-activity-log")).toBe("Open activity log (live)");
    });

    it("registers «Open log file (saved)» under the stable `open-logs` id", async () => {
      const addCommandSpy = jest.spyOn(plugin, "addCommand");
      await plugin.onload();
      const names = nameById(addCommandSpy);
      expect(names.get("open-logs")).toBe("Open log file (saved)");
    });

    // Guards the production cross-nav wiring: both commands must route through the
    // helper that opens the modal WITH the reciprocal cross-nav hook. A regression
    // that inlines `new ActivityLogModal(this.app, this.activityLog)` in the
    // callback (dropping the hook) compiles fine — the param is optional — but
    // would no longer call the helper, so this test fails.
    const callbackById = (spy: jest.SpyInstance, id: string): (() => void) | undefined =>
      spy.mock.calls
        .map((c) => c[0] as { id?: string; callback?: () => void })
        .find((cmd) => cmd.id === id)?.callback;

    it("`open-activity-log` callback routes through the cross-nav-wired helper", async () => {
      const addCommandSpy = jest.spyOn(plugin, "addCommand");
      const helperSpy = jest
        .spyOn(
          plugin as unknown as { openActivityLogModal: () => void },
          "openActivityLogModal",
        )
        .mockImplementation(() => {});
      await plugin.onload();
      const callback = callbackById(addCommandSpy, "open-activity-log");
      expect(callback).toBeDefined();
      callback!();
      expect(helperSpy).toHaveBeenCalledTimes(1);
    });

    it("`open-logs` callback routes through the cross-nav-wired helper", async () => {
      const addCommandSpy = jest.spyOn(plugin, "addCommand");
      const helperSpy = jest
        .spyOn(
          plugin as unknown as { openLogFileModal: () => void },
          "openLogFileModal",
        )
        .mockImplementation(() => {});
      await plugin.onload();
      const callback = callbackById(addCommandSpy, "open-logs");
      expect(callback).toBeDefined();
      callback!();
      expect(helperSpy).toHaveBeenCalledTimes(1);
    });
  });

  // Issue #3554 — profile apply → next Obsidian load hangs at "Loading plugins…".
  // After an `Apply profile` sets `data.local.json.activeProfileUid`, the next
  // load deadlocked: `registerProfileCommands` (awaited by `onload`) awaited the
  // profile recovery/reconcile block inline, and `ProfileApplyManager.reconcileToLocal`
  // can open a blocking confirm modal (`confirmGate.confirmApply`). During onload,
  // BEFORE `workspace.onLayoutReady` fires, that modal never resolves → the inline
  // `await` never returns → `onload` never resolves → Obsidian hangs forever at
  // "Loading plugins…" (`layoutReady` never fires, vault unusable). The fix defers
  // the whole recovery/reconcile block to `onLayoutReady`, so onload returns promptly
  // and any reconcile modal is shown only after the UI is interactive.
  describe("Issue #3554 — profile recovery must not block onload (deferred to onLayoutReady)", () => {
    beforeEach(() => {
      // Give the device-local store a working adapter so registerProfileCommands
      // reaches the recovery block (PluginLocalDataStore reads data.local.json).
      mockApp.vault.adapter = {
        exists: jest.fn().mockResolvedValue(false),
        read: jest.fn().mockResolvedValue("{}"),
        write: jest.fn().mockResolvedValue(undefined),
      };
    });

    it("onload completes even when a profile recovery op never resolves (deferred past layoutReady)", async () => {
      // `onLayoutReady` CAPTURES callbacks without running them — faithfully
      // simulates the real onload window where `layoutReady` has NOT fired yet.
      const deferred: Array<() => void> = [];
      mockWorkspace.onLayoutReady = jest.fn((cb: () => void) => {
        deferred.push(cb);
      });

      // Stand-in for the reconcile confirm-modal deadlock: a recovery op whose
      // promise NEVER resolves. If onload awaits it inline (the bug), onload hangs
      // forever. recoverIfNeeded() runs unconditionally in the recovery block, so
      // it is a reliable probe regardless of desktop/mobile applyDeps wiring.
      const neverResolves = new Promise<{
        recovered: boolean;
        targetUid: string | null;
      }>(() => {
        /* never settles */
      });
      const recoverSpy = jest
        .spyOn(ProfileApplyManager.prototype, "recoverIfNeeded")
        .mockReturnValue(neverResolves);

      // onload MUST resolve promptly despite the hanging recovery op.
      const outcome = await Promise.race([
        plugin.onload().then(() => "resolved" as const),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2000)),
      ]);
      expect(outcome).toBe("resolved");

      // The recovery block was DEFERRED, not awaited inline: recoverIfNeeded is
      // not invoked during onload (it would run only after layoutReady fires)…
      expect(recoverSpy).not.toHaveBeenCalled();
      // …and it was scheduled via onLayoutReady.
      expect(mockWorkspace.onLayoutReady).toHaveBeenCalled();
    });
  });

  // RFC c7da0bca Phase 3c-2 — deleted the "Issue #3190 — bootstrap-
  // resolved gate around exocmd cache invalidation" describe block.
  // The subject matter (`bindingsCache.clear()` + fast-resolver
  // invalidation gated by `bootstrapResolved`) is gone with the
  // legacy cold-start infrastructure deletion. Per-file invalidation
  // on the lazy loader is exercised by `LazyAssetGraphLoader`'s own
  // unit tests (`forget` + `clearAll` + race tests).

  describe("onunload", () => {
    it("should clean up and log unload", async () => {
      // Arrange
      await plugin.onload();

      // Add some auto-rendered layouts to DOM
      const layout1 = document.createElement("div");
      layout1.className = "exocortex-auto-layout";
      document.body.appendChild(layout1);

      const layout2 = document.createElement("div");
      layout2.className = "exocortex-auto-layout";
      document.body.appendChild(layout2);

      // Act
      await plugin.onunload();

      // Assert
      expect(mockLogger.info).toHaveBeenCalledWith("Exocortex Plugin unloaded");
      expect(document.querySelectorAll(".exocortex-auto-layout").length).toBe(0);
    });

    // eslint-plugin-obsidianmd 0.6 no-misused-promises: Obsidian calls onunload()
    // synchronously and never awaits it. The former `async onunload` awaited
    // sparql.dispose() first, so every later cleanup ran in a microtask and a
    // rejected dispose skipped them all. Now the cleanups run in the same call
    // and the dispose failure is logged.
    it("runs every cleanup synchronously even when the SPARQL dispose rejects", async () => {
      await plugin.onload();
      const failure = new Error("indexer dispose exploded");
      jest.spyOn(plugin.sparql, "dispose").mockRejectedValue(failure);
      document.body.insertAdjacentHTML("beforeend", '<div class="exocortex-auto-layout"></div>');
      expect(document.querySelectorAll(".exocortex-auto-layout").length).toBe(1);
      mockLogger.info.mockClear();

      const returned = plugin.onunload() as unknown;
      // A promise here is the old async shape; swallow it so the assertions below,
      // not an unhandled rejection, report the regression.
      if (returned instanceof Promise) returned.catch(() => undefined);

      expect(returned).toBeUndefined();
      expect(mockLogger.info).toHaveBeenCalledWith("Exocortex Plugin unloaded");
      expect(document.querySelectorAll(".exocortex-auto-layout").length).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockLogger.error).toHaveBeenCalledWith(
        "Failed to dispose the SPARQL API on unload",
        failure,
      );
    });
  });

  describe("loadSettings", () => {
    it("should load and merge settings with defaults", async () => {
      // Arrange
      const savedSettings = {
        layoutVisible: false,
        showEffortArea: false,
      };
      plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

      // Act
      await plugin.loadSettings();

      // Assert
      expect(plugin.loadData).toHaveBeenCalled();
      expect(plugin.settings).toEqual({
        ...DEFAULT_SETTINGS,
        ...savedSettings,
      });
    });

    it("should use default settings when no saved data", async () => {
      // Arrange
      plugin.loadData = jest.fn().mockResolvedValue(null);

      // Act
      await plugin.loadSettings();

      // Assert
      expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
    });

    it("should have autoAdjustPlannedEndTimestamp disabled by default (Issue #2142)", async () => {
      // Arrange
      plugin.loadData = jest.fn().mockResolvedValue(null);

      // Act
      await plugin.loadSettings();

      // Assert
      // Default should be false to prevent double-shift issues with Obsidian Sync
      expect(plugin.settings.autoAdjustPlannedEndTimestamp).toBe(false);
    });

    it("should persist autoAdjustPlannedEndTimestamp setting when enabled", async () => {
      // Arrange
      const savedSettings = {
        autoAdjustPlannedEndTimestamp: true,
      };
      plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

      // Act
      await plugin.loadSettings();

      // Assert
      expect(plugin.settings.autoAdjustPlannedEndTimestamp).toBe(true);
    });

    /**
     * Issue #3279 — `lazyBootstrapFolders` is union-merged with the
     * current `DEFAULT_SETTINGS.lazyBootstrapFolders` on every load.
     * Each test simulates a saved user JSON predating a hypothetical
     * future migration that adds a new entry to the defaults, and
     * asserts the new default reaches the loaded settings without
     * losing user-added extras.
     */
    describe("Issue #3279 — lazyBootstrapFolders union-merge", () => {
      it("auto-adds new default entry when user JSON is stale (missing it)", async () => {
        // Arrange — simulate saved JSON predating a default-list extension.
        const savedSettings = {
          lazyBootstrapFolders: [
            "assetspaces/exo/",
            "assetspaces/ems/",
            "assetspaces/ems-commands/",
            "assetspaces/ims/",
            // `assetspaces/exocmd/` deliberately missing — simulates a
            // user upgrading from a version whose defaults did not yet
            // include it.
          ],
        };
        plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

        // Act
        await plugin.loadSettings();

        // Assert — every current default must be present.
        for (const folder of DEFAULT_SETTINGS.lazyBootstrapFolders) {
          expect(plugin.settings.lazyBootstrapFolders).toContain(folder);
        }
      });

      it("preserves user-added custom entries alongside defaults", async () => {
        // Arrange
        const customFolder = "assetspaces/kitelev/";
        const savedSettings = {
          lazyBootstrapFolders: [
            ...DEFAULT_SETTINGS.lazyBootstrapFolders,
            customFolder,
          ],
        };
        plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

        // Act
        await plugin.loadSettings();

        // Assert
        expect(plugin.settings.lazyBootstrapFolders).toContain(customFolder);
        for (const folder of DEFAULT_SETTINGS.lazyBootstrapFolders) {
          expect(plugin.settings.lazyBootstrapFolders).toContain(folder);
        }
      });

      it("emits deterministic order: defaults first, then user extras, deduped", async () => {
        // Arrange — saved JSON has a custom extra plus duplicate of a default.
        const customFolder = "assetspaces/kitelev/";
        const duplicateOfDefault = DEFAULT_SETTINGS.lazyBootstrapFolders[0];
        const savedSettings = {
          lazyBootstrapFolders: [
            customFolder,
            duplicateOfDefault, // already present in defaults
          ],
        };
        plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

        // Act
        await plugin.loadSettings();

        // Assert — defaults come first in their original order, then
        // user extras appended once, no duplicates.
        const expected = [
          ...DEFAULT_SETTINGS.lazyBootstrapFolders,
          customFolder,
        ];
        expect(plugin.settings.lazyBootstrapFolders).toEqual(expected);
      });

      it("falls back to defaults when saved user array is empty", async () => {
        // Arrange — user explicitly cleared the list (or it never had
        // entries). Union semantics treat that as «no extras», so the
        // result is exactly the current defaults.
        const savedSettings = {
          lazyBootstrapFolders: [] as string[],
        };
        plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

        // Act
        await plugin.loadSettings();

        // Assert
        expect(plugin.settings.lazyBootstrapFolders).toEqual(
          DEFAULT_SETTINGS.lazyBootstrapFolders,
        );
      });

      it("falls back to defaults when saved JSON predates the property", async () => {
        // Arrange — settings JSON from an older release that didn't have
        // the `lazyBootstrapFolders` field at all.
        const savedSettings = {
          layoutVisible: true,
          // No `lazyBootstrapFolders` key.
        };
        plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

        // Act
        await plugin.loadSettings();

        // Assert
        expect(plugin.settings.lazyBootstrapFolders).toEqual(
          DEFAULT_SETTINGS.lazyBootstrapFolders,
        );
      });

      it("ignores non-string entries in saved JSON (corrupted shape)", async () => {
        // Arrange — hand-edited JSON contains garbage entries.
        const savedSettings = {
          lazyBootstrapFolders: [
            42,
            null,
            "assetspaces/kitelev/",
            { not: "a string" },
          ] as unknown as string[],
        };
        plugin.loadData = jest.fn().mockResolvedValue(savedSettings);

        // Act
        await plugin.loadSettings();

        // Assert — non-strings discarded; defaults + valid user extra retained.
        expect(plugin.settings.lazyBootstrapFolders).toEqual([
          ...DEFAULT_SETTINGS.lazyBootstrapFolders,
          "assetspaces/kitelev/",
        ]);
      });
    });
  });

  describe("saveSettings", () => {
    it("should save current settings", async () => {
      // Arrange
      await plugin.loadSettings();
      plugin.settings.layoutVisible = false;

      // Act
      await plugin.saveSettings();

      // Assert
      expect(plugin.saveData).toHaveBeenCalledWith(plugin.settings);
    });
  });

  describe("refreshLayout", () => {
    it("should trigger auto render layout", async () => {
      // Arrange
      await plugin.onload();
      plugin.settings.layoutVisible = true;

      // Act
      plugin.refreshLayout();

      // Assert
      // Should trigger autoRenderLayout which will check for active view
      expect(mockWorkspace.getActiveViewOfType).toHaveBeenCalledWith(MarkdownView);
    });
  });

  describe("autoRenderLayout", () => {
    beforeEach(async () => {
      await plugin.onload();
    });

    it("should render layout when conditions are met", () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect(mockWorkspace.getActiveViewOfType).toHaveBeenCalledWith(MarkdownView);
      expect(mockLayoutRenderer.render).toHaveBeenCalled();

      // Check that layout container was created in the view container
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);
    });

    it("should not render when layout is hidden in settings", () => {
      // Arrange
      plugin.settings.layoutVisible = false;

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect(mockWorkspace.getActiveViewOfType).not.toHaveBeenCalled();
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();
    });

    it("should not render when no active markdown view", () => {
      // Arrange
      plugin.settings.layoutVisible = true;
      mockWorkspace.getActiveViewOfType.mockReturnValue(null);

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect(mockWorkspace.getActiveViewOfType).toHaveBeenCalledWith(MarkdownView);
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();
    });

    it("should not render when no metadata container", () => {
      // Arrange
      plugin.settings.layoutVisible = true;
      // Remove metadata container from mock view
      mockView.containerEl.innerHTML = "";

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();
    });

    it("should handle render errors gracefully", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;
      const error = new Error("Render failed");
      mockLayoutRenderer.render.mockRejectedValue(error);

      // Act
      (plugin as any).autoRenderLayout();

      // Wait for promise to reject
      await flushPromises();

      // Assert
      expect(mockLogger.error).toHaveBeenCalledWith("Failed to auto-render layout", error);
    });

    it("should remove existing layouts before rendering new one", () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Add existing layout to document body (where removeAutoRenderedLayouts searches)
      const existingLayout = document.createElement("div");
      existingLayout.className = "exocortex-auto-layout";
      document.body.appendChild(existingLayout);

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      // Old layout should be removed from document
      const removedFromDocument = document.querySelectorAll(".exocortex-auto-layout");
      expect(removedFromDocument.length).toBe(0);

      // New one created in view container
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);

      // Cleanup
      existingLayout.remove();
    });

    it("should render layout in Reading Mode (preview)", () => {
      // Arrange
      plugin.settings.layoutVisible = true;
      mockView.getMode.mockReturnValue("preview");

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect(mockView.getMode).toHaveBeenCalled();
      expect(mockLayoutRenderer.render).toHaveBeenCalled();

      // Check that layout container was created in the view container
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);
    });

    it("should NOT render layout in Edit Mode (source)", () => {
      // Arrange
      plugin.settings.layoutVisible = true;
      mockView.getMode.mockReturnValue("source");

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect(mockView.getMode).toHaveBeenCalled();
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();

      // Check that no layout container was created
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(0);
    });

    it("should correctly switch between modes when mode changes", () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Start in Reading Mode (preview) - should render
      mockView.getMode.mockReturnValue("preview");
      (plugin as any).autoRenderLayout();
      expect(mockLayoutRenderer.render).toHaveBeenCalledTimes(1);

      // Verify render was called (layout created in preview mode)
      const firstLayoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(firstLayoutContainers.length).toBe(1);

      // Clean up the layout container manually (simulating what removeAutoRenderedLayouts does)
      // Note: removeAutoRenderedLayouts uses document.querySelectorAll which doesn't reach
      // elements inside mockView.containerEl since it's not attached to the document
      mockView.containerEl.querySelector(".exocortex-auto-layout")?.remove();

      // Switch to Edit Mode (source) - should not render new layout
      mockView.getMode.mockReturnValue("source");

      (plugin as any).autoRenderLayout();
      // render should still only be called once (from preview mode)
      expect(mockLayoutRenderer.render).toHaveBeenCalledTimes(1);

      // Verify no layout container exists after switching to source mode
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(0);
    });
  });

  describe("handleMetadataChange", () => {
    let mockFile: TFile;

    beforeEach(async () => {
      await plugin.onload();
      mockFile = { path: "test.md" } as TFile;
      // Spy on the plugin's actual taskStatusService after it's resolved during onload
      mockTaskStatusService = (plugin as any).taskStatusService;
      jest.spyOn(mockTaskStatusService, 'syncEffortEndTimestamp').mockResolvedValue(undefined);
      jest.spyOn(mockTaskStatusService, 'shiftPlannedEndTimestamp').mockResolvedValue(undefined);
    });

    it("should handle effort end timestamp change", async () => {
      // Arrange
      const metadata = {
        ems__Effort_endTimestamp: "2023-11-01T10:00:00Z",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadata,
      });

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Change timestamp
      metadata.ems__Effort_endTimestamp = "2023-11-01T11:00:00Z";
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      expect(mockTaskTrackingService.handleFileChange).toHaveBeenCalledWith(mockFile);
      expect(mockTaskStatusService.syncEffortEndTimestamp).toHaveBeenCalledWith(
        mockFile,
        new Date("2023-11-01T11:00:00Z")
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining("Auto-synced ems__Effort_resolutionTimestamp")
      );
    });

    it("should handle planned start timestamp change", async () => {
      // Arrange
      // Enable auto-adjust setting (disabled by default since Issue #2142)
      plugin.settings.autoAdjustPlannedEndTimestamp = true;

      const metadata = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T08:00:00Z",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadata,
      });

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Change timestamp
      metadata.ems__Effort_plannedStartTimestamp = "2023-11-01T09:00:00Z";
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      const expectedDelta = 60 * 60 * 1000; // 1 hour in ms
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledWith(
        mockFile,
        expectedDelta
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining("Shifted ems__Effort_plannedEndTimestamp")
      );
    });

    it("should skip when no metadata", async () => {
      // Arrange
      mockMetadataCache.getFileCache.mockReturnValue(null);

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      expect(mockTaskTrackingService.handleFileChange).not.toHaveBeenCalled();
    });

    it("should skip when no frontmatter", async () => {
      // Arrange
      mockMetadataCache.getFileCache.mockReturnValue({});

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      expect(mockTaskTrackingService.handleFileChange).not.toHaveBeenCalled();
    });

    it("should not double-shift plannedEndTimestamp on recursive metadata change event", async () => {
      // Enable auto-adjust setting (disabled by default since Issue #2142)
      plugin.settings.autoAdjustPlannedEndTimestamp = true;

      const metadata = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T08:00:00Z",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadata,
      });

      await (plugin as any).handleMetadataChange(mockFile);

      metadata.ems__Effort_plannedStartTimestamp = "2023-11-01T08:05:00Z";
      await (plugin as any).handleMetadataChange(mockFile);

      await (plugin as any).handleMetadataChange(mockFile);
      await (plugin as any).handleMetadataChange(mockFile);

      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledTimes(1);
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledWith(
        mockFile,
        5 * 60 * 1000
      );
    });

    it("should not shift plannedEndTimestamp when synced via Obsidian Sync (idempotent fix for Issue #2095)", async () => {
      // Enable auto-adjust setting (disabled by default since Issue #2142)
      plugin.settings.autoAdjustPlannedEndTimestamp = true;

      // Scenario: Device A changes plannedStartTimestamp and shifts plannedEndTimestamp.
      // When synced to Device B via Obsidian Sync, Device B receives the already-shifted
      // plannedEndTimestamp. The plugin should detect this and NOT shift again.
      //
      // Timeline:
      // 1. Device B cache: plannedStart=08:00 (old), plannedEnd=10:00 (old, not yet shifted)
      // 2. File synced: plannedStart=09:00 (new), plannedEnd=11:00 (already shifted by Device A)
      // 3. Delta would be +1 hour, but plannedEnd is already at expected value (10:00 + 1hr = 11:00)
      // 4. Plugin should NOT shift again (would result in 12:00, which is wrong!)

      // Initial state on Device B (before sync)
      const metadataBeforeSync = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T08:00:00",
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataBeforeSync,
      });

      // Cache the initial state
      await (plugin as any).handleMetadataChange(mockFile);

      // Clear mock call counts from initial caching
      jest.clearAllMocks();

      // Now simulate Obsidian Sync bringing in the file with BOTH timestamps already updated
      // Device A already shifted plannedEndTimestamp, so it matches the expected value
      const metadataAfterSync = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T09:00:00",  // +1 hour
        ems__Effort_plannedEndTimestamp: "2023-11-01T11:00:00",    // Already shifted by +1 hour
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataAfterSync,
      });

      // Handle the metadata change from sync
      await (plugin as any).handleMetadataChange(mockFile);

      // The plugin should NOT shift plannedEndTimestamp because it's already at expected value
      // If this test fails (shiftPlannedEndTimestamp is called), that's the bug from Issue #2095
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).not.toHaveBeenCalled();
    });

    it("should NOT shift plannedEndTimestamp when autoAdjustPlannedEndTimestamp setting is false (Issue #2142)", async () => {
      // Scenario: User has disabled auto-adjustment to prevent issues with Obsidian Sync.
      // When plannedStartTimestamp changes, plannedEndTimestamp should NOT be auto-shifted.

      // Ensure setting is disabled (default)
      plugin.settings.autoAdjustPlannedEndTimestamp = false;

      // Initial state
      const metadataInitial = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T08:00:00",
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataInitial,
      });

      // Cache the initial state
      await (plugin as any).handleMetadataChange(mockFile);

      // Clear mock call counts from initial caching
      jest.clearAllMocks();

      // User changes plannedStartTimestamp
      const metadataAfterChange = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T09:00:00",  // +1 hour
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",    // NOT shifted
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataAfterChange,
      });

      // Handle the metadata change
      await (plugin as any).handleMetadataChange(mockFile);

      // The plugin should NOT shift plannedEndTimestamp because setting is disabled
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).not.toHaveBeenCalled();
    });

    it("should shift plannedEndTimestamp when autoAdjustPlannedEndTimestamp setting is true (Issue #2142)", async () => {
      // Scenario: User has enabled auto-adjustment. Normal behavior should apply.

      // Enable the setting
      plugin.settings.autoAdjustPlannedEndTimestamp = true;

      // Initial state
      const metadataInitial = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T08:00:00",
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataInitial,
      });

      // Cache the initial state
      await (plugin as any).handleMetadataChange(mockFile);

      // Clear mock call counts from initial caching
      jest.clearAllMocks();

      // User changes plannedStartTimestamp
      const metadataAfterChange = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T09:00:00",  // +1 hour
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",    // NOT shifted yet
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataAfterChange,
      });

      // Handle the metadata change
      await (plugin as any).handleMetadataChange(mockFile);

      // The plugin SHOULD shift plannedEndTimestamp because setting is enabled
      const expectedDelta = 60 * 60 * 1000; // 1 hour in ms
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledTimes(1);
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledWith(
        mockFile,
        expectedDelta
      );
    });

    it("should still shift plannedEndTimestamp on local change (Issue #2095 edge case)", async () => {
      // Enable auto-adjust setting (disabled by default since Issue #2142)
      plugin.settings.autoAdjustPlannedEndTimestamp = true;

      // Scenario: User changes plannedStartTimestamp locally on the same device.
      // The plannedEndTimestamp hasn't been shifted yet, so it should be shifted.
      //
      // Timeline:
      // 1. Local cache: plannedStart=08:00, plannedEnd=10:00
      // 2. User changes: plannedStart=09:00, plannedEnd=10:00 (NOT shifted yet)
      // 3. Delta is +1 hour, and plannedEnd is still at old value (10:00, not 11:00)
      // 4. Plugin SHOULD shift to 11:00

      // Initial state
      const metadataInitial = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T08:00:00",
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataInitial,
      });

      // Cache the initial state
      await (plugin as any).handleMetadataChange(mockFile);

      // Clear mock call counts from initial caching
      jest.clearAllMocks();

      // User changes plannedStartTimestamp locally, but plannedEndTimestamp is still old
      const metadataAfterLocalChange = {
        ems__Effort_plannedStartTimestamp: "2023-11-01T09:00:00",  // +1 hour
        ems__Effort_plannedEndTimestamp: "2023-11-01T10:00:00",    // NOT shifted yet
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadataAfterLocalChange,
      });

      // Handle the metadata change
      await (plugin as any).handleMetadataChange(mockFile);

      // The plugin SHOULD shift plannedEndTimestamp because it's not at expected value
      const expectedDelta = 60 * 60 * 1000; // 1 hour in ms
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledTimes(1);
      expect(mockTaskStatusService.shiftPlannedEndTimestamp).toHaveBeenCalledWith(
        mockFile,
        expectedDelta
      );
    });

    it("should not double-sync endTimestamp on recursive metadata change event", async () => {
      const metadata = {
        ems__Effort_endTimestamp: "2023-11-01T10:00:00Z",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadata,
      });

      await (plugin as any).handleMetadataChange(mockFile);

      metadata.ems__Effort_endTimestamp = "2023-11-01T11:00:00Z";
      await (plugin as any).handleMetadataChange(mockFile);

      await (plugin as any).handleMetadataChange(mockFile);
      await (plugin as any).handleMetadataChange(mockFile);

      expect(mockTaskStatusService.syncEffortEndTimestamp).toHaveBeenCalledTimes(1);
      expect(mockTaskStatusService.syncEffortEndTimestamp).toHaveBeenCalledWith(
        mockFile,
        new Date("2023-11-01T11:00:00Z")
      );
    });

    it("should cache metadata on first call", async () => {
      // Arrange
      const metadata = {
        ems__Effort_status: "doing",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadata,
      });

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      expect(mockTaskTrackingService.handleFileChange).toHaveBeenCalledWith(mockFile);
      // Metadata should be cached
    });

    it("should handle invalid dates gracefully", async () => {
      // Arrange
      const metadata = {
        ems__Effort_endTimestamp: "invalid-date",
      };
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: metadata,
      });

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Change to another invalid date
      metadata.ems__Effort_endTimestamp = "also-invalid";
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      expect(mockTaskStatusService.syncEffortEndTimestamp).not.toHaveBeenCalled();
    });

    it("should handle errors gracefully", async () => {
      // Arrange
      const error = new Error("Metadata processing failed");
      mockTaskTrackingService.handleFileChange.mockRejectedValue(error);
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: { test: "data" },
      });

      // Act
      await (plugin as any).handleMetadataChange(mockFile);

      // Assert
      expect(mockLogger.error).toHaveBeenCalledWith(
        `Failed to handle metadata change for ${mockFile.path}`,
        error
      );
    });

    describe("alias sync integration", () => {
      it("should sync aliases when exo__Asset_label changes", async () => {
        // Arrange
        const oldLabel = "Old Label";
        const newLabel = "New Label";
        const metadata = {
          exo__Asset_label: oldLabel,
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: metadata,
        });

        // Act - First call caches metadata
        await (plugin as any).handleMetadataChange(mockFile);

        // Change label
        metadata.exo__Asset_label = newLabel;

        // Act - Second call detects change
        await (plugin as any).handleMetadataChange(mockFile);

        // Assert
        expect(mockAliasSyncService.syncAliases).toHaveBeenCalledWith(
          mockFile,
          oldLabel,
          newLabel
        );
        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.stringContaining("Detected exo__Asset_label change")
        );
        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.stringContaining("Auto-synced aliases")
        );
      });

      it("should not sync aliases when label doesn't change", async () => {
        // Arrange
        const label = "Same Label";
        const metadata = {
          exo__Asset_label: label,
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: metadata,
        });

        // Act
        await (plugin as any).handleMetadataChange(mockFile);
        await (plugin as any).handleMetadataChange(mockFile);

        // Assert
        expect(mockAliasSyncService.syncAliases).not.toHaveBeenCalled();
      });

      it("should not sync aliases when label is not a string", async () => {
        // Arrange
        const metadata = {
          exo__Asset_label: 123,
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: metadata,
        });

        // Act
        await (plugin as any).handleMetadataChange(mockFile);

        const newMetadata = {
          exo__Asset_label: 456,
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: newMetadata,
        });

        await (plugin as any).handleMetadataChange(mockFile);

        // Assert
        expect(mockAliasSyncService.syncAliases).not.toHaveBeenCalled();
      });

      it("should not sync aliases when label is added (no previous value)", async () => {
        // Arrange
        const metadata = {};
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: metadata,
        });

        // Act
        await (plugin as any).handleMetadataChange(mockFile);

        // Add label
        const newMetadata = {
          exo__Asset_label: "New Label",
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: newMetadata,
        });

        await (plugin as any).handleMetadataChange(mockFile);

        // Assert - syncAliases should be called with null as oldLabel
        expect(mockAliasSyncService.syncAliases).toHaveBeenCalledWith(
          mockFile,
          null,
          "New Label"
        );
      });

      it("should handle label change from string to non-string", async () => {
        // Arrange
        const metadata = {
          exo__Asset_label: "Original Label",
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: metadata,
        });

        // Act
        await (plugin as any).handleMetadataChange(mockFile);

        // Change to non-string
        const newMetadata = {
          exo__Asset_label: null,
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: newMetadata,
        });

        await (plugin as any).handleMetadataChange(mockFile);

        // Assert
        expect(mockAliasSyncService.syncAliases).not.toHaveBeenCalled();
      });

      it("should cache label value correctly", async () => {
        // Arrange
        const label1 = "Label 1";
        const label2 = "Label 2";
        const label3 = "Label 3";

        const metadata = {
          exo__Asset_label: label1,
        };
        mockMetadataCache.getFileCache.mockReturnValue({
          frontmatter: metadata,
        });

        // Act
        await (plugin as any).handleMetadataChange(mockFile);
        metadata.exo__Asset_label = label2;
        await (plugin as any).handleMetadataChange(mockFile);
        metadata.exo__Asset_label = label3;
        await (plugin as any).handleMetadataChange(mockFile);

        // Assert
        expect(mockAliasSyncService.syncAliases).toHaveBeenCalledTimes(2);
        expect(mockAliasSyncService.syncAliases).toHaveBeenNthCalledWith(
          1,
          mockFile,
          label1,
          label2
        );
        expect(mockAliasSyncService.syncAliases).toHaveBeenNthCalledWith(
          2,
          mockFile,
          label2,
          label3
        );
      });
    });
  });

  describe("removeAutoRenderedLayouts", () => {
    it("should remove all auto-rendered layout elements", () => {
      // Arrange
      const layout1 = document.createElement("div");
      layout1.className = "exocortex-auto-layout";
      document.body.appendChild(layout1);

      const layout2 = document.createElement("div");
      layout2.className = "exocortex-auto-layout";
      document.body.appendChild(layout2);

      const otherElement = document.createElement("div");
      otherElement.className = "other-class";
      document.body.appendChild(otherElement);

      // Act
      (plugin as any).removeAutoRenderedLayouts();

      // Assert
      expect(document.querySelectorAll(".exocortex-auto-layout").length).toBe(0);
      expect(document.querySelectorAll(".other-class").length).toBe(1);

      // Cleanup
      otherElement.remove();
    });
  });

  describe("Event handlers", () => {
    beforeEach(async () => {
      await plugin.onload();
    });

    it("should handle metadata resolved event", async () => {
      // Get the resolved event handler
      const resolvedCall = mockMetadataCache.on.mock.calls.find(
        call => call[0] === "resolved"
      );
      const resolvedHandler = resolvedCall?.[1];

      // Act
      resolvedHandler();

      // Assert
      expect(mockLayoutRenderer.invalidateBacklinksCache).toHaveBeenCalled();
    });

    it("should handle metadata changed event", async () => {
      // Arrange
      const mockFile = { path: "test.md" } as TFile;

      const changedCalls = mockMetadataCache.on.mock.calls.filter(
        (call: unknown[]) => call[0] === "changed"
      );
      const changedHandler = changedCalls[changedCalls.length - 1]?.[1];

      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: { test: "data" },
      });

      // Act
      if (changedHandler) {
        await changedHandler(mockFile);
      }

      // Assert
      expect(mockTaskTrackingService.handleFileChange).toHaveBeenCalledWith(mockFile);
    });

    it("should handle file-open event", async () => {
      // Arrange
      const mockFile = { path: "test.md" } as TFile;
      const fileOpenCall = mockWorkspace.on.mock.calls.find(
        call => call[0] === "file-open"
      );
      const fileOpenHandler = fileOpenCall?.[1];

      // Act
      fileOpenHandler(mockFile);

      // Wait for 150ms setTimeout in handler
      await waitForCondition(
        () => mockWorkspace.getActiveViewOfType.mock.calls.length > 0,
        { timeout: 2000, message: "getActiveViewOfType not called" }
      );

      // Assert
      expect(mockWorkspace.getActiveViewOfType).toHaveBeenCalled();
    });

    it("should handle active-leaf-change event", async () => {
      // Arrange
      const leafChangeCall = mockWorkspace.on.mock.calls.find(
        call => call[0] === "active-leaf-change"
      );
      const leafChangeHandler = leafChangeCall?.[1];

      // Clear previous calls from file-open test
      mockWorkspace.getActiveViewOfType.mockClear();

      // Act
      leafChangeHandler();

      // Wait for 150ms setTimeout in handler
      await waitForCondition(
        () => mockWorkspace.getActiveViewOfType.mock.calls.length > 0,
        { timeout: 2000, message: "getActiveViewOfType not called" }
      );

      // Assert
      expect(mockWorkspace.getActiveViewOfType).toHaveBeenCalled();
    });

    it("should handle layout-change event", async () => {
      // Arrange
      const layoutChangeCall = mockWorkspace.on.mock.calls.find(
        call => call[0] === "layout-change"
      );
      const layoutChangeHandler = layoutChangeCall?.[1];

      // Clear previous calls from other event tests
      mockWorkspace.getActiveViewOfType.mockClear();

      // Act
      layoutChangeHandler();

      // Wait for 150ms setTimeout in handler
      await waitForCondition(
        () => mockWorkspace.getActiveViewOfType.mock.calls.length > 0,
        { timeout: 2000, message: "getActiveViewOfType not called" }
      );

      // Assert
      expect(mockWorkspace.getActiveViewOfType).toHaveBeenCalled();
    });
  });

  describe("Layout persistence for embedded assets", () => {
    beforeEach(async () => {
      await plugin.onload();
    });

    it("should set up MutationObserver when rendering layout", () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Act
      (plugin as any).autoRenderLayout();

      // Assert
      expect((plugin as any).layoutPersistenceObserver).not.toBeNull();
      expect((plugin as any).layoutPersistenceObserver).toBeInstanceOf(MutationObserver);
    });

    it("should disconnect previous MutationObserver when rendering new layout", () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // First render
      (plugin as any).autoRenderLayout();
      const firstObserver = (plugin as any).layoutPersistenceObserver;
      const disconnectSpy = jest.spyOn(firstObserver, 'disconnect');

      // Act - render again
      (plugin as any).autoRenderLayout();

      // Assert
      expect(disconnectSpy).toHaveBeenCalled();
      expect((plugin as any).layoutPersistenceObserver).not.toBe(firstObserver);
    });

    it("should disconnect MutationObserver on plugin unload", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;
      (plugin as any).autoRenderLayout();
      const observer = (plugin as any).layoutPersistenceObserver;
      const disconnectSpy = jest.spyOn(observer, 'disconnect');

      // Act
      await plugin.onunload();

      // Assert
      expect(disconnectSpy).toHaveBeenCalled();
      expect((plugin as any).layoutPersistenceObserver).toBeNull();
    });

    it("should re-render layout when it is removed from DOM (simulating embed re-render)", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Verify initial layout exists
      let layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);

      // Reset mock to track re-render
      mockLayoutRenderer.render.mockClear();

      // Act - Simulate Obsidian re-rendering due to embed processing
      // This removes our layout container
      const layoutContainer = mockView.containerEl.querySelector(".exocortex-auto-layout");
      layoutContainer?.remove();

      // Wait for MutationObserver callback and debounce
      await new Promise(resolve => setTimeout(resolve, 100));
      await flushPromises();

      // Assert - Layout should be re-inserted
      layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);
      expect(mockLayoutRenderer.render).toHaveBeenCalled();
    });

    it("should not re-render when layout is removed but settings hide layout", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Reset mock
      mockLayoutRenderer.render.mockClear();

      // Hide layout in settings
      plugin.settings.layoutVisible = false;

      // Act - Remove layout
      const layoutContainer = mockView.containerEl.querySelector(".exocortex-auto-layout");
      layoutContainer?.remove();

      // Wait for MutationObserver callback
      await new Promise(resolve => setTimeout(resolve, 100));
      await flushPromises();

      // Assert - Layout should NOT be re-rendered
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(0);
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();
    });

    it("should not re-render when metadata container is also removed (view switching)", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Reset mock
      mockLayoutRenderer.render.mockClear();

      // Act - Remove both metadata container and layout (simulating view switch)
      mockView.containerEl.innerHTML = "";

      // Wait for MutationObserver callback
      await new Promise(resolve => setTimeout(resolve, 100));
      await flushPromises();

      // Assert - Layout should NOT be re-rendered (metadata container gone)
      expect(mockLayoutRenderer.render).not.toHaveBeenCalled();
    });

    it("should re-render layout when both are removed and metadata is re-added (section anchor embed ![[file#Section]])", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Verify initial layout exists
      let layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);

      // Reset mock to track re-render
      mockLayoutRenderer.render.mockClear();

      // Act - Simulate section anchor embed processing where BOTH layout and metadata are removed
      // This happens with embeds like ![[file#Section]] which trigger full preview re-render
      mockView.containerEl.innerHTML = "";

      // Wait for MutationObserver to detect removal
      await new Promise(resolve => setTimeout(resolve, 20));

      // Now simulate Obsidian re-adding the metadata container (but not our layout)
      const newMetadataContainer = document.createElement("div");
      newMetadataContainer.className = "metadata-container";
      mockView.containerEl.appendChild(newMetadataContainer);

      // Wait for MutationObserver callback and debounce
      await new Promise(resolve => setTimeout(resolve, 100));
      await flushPromises();

      // Assert - Layout should be re-inserted after metadata container came back
      layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);
      expect(mockLayoutRenderer.render).toHaveBeenCalled();
    });

    it("should handle multiple full re-renders with metadata removal and re-addition", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Reset mock
      mockLayoutRenderer.render.mockClear();

      // Act - Simulate multiple full re-renders (multiple section anchor embeds)
      for (let i = 0; i < 3; i++) {
        // Remove everything
        mockView.containerEl.innerHTML = "";
        await new Promise(resolve => setTimeout(resolve, 20));

        // Re-add metadata container
        const newMetadataContainer = document.createElement("div");
        newMetadataContainer.className = "metadata-container";
        mockView.containerEl.appendChild(newMetadataContainer);

        // Wait for re-render
        await new Promise(resolve => setTimeout(resolve, 150));
        await flushPromises();
      }

      // Assert - Should have re-rendered after each metadata re-addition
      const layoutContainers = mockView.containerEl.querySelectorAll(".exocortex-auto-layout");
      expect(layoutContainers.length).toBe(1);
      expect(mockLayoutRenderer.render.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it("should debounce multiple rapid re-renders", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Verify initial layout
      expect(mockView.containerEl.querySelectorAll(".exocortex-auto-layout").length).toBe(1);

      // Reset mock
      mockLayoutRenderer.render.mockClear();

      // Act - Rapidly remove and trigger multiple mutations
      for (let i = 0; i < 5; i++) {
        const layout = mockView.containerEl.querySelector(".exocortex-auto-layout");
        layout?.remove();
        // Small delay between removals
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      // Wait for debounce to settle
      await new Promise(resolve => setTimeout(resolve, 150));
      await flushPromises();

      // Assert - Should only render once due to debouncing
      // Note: The exact count may vary due to timing, but should be minimal
      expect(mockLayoutRenderer.render.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it("should handle errors during re-render gracefully", async () => {
      // Arrange
      plugin.settings.layoutVisible = true;

      // Initial render
      (plugin as any).autoRenderLayout();
      await flushPromises();

      // Reset mock and setup to fail
      mockLayoutRenderer.render.mockClear();
      const error = new Error("Re-render failed");
      mockLayoutRenderer.render.mockRejectedValue(error);

      // Act - Remove layout to trigger re-render
      const layoutContainer = mockView.containerEl.querySelector(".exocortex-auto-layout");
      layoutContainer?.remove();

      // Wait for MutationObserver callback
      await new Promise(resolve => setTimeout(resolve, 100));
      await flushPromises();

      // Assert - Error should be logged
      expect(mockLogger.error).toHaveBeenCalledWith(
        "Failed to re-render layout after embed processing",
        error
      );
    });
  });

  describe("RFC-009 service wiring", () => {
    it("should construct CommandResolver with tripleStore after onload", async () => {
      // Act
      await plugin.onload();

      // Assert
      expect(plugin.commandResolver).toBeDefined();
    });

    it("should construct PreconditionEvaluator with tripleStore after onload", async () => {
      // Act
      await plugin.onload();

      // Assert
      expect(plugin.preconditionEvaluator).toBeDefined();
    });

    it("should construct GroundingExecutor with ObsidianFileSystemAdapter and ServiceRegistry after onload", async () => {
      // Act
      await plugin.onload();

      // Assert
      expect(plugin.groundingExecutor).toBeDefined();
    });

    it("should create ServiceRegistry instance after onload", async () => {
      // Act
      await plugin.onload();

      // Assert
      expect(plugin.serviceRegistry).toBeDefined();
    });

    it("should make all three RFC-009 services accessible from plugin instance", async () => {
      // Act
      await plugin.onload();

      // Assert
      expect(plugin.commandResolver).toBeDefined();
      expect(plugin.preconditionEvaluator).toBeDefined();
      expect(plugin.groundingExecutor).toBeDefined();
      expect(plugin.serviceRegistry).toBeDefined();
    });
  });

  describe("Issue #2780: post-resolve reindex (cold-open precondition fix)", () => {
    // Regression for #2780: preconditioned commands never rendered on cold
    // file-open. Root cause: `onLayoutReady` fires before `metadataCache`
    // has finished parsing every file, so the first `convertVault()` sees
    // null frontmatter for racing files and ingests zero triples for them.
    // Preconditions like `$target ems:Effort_status ?s` then return false
    // (empty store) → commands hidden. Any subsequent frontmatter mutation
    // re-runs `convertNote` with warm metadata and restores the commands.
    //
    // Fix: register a one-shot `metadataCache.on("resolved")` handler that
    // awaits the eager-init promise and then calls `sparql.refresh()` to
    // reindex the vault with guaranteed-warm metadata. These tests pin that
    // contract so the race can't silently come back.
    let resolvedHandler: (() => void) | undefined;
    let refreshSpy: jest.SpyInstance;
    let querySpy: jest.SpyInstance;

    beforeEach(async () => {
      resolvedHandler = undefined;
      mockMetadataCache.on.mockImplementation((event: string, cb: () => void) => {
        if (event === "resolved") {
          resolvedHandler = cb;
        }
        return { unsubscribe: jest.fn() };
      });

      // Spy on the real SPARQLApi prototype so the plugin's internal
      // `new SPARQLApi(this)` call picks up the stubs.
      const sparqlApiModule = await import("../../src/application/api/SPARQLApi");
      refreshSpy = jest
        .spyOn(sparqlApiModule.SPARQLApi.prototype, "refresh")
        .mockResolvedValue(undefined);
      querySpy = jest
        .spyOn(sparqlApiModule.SPARQLApi.prototype, "query")
        .mockResolvedValue({ bindings: [], count: 0 });
    });

    afterEach(() => {
      // A waiting rescan must not fire inside a later test (ems__Bug 351f95fe).
      (plugin as unknown as { resolvedRescan: BurstThrottle | null }).resolvedRescan?.cancel();
      refreshSpy?.mockRestore();
      querySpy?.mockRestore();
    });

    it("registers a metadataCache 'resolved' handler that refreshes the store and invalidates both caches", async () => {
      await plugin.onload();
      await flushPromises();

      expect(resolvedHandler).toBeDefined();
      // eager init ran once (triggered by onLayoutReady mock calling cb inline)
      expect(querySpy).toHaveBeenCalledWith("ASK { ?s ?p ?o }");

      const commandResolverSpy = jest.spyOn(plugin.commandResolver, "invalidateCache");
      const preconditionEvaluatorSpy = jest.spyOn(
        plugin.preconditionEvaluator,
        "invalidateCache",
      );

      // Before firing, refresh has never been called.
      expect(refreshSpy).not.toHaveBeenCalled();

      resolvedHandler!();
      await flushPromises();

      // Backlinks cache still invalidated (kept from pre-fix behavior)
      expect(mockLayoutRenderer.invalidateBacklinksCache).toHaveBeenCalled();
      // New post-resolve behavior: refresh + invalidate BOTH command caches
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(commandResolverSpy).toHaveBeenCalled();
      expect(preconditionEvaluatorSpy).toHaveBeenCalled();
    });

    // Issue #3842 — the onload `printNameRuleService.initialize()` scan runs
    // BEFORE metadataCache resolves on a large vault, so late-parsed (or
    // mid-session ExoSync-pulled) `exo__DisplayNameSpec` assets are missed →
    // 0 rules → hardcoded suffix classes render without the vault-configured
    // displayName until a manual refresh. The fix re-scans specs on the
    // authoritative "metadata fully parsed" `resolved` signal. This test pins
    // that the resolved handler calls `printNameRuleService.refresh()`.
    it("re-scans display-name specs (printNameRuleService.refresh) on 'resolved' (#3842)", async () => {
      await plugin.onload();
      await flushPromises();

      // Spy AFTER onload — printNameRuleService is constructed inside onload.
      // Record the baseline so the assertion isolates the resolved-triggered
      // refresh from any onload-time scan / "changed"-event refresh.
      const refreshRuleSpy = jest.spyOn(
        plugin.printNameRuleService,
        "refresh",
      );
      expect(refreshRuleSpy).not.toHaveBeenCalled();

      resolvedHandler!();
      await flushPromises();

      // Post-fix: firing "resolved" re-scans the vault display-name specs.
      // Pre-fix (refresh not wired into the resolved handler): 0 calls → RED.
      expect(refreshRuleSpy).toHaveBeenCalledTimes(1);
    });

    // ems__Bug 351f95fe — Obsidian fires "resolved" after almost every written
    // file. The two full-vault rescans on it must not run once per file.
    describe("full-vault rescans on a burst of 'resolved' (ems__Bug 351f95fe)", () => {
      /** onload with real timers, then fake ones for the throttle interval. */
      async function loaded() {
        await plugin.onload();
        await flushPromises();
        const layouts = jest.spyOn(
          (plugin as unknown as { exoLayoutRepository: { rebuildNow(): void } }).exoLayoutRepository,
          "rebuildNow",
        );
        const names = jest.spyOn(plugin.printNameRuleService, "refresh");
        return { layouts, names, both: () => [layouts.mock.calls.length, names.mock.calls.length] };
      }
      afterEach(() => jest.useRealTimers());

      it("RB1 the first event rescans synchronously, 150 more in the burst do not", async () => {
        const { both } = await loaded();
        jest.useFakeTimers();
        resolvedHandler!();
        expect(both()).toEqual([1, 1]);
        for (let i = 0; i < 150; i++) resolvedHandler!();
        expect(both()).toEqual([1, 1]);
      });

      it("RB2 the last event of the burst is rescanned after the interval, and then nothing more", async () => {
        const { both } = await loaded();
        jest.useFakeTimers();
        resolvedHandler!();
        resolvedHandler!();
        resolvedHandler!();
        jest.advanceTimersByTime(RESOLVED_RESCAN_INTERVAL_MS);
        expect(both()).toEqual([2, 2]);
        jest.advanceTimersByTime(RESOLVED_RESCAN_INTERVAL_MS * 5);
        expect(both()).toEqual([2, 2]);
      });

      it("RB3 the first layout render after the cold start sees a second 'resolved' (#3368)", async () => {
        const { layouts } = await loaded();
        const render = jest.spyOn(plugin as unknown as { autoRenderLayout(): void }, "autoRenderLayout");
        resolvedHandler!();
        resolvedHandler!();
        expect(layouts).toHaveBeenCalledTimes(1);
        await flushPromises();
        expect(render).toHaveBeenCalled();
        const drawn = render.mock.calls.length;
        await new Promise((r) => setTimeout(r, 200));
        expect(render).toHaveBeenCalledTimes(drawn); // that render is the redraw
        expect(layouts).toHaveBeenCalledTimes(2);
        expect(layouts.mock.invocationCallOrder[1]).toBeLessThan(render.mock.invocationCallOrder.at(-1)!);
      });

      it.each(["file-open", "active-leaf-change", "layout-change"])(
        "RB4 %s during a burst rescans synchronously, before the title and link patches read the rules",
        async (event) => {
          const { both } = await loaded();
          resolvedHandler!();
          await flushPromises();
          const handler = mockWorkspace.on.mock.calls.find((c: unknown[]) => c[0] === event)![1];
          jest.useFakeTimers();
          handler({ path: "note.md" });
          expect(both()).toEqual([1, 1]); // nothing waits — nothing to rescan
          resolvedHandler!();
          expect(both()).toEqual([1, 1]);
          handler({ path: "note.md" });
          expect(both()).toEqual([2, 2]);
        },
      );

      it("RB6 what was drawn while the rescan waited is redrawn after it; a lone event redraws nothing", async () => {
        const { names } = await loaded();
        const p = plugin as unknown as Record<string, { refresh(): void }>;
        const redraws = ["tabTitlePatch", "inlineTitlePatch", "propertiesLinkPatch", "bodyLinkPatch"].map((k) =>
          jest.spyOn(p[k], "refresh"),
        );
        resolvedHandler!();
        await flushPromises();
        const render = jest.spyOn(plugin as unknown as { autoRenderLayout(): void }, "autoRenderLayout");
        for (const r of redraws) expect(r).not.toHaveBeenCalled();
        jest.useFakeTimers();
        resolvedHandler!();
        // The throttle's own timer started before the fake clock: serve the waiting event by hand.
        (plugin as unknown as { resolvedRescan: BurstThrottle }).resolvedRescan.flush();
        for (const r of redraws) {
          expect(r).toHaveBeenCalledTimes(1);
          expect(r.mock.invocationCallOrder[0]).toBeGreaterThan(names.mock.invocationCallOrder[1]);
        }
        expect(render).not.toHaveBeenCalled();
        jest.advanceTimersByTime(150);
        expect(render).toHaveBeenCalledTimes(1);
      });

      it("RB7 a failing rescan does not cancel the first layout render", async () => {
        const { layouts } = await loaded();
        layouts.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
          throw new Error("scan failed");
        });
        const render = jest.spyOn(plugin as unknown as { autoRenderLayout(): void }, "autoRenderLayout");
        resolvedHandler!();
        resolvedHandler!();
        await flushPromises();
        expect(layouts).toHaveBeenCalledTimes(2);
        expect(render).toHaveBeenCalled();
      });

      it("RB8 a rescan that keeps failing is reported once, and again after a success", async () => {
        const { layouts } = await loaded();
        const error = jest.spyOn((plugin as unknown as { logger: { error(...a: unknown[]): void } }).logger, "error");
        const reported = () => error.mock.calls.filter((c) => String(c[0]).startsWith("Failed to rescan")).length;
        const throttle = (plugin as unknown as { resolvedRescan: BurstThrottle }).resolvedRescan;
        const signal = () => {
          throttle.trigger();
          throttle.flush();
        };
        layouts.mockImplementation(() => {
          throw new Error("scan failed");
        });
        signal();
        signal();
        signal();
        expect(reported()).toBe(1);
        layouts.mockImplementation(() => undefined);
        signal();
        layouts.mockImplementation(() => {
          throw new Error("scan failed");
        });
        signal();
        expect(reported()).toBe(2);
      });

      it("RB9 one failing label patch does not keep the others from redrawing", async () => {
        await loaded();
        const p = plugin as unknown as Record<string, { refresh(): void }>;
        jest.spyOn(p.tabTitlePatch, "refresh").mockImplementation(() => {
          throw new Error("redraw failed");
        });
        const last = jest.spyOn(p.bodyLinkPatch, "refresh");
        const throttle = (plugin as unknown as { resolvedRescan: BurstThrottle }).resolvedRescan;
        throttle.trigger();
        throttle.trigger();
        expect(() => throttle.flush()).not.toThrow();
        expect(last).toHaveBeenCalledTimes(1);
      });

      it("RB5 unloading drops the waiting rescan", async () => {
        const { names } = await loaded();
        jest.useFakeTimers();
        resolvedHandler!();
        resolvedHandler!();
        plugin.onunload();
        jest.advanceTimersByTime(RESOLVED_RESCAN_INTERVAL_MS * 2);
        expect(names).toHaveBeenCalledTimes(1);
      });
    });

    it("re-index is one-shot: subsequent 'resolved' events do not trigger another refresh", async () => {
      await plugin.onload();
      await flushPromises();

      resolvedHandler!();
      await flushPromises();

      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // Obsidian can fire "resolved" again on per-file re-resolve; we must
      // NOT tear down and rebuild the triple store every time.
      resolvedHandler!();
      resolvedHandler!();
      await flushPromises();

      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it("awaits the eager-init promise before calling refresh to avoid a concurrent clear/convertVault race", async () => {
      // Hold eager init open until the test explicitly releases it.
      let releaseEagerInit: () => void = () => {};
      const eagerInitGate = new Promise<void>((r) => {
        releaseEagerInit = () => r();
      });
      querySpy.mockImplementation(async () => {
        await eagerInitGate;
        return { bindings: [], count: 0 };
      });

      // onLayoutReady fires synchronously via our mock and schedules eager init.
      await plugin.onload();
      // Let microtasks settle so the resolved handler is wired up.
      await flushPromises();

      // Fire resolved while eager init is still pending.
      resolvedHandler!();
      await flushPromises();

      // Serialization contract: refresh must NOT have started yet — it's
      // chained after the eager-init promise, so clear()+convertVault()
      // from `refresh()` can't race with the in-flight eager init.
      expect(refreshSpy).not.toHaveBeenCalled();

      // Unblock eager init and let the chained refresh run.
      releaseEagerInit();
      await flushPromises();
      await flushPromises();

      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    // Cold-start double-walk debounce (al-index-debounce / WBS 7b0f4e56).
    // On a COLD boot the eager `convertVault()` walk runs while Obsidian is
    // still parsing frontmatter, so it can leave files with 0 triples
    // (#2780/#3587 partial-store). The post-resolve `refresh()` is the
    // authoritative re-walk against the now-resolved cache and MUST run.
    // The default mock `metadataCache` has no `initialized` flag, so the
    // eager walk is treated as cold → refresh runs. This pins the #3587
    // correctness contract: breaking the optimization to skip refresh
    // unconditionally turns this RED (partial-store would silently return).
    it("#3587: still runs the full post-resolve refresh on a COLD boot (eager walk ran against a still-parsing cache)", async () => {
      // metadataCache.initialized is undefined (cold) → eager walk is NOT warm.
      expect(
        (mockMetadataCache as { initialized?: boolean }).initialized,
      ).toBeUndefined();

      await plugin.onload();
      await flushPromises();

      expect(querySpy).toHaveBeenCalledWith("ASK { ?s ?p ?o }");
      expect(refreshSpy).not.toHaveBeenCalled();

      resolvedHandler!();
      await flushPromises();

      // Authoritative re-walk runs → store rebuilt against resolved cache.
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    // The optimization itself: on a WARM boot (metadataCache already resolved
    // when the eager walk started) the eager convertVault saw every file, so
    // the store is already complete. The post-resolve full re-walk is pure
    // redundant work and is SKIPPED — while the cheap dependent-surface
    // refresh (cache invalidation, palette, re-render) still runs. Breaking
    // the debounce (never setting the flag / always refreshing) turns this RED.
    it("debounce: SKIPS the redundant full re-walk on a WARM boot (eager walk already ran against a resolved cache), but still invalidates caches", async () => {
      // Simulate a warm boot: metadataCache is already resolved at walk start.
      (mockMetadataCache as { initialized?: boolean }).initialized = true;

      await plugin.onload();
      await flushPromises();

      // Eager walk ran against the warm cache → store is complete.
      expect(querySpy).toHaveBeenCalledWith("ASK { ?s ?p ?o }");

      const commandResolverSpy = jest.spyOn(
        plugin.commandResolver,
        "invalidateCache",
      );
      const preconditionEvaluatorSpy = jest.spyOn(
        plugin.preconditionEvaluator,
        "invalidateCache",
      );

      resolvedHandler!();
      await flushPromises();

      // Redundant clear()+convertVault() re-walk is skipped.
      expect(refreshSpy).not.toHaveBeenCalled();
      // …but the lightweight post-refresh chain still runs so dependent
      // surfaces (command/precondition caches, palette, layout) stay fresh.
      expect(commandResolverSpy).toHaveBeenCalled();
      expect(preconditionEvaluatorSpy).toHaveBeenCalled();
    });
  });

  describe("Issue #2785: hot-mutation cache invalidation (post-click layout refresh)", () => {
    // Regression for #2785: after clicking an inline-button command like
    // "Set Status Doing", the frontmatter writes correctly and Obsidian's
    // Properties widget repaints, but the Exocortex COMMANDS panel stays
    // stale — the clicked button remains visible until Obsidian restart.
    //
    // Root cause: VaultRDFIndexer's own `vault.on("modify")` listener may
    // re-index with stale metadata (Obsidian hasn't finished re-parsing the
    // file by the time the modify event fires), AND nothing triggers
    // `autoRenderLayout()` after the mutation. #2780 only handled the
    // cold-start race — this describe block pins the hot-mutation contract.
    //
    // Fix: `metadataCache.on("changed")` handler schedules a per-file
    // debounced re-index via `sparql.reindexFile(file)` → invalidates the
    // command resolver cache → re-renders the layout. `metadataCache.changed`
    // is the right event because it fires with guaranteed-fresh frontmatter.

    let changedHandlers: Array<(file: TFile) => void> = [];
    let reindexFileSpy: jest.SpyInstance;
    let querySpy: jest.SpyInstance;

    beforeEach(async () => {
      changedHandlers = [];
      mockMetadataCache.on.mockImplementation(
        (event: string, cb: (file: TFile) => void) => {
          if (event === "changed") {
            changedHandlers.push(cb);
          }
          return { unsubscribe: jest.fn() };
        },
      );

      const sparqlApiModule = await import("../../src/application/api/SPARQLApi");
      reindexFileSpy = jest
        .spyOn(sparqlApiModule.SPARQLApi.prototype, "reindexFile")
        .mockResolvedValue(undefined);
      querySpy = jest
        .spyOn(sparqlApiModule.SPARQLApi.prototype, "query")
        .mockResolvedValue({ bindings: [], count: 0 });
    });

    afterEach(() => {
      reindexFileSpy?.mockRestore();
      querySpy?.mockRestore();
    });

    const getLastChangedHandler = (): ((file: TFile) => void) => {
      expect(changedHandlers.length).toBeGreaterThan(0);
      return changedHandlers[changedHandlers.length - 1]!;
    };

    it("re-indexes the changed file via sparql.reindexFile when metadataCache fires 'changed'", async () => {
      await plugin.onload();
      await flushPromises();

      const mockFile = { path: "Implement Feature.md", extension: "md" } as TFile;
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: {
          "ems__Effort_status": "[[027e78f4-6e16-4b36-b8fb-5510507d5745]]",
        },
      });

      const handler = getLastChangedHandler();
      handler(mockFile);

      await waitForCondition(
        () => reindexFileSpy.mock.calls.length > 0,
        { timeout: 1500, message: "reindexFile was never called" },
      );

      expect(reindexFileSpy).toHaveBeenCalledWith(mockFile);
      expect(reindexFileSpy).toHaveBeenCalledTimes(1);
    });

    it("invalidates commandResolver cache after re-indexing the file", async () => {
      await plugin.onload();
      await flushPromises();

      const commandResolverSpy = jest.spyOn(
        plugin.commandResolver,
        "invalidateCache",
      );
      const preconditionEvaluatorSpy = jest.spyOn(
        plugin.preconditionEvaluator,
        "invalidateCache",
      );

      const mockFile = { path: "Implement Feature.md", extension: "md" } as TFile;
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: { "ems__Effort_status": "[[ems__EffortStatusDoing]]" },
      });

      const handler = getLastChangedHandler();
      handler(mockFile);

      await waitForCondition(
        () => commandResolverSpy.mock.calls.length > 0,
        { timeout: 1500, message: "commandResolver.invalidateCache never called" },
      );

      expect(commandResolverSpy).toHaveBeenCalled();
      expect(preconditionEvaluatorSpy).toHaveBeenCalled();
    });

    it("triggers autoRenderLayout after re-indexing so the COMMANDS panel repaints without Obsidian restart", async () => {
      await plugin.onload();
      await flushPromises();

      const autoRenderLayoutSpy = jest
        .spyOn(plugin as any, "autoRenderLayout")
        .mockImplementation(() => {});

      const mockFile = { path: "Implement Feature.md", extension: "md" } as TFile;
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: { "ems__Effort_status": "[[ems__EffortStatusDoing]]" },
      });

      const handler = getLastChangedHandler();
      handler(mockFile);

      await waitForCondition(
        () => autoRenderLayoutSpy.mock.calls.length > 0,
        { timeout: 1500, message: "autoRenderLayout never called post-mutation" },
      );

      expect(autoRenderLayoutSpy).toHaveBeenCalled();
    });

    it("debounces rapid changes: 5 'changed' events for the same file within the debounce window produce a single reindex", async () => {
      await plugin.onload();
      await flushPromises();

      const mockFile = { path: "Implement Feature.md", extension: "md" } as TFile;
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: { "ems__Effort_status": "[[ems__EffortStatusDoing]]" },
      });

      const handler = getLastChangedHandler();
      for (let i = 0; i < 5; i++) {
        handler(mockFile);
      }

      await waitForCondition(
        () => reindexFileSpy.mock.calls.length >= 1,
        { timeout: 1500, message: "reindexFile was never called" },
      );
      // Wait an extra tick to catch any non-debounced follow-ups.
      await new Promise((r) => setTimeout(r, 300));

      expect(reindexFileSpy).toHaveBeenCalledTimes(1);
      expect(reindexFileSpy).toHaveBeenCalledWith(mockFile);
    });

    it("debounces per-file: two different files both get re-indexed", async () => {
      await plugin.onload();
      await flushPromises();

      const fileA = { path: "A.md", extension: "md" } as TFile;
      const fileB = { path: "B.md", extension: "md" } as TFile;
      mockMetadataCache.getFileCache.mockReturnValue({
        frontmatter: { "ems__Effort_status": "[[ems__EffortStatusDoing]]" },
      });

      const handler = getLastChangedHandler();
      handler(fileA);
      handler(fileB);
      handler(fileA); // duplicate of A should still debounce to 1

      await waitForCondition(
        () => reindexFileSpy.mock.calls.length >= 2,
        { timeout: 1500, message: "reindexFile not called for both files" },
      );
      // Extra wait to catch over-firing.
      await new Promise((r) => setTimeout(r, 300));

      expect(reindexFileSpy).toHaveBeenCalledTimes(2);
      const reindexedPaths = reindexFileSpy.mock.calls
        .map((c: any[]) => (c[0] as TFile).path)
        .sort();
      expect(reindexedPaths).toEqual(["A.md", "B.md"]);
    });

    it("ignores non-markdown files (extension !== 'md')", async () => {
      await plugin.onload();
      await flushPromises();

      const imageFile = { path: "cover.png", extension: "png" } as TFile;

      const handler = getLastChangedHandler();
      handler(imageFile);

      // Give the debounce ample time to fire if it were going to.
      await new Promise((r) => setTimeout(r, 400));

      expect(reindexFileSpy).not.toHaveBeenCalled();
    });
  });

  describe("scheduleValidation — P1.10 metadataCache.on('changed') 50ms debounce", () => {
    // Pins the hot-validation contract introduced by P1.10.
    // When metadataCache fires 'changed', SHACL validation must be scheduled
    // with a 50ms debounce and the engine must never write to vault files.

    let changedHandlers: Array<(file: TFile) => void> = [];
    let loadFromRDFGraphSpy: jest.SpyInstance;

    beforeEach(async () => {
      changedHandlers = [];
      mockMetadataCache.on.mockImplementation(
        (event: string, cb: (file: TFile) => void) => {
          if (event === "changed") {
            changedHandlers.push(cb);
          }
          return { unsubscribe: jest.fn() };
        },
      );

      const exocortexModule = await import("@kitelev/exocortex-core");
      loadFromRDFGraphSpy = jest
        .spyOn(exocortexModule.ShapeLoader, "loadFromRDFGraph")
        .mockResolvedValue({ size: 0, getAll: () => [] } as any);

      await plugin.onload();
      // P1.12: enable the flag so P1.10 contract tests can exercise the engine
      plugin.settings.enableShaclValidation = true;
      await flushPromises();
    });

    afterEach(() => {
      loadFromRDFGraphSpy?.mockRestore();
    });

    const getLastChangedHandler = (): ((file: TFile) => void) => {
      expect(changedHandlers.length).toBeGreaterThan(0);
      return changedHandlers[changedHandlers.length - 1]!;
    };

    it("fires ShapeLoader.loadFromRDFGraph after the 50ms debounce", async () => {
      const mockFile = { path: "note.md", extension: "md" } as TFile;
      const handler = getLastChangedHandler();

      handler(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader.loadFromRDFGraph never called after debounce" },
      );

      expect(loadFromRDFGraphSpy).toHaveBeenCalledTimes(1);
    });

    it("never writes to vault files — engine is strictly read-only (no save-loop)", async () => {
      const mockFile = { path: "note.md", extension: "md" } as TFile;
      mockVault.modify = jest.fn();
      const handler = getLastChangedHandler();

      handler(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader.loadFromRDFGraph never called" },
      );
      // Extra settling time to catch any deferred vault writes
      await new Promise((r) => setTimeout(r, 100));

      expect(mockVault.modify).not.toHaveBeenCalled();
    });

    it("ignores non-markdown files (extension !== 'md')", async () => {
      const imageFile = { path: "cover.png", extension: "png" } as TFile;
      const handler = getLastChangedHandler();

      handler(imageFile);

      await new Promise((r) => setTimeout(r, 200));

      expect(loadFromRDFGraphSpy).not.toHaveBeenCalled();
    });
  });

  describe("scheduleValidation — P1.11 severity-based UI dispatch", () => {
    // Pins the severity-dispatch contract introduced by P1.11:
    //   sh:Violation → new Notice(msg)
    //   sh:Warning   → statusbar dot update
    //   sh:Info      → console.log only
    //   engine throw → caught, Obsidian does not crash

    let changedHandlers: Array<(file: TFile) => void> = [];
    let loadFromRDFGraphSpy: jest.SpyInstance;
    let shaclValidateSpy: jest.SpyInstance;
    let notifierWarnSpy: jest.SpyInstance;
    let consoleDebugSpy: jest.SpyInstance;
    let consoleErrorSpy: jest.SpyInstance;

    const makeReport = (violations: Array<{ severity: string; message: string }>) => ({
      conforms: !violations.some((v) => v.severity === "sh:Violation"),
      violations,
    });

    beforeEach(async () => {
      changedHandlers = [];
      mockMetadataCache.on.mockImplementation(
        (event: string, cb: (file: TFile) => void) => {
          if (event === "changed") {
            changedHandlers.push(cb);
          }
          return { unsubscribe: jest.fn() };
        },
      );

      const exocortexModule = await import("@kitelev/exocortex-core");
      loadFromRDFGraphSpy = jest
        .spyOn(exocortexModule.ShapeLoader, "loadFromRDFGraph")
        .mockResolvedValue({ size: 1, getAll: () => [] } as any);

      shaclValidateSpy = jest
        .spyOn(exocortexModule, "shaclValidate")
        .mockReturnValue(makeReport([]) as any);

      consoleDebugSpy = jest.spyOn(console, "debug").mockImplementation(() => {});
      consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      await plugin.onload();
      await flushPromises();

      // P1.12: enable the flag so P1.11 severity-dispatch tests can exercise the engine
      plugin.settings.enableShaclValidation = true;

      // Spy on notifier.warn after onload so the instance exists
      notifierWarnSpy = jest.spyOn((plugin as any).notifier, "warn");
    });

    afterEach(() => {
      loadFromRDFGraphSpy?.mockRestore();
      shaclValidateSpy?.mockRestore();
      notifierWarnSpy?.mockRestore();
      consoleDebugSpy?.mockRestore();
      consoleErrorSpy?.mockRestore();
    });

    const getLastChangedHandler = (): ((file: TFile) => void) => {
      expect(changedHandlers.length).toBeGreaterThan(0);
      return changedHandlers[changedHandlers.length - 1]!;
    };

    it("AC1: calls notifier.warn for each sh:Violation", async () => {
      shaclValidateSpy.mockReturnValue(
        makeReport([
          { severity: "sh:Violation", message: "minCount violation on label" },
        ]) as any,
      );

      const mockFile = { path: "note.md", extension: "md" } as TFile;
      getLastChangedHandler()(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader never called" },
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(notifierWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("minCount violation on label"),
      );
    });

    it("AC2: updates statusbar text when sh:Warning violations exist", async () => {
      shaclValidateSpy.mockReturnValue(
        makeReport([
          { severity: "sh:Warning", message: "optional field missing" },
        ]) as any,
      );

      const mockFile = { path: "note.md", extension: "md" } as TFile;
      getLastChangedHandler()(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader never called" },
      );
      await new Promise((r) => setTimeout(r, 50));

      const statusBarEl = (plugin as any).shaclStatusBar as HTMLElement | null;
      expect(statusBarEl).not.toBeNull();
      expect(statusBarEl?.textContent).toMatch(/⚠/);
    });

    it("AC2: clears statusbar text when no warnings", async () => {
      shaclValidateSpy.mockReturnValue(makeReport([]) as any);

      const mockFile = { path: "note.md", extension: "md" } as TFile;
      getLastChangedHandler()(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader never called" },
      );
      await new Promise((r) => setTimeout(r, 50));

      const statusBarEl = (plugin as any).shaclStatusBar as HTMLElement | null;
      expect(statusBarEl).not.toBeNull();
      expect(statusBarEl?.textContent ?? "").toBe("");
    });

    // sh:Info and the engine error go through the plugin Logger (debug /
    // info), not straight to `console`: `no-console` is an error-level rule
    // and its inline disable is restricted (eslint debt, #4508). Both levels
    // are console-only by default, as the direct calls were.
    it("AC2: logs sh:Info via logger.debug without notifier.warn", async () => {
      shaclValidateSpy.mockReturnValue(
        makeReport([{ severity: "sh:Info", message: "informational hint" }]) as any,
      );

      const mockFile = { path: "note.md", extension: "md" } as TFile;
      getLastChangedHandler()(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader never called" },
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(mockLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining("informational hint"),
      );
      expect(notifierWarnSpy).not.toHaveBeenCalled();
    });

    it("AC3: engine throw is caught — plugin does not re-throw", async () => {
      shaclValidateSpy.mockImplementation(() => {
        throw new Error("engine exploded");
      });

      const mockFile = { path: "note.md", extension: "md" } as TFile;
      getLastChangedHandler()(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader never called" },
      );
      await new Promise((r) => setTimeout(r, 50));

      // console-only level: no toast / log-file line per save
      expect(mockLogger.error).not.toHaveBeenCalledWith(
        expect.stringContaining("SHACL engine error"),
        expect.anything(),
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining("SHACL engine error"),
        expect.any(Error),
      );
      expect(notifierWarnSpy).not.toHaveBeenCalled();
    });
  });

  describe("enableShaclValidation feature flag — P1.12", () => {
    // Pins the P1.12 contract: scheduleValidation must short-circuit when
    // enableShaclValidation is false (default), and run when true.

    let changedHandlers: Array<(file: TFile) => void> = [];
    let loadFromRDFGraphSpy: jest.SpyInstance;

    beforeEach(async () => {
      changedHandlers = [];
      mockMetadataCache.on.mockImplementation(
        (event: string, cb: (file: TFile) => void) => {
          if (event === "changed") {
            changedHandlers.push(cb);
          }
          return { unsubscribe: jest.fn() };
        },
      );

      const exocortexModule = await import("@kitelev/exocortex-core");
      loadFromRDFGraphSpy = jest
        .spyOn(exocortexModule.ShapeLoader, "loadFromRDFGraph")
        .mockResolvedValue({ size: 0, getAll: () => [] } as any);

      await plugin.onload();
      await flushPromises();
    });

    afterEach(() => {
      loadFromRDFGraphSpy?.mockRestore();
    });

    const getLastChangedHandler = (): ((file: TFile) => void) => {
      expect(changedHandlers.length).toBeGreaterThan(0);
      return changedHandlers[changedHandlers.length - 1]!;
    };

    it("skips validation when enableShaclValidation is false (default)", async () => {
      expect(plugin.settings.enableShaclValidation).toBe(false);
      const mockFile = { path: "note.md", extension: "md" } as TFile;
      const handler = getLastChangedHandler();

      handler(mockFile);

      await new Promise((r) => setTimeout(r, 200));

      expect(loadFromRDFGraphSpy).not.toHaveBeenCalled();
    });

    it("runs validation after hot-toggle to true without plugin reload", async () => {
      plugin.settings.enableShaclValidation = true;

      const mockFile = { path: "note.md", extension: "md" } as TFile;
      const handler = getLastChangedHandler();

      handler(mockFile);

      await waitForCondition(
        () => loadFromRDFGraphSpy.mock.calls.length > 0,
        { timeout: 500, message: "ShapeLoader.loadFromRDFGraph never called after hot-toggle" },
      );

      expect(loadFromRDFGraphSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("Issue #3175: performance.mark cold-start observability", () => {
    // Issue #3175 replaces the PR #3173 `console.time` markers with Web
    // Performance API so the cold-start latency is programmatic-queryable
    // (`performance.getEntriesByName('exocmd-fullpath')[0].duration`) and
    // visible without Verbose log level in DevTools. These tests pin the
    // start-marks emitted on `onLayoutReady` and the final
    // `exocmd-fullpath` measure emitted after eager-init completes.
    // jsdom does not implement Web Performance API marks — install jest
    // mocks directly on the global performance object and restore the
    // originals after each test.
    let markSpy: jest.Mock;
    let measureSpy: jest.Mock;
    let originalMark: unknown;
    let originalMeasure: unknown;
    let querySpy: jest.SpyInstance;

    beforeEach(async () => {
      originalMark = (performance as unknown as Record<string, unknown>)["mark"];
      originalMeasure = (performance as unknown as Record<string, unknown>)["measure"];
      markSpy = jest.fn();
      measureSpy = jest.fn();
      (performance as unknown as Record<string, unknown>)["mark"] = markSpy;
      (performance as unknown as Record<string, unknown>)["measure"] = measureSpy;

      const sparqlApiModule = await import("../../src/application/api/SPARQLApi");
      querySpy = jest
        .spyOn(sparqlApiModule.SPARQLApi.prototype, "query")
        .mockResolvedValue({ bindings: [], count: 0 } as any);
      jest
        .spyOn(sparqlApiModule.SPARQLApi.prototype, "refresh")
        .mockResolvedValue(undefined);
    });

    afterEach(() => {
      (performance as unknown as Record<string, unknown>)["mark"] = originalMark;
      (performance as unknown as Record<string, unknown>)["measure"] =
        originalMeasure;
      querySpy?.mockRestore();
    });

    it("emits 'exocmd-fastpath-start' and 'exocmd-fullpath-start' marks on onLayoutReady", async () => {
      await plugin.onload();
      await flushPromises();

      expect(markSpy).toHaveBeenCalledWith("exocmd-fastpath-start");
      expect(markSpy).toHaveBeenCalledWith("exocmd-fullpath-start");
    });

    it("emits 'exocmd-fullpath-ready' mark + 'exocmd-fullpath' measure after eager-init completes", async () => {
      await plugin.onload();
      // Run flushPromises twice — onload schedules setTimeout(0) which
      // queues the query.then() chain; one flush executes the timer, a
      // second flush drains the resolved-query continuation that finally
      // emits the ready-mark + measure.
      await flushPromises();
      await flushPromises();
      await flushPromises();

      expect(markSpy).toHaveBeenCalledWith("exocmd-fullpath-ready");
      expect(measureSpy).toHaveBeenCalledWith(
        "exocmd-fullpath",
        "exocmd-fullpath-start",
        "exocmd-fullpath-ready",
      );
    });

    // RFC c7da0bca Phase 4 — the lazy-tbox-bootstrap previously skipped
    // mobile via `if (Platform.isMobile) return;` placed BEFORE the
    // `performance.mark("lazy-tbox-bootstrap-start")` call. This test
    // mutates the Obsidian `Platform` mock to mobile and pins that
    // the start-mark fires — pre-guard-removal it would not. After
    // Phase 3c deleted the parallel fast-resolver chain, the
    // bootstrap is the sole code path that places
    // `exocmd__CommandBinding` triples into the store before first
    // render, so skipping it on mobile produced the 20-30 s
    // "buttons appear with the second Notice" UX regression
    // (observed on v16.26.5, iPhone).
    //
    // Note: this test pins only the start-mark fire, not the
    // file-iteration loop reach. Pinning the loop would require
    // either undoing the file-level `jest.mock` of
    // `ObsidianVaultAdapter` (auto-mocked at module scope, line ~19)
    // or `jest.requireActual`-substituting the real adapter built
    // on top of `mockVault` — both are non-trivial under the
    // current test scaffolding. The end-to-end loader walk on
    // mobile is independently exercised by
    // `LazyAssetGraphLoader.test.ts` and the iPhone smoke step in
    // the PR's verification plan.
    it("emits 'lazy-tbox-bootstrap-start' on mobile (Phase 4 unguard regression)", async () => {
      const obsidianMock = await import("obsidian");
      const platform = (obsidianMock as unknown as { Platform: { isMobile: boolean; isDesktop: boolean } }).Platform;
      const originalIsMobile = platform.isMobile;
      const originalIsDesktop = platform.isDesktop;
      platform.isMobile = true;
      platform.isDesktop = false;
      try {
        await plugin.onload();
        await flushPromises();

        expect(markSpy).toHaveBeenCalledWith("lazy-tbox-bootstrap-start");
      } finally {
        platform.isMobile = originalIsMobile;
        platform.isDesktop = originalIsDesktop;
      }
    });
  });
});