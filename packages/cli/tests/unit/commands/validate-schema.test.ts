import { jest } from "@jest/globals";
import { Command } from "commander";
import { mkdirSync, writeFileSync } from "fs";

// Mock exocortex (heavy dependency)
import type { Severity, Violation } from "@kitelev/exocortex-core";

// #4461: the block predicate now lives in core and the SUT imports it from the
// barrel, so this explicit-export mock must provide it. Imported from SOURCE,
// like `parseYamlFrontmatterTolerant` above/below: a stub would answer "no
// block" and the mock would stop mirroring production (test-fixture-realism).
import {
  matchFrontmatterBlock,
  frontmatterBlockBody,
  leadingBomLength,
} from "../../../../core/src/utilities/frontmatterBlock.js";
// ems__Bug 7688ef23: `wikilinkRewriter.ts` (loaded via FileSystemVaultAdapter)
// takes the rename-to-uid rewrite from core — the REAL function, not a mirror.
import { rewriteWikilinksInContent } from "../../../../core/src/utilities/wikilinkRewrite.js";

// Use the same constructors as the shared hierarchy for its instanceof checks.
import { IRI } from "../../../../core/src/domain/models/rdf/IRI.js";
import { Literal } from "../../../../core/src/domain/models/rdf/Literal.js";
import {
  NAMESPACE_PREFIX_MAP as prefixes,
  TripleClassHierarchy as Hierarchy,
  domainToAlgebraTriples as convertTriples,
  labelToOntologyIRI as resolveLabel,
} from "../../../../core/src/services/TripleClassHierarchy.js";

