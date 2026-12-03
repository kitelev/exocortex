import "reflect-metadata";
import { NoteToRDFConverter, isPosixBracketExpression } from "../../../src/services/NoteToRDFConverter";
import { IVaultAdapter, IFile, IFrontmatter } from "../../../src/interfaces/IVaultAdapter";
import type { ILogger } from "../../../src/interfaces/ILogger";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { BlankNode } from "../../../src/domain/models/rdf/BlankNode";
import { Namespace } from "../../../src/domain/models/rdf/Namespace";
import { Exo003MetadataType } from "../../../src/domain/models/exo003";

function createMockLogger(): jest.Mocked<ILogger> {
  return {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
}

describe("NoteToRDFConverter", () => {
  let converter: NoteToRDFConverter;
  let mockVault: jest.Mocked<IVaultAdapter>;

  beforeEach(() => {
    mockVault = {
      getFrontmatter: jest.fn(),
      getAllFiles: jest.fn(),
      read: jest.fn(),
      create: jest.fn(),
      modify: jest.fn(),
      delete: jest.fn(),
      exists: jest.fn(),
      getAbstractFileByPath: jest.fn(),
      updateFrontmatter: jest.fn(),
      rename: jest.fn(),
      createFolder: jest.fn(),
      getFirstLinkpathDest: jest.fn(),
      process: jest.fn(),
      updateLinks: jest.fn(),
      getDefaultNewFileParent: jest.fn(),
    } as jest.Mocked<IVaultAdapter>;

    converter = new NoteToRDFConverter(mockVault);
  });

  describe("convertNote", () => {
    it("should convert frontmatter properties to RDF triples", async () => {
      const file: IFile = {
        path: "test-note.md",
        basename: "test-note",
        name: "test-note.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "Test Task",
        exo__Instance_class: ["[[ems__Task]]"],
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      expect(triples.length).toBeGreaterThan(0);
      expect(mockVault.getFrontmatter).toHaveBeenCalledWith(file);
    });

    it("should return empty array if frontmatter is null", async () => {
      const file: IFile = {
        path: "test-note.md",
        basename: "test-note",
        name: "test-note.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(null);

      const triples = await converter.convertNote(file);

      expect(triples).toEqual([]);
    });

    it("should create obsidian:// IRI for note subject", async () => {
      const file: IFile = {
        path: "path/to/My Task.md",
        basename: "My Task",
        name: "My Task.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "Test",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const subject = triples[0].subject;
      expect(subject).toBeInstanceOf(IRI);
      expect((subject as IRI).value).toContain("obsidian://vault/");
    });

    it("should convert exo__ properties to RDF triples", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "My Label",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const labelTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_label")
      );

      expect(labelTriple).toBeDefined();
      expect((labelTriple!.object as Literal).value).toBe("My Label");
    });

    it("should also emit rdfs:label when exo__Asset_label is present (Issue #2807)", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "ems__Task",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const rdfsLabelIri = Namespace.RDFS.term("label").value;
      const rdfsLabelTriples = triples.filter(
        (t) => (t.predicate as IRI).value === rdfsLabelIri
      );

      expect(rdfsLabelTriples).toHaveLength(1);
      expect((rdfsLabelTriples[0].object as Literal).value).toBe("ems__Task");
    });

    it("should emit rdfs:label for each array value in exo__Asset_label (defensive)", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: ["Primary", "Alt"],
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const rdfsLabelIri = Namespace.RDFS.term("label").value;
      const values = triples
        .filter((t) => (t.predicate as IRI).value === rdfsLabelIri)
        .map((t) => (t.object as Literal).value);

      expect(values).toEqual(["Primary", "Alt"]);
    });

    it("should convert ems__ properties to RDF triples", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        ems__Effort_status: "ToDo",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const statusTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_status")
      );

      expect(statusTriple).toBeDefined();
      expect((statusTriple!.object as Literal).value).toBe("ToDo");
    });

    it("should convert pmbok__ properties to RDF triples with pmbok namespace IRI", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        pmbok__ProjectStatusRecord_reportDate: "2026-04-25T02:32:28+0500",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const reportDateTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("ProjectStatusRecord_reportDate")
      );

      expect(reportDateTriple).toBeDefined();
      expect((reportDateTriple!.predicate as IRI).value).toBe(
        "https://exocortex.my/ontology/pmbok#ProjectStatusRecord_reportDate"
      );
      expect((reportDateTriple!.object as Literal).value).toBe(
        "2026-04-25T02:32:28+0500"
      );
    });

    it("should convert wikilinks to IRI references", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        ems__Effort_area: "[[Development]]",
      };

      const targetFile: IFile = {
        path: "Development.md",
        basename: "Development",
        name: "Development.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

      const triples = await converter.convertNote(file);

      const areaTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_area")
      );

      expect(areaTriple).toBeDefined();
      expect(areaTriple!.object).toBeInstanceOf(IRI);
      expect((areaTriple!.object as IRI).value).toContain("obsidian://vault/Development.md");
    });

    it("should handle array values by creating multiple triples", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Instance_class: ["ems__Task", "ems__Effort"],
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const classTriples = triples.filter((t) =>
        (t.predicate as IRI).value.includes("Instance_class")
      );

      expect(classTriples.length).toBe(2);
    });

    it("should convert Asset class to rdf:type triple", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Instance_class: ["[[ems__Task]]"],
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const typeTriple = triples.find((t) =>
        (t.predicate as IRI).value === Namespace.RDF.term("type").value
      );

      expect(typeTriple).toBeDefined();
      expect((typeTriple!.object as IRI).value).toContain("Task");
    });

    it("should resolve pmbok__ class wikilinks to pmbok namespace IRI", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Instance_class: ["[[pmbok__OverallStatusOnTrack]]"],
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const typeTriple = triples.find((t) =>
        (t.predicate as IRI).value === Namespace.RDF.term("type").value
      );

      expect(typeTriple).toBeDefined();
      expect((typeTriple!.object as IRI).value).toBe(
        "https://exocortex.my/ontology/pmbok#OverallStatusOnTrack"
      );
    });

    it("should handle archived notes with exo__Asset_isArchived", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_isArchived: true,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const archivedTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_isArchived")
      );

      expect(archivedTriple).toBeDefined();
      expect((archivedTriple!.object as Literal).value).toBe("true");
    });

    // Issue #3043 Phase 1: unprefixed frontmatter whitelist
    describe("unprefixed frontmatter whitelist (Issue #3043 Phase 1)", () => {
      it.each([
        ["archived", "exo__Asset_archived"],
        ["draft", "exo__Asset_draft"],
        ["pinned", "exo__Asset_pinned"],
      ])("indexes unprefixed %s as %s", async (key, expectedPredicate) => {
        const file: IFile = {
          path: "test.md",
          basename: "test",
          name: "test.md",
          parent: null,
        };
        const frontmatter: IFrontmatter = { [key]: true };
        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const match = triples.find((t) =>
          (t.predicate as IRI).value.endsWith(expectedPredicate.replace("__", "#"))
            || (t.predicate as IRI).value.endsWith(`/${expectedPredicate.split("__")[1]}`)
        );
        expect(match).toBeDefined();
        expect((match!.object as Literal).value).toBe("true");
      });

      it("does not index non-whitelisted unprefixed keys", async () => {
        const file: IFile = {
          path: "test.md",
          basename: "test",
          name: "test.md",
          parent: null,
        };
        const frontmatter: IFrontmatter = { color: "blue", priority: 5 };
        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const leaked = triples.find((t) => {
          const p = (t.predicate as IRI).value;
          return p.includes("Asset_color") || p.includes("Asset_priority");
        });
        expect(leaked).toBeUndefined();
      });

      // RFC 1b1c21b2: aliases emitted as exo:Asset_aliases so SPARQL can query
      // them (e.g. the homoiconic Copy-Label precondition: label ∉ aliases).
      const aliasFile: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };
      const aliasTriplesOf = (triples: Triple[]): Triple[] =>
        triples.filter((t) =>
          (t.predicate as IRI).value.endsWith("exo#Asset_aliases"),
        );

      it("emits exo:Asset_aliases triples for each alias (multi-value, verbatim)", async () => {
        mockVault.getFrontmatter.mockReturnValue({
          aliases: ["First Alias", "Second Alias"],
        });

        const triples = await converter.convertNote(aliasFile);

        const aliasTriples = aliasTriplesOf(triples);
        expect(aliasTriples).toHaveLength(2);
        expect(
          aliasTriples.map((t) => (t.object as Literal).value).sort(),
        ).toEqual(["First Alias", "Second Alias"]);
      });

      it("emits an alias byte-identical to the label (Copy-Label precondition round-trip)", async () => {
        mockVault.getFrontmatter.mockReturnValue({
          exo__Asset_label: "My Label",
          aliases: ["My Label"],
        });

        const triples = await converter.convertNote(aliasFile);

        const labelTriple = triples.find((t) =>
          (t.predicate as IRI).value.endsWith("exo#Asset_label"),
        );
        const aliasTriple = aliasTriplesOf(triples)[0];
        expect((labelTriple!.object as Literal).value).toBe("My Label");
        expect((aliasTriple!.object as Literal).value).toBe("My Label");
      });

      it("skips empty-string aliases without throwing (new Literal('') guard)", async () => {
        mockVault.getFrontmatter.mockReturnValue({ aliases: ["", "   ", "Valid"] });

        const triples = await converter.convertNote(aliasFile);

        const aliasTriples = aliasTriplesOf(triples);
        expect(aliasTriples).toHaveLength(1);
        expect((aliasTriples[0].object as Literal).value).toBe("Valid");
      });

      it("skips null/undefined aliases without emitting a 'null' literal", async () => {
        mockVault.getFrontmatter.mockReturnValue({
          aliases: [null, "Valid", undefined],
        });

        const triples = await converter.convertNote(aliasFile);

        const aliasTriples = aliasTriplesOf(triples);
        expect(aliasTriples).toHaveLength(1);
        expect((aliasTriples[0].object as Literal).value).toBe("Valid");
      });

      it("emits a numeric alias as a sane literal without throwing", async () => {
        // aliases are normally strings; a stray number must not crash the
        // converter (it falls through the null/blank guard to valueToRDFObject).
        mockVault.getFrontmatter.mockReturnValue({ aliases: [42] });

        const triples = await converter.convertNote(aliasFile);

        const aliasTriples = aliasTriplesOf(triples);
        expect(aliasTriples).toHaveLength(1);
        expect((aliasTriples[0].object as Literal).value).toBe("42");
      });
    });

    // Issue #666: Add Asset_filename predicate for all assets
    describe("Asset_filename predicate (Issue #666)", () => {
      it("should add Asset_filename triple with file basename (without .md)", async () => {
        const file: IFile = {
          path: "03 Knowledge/ems/ems__Meeting.md",
          basename: "ems__Meeting",
          name: "ems__Meeting.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          exo__Asset_label: "Meeting",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const fileNameTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Asset_filename")
        );

        expect(fileNameTriple).toBeDefined();
        expect(fileNameTriple!.predicate).toBeInstanceOf(IRI);
        expect((fileNameTriple!.predicate as IRI).value).toBe(
          Namespace.EXO.term("Asset_filename").value
        );
        expect(fileNameTriple!.object).toBeInstanceOf(Literal);
        expect((fileNameTriple!.object as Literal).value).toBe("ems__Meeting");
      });

      it("should add Asset_filename for files with spaces in path", async () => {
        const file: IFile = {
          path: "My Folder/My Task.md",
          basename: "My Task",
          name: "My Task.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const fileNameTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Asset_filename")
        );

        expect(fileNameTriple).toBeDefined();
        expect((fileNameTriple!.object as Literal).value).toBe("My Task");
      });

      it("should use correct subject IRI for Asset_filename triple", async () => {
        const file: IFile = {
          path: "03 Knowledge/ems/ems__Task.md",
          basename: "ems__Task",
          name: "ems__Task.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          exo__Asset_label: "Task",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const fileNameTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Asset_filename")
        );

        expect(fileNameTriple).toBeDefined();
        expect(fileNameTriple!.subject).toBeInstanceOf(IRI);
        expect((fileNameTriple!.subject as IRI).value).toBe(
          "obsidian://vault/03%20Knowledge/ems/ems__Task.md"
        );
      });

      it("should add Asset_filename even if no other exo/ems properties exist", async () => {
        const file: IFile = {
          path: "Notes/My Note.md",
          basename: "My Note",
          name: "My Note.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          tags: ["tag1", "tag2"],
          customProperty: "value",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // Should only have Asset_filename triple (no exo/ems properties)
        expect(triples.length).toBe(1);
        expect((triples[0].predicate as IRI).value).toContain("Asset_filename");
        expect((triples[0].object as Literal).value).toBe("My Note");
      });
    });

    it("should skip non-exo and non-ems properties", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        someOtherProperty: "value",
        tags: ["tag1", "tag2"],
        exo__Asset_label: "Test",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const nonExoEmsTriples = triples.filter((t) => {
        const pred = (t.predicate as IRI).value;
        // exocortex.my predicates are allowed; rdfs:label is emitted as a
        // companion to exo__Asset_label (Issue #2807) and is also expected
        return !pred.includes("exocortex.my") &&
               !pred.startsWith("http://www.w3.org/2000/01/rdf-schema#");
      });

      expect(nonExoEmsTriples.length).toBe(0);
    });

    it("should handle quoted wikilinks", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        ems__Effort_area: '"[[Development]]"',
      };

      const targetFile: IFile = {
        path: "Development.md",
        basename: "Development",
        name: "Development.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

      const triples = await converter.convertNote(file);

      const areaTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_area")
      );

      expect(areaTriple).toBeDefined();
      expect(areaTriple!.object).toBeInstanceOf(IRI);
    });

    // Issue #667, #668: Normalize Instance_class/Property_domain from wiki-link literal to URI
    describe("wiki-link class reference normalization (Issue #667, #668)", () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      it("should expand wiki-link to ems__ class as namespace URI when file not found", async () => {
        const frontmatter: IFrontmatter = {
          exo__Property_domain: "[[ems__Effort]]",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(null); // File not found

        const triples = await converter.convertNote(file);

        const domainTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Property_domain")
        );

        expect(domainTriple).toBeDefined();
        expect(domainTriple!.object).toBeInstanceOf(IRI);
        expect((domainTriple!.object as IRI).value).toBe(Namespace.EMS.term("Effort").value);
      });

      it("should expand wiki-link to exo__ class as namespace URI when file not found", async () => {
        const frontmatter: IFrontmatter = {
          exo__Property_domain: "[[exo__ObjectProperty]]",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(null); // File not found

        const triples = await converter.convertNote(file);

        const domainTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Property_domain")
        );

        expect(domainTriple).toBeDefined();
        expect(domainTriple!.object).toBeInstanceOf(IRI);
        expect((domainTriple!.object as IRI).value).toBe(Namespace.EXO.term("ObjectProperty").value);
      });

      it("should expand Instance_class wiki-link as namespace URI when file not found", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(null); // File not found

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(IRI);
        expect((classTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
      });

      // Issue #663: Instance_class should ALWAYS use namespace URIs for proper SPARQL JOINs
      it("should use namespace URI for Instance_class even when file exists (Issue #663)", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[ems__Task]]"],
        };

        const targetFile: IFile = {
          path: "03 Knowledge/ems/ems__Task.md",
          basename: "ems__Task",
          name: "ems__Task.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile); // File EXISTS

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        // Should use namespace URI, NOT file URI
        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(IRI);
        expect((classTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
        // Explicitly verify it's NOT a file URI
        expect((classTriple!.object as IRI).value).not.toContain("obsidian://vault/");
      });

      it("should use namespace URI for Instance_class with bare class name (no wikilink)", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(IRI);
        expect((classTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
      });

      it("should use namespace URI for Instance_class with quoted wikilink", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: '"[[exo__ObjectProperty]]"',
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(IRI);
        expect((classTriple!.object as IRI).value).toBe(Namespace.EXO.term("ObjectProperty").value);
      });

      it("should handle multiple Instance_class values with namespace URIs", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[ems__Task]]", "[[ems__Effort]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const classTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriples.length).toBe(2);
        expect(classTriples.every((t) => t.object instanceof IRI)).toBe(true);

        const values = classTriples.map((t) => (t.object as IRI).value);
        expect(values).toContain(Namespace.EMS.term("Task").value);
        expect(values).toContain(Namespace.EMS.term("Effort").value);
      });

      // Issue #2959: when a class-named wikilink resolves to its class
      // definition file, the namespace class IRI is emitted (not the file
      // IRI). This is required for SPARQL ASK/FILTER preconditions and
      // canonical rdfs:domain/range triples (Issue #871) to match.
      it("should use namespace URI when wiki-link target file exists for a class reference (Issue #2959)", async () => {
        const frontmatter: IFrontmatter = {
          exo__Property_domain: "[[ems__Effort]]",
        };

        const targetFile: IFile = {
          path: "03 Knowledge/exo/ems__Effort.md",
          basename: "ems__Effort",
          name: "ems__Effort.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const triples = await converter.convertNote(file);

        const domainTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Property_domain")
        );

        expect(domainTriple).toBeDefined();
        expect(domainTriple!.object).toBeInstanceOf(IRI);
        expect((domainTriple!.object as IRI).value).toBe(Namespace.EMS.term("Effort").value);
      });

      it("should return literal for wiki-link to non-class file when not found", async () => {
        const frontmatter: IFrontmatter = {
          ems__Effort_area: "[[Development]]",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(null); // File not found

        const triples = await converter.convertNote(file);

        const areaTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Effort_area")
        );

        expect(areaTriple).toBeDefined();
        expect(areaTriple!.object).toBeInstanceOf(Literal);
        expect((areaTriple!.object as Literal).value).toBe("[[Development]]");
      });

      it("should handle quoted wiki-link to class when file not found", async () => {
        const frontmatter: IFrontmatter = {
          exo__Property_domain: '"[[ems__Effort]]"',
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(null); // File not found

        const triples = await converter.convertNote(file);

        const domainTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Property_domain")
        );

        expect(domainTriple).toBeDefined();
        expect(domainTriple!.object).toBeInstanceOf(IRI);
        expect((domainTriple!.object as IRI).value).toBe(Namespace.EMS.term("Effort").value);
      });
    });

    // Issue #2742: [[UUID|alias]] format should generate rdf:type triple via alias
    describe("UUID|alias wikilink format for Instance_class (Issue #2742)", () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      it("should generate rdf:type triple from [[UUID|ems__Task]] format", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[1b20a8f0-d745-4e93-91db-4531b3df120e|ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
      });

      it("should generate rdf:type triple from [[UUID|exocmd__CommandBinding]] format", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[3677039a-a5a8-4402-9a07-f8f18fe384ad|exocmd__CommandBinding]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EXOCMD.term("CommandBinding").value);
      });

      it("should generate Instance_class IRI from [[UUID|ems__Task]] format", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[1b20a8f0-d745-4e93-91db-4531b3df120e|ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(IRI);
        expect((classTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
      });

      it("should still work with [[alias-only]] format (no UUID)", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
      });

      it("should still work with bare class name (no wikilink)", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["ems__Task"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EMS.term("Task").value);
      });
    });

    // Issue #2745: [[UUID]] (UUID-only wikilink) should resolve rdf:type via vault lookup
    describe("UUID-only wikilink format for Instance_class (Issue #2745)", () => {
      const file: IFile = {
        path: "exocmd/status/binding.md",
        basename: "binding",
        name: "binding.md",
        parent: null,
      };

      const classDefFile: IFile = {
        path: "exocmd/3677039a-a5a8-4402-9a07-f8f18fe384ad.md",
        basename: "3677039a-a5a8-4402-9a07-f8f18fe384ad",
        name: "3677039a-a5a8-4402-9a07-f8f18fe384ad.md",
        parent: null,
      };

      it("should generate rdf:type triple from [[UUID]] when class def file has exo__Asset_label", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[3677039a-a5a8-4402-9a07-f8f18fe384ad]]"],
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === file.path) return frontmatter;
          if (f.path === classDefFile.path) return { exo__Asset_label: "exocmd__CommandBinding" };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "3677039a-a5a8-4402-9a07-f8f18fe384ad") return classDefFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EXOCMD.term("CommandBinding").value);
      });

      it("should generate rdf:type triple from [[UUID]] when class def basename is a class name", async () => {
        const namedClassFile: IFile = {
          path: "exocmd/exocmd__CommandGrounding.md",
          basename: "exocmd__CommandGrounding",
          name: "exocmd__CommandGrounding.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[11579feb-2e42-491c-af59-b89b1129a539]]"],
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === file.path) return frontmatter;
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "11579feb-2e42-491c-af59-b89b1129a539") return namedClassFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EXOCMD.term("CommandGrounding").value);
      });

      it("should return Literal when [[UUID]] file not found in vault", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]]"],
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === file.path) return frontmatter;
          return null;
        });

        mockVault.getFirstLinkpathDest.mockReturnValue(null);

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(Literal);
      });

      it("should return file IRI when [[UUID]] file has no label and UUID basename (Issue #3242)", async () => {
        // Issue #3242: pre-fix this returned `Literal`, which the validator
        // silently dropped (only IRI-typed type triples are processed in
        // ShaclLiteValidator:182). Result: assets typed via label-less class
        // files appeared classless and produced 218+ false `sh:class`
        // violations against any asset referencing them. Post-fix the file
        // IRI is emitted instead — TripleClassHierarchy traverses the chain
        // via `exo__Class_superClass` triples emitted by the class file.
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[3677039a-a5a8-4402-9a07-f8f18fe384ad]]"],
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === file.path) return frontmatter;
          if (f.path === classDefFile.path) return {
            exo__Class_description: "Some class",
            // Class_superClass mirrors the real-world chain — the file-IRI
            // fall-back exists so TripleClassHierarchy can still walk this
            // superclass edge to a labeled ancestor.
            exo__Class_superClass: ["[[exo__Asset]]"],
          };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "3677039a-a5a8-4402-9a07-f8f18fe384ad") return classDefFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const classTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Instance_class")
        );

        expect(classTriple).toBeDefined();
        expect(classTriple!.object).toBeInstanceOf(IRI);
        // The IRI must point to the resolved class file
        expect((classTriple!.object as IRI).value).toBe(
          converter.notePathToIRI(classDefFile.path).value,
        );
      });

      it("should still work with [[UUID|alias]] format after vault lookup added (regression #2742)", async () => {
        const frontmatter: IFrontmatter = {
          exo__Instance_class: ["[[3677039a-a5a8-4402-9a07-f8f18fe384ad|exocmd__CommandBinding]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        const typeTriple = triples.find((t) =>
          (t.predicate as IRI).value === Namespace.RDF.term("type").value
        );

        expect(typeTriple).toBeDefined();
        expect(typeTriple!.object).toBeInstanceOf(IRI);
        expect((typeTriple!.object as IRI).value).toBe(Namespace.EXOCMD.term("CommandBinding").value);
      });
    });

    // Issue #2782: UUID wikilinks on enum-style properties (e.g. ems__Effort_status)
    // must also materialize the namespace URI so starter-kit preconditions filtering
    // FILTER(?s != <ems:EffortStatusDoing>) keep working after `Set Status X` writes
    // [[UUID]] form. Without the namespace URI, only file IRI + UUID literal exist
    // → FILTER passes → ASK incorrectly returns TRUE → button stale.
    describe("UUID wikilink class normalization on enum properties (Issue #2782)", () => {
      const taskFile: IFile = {
        path: "Implement Feature.md",
        basename: "Implement Feature",
        name: "Implement Feature.md",
        parent: null,
      };

      const statusEnumFile: IFile = {
        path: "ems/027e78f4-6e16-4b36-b8fb-5510507d5745.md",
        basename: "027e78f4-6e16-4b36-b8fb-5510507d5745",
        name: "027e78f4-6e16-4b36-b8fb-5510507d5745.md",
        parent: null,
      };

      it("should REPLACE dual-storage with namespace URI alone when [[UUID]] resolves to a class-like enum (via exo__Asset_label)", async () => {
        const taskFrontmatter: IFrontmatter = {
          ems__Effort_status: "[[027e78f4-6e16-4b36-b8fb-5510507d5745]]",
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === taskFile.path) return taskFrontmatter;
          if (f.path === statusEnumFile.path)
            return { exo__Asset_label: "ems__EffortStatusDoing" };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "027e78f4-6e16-4b36-b8fb-5510507d5745") return statusEnumFile;
          return null;
        });

        const triples = await converter.convertNote(taskFile);

        const statusTriples = triples.filter(
          (t) => (t.predicate as IRI).value === Namespace.EMS.term("Effort_status").value
        );

        // Replace, not additive: ASK is existential, so file IRI + UUID literal
        // bindings would defeat FILTER(?s != <ns:URI>) preconditions.
        expect(statusTriples).toHaveLength(1);
        expect(statusTriples[0].object).toBeInstanceOf(IRI);
        expect((statusTriples[0].object as IRI).value).toBe(
          Namespace.EMS.term("EffortStatusDoing").value
        );
      });

      it("should REPLACE with namespace URI when [[UUID]] resolves via class-named basename", async () => {
        const namedEnumFile: IFile = {
          path: "ems/ems__EffortStatusBacklog.md",
          basename: "ems__EffortStatusBacklog",
          name: "ems__EffortStatusBacklog.md",
          parent: null,
        };

        const taskFrontmatter: IFrontmatter = {
          ems__Effort_status: "[[753a44d5-846c-4b82-9196-4fd9a4d48777]]",
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === taskFile.path) return taskFrontmatter;
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "753a44d5-846c-4b82-9196-4fd9a4d48777") return namedEnumFile;
          return null;
        });

        const triples = await converter.convertNote(taskFile);

        const statusTriples = triples.filter(
          (t) => (t.predicate as IRI).value === Namespace.EMS.term("Effort_status").value
        );

        expect(statusTriples).toHaveLength(1);
        expect(statusTriples[0].object).toBeInstanceOf(IRI);
        expect((statusTriples[0].object as IRI).value).toBe(
          Namespace.EMS.term("EffortStatusBacklog").value
        );
      });

      it("should NOT emit namespace URI when [[UUID]] target is not a class-like enum", async () => {
        const ordinaryFile: IFile = {
          path: "ems/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.md",
          basename: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          name: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.md",
          parent: null,
        };

        const taskFrontmatter: IFrontmatter = {
          ems__Effort_parent: "[[aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]]",
        };

        mockVault.getFrontmatter.mockImplementation((f: IFile) => {
          if (f.path === taskFile.path) return taskFrontmatter;
          if (f.path === ordinaryFile.path) return { exo__Asset_label: "Some Other Task" };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee") return ordinaryFile;
          return null;
        });

        const triples = await converter.convertNote(taskFile);

        const parentTriples = triples.filter(
          (t) => (t.predicate as IRI).value === Namespace.EMS.term("Effort_parent").value
        );
        const objectValues = parentTriples.map((t) => (t.object as IRI | Literal).value);

        // Fix #ff3858e5: non-prototype predicates emit single file IRI only (no UUID Literal)
        expect(parentTriples).toHaveLength(1);
        expect(objectValues.some((v) => v.includes("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.md"))).toBe(true);
        expect(objectValues.some((v) => v.startsWith("https://exocortex.my/ontology/"))).toBe(false);
      });
    });
  });

  // Issue #666: Asset_filename predicate for SPARQL queries by filename
  describe("Asset_filename predicate (Issue #666)", () => {
    it("should add Asset_filename triple for every file with frontmatter", async () => {
      const file: IFile = {
        path: "03 Knowledge/ems/ems__Meeting.md",
        basename: "ems__Meeting",
        name: "ems__Meeting.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Instance_class: ["[[ems__Class]]"],
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const fileNameTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_filename")
      );

      expect(fileNameTriple).toBeDefined();
      expect(fileNameTriple!.object).toBeInstanceOf(Literal);
      expect((fileNameTriple!.object as Literal).value).toBe("ems__Meeting");
    });

    it("should use exo namespace for Asset_filename predicate", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "Test",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const fileNameTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_filename")
      );

      expect(fileNameTriple).toBeDefined();
      expect((fileNameTriple!.predicate as IRI).value).toBe(
        Namespace.EXO.term("Asset_filename").value
      );
    });

    it("should use file basename without .md extension", async () => {
      const file: IFile = {
        path: "folder/My Note.md",
        basename: "My Note", // basename is already without extension
        name: "My Note.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "Test",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const fileNameTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_filename")
      );

      expect(fileNameTriple).toBeDefined();
      expect((fileNameTriple!.object as Literal).value).toBe("My Note");
      expect((fileNameTriple!.object as Literal).value).not.toContain(".md");
    });

    it("should handle UUID-based filenames", async () => {
      const file: IFile = {
        path: "03 Knowledge/kitelev/f2dccb6a-802d-48d3-8e8a-2c4264197692.md",
        basename: "f2dccb6a-802d-48d3-8e8a-2c4264197692",
        name: "f2dccb6a-802d-48d3-8e8a-2c4264197692.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Asset_label: "My Task",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const fileNameTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_filename")
      );

      expect(fileNameTriple).toBeDefined();
      expect((fileNameTriple!.object as Literal).value).toBe(
        "f2dccb6a-802d-48d3-8e8a-2c4264197692"
      );
    });

    it("should NOT add Asset_filename for files without frontmatter", async () => {
      const file: IFile = {
        path: "test.md",
        basename: "test",
        name: "test.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(null);

      const triples = await converter.convertNote(file);

      expect(triples).toEqual([]);
      const fileNameTriple = triples.find((t) =>
        (t.predicate as IRI).value?.includes("Asset_filename")
      );
      expect(fileNameTriple).toBeUndefined();
    });

    it("should add Asset_filename for all files in convertVault", async () => {
      const file1: IFile = {
        path: "note1.md",
        basename: "note1",
        name: "note1.md",
        parent: null,
      };

      const file2: IFile = {
        path: "note2.md",
        basename: "note2",
        name: "note2.md",
        parent: null,
      };

      mockVault.getAllFiles.mockReturnValue([file1, file2]);
      mockVault.getFrontmatter.mockReturnValue({
        exo__Asset_label: "Test",
      });

      const triples = await converter.convertVault();

      const fileNameTriples = triples.filter((t) =>
        (t.predicate as IRI).value.includes("Asset_filename")
      );

      expect(fileNameTriples.length).toBe(2);
      expect((fileNameTriples[0].object as Literal).value).toBe("note1");
      expect((fileNameTriples[1].object as Literal).value).toBe("note2");
    });
  });

  describe("xsd:dateTime typed literals", () => {
    const file: IFile = {
      path: "test.md",
      basename: "test",
      name: "test.md",
      parent: null,
    };

    it("should convert ISO 8601 UTC timestamp to xsd:dateTime literal", async () => {
      const frontmatter: IFrontmatter = {
        ems__Effort_startTimestamp: "2025-10-24T14:30:45Z",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_startTimestamp")
      );

      expect(timestampTriple).toBeDefined();
      expect(timestampTriple!.object).toBeInstanceOf(Literal);
      const literal = timestampTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24T14:30:45Z");
      expect(literal.datatype).toBeDefined();
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should convert ISO 8601 local timestamp (no timezone) to xsd:dateTime literal", async () => {
      const frontmatter: IFrontmatter = {
        ems__Effort_endTimestamp: "2025-10-24T14:30:45",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_endTimestamp")
      );

      expect(timestampTriple).toBeDefined();
      const literal = timestampTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24T14:30:45");
      expect(literal.datatype).toBeDefined();
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should convert ISO 8601 timestamp with milliseconds to xsd:dateTime literal", async () => {
      const frontmatter: IFrontmatter = {
        exo__Asset_createdAt: "2025-10-24T14:30:45.123Z",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_createdAt")
      );

      expect(timestampTriple).toBeDefined();
      const literal = timestampTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24T14:30:45.123Z");
      expect(literal.datatype).toBeDefined();
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should convert ISO 8601 timestamp with positive timezone offset to xsd:dateTime literal", async () => {
      const frontmatter: IFrontmatter = {
        ems__Effort_startTimestamp: "2025-10-24T14:30:45+08:00",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_startTimestamp")
      );

      expect(timestampTriple).toBeDefined();
      const literal = timestampTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24T14:30:45+08:00");
      expect(literal.datatype).toBeDefined();
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should convert ISO 8601 timestamp with negative timezone offset to xsd:dateTime literal", async () => {
      const frontmatter: IFrontmatter = {
        ems__Effort_endTimestamp: "2025-10-24T14:30:45-05:00",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_endTimestamp")
      );

      expect(timestampTriple).toBeDefined();
      const literal = timestampTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24T14:30:45-05:00");
      expect(literal.datatype).toBeDefined();
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should NOT apply xsd:dateTime to plain text strings", async () => {
      const frontmatter: IFrontmatter = {
        exo__Asset_label: "My Task Label",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const labelTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_label")
      );

      expect(labelTriple).toBeDefined();
      const literal = labelTriple!.object as Literal;
      expect(literal.value).toBe("My Task Label");
      expect(literal.datatype).toBeUndefined();
    });

    it("should NOT apply xsd:dateTime to date-only strings (YYYY-MM-DD)", async () => {
      const frontmatter: IFrontmatter = {
        exo__Asset_label: "2025-10-24",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const labelTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_label")
      );

      expect(labelTriple).toBeDefined();
      const literal = labelTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24");
      expect(literal.datatype).toBeUndefined();
    });

    it("should handle multiple timestamp properties in same note", async () => {
      const frontmatter: IFrontmatter = {
        ems__Effort_startTimestamp: "2025-10-24T09:00:00Z",
        ems__Effort_endTimestamp: "2025-10-24T17:30:00Z",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const startTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_startTimestamp")
      );
      const endTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_endTimestamp")
      );

      expect(startTriple).toBeDefined();
      expect(endTriple).toBeDefined();

      const startLiteral = startTriple!.object as Literal;
      const endLiteral = endTriple!.object as Literal;

      expect(startLiteral.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
      expect(endLiteral.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should serialize xsd:dateTime literal correctly via toString()", async () => {
      const frontmatter: IFrontmatter = {
        ems__Effort_startTimestamp: "2025-10-24T14:30:45Z",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_startTimestamp")
      );

      const literal = timestampTriple!.object as Literal;
      expect(literal.toString()).toBe(
        '"2025-10-24T14:30:45Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>'
      );
    });

    it("should convert JavaScript Date object to xsd:dateTime literal (js-yaml auto-parsing)", async () => {
      // js-yaml automatically parses ISO 8601 strings to Date objects
      const dateValue = new Date("2025-10-24T14:30:45Z");
      const frontmatter: IFrontmatter = {
        ems__Effort_startTimestamp: dateValue,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_startTimestamp")
      );

      expect(timestampTriple).toBeDefined();
      const literal = timestampTriple!.object as Literal;
      expect(literal.value).toBe("2025-10-24T14:30:45.000Z");
      expect(literal.datatype).toBeDefined();
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });

    it("should handle Date object without milliseconds (local timezone)", async () => {
      // Simulate a Date object parsed from "2025-11-03T10:39:54"
      const dateValue = new Date("2025-11-03T10:39:54");
      const frontmatter: IFrontmatter = {
        ems__Effort_startTimestamp: dateValue,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      const timestampTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Effort_startTimestamp")
      );

      expect(timestampTriple).toBeDefined();
      const literal = timestampTriple!.object as Literal;
      // Date.toISOString() always returns UTC with Z suffix
      expect(literal.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z$/);
      expect(literal.datatype!.value).toBe(Namespace.XSD.term("dateTime").value);
    });
  });

  describe("convertVault", () => {
    it("should convert all files in vault", async () => {
      const file1: IFile = {
        path: "note1.md",
        basename: "note1",
        name: "note1.md",
        parent: null,
      };

      const file2: IFile = {
        path: "note2.md",
        basename: "note2",
        name: "note2.md",
        parent: null,
      };

      const frontmatter1: IFrontmatter = {
        exo__Asset_label: "Note 1",
      };

      const frontmatter2: IFrontmatter = {
        exo__Asset_label: "Note 2",
      };

      mockVault.getAllFiles.mockReturnValue([file1, file2]);
      mockVault.getFrontmatter.mockImplementation((file) => {
        if (file.path === "note1.md") return frontmatter1;
        if (file.path === "note2.md") return frontmatter2;
        return null;
      });

      const triples = await converter.convertVault();

      expect(triples.length).toBeGreaterThan(0);
      expect(mockVault.getAllFiles).toHaveBeenCalled();
    });

    it("should complete within performance budget for 100 notes", async () => {
      const files: IFile[] = [];
      for (let i = 0; i < 100; i++) {
        files.push({
          path: `note${i}.md`,
          basename: `note${i}`,
          name: `note${i}.md`,
          parent: null,
        });
      }

      mockVault.getAllFiles.mockReturnValue(files);
      mockVault.getFrontmatter.mockReturnValue({
        exo__Asset_label: "Test",
      });

      const start = Date.now();
      await converter.convertVault();
      const duration = Date.now() - start;

      expect(duration).toBeLessThan(1000);
    });

    // Issue #684: Graceful degradation - skip files with invalid IRIs instead of crashing
    describe("graceful degradation (Issue #684)", () => {
      it("should skip files that cause errors and continue processing", async () => {
        const validFile: IFile = {
          path: "valid-note.md",
          basename: "valid-note",
          name: "valid-note.md",
          parent: null,
        };

        const validFile2: IFile = {
          path: "valid-note-2.md",
          basename: "valid-note-2",
          name: "valid-note-2.md",
          parent: null,
        };

        mockVault.getAllFiles.mockReturnValue([validFile, validFile2]);

        // First file succeeds, second file succeeds
        mockVault.getFrontmatter.mockImplementation((file) => {
          if (file.path === "valid-note.md") return { exo__Asset_label: "Valid Note 1" };
          if (file.path === "valid-note-2.md") return { exo__Asset_label: "Valid Note 2" };
          return null;
        });

        // Spy on console.warn to verify warning is emitted
        const warnSpy = jest.spyOn(console, "warn").mockImplementation();

        const triples = await converter.convertVault();

        // Should have triples from both valid files
        expect(triples.length).toBeGreaterThan(0);

        // Verify file name triples from both files
        const fileNameTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_filename")
        );
        expect(fileNameTriples.length).toBe(2);

        warnSpy.mockRestore();
      });

      it("should emit warning for files that throw errors during conversion", async () => {
        // Create a mock that will cause IRI constructor to throw
        const validFile: IFile = {
          path: "valid-note.md",
          basename: "valid-note",
          name: "valid-note.md",
          parent: null,
        };

        mockVault.getAllFiles.mockReturnValue([validFile]);

        // Mock getFrontmatter to throw an error (simulating problematic frontmatter)
        mockVault.getFrontmatter.mockImplementation(() => {
          throw new Error("Test error: Invalid frontmatter");
        });

        const mockLogger = createMockLogger();
        const converterWithLogger = new NoteToRDFConverter(mockVault, mockLogger);

        const triples = await converterWithLogger.convertVault();

        // Should return empty array (file was skipped)
        expect(triples).toEqual([]);

        // Issue #3468: per-file skip detail goes to info (console channel);
        // the Notice-routed warn is a single end-of-walk summary with the count.
        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.stringContaining("Skipping file with invalid IRI"),
          expect.anything()
        );
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Skipped 1 file with invalid IRI"),
          expect.anything()
        );
      });

      it("should continue processing after skipping problematic file", async () => {
        const validFile1: IFile = {
          path: "note1.md",
          basename: "note1",
          name: "note1.md",
          parent: null,
        };

        const problematicFile: IFile = {
          path: "problematic.md",
          basename: "problematic",
          name: "problematic.md",
          parent: null,
        };

        const validFile2: IFile = {
          path: "note2.md",
          basename: "note2",
          name: "note2.md",
          parent: null,
        };

        mockVault.getAllFiles.mockReturnValue([validFile1, problematicFile, validFile2]);

        mockVault.getFrontmatter.mockImplementation((file) => {
          if (file.path === "note1.md") return { exo__Asset_label: "Note 1" };
          if (file.path === "problematic.md") throw new Error("Simulated IRI error");
          if (file.path === "note2.md") return { exo__Asset_label: "Note 2" };
          return null;
        });

        const mockLogger = createMockLogger();
        const converterWithLogger = new NoteToRDFConverter(mockVault, mockLogger);

        const triples = await converterWithLogger.convertVault();

        // Should have triples from valid files only
        const labelTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_label")
        );
        expect(labelTriples.length).toBe(2);

        const labels = labelTriples.map((t) => (t.object as Literal).value);
        expect(labels).toContain("Note 1");
        expect(labels).toContain("Note 2");

        // Issue #3468: the per-file path is logged at info level; the warn
        // channel carries only the aggregated summary (no paths).
        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.stringContaining("problematic.md"),
          expect.anything()
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Skipped 1 file with invalid IRI"),
          expect.anything()
        );
      });

      it("should not crash when all files are problematic", async () => {
        const file1: IFile = {
          path: "bad1.md",
          basename: "bad1",
          name: "bad1.md",
          parent: null,
        };

        const file2: IFile = {
          path: "bad2.md",
          basename: "bad2",
          name: "bad2.md",
          parent: null,
        };

        mockVault.getAllFiles.mockReturnValue([file1, file2]);
        mockVault.getFrontmatter.mockImplementation(() => {
          throw new Error("All files are problematic");
        });

        const mockLogger = createMockLogger();
        const converterWithLogger = new NoteToRDFConverter(mockVault, mockLogger);

        // Should NOT throw - instead returns empty array
        const triples = await converterWithLogger.convertVault();

        expect(triples).toEqual([]);
        // Issue #3468: 2 files × 1 info each + a single aggregated warn
        expect(mockLogger.info).toHaveBeenCalledTimes(2);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining("Skipped 2 files with invalid IRI"),
          expect.anything()
        );
      });
    });

    // Issue #3468: the aggregated skip-summary contract (N skipped → 1 warn
    // per category, 0 → no warn, per-file details on info) is pinned in the
    // CI-gated suite NoteToRDFConverter.issue-3468-skip-summary.test.ts.
  });

  // Issue #871: Generate RDFS vocabulary triples for mapped properties
  describe("RDFS vocabulary mapping (Issue #871)", () => {
    const file: IFile = {
      path: "03 Knowledge/exo/exo__Effort_status.md",
      basename: "exo__Effort_status",
      name: "exo__Effort_status.md",
      parent: null,
    };

    it("should generate rdfs:domain triple for exo__Property_domain property", async () => {
      const frontmatter: IFrontmatter = {
        exo__Property_domain: "[[ems__Effort]]",
      };

      const targetFile: IFile = {
        path: "03 Knowledge/ems/ems__Effort.md",
        basename: "ems__Effort",
        name: "ems__Effort.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

      const triples = await converter.convertNote(file);

      // Should have the original exo:Property_domain triple
      const exoTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Property_domain")
      );
      expect(exoTriple).toBeDefined();

      // Should ALSO have the mapped rdfs:domain triple
      const rdfsTriple = triples.find((t) =>
        (t.predicate as IRI).value === "http://www.w3.org/2000/01/rdf-schema#domain"
      );
      expect(rdfsTriple).toBeDefined();
      expect(rdfsTriple!.object).toBeInstanceOf(IRI);
    });

    it("should generate rdfs:range triple for exo__Property_range property", async () => {
      const frontmatter: IFrontmatter = {
        exo__Property_range: "[[exo__Asset]]",
      };

      const targetFile: IFile = {
        path: "03 Knowledge/exo/exo__Asset.md",
        basename: "exo__Asset",
        name: "exo__Asset.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

      const triples = await converter.convertNote(file);

      const rdfsTriple = triples.find((t) =>
        (t.predicate as IRI).value === "http://www.w3.org/2000/01/rdf-schema#range"
      );
      expect(rdfsTriple).toBeDefined();
      expect(rdfsTriple!.object).toBeInstanceOf(IRI);
    });

    it("should generate rdfs:subClassOf triple for exo__Class_superClass property", async () => {
      const classFile: IFile = {
        path: "03 Knowledge/ems/ems__Task.md",
        basename: "ems__Task",
        name: "ems__Task.md",
        parent: null,
      };

      const frontmatter: IFrontmatter = {
        exo__Class_superClass: "[[exo__Asset]]",
      };

      const targetFile: IFile = {
        path: "03 Knowledge/exo/exo__Asset.md",
        basename: "exo__Asset",
        name: "exo__Asset.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

      const triples = await converter.convertNote(classFile);

      const rdfsTriple = triples.find((t) =>
        (t.predicate as IRI).value === "http://www.w3.org/2000/01/rdf-schema#subClassOf"
      );
      expect(rdfsTriple).toBeDefined();
      expect(rdfsTriple!.object).toBeInstanceOf(IRI);
    });

    it("should NOT generate vocabulary triple for properties without mappings", async () => {
      const frontmatter: IFrontmatter = {
        exo__Asset_label: "Test Label",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);

      const triples = await converter.convertNote(file);

      // Should have the original exo:Asset_label triple
      const labelTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Asset_label")
      );
      expect(labelTriple).toBeDefined();

      // rdfs:label is emitted as companion to exo__Asset_label (Issue #2807).
      // No OTHER rdfs:* triples should appear.
      const rdfsTriples = triples.filter((t) => {
        const pred = (t.predicate as IRI).value;
        return pred.startsWith("http://www.w3.org/2000/01/rdf-schema#") &&
               !pred.endsWith("#label");
      });
      expect(rdfsTriples.length).toBe(0);
    });

    it("should NOT generate vocabulary triple for Literal values (only IRI)", async () => {
      const frontmatter: IFrontmatter = {
        exo__Property_domain: "Some plain text", // Not a wiki-link, will be Literal
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(null);

      const triples = await converter.convertNote(file);

      // Should have the original exo:Property_domain triple with Literal value
      const exoTriple = triples.find((t) =>
        (t.predicate as IRI).value.includes("Property_domain")
      );
      expect(exoTriple).toBeDefined();
      expect(exoTriple!.object).toBeInstanceOf(Literal);

      // Should NOT have rdfs:domain triple (mapping only applies to IRI values)
      const rdfsTriple = triples.filter((t) =>
        (t.predicate as IRI).value === "http://www.w3.org/2000/01/rdf-schema#domain"
      );
      expect(rdfsTriple.length).toBe(0);
    });

    it("should generate both original and RDFS triple when target file exists", async () => {
      const frontmatter: IFrontmatter = {
        exo__Property_domain: "[[ems__Task]]",
      };

      const targetFile: IFile = {
        path: "03 Knowledge/ems/ems__Task.md",
        basename: "ems__Task",
        name: "ems__Task.md",
        parent: null,
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

      const triples = await converter.convertNote(file);

      // Count domain-related triples
      const domainTriples = triples.filter((t) => {
        const predValue = (t.predicate as IRI).value;
        return predValue.includes("Property_domain") ||
               predValue === "http://www.w3.org/2000/01/rdf-schema#domain";
      });

      // Should have BOTH the exo:Property_domain and rdfs:domain triples
      expect(domainTriples.length).toBe(2);
    });

    it("should work with class reference that gets expanded to namespace URI", async () => {
      const frontmatter: IFrontmatter = {
        exo__Property_domain: "[[ems__Effort]]",
      };

      mockVault.getFrontmatter.mockReturnValue(frontmatter);
      mockVault.getFirstLinkpathDest.mockReturnValue(null); // File not found, will expand to namespace URI

      const triples = await converter.convertNote(file);

      // Should have rdfs:domain triple pointing to namespace URI
      const rdfsTriple = triples.find((t) =>
        (t.predicate as IRI).value === "http://www.w3.org/2000/01/rdf-schema#domain"
      );
      expect(rdfsTriple).toBeDefined();
      expect(rdfsTriple!.object).toBeInstanceOf(IRI);
      expect((rdfsTriple!.object as IRI).value).toBe(Namespace.EMS.term("Effort").value);
    });
  });

  describe("notePathToIRI", () => {
    it("should convert note path to obsidian:// IRI", () => {
      const iri = converter.notePathToIRI("path/to/note.md");
      expect(iri.value).toBe("obsidian://vault/path/to/note.md");
    });

    it("should handle spaces in path", () => {
      const iri = converter.notePathToIRI("My Folder/My Note.md");
      expect(iri.value).toBe("obsidian://vault/My%20Folder/My%20Note.md");
    });

    // Issue #621: Ensure consistent URI normalization for SPARQL exact matches
    describe("URI normalization for SPARQL queries (Issue #621)", () => {
      it("should preserve forward slashes in path (not encode to %2F)", () => {
        const iri = converter.notePathToIRI("03 Knowledge/kitelev/f2dccb6a-802d-48d3-8e8a-2c4264197692.md");
        // Should preserve / but encode space
        expect(iri.value).toBe("obsidian://vault/03%20Knowledge/kitelev/f2dccb6a-802d-48d3-8e8a-2c4264197692.md");
        // Critical: should NOT contain %2F
        expect(iri.value).not.toContain("%2F");
      });

      it("should encode special characters that are not valid in URI paths", () => {
        const iri = converter.notePathToIRI("Tasks/Review PR #123.md");
        // # should be encoded
        expect(iri.value).toBe("obsidian://vault/Tasks/Review%20PR%20#123.md");
      });

      it("should handle nested folders with spaces", () => {
        const iri = converter.notePathToIRI("01 Areas/02 Projects/My Project.md");
        expect(iri.value).toBe("obsidian://vault/01%20Areas/02%20Projects/My%20Project.md");
        expect(iri.value).not.toContain("%2F");
      });

      it("should handle UUID-based filenames (prototype pattern)", () => {
        const iri = converter.notePathToIRI("03 Knowledge/kitelev/2d369bb0-159f-4639-911d-ec2c585e8d00.md");
        expect(iri.value).toBe("obsidian://vault/03%20Knowledge/kitelev/2d369bb0-159f-4639-911d-ec2c585e8d00.md");
      });

      it("should produce consistent IRIs for same path (idempotent)", () => {
        const path = "My Folder/Sub Folder/Note.md";
        const iri1 = converter.notePathToIRI(path);
        const iri2 = converter.notePathToIRI(path);
        expect(iri1.value).toBe(iri2.value);
      });

      it("should handle paths with Cyrillic characters", () => {
        const iri = converter.notePathToIRI("Заметки/Мой файл.md");
        // Cyrillic characters should be encoded
        expect(iri.value).toBe("obsidian://vault/%D0%97%D0%B0%D0%BC%D0%B5%D1%82%D0%BA%D0%B8/%D0%9C%D0%BE%D0%B9%20%D1%84%D0%B0%D0%B9%D0%BB.md");
        // But slashes should remain (obsidian:// has 2, vault/ has 1, folder/ has 1)
        expect(iri.value.split("/").length).toBe(5);
      });

      it("should handle paths with special characters (parentheses, brackets)", () => {
        const iri = converter.notePathToIRI("Notes/My (Important) Note [v2].md");
        // encodeURI encodes brackets to %5B and %5D
        expect(iri.value).toBe("obsidian://vault/Notes/My%20(Important)%20Note%20%5Bv2%5D.md");
      });

      it("should handle deep nested paths", () => {
        const iri = converter.notePathToIRI("a/b/c/d/e/f/file.md");
        expect(iri.value).toBe("obsidian://vault/a/b/c/d/e/f/file.md");
        // All 6 slashes should be preserved plus obsidian://vault/ (3 more)
        expect((iri.value.match(/\//g) || []).length).toBe(9);
      });
    });

    // Issue #682: Ensure angle brackets in filenames are properly encoded
    describe("angle bracket encoding (Issue #682)", () => {
      it("should encode angle brackets in filename to %3C and %3E", () => {
        const iri = converter.notePathToIRI("Notes/File<test>.md");
        expect(iri.value).toBe("obsidian://vault/Notes/File%3Ctest%3E.md");
        // Verify angle brackets are NOT present unencoded
        expect(iri.value).not.toContain("<");
        expect(iri.value).not.toContain(">");
      });

      it("should handle generic type syntax in filenames (common ontology pattern)", () => {
        const iri = converter.notePathToIRI("01 Inbox/GetAreaChain (exo__Query<ems__Area>).md");
        expect(iri.value).toBe(
          "obsidian://vault/01%20Inbox/GetAreaChain%20(exo__Query%3Cems__Area%3E).md"
        );
        // Verify spaces, angle brackets are encoded but slashes preserved
        expect(iri.value).not.toContain(" ");
        expect(iri.value).not.toContain("<");
        expect(iri.value).not.toContain(">");
        expect(iri.value).not.toContain("%2F");
      });

      it("should handle multiple angle bracket pairs in filename", () => {
        const iri = converter.notePathToIRI("Types/Map<K, V> extends Collection<T>.md");
        expect(iri.value).toBe(
          "obsidian://vault/Types/Map%3CK,%20V%3E%20extends%20Collection%3CT%3E.md"
        );
      });

      it("should handle angle brackets in folder path", () => {
        const iri = converter.notePathToIRI("Generic<Types>/SpecificType.md");
        expect(iri.value).toBe("obsidian://vault/Generic%3CTypes%3E/SpecificType.md");
      });

      it("should encode nested generic types", () => {
        const iri = converter.notePathToIRI("Query<List<Item>>.md");
        expect(iri.value).toBe("obsidian://vault/Query%3CList%3CItem%3E%3E.md");
      });
    });
  });

  // Issue #1329: Body wikilinks indexing to RDF
  describe("Body wikilinks indexing (Issue #1329)", () => {
    const file: IFile = {
      path: "test-note.md",
      basename: "test-note",
      name: "test-note.md",
      parent: null,
    };

    describe("extractBodyWikilinks", () => {
      // eslint-plugin-obsidianmd 0.6 regex-lookbehind: the pattern lost its `(?<!!)`
      // lookbehind (a SyntaxError on iOS before 16.4 — the plugin would not load) and
      // the embed exclusion moved into the scan loop. These axes pin that the loop is
      // the SAME function the lookbehind computed.
      it("skips embeds but keeps a link after one (regex-lookbehind rewrite)", () => {
        const links = converter.extractBodyWikilinks(
          "![[image.png]] then [[Note A]], ![[b|alias]]![[c]][[Note B]] and !![[x]]",
        );
        expect(links).toEqual(["Note A", "Note B"]);
      });

      it("resumes one character after a rejected embed, as the lookbehind did", () => {
        // `![[[x]]`: the lookbehind refuses the `[[` at index 1 (preceded by `!`) and
        // matches the `[[` at index 2 → target "x". Skipping the whole rejected match
        // instead would lose it.
        expect(converter.extractBodyWikilinks("![[[x]]")).toEqual(["x"]);
      });

      it("agrees with the former lookbehind pattern on generated bodies", () => {
        const lookbehind = /(?<!!)\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
        const reference = (body: string): string[] => {
          const out = new Set<string>();
          for (const m of body.matchAll(lookbehind)) {
            if (m[1] && !isPosixBracketExpression(m[1].trim())) out.add(m[1]);
          }
          return Array.from(out);
        };
        // Deterministic LCG — the same 20 000 bodies on every run.
        let seed = 0x2f6b;
        const next = (n: number): number => {
          seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
          return (seed >>> 8) % n;
        };
        // Tokens, not single characters: `[[`/`]]` as units make links frequent.
        const alphabet = ["!", "!", "[[", "[[", "[[", "]]", "]]", "]]", "[", "]", "|", "a", "a", "b", " ", ":"];
        let disagreements = 0;
        let withLinks = 0;
        let withEmbedAndLink = 0;
        for (let i = 0; i < 20000; i++) {
          let body = "";
          const len = 1 + next(12);
          for (let k = 0; k < len; k++) body += alphabet[next(alphabet.length)];
          const expected = reference(body);
          if (expected.length > 0) withLinks++;
          if (expected.length > 0 && body.includes("![[")) withEmbedAndLink++;
          if (JSON.stringify(converter.extractBodyWikilinks(body)) !== JSON.stringify(expected)) {
            disagreements++;
          }
        }
        // Canary: the generator must actually produce links, or "0 disagreements"
        // would be vacuous.
        // Measured on this generator: 3 890 bodies with a link, 577 of them also
        // carrying an embed — the case the loop has to reproduce.
        expect(withLinks).toBeGreaterThan(3000);
        expect(withEmbedAndLink).toBeGreaterThan(400);
        expect(disagreements).toBe(0);
      });

      it("should extract simple wikilinks from body content", () => {
        const bodyContent = "This links to [[Note A]] and [[Note B]].";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("Note A");
        expect(links).toContain("Note B");
        expect(links.length).toBe(2);
      });

      // Issue #4219 — a POSIX bracket expression quoted in the body is not a
      // link. Before the fix this emitted `exo__Asset_bodyLink → ":space:"`:
      // 16 such edges had accumulated in vault-exodev (plus one `:слово:`),
      // unjudged by any SHACL shape.
      it("should NOT treat a POSIX bracket expression as a wikilink (#4219)", () => {
        const bodyContent = [
          "Shell example:",
          "",
          "    grep -qE '(^|[[:space:]])--help'",
          "",
          "And [[:alpha:]] too, plus a REAL link to [[Note A]].",
        ].join("\n");

        const links = converter.extractBodyWikilinks(bodyContent);

        expect(links).not.toContain(":space:");
        expect(links).not.toContain(":alpha:");
        // The real link in the same body still indexes — the skip is targeted,
        // not "stop parsing this body".
        expect(links).toContain("Note A");
        expect(links.length).toBe(1);
      });

      // PR #4301 review (MEDIUM) — the CLI validator trims the target before
      // asking whether it is a bracket expression. Testing the RAW capture here
      // made the two sides disagree on a padded `[[ :space: ]]`: the validator
      // skipped it while indexing still emitted the junk edge — half the defect
      // left in place, and the "one predicate, both sides" guarantee broken.
      it("skips a PADDED bracket expression too, matching the validator (#4219)", () => {
        const links = converter.extractBodyWikilinks(
          "padded [[ :space: ]] and [[\t:alpha:\t]] plus [[Note A]]",
        );

        expect(links).toEqual(["Note A"]);
      });

      it("⛤ still indexes a padded REAL link, value untrimmed (no wider change)", () => {
        // Only the DECISION uses the trimmed form; the indexed value is the raw
        // capture, exactly as before this fix. Locking that keeps the change
        // from silently altering how every padded link is stored.
        const links = converter.extractBodyWikilinks("see [[ Note A ]] here");

        expect(links).toEqual([" Note A "]);
      });

      it("should extract wikilinks with aliases", () => {
        const bodyContent = "See [[Note A|my alias]] for more info.";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("Note A");
        expect(links).not.toContain("my alias");
        expect(links.length).toBe(1);
      });

      it("should NOT extract embedded images (![[image.png]])", () => {
        const bodyContent = "Here is an image: ![[image.png]] and a link [[Note]].";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("Note");
        expect(links).not.toContain("image.png");
        expect(links.length).toBe(1);
      });

      it("should return unique links only (no duplicates)", () => {
        const bodyContent = "See [[Note A]], then [[Note B]], and again [[Note A]].";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("Note A");
        expect(links).toContain("Note B");
        expect(links.length).toBe(2);
      });

      it("should handle multiline content", () => {
        const bodyContent = `
This is the first paragraph with [[Note A]].

This is the second paragraph with [[Note B]].

And here is [[Note C|some alias]].
`;
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("Note A");
        expect(links).toContain("Note B");
        expect(links).toContain("Note C");
        expect(links.length).toBe(3);
      });

      it("should handle wikilinks with paths", () => {
        const bodyContent = "See [[folder/Note A]] and [[deep/nested/Note B]].";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("folder/Note A");
        expect(links).toContain("deep/nested/Note B");
        expect(links.length).toBe(2);
      });

      it("should handle wikilinks next to each other", () => {
        const bodyContent = "Links: [[Note A]][[Note B]][[Note C]]";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("Note A");
        expect(links).toContain("Note B");
        expect(links).toContain("Note C");
        expect(links.length).toBe(3);
      });

      it("should return empty array for content without wikilinks", () => {
        const bodyContent = "This is plain text without any links.";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toEqual([]);
      });

      it("should handle Cyrillic wikilinks", () => {
        const bodyContent = "Это похоже на [[ИИН]] в Казахстане или [[ИНН]] в России.";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("ИИН");
        expect(links).toContain("ИНН");
        expect(links.length).toBe(2);
      });

      it("should handle wikilinks with class references", () => {
        const bodyContent = "This asset is similar to [[exo__Theory]].";
        const links = converter.extractBodyWikilinks(bodyContent);
        expect(links).toContain("exo__Theory");
        expect(links.length).toBe(1);
      });
    });

    describe("convertNote with body wikilinks", () => {
      it("should generate exo:Asset_bodyLink triples for body wikilinks", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---

This note links to [[ИИН]] and [[ИНН]].
`;

        const targetFile: IFile = {
          path: "03 Knowledge/ИИН.md",
          basename: "ИИН",
          name: "ИИН.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);
        mockVault.getFirstLinkpathDest.mockImplementation((linkpath) => {
          if (linkpath === "ИИН") return targetFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        // Should have 2 body link triples (ИИН and ИНН)
        expect(bodyLinkTriples.length).toBe(2);

        // Check predicate is correct
        expect((bodyLinkTriples[0].predicate as IRI).value).toBe(
          Namespace.EXO.term("Asset_bodyLink").value
        );
      });

      it("should resolve body wikilinks to file IRIs when target exists", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---

See [[My Target Note]] for details.
`;

        const targetFile: IFile = {
          path: "folder/My Target Note.md",
          basename: "My Target Note",
          name: "My Target Note.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);
        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        expect(bodyLinkTriples.length).toBe(1);
        expect(bodyLinkTriples[0].object).toBeInstanceOf(IRI);
        expect((bodyLinkTriples[0].object as IRI).value).toContain(
          "obsidian://vault/folder/My%20Target%20Note.md"
        );
      });

      it("should store unresolved body wikilinks as literals", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---

This links to [[Nonexistent Note]].
`;

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);
        mockVault.getFirstLinkpathDest.mockReturnValue(null);

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        expect(bodyLinkTriples.length).toBe(1);
        expect(bodyLinkTriples[0].object).toBeInstanceOf(Literal);
        expect((bodyLinkTriples[0].object as Literal).value).toBe("Nonexistent Note");
      });

      it("should expand class references in body wikilinks to namespace URIs", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---

This is similar to [[exo__Theory]] and [[ems__Task]].
`;

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);
        mockVault.getFirstLinkpathDest.mockReturnValue(null);

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        expect(bodyLinkTriples.length).toBe(2);

        // Should be expanded to namespace URIs
        const values = bodyLinkTriples.map((t) => (t.object as IRI).value);
        expect(values).toContain(Namespace.EXO.term("Theory").value);
        expect(values).toContain(Namespace.EMS.term("Task").value);
      });

      it("should NOT include embedded images in body links", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---

Here is an image: ![[screenshot.png]] and a link [[Real Note]].
`;

        const targetFile: IFile = {
          path: "Real Note.md",
          basename: "Real Note",
          name: "Real Note.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);
        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        // Should only have 1 link (Real Note), not screenshot.png
        expect(bodyLinkTriples.length).toBe(1);
        expect((bodyLinkTriples[0].object as IRI).value).toContain("Real%20Note.md");
      });

      it("should handle file read errors gracefully", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockRejectedValue(new Error("File read error"));

        // Should NOT throw, just skip body links
        const triples = await converter.convertNote(file);

        // Should have Asset_filename, Asset_label, and rdfs:label (Issue #2807), but no body links
        expect(triples.length).toBe(3);
        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );
        expect(bodyLinkTriples.length).toBe(0);
      });

      it("should handle notes without body content", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---
`;

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        expect(bodyLinkTriples.length).toBe(0);
      });

      it("should deduplicate body wikilinks", async () => {
        const frontmatter = {
          exo__Asset_label: "Test Note",
        };

        const fileContent = `---
exo__Asset_label: Test Note
---

See [[Note A]], then [[Note A]] again, and [[Note A]] once more.
`;

        const targetFile: IFile = {
          path: "Note A.md",
          basename: "Note A",
          name: "Note A.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue(fileContent);
        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const triples = await converter.convertNote(file);

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        // Should only have 1 triple for Note A (deduplicated)
        expect(bodyLinkTriples.length).toBe(1);
      });
    });

    describe("convertVault with body wikilinks", () => {
      it("should index body wikilinks for all files in vault", async () => {
        const file1: IFile = {
          path: "note1.md",
          basename: "note1",
          name: "note1.md",
          parent: null,
        };

        const file2: IFile = {
          path: "note2.md",
          basename: "note2",
          name: "note2.md",
          parent: null,
        };

        mockVault.getAllFiles.mockReturnValue([file1, file2]);

        mockVault.getFrontmatter.mockReturnValue({
          exo__Asset_label: "Test",
        });

        mockVault.read.mockImplementation(async (f) => {
          if (f.path === "note1.md") {
            return "---\nexo__Asset_label: Test\n---\n\nLink to [[Target A]]";
          }
          return "---\nexo__Asset_label: Test\n---\n\nLink to [[Target B]]";
        });

        mockVault.getFirstLinkpathDest.mockReturnValue(null);

        const triples = await converter.convertVault();

        const bodyLinkTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_bodyLink")
        );

        expect(bodyLinkTriples.length).toBe(2);
        expect(
          bodyLinkTriples.some((t) => (t.object as Literal).value === "Target A")
        ).toBe(true);
        expect(
          bodyLinkTriples.some((t) => (t.object as Literal).value === "Target B")
        ).toBe(true);
      });
    });
  });

  // Issue #1366: Exo 0.0.3 file format support
  describe("Exo 0.0.3 format support (Issue #1366)", () => {
    const file: IFile = {
      path: "exo003/test-file.md",
      basename: "test-file",
      name: "test-file.md",
      parent: null,
    };

    describe("format detection", () => {
      it("should detect Exo 0.0.3 anchor format", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Anchor,
          uri: "https://exocortex.my/ontology/ems#Task",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // Should generate owl:sameAs triples for anchor
        const sameAsTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("owl#sameAs")
        );
        expect(sameAsTriples.length).toBe(2); // bidirectional sameAs
      });

      it("should detect Exo 0.0.3 namespace format", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Namespace,
          uri: "https://exocortex.my/ontology/ems#",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // Namespace files don't generate domain triples — only the
        // RFC 1ce2a226 Phase 3a `exo:Asset_filename` derived triple.
        expect(triples.length).toBe(1);
        const filenameTriple = triples[0];
        expect((filenameTriple.predicate as IRI).value).toBe(
          "https://exocortex.my/ontology/exo#Asset_filename",
        );
      });

      it("should detect Exo 0.0.3 blank_node format", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.BlankNode,
          uri: "_:blank123",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // Should generate owl:sameAs triple to blank node
        const sameAsTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("owl#sameAs")
        );
        expect(sameAsTriples.length).toBe(1);
        expect(sameAsTriples[0].object).toBeInstanceOf(BlankNode);
      });

      it("should fallback to legacy format for non-Exo003 frontmatter", async () => {
        const frontmatter: IFrontmatter = {
          exo__Asset_label: "Legacy Note",
          exo__Instance_class: ["[[ems__Task]]"],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // Should process as legacy format (with Asset_filename)
        const labelTriple = triples.find((t) =>
          (t.predicate as IRI).value.includes("Asset_label")
        );
        expect(labelTriple).toBeDefined();
        expect((labelTriple!.object as Literal).value).toBe("Legacy Note");
      });
    });

    describe("anchor file conversion", () => {
      it("should create bidirectional owl:sameAs triples", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Anchor,
          uri: "https://exocortex.my/ontology/ems#Meeting",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // 2 bidirectional owl:sameAs + 1 RFC 1ce2a226 Phase 3a filename triple
        expect(triples.length).toBe(3);

        // File IRI -> Anchor URI (owl:sameAs to anchor URI as object)
        const fileToUri = triples.find(
          (t) =>
            (t.subject as IRI).value.includes("obsidian://vault/") &&
            t.object instanceof IRI &&
            (t.object as IRI).value === "https://exocortex.my/ontology/ems#Meeting",
        );
        expect(fileToUri).toBeDefined();

        // Anchor URI -> File IRI
        const uriToFile = triples.find((t) =>
          (t.subject as IRI).value === "https://exocortex.my/ontology/ems#Meeting"
        );
        expect(uriToFile).toBeDefined();
        expect((uriToFile!.object as IRI).value).toContain("obsidian://vault/");
      });
    });

    describe("statement file conversion", () => {
      it("should convert statement with URI references to triple", async () => {
        const statementFile: IFile = {
          path: "exo003/statement-1.md",
          basename: "statement-1",
          name: "statement-1.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Statement,
          subject: "[[anchor-subject]]",
          predicate: "[[anchor-predicate]]",
          object: "[[anchor-object]]",
        };

        const anchorSubject: IFile = {
          path: "exo003/anchor-subject.md",
          basename: "anchor-subject",
          name: "anchor-subject.md",
          parent: null,
        };
        const anchorPredicate: IFile = {
          path: "exo003/anchor-predicate.md",
          basename: "anchor-predicate",
          name: "anchor-predicate.md",
          parent: null,
        };
        const anchorObject: IFile = {
          path: "exo003/anchor-object.md",
          basename: "anchor-object",
          name: "anchor-object.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockImplementation((f) => {
          if (f === statementFile) return frontmatter;
          if (f === anchorSubject) return {
            metadata: Exo003MetadataType.Anchor,
            uri: "https://example.org/subject",
          };
          if (f === anchorPredicate) return {
            metadata: Exo003MetadataType.Anchor,
            uri: "https://example.org/predicate",
          };
          if (f === anchorObject) return {
            metadata: Exo003MetadataType.Anchor,
            uri: "https://example.org/object",
          };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath) => {
          if (linkpath === "anchor-subject") return anchorSubject;
          if (linkpath === "anchor-predicate") return anchorPredicate;
          if (linkpath === "anchor-object") return anchorObject;
          return null;
        });

        const triples = await converter.convertNote(statementFile);

        // statement triple + file reference triple + RFC 1ce2a226 Phase 3a filename
        expect(triples.length).toBe(3);

        const statementTriple = triples.find((t) =>
          (t.subject as IRI).value === "https://example.org/subject"
        );
        expect(statementTriple).toBeDefined();
        expect((statementTriple!.predicate as IRI).value).toBe("https://example.org/predicate");
        expect((statementTriple!.object as IRI).value).toBe("https://example.org/object");
      });

      it("should handle statement with inline URIs (not wikilinks)", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Statement,
          subject: "https://example.org/subject",
          predicate: "https://example.org/predicate",
          object: "https://example.org/object",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.getFirstLinkpathDest.mockReturnValue(null);

        const triples = await converter.convertNote(file);

        // statement triple + reverse anchor triple + RFC 1ce2a226 Phase 3a filename
        expect(triples.length).toBe(3);

        const statementTriple = triples.find((t) =>
          (t.subject as IRI).value === "https://example.org/subject"
        );
        expect(statementTriple).toBeDefined();
      });
    });

    describe("body file conversion", () => {
      it("should convert body file to literal triple", async () => {
        const bodyFile: IFile = {
          path: "exo003/body-1.md",
          basename: "body-1",
          name: "body-1.md",
          parent: null,
        };

        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Body,
          subject: "[[anchor-subject]]",
          predicate: "[[anchor-predicate]]",
        };

        const anchorSubject: IFile = {
          path: "exo003/anchor-subject.md",
          basename: "anchor-subject",
          name: "anchor-subject.md",
          parent: null,
        };
        const anchorPredicate: IFile = {
          path: "exo003/anchor-predicate.md",
          basename: "anchor-predicate",
          name: "anchor-predicate.md",
          parent: null,
        };

        const bodyContent = `---
metadata: body
subject: "[[anchor-subject]]"
predicate: "[[anchor-predicate]]"
---

This is the body content of the note.
It can contain **markdown** formatting.
`;

        mockVault.getFrontmatter.mockImplementation((f) => {
          if (f === bodyFile) return frontmatter;
          if (f === anchorSubject) return {
            metadata: Exo003MetadataType.Anchor,
            uri: "https://example.org/subject",
          };
          if (f === anchorPredicate) return {
            metadata: Exo003MetadataType.Anchor,
            uri: "https://example.org/description",
          };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath) => {
          if (linkpath === "anchor-subject") return anchorSubject;
          if (linkpath === "anchor-predicate") return anchorPredicate;
          return null;
        });

        mockVault.read.mockResolvedValue(bodyContent);

        const triples = await converter.convertNote(bodyFile);

        // body triple + file reference triple + RFC 1ce2a226 Phase 3a filename
        expect(triples.length).toBe(3);

        const bodyTriple = triples.find((t) =>
          (t.subject as IRI).value === "https://example.org/subject"
        );
        expect(bodyTriple).toBeDefined();
        expect((bodyTriple!.predicate as IRI).value).toBe("https://example.org/description");
        expect(bodyTriple!.object).toBeInstanceOf(Literal);
        expect((bodyTriple!.object as Literal).value).toContain("This is the body content");
      });
    });

    describe("reference resolution", () => {
      it("should resolve wikilinks to anchor URIs", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Statement,
          subject: "[[my-anchor]]",
          predicate: "https://example.org/predicate",
          object: "https://example.org/object",
        };

        const anchorFile: IFile = {
          path: "exo003/my-anchor.md",
          basename: "my-anchor",
          name: "my-anchor.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockImplementation((f) => {
          if (f === file) return frontmatter;
          if (f === anchorFile) return {
            metadata: Exo003MetadataType.Anchor,
            uri: "https://example.org/my-resolved-anchor",
          };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath) => {
          if (linkpath === "my-anchor") return anchorFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const statementTriple = triples.find((t) =>
          (t.subject as IRI).value === "https://example.org/my-resolved-anchor"
        );
        expect(statementTriple).toBeDefined();
      });

      it("should resolve wikilinks to blank nodes", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Statement,
          subject: "[[my-blank-node]]",
          predicate: "https://example.org/predicate",
          object: "https://example.org/object",
        };

        const blankNodeFile: IFile = {
          path: "exo003/my-blank-node.md",
          basename: "my-blank-node",
          name: "my-blank-node.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockImplementation((f) => {
          if (f === file) return frontmatter;
          if (f === blankNodeFile) return {
            metadata: Exo003MetadataType.BlankNode,
            uri: "_:b1",
          };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath) => {
          if (linkpath === "my-blank-node") return blankNodeFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const statementTriple = triples.find((t) =>
          t.subject instanceof BlankNode
        );
        expect(statementTriple).toBeDefined();
      });

      it("should fall back to file IRI for non-Exo003 targets", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Statement,
          subject: "[[legacy-file]]",
          predicate: "https://example.org/predicate",
          object: "https://example.org/object",
        };

        const legacyFile: IFile = {
          path: "legacy/legacy-file.md",
          basename: "legacy-file",
          name: "legacy-file.md",
          parent: null,
        };

        mockVault.getFrontmatter.mockImplementation((f) => {
          if (f === file) return frontmatter;
          if (f === legacyFile) return {
            exo__Asset_label: "Legacy Asset",
          };
          return null;
        });

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath) => {
          if (linkpath === "legacy-file") return legacyFile;
          return null;
        });

        const triples = await converter.convertNote(file);

        const statementTriple = triples.find((t) =>
          (t.subject as IRI).value.includes("obsidian://vault/legacy/legacy-file.md")
        );
        expect(statementTriple).toBeDefined();
      });
    });

    describe("invalid Exo 0.0.3 files", () => {
      it("emits filename only (no domain triples) for invalid Exo 0.0.3 frontmatter", async () => {
        // RFC 1ce2a226 Phase 3a: filename is path-derived and always emitted
        // when frontmatter is present, even if Exo 0.0.3 validation fails.
        // Domain triples are still skipped — only the filename remains.
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Anchor,
          // missing uri - invalid
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        expect(triples.length).toBe(1);
        expect((triples[0].predicate as IRI).value).toBe(
          "https://exocortex.my/ontology/exo#Asset_filename",
        );
      });

      it("emits filename only (no domain triples) for statement with forbidden properties", async () => {
        const frontmatter: IFrontmatter = {
          metadata: Exo003MetadataType.Statement,
          subject: "[[subject]]",
          predicate: "[[predicate]]",
          object: "[[object]]",
          uid: "forbidden-property", // Not allowed in Exo 0.0.3
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);

        const triples = await converter.convertNote(file);

        // Domain skipped, filename retained per RFC 1ce2a226 Phase 3a.
        expect(triples.length).toBe(1);
        expect((triples[0].predicate as IRI).value).toBe(
          "https://exocortex.my/ontology/exo#Asset_filename",
        );
      });
    });

    describe("convertVault with mixed formats", () => {
      it("should handle vault with both legacy and Exo 0.0.3 files", async () => {
        const legacyFile: IFile = {
          path: "legacy-note.md",
          basename: "legacy-note",
          name: "legacy-note.md",
          parent: null,
        };

        const exo003File: IFile = {
          path: "exo003/anchor.md",
          basename: "anchor",
          name: "anchor.md",
          parent: null,
        };

        mockVault.getAllFiles.mockReturnValue([legacyFile, exo003File]);

        mockVault.getFrontmatter.mockImplementation((f) => {
          if (f.path === "legacy-note.md") {
            return {
              exo__Asset_label: "Legacy Note",
            };
          }
          if (f.path === "exo003/anchor.md") {
            return {
              metadata: Exo003MetadataType.Anchor,
              uri: "https://example.org/anchor",
            };
          }
          return null;
        });

        const triples = await converter.convertVault();

        // Should have triples from both legacy and Exo 0.0.3 files
        const legacyTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_label")
        );
        const exo003Triples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("owl#sameAs")
        );

        expect(legacyTriples.length).toBe(1);
        expect(exo003Triples.length).toBe(2); // bidirectional sameAs
      });
    });
  });

  // Issue #2102: Dual storage for UUID-based wikilinks
  describe("Dual storage for UUID-based wikilinks (Issue #2102)", () => {
    const file: IFile = {
      path: "test-note.md",
      basename: "test-note",
      name: "test-note.md",
      parent: null,
    };

    describe("isUUID helper method", () => {
      it("should detect valid lowercase UUIDs", () => {
        expect(converter.isUUID("e3347bcf-bb50-4fb7-9064-14266469384b")).toBe(true);
        expect(converter.isUUID("f2dccb6a-802d-48d3-8e8a-2c4264197692")).toBe(true);
        expect(converter.isUUID("2d369bb0-159f-4639-911d-ec2c585e8d00")).toBe(true);
      });

      it("should detect valid uppercase UUIDs", () => {
        expect(converter.isUUID("E3347BCF-BB50-4FB7-9064-14266469384B")).toBe(true);
      });

      it("should detect valid mixed-case UUIDs", () => {
        expect(converter.isUUID("e3347BCF-bb50-4FB7-9064-14266469384b")).toBe(true);
      });

      it("should reject non-UUID strings", () => {
        expect(converter.isUUID("not-a-uuid")).toBe(false);
        expect(converter.isUUID("ems__Task")).toBe(false);
        expect(converter.isUUID("My Document")).toBe(false);
        expect(converter.isUUID("123")).toBe(false);
        expect(converter.isUUID("")).toBe(false);
      });

      it("should reject UUIDs without dashes", () => {
        expect(converter.isUUID("e3347bcfbb504fb7906414266469384b")).toBe(false);
      });

      it("should reject UUIDs with wrong format", () => {
        expect(converter.isUUID("e3347bcf-bb50-4fb7-9064-14266469384")).toBe(false); // too short
        expect(converter.isUUID("e3347bcf-bb50-4fb7-9064-14266469384bb")).toBe(false); // too long
        expect(converter.isUUID("g3347bcf-bb50-4fb7-9064-14266469384b")).toBe(false); // invalid char
      });
    });

    describe("valueToRDFObjects dual storage", () => {
      it("should return array with IRI and Literal for UUID wikilink when file exists", async () => {
        const uuid = "e3347bcf-bb50-4fb7-9064-14266469384b";
        const targetFile: IFile = {
          path: `03 Knowledge/kitelev/${uuid}.md`,
          basename: uuid,
          name: `${uuid}.md`,
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          exo__Asset_prototype: `[[${uuid}]]`,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        // Find triples for exo__Asset_prototype
        const prototypeTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_prototype")
        );

        // Should have 2 triples: one with IRI (file reference), one with Literal (UUID)
        expect(prototypeTriples.length).toBe(2);

        // One should be an IRI (file path)
        const iriTriple = prototypeTriples.find((t) => t.object instanceof IRI);
        expect(iriTriple).toBeDefined();
        expect((iriTriple!.object as IRI).value).toContain("obsidian://vault/");
        expect((iriTriple!.object as IRI).value).toContain(uuid);

        // One should be a Literal (UUID string)
        const literalTriple = prototypeTriples.find((t) => t.object instanceof Literal);
        expect(literalTriple).toBeDefined();
        expect((literalTriple!.object as Literal).value).toBe(uuid);
      });

      it("should return array with single IRI for non-UUID wikilink", async () => {
        const targetFile: IFile = {
          path: "Development.md",
          basename: "Development",
          name: "Development.md",
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          ems__Effort_area: "[[Development]]",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        // Find triples for ems__Effort_area
        const areaTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Effort_area")
        );

        // Should have 1 triple (non-UUID wikilink)
        expect(areaTriples.length).toBe(1);
        expect(areaTriples[0].object).toBeInstanceOf(IRI);
        expect((areaTriples[0].object as IRI).value).toContain("obsidian://vault/Development.md");
      });

      it("should store UUID literal without brackets when extracting from wikilink", async () => {
        const uuid = "f2dccb6a-802d-48d3-8e8a-2c4264197692";
        const targetFile: IFile = {
          path: `inbox/${uuid}.md`,
          basename: uuid,
          name: `${uuid}.md`,
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          exo__Asset_prototype: `[[${uuid}]]`,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        const prototypeTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_prototype")
        );

        const literalTriple = prototypeTriples.find((t) => t.object instanceof Literal);
        expect(literalTriple).toBeDefined();
        // UUID should be stored without the wikilink brackets
        expect((literalTriple!.object as Literal).value).toBe(uuid);
        expect((literalTriple!.object as Literal).value).not.toContain("[[");
        expect((literalTriple!.object as Literal).value).not.toContain("]]");
      });

      it("should handle array of UUID wikilinks", async () => {
        const uuid1 = "e3347bcf-bb50-4fb7-9064-14266469384b";
        const uuid2 = "f2dccb6a-802d-48d3-8e8a-2c4264197692";

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === uuid1) {
            return {
              path: `knowledge/${uuid1}.md`,
              basename: uuid1,
              name: `${uuid1}.md`,
              parent: null,
            };
          }
          if (linkpath === uuid2) {
            return {
              path: `knowledge/${uuid2}.md`,
              basename: uuid2,
              name: `${uuid2}.md`,
              parent: null,
            };
          }
          return null;
        });

        const frontmatter: IFrontmatter = {
          exo__Asset_references: [`[[${uuid1}]]`, `[[${uuid2}]]`],
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        const referenceTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_references")
        );

        // Fix #ff3858e5: non-prototype predicates emit single IRI per UUID wikilink.
        // 2 UUIDs * 1 triple = 2 triples (dual-storage only for exo__Asset_prototype)
        expect(referenceTriples.length).toBe(2);

        const iriTriples = referenceTriples.filter((t) => t.object instanceof IRI);
        const literalTriples = referenceTriples.filter((t) => t.object instanceof Literal);

        expect(iriTriples.length).toBe(2);
        expect(literalTriples.length).toBe(0);

        // Verify each file IRI references the correct UUID path
        const iriValues = iriTriples.map((t) => (t.object as IRI).value);
        expect(iriValues.some((v) => v.includes(uuid1))).toBe(true);
        expect(iriValues.some((v) => v.includes(uuid2))).toBe(true);
      });

      it("should emit single synthesised IRI for UUID wikilink when target file doesn't exist", async () => {
        // RFC 4724eb62 Phase A: UUID-form wikilinks emit synthesised vault-path
        // IRI (dangling link) when target file is missing, not Literal.
        // Non-UUID wikilinks remain Literal — see Phase A scope tests in
        // NoteToRDFConverter.uniform-wikilink.test.ts.
        const uuid = "e3347bcf-bb50-4fb7-9064-14266469384b";

        // File not found
        mockVault.getFirstLinkpathDest.mockReturnValue(null);

        const frontmatter: IFrontmatter = {
          exo__Asset_prototype: `[[${uuid}]]`,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        const prototypeTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_prototype")
        );

        expect(prototypeTriples.length).toBe(1);
        expect(prototypeTriples[0].object).toBeInstanceOf(IRI);
        expect((prototypeTriples[0].object as IRI).value).toBe(
          `obsidian://vault/${uuid}.md`
        );
      });

      // Issue #2489: Verify dual storage with display name wikilink syntax
      it("should produce both IRI and Literal for [[uuid|Display Name]] syntax", async () => {
        const uuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
        const displayName = "My Prototype Template";
        const targetFile: IFile = {
          path: `03 Knowledge/prototypes/${uuid}.md`,
          basename: uuid,
          name: `${uuid}.md`,
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          exo__Asset_prototype: `[[${uuid}|${displayName}]]`,
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        const prototypeTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Asset_prototype")
        );

        // Display name syntax should still produce dual storage (IRI + UUID Literal)
        expect(prototypeTriples.length).toBe(2);

        const iriTriple = prototypeTriples.find((t) => t.object instanceof IRI);
        expect(iriTriple).toBeDefined();
        expect((iriTriple!.object as IRI).value).toContain(uuid);

        const literalTriple = prototypeTriples.find((t) => t.object instanceof Literal);
        expect(literalTriple).toBeDefined();
        // UUID should be stored as pure UUID (no display name, no pipes)
        expect((literalTriple!.object as Literal).value).toBe(uuid);
        expect((literalTriple!.object as Literal).value).not.toContain("|");
        expect((literalTriple!.object as Literal).value).not.toContain(displayName);
      });

      // Issue #2489: SPARQL query by UUID literal should find instance
      it("should enable SPARQL query by UUID literal to find the instance", async () => {
        const uuid = "b2c3d4e5-f6a7-8901-bcde-f12345678901";
        const targetFile: IFile = {
          path: `03 Knowledge/prototypes/${uuid}.md`,
          basename: uuid,
          name: `${uuid}.md`,
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          exo__Asset_prototype: `[[${uuid}]]`,
          exo__Asset_label: "Task Instance From Prototype",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        // Verify that a Literal triple with the UUID value exists
        const literalTriple = triples.find(
          (t) =>
            (t.predicate as IRI).value.includes("Asset_prototype") &&
            t.object instanceof Literal &&
            (t.object as Literal).value === uuid
        );

        expect(literalTriple).toBeDefined();

        // This Literal triple is what enables SPARQL queries like:
        // SELECT ?s WHERE { ?s exo:Asset_prototype "b2c3d4e5-f6a7-8901-bcde-f12345678901" }
        // Without it, only IRI-based queries would work.
        expect((literalTriple!.object as Literal).value).toBe(uuid);
      });

      // Issue #2489: Display name syntax with SPARQL query
      it("should enable SPARQL query by UUID literal for [[uuid|Name]] syntax", async () => {
        const uuid = "c3d4e5f6-a7b8-9012-cdef-123456789012";
        const displayName = "Weekly Review Template";
        const targetFile: IFile = {
          path: `03 Knowledge/prototypes/${uuid}.md`,
          basename: uuid,
          name: `${uuid}.md`,
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          exo__Asset_prototype: `[[${uuid}|${displayName}]]`,
          exo__Asset_label: "My Weekly Review",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        // Must produce a UUID literal triple even with display name syntax
        const literalTriple = triples.find(
          (t) =>
            (t.predicate as IRI).value.includes("Asset_prototype") &&
            t.object instanceof Literal &&
            (t.object as Literal).value === uuid
        );

        expect(literalTriple).toBeDefined();
        expect((literalTriple!.object as Literal).value).toBe(uuid);
      });

      // Issue #2489: Edge case — non-UUID wikilink with display name should NOT produce dual storage
      it("should not produce dual storage for non-UUID wikilink with display name", async () => {
        const targetFile: IFile = {
          path: "Projects/My Project.md",
          basename: "My Project",
          name: "My Project.md",
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockReturnValue(targetFile);

        const frontmatter: IFrontmatter = {
          ems__Effort_parent: "[[My Project|Current Project]]",
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        const parentTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("Effort_parent")
        );

        // Non-UUID wikilink should only produce IRI, no Literal dual storage
        expect(parentTriples.length).toBe(1);
        expect(parentTriples[0].object).toBeInstanceOf(IRI);
      });

      it("should strip alias from wikilink before resolving file (Issue #2693)", async () => {
        const commandFile: IFile = {
          path: "03 Knowledge/commands/cmd-remove-start-timestamp.md",
          basename: "cmd-remove-start-timestamp",
          name: "cmd-remove-start-timestamp.md",
          parent: null,
        };

        mockVault.getFirstLinkpathDest.mockImplementation((linkpath: string) => {
          if (linkpath === "cmd-remove-start-timestamp") return commandFile;
          return null;
        });

        const frontmatter: IFrontmatter = {
          exocmd__CommandBinding_command: '[[cmd-remove-start-timestamp|Remove Start Timestamp]]',
        };

        mockVault.getFrontmatter.mockReturnValue(frontmatter);
        mockVault.read.mockResolvedValue("---\nsome: yaml\n---\n");

        const triples = await converter.convertNote(file);

        expect(mockVault.getFirstLinkpathDest).toHaveBeenCalledWith(
          "cmd-remove-start-timestamp",
          expect.any(String),
        );

        const commandTriples = triples.filter((t) =>
          (t.predicate as IRI).value.includes("CommandBinding_command")
        );

        expect(commandTriples.length).toBeGreaterThanOrEqual(1);
        expect(commandTriples[0].object).toBeInstanceOf(IRI);
      });
    });
  });
});
