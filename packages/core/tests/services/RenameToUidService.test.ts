import { RenameToUidService } from "../../src/services/RenameToUidService";
import { IVaultAdapter, IFile } from "../../src/interfaces/IVaultAdapter";

describe("RenameToUidService", () => {
  let service: RenameToUidService;
  let mockVault: jest.Mocked<IVaultAdapter>;
  let mockFile: IFile;

  beforeEach(() => {
    mockVault = {
      rename: jest.fn(),
      process: jest.fn().mockResolvedValue(""),
      updateLinks: jest.fn(),
      exists: jest.fn().mockResolvedValue(false),
    } as any;

    mockFile = {
      path: "/folder/old-name.md",
      name: "old-name.md",
      basename: "old-name",
      parent: {
        path: "/folder",
      },
    } as IFile;

    service = new RenameToUidService(mockVault);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("renameToUid", () => {
    it("should rename file to UID and process frontmatter for alias append", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Existing Label",
      };

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.rename).toHaveBeenCalledWith(mockFile, "/folder/asset-123.md");
      // Even with existing label, process is invoked to append old basename to aliases.
      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should throw error when no UID property", async () => {
      const metadata = {
        exo__Asset_label: "Some Label",
      };

      await expect(service.renameToUid(mockFile, metadata)).rejects.toThrow(
        "Asset has no exo__Asset_uid property",
      );

      expect(mockVault.rename).not.toHaveBeenCalled();
      expect(mockVault.process).not.toHaveBeenCalled();
    });

    it("should throw error when file already named with UID", async () => {
      const fileWithUidName: IFile = {
        path: "/folder/asset-123.md",
        name: "asset-123.md",
        basename: "asset-123",
        parent: {
          path: "/folder",
        },
      } as IFile;

      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Label",
      };

      await expect(service.renameToUid(fileWithUidName, metadata)).rejects.toThrow(
        "File is already named according to UID",
      );

      expect(mockVault.rename).not.toHaveBeenCalled();
      expect(mockVault.process).not.toHaveBeenCalled();
    });

    it("T1 refuses BEFORE any write when the uid-named target holds another file (ems__Bug 5b4de3bf, review LOW-1)", async () => {
      mockVault.exists.mockResolvedValue(true);

      await expect(
        service.renameToUid(mockFile, { exo__Asset_uid: "asset-123" }),
      ).rejects.toThrow("Target file already exists: /folder/asset-123.md");

      expect(mockVault.exists).toHaveBeenCalledWith("/folder/asset-123.md");
      expect(mockVault.process).not.toHaveBeenCalled();
      expect(mockVault.updateLinks).not.toHaveBeenCalled();
      expect(mockVault.rename).not.toHaveBeenCalled();
    });

    it("T2 a case-only rename is not a collision: exists() true for the SAME file on a case-insensitive FS still renames", async () => {
      // `ASSET-123.md` → `asset-123.md`: on APFS/NTFS `exists("asset-123.md")`
      // answers true for the file itself.
      const upper: IFile = {
        path: "/folder/ASSET-123.md",
        name: "ASSET-123.md",
        basename: "ASSET-123",
        parent: { path: "/folder" },
      } as IFile;
      mockVault.exists.mockResolvedValue(true);

      await service.renameToUid(upper, { exo__Asset_uid: "asset-123" });

      expect(mockVault.rename).toHaveBeenCalledWith(upper, "/folder/asset-123.md");
    });

    it("should update label when missing", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalledWith(mockFile, expect.any(Function));
      expect(mockVault.rename).toHaveBeenCalledWith(mockFile, "/folder/asset-123.md");
    });

    it("should update label when empty string", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "",
      };

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
      expect(mockVault.rename).toHaveBeenCalled();
    });

    it("should update label when whitespace only", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "   ",
      };

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
      expect(mockVault.rename).toHaveBeenCalled();
    });

    it("should not overwrite label but still append alias when valid label exists", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Valid Label",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\nexo__Asset_label: Valid Label\n---\nContent";
        const result = fn(content);
        // Existing label preserved verbatim — no second `exo__Asset_label:` added.
        const labelMatches = result.match(/^exo__Asset_label\s*:/gm);
        expect(labelMatches?.length).toBe(1);
        expect(result).toContain("exo__Asset_label: Valid Label");
        // Old basename appended to aliases.
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
      expect(mockVault.rename).toHaveBeenCalledWith(mockFile, "/folder/asset-123.md");
    });

    it("should handle file in root folder", async () => {
      const rootFile: IFile = {
        path: "old-name.md",
        name: "old-name.md",
        basename: "old-name",
        parent: null,
      } as any;

      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Label",
      };

      await service.renameToUid(rootFile, metadata);

      expect(mockVault.rename).toHaveBeenCalledWith(rootFile, "asset-123.md");
    });

    it("should handle file with undefined parent path", async () => {
      const fileWithUndefinedParent: IFile = {
        path: "old-name.md",
        name: "old-name.md",
        basename: "old-name",
        parent: {
          path: undefined as any,
        },
      } as any;

      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Label",
      };

      await service.renameToUid(fileWithUndefinedParent, metadata);

      expect(mockVault.rename).toHaveBeenCalledWith(fileWithUndefinedParent, "asset-123.md");
    });

    it("should call process with correct function", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label");
        expect(result).toContain("old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should handle content without frontmatter when updating label", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "Content without frontmatter.";
        const result = fn(content);
        expect(result).toBe(content);
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });
  });

  describe("archived asset handling", () => {
    it("should NOT add alias for archived asset (exo__Asset_isArchived: true)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: true,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).not.toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
      expect(mockVault.rename).toHaveBeenCalled();
    });

    it("should NOT add alias for archived asset (archived: true)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        archived: true,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).not.toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should support multi-format archived values (string 'true')", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: "true",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        // req 960d7a3f: the shared reader (MetadataHelpers.isAssetArchived)
        // treats "true" as archived, so no alias is added — the previous
        // inline check accepted only the boolean `true` (an inconsistency
        // with core/plugin, now removed by delegation).
        expect(result).not.toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should support multi-format archived values (string 'yes')", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        archived: "yes",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).not.toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should support multi-format archived values (number 1)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: 1,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        // req 960d7a3f: shared reader — `1` is archived, no alias added.
        expect(result).not.toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should NOT add alias when both archived properties are true", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: true,
        archived: true,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).not.toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("SHOULD add alias for non-archived asset (backward compatibility)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: false,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("SHOULD add alias when no archived property (backward compatibility)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("SHOULD add alias when archived: false (backward compatibility)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        archived: false,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("SHOULD add alias when archived: null (backward compatibility)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        archived: null,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        expect(result).toContain("aliases:");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should handle archived asset with existing label (no frontmatter modification)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Existing Label",
        exo__Asset_isArchived: true,
      };

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).not.toHaveBeenCalled();
      expect(mockVault.rename).toHaveBeenCalledWith(mockFile, "/folder/asset-123.md");
    });
  });

  describe("updateLinks integration", () => {
    it("should call updateLinks before rename", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Existing Label",
      };

      const callOrder: string[] = [];
      mockVault.updateLinks.mockImplementation(async () => {
        callOrder.push("updateLinks");
      });
      mockVault.rename.mockImplementation(async () => {
        callOrder.push("rename");
      });

      await service.renameToUid(mockFile, metadata);

      expect(callOrder).toEqual(["updateLinks", "rename"]);
    });

    it("should call updateLinks with correct parameters", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Existing Label",
      };

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.updateLinks).toHaveBeenCalledWith(
        "/folder/old-name.md",
        "/folder/asset-123.md",
        "old-name"
      );
      expect(mockVault.rename).toHaveBeenCalledWith(mockFile, "/folder/asset-123.md");
    });

    it("should call updateLinks when label is updated", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      const callOrder: string[] = [];
      mockVault.process.mockImplementation(async () => {
        callOrder.push("process");
        return "";
      });
      mockVault.updateLinks.mockImplementation(async () => {
        callOrder.push("updateLinks");
      });
      mockVault.rename.mockImplementation(async () => {
        callOrder.push("rename");
      });

      await service.renameToUid(mockFile, metadata);

      expect(callOrder).toEqual(["process", "updateLinks", "rename"]);
      expect(mockVault.updateLinks).toHaveBeenCalledWith(
        "/folder/old-name.md",
        "/folder/asset-123.md",
        "old-name"
      );
    });

    it("should handle updateLinks for file in root folder", async () => {
      const rootFile: IFile = {
        path: "old-name.md",
        name: "old-name.md",
        basename: "old-name",
        parent: null,
      } as any;

      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_label: "Label",
      };

      await service.renameToUid(rootFile, metadata);

      expect(mockVault.updateLinks).toHaveBeenCalledWith(
        "old-name.md",
        "asset-123.md",
        "old-name"
      );
      expect(mockVault.rename).toHaveBeenCalledWith(rootFile, "asset-123.md");
    });

    it("should not call updateLinks if rename validation fails", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      const fileWithUidName: IFile = {
        path: "/folder/asset-123.md",
        name: "asset-123.md",
        basename: "asset-123",
        parent: {
          path: "/folder",
        },
      } as IFile;

      await expect(service.renameToUid(fileWithUidName, metadata)).rejects.toThrow();

      expect(mockVault.updateLinks).not.toHaveBeenCalled();
      expect(mockVault.rename).not.toHaveBeenCalled();
    });
  });

  describe("empty aliases handling (Issue #1347)", () => {
    it("should NOT create duplicate aliases when empty aliases: [] exists", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases: []\n---\nContent";
        const result = fn(content);
        // Should NOT have duplicate aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should NOT create duplicate aliases when empty 'aliases:' exists (no value)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases:\n---\nContent";
        const result = fn(content);
        // Should NOT have duplicate aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should NOT create duplicate aliases when 'aliases: null' exists", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases: null\n---\nContent";
        const result = fn(content);
        // Should NOT have duplicate aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should NOT create duplicate aliases when 'aliases: ~' exists (YAML null)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases: ~\n---\nContent";
        const result = fn(content);
        // Should NOT have duplicate aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should add alias correctly when NO aliases property exists", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\n---\nContent";
        const result = fn(content);
        // Should have exactly one aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        expect(result).toContain("aliases:");
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should produce valid YAML when replacing empty aliases", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content =
          "---\nexo__Instance_class: ims__Concept\naliases: []\n---\nContent";
        const result = fn(content);
        // Result should be valid YAML - no duplicate keys
        expect(result).toMatch(/^---\n[\s\S]+\n---/);
        // Count aliases occurrences
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should NOT add aliases for archived assets even with empty aliases", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: true,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases: []\n---\nContent";
        const result = fn(content);
        // For archived assets, no aliases should be added
        // The existing empty aliases should remain as is
        expect(result).toContain("exo__Asset_label: old-name");
        expect(result).toContain("aliases: []");
        // aliases should only appear once (the original empty one)
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should handle empty aliases with extra whitespace", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases:   [  ]\n---\nContent";
        const result = fn(content);
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });
  });

  describe("existing non-empty aliases handling (Issue #2180)", () => {
    it("should append to existing aliases array without breaking YAML structure", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases:\n  - old-alias-1\n  - old-alias-2\n---\nContent";
        const result = fn(content);
        // Should have exactly one aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        // Should preserve existing aliases
        expect(result).toContain("- old-alias-1");
        expect(result).toContain("- old-alias-2");
        // Should append new alias
        expect(result).toContain("- old-name");
        // YAML should remain valid
        expect(result).toMatch(/^---\n[\s\S]+\n---/);
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should append to existing aliases in inline array format", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases: [existing-alias]\n---\nContent";
        const result = fn(content);
        // Should have exactly one aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        // Should contain both old and new aliases
        expect(result).toMatch(/existing-alias/);
        expect(result).toContain("old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should NOT add duplicate alias if old filename already in aliases", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases:\n  - old-name\n  - other-alias\n---\nContent";
        const result = fn(content);
        // Should have exactly one aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        // Should NOT have duplicate old-name
        const oldNameMatches = result.match(/- old-name/g);
        expect(oldNameMatches?.length).toBe(1);
        expect(result).toContain("- other-alias");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should handle existing aliases with complex YAML formatting", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\nexo__Instance_class: ims__Concept\naliases:\n  - \"quoted alias\"\n  - alias with spaces\notherProp: value\n---\nContent";
        const result = fn(content);
        // Should have exactly one aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        // Should preserve existing aliases
        expect(result).toMatch(/quoted alias/);
        expect(result).toContain("alias with spaces");
        // Should append new alias
        expect(result).toContain("- old-name");
        // Should preserve other properties
        expect(result).toContain("exo__Instance_class: ims__Concept");
        expect(result).toContain("otherProp: value");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should preserve existing aliases for archived assets (no modification)", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
        exo__Asset_isArchived: true,
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases:\n  - existing-alias\n---\nContent";
        const result = fn(content);
        // For archived assets, aliases should NOT be modified
        expect(result).toContain("aliases:");
        expect(result).toContain("- existing-alias");
        // Should NOT add the old filename
        expect(result).not.toMatch(/- old-name$/m);
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });

    it("should handle single existing alias in list format", async () => {
      const metadata = {
        exo__Asset_uid: "asset-123",
      };

      mockVault.process.mockImplementation(async (file, fn) => {
        const content = "---\ntitle: Test\naliases:\n  - single-alias\n---\nContent";
        const result = fn(content);
        // Should have exactly one aliases property
        const aliasesMatches = result.match(/^aliases\s*:/gm);
        expect(aliasesMatches?.length).toBe(1);
        // Should preserve existing alias
        expect(result).toContain("- single-alias");
        // Should append new alias
        expect(result).toContain("- old-name");
        return result;
      });

      await service.renameToUid(mockFile, metadata);

      expect(mockVault.process).toHaveBeenCalled();
    });
  });
});