jest.unstable_mockModule("@kitelev/exocortex-core", () => ({
  NAMESPACE_PREFIX_MAP: prefixes,
  TripleClassHierarchy: Hierarchy,
  domainToAlgebraTriples: convertTriples,
  labelToOntologyIRI: resolveLabel,
  rewriteWikilinksInContent,
  matchFrontmatterBlock,
  frontmatterBlockBody,
  leadingBomLength,
  InMemoryTripleStore: jest.fn(),
  ExoQLParser: jest.fn(),
  ExoQLAlgebraTranslator: jest.fn(),
  AlgebraOptimizer: jest.fn(),
  ExoQLQueryExecutor: jest.fn(),
  NoteToRDFConverter: jest.fn(),
  Triple: jest.fn(),
  SPARQL_PREFIXES: "",
  // SHACL-lite validation
  ShapeLoader: { loadFromVaultFS: jest.fn().mockResolvedValue({ getAll: jest.fn().mockReturnValue([]) }) },
  ShaclShapeRegistry: jest.fn().mockImplementation(() => ({})),
  shaclValidate: jest.fn().mockReturnValue({ conforms: true, violations: [] }),
  // ems__Bug ffa387eb — validate-schema imports it for the focus-scoped shapes
  // run (`focusedTriples`); the factory enumerates named exports, so the ESM
  // link fails without it. Shape stub: no fixture here runs a focused run.
  shaclExtractUidFromIRI: jest.fn().mockReturnValue(null),
  // req 00e8079e — termIriCollisions (reached via validate-schema) resolves the
  // label predicate through Namespace rather than hardcoding the IRI, so the ESM
  // link needs this export too (see the note above about named exports).
  Namespace: {
    EXO: { term: (local: string) => ({ value: `https://exocortex.my/ontology/exo#${local}` }) },
    // ⛔ `fromTermIRI` is stubbed too, not just `EXO.term`: termIriCollisions
    // calls BOTH. Omitting it (the shape until review round 3) is latent only
    // while no fixture here feeds an IRI-valued `exo__Asset_label` — the first
    // one that does fails with `Namespace.fromTermIRI is not a function`, far
    // from its cause. Mirrors the real contract's DIRECTION: term IRIs in,
    // file IRIs and other schemes out.
    fromTermIRI: (iri: string) => {
      const m = /^(https?:\/\/[^#]*[#/])([^#/]+)$/.exec(iri);
      return m ? { namespace: { iri: { value: m[1] } }, localName: m[2] } : null;
    },
  },
  // Ticket e3bac7b5: validate-schema reads the vault IRI scheme from core
  // instead of hardcoding a third copy of the literal in this package. These
  // factories enumerate named exports, so the ESM link needs it here too —
  // the omission fails LOUDLY ("does not provide an export named
  // 'OBSIDIAN_VAULT_SCHEME'"), which is how it was caught.
  OBSIDIAN_VAULT_SCHEME: "obsidian://vault/",
  DomainIRI: IRI,
  DomainBlankNode: class { constructor(public id: string) {} },
  DomainLiteral: Literal,
  DomainTriple: class {
    constructor(public subject: unknown, public predicate: unknown, public object: unknown) {}
  },
  // M1.5: the `validate vault` subcommand (registered on the validate parent
  // command this test imports) pulls validate-vault.ts → CachingNodeFsAdapter →
  // NodeFsAdapter into the static graph. ESM-linking the mocked core therefore
  // requires every named export that graph references, or the suite fails to
  // load ("does not provide an export named 'FileAlreadyExistsError'").
  FileAlreadyExistsError: class FileAlreadyExistsError extends Error {},
  FileNotFoundError: class FileNotFoundError extends Error {},
  VaultCheckRunner: jest.fn(),
  createDefaultCheckRegistry: jest.fn(),
  KNOWN_CHECK_IDS: new Set<string>(),
  extractAssetReference: jest.fn(),
  readEnabledCheckIds: jest.fn(() => []),
  // #3800: NodeFsAdapter (pulled into the graph via validate-vault →
  // CachingNodeFsAdapter) now imports this — must be a named export or the
  // mocked-core ESM link fails. Not exercised here (validateFile uses the
  // regex extractFrontmatter + real js-yaml detectUnparseableFrontmatter).
  parseYamlFrontmatterTolerant: jest.fn(),
  // req 2a020489: FileSystemVaultAdapter (in the graph) now imports this for
  // `updateFrontmatter`. Not exercised here → a shape-stub satisfies the ESM
  // named-import binding.
  FrontmatterService: { applyPatch: jest.fn() },
}));

// Mock fs-extra (CacheManager dependency)
jest.unstable_mockModule("fs-extra", () => ({
  default: {
    readFile: jest.fn(),
    writeFile: jest.fn(),
    pathExists: jest.fn(),
    ensureDir: jest.fn(),
    stat: jest.fn(),
    rename: jest.fn(),
    remove: jest.fn(),
  },
}));

// Mock CacheManager
jest.unstable_mockModule("../../../src/cache/CacheManager.js", () => ({
  CacheManager: jest.fn(() => ({
    loadOrBuild: jest.fn(() => ({ triples: [], cacheHit: false })),
    validateVault: jest.fn(() => []),
  })),
}));

const {
  validateSchemaCommand,
  NON_ONTOLOGY_KEYS,
  NAMESPACE_PREFIX_MAP,
  extractFrontmatter,
  hasKnownPrefix,
  keyToURI,
  uriToKey,
  classifyKeys,
  validateFile,
  detectUnparseableFrontmatter,
  extractPropertyNameFromURI,
  TripleClassHierarchy,
  labelToOntologyIRI,
  domainToAlgebraTriples,
  buildEARLReport,
  runShapesValidation,
  applyLegacyExceptionFilter,
} = await import("../../../src/commands/validate-schema.js");

// Import real DomainIRI/DomainLiteral so instanceof checks in applyLegacyExceptionFilter work
const { DomainIRI, DomainLiteral } = await import("@kitelev/exocortex-core");

const TMP_DIR = "/tmp/validate-schema-test-" + Date.now();

beforeAll(() => {
  mkdirSync(TMP_DIR, { recursive: true });
});

/**
 * Issue #2713: Tests for validate schema CLI command
 */
describe("Issue #2713: validate schema command", () => {
  describe("command registration", () => {
    it("should create a command with name 'schema'", () => {
      const cmd = validateSchemaCommand();
      expect(cmd).toBeInstanceOf(Command);
      expect(cmd.name()).toBe("schema");
    });

    it("should have a description mentioning schema or ontology", () => {
      const cmd = validateSchemaCommand();
      expect(cmd.description().toLowerCase()).toMatch(/schema|ontolog|frontmatter/);
    });

    it("should have --vault option with default value", () => {
      const cmd = validateSchemaCommand();
      const option = cmd.options.find((opt: any) => opt.long === "--vault");
      expect(option).toBeDefined();
      expect((option as any).mandatory).toBeFalsy();
      expect((option as any).defaultValue).toBeDefined();
    });

    it("should have --output option with default 'text'", () => {
      const cmd = validateSchemaCommand();
      const option = cmd.options.find((opt: any) => opt.long === "--output");
      expect(option).toBeDefined();
      expect((option as any).defaultValue).toBe("text");
    });

    it("should have --staged flag option", () => {
      const cmd = validateSchemaCommand();
      const option = cmd.options.find((opt: any) => opt.long === "--staged");
      expect(option).toBeDefined();
    });

    it("should have --use-cache flag option", () => {
      const cmd = validateSchemaCommand();
      const option = cmd.options.find((opt: any) => opt.long === "--use-cache");
      expect(option).toBeDefined();
    });

    it("should register exactly 7 options (--class for RFC 8e83442b T1.4)", () => {
      const cmd = validateSchemaCommand();
      expect(cmd.options).toHaveLength(7);
    });

    it("should register --shapes-mode option", () => {
      const cmd = validateSchemaCommand();
      const option = cmd.options.find((o) => o.long === "--shapes-mode");
      expect(option).toBeDefined();
    });

    it("should register --format option", () => {
      const cmd = validateSchemaCommand();
      const option = cmd.options.find((o) => o.long === "--format");
      expect(option).toBeDefined();
    });
  });

  describe("NON_ONTOLOGY_KEYS constant", () => {
    it("should include standard Obsidian keys", () => {
      expect(NON_ONTOLOGY_KEYS.has("aliases")).toBe(true);
      expect(NON_ONTOLOGY_KEYS.has("archived")).toBe(true);
      expect(NON_ONTOLOGY_KEYS.has("tags")).toBe(true);
      expect(NON_ONTOLOGY_KEYS.has("cssclasses")).toBe(true);
      expect(NON_ONTOLOGY_KEYS.has("publish")).toBe(true);
      expect(NON_ONTOLOGY_KEYS.has("share_link")).toBe(true);
    });

    it("should NOT include ontology property keys", () => {
      expect(NON_ONTOLOGY_KEYS.has("exo__Asset_uid")).toBe(false);
      expect(NON_ONTOLOGY_KEYS.has("ems__Effort_status")).toBe(false);
    });
  });

  describe("NAMESPACE_PREFIX_MAP constant", () => {
    it("should contain all standard Exocortex prefixes", () => {
      expect(NAMESPACE_PREFIX_MAP.has("exo__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("ems__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("ims__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("ztlk__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("lit__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("inbox__")).toBe(true);
    });

    it("should map to correct ontology URIs", () => {
      expect(NAMESPACE_PREFIX_MAP.get("ems__")).toBe("https://exocortex.my/ontology/ems#");
      expect(NAMESPACE_PREFIX_MAP.get("exo__")).toBe("https://exocortex.my/ontology/exo#");
    });

    it("should include extended prefixes (period, rdf, rdfs, owl)", () => {
      expect(NAMESPACE_PREFIX_MAP.has("period__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("rdf__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("rdfs__")).toBe(true);
      expect(NAMESPACE_PREFIX_MAP.has("owl__")).toBe(true);
    });
  });

  describe("extractPropertyNameFromURI()", () => {
    it("should extract property name from vault URI with named file", () => {
      expect(extractPropertyNameFromURI(
        "obsidian://vault/03%20Knowledge/ems/ems__Effort_status.md"
      )).toBe("ems__Effort_status");
    });

    it("should extract property name from URL-encoded URI", () => {
      expect(extractPropertyNameFromURI(
        "obsidian://vault/01%20Inbox/exo__Event_timestamp.md"
      )).toBe("exo__Event_timestamp");
    });

    it("should return null for UUID-only filenames", () => {
      expect(extractPropertyNameFromURI(
        "obsidian://vault/03%20Knowledge/ems/58add058-47fe-45da-ad92-40d77f31cc5e.md"
      )).toBeNull();
    });

    it("should return null for non-prefixed filenames", () => {
      expect(extractPropertyNameFromURI(
        "obsidian://vault/03%20Knowledge/notes/my-note.md"
      )).toBeNull();
    });
  });

  describe("extractFrontmatter()", () => {
    it("should extract keys from valid frontmatter", () => {
      const content = `---
exo__Asset_uid: some-uuid
ems__Effort_status: "[[draft]]"
aliases:
  - test
---
# Body content`;
      const result = extractFrontmatter(content);
      expect(result).not.toBeNull();
      expect(Object.keys(result as any)).toContain("exo__Asset_uid");
      expect(Object.keys(result as any)).toContain("ems__Effort_status");
      expect(Object.keys(result as any)).toContain("aliases");
    });

    it("should return null for files without frontmatter", () => {
      const content = "# Just a heading\n\nSome content.";
      expect(extractFrontmatter(content)).toBeNull();
    });

    it("should return empty object for empty frontmatter", () => {
      const content = "---\n---\n# Body";
      const result = extractFrontmatter(content);
      expect(result).not.toBeNull();
      expect(Object.keys(result as any)).toHaveLength(0);
    });

    it("should handle file with only whitelisted keys", () => {
      const content = `---
aliases:
  - test
tags:
  - foo
---`;
      const result = extractFrontmatter(content);
      expect(result).not.toBeNull();
      expect(Object.keys(result as any)).toContain("aliases");
      expect(Object.keys(result as any)).toContain("tags");
    });
  });

  describe("hasKnownPrefix()", () => {
    it("should return true for known Exocortex prefixes", () => {
      expect(hasKnownPrefix("exo__Asset_uid")).toBe(true);
      expect(hasKnownPrefix("ems__Effort_status")).toBe(true);
      expect(hasKnownPrefix("ims__Concept_broader")).toBe(true);
      expect(hasKnownPrefix("lit__WebPage_url")).toBe(true);
    });

    it("should return false for unknown prefixes", () => {
      expect(hasKnownPrefix("rfc__status")).toBe(false);
      expect(hasKnownPrefix("custom__field")).toBe(false);
      expect(hasKnownPrefix("aliases")).toBe(false);
    });
  });

  describe("keyToURI()", () => {
    it("should convert known-prefix keys to full URIs", () => {
      expect(keyToURI("ems__Effort_status")).toBe(
        "https://exocortex.my/ontology/ems#Effort_status"
      );
      expect(keyToURI("exo__Asset_uid")).toBe(
        "https://exocortex.my/ontology/exo#Asset_uid"
      );
    });

    it("should return null for unknown prefix keys", () => {
      expect(keyToURI("rfc__status")).toBeNull();
      expect(keyToURI("aliases")).toBeNull();
    });
  });

  describe("uriToKey()", () => {
    it("should convert ontology URIs back to frontmatter keys", () => {
      expect(uriToKey("https://exocortex.my/ontology/ems#Effort_status")).toBe(
        "ems__Effort_status"
      );
      expect(uriToKey("https://exocortex.my/ontology/exo#Asset_uid")).toBe(
        "exo__Asset_uid"
      );
    });

    it("should return null for unrecognized URIs", () => {
      expect(uriToKey("http://example.com/foo")).toBeNull();
    });
  });

  describe("classifyKeys()", () => {
    it("should separate ontology keys from unknown-prefix keys", () => {
      const { toValidate, unknownPrefix } = classifyKeys([
        "exo__Asset_uid",
        "ems__Effort_status",
        "rfc__status",
        "aliases",
        "custom__field",
      ]);
      expect(toValidate).toEqual(["exo__Asset_uid", "ems__Effort_status"]);
      expect(unknownPrefix).toEqual(["rfc__status", "custom__field"]);
    });

    it("should filter out NON_ONTOLOGY_KEYS", () => {
      const { toValidate, unknownPrefix } = classifyKeys([
        "aliases",
        "archived",
        "tags",
        "cssclasses",
      ]);
      expect(toValidate).toHaveLength(0);
      expect(unknownPrefix).toHaveLength(0);
    });

    it("should return empty arrays for empty input", () => {
      const { toValidate, unknownPrefix } = classifyKeys([]);
      expect(toValidate).toHaveLength(0);
      expect(unknownPrefix).toHaveLength(0);
    });
  });

  describe("validateFile()", () => {
    const declaredProperties = new Set([
      "https://exocortex.my/ontology/exo#Asset_uid",
      "https://exocortex.my/ontology/exo#Asset_label",
      "https://exocortex.my/ontology/exo#Asset_createdAt",
      "https://exocortex.my/ontology/exo#Instance_class",
      "https://exocortex.my/ontology/exo#Asset_isDefinedBy",
      "https://exocortex.my/ontology/ems#Effort_status",
    ]);

    it("should return no violations for valid file", () => {
      writeFileSync(
        `${TMP_DIR}/valid.md`,
        `---
exo__Asset_uid: some-uuid
ems__Effort_status: "[[draft]]"
aliases:
  - test
---
# Content`
      );

      const violations = validateFile(
        `${TMP_DIR}/valid.md`,
        "valid.md",
        declaredProperties
      );
      expect(violations).toHaveLength(0);
    });

    // #3800 (c) — surface files a strict YAML parser rejects (dup key) instead
    // of silently skipping them (previously found only by an external scan).
    it("should report a duplicated-key (unparseable) frontmatter file", () => {
      writeFileSync(
        `${TMP_DIR}/dupkey.md`,
        `---
exo__Asset_uid: some-uuid
exo__Asset_label: A
exo__Asset_label: B
---
# Content`
      );

      const violations = validateFile(
        `${TMP_DIR}/dupkey.md`,
        "dupkey.md",
        declaredProperties
      );

      const parseViolation = violations.find(
        (v) => v.property === "(frontmatter)"
      );
      expect(parseViolation).toBeDefined();
      expect(parseViolation!.reason).toContain("Unparseable YAML frontmatter");
      expect(parseViolation!.reason).toContain("duplicated mapping key");
      expect(parseViolation!.reason).toContain("repair-frontmatter");
    });

    it("detectUnparseableFrontmatter: dup key → reason; clean → null; no-fm → null", () => {
      expect(
        detectUnparseableFrontmatter("---\na: 1\na: 2\n---\nbody")
      ).toContain("duplicated mapping key");
      expect(
        detectUnparseableFrontmatter("---\na: 1\nb: 2\n---\nbody")
      ).toBeNull();
      expect(detectUnparseableFrontmatter("no frontmatter here")).toBeNull();
    });

    it("should report undeclared properties with known prefix", () => {
      writeFileSync(
        `${TMP_DIR}/undeclared.md`,
        `---
exo__Asset_uid: some-uuid
ems__Task_status: "[[draft]]"
---`
      );

      const violations = validateFile(
        `${TMP_DIR}/undeclared.md`,
        "undeclared.md",
        declaredProperties
      );
      expect(violations).toHaveLength(1);
      expect(violations[0].property).toBe("ems__Task_status");
      expect(violations[0].file).toBe("undeclared.md");
      expect(violations[0].reason).toContain("not declared in the ontology");
    });

    it("should report unknown prefix keys", () => {
      writeFileSync(
        `${TMP_DIR}/unknown-prefix.md`,
        `---
rfc__status: draft
---`
      );

      const violations = validateFile(
        `${TMP_DIR}/unknown-prefix.md`,
        "unknown-prefix.md",
        declaredProperties
      );
      expect(violations).toHaveLength(1);
      expect(violations[0].property).toBe("rfc__status");
      expect(violations[0].reason).toContain("Unknown namespace prefix");
    });

    it("should return empty array for file without frontmatter", () => {
      writeFileSync(`${TMP_DIR}/no-fm.md`, "# Just content");

      const violations = validateFile(
        `${TMP_DIR}/no-fm.md`,
        "no-fm.md",
        declaredProperties
      );
      expect(violations).toHaveLength(0);
    });

    it("should return empty array for file with only whitelisted keys", () => {
      writeFileSync(
        `${TMP_DIR}/whitelist-only.md`,
        `---
aliases:
  - test
tags:
  - foo
---`
      );

      const violations = validateFile(
        `${TMP_DIR}/whitelist-only.md`,
        "whitelist-only.md",
        declaredProperties
      );
      expect(violations).toHaveLength(0);
    });

    it("should return empty array for nonexistent file", () => {
      const violations = validateFile(
        "/tmp/nonexistent-file-xyz.md",
        "nonexistent-file-xyz.md",
        declaredProperties
      );
      expect(violations).toHaveLength(0);
    });
  });
});

/**
 * Issue #2713: Tests for validate parent command restructuring
 */
describe("Issue #2713: validate parent command", () => {
  let validateCommandFn: () => Command;

  beforeAll(async () => {
    const mod = await import("../../../src/commands/validate.js");
    validateCommandFn = mod.validateCommand;
  });

  it("should create validate parent command", () => {
    const cmd = validateCommandFn();
    expect(cmd).toBeInstanceOf(Command);
    expect(cmd.name()).toBe("validate");
  });

  it("should have 'schema' subcommand", () => {
    const cmd = validateCommandFn();
    const schemaCmd = cmd.commands.find((c: any) => c.name() === "schema");
    expect(schemaCmd).toBeDefined();
  });

  it("schema subcommand should have --staged option", () => {
    const cmd = validateCommandFn();
    const schemaCmd = cmd.commands.find((c: any) => c.name() === "schema") as any;
    expect(schemaCmd.options.find((o: any) => o.long === "--staged")).toBeDefined();
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// P1.6 Shapes-mode tests
// ──────────────────────────────────────────────────────────────────────────────

describe("P1.6 TripleClassHierarchy", () => {
  it("returns false when subClassMap is empty", () => {
    const hier = new TripleClassHierarchy([]);
    expect(hier.isSubClassOf("https://a.com/A", "https://a.com/B")).toBe(false);
  });

  it("is instantiated without errors from an empty array", () => {
    expect(() => new TripleClassHierarchy([])).not.toThrow();
  });
});

describe("P1.6 labelToOntologyIRI", () => {
  it("converts ims__Concept to ontology URI", () => {
    expect(labelToOntologyIRI("ims__Concept")).toBe("https://exocortex.my/ontology/ims#Concept");
  });

  it("converts exo__Asset to ontology URI", () => {
    expect(labelToOntologyIRI("exo__Asset")).toBe("https://exocortex.my/ontology/exo#Asset");
  });

  it("converts ems__Task to ontology URI", () => {
    expect(labelToOntologyIRI("ems__Task")).toBe("https://exocortex.my/ontology/ems#Task");
  });

  it("returns null for label without double-underscore", () => {
    expect(labelToOntologyIRI("SomePlainLabel")).toBeNull();
  });

  it("derives the canonical ontology URI for an unlisted lowercase prefix (Issue #3512)", () => {
    // Namespace-agnostic: prefixes absent from the curated NAMESPACE_PREFIX_MAP
    // resolve via the standard exocortex ontology pattern, mirroring
    // Namespace.forPrefix / NoteToRDFConverter's ad-hoc namespace derivation.
    expect(labelToOntologyIRI("unknown__Foo")).toBe("https://exocortex.my/ontology/unknown#Foo");
  });

  it("resolves the canonical person__Person to person#Person (Issue #3512)", () => {
    expect(labelToOntologyIRI("person__Person")).toBe("https://exocortex.my/ontology/person#Person");
  });

  it("returns null for a malformed (non-lowercase-leading) prefix", () => {
    expect(labelToOntologyIRI("Unknown__Foo")).toBeNull();
  });

  it("returns null for label with prefix only (no local name)", () => {
    expect(labelToOntologyIRI("ims__")).toBeNull();
  });
});

describe("P1.6 TripleClassHierarchy ontology URI resolution", () => {
  const RDFS_SUBCLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
  const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";

  function makeIRI(value: string) { return new DomainIRI(value); }
  function makeLiteral(value: string) { return new DomainLiteral(value); }
  function makeTriple(s: any, p: any, o: any) { return { subject: s, predicate: p, object: o }; }

  it("resolves isSubClassOf via ontology URIs when rdfs:label triples are present", () => {
    const conceptFileIri = "obsidian://vault/ims/ims-concept.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";

    const triples = [
      // rdfs:label for ims__Concept file
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
      // rdfs:label for exo__Asset file
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      // rdfs:subClassOf (file IRI based)
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    // Ontology URI-based check (the previously broken case)
    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ims#Concept",
      "https://exocortex.my/ontology/exo#Asset"
    )).toBe(true);

    // File IRI-based check still works
    expect(hier.isSubClassOf(conceptFileIri, assetFileIri)).toBe(true);
  });

  it("returns true when checking fileIRI against its own ontology URI (identity mapping)", () => {
    // exo__Instance_class [[UUID|ims__Concept]] → NoteToRDFConverter emits ims#Concept as class
    // But when another file references UUID, it may produce UUID-file-IRI as the type.
    // TripleClassHierarchy must also handle isSubClassOf("UUID-file-IRI", "ims#Concept").
    const conceptFileIri = "obsidian://vault/ims/dda12c48-1234.md";

    const triples = [
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
    ];

    const hier = new TripleClassHierarchy(triples);

    // fileIRI "is" ims#Concept because it declares rdfs:label "ims__Concept"
    expect(hier.isSubClassOf(conceptFileIri, "https://exocortex.my/ontology/ims#Concept")).toBe(true);
  });

  it("returns false for unrelated ontology URIs", () => {
    const hier = new TripleClassHierarchy([]);
    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ims#Concept",
      "https://exocortex.my/ontology/ems#Task"
    )).toBe(false);
  });

  it("resolves isSubClassOf via filename fallback when no rdfs:label triple exists", () => {
    // exo__Asset.md has no exo__Asset_label, so no rdfs:label triple
    // but filename "exo__Asset.md" can be decoded from the file IRI
    const conceptFileIri = "obsidian://vault/03%20Knowledge/ims/dda12c48-6886-4624-8710.md";
    const assetFileIri = "obsidian://vault/03%20Knowledge/exo/exo__Asset.md";

    const triples = [
      // UUID-named concept file has rdfs:label "ims__Concept"
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
      // Label-named asset file has no rdfs:label — fallback to filename
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ims#Concept",
      "https://exocortex.my/ontology/exo#Asset"
    )).toBe(true);
  });

  it("resolves transitive ontology URI hierarchy", () => {
    const conceptFileIri = "obsidian://vault/ims/concept.md";
    const assetFileIri = "obsidian://vault/exo/asset.md";
    const thingFileIri = "obsidian://vault/exo/thing.md";

    const triples = [
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(thingFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Thing")),
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(thingFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ims#Concept",
      "https://exocortex.my/ontology/exo#Thing"
    )).toBe(true);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Issue #3247: Metaclass inference (OWL Full punning)
// ──────────────────────────────────────────────────────────────────────────────
//
// Rule: ∀C: if `<C> rdf:type <Mc>` AND `<Mc> rdfs:subClassOf <Super>`,
//       then `<C> rdfs:subClassOf <Super>` (inferred).
//
// Concretely: any class file typed as `exo__Class` (the meta-class for
// classes) inherits exo__Class's own superclass declarations. Without
// this rule, class files that fail to declare `exo__Class_superClass`
// produce false sh:class violations for every instance, even though the
// chain is logically derivable from the metaclass declaration alone.

describe("Issue #3247 metaclass inference (OWL Full punning)", () => {
  const RDFS_SUBCLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
  const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";
  const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

  function makeIRI(value: string) { return new DomainIRI(value); }
  function makeLiteral(value: string) { return new DomainLiteral(value); }
  function makeTriple(s: any, p: any, o: any) { return { subject: s, predicate: p, object: o }; }

  it("propagates Class's superClass to instances of Class (file IRI scope)", () => {
    // TBox: exo__Class declares exo__Class_superClass -> exo__Asset
    // Class file: ems__Area is rdf:type exo__Class BUT has no own exo__Class_superClass
    // Expectation: ems__Area inherits exo__Asset as superClass via metaclass propagation.
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";
    const areaFileIri = "obsidian://vault/ems/ems-area.md";

    const triples = [
      // Labels so file IRIs map to ontology URIs
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDFS_LABEL), makeLiteral("ems__Area")),
      // exo__Class subClassOf exo__Asset (the metaclass-level declaration)
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      // ems__Area rdf:type exo__Class (without its own subClassOf declaration)
      makeTriple(makeIRI(areaFileIri), makeIRI(RDF_TYPE), makeIRI(classFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    // Pre-fix: false (no inferred edge). Post-fix: true (metaclass propagation).
    expect(hier.isSubClassOf(areaFileIri, assetFileIri)).toBe(true);
  });

  it("propagates via ontology URI scope as well", () => {
    // Same scenario but assert against ontology URIs (validator's range checks
    // typically compare ontology URIs, not file IRIs).
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";
    const areaFileIri = "obsidian://vault/ems/ems-area.md";

    const triples = [
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDFS_LABEL), makeLiteral("ems__Area")),
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDF_TYPE), makeIRI(classFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ems#Area",
      "https://exocortex.my/ontology/exo#Asset"
    )).toBe(true);
  });

  it("transitively propagates: metaclass superchain reaches instances", () => {
    // exo__Class subClassOf exo__Asset subClassOf rdfs:Resource
    // ems__Area rdf:type exo__Class
    // Expectation: ems__Area inherits ALL superclasses (Asset AND Resource).
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";
    const resourceFileIri = "obsidian://vault/rdfs/resource.md";
    const areaFileIri = "obsidian://vault/ems/ems-area.md";

    const triples = [
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDFS_LABEL), makeLiteral("ems__Area")),
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(resourceFileIri)),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDF_TYPE), makeIRI(classFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(areaFileIri, assetFileIri)).toBe(true);
    expect(hier.isSubClassOf(areaFileIri, resourceFileIri)).toBe(true);
  });

  it("does NOT infer when metaclass has no superClass declaration", () => {
    // ems__Area rdf:type exo__Class
    // exo__Class has NO subClassOf declaration
    // Expectation: nothing inferred — isSubClassOf(area, asset) returns false.
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";
    const areaFileIri = "obsidian://vault/ems/ems-area.md";

    const triples = [
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDFS_LABEL), makeLiteral("ems__Area")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDF_TYPE), makeIRI(classFileIri)),
      // NO subClassOf for exo__Class
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(areaFileIri, assetFileIri)).toBe(false);
  });

  it("self-typed metaclass (Class rdf:type Class) does not produce a self-loop", () => {
    // exo__Class rdf:type exo__Class (real vault pattern — exo__Class self-types)
    // exo__Class subClassOf exo__Asset
    // Expectation: no infinite loop; isSubClassOf works normally.
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";

    const triples = [
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      makeTriple(makeIRI(classFileIri), makeIRI(RDF_TYPE), makeIRI(classFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    // Should complete without infinite loop
    expect(hier.isSubClassOf(classFileIri, assetFileIri)).toBe(true);
  });

  it("does not infer when subject is not typed as the metaclass", () => {
    // ems__Area is a class but NOT typed as exo__Class — it's a stray
    // declaration with only its own subClassOf chain. Nothing to infer.
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";
    const areaFileIri = "obsidian://vault/ems/ems-area.md";

    const triples = [
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDFS_LABEL), makeLiteral("ems__Area")),
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      // ems__Area has NO rdf:type triple — not an instance of Class
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(areaFileIri, assetFileIri)).toBe(false);
  });

  it("propagates when rdf:type object is the ontology URI (production emission shape)", () => {
    // NoteToRDFConverter.valueToClassURI (Issue #663) emits rdf:type triples
    // whose OBJECT is the canonical ontology URI (not the file IRI) when the
    // class file has a parseable namespace-prefixed label. This is the
    // production emission shape — verify Pass 3 handles it correctly via the
    // ontology-URI side of the dual index.
    const classFileIri = "obsidian://vault/exo/exo-class.md";
    const assetFileIri = "obsidian://vault/exo/exo-asset.md";
    const areaFileIri = "obsidian://vault/ems/ems-area.md";
    const classOntUri = "https://exocortex.my/ontology/exo#Class";
    const assetOntUri = "https://exocortex.my/ontology/exo#Asset";
    const areaOntUri = "https://exocortex.my/ontology/ems#Area";

    const triples = [
      // Labels so file IRIs map to ontology URIs (Pass 1)
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(areaFileIri), makeIRI(RDFS_LABEL), makeLiteral("ems__Area")),
      // exo__Class subClassOf exo__Asset (file IRI form, as Pass 2b emits)
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(assetFileIri)),
      // ems__Area rdf:type exo__Class — OBJECT is the ONTOLOGY URI form
      // (mirrors NoteToRDFConverter's `valueToClassURI` output for labeled classes)
      makeTriple(makeIRI(areaFileIri), makeIRI(RDF_TYPE), makeIRI(classOntUri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    // Production validator path: shape Property_range gives ontology URI; value's
    // class (from rdf:type) gives ontology URI for labeled classes. So the
    // canonical lookup is ontology-URI → ontology-URI.
    expect(hier.isSubClassOf(areaOntUri, assetOntUri)).toBe(true);
    // Cross-scope: file IRI child looking up against ontology URI parent — works
    // because Pass 3 emits ontology-URI sup into the file IRI's subClassMap entry,
    // which BFS hits as a direct match.
    expect(hier.isSubClassOf(areaFileIri, assetOntUri)).toBe(true);
  });
});

describe("P1.6 TripleClassHierarchy exo:Class_superClass support", () => {
  const EXO_CLASS_SUPER_CLASS = "https://exocortex.my/ontology/exo#Class_superClass";
  const RDFS_SUBCLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
  const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";

  function makeIRI(value: string) { return new DomainIRI(value); }
  function makeLiteral(value: string) { return new DomainLiteral(value); }
  function makeTriple(s: any, p: any, o: any) { return { subject: s, predicate: p, object: o }; }

  it("treats exo:Class_superClass as subclass source (direct ontology URIs)", () => {
    const classFileIri = "obsidian://vault/exo/exo__Class.md";
    const assetFileIri = "obsidian://vault/exo/exo__Asset.md";

    const triples = [
      makeTriple(makeIRI(classFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Class")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      // exo:Class_superClass — the Exocortex-native superclass declaration predicate
      makeTriple(makeIRI(classFileIri), makeIRI(EXO_CLASS_SUPER_CLASS), makeIRI(assetFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/exo#Class",
      "https://exocortex.my/ontology/exo#Asset"
    )).toBe(true);
  });

  it("treats exo:Class_superClass as subclass source when no rdfs:subClassOf triple present", () => {
    const conceptFileIri = "obsidian://vault/ims/concept.md";
    const assetFileIri = "obsidian://vault/exo/asset.md";

    const triples = [
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      // Only exo:Class_superClass, no rdfs:subClassOf
      makeTriple(makeIRI(conceptFileIri), makeIRI(EXO_CLASS_SUPER_CLASS), makeIRI(assetFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ims#Concept",
      "https://exocortex.my/ontology/exo#Asset"
    )).toBe(true);
    // Inverse should still be false
    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/exo#Asset",
      "https://exocortex.my/ontology/ims#Concept"
    )).toBe(false);
  });

  it("handles transitive chain via exo:Class_superClass", () => {
    const conceptFileIri = "obsidian://vault/ims/concept.md";
    const assetFileIri = "obsidian://vault/exo/asset.md";
    const thingFileIri = "obsidian://vault/exo/thing.md";

    const triples = [
      makeTriple(makeIRI(conceptFileIri), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(thingFileIri), makeIRI(RDFS_LABEL), makeLiteral("exo__Thing")),
      makeTriple(makeIRI(conceptFileIri), makeIRI(EXO_CLASS_SUPER_CLASS), makeIRI(assetFileIri)),
      makeTriple(makeIRI(assetFileIri), makeIRI(RDFS_SUBCLASS_OF), makeIRI(thingFileIri)),
    ];

    const hier = new TripleClassHierarchy(triples);

    expect(hier.isSubClassOf(
      "https://exocortex.my/ontology/ims#Concept",
      "https://exocortex.my/ontology/exo#Thing"
    )).toBe(true);
  });
});

describe("P1.6 domainToAlgebraTriples", () => {
  it("returns empty array for empty input", () => {
    expect(domainToAlgebraTriples([])).toEqual([]);
  });

  it("skips triples with non-IRI/non-Literal nodes", () => {
    const triple = { subject: {}, predicate: {}, object: {} };
    const result = domainToAlgebraTriples([triple as any]);
    expect(result).toHaveLength(0);
  });
});

describe("P1.6 buildEARLReport", () => {
  it("produces earl:passed when conforms=true", () => {
    const report = buildEARLReport("/vault", { conforms: true, violations: [] });
    expect(report["@context"].earl).toBe("http://www.w3.org/ns/earl#");
    const passed = report["@graph"].find((n: any) => n["earl:result"]?.["earl:outcome"]?.["@id"] === "earl:passed");
    expect(passed).toBeDefined();
  });

  it("produces earl:failed entries for violations", () => {
    const report = buildEARLReport("/vault", {
      conforms: false,
      violations: [{
        focusNode: "https://node.com/n1",
        propertyPath: "https://prop.com/p1",
        severity: "sh:Violation" as const,
        message: "Missing required property",
      }],
    });
    const failed = report["@graph"].find((n: any) => n["earl:result"]?.["earl:outcome"]?.["@id"] === "earl:failed");
    expect(failed).toBeDefined();
    expect((failed as any)["earl:result"]["dc:description"]).toBe("Missing required property");
  });

  // @req:cef65fd5-8bf0-4082-afcc-9d0fb3fe68ac
  //
  // The three surfaces of one check must agree. `conforms` and the exit code
  // already treat sh:Warning as a non-failure; EARL was the outlier, mapping
  // every finding to earl:failed regardless of severity — while reading that
  // same severity one line below, for sh:resultSeverity.
  const outcomes = (report: any): string[] =>
    report["@graph"]
      .filter((n: any) => n["earl:result"])
      .map((n: any) => n["earl:result"]["earl:outcome"]["@id"]);

  const finding = (severity: Severity, message: string): Violation => ({
    focusNode: `https://node.com/${message}`,
    propertyPath: "https://prop.com/p1",
    severity,
    message,
    constraint: "minCount",
  });

  it("does not report a warning as a failure", () => {
    // conforms stays true for warnings — the CLI exits 0 — so EARL must not
    // say "failed". Pre-fix this returned earl:failed for both entries.
    const report = buildEARLReport("/vault", {
      conforms: true,
      violations: [
        finding("sh:Warning", "unresolvable ref"),
        finding("sh:Warning", "second ref"),
      ],
    });
    expect(outcomes(report)).toEqual(["earl:cantTell", "earl:cantTell"]);
  });

  it("still reports a violation as a failure", () => {
    // Canary: ~every existing EARL consumer gates on earl:failed. Green in
    // BOTH states — the fix must not have bought warnings at its expense.
    const report = buildEARLReport("/vault", {
      conforms: false,
      violations: [finding("sh:Violation", "missing property")],
    });
    expect(outcomes(report)).toEqual(["earl:failed"]);
  });

  it("distinguishes the two within one report", () => {
    // The load-bearing axis. A fix mapping EVERYTHING onto one outcome would
    // pass a violations-only axis or a warnings-only axis, but not this one.
    const report = buildEARLReport("/vault", {
      conforms: false,
      violations: [
        finding("sh:Violation", "hard"),
        finding("sh:Warning", "soft"),
      ],
    });
    expect(outcomes(report)).toEqual(["earl:failed", "earl:cantTell"]);
  });

  it("leaves a clean vault untouched", () => {
    // Canary: green in BOTH states.
    expect(
      outcomes(buildEARLReport("/vault", { conforms: true, violations: [] })),
    ).toEqual(["earl:passed"]);
  });
});

describe("P4.3 applyLegacyExceptionFilter", () => {
  const LEGACY_IRI = "https://exocortex.my/ontology/exo#Asset_legacyValidationException";
  const EXEMPT_NODE = "obsidian://vault/03%20Knowledge/exo/ebf717aa.md";
  const OTHER_NODE = "obsidian://vault/03%20Knowledge/exo/other.md";

  // Use the same real DomainIRI/DomainLiteral classes that the production code imports
  const makeTriple = (subjectIRI: string, predicateIRI: string, value: string) => ({
    subject: new DomainIRI(subjectIRI),
    predicate: new DomainIRI(predicateIRI),
    object: new DomainLiteral(value),
  });

  it("returns report unchanged when no exempt nodes", () => {
    const report = { conforms: false, violations: [{ focusNode: EXEMPT_NODE, propertyPath: "p", severity: "sh:Violation" as const, message: "err" }] };
    const result = applyLegacyExceptionFilter([], report);
    expect(result.violations).toHaveLength(1);
    expect(result.conforms).toBe(false);
  });

  it("removes violations for exempt node", () => {
    const triples = [makeTriple(EXEMPT_NODE, LEGACY_IRI, "true")];
    const report = {
      conforms: false,
      violations: [{ focusNode: EXEMPT_NODE, propertyPath: "p", severity: "sh:Violation" as const, message: "err" }],
    };
    const result = applyLegacyExceptionFilter(triples as any, report);
    expect(result.violations).toHaveLength(0);
    expect(result.conforms).toBe(true);
  });

  it("preserves violations for non-exempt nodes", () => {
    const triples = [makeTriple(EXEMPT_NODE, LEGACY_IRI, "true")];
    const report = {
      conforms: false,
      violations: [
        { focusNode: EXEMPT_NODE, propertyPath: "p", severity: "sh:Violation" as const, message: "exempt" },
        { focusNode: OTHER_NODE, propertyPath: "p", severity: "sh:Violation" as const, message: "keep" },
      ],
    };
    const result = applyLegacyExceptionFilter(triples as any, report);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].focusNode).toBe(OTHER_NODE);
    expect(result.conforms).toBe(false);
  });

  it("is idempotent — second call produces same result", () => {
    const triples = [makeTriple(EXEMPT_NODE, LEGACY_IRI, "true")];
    const report = {
      conforms: false,
      violations: [{ focusNode: EXEMPT_NODE, propertyPath: "p", severity: "sh:Violation" as const, message: "err" }],
    };
    const first = applyLegacyExceptionFilter(triples as any, report);
    const second = applyLegacyExceptionFilter(triples as any, first);
    expect(second).toEqual(first);
  });
});


// ──────────────────────────────────────────────────────────────────────────────
// #4369: TripleClassHierarchy.isSubClassOf memoisation
// ──────────────────────────────────────────────────────────────────────────────
//
// SHACL asks this predicate once per (subject × shape) for the domain test and once
// per (value × range class) for sh:class. Measured on vault-my with an instrumented
// build: 14 220 679 calls for a single `create --dry-run --validate --use-cache`,
// 99.72 % of them repeating a pair already answered.
//
// `subClassMap` is `private readonly` and every write lives in the constructor, so the
// memo is sound BY CONSTRUCTION — there is no mutator that could invalidate an entry.
describe("#4369 TripleClassHierarchy isSubClassOf memo", () => {
  const RDFS_SUBCLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
  const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";

  function makeIRI(value: string) { return new DomainIRI(value); }
  function makeLiteral(value: string) { return new DomainLiteral(value); }
  function makeTriple(s: any, p: any, o: any) { return { subject: s, predicate: p, object: o }; }

  const CONCEPT = "obsidian://vault/ims/concept.md";
  const ASSET = "obsidian://vault/exo/asset.md";
  const THING = "obsidian://vault/exo/thing.md";
  const ORPHAN = "obsidian://vault/x/orphan.md";

  function makeHierarchy() {
    // The helper constructs plain triple objects containing real RDF nodes. These are
    // structurally a `{subject, predicate, object}` bag rather than a real core `Triple`.
    // `TripleClassHierarchy` only ever reads those three fields, so the cast is to the
    // constructor's own parameter type — narrower than `any` and it keeps the test-types
    // ratchet honest.
    const triples = [
      makeTriple(makeIRI(CONCEPT), makeIRI(RDFS_LABEL), makeLiteral("ims__Concept")),
      makeTriple(makeIRI(ASSET), makeIRI(RDFS_LABEL), makeLiteral("exo__Asset")),
      makeTriple(makeIRI(THING), makeIRI(RDFS_LABEL), makeLiteral("exo__Thing")),
      makeTriple(makeIRI(CONCEPT), makeIRI(RDFS_SUBCLASS_OF), makeIRI(ASSET)),
      makeTriple(makeIRI(ASSET), makeIRI(RDFS_SUBCLASS_OF), makeIRI(THING)),
    ] as unknown as ConstructorParameters<typeof TripleClassHierarchy>[0];
    return new TripleClassHierarchy(triples);
  }

  function spyOnWalk(hier: unknown) {
    return jest.spyOn(
      hier as { walkIsSubClassOf: (child: string, parent: string) => boolean },
      "walkIsSubClassOf",
    );
  }

  it("H1 answers a repeated POSITIVE pair from the memo — the hierarchy is walked once", () => {
    const hier = makeHierarchy();
    const walk = spyOnWalk(hier);

    expect(hier.isSubClassOf(CONCEPT, THING)).toBe(true);
    expect(hier.isSubClassOf(CONCEPT, THING)).toBe(true);
    expect(hier.isSubClassOf(CONCEPT, THING)).toBe(true);

    expect(walk).toHaveBeenCalledTimes(1);
  });

  it("H2 answers a repeated NEGATIVE pair from the memo — the exhaustive walk runs once", () => {
    // The `false` verdict is the EXPENSIVE one: producing it visited every reachable
    // superclass and found nothing. A memo written `if (cached) return cached` stores
    // only hits and leaves exactly this case recomputing, so H2 is the axis that
    // catches the naive shape — H1 stays green under it.
    const hier = makeHierarchy();
    const walk = spyOnWalk(hier);

    expect(hier.isSubClassOf(THING, CONCEPT)).toBe(false);
    expect(hier.isSubClassOf(THING, CONCEPT)).toBe(false);
    expect(hier.isSubClassOf(THING, CONCEPT)).toBe(false);

    expect(walk).toHaveBeenCalledTimes(1);
  });

  it("H3 returns the SAME verdicts as the un-memoised walk — absolute, not self-consistent", () => {
    // ⛔ Asserting only "second call === first call" would be vacuous under a mutant that
    // inverts the verdict before caching: both answers invert together. The expectations
    // below are absolute, and each pair is also re-asked on a FRESH instance so a
    // first-call-only defect cannot hide either.
    const cases: Array<[string, string, boolean]> = [
      [CONCEPT, ASSET, true],
      [CONCEPT, THING, true],
      [ASSET, THING, true],
      [THING, CONCEPT, false],
      [ASSET, CONCEPT, false],
      [ORPHAN, THING, false],
      [CONCEPT, CONCEPT, true],
      [ORPHAN, ORPHAN, true],
      ["https://exocortex.my/ontology/ims#Concept", "https://exocortex.my/ontology/exo#Thing", true],
      ["https://exocortex.my/ontology/exo#Thing", "https://exocortex.my/ontology/ims#Concept", false],
    ];

    const hier = makeHierarchy();
    for (const [child, parent, expected] of cases) {
      expect(hier.isSubClassOf(child, parent)).toBe(expected);
      expect(hier.isSubClassOf(child, parent)).toBe(expected);
      expect(makeHierarchy().isSubClassOf(child, parent)).toBe(expected);
    }
  });

  it("H4 memoises each parent of the same child independently", () => {
    const hier = makeHierarchy();

    expect(hier.isSubClassOf(CONCEPT, ASSET)).toBe(true);
    // Same child, a parent that is NOT an ancestor. A memo keyed by child alone — or one
    // whose lookup ignores the parent — hands back the previous `true` here.
    expect(hier.isSubClassOf(CONCEPT, ORPHAN)).toBe(false);
    // …and the first pair must still answer true afterwards.
    expect(hier.isSubClassOf(CONCEPT, ASSET)).toBe(true);
  });

  it("H5 keeps the identity verdict from leaking to a different parent of the same child", () => {
    const hier = makeHierarchy();

    expect(hier.isSubClassOf(ORPHAN, ORPHAN)).toBe(true);
    expect(hier.isSubClassOf(ORPHAN, THING)).toBe(false);
    expect(hier.isSubClassOf(ORPHAN, ORPHAN)).toBe(true);
  });

  it("H6 answers over a CYCLIC hierarchy and for an empty-string parent, memoised and not", () => {
    // The chain fixture above cannot reach these two shapes, and both are exactly where a memo
    // could plausibly diverge from the walk: the negative verdict over a cycle is the one that
    // depends on the walk's own `visited` set terminating, and "" is the one key where a caller
    // might expect Map lookup to behave specially. Its own fixture, so the cycle cannot perturb
    // H1..H5.
    const A = "obsidian://vault/cyc/a.md";
    const B = "obsidian://vault/cyc/b.md";
    const C = "obsidian://vault/cyc/c.md";
    const cyclic = [
      makeTriple(makeIRI(A), makeIRI(RDFS_SUBCLASS_OF), makeIRI(B)),
      makeTriple(makeIRI(B), makeIRI(RDFS_SUBCLASS_OF), makeIRI(A)), // ← closes the cycle
      makeTriple(makeIRI(C), makeIRI(RDFS_SUBCLASS_OF), makeIRI(A)),
    ] as unknown as ConstructorParameters<typeof TripleClassHierarchy>[0];

    const hier = new TripleClassHierarchy(cyclic);

    const cases: Array<[string, string, boolean]> = [
      [A, B, true],
      [B, A, true],
      [C, B, true], // reachable only by traversing the cycle
      [A, "obsidian://vault/cyc/absent.md", false], // exhaustive walk over the cycle terminates
      [A, "", false],
      ["", "", true],
      [C, C, true],
    ];

    for (const [child, parent, expected] of cases) {
      // first call walks, second is served by the memo, third proves a fresh instance agrees
      expect(hier.isSubClassOf(child, parent)).toBe(expected);
      expect(hier.isSubClassOf(child, parent)).toBe(expected);
      expect(new TripleClassHierarchy(cyclic).isSubClassOf(child, parent)).toBe(expected);
    }
  });
});
