import React from "react";
import {
  RelationsRenderer,
  RELATIONS_EMPTY_TEXT,
  RELATIONS_EMPTY_ADD_TEXT,
  isNonRelationPredicate,
  predicateIriToKey,
} from "../../src/presentation/renderers/layout/RelationsRenderer";
import {
  InMemoryTripleStore,
  IRI,
  Literal,
  Namespace,
  Triple,
  vaultPathToIRI,
} from "@kitelev/exocortex-core";
import { Keymap, TFile } from "obsidian";
import {
  createMockApp,
  createMockElement,
  createMockReactRenderer,
  createMockMetadataService,
  createMockMetadata,
  createMockAssetRelation,
  createMockBacklinksCacheManager,
} from "./helpers/testHelpers";

jest.mock("obsidian", () => {
  class MockTFile {
    path: string = "";
    name: string = "";
    basename: string = "";
    extension: string = "";
    parent: any = null;
    vault: any = null;
    stat: any = null;
  }

  return {
    Keymap: {
      isModEvent: jest.fn(),
    },
    TFile: MockTFile,
  };
});

function createTestTFile(path: string): TFile {
  const basename = path.split("/").pop()?.replace(/\.md$/, "") || "";
  const file = new TFile();
  (file as any).path = path;
  (file as any).basename = basename;
  (file as any).name = basename + ".md";
  (file as any).extension = "md";
  (file as any).parent = null;
  (file as any).vault = null;
  (file as any).stat = { ctime: Date.now(), mtime: Date.now(), size: 0 };
  return file;
}

jest.mock("../../src/presentation/components/AssetRelationsTable", () => ({
  AssetRelationsTableWithToggle: jest.fn(() => null),
}));

// RFC 40ac205a phase 1 — the relations are collected in the core now
// (`collectAssetRelations`), which imports MetadataHelpers from its own module,
// not through the barrel; the seam is that module, so the core sees the mock too.
jest.mock("@kitelev/exocortex-core/utilities/MetadataHelpers", () => ({
  MetadataHelpers: {
    isAssetArchived: jest.fn().mockImplementation((metadata) => {
      return metadata?.exo__Asset_isArchived === true || metadata?.archived === true;
    }),
    findAllReferencingProperties: jest.fn().mockReturnValue([]),
    getPropertyValue: jest.fn().mockImplementation((relation, propertyName) => {
      if (propertyName === "title") return relation.title;
      if (propertyName === "created") return relation.created;
      if (propertyName === "modified") return relation.modified;
      return relation.metadata?.[propertyName];
    }),
  },
}));

jest.mock("../../src/presentation/utils/BlockerHelpers", () => ({
  BlockerHelpers: {
    isEffortBlocked: jest.fn().mockReturnValue(false),
  },
}));

