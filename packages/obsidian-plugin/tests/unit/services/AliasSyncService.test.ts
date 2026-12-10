import { AliasSyncService } from "../../../src/application/services/AliasSyncService";
import { TFile } from "obsidian";
import { createMockTFile, createMockApp } from "../helpers/testHelpers";

describe("AliasSyncService", () => {
  let service: AliasSyncService;
  let mockApp: any;
  let mockFile: TFile;

  beforeEach(() => {
    jest.clearAllMocks();

    mockApp = createMockApp();
    mockApp.fileManager = {
      processFrontMatter: jest.fn(),
    };

    service = new AliasSyncService(
      mockApp.metadataCache,
      mockApp
    );

    mockFile = createMockTFile("test.md");
  });

  describe("initialization", () => {
    it("should create AliasSyncService instance", () => {
      expect(service).toBeDefined();
    });

    it("should be an instance of AliasSyncService", () => {
      expect(service).toBeInstanceOf(AliasSyncService);
    });
  });

  describe("syncAliases", () => {
    describe("Scenario 1: Single alias matching label", () => {
      it("should replace matching alias with new label", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: oldLabel,
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter = {
              exo__Asset_label: newLabel,
              aliases: oldLabel,
            };
            fn(frontmatter);
            expect(frontmatter.aliases).toBe(newLabel);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).toHaveBeenCalled();
      });

      it("should handle single alias in array format", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: [oldLabel],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter = {
              exo__Asset_label: newLabel,
              aliases: [oldLabel],
            };
            fn(frontmatter);
            expect(frontmatter.aliases).toBe(newLabel);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).toHaveBeenCalled();
      });
    });

    describe("Scenario 2: Multiple aliases, one matching label", () => {
      it("should replace only matching alias", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: ["First Alias", oldLabel, "Third Alias"],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter = {
              exo__Asset_label: newLabel,
              aliases: ["First Alias", oldLabel, "Third Alias"],
            };
            fn(frontmatter);
            expect(frontmatter.aliases).toEqual([
              "First Alias",
              newLabel,
              "Third Alias",
            ]);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).toHaveBeenCalled();
      });

      it("should preserve other aliases unchanged", async () => {
        const oldLabel = "Project Alpha";
        const newLabel = "Project Beta";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: ["Alpha", "Project Alpha", "PA"],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter = {
              exo__Asset_label: newLabel,
              aliases: ["Alpha", "Project Alpha", "PA"],
            };
            fn(frontmatter);
            expect(frontmatter.aliases).toEqual([
              "Alpha",
              newLabel,
              "PA",
            ]);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).toHaveBeenCalled();
      });
    });

    describe("Scenario 3: Aliases present but none match label", () => {
      it("should not modify aliases when no match", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: ["Different", "Aliases", "Here"],
          },
        });

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("should not modify single string alias when no match", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: "Different Alias",
          },
        });

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });
    });

    describe("Edge Cases", () => {
      it("should not modify aliases when oldLabel is null", async () => {
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: newLabel,
            aliases: ["Some", "Aliases"],
          },
        });

        await service.syncAliases(mockFile, null, newLabel);

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("should not process when frontmatter is missing", async () => {
        mockApp.metadataCache.getFileCache.mockReturnValue(null);

        await service.syncAliases(mockFile, "Old", "New");

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("should not process when file cache is missing", async () => {
        mockApp.metadataCache.getFileCache.mockReturnValue({});

        await service.syncAliases(mockFile, "Old", "New");

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("should handle empty aliases array", async () => {
        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: "Label",
            aliases: [],
          },
        });

        await service.syncAliases(mockFile, "Old", "New");

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("should handle aliases field being undefined", async () => {
        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: "Label",
          },
        });

        await service.syncAliases(mockFile, "Old", "New");

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("should handle aliases field being null", async () => {
        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: "Label",
            aliases: null,
          },
        });

        await service.syncAliases(mockFile, "Old", "New");

        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      // ems__Bug b281662b: non-strings are no longer filtered out of the
      // written list — they keep their slot and type (was: dropped).
      it("should handle mixed type aliases (non-strings kept in place)", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: ["First", oldLabel, 123, null, "Last"],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter = {
              exo__Asset_label: newLabel,
              aliases: ["First", oldLabel, 123, null, "Last"],
            };
            fn(frontmatter);
            expect(frontmatter.aliases).toEqual([
              "First",
              newLabel,
              123,
              null,
              "Last",
            ]);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).toHaveBeenCalled();
      });

      it("should handle case-sensitive matching", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: ["old label", "OLD LABEL", "Old Label"],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter = {
              exo__Asset_label: newLabel,
              aliases: ["old label", "OLD LABEL", "Old Label"],
            };
            fn(frontmatter);
            expect(frontmatter.aliases).toEqual([
              "old label",
              "OLD LABEL",
              newLabel,
            ]);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(mockApp.fileManager.processFrontMatter).toHaveBeenCalled();
      });
    });

    // ems__Bug c3b93f15 (2026-11-02, vault-my): the bot renamed an asset and
    // kept the old name as an alias; ExoSync pull wrote that version while
    // Obsidian had the previous label cached, and the label-change handler
    // turned `[old, new]` into `[new, new]`. Axis ids S1-S16 are the
    // mutant-driver keys (AliasSyncService.c3b93f15.spec.json).
    describe("ems__Bug c3b93f15: new label already among aliases", () => {
      const OLD = "Черновик — старое имя";
      const NEW = "Новое имя, с запятой";

      const runSync = async (
        aliases: unknown,
        oldLabel: string,
        newLabel: string,
      ): Promise<unknown> => {
        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: { exo__Asset_label: newLabel, aliases },
        });
        let written: unknown = "<not written>";
        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (_file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter: any = { exo__Asset_label: newLabel, aliases };
            fn(frontmatter);
            written = frontmatter.aliases;
          },
        );
        await service.syncAliases(mockFile, oldLabel, newLabel);
        return written;
      };

      it("S1 keeps [old, new] untouched — the 02.11 incident shape", async () => {
        const written = await runSync([OLD, NEW], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("S2 keeps [new, old] untouched — order does not matter", async () => {
        const written = await runSync([NEW, OLD], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("S3 keeps a third alias and the old one when new is already present", async () => {
        const written = await runSync(["Alpha", OLD, NEW], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("S4 still replaces the old label when the new one is absent", async () => {
        const written = await runSync([OLD], OLD, NEW);
        expect(written).toBe(NEW);
      });

      it("S5 still replaces inside a longer list when the new one is absent", async () => {
        const written = await runSync(["Alpha", OLD], OLD, NEW);
        expect(written).toEqual(["Alpha", NEW]);
      });

      it("S6 presence check is case-sensitive, like the old-label match", async () => {
        const written = await runSync(
          ["new label", "Old Label"],
          "Old Label",
          "New Label",
        );
        expect(written).toEqual(["new label", "New Label"]);
      });

      it("S7 never writes a duplicate alias", async () => {
        const written = await runSync([OLD, NEW], OLD, NEW);
        const list = Array.isArray(written) ? written : [written];
        expect(new Set(list).size).toBe(list.length);
      });

      it("S8 presence check is an exact match, not a substring", async () => {
        const longer = `${NEW} (черновик)`;
        const written = await runSync(["Alpha", OLD, longer], OLD, NEW);
        expect(written).toEqual(["Alpha", NEW, longer]);
      });

      it("S9 presence check does not trim aliases", async () => {
        const padded = ` ${NEW}`;
        const written = await runSync([OLD, padded], OLD, NEW);
        expect(written).toEqual([NEW, padded]);
      });

      it("S10 presence check does not normalise Unicode (NFKC)", async () => {
        // U+FF0C FULLWIDTH COMMA folds to "," under NFKC.
        const fullwidth = NEW.replace(",", "\uFF0C");
        const written = await runSync([OLD, fullwidth], OLD, NEW);
        expect(written).toEqual([NEW, fullwidth]);
      });

      it("S11 leaves duplicates that were already there untouched", async () => {
        const written = await runSync([NEW, NEW], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      // Exact match is pinned by a SAMPLE of near-miss forms (S8-S10,
      // S12, S14-S16), not exhaustively: none of them counts as the new label.
      const nearMiss = async (variant: string): Promise<void> => {
        expect(variant).not.toBe(NEW);
        const written = await runSync([OLD, variant], OLD, NEW);
        expect(written).toEqual([NEW, variant]);
      };

      it("S12 a trailing-space alias does not count as the new label", async () => {
        await nearMiss(`${NEW} `);
      });

      it("S14 the NFD form does not count as the new label", async () => {
        await nearMiss(NEW.normalize("NFD"));
      });

      it("S15 a double-inner-space alias does not count as the new label", async () => {
        await nearMiss(NEW.replace(" ", "  "));
      });

      it("S16 a quoted alias does not count as the new label", async () => {
        await nearMiss(`"${NEW}"`);
      });

      it("S13 [old, new, new] is left untouched", async () => {
        const written = await runSync([OLD, NEW, NEW], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });
    });

    // ems__Bug b281662b (2026-12-10): on a label change the service wrote
    // the string-filtered list back, silently dropping every non-string
    // alias (number, date, boolean, null). Axis ids N1-N10 are the
    // mutant-driver keys (AliasSyncService.b281662b.spec.json).
    describe("ems__Bug b281662b: non-string aliases survive a label change", () => {
      const OLD = "Старое имя";
      const NEW = "Новое имя";

      const runSync = async (
        aliases: unknown,
        oldLabel: string,
        newLabel: string,
      ): Promise<unknown> => {
        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: { exo__Asset_label: newLabel, aliases },
        });
        let written: unknown = "<not written>";
        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (_file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter: any = { exo__Asset_label: newLabel, aliases };
            fn(frontmatter);
            written = frontmatter.aliases;
          },
        );
        await service.syncAliases(mockFile, oldLabel, newLabel);
        return written;
      };

      it("N1 keeps a number alias, as a number — the review probe [A, 5]", async () => {
        const written = await runSync([OLD, 5], OLD, NEW);
        expect(written).toEqual([NEW, 5]);
        expect(typeof (written as unknown[])[1]).toBe("number");
      });

      it("N2 keeps a date alias, the same Date object", async () => {
        const date = new Date("2026-12-10T00:00:00Z");
        const written = (await runSync([OLD, date], OLD, NEW)) as unknown[];
        expect(written).toHaveLength(2);
        expect(written[0]).toBe(NEW);
        expect(written[1]).toBe(date);
      });

      it("N3 keeps a boolean alias before the renamed one", async () => {
        const written = await runSync([true, OLD], OLD, NEW);
        expect(written).toEqual([true, NEW]);
        expect(typeof (written as unknown[])[0]).toBe("boolean");
      });

      it("N4 keeps every non-string slot of a mixed list in place", async () => {
        const date = new Date("2020-01-01T00:00:00Z");
        const written = (await runSync(
          ["Alpha", 5, OLD, false, date, null, "Omega"],
          OLD,
          NEW,
        )) as unknown[];
        expect(written).toEqual(["Alpha", 5, NEW, false, date, null, "Omega"]);
        expect(written[4]).toBe(date);
      });

      it("N5 replaces only the first old label; later strings keep their slots", async () => {
        const written = await runSync([5, OLD, 7, OLD], OLD, NEW);
        expect(written).toEqual([5, NEW, 7, OLD]);
      });

      it("N6 new label already present: nothing is written (c3b93f15 guard)", async () => {
        const written = await runSync([OLD, 5, NEW], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("N7 only non-strings, no old label: nothing is written", async () => {
        const written = await runSync([5, true, null], OLD, NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });

      it("N8 the number 5 does not count as the new label \"5\"", async () => {
        const written = await runSync([OLD, 5], OLD, "5");
        expect(written).toEqual(["5", 5]);
        expect(typeof (written as unknown[])[1]).toBe("number");
      });

      it("N10 a lone scalar alias is still renamed to a scalar", async () => {
        const written = await runSync(OLD, OLD, NEW);
        expect(written).toBe(NEW);
      });

      it("N9 the number 5 does not count as the old label \"5\"", async () => {
        const written = await runSync([5, "Alpha"], "5", NEW);
        expect(written).toBe("<not written>");
        expect(mockApp.fileManager.processFrontMatter).not.toHaveBeenCalled();
      });
    });

    describe("Format Preservation", () => {
      it("should convert single-element array to string", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: [oldLabel],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter: any = {
              exo__Asset_label: newLabel,
              aliases: [oldLabel],
            };
            fn(frontmatter);
            expect(typeof frontmatter.aliases).toBe("string");
            expect(frontmatter.aliases).toBe(newLabel);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);
      });

      it("should preserve array format for multiple aliases", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: ["First", oldLabel],
          },
        });

        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter: any = {
              exo__Asset_label: newLabel,
              aliases: ["First", oldLabel],
            };
            fn(frontmatter);
            expect(Array.isArray(frontmatter.aliases)).toBe(true);
            expect(frontmatter.aliases).toEqual(["First", newLabel]);
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);
      });

      it("should handle single-element array to string conversion properly", async () => {
        const oldLabel = "Old Label";
        const newLabel = "New Label";

        mockApp.metadataCache.getFileCache.mockReturnValue({
          frontmatter: {
            exo__Asset_label: oldLabel,
            aliases: [oldLabel],
          },
        });

        let capturedAliases: any;
        mockApp.fileManager.processFrontMatter.mockImplementation(
          async (file: TFile, fn: (frontmatter: any) => void) => {
            const frontmatter: any = {
              exo__Asset_label: newLabel,
              aliases: [oldLabel],
            };
            fn(frontmatter);
            capturedAliases = frontmatter.aliases;
          }
        );

        await service.syncAliases(mockFile, oldLabel, newLabel);

        expect(capturedAliases).toBe(newLabel);
        expect(typeof capturedAliases).toBe("string");
      });
    });
  });
});