describe("RelationsRenderer", () => {
  let renderer: RelationsRenderer;
  let mockApp: any;
  let mockReactRenderer: any;
  let mockMetadataService: any;
  let mockBacklinksCacheManager: any;
  let mockElement: any;
  let mockFile: any;
  let mockLeaf: any;
  let mockVaultAdapter: any;
  let mockPlugin: any;
  let mockSettings: any;
  let mockRefresh: jest.Mock;
  const { MetadataHelpers } = require("@kitelev/exocortex-core");
  const { BlockerHelpers } = require("../../src/presentation/utils/BlockerHelpers");

  beforeEach(() => {
    mockLeaf = {
      openLinkText: jest.fn().mockResolvedValue(undefined),
    };

    mockApp = createMockApp({
      workspace: {
        getLeaf: jest.fn().mockReturnValue(mockLeaf),
        openLinkText: jest.fn().mockResolvedValue(undefined),
      },
    });

    mockReactRenderer = createMockReactRenderer();
    mockMetadataService = createMockMetadataService();
    mockBacklinksCacheManager = createMockBacklinksCacheManager();

    mockSettings = {
      showArchivedAssets: false,
      showEffortVotes: false,
    };

    mockPlugin = {
      settings: mockSettings,
      saveSettings: jest.fn().mockResolvedValue(undefined),
    };

    mockRefresh = jest.fn().mockResolvedValue(undefined);

    mockVaultAdapter = {
      getAllFiles: jest.fn().mockReturnValue([]),
      read: jest.fn(),
      create: jest.fn(),
      modify: jest.fn(),
      delete: jest.fn(),
      exists: jest.fn(),
      getAbstractFileByPath: jest.fn(),
      getFrontmatter: jest.fn().mockReturnValue(null),
      updateFrontmatter: jest.fn(),
      rename: jest.fn(),
      createFolder: jest.fn(),
      getFirstLinkpathDest: jest.fn(),
      process: jest.fn(),
      getDefaultNewFileParent: jest.fn(),
      updateLinks: jest.fn(),
    };

    renderer = new RelationsRenderer(
      mockApp,
      mockSettings,
      mockReactRenderer,
      mockBacklinksCacheManager,
      mockMetadataService,
      mockPlugin,
      mockRefresh,
      mockVaultAdapter,
    );

    mockElement = createMockElement();
    mockFile = createTestTFile("test/target-file.md");

    jest.clearAllMocks();
    jest.spyOn(React, "createElement");
    jest.spyOn(mockElement, "createDiv");
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("getAssetRelations", () => {
    describe("when no backlinks exist", () => {
      it("should return empty array when backlinksCacheManager returns null", async () => {
        mockBacklinksCacheManager.getBacklinks.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(mockBacklinksCacheManager.getBacklinks).toHaveBeenCalledWith(mockFile.path);
        expect(result).toEqual([]);
      });

      it("should return empty array when backlinksCacheManager returns empty array", async () => {
        mockBacklinksCacheManager.getBacklinks.mockReturnValue([]);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toEqual([]);
      });
    });

    describe("when backlinks exist", () => {
      let sourceFile: any;
      let sourceMetadata: any;

      beforeEach(() => {
        sourceFile = createTestTFile("source/file.md");
        sourceMetadata = createMockMetadata({
          exo__Asset_label: "Source Asset",
          exo__Instance_class: ["[[ems__Task]]"],
        });

        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        mockVaultAdapter.getFrontmatter.mockReturnValue(sourceMetadata);
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue("Resolved Label");
      });

      it("should skip sources when file not found", async () => {
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toEqual([]);
      });

      it("should create body link relation when no referencing properties", async () => {
        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
          file: { path: sourceFile.path, basename: sourceFile.basename },
          path: sourceFile.path,
          title: "Resolved Label",
          propertyName: undefined,
          isBodyLink: true,
          isArchived: false,
          isBlocked: false,
          metadata: expect.objectContaining({
            exo__Asset_label: "Resolved Label",
          }),
        });
      });

      it("should include resolved asset label in enriched metadata", async () => {
        mockMetadataService.getAssetLabel.mockReturnValue("Custom Asset Label");

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result[0].metadata.exo__Asset_label).toBe("Custom Asset Label");
        expect(mockMetadataService.getAssetLabel).toHaveBeenCalledWith(sourceFile.path);
      });

      it("should preserve original metadata when no label resolved", async () => {
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result[0].metadata).toEqual(sourceMetadata);
      });

      it("should set stat timestamps correctly", async () => {
        const ctime = 1704067200000;
        const mtime = 1704153600000;
        sourceFile.stat = { ctime, mtime, size: 100 };

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result[0].created).toBe(ctime);
        expect(result[0].modified).toBe(mtime);
      });

      it("should check effort blocking status", async () => {
        BlockerHelpers.isEffortBlocked.mockReturnValue(true);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(BlockerHelpers.isEffortBlocked).toHaveBeenCalledWith(mockApp, sourceMetadata);
        expect(result[0].isBlocked).toBe(true);
      });
    });

    describe("when archiving is configured", () => {
      let sourceFile: any;

      beforeEach(() => {
        sourceFile = createTestTFile("source/archived-file.md");
        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);
      });

      it("should return archived assets with isArchived flag set", async () => {
        const archivedMetadata = createMockMetadata({ exo__Asset_isArchived: true });
        mockVaultAdapter.getFrontmatter.mockReturnValue(archivedMetadata);
        MetadataHelpers.isAssetArchived.mockReturnValue(true);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].isArchived).toBe(true);
      });

      it("should return archived assets regardless of showArchivedAssets setting", async () => {
        const archivedMetadata = createMockMetadata({ exo__Asset_isArchived: true });
        mockVaultAdapter.getFrontmatter.mockReturnValue(archivedMetadata);
        MetadataHelpers.isAssetArchived.mockReturnValue(true);
        mockSettings.showArchivedAssets = false;

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].isArchived).toBe(true);
      });

      it("should mark non-archived assets correctly", async () => {
        const metadata = createMockMetadata({ exo__Asset_isArchived: false });
        mockVaultAdapter.getFrontmatter.mockReturnValue(metadata);
        MetadataHelpers.isAssetArchived.mockReturnValue(false);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result[0].isArchived).toBe(false);
      });
    });

    describe("when referencing properties exist", () => {
      let sourceFile: any;
      let sourceMetadata: any;

      beforeEach(() => {
        sourceFile = createTestTFile("source/file.md");
        sourceMetadata = createMockMetadata();

        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        mockVaultAdapter.getFrontmatter.mockReturnValue(sourceMetadata);
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);
      });

      it("should create property-based relations for each referencing property", async () => {
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([
          "ems__Effort_parent",
          "ems__Effort_area",
        ]);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(2);
        expect(result[0]).toMatchObject({
          propertyName: "ems__Effort_parent",
          isBodyLink: false,
        });
        expect(result[1]).toMatchObject({
          propertyName: "ems__Effort_area",
          isBodyLink: false,
        });
      });

      it("should not create body link when properties exist", async () => {
        MetadataHelpers.findAllReferencingProperties.mockReturnValue(["ems__Effort_parent"]);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].isBodyLink).toBe(false);
      });

      it("should create relation for single property", async () => {
        MetadataHelpers.findAllReferencingProperties.mockReturnValue(["custom_property"]);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].propertyName).toBe("custom_property");
      });

      it("should handle many referencing properties", async () => {
        const properties = [
          "property1",
          "property2",
          "property3",
          "property4",
          "property5",
        ];
        MetadataHelpers.findAllReferencingProperties.mockReturnValue(properties);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(5);
        properties.forEach((prop, idx) => {
          expect(result[idx].propertyName).toBe(prop);
        });
      });
    });

    describe("when referencing by UID (human-readable filenames)", () => {
      let sourceFile: any;
      let sourceMetadata: any;

      beforeEach(() => {
        sourceFile = createTestTFile("source/project.md");
        sourceMetadata = createMockMetadata({
          ems__Effort_parent: "[[uid-of-area|Hello Area]]",
        });

        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        mockVaultAdapter.getFrontmatter.mockImplementation((file: any) => {
          if (file.path === mockFile.path || file === mockFile) {
            return { exo__Asset_uid: "uid-of-target" };
          }
          return sourceMetadata;
        });
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);
      });

      it("should match by UID when basename match fails", async () => {
        // First call with basename returns nothing
        MetadataHelpers.findAllReferencingProperties.mockReturnValueOnce([]);
        // Second call with UID returns property
        MetadataHelpers.findAllReferencingProperties.mockReturnValueOnce(["ems__Effort_parent"]);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(MetadataHelpers.findAllReferencingProperties).toHaveBeenCalledTimes(2);
        expect(MetadataHelpers.findAllReferencingProperties).toHaveBeenCalledWith(
          expect.anything(), "target-file"
        );
        expect(MetadataHelpers.findAllReferencingProperties).toHaveBeenCalledWith(
          expect.anything(), "uid-of-target"
        );
        expect(result).toHaveLength(1);
        expect(result[0].propertyName).toBe("ems__Effort_parent");
        expect(result[0].isBodyLink).toBe(false);
      });

      it("should not check UID when basename match succeeds", async () => {
        MetadataHelpers.findAllReferencingProperties.mockReturnValue(["ems__Effort_parent"]);

        await renderer.getAssetRelations(mockFile, {});

        // Should only be called once (with basename)
        expect(MetadataHelpers.findAllReferencingProperties).toHaveBeenCalledTimes(1);
      });

      it("should create body link when neither basename nor UID match", async () => {
        mockVaultAdapter.getFrontmatter.mockImplementation((file: any) => {
          if (file.path === mockFile.path || file === mockFile) {
            return { exo__Asset_uid: "uid-of-target" };
          }
          return sourceMetadata;
        });

        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].isBodyLink).toBe(true);
      });

      it("should handle target file with no UID gracefully", async () => {
        mockVaultAdapter.getFrontmatter.mockImplementation((file: any) => {
          if (file.path === mockFile.path || file === mockFile) {
            return {}; // No UID
          }
          return sourceMetadata;
        });

        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);

        const result = await renderer.getAssetRelations(mockFile, {});

        // Should create body link, only called once (no UID fallback)
        expect(MetadataHelpers.findAllReferencingProperties).toHaveBeenCalledTimes(1);
        expect(result).toHaveLength(1);
        expect(result[0].isBodyLink).toBe(true);
      });
    });

    describe("when multiple backlinks exist", () => {
      it("should process all backlinks", async () => {
        const file1 = createTestTFile("source/file1.md");
        const file2 = createTestTFile("source/file2.md");
        const file3 = createTestTFile("source/file3.md");

        mockBacklinksCacheManager.getBacklinks.mockReturnValue([
          file1.path,
          file2.path,
          file3.path,
        ]);

        const fileMap = new Map([
          [file1.path, file1],
          [file2.path, file2],
          [file3.path, file3],
        ]);

        mockVaultAdapter.getAbstractFileByPath.mockImplementation((path) => fileMap.get(path));
        mockVaultAdapter.getFrontmatter.mockReturnValue(createMockMetadata());
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(3);
        expect(result[0].path).toBe(file1.path);
        expect(result[1].path).toBe(file2.path);
        expect(result[2].path).toBe(file3.path);
      });

      it("should accumulate relations from multiple files with multiple properties", async () => {
        const file1 = createTestTFile("source/file1.md");
        const file2 = createTestTFile("source/file2.md");

        mockBacklinksCacheManager.getBacklinks.mockReturnValue([file1.path, file2.path]);

        mockVaultAdapter.getAbstractFileByPath.mockImplementation((path) => {
          return path === file1.path ? file1 : file2;
        });

        mockVaultAdapter.getFrontmatter.mockReturnValue(createMockMetadata());

        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValueOnce([
          "prop1",
          "prop2",
        ]);
        MetadataHelpers.findAllReferencingProperties.mockReturnValueOnce([
          "prop3",
        ]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(3);
      });
    });

    describe("when sorting is configured", () => {
      let file1: any;
      let file2: any;
      let file3: any;

      beforeEach(() => {
        file1 = createTestTFile("source/z-file.md");
        file2 = createTestTFile("source/a-file.md");
        file3 = createTestTFile("source/m-file.md");
        file1.stat = { ctime: 1704067200000, mtime: 1704153600000, size: 100 };
        file2.stat = { ctime: 1704067200001, mtime: 1704153600001, size: 100 };
        file3.stat = { ctime: 1704067200002, mtime: 1704153600002, size: 100 };

        mockBacklinksCacheManager.getBacklinks.mockReturnValue([
          file1.path,
          file2.path,
          file3.path,
        ]);

        const fileMap = new Map([
          [file1.path, file1],
          [file2.path, file2],
          [file3.path, file3],
        ]);

        mockVaultAdapter.getAbstractFileByPath.mockImplementation((path) => fileMap.get(path));
        mockVaultAdapter.getFrontmatter.mockReturnValue(createMockMetadata({ exo__Asset_label: null }));
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);
      });

      it("should sort by title in ascending order", async () => {
        MetadataHelpers.getPropertyValue.mockImplementation((relation, prop) => {
          if (prop === "title") return relation.title;
          return undefined;
        });

        const result = await renderer.getAssetRelations(mockFile, {
          sortBy: "title",
          sortOrder: "asc",
        });

        expect(result[0].title).toBe("a-file");
        expect(result[1].title).toBe("m-file");
        expect(result[2].title).toBe("z-file");
      });

      it("should sort by title in descending order", async () => {
        MetadataHelpers.getPropertyValue.mockImplementation((relation, prop) => {
          if (prop === "title") return relation.title;
          return undefined;
        });

        const result = await renderer.getAssetRelations(mockFile, {
          sortBy: "title",
          sortOrder: "desc",
        });

        expect(result[0].title).toBe("z-file");
        expect(result[1].title).toBe("m-file");
        expect(result[2].title).toBe("a-file");
      });

      it("should default to ascending order when not specified", async () => {
        MetadataHelpers.getPropertyValue.mockImplementation((relation, prop) => {
          if (prop === "title") return relation.title;
          return undefined;
        });

        const result = await renderer.getAssetRelations(mockFile, {
          sortBy: "title",
        });

        expect(result[0].title).toBe("a-file");
        expect(result[1].title).toBe("m-file");
        expect(result[2].title).toBe("z-file");
      });

      it("should sort by created timestamp", async () => {
        MetadataHelpers.getPropertyValue.mockImplementation((relation, prop) => {
          if (prop === "created") return relation.created;
          return undefined;
        });

        const result = await renderer.getAssetRelations(mockFile, {
          sortBy: "created",
          sortOrder: "asc",
        });

        expect(result[0].created).toBe(1704067200000);
        expect(result[1].created).toBe(1704067200001);
        expect(result[2].created).toBe(1704067200002);
      });

      it("should sort by modified timestamp", async () => {
        MetadataHelpers.getPropertyValue.mockImplementation((relation, prop) => {
          if (prop === "modified") return relation.modified;
          return undefined;
        });

        const result = await renderer.getAssetRelations(mockFile, {
          sortBy: "modified",
          sortOrder: "desc",
        });

        expect(result[0].modified).toBe(1704153600002);
        expect(result[1].modified).toBe(1704153600001);
        expect(result[2].modified).toBe(1704153600000);
      });

      it("should handle custom metadata properties for sorting", async () => {
        const priorityMap: Record<string, number> = {
          [file1.path]: 3,
          [file2.path]: 1,
          [file3.path]: 2,
        };

        mockVaultAdapter.getFrontmatter.mockImplementation((file: any) =>
          createMockMetadata({
            priority: priorityMap[file.path],
            exo__Asset_label: null,
          }),
        );

        MetadataHelpers.getPropertyValue.mockImplementation((relation, prop) => {
          if (prop === "priority") return relation.metadata?.priority;
          return undefined;
        });

        const result = await renderer.getAssetRelations(mockFile, {
          sortBy: "priority",
          sortOrder: "asc",
        });

        expect(result[0].metadata.priority).toBe(1);
        expect(result[1].metadata.priority).toBe(2);
        expect(result[2].metadata.priority).toBe(3);
      });

      it("should not sort when sortBy is undefined", async () => {
        const originalOrder = [file1.path, file2.path, file3.path];

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result[0].path).toBe(originalOrder[0]);
        expect(result[1].path).toBe(originalOrder[1]);
        expect(result[2].path).toBe(originalOrder[2]);
      });
    });

    describe("edge cases", () => {
      it("should handle missing metadata cache", async () => {
        const sourceFile = createTestTFile("source/file.md");
        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        mockVaultAdapter.getFrontmatter.mockReturnValue(null);
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].metadata).toEqual({});
      });

      it("should handle file with empty basename", async () => {
        const sourceFile = createTestTFile("source/file.md");
        sourceFile.basename = "";
        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        mockVaultAdapter.getFrontmatter.mockReturnValue(createMockMetadata({ exo__Asset_label: null }));
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
        expect(result[0].title).toBe("");
      });

      it("should handle metadata with null value", async () => {
        const sourceFile = createTestTFile("source/file.md");
        mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
        mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
        mockVaultAdapter.getFrontmatter.mockReturnValue({ ...createMockMetadata(), custom: null });
        MetadataHelpers.isAssetArchived.mockReturnValue(false);
        MetadataHelpers.findAllReferencingProperties.mockReturnValue([]);
        BlockerHelpers.isEffortBlocked.mockReturnValue(false);
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        const result = await renderer.getAssetRelations(mockFile, {});

        expect(result).toHaveLength(1);
      });
    });
  });

  describe("render", () => {
    describe("empty-state (F11)", () => {
      it("should render the empty-state container instead of nothing when relations array is empty", async () => {
        await renderer.render(mockElement, [], {});

        expect(mockElement.createDiv).toHaveBeenCalledWith({
          cls: "exocortex-assets-relations",
        });
      });

      it("should render the 'No related assets yet' affordance when relations array is empty", async () => {
        await renderer.render(mockElement, [], {});

        const emptyState = mockElement.querySelector(".exocortex-relations-empty");
        expect(emptyState).not.toBeNull();
        expect(emptyState?.textContent).toBe(RELATIONS_EMPTY_TEXT);
        expect(RELATIONS_EMPTY_TEXT).toBe("No related assets yet");
      });

      it("should not render the React relations table when relations array is empty", async () => {
        await renderer.render(mockElement, [], {});

        expect(mockReactRenderer.render).not.toHaveBeenCalled();
      });

      it("should render the collapsible header for the empty-state when renderHeader is provided", async () => {
        const renderHeader = jest.fn();

        await renderer.render(mockElement, [], {}, renderHeader, false);

        expect(renderHeader).toHaveBeenCalledWith(
          expect.anything(),
          "relations",
          "Asset Relations",
        );
      });

      it("should not render the empty-state message when the section is collapsed", async () => {
        const renderHeader = jest.fn();

        await renderer.render(mockElement, [], {}, renderHeader, true);

        // Container + header still render so the collapsed section is discoverable,
        // but the empty-state body is suppressed while collapsed.
        expect(renderHeader).toHaveBeenCalled();
        expect(mockElement.querySelector(".exocortex-relations-empty")).toBeNull();
        expect(mockReactRenderer.render).not.toHaveBeenCalled();
      });
    });

    // PDD `4d7decb9` — empty-state «+ Add relation» affordance (read-view, 0
    // relations). The ≥1-branch block-level «Edit relations» affordance never
    // renders on a zero-relations asset, so the first relation was reachable
    // only via Cmd+P. This affordance closes that new-user discoverability gap.
    // @req:57fc5804-2c67-4fb6-ba3d-5bac562da7c1
    describe("«+ Add relation» empty-state affordance (PDD 4d7decb9)", () => {
      it("renders a clickable «+ Add relation» affordance in the empty-state that opens the relations editor when currentFile is provided @req:57fc5804-2c67-4fb6-ba3d-5bac562da7c1", async () => {
        const executeCommandById = jest.fn();
        mockApp.commands = { executeCommandById };

        await renderer.render(mockElement, [], {}, undefined, false, mockFile);

        // affordance lives INSIDE the empty-state section (AC #3 placement),
        // under the muted "No related assets yet" text.
        const addBtn = mockElement.querySelector(
          ".exocortex-relations-empty .exocortex-relations-empty-add",
        );
        expect(addBtn).not.toBeNull();
        expect(addBtn?.textContent).toBe(RELATIONS_EMPTY_ADD_TEXT);

        // Behaviour, not method-exists: activating it drives the registered
        // edit-properties command — the same single-source-of-truth editor flow
        // as the ≥1-branch affordance and Cmd+P.
        (addBtn as HTMLButtonElement).click();
        expect(executeCommandById).toHaveBeenCalledWith(
          "exocortex:edit-properties",
        );
      });

      it("renders NO «+ Add relation» affordance in the empty-state when currentFile is absent (additive — back-compat) @req:57fc5804-2c67-4fb6-ba3d-5bac562da7c1", async () => {
        await renderer.render(mockElement, [], {});

        expect(
          mockElement.querySelector(".exocortex-relations-empty-add"),
        ).toBeNull();
        // the muted empty-state text itself still renders (section discoverable)
        const emptyState = mockElement.querySelector(
          ".exocortex-relations-empty",
        );
        expect(emptyState).not.toBeNull();
        expect(emptyState?.textContent).toBe(RELATIONS_EMPTY_TEXT);
      });

      it("does not add the empty-state affordance on the ≥1-relation path (block-level editor wiring unaffected) @req:57fc5804-2c67-4fb6-ba3d-5bac562da7c1", async () => {
        const executeCommandById = jest.fn();
        mockApp.commands = { executeCommandById };
        const relations = [createMockAssetRelation()];

        await renderer.render(
          mockElement,
          relations,
          {},
          undefined,
          false,
          mockFile,
        );

        // ≥1 branch renders the React table; no empty-state affordance leaks in.
        expect(
          mockElement.querySelector(".exocortex-relations-empty-add"),
        ).toBeNull();
        expect(mockReactRenderer.render).toHaveBeenCalled();
      });
    });

    it("should create container with correct class", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {});

      expect(mockElement.createDiv).toHaveBeenCalledWith({
        cls: "exocortex-assets-relations",
      });
    });

    it("should render AssetRelationsTableWithToggle component", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {});

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          relations,
          groupByProperty: true,
        }),
      );
    });

    // PDD `dccff87b` (RFC 93a0b2ee §C3 read-view follow-up) — block-level
    // «Edit relations» affordance wiring. @req:cbb982a3-17dc-42ec-8a01-9857d81a881f
    describe("«Edit relations» affordance wiring (PDD dccff87b)", () => {
      const propsPassedToTable = () =>
        (React.createElement as jest.Mock).mock.calls
          .map((c) => c[1])
          .find(
            (p) => p && typeof p === "object" && "groupByProperty" in p,
          );

      it("passes an onEditRelations that invokes the edit-properties command when currentFile is provided", async () => {
        const executeCommandById = jest.fn();
        mockApp.commands = { executeCommandById };
        const relations = [createMockAssetRelation()];

        await renderer.render(
          mockElement,
          relations,
          {},
          undefined,
          false,
          mockFile,
        );

        const props = propsPassedToTable();
        expect(props).toBeDefined();
        expect(props.onEditRelations).toBeDefined();

        // Behaviour, not method-exists: invoking the wired callback drives the
        // registered edit-properties command (the read-view → editor open path).
        props.onEditRelations();
        expect(executeCommandById).toHaveBeenCalledWith(
          "exocortex:edit-properties",
        );
      });

      it("passes NO onEditRelations when currentFile is absent (additive — back-compat)", async () => {
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const props = propsPassedToTable();
        expect(props).toBeDefined();
        expect(props.onEditRelations).toBeUndefined();
      });
    });

    it("should pass correct sort configuration to component", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {
        sortBy: "custom_sort",
        sortOrder: "desc",
      });

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          sortBy: "custom_sort",
          sortOrder: "desc",
        }),
      );
    });

    it("should default sortBy to 'title' when not provided", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {});

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          sortBy: "title",
          sortOrder: "asc",
        }),
      );
    });

    it("should default sortOrder to 'asc' when not provided", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {
        sortBy: "modified",
      });

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          sortOrder: "asc",
        }),
      );
    });

    it("should pass empty array for showProperties when not provided", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {});

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          showProperties: [],
        }),
      );
    });

    it("should pass showProperties when provided", async () => {
      const relations = [createMockAssetRelation()];
      const showProperties = ["prop1", "prop2"];

      await renderer.render(mockElement, relations, {
        showProperties,
      });

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          showProperties,
        }),
      );
    });

    it("should configure group specific properties", async () => {
      const relations = [createMockAssetRelation()];

      await renderer.render(mockElement, relations, {});

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          groupSpecificProperties: {
            ems__Effort_parent: ["ems__Effort_status"],
            ems__Effort_area: ["ems__Effort_status"],
          },
        }),
      );
    });

    it("should pass showEffortVotes setting", async () => {
      const relations = [createMockAssetRelation()];
      mockSettings.showEffortVotes = true;

      await renderer.render(mockElement, relations, {});

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          showEffortVotes: true,
        }),
      );
    });

    it("should pass showEffortVotes as false by default", async () => {
      const relations = [createMockAssetRelation()];
      mockSettings.showEffortVotes = false;

      await renderer.render(mockElement, relations, {});

      expect(React.createElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          showEffortVotes: false,
        }),
      );
    });

    describe("onToggleEffortVotes callback", () => {
      it("should toggle showEffortVotes setting", async () => {
        const relations = [createMockAssetRelation()];
        mockSettings.showEffortVotes = false;

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onToggleEffortVotes = createElementCall[1].onToggleEffortVotes;

        await onToggleEffortVotes();

        expect(mockSettings.showEffortVotes).toBe(true);
      });

      it("should save settings after toggling", async () => {
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onToggleEffortVotes = createElementCall[1].onToggleEffortVotes;

        await onToggleEffortVotes();

        expect(mockPlugin.saveSettings).toHaveBeenCalled();
      });

      it("should refresh layout after toggling", async () => {
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onToggleEffortVotes = createElementCall[1].onToggleEffortVotes;

        await onToggleEffortVotes();

        expect(mockRefresh).toHaveBeenCalled();
      });

      it("should toggle back to false", async () => {
        const relations = [createMockAssetRelation()];
        mockSettings.showEffortVotes = true;

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onToggleEffortVotes = createElementCall[1].onToggleEffortVotes;

        await onToggleEffortVotes();

        expect(mockSettings.showEffortVotes).toBe(false);
      });
    });

    describe("onAssetClick callback", () => {
      it("should open link in current pane when no modifier key pressed", async () => {
        (Keymap.isModEvent as jest.Mock).mockReturnValue(false);
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onAssetClick = createElementCall[1].onAssetClick;

        const mockEvent = { nativeEvent: {} } as React.MouseEvent;
        await onAssetClick("test/path.md", mockEvent);

        expect(Keymap.isModEvent).toHaveBeenCalledWith({});
        expect(mockApp.workspace.openLinkText).toHaveBeenCalledWith(
          "test/path.md",
          "",
          false,
        );
        expect(mockApp.workspace.getLeaf).not.toHaveBeenCalled();
      });

      it("should open link in new tab when modifier key is pressed", async () => {
        (Keymap.isModEvent as jest.Mock).mockReturnValue(true);
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onAssetClick = createElementCall[1].onAssetClick;

        const mockEvent = { nativeEvent: {} } as React.MouseEvent;
        await onAssetClick("test/path.md", mockEvent);

        expect(Keymap.isModEvent).toHaveBeenCalledWith({});
        expect(mockApp.workspace.openLinkText).toHaveBeenCalledWith("test/path.md", "", "tab");
      });

      it("should propagate errors from openLinkText", async () => {
        (Keymap.isModEvent as jest.Mock).mockReturnValue(false);
        const error = new Error("Failed to open link");
        mockApp.workspace.openLinkText.mockRejectedValue(error);
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onAssetClick = createElementCall[1].onAssetClick;

        const mockEvent = { nativeEvent: {} } as React.MouseEvent;

        await expect(onAssetClick("test/path.md", mockEvent)).rejects.toThrow(
          "Failed to open link",
        );
      });

      it("should propagate errors from workspace.openLinkText with tab", async () => {
        (Keymap.isModEvent as jest.Mock).mockReturnValue(true);
        const error = new Error("Failed to open in new tab");
        mockApp.workspace.openLinkText.mockRejectedValue(error);
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onAssetClick = createElementCall[1].onAssetClick;

        const mockEvent = { nativeEvent: {} } as React.MouseEvent;

        await expect(onAssetClick("test/path.md", mockEvent)).rejects.toThrow(
          "Failed to open in new tab",
        );
      });

      it("should handle Cmd key on macOS", async () => {
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onAssetClick = createElementCall[1].onAssetClick;

        const mockEvent = {
          nativeEvent: {
            metaKey: true,
            ctrlKey: false,
          } as MouseEvent,
        } as React.MouseEvent;

        (Keymap.isModEvent as jest.Mock).mockImplementation((event: MouseEvent) => {
          return event.metaKey === true;
        });

        await onAssetClick("macos/file.md", mockEvent);

        expect(mockApp.workspace.openLinkText).toHaveBeenCalledWith("macos/file.md", "", "tab");
      });

      it("should handle Ctrl key on Windows/Linux", async () => {
        const relations = [createMockAssetRelation()];

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const onAssetClick = createElementCall[1].onAssetClick;

        const mockEvent = {
          nativeEvent: {
            metaKey: false,
            ctrlKey: true,
          } as MouseEvent,
        } as React.MouseEvent;

        (Keymap.isModEvent as jest.Mock).mockImplementation((event: MouseEvent) => {
          return event.ctrlKey === true;
        });

        await onAssetClick("windows/file.md", mockEvent);

        expect(mockApp.workspace.openLinkText).toHaveBeenCalledWith("windows/file.md", "", "tab");
      });
    });

    describe("getAssetLabel callback", () => {
      it("should delegate to metadataService.getAssetLabel", async () => {
        const relations = [createMockAssetRelation()];
        mockMetadataService.getAssetLabel.mockReturnValue("Asset Label");

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const getAssetLabel = createElementCall[1].getAssetLabel;

        const result = getAssetLabel("some/path.md");

        expect(mockMetadataService.getAssetLabel).toHaveBeenCalledWith("some/path.md");
        expect(result).toBe("Asset Label");
      });

      it("should return null when label not found", async () => {
        const relations = [createMockAssetRelation()];
        mockMetadataService.getAssetLabel.mockReturnValue(null);

        await renderer.render(mockElement, relations, {});

        const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
        const getAssetLabel = createElementCall[1].getAssetLabel;

        const result = getAssetLabel("unknown/path.md");

        expect(result).toBe(null);
      });
    });

    it("should render multiple relations with single container", async () => {
      const relations = [
        createMockAssetRelation(),
        createMockAssetRelation(),
        createMockAssetRelation(),
      ];

      await renderer.render(mockElement, relations, {});

      // createDiv is called twice: once for main container, once for content container
      expect(mockElement.createDiv).toHaveBeenCalledTimes(2);
      expect(React.createElement).toHaveBeenCalledTimes(1);
      expect(mockReactRenderer.render).toHaveBeenCalledTimes(1);
    });

    it("should pass relations array to React component", async () => {
      const relations = [
        createMockAssetRelation({ path: "file1.md" }),
        createMockAssetRelation({ path: "file2.md" }),
      ];

      await renderer.render(mockElement, relations, {});

      const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
      expect(createElementCall[1].relations).toBe(relations);
    });

    it("should call reactRenderer.render with container and component", async () => {
      const relations = [createMockAssetRelation()];
      const mockContainer = document.createElement("div");
      const mockContentContainer = document.createElement("div");

      // Mock createDiv to return content container
      const createDivMock = jest.fn().mockReturnValue(mockContentContainer);
      (mockContainer as any).createDiv = createDivMock;

      mockElement.createDiv.mockReturnValue(mockContainer);

      await renderer.render(mockElement, relations, {});

      expect(mockReactRenderer.render).toHaveBeenCalledWith(
        mockContentContainer,
        expect.anything(),
      );
    });
  });

  describe("integration scenarios", () => {
    it("should return all relations with isArchived flags and handle sorting", async () => {
      const file1 = createTestTFile("source/z-file.md");
      const file2 = createTestTFile("source/a-file.md");
      file1.stat = { ctime: 1704067200001, mtime: 1704153600001, size: 100 };
      file2.stat = { ctime: 1704067200000, mtime: 1704153600000, size: 100 };

      mockBacklinksCacheManager.getBacklinks.mockReturnValue([file1.path, file2.path]);

      const fileMap = new Map([
        [file1.path, file1],
        [file2.path, file2],
      ]);

      mockVaultAdapter.getAbstractFileByPath.mockImplementation((path) => fileMap.get(path));

      // File 1 is archived, File 2 is not
      mockVaultAdapter.getFrontmatter.mockImplementation((file: any) => createMockMetadata({
        exo__Asset_isArchived: file.path === file1.path,
      }));

      MetadataHelpers.isAssetArchived.mockImplementation(
        (metadata) => metadata.exo__Asset_isArchived === true,
      );
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "ems__Effort_parent",
      ]);
      BlockerHelpers.isEffortBlocked.mockReturnValue(false);
      mockMetadataService.getAssetLabel.mockReturnValue(null);

      // getAssetRelations now returns all relations with isArchived flags
      const relations = await renderer.getAssetRelations(mockFile, {
        sortBy: "title",
        sortOrder: "asc",
      });

      expect(relations).toHaveLength(2);
      expect(relations[0].isArchived).toBe(false);
      expect(relations[0].path).toBe(file2.path);
      expect(relations[1].isArchived).toBe(true);
      expect(relations[1].path).toBe(file1.path);
    });

    it("should handle effort blocking with property-based relations", async () => {
      const sourceFile = createTestTFile("source/blocked-file.md");
      const metadata = createMockMetadata({ ems__Effort_blocker: "[[other-file]]" });

      mockBacklinksCacheManager.getBacklinks.mockReturnValue([sourceFile.path]);
      mockVaultAdapter.getAbstractFileByPath.mockReturnValue(sourceFile);
      mockVaultAdapter.getFrontmatter.mockReturnValue(metadata);

      MetadataHelpers.isAssetArchived.mockReturnValue(false);
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "ems__Effort_parent",
        "ems__Effort_area",
      ]);
      BlockerHelpers.isEffortBlocked.mockReturnValue(true);
      mockMetadataService.getAssetLabel.mockReturnValue("Blocked Effort");

      const result = await renderer.getAssetRelations(mockFile, {});

      expect(result).toHaveLength(2);
      expect(result.every((r) => r.isBlocked)).toBe(true);
      expect(result.every((r) => !r.isBodyLink)).toBe(true);
    });

    it("should handle render with all options configured", async () => {
      const relations = [
        createMockAssetRelation({ isBlocked: true, isArchived: false }),
        createMockAssetRelation({ isBlocked: false, isArchived: true }),
      ];

      (Keymap.isModEvent as jest.Mock).mockReturnValue(false);
      mockSettings.showEffortVotes = true;

      await renderer.render(mockElement, relations, {
        sortBy: "modified",
        sortOrder: "desc",
        showProperties: ["custom_prop1", "custom_prop2"],
      });

      const createElementCall = (React.createElement as jest.Mock).mock.calls[0];
      const componentProps = createElementCall[1];

      expect(componentProps).toMatchObject({
        relations,
        sortBy: "modified",
        sortOrder: "desc",
        showProperties: ["custom_prop1", "custom_prop2"],
        showEffortVotes: true,
        groupByProperty: true,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // RFC 93a0b2ee Task 1.2 — reified-relation read-path: triple-store ctor-DI +
  // cold-start isReady gate + predicate-whitelist. Production-shape: exercises
  // `getReifiedRelationsGated` over a REAL InMemoryTripleStore (not a stub),
  // seeding statements exactly as NoteToRDFConverter emits them.
  //
  // `@req:1cbd6248-2e68-43d8-8f06-f35faf25fe9a`  (req-first SDD, RFC 0003).
  //   Revert-verified: (a) deleting the cold-start gate (`if (this.isStoreReady
  //   && !this.isStoreReady()) return []`) makes the "not-ready → []" case RED;
  //   (b) deleting the predicate-whitelist filter makes the "filters non-relation
  //   predicate" case RED. Restored → GREEN.
  // ---------------------------------------------------------------------------
  describe("getReifiedRelationsGated (Task 1.2 — cold-start gate + predicate-whitelist)", () => {
    // Mirrors NoteToRDFConverter.notePathToIRI with an empty subjectIriPrefix —
    // the exact path-form the indexer emits and the wiring injects in prod.
    const notePathToIRI = (path: string): IRI => new IRI(vaultPathToIRI(path));

    const STATEMENT_SUBJECT = Namespace.EXO.term("Statement_subject");
    const STATEMENT_PREDICATE = Namespace.EXO.term("Statement_predicate");
    const STATEMENT_OBJECT = Namespace.EXO.term("Statement_object");
    const RDF_TYPE = Namespace.RDF.term("type");
    const EXO_STATEMENT_CLASS = Namespace.EXO.term("Statement");
    /** A genuine user-defined relation predicate. */
    const RELATES_TO = new IRI(
      "https://exocortex.my/ontology/exo-ims#relatesToConcept",
    );

    const A_PATH =
      "assetspaces/kitelev/exoas-my/my/aaaaaaaa-0000-0000-0000-000000000001.md";
    const B_PATH =
      "assetspaces/kitelev/exoas-concept/concept/bbbbbbbb-0000-0000-0000-000000000002.md";
    const S1_PATH =
      "assetspaces/kitelev/exoas-class-relations/class-relations/11111111-0000-0000-0000-000000000011.md";

    /** Seed one reified statement (raw slot triples + materialized D5 edge). */
    async function seedStatement(
      store: InMemoryTripleStore,
      statementPath: string,
      subject: IRI,
      predicate: IRI,
      object: IRI,
    ): Promise<void> {
      const stmt = notePathToIRI(statementPath);
      await store.add(new Triple(stmt, RDF_TYPE, EXO_STATEMENT_CLASS));
      await store.add(new Triple(stmt, STATEMENT_SUBJECT, subject));
      await store.add(new Triple(stmt, STATEMENT_PREDICATE, predicate));
      await store.add(new Triple(stmt, STATEMENT_OBJECT, object));
      await store.add(new Triple(subject, predicate, object));
    }

    // NB: `noteFn` is intentionally NOT defaulted — passing `undefined`
    // explicitly must stay undefined (a default param would resurrect
    // `notePathToIRI` on an explicit-undefined call, defeating the
    // dependency-absent test).
    function makeRenderer(
      store: InMemoryTripleStore | undefined,
      isStoreReady: (() => boolean) | undefined,
      noteFn: ((path: string) => IRI) | undefined,
    ): RelationsRenderer {
      // Label resolution feeds the dual-IRI symbolic candidate; for these
      // path-keyed statements a plain label is fine (no symbolic form).
      mockMetadataService.getAssetLabel.mockReturnValue("Концепт A");
      mockVaultAdapter.getFrontmatter.mockReturnValue(null);
      return new RelationsRenderer(
        mockApp,
        mockSettings,
        mockReactRenderer,
        mockBacklinksCacheManager,
        mockMetadataService,
        mockPlugin,
        mockRefresh,
        mockVaultAdapter,
        store,
        isStoreReady,
        noteFn,
      );
    }

    it("surfaces an outgoing reified relation when the store is ready", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(
        store,
        S1_PATH,
        notePathToIRI(A_PATH),
        RELATES_TO,
        notePathToIRI(B_PATH),
      );
      const renderer = makeRenderer(store, () => true, notePathToIRI);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toHaveLength(1);
      expect(result[0].direction).toBe("outgoing");
      expect(result[0].predicate).toBe(RELATES_TO.value);
      expect(result[0].object).toBe(notePathToIRI(B_PATH).value);
      expect(result[0].statementPath).toBe(S1_PATH);
    });

    // Revert-verify anchor (gate): break the `isStoreReady() === false` gate and
    // this goes RED — a not-ready store would leak a partial / under-counted set.
    it("returns [] (no under-count) when the store is NOT ready (cold-start gate)", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(
        store,
        S1_PATH,
        notePathToIRI(A_PATH),
        RELATES_TO,
        notePathToIRI(B_PATH),
      );
      const renderer = makeRenderer(store, () => false, notePathToIRI);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toEqual([]);
    });

    it("assumes ready (back-compat) when no isStoreReady probe is wired", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(
        store,
        S1_PATH,
        notePathToIRI(A_PATH),
        RELATES_TO,
        notePathToIRI(B_PATH),
      );
      const renderer = makeRenderer(store, undefined, notePathToIRI);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toHaveLength(1);
    });

    // Revert-verify anchor (whitelist): break the predicate-whitelist filter and
    // this goes RED — the rdf:type-reified statement would leak as a "relation".
    it("filters out a reified statement whose predicate is a non-relation predicate (rdf:type)", async () => {
      const store = new InMemoryTripleStore();
      // A genuine relation + a noise statement reifying rdf:type — only the
      // genuine relation must survive the whitelist.
      await seedStatement(
        store,
        S1_PATH,
        notePathToIRI(A_PATH),
        RELATES_TO,
        notePathToIRI(B_PATH),
      );
      await seedStatement(
        store,
        "assetspaces/kitelev/exoas-class-relations/class-relations/22222222-0000-0000-0000-000000000022.md",
        notePathToIRI(A_PATH),
        RDF_TYPE,
        EXO_STATEMENT_CLASS,
      );
      const renderer = makeRenderer(store, () => true, notePathToIRI);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toHaveLength(1);
      expect(result[0].predicate).toBe(RELATES_TO.value);
    });

    it("filters out a reified statement whose predicate is an exo system property (exo:Asset_label)", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(
        store,
        S1_PATH,
        notePathToIRI(A_PATH),
        Namespace.EXO.term("Asset_label"),
        notePathToIRI(B_PATH),
      );
      const renderer = makeRenderer(store, () => true, notePathToIRI);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toEqual([]);
    });

    it("returns [] when the triple store dependency is absent (back-compat)", async () => {
      const renderer = makeRenderer(undefined, () => true, notePathToIRI);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toEqual([]);
    });

    it("returns [] when the notePathToIRI dependency is absent (back-compat)", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(
        store,
        S1_PATH,
        notePathToIRI(A_PATH),
        RELATES_TO,
        notePathToIRI(B_PATH),
      );
      const renderer = makeRenderer(store, () => true, undefined);

      const result = await renderer.getReifiedRelationsGated(
        createTestTFile(A_PATH),
      );

      expect(result).toEqual([]);
    });

    describe("isNonRelationPredicate", () => {
      it("flags rdf:type, exo system + plumbing predicates; passes genuine relations", () => {
        expect(isNonRelationPredicate(RDF_TYPE.value)).toBe(true);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Asset_label").value),
        ).toBe(true);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Instance_class").value),
        ).toBe(true);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Statement_subject").value),
        ).toBe(true);
        // LITERAL / definition-metadata exo:Class_* properties stay filtered.
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Class_name").value),
        ).toBe(true);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Class_description").value),
        ).toBe(true);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Class_ontology").value),
        ).toBe(true);
        expect(
          isNonRelationPredicate(Namespace.RDFS.term("label").value),
        ).toBe(true);
        // Genuine user-defined relation predicates pass.
        expect(isNonRelationPredicate(RELATES_TO.value)).toBe(false);
        expect(
          isNonRelationPredicate(Namespace.EMS.term("Effort_area").value),
        ).toBe(false);
        // Genuine OBJECT exo:Asset_* relations MUST pass (the inline path
        // surfaces them — dropping them would be an inline/reified asymmetry).
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Asset_relates").value),
        ).toBe(false);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Asset_prototype").value),
        ).toBe(false);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Asset_createdBy").value),
        ).toBe(false);
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Asset_isDefinedBy").value),
        ).toBe(false);
        // ems__Bug `2c7b99a3` — `Class_superClass` is an exo#ObjectProperty (a real
        // class-to-class edge), so a hand-authored reified statement of it MUST
        // pass. Filtering the whole `Class_` prefix made such a statement invisible
        // everywhere: the raw backlink is suppressed as reification plumbing in the
        // expectation that the reified path renders it, and the reified path then
        // dropped it here.
        expect(
          isNonRelationPredicate(Namespace.EXO.term("Class_superClass").value),
        ).toBe(false);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // RFC 93a0b2ee Task 1.3 — integrate reified relations into getAssetRelations:
  // dedup vs inline (inline-wins) + AssetRelation.provenance/statementPath.
  // Drives the FULL getAssetRelations over a REAL InMemoryTripleStore.
  //
  // `@req:7101ecef-ed89-487d-b632-d6bbfb7f0241`  (req-first SDD, RFC 0003).
  //   Revert-verified: deleting the dedup guard (`if (inlineKeys.has(key))
  //   continue`) makes the inline+reified collision case show 2 rows instead of
  //   1 (inline-wins broken) → RED; restored → GREEN.
  // ---------------------------------------------------------------------------
  describe("getAssetRelations reified integration (Task 1.3 — dedup + provenance + collision)", () => {
    const notePathToIRI = (path: string): IRI => new IRI(vaultPathToIRI(path));
    const STATEMENT_SUBJECT = Namespace.EXO.term("Statement_subject");
    const STATEMENT_PREDICATE = Namespace.EXO.term("Statement_predicate");
    const STATEMENT_OBJECT = Namespace.EXO.term("Statement_object");
    const RDF_TYPE = Namespace.RDF.term("type");
    const EXO_STATEMENT_CLASS = Namespace.EXO.term("Statement");
    const RELATES_TO = new IRI(
      "https://exocortex.my/ontology/exo-ims#relatesToConcept",
    );

    const A_PATH =
      "assetspaces/kitelev/exoas-my/my/aaaaaaaa-0000-0000-0000-000000000001.md";
    const A_UID = "aaaaaaaa-0000-0000-0000-000000000001";
    const B_PATH =
      "assetspaces/kitelev/exoas-concept/concept/bbbbbbbb-0000-0000-0000-000000000002.md";
    const B_UID = "bbbbbbbb-0000-0000-0000-000000000002";
    const X_PATH =
      "assetspaces/kitelev/exoas-my/my/xxxxxxxx-0000-0000-0000-000000000009.md";
    const X_UID = "xxxxxxxx-0000-0000-0000-000000000009";
    const S1_PATH =
      "assetspaces/kitelev/exoas-class-relations/class-relations/11111111-0000-0000-0000-000000000011.md";

    async function seedStatement(
      store: InMemoryTripleStore,
      statementPath: string,
      subject: IRI,
      predicate: IRI,
      object: IRI,
    ): Promise<void> {
      const stmt = notePathToIRI(statementPath);
      await store.add(new Triple(stmt, RDF_TYPE, EXO_STATEMENT_CLASS));
      await store.add(new Triple(stmt, STATEMENT_SUBJECT, subject));
      await store.add(new Triple(stmt, STATEMENT_PREDICATE, predicate));
      await store.add(new Triple(stmt, STATEMENT_OBJECT, object));
      await store.add(new Triple(subject, predicate, object));
    }

    /** Register per-path frontmatter + labels on the vault-adapter mock. */
    function registerFiles(
      fm: Record<string, Record<string, unknown>>,
      labels: Record<string, string> = {},
    ): void {
      mockVaultAdapter.getAbstractFileByPath.mockImplementation((p: string) =>
        fm[p] ? createTestTFile(p) : null,
      );
      mockVaultAdapter.getFrontmatter.mockImplementation(
        (f: any) => fm[f?.path] ?? null,
      );
      mockMetadataService.getAssetLabel.mockImplementation(
        (p: string) => labels[p] ?? null,
      );
      MetadataHelpers.isAssetArchived.mockReturnValue(false);
      BlockerHelpers.isEffortBlocked.mockReturnValue(false);
    }

    function makeRenderer(store: InMemoryTripleStore): RelationsRenderer {
      return new RelationsRenderer(
        mockApp,
        mockSettings,
        mockReactRenderer,
        mockBacklinksCacheManager,
        mockMetadataService,
        mockPlugin,
        mockRefresh,
        mockVaultAdapter,
        store,
        () => true,
        notePathToIRI,
      );
    }

    it("surfaces a reified-only relation with provenance + statementPath even with NO inline backlinks", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(store, S1_PATH, notePathToIRI(A_PATH), RELATES_TO, notePathToIRI(B_PATH));
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([]); // no inline
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [B_PATH]: { exo__Asset_uid: B_UID, exo__Asset_label: "Концепт B" },
        },
        { [A_PATH]: "Концепт A", [B_PATH]: "Концепт B" },
      );

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("reified");
      expect(result[0].statementPath).toBe(S1_PATH);
      // outgoing (A is subject) → the displayed related asset is the OBJECT (B).
      expect(result[0].path).toBe(B_PATH);
      expect(result[0].title).toBe("Концепт B");
      // predicate rendered in frontmatter-key form (handles the dash prefix).
      expect(result[0].propertyName).toBe("exo-ims__relatesToConcept");
      expect(result[0].isBodyLink).toBe(false);
    });

    // ems__Bug `2c7b99a3` — a hand-authored `exo__Statement` reifying
    // `exo__Class_superClass` (a mixin edge between two class assets) rendered
    // NOWHERE: the raw `exo__Statement_object` backlink is suppressed as
    // reification plumbing in the expectation that the reified path surfaces the
    // logical edge, and the reified path then discarded it because the whole
    // `Class_` local-name prefix was denylisted as TBox-structural.
    //
    // Mirrors the real vault shape (`8a2136de`: ztlk__Note --superClass--> mm__Resource):
    // BOTH ends are class assets whose `prefix__LocalName` labels the converter emits
    // as SYMBOLIC IRIs (dual-IRI), never as path-form IRIs.
    //
    //   Revert-verified: restoring "Class_" to EXO_NON_RELATION_LOCALNAME_PREFIXES
    //   drops the relation → `toHaveLength(1)` RED; removed → GREEN.
    it("surfaces a reified Class_superClass edge between two symbolic-IRI class assets", async () => {
      const store = new InMemoryTripleStore();
      const CLASS_SUPER_CLASS = Namespace.EXO.term("Class_superClass");
      const ZTLK_NOTE = Namespace.forPrefix("ztlk").term("Note"); // subject class
      const MM_RESOURCE = Namespace.forPrefix("mm").term("Resource"); // object class = open asset
      const RESOURCE_PATH =
        "assetspaces/kitelev/exoas-my/my-mixins/f9bc503f-0000-0000-0000-000000000001.md";
      const RESOURCE_UID = "f9bc503f-0000-0000-0000-000000000001";
      const STMT_PATH =
        "assetspaces/kitelev/exoas-my/my-mixins/8a2136de-0000-0000-0000-000000000002.md";

      await seedStatement(
        store,
        STMT_PATH,
        ZTLK_NOTE,
        CLASS_SUPER_CLASS,
        MM_RESOURCE,
      );
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([]); // plumbing backlink suppressed
      registerFiles(
        {
          [RESOURCE_PATH]: {
            exo__Asset_uid: RESOURCE_UID,
            exo__Asset_label: "mm__Resource",
          },
        },
        { [RESOURCE_PATH]: "mm__Resource" },
      );

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(RESOURCE_PATH),
        {},
      );

      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("reified");
      expect(result[0].statementPath).toBe(STMT_PATH);
      expect(result[0].propertyName).toBe("exo__Class_superClass");
      // incoming (the open asset is the OBJECT) → the related asset is the SUBJECT.
      expect(result[0].title).toBe("ztlk__Note");
    });

    // Deliberate isolation: a REAL `Class_description` statement carries a Literal
    // object and is already dropped by the `objectIsLiteral` guard regardless of the
    // denylist. Seeding an IRI object bypasses that guard so this test is sensitive to
    // EXO_NON_RELATION_CLASS_LOCALNAMES specifically (mutation-verified: removing the
    // set-check turns it RED). It does NOT cover literal-object reification end-to-end.
    it("keeps a reified LITERAL Class_* definition property out of the relations block", async () => {
      const store = new InMemoryTripleStore();
      const CLASS_DESCRIPTION = Namespace.EXO.term("Class_description");
      const MM_RESOURCE = Namespace.forPrefix("mm").term("Resource");
      const RESOURCE_PATH =
        "assetspaces/kitelev/exoas-my/my-mixins/f9bc503f-0000-0000-0000-000000000001.md";
      const STMT_PATH =
        "assetspaces/kitelev/exoas-my/my-mixins/cccccccc-0000-0000-0000-000000000003.md";

      await seedStatement(
        store,
        STMT_PATH,
        Namespace.forPrefix("ztlk").term("Note"),
        CLASS_DESCRIPTION,
        MM_RESOURCE,
      );
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([]);
      registerFiles(
        {
          [RESOURCE_PATH]: {
            exo__Asset_uid: "f9bc503f-0000-0000-0000-000000000001",
            exo__Asset_label: "mm__Resource",
          },
        },
        { [RESOURCE_PATH]: "mm__Resource" },
      );

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(RESOURCE_PATH),
        {},
      );

      expect(result).toEqual([]);
    });

    it("renders an incoming reified relation with the SUBJECT as the related asset", async () => {
      const store = new InMemoryTripleStore();
      // C --relatesTo--> A  (A is the object → incoming)
      await seedStatement(store, S1_PATH, notePathToIRI(B_PATH), RELATES_TO, notePathToIRI(A_PATH));
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([]);
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [B_PATH]: { exo__Asset_uid: B_UID, exo__Asset_label: "Концепт C" },
        },
        { [A_PATH]: "Концепт A", [B_PATH]: "Концепт C" },
      );

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("reified");
      expect(result[0].path).toBe(B_PATH); // incoming → other end is the subject
      expect(result[0].title).toBe("Концепт C");
    });

    // Revert-verify anchor (dedup / inline-wins): an edge present BOTH inline
    // (X --relatesTo--> A backlink) AND reified (a statement of the same edge).
    // It must appear ONCE, as inline. Break the dedup guard → 2 rows (RED).
    it("dedups an edge present both inline and reified, keeping the inline one (inline-wins)", async () => {
      const store = new InMemoryTripleStore();
      // Reified incoming: X --relatesTo--> A.
      await seedStatement(store, S1_PATH, notePathToIRI(X_PATH), RELATES_TO, notePathToIRI(A_PATH));
      // Inline backlink: X references A via the SAME predicate key.
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([X_PATH]);
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [X_PATH]: {
            exo__Asset_uid: X_UID,
            exo__Asset_label: "Заметка X",
            "exo-ims__relatesToConcept": `[[${A_UID}]]`,
          },
        },
        { [A_PATH]: "Концепт A", [X_PATH]: "Заметка X" },
      );
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "exo-ims__relatesToConcept",
      ]);

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      // ONE row — the inline one (reified duplicate dropped, inline-wins).
      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("inline");
      expect(result[0].path).toBe(X_PATH);
      expect(result.filter((r) => r.provenance === "reified")).toHaveLength(0);
    });

    // ems__Bug #3924 — inline+reified dedup for a `Class_superClass` edge whose
    // OTHER endpoint (the statement subject) is a SYMBOLIC-IRI class asset. The
    // existing dedup test above uses a plain-labeled note ("Заметка X"), so the
    // reified subject is a PATH-form IRI and canonicalises to `uid:` fine. Here
    // both ends are `prefix__LocalName` class assets — the converter emits their
    // labels as symbolic IRIs (dual-IRI), so the reified subject is a SYMBOLIC
    // IRI. Before the fix `tokenFor` resolved only the open asset's own symbolic
    // form + path-form IRIs → the OTHER end's symbolic IRI fell through to
    // `iri:<symbolic>`, never matching the inline `uid:` seed → the edge rendered
    // twice. Reachable since PR #3923 let `exo__Class_superClass` through the
    // reified path (both-ends-symbolic case).
    //
    //   Revert-verified: dropping the symbolic→uid `store.match(⊥,Asset_label,…)`
    //   branch in `tokenFor` makes this show 2 rows (RED); restored → GREEN.
    it("dedups an inline+reified Class_superClass edge whose other endpoint is a symbolic-IRI class asset (inline-wins) — #3924", async () => {
      const store = new InMemoryTripleStore();
      const CLASS_SUPER_CLASS = Namespace.EXO.term("Class_superClass");
      const EXO_ASSET_LABEL = Namespace.EXO.term("Asset_label");
      const EXO_ASSET_UID = Namespace.EXO.term("Asset_uid");
      // The OTHER end (statement subject) — a symbolic-IRI class asset.
      const ZTLK_NOTE = Namespace.forPrefix("ztlk").term("Note");
      // The open asset A — also a symbolic-IRI class asset (statement object).
      const MM_RESOURCE = Namespace.forPrefix("mm").term("Resource");
      const RESOURCE_PATH =
        "assetspaces/kitelev/exoas-my/my-mixins/f9bc503f-0000-0000-0000-000000000001.md";
      const RESOURCE_UID = "f9bc503f-0000-0000-0000-000000000001";
      const NOTE_PATH =
        "assetspaces/kitelev/exoas-public/ztlk/dddddddd-0000-0000-0000-000000000004.md";
      const NOTE_UID = "dddddddd-0000-0000-0000-000000000004";
      const STMT_PATH =
        "assetspaces/kitelev/exoas-my/my-mixins/8a2136de-0000-0000-0000-000000000002.md";

      // Reified: ztlk__Note --superClass--> mm__Resource, BOTH ends as SYMBOLIC IRIs.
      await seedStatement(
        store,
        STMT_PATH,
        ZTLK_NOTE,
        CLASS_SUPER_CLASS,
        MM_RESOURCE,
      );
      // Dual-IRI: the class assets' `prefix__LocalName` labels are emitted as
      // SYMBOLIC-IRI `exo:Asset_label` objects (never Literal), so the
      // symbolic→uid reverse lookup must go through these — mirrors
      // NoteToRDFConverter's prefix-label emission.
      await store.add(
        new Triple(notePathToIRI(NOTE_PATH), EXO_ASSET_LABEL, ZTLK_NOTE),
      );
      await store.add(
        new Triple(
          notePathToIRI(NOTE_PATH),
          EXO_ASSET_UID,
          new Literal(NOTE_UID),
        ),
      );
      await store.add(
        new Triple(notePathToIRI(RESOURCE_PATH), EXO_ASSET_LABEL, MM_RESOURCE),
      );

      // Inline: ztlk__Note references mm__Resource via the SAME predicate key.
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([NOTE_PATH]);
      registerFiles(
        {
          [RESOURCE_PATH]: {
            exo__Asset_uid: RESOURCE_UID,
            exo__Asset_label: "mm__Resource",
          },
          [NOTE_PATH]: {
            exo__Asset_uid: NOTE_UID,
            exo__Asset_label: "ztlk__Note",
            exo__Class_superClass: `[[${RESOURCE_UID}]]`,
          },
        },
        { [RESOURCE_PATH]: "mm__Resource", [NOTE_PATH]: "ztlk__Note" },
      );
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "exo__Class_superClass",
      ]);

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(RESOURCE_PATH),
        {},
      );

      // ONE row — inline-wins; the reified duplicate (symbolic-IRI endpoint) is
      // deduped instead of rendering twice.
      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("inline");
      expect(result[0].path).toBe(NOTE_PATH);
      expect(result.filter((r) => r.provenance === "reified")).toHaveLength(0);
    });

    it("does NOT dedup a reified edge that has no inline counterpart (additive)", async () => {
      const store = new InMemoryTripleStore();
      // Inline: X --relatesTo--> A. Reified: A --relatesTo--> B (a DIFFERENT,
      // outgoing edge) → must be additive, not deduped against the inline one.
      await seedStatement(store, S1_PATH, notePathToIRI(A_PATH), RELATES_TO, notePathToIRI(B_PATH));
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([X_PATH]);
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [B_PATH]: { exo__Asset_uid: B_UID, exo__Asset_label: "Концепт B" },
          [X_PATH]: {
            exo__Asset_uid: X_UID,
            exo__Asset_label: "Заметка X",
            "exo-ims__relatesToConcept": `[[${A_UID}]]`,
          },
        },
        { [A_PATH]: "Концепт A", [B_PATH]: "Концепт B", [X_PATH]: "Заметка X" },
      );
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "exo-ims__relatesToConcept",
      ]);

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      expect(result).toHaveLength(2);
      expect(result.filter((r) => r.provenance === "inline")).toHaveLength(1);
      expect(result.filter((r) => r.provenance === "reified")).toHaveLength(1);
    });

    it("skips a literal-object reified statement (a property value, not a relation — RFC R6)", async () => {
      const store = new InMemoryTripleStore();
      const stmt = notePathToIRI(S1_PATH);
      await store.add(new Triple(stmt, RDF_TYPE, EXO_STATEMENT_CLASS));
      await store.add(new Triple(stmt, STATEMENT_SUBJECT, notePathToIRI(A_PATH)));
      await store.add(new Triple(stmt, STATEMENT_PREDICATE, RELATES_TO));
      await store.add(new Triple(stmt, STATEMENT_OBJECT, new Literal("a plain value")));
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([]);
      registerFiles(
        { [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" } },
        { [A_PATH]: "Концепт A" },
      );

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      expect(result).toEqual([]);
    });

    it("tags pre-existing inline relations with provenance:inline", async () => {
      const store = new InMemoryTripleStore(); // empty store → no reified
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([X_PATH]);
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [X_PATH]: { exo__Asset_uid: X_UID, exo__Asset_label: "Заметка X" },
        },
        { [A_PATH]: "Концепт A", [X_PATH]: "Заметка X" },
      );
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "ems__Effort_parent",
      ]);

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("inline");
    });

    // The statement asset that backs a reified edge appears in the asset's
    // backlinks via exo__Statement_subject — pure reification plumbing. It must
    // be SUPPRESSED from the inline list (the logical edge is rendered via the
    // reified path), not double-shown.
    it("suppresses the statement-asset backlink (exo__Statement_* plumbing), rendering only the logical reified edge", async () => {
      const store = new InMemoryTripleStore();
      await seedStatement(store, S1_PATH, notePathToIRI(A_PATH), RELATES_TO, notePathToIRI(B_PATH));
      // The statement asset S1 is a backlink of A (it references A via _subject).
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([S1_PATH]);
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [B_PATH]: { exo__Asset_uid: B_UID, exo__Asset_label: "Концепт B" },
          [S1_PATH]: {
            exo__Asset_uid: "11111111-0000-0000-0000-000000000011",
            "exo__Statement_subject": `[[${A_UID}]]`,
          },
        },
        { [A_PATH]: "Концепт A", [B_PATH]: "Концепт B" },
      );
      MetadataHelpers.findAllReferencingProperties.mockReturnValue([
        "exo__Statement_subject",
      ]);

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      // Exactly one row — the logical reified edge to B, NOT the plumbing
      // backlink to the statement asset S1.
      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("reified");
      expect(result[0].path).toBe(B_PATH);
      expect(result.some((r) => r.path === S1_PATH)).toBe(false);
    });

    it("dedups two distinct statements reifying the SAME logical edge to one row", async () => {
      const store = new InMemoryTripleStore();
      const S2_PATH =
        "assetspaces/kitelev/exoas-shared-private/relations/22222222-0000-0000-0000-000000000022.md";
      // Two statements, same edge A --relatesTo--> B.
      await seedStatement(store, S1_PATH, notePathToIRI(A_PATH), RELATES_TO, notePathToIRI(B_PATH));
      await seedStatement(store, S2_PATH, notePathToIRI(A_PATH), RELATES_TO, notePathToIRI(B_PATH));
      mockBacklinksCacheManager.getBacklinks.mockReturnValue([]);
      registerFiles(
        {
          [A_PATH]: { exo__Asset_uid: A_UID, exo__Asset_label: "Концепт A" },
          [B_PATH]: { exo__Asset_uid: B_UID, exo__Asset_label: "Концепт B" },
        },
        { [A_PATH]: "Концепт A", [B_PATH]: "Концепт B" },
      );

      const result = await makeRenderer(store).getAssetRelations(
        createTestTFile(A_PATH),
        {},
      );

      expect(result).toHaveLength(1);
      expect(result[0].provenance).toBe("reified");
      expect(result[0].path).toBe(B_PATH);
    });
  });

  // RFC 93a0b2ee Task 1.3 — predicateIriToKey direct contract (dash-prefix-safe).
  describe("predicateIriToKey", () => {
    it("converts symbolic ontology predicate IRIs to frontmatter-key form, incl. dash prefixes", () => {
      expect(
        predicateIriToKey("https://exocortex.my/ontology/ems#Effort_area"),
      ).toBe("ems__Effort_area");
      expect(
        predicateIriToKey(
          "https://exocortex.my/ontology/exo-ims#relatesToConcept",
        ),
      ).toBe("exo-ims__relatesToConcept");
    });

    it("passes non-ontology / hash-less IRIs through unchanged", () => {
      // ⛤ req e750782f-907b-4573-99ce-f9a5e3150418: this control used `rdf:type`
      // until predicateIriToKey delegated to the shared inverse — rdf is a
      // REGISTERED vocabulary, so it now reads back as `rdf__type` (axis L1 in
      // skos-w3c-namespace.plugin.test.ts). An UNREGISTERED W3C vocabulary keeps
      // the pass-through contract.
      expect(predicateIriToKey("http://www.w3.org/2003/01/geo/wgs84_pos#lat")).toBe(
        "http://www.w3.org/2003/01/geo/wgs84_pos#lat",
      );
      expect(predicateIriToKey("obsidian://vault/foo.md")).toBe(
        "obsidian://vault/foo.md",
      );
    });
  });
});
