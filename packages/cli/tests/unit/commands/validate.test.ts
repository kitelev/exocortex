import { jest } from "@jest/globals";
import { Command } from "commander";

// Mock CacheManager (transitively depends on exocortex, fs-extra)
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

jest.unstable_mockModule("../../../src/cache/CacheManager.js", () => ({
  CacheManager: jest.fn(() => ({
    validateVault: jest.fn(() => []),
    loadOrBuild: jest.fn(() => ({ triples: [], cacheHit: false })),
  })),
}));

// The validate command loads the schema subcommand through the same ESM graph.
import * as hierarchy from "../../../../core/src/services/TripleClassHierarchy.js";
import { IRI as DomainIRI } from "../../../../core/src/domain/models/rdf/IRI.js";
import { Literal as DomainLiteral } from "../../../../core/src/domain/models/rdf/Literal.js";

// Mock exocortex (CacheManager dependency + validate-schema dependency)
jest.unstable_mockModule("@kitelev/exocortex-core", () => ({
  rewriteWikilinksInContent,
  matchFrontmatterBlock,
  frontmatterBlockBody,
  leadingBomLength,
  NoteToRDFConverter: jest.fn(),
  Triple: jest.fn(),
  IRI: jest.fn(),
  Literal: jest.fn(),
  BlankNode: jest.fn(),
  InMemoryTripleStore: jest.fn(),
  ExoQLParser: jest.fn(),
  ExoQLAlgebraTranslator: jest.fn(),
  AlgebraOptimizer: jest.fn(),
  ExoQLQueryExecutor: jest.fn(),
  SPARQL_PREFIXES: "",
  // SHACL-lite exports (P1.6)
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
    // ⛔ See the sibling note in validate-schema.test.ts: termIriCollisions calls
    // `fromTermIRI` as well as `EXO.term`, and omitting it fails far from cause.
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
  ...hierarchy,
  DomainIRI,
  DomainBlankNode: class { constructor(public id: string) {} },
  DomainLiteral,
  DomainTriple: jest.fn(),
  // M1.5: the `validate vault` subcommand pulls validate-vault.ts →
  // CachingNodeFsAdapter → NodeFsAdapter into this command's static graph.
  // ESM-linking the mocked core requires every named export that graph
  // references (otherwise the suite fails to load on the first missing one).
  FileAlreadyExistsError: class FileAlreadyExistsError extends Error {},
  FileNotFoundError: class FileNotFoundError extends Error {},
  VaultCheckRunner: jest.fn(),
  createDefaultCheckRegistry: jest.fn(),
  KNOWN_CHECK_IDS: new Set<string>(),
  extractAssetReference: jest.fn(),
  readEnabledCheckIds: jest.fn(() => []),
  // #3800: NodeFsAdapter (pulled via validate-vault → CachingNodeFsAdapter) now
  // imports this — must be a named export or the mocked-core ESM link fails.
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

const { validateCommand } = await import("../../../src/commands/validate.js");

/**
 * Issue #2346: Tests for validate CLI command registration.
 * Updated for #2713 (validate became a parent command) and the CLI-removals
 * cleanup: the legacy `validate iri` (Issue #2205) and `validate frontmatter`
 * (Issue #2997 Phase 4) subcommands were removed — both superseded by
 * `validate schema --shapes-mode`. The "does NOT register" assertions below
 * are the executable-spec / revert-verify for that removal.
 */
describe("Issue #2346: validate command", () => {
  it("should create a command with name 'validate'", () => {
    const cmd = validateCommand();
    expect(cmd).toBeInstanceOf(Command);
    expect(cmd.name()).toBe("validate");
  });

  it("should have a description mentioning validation", () => {
    const cmd = validateCommand();
    expect(cmd.description()).toBeTruthy();
    expect(cmd.description().toLowerCase()).toMatch(/valid|check|vault/);
  });

  it("should have 'schema' subcommand", () => {
    const cmd = validateCommand();
    const schemaCmd = cmd.commands.find((c: any) => c.name() === "schema");
    expect(schemaCmd).toBeDefined();
  });

  it("should have 'vault' subcommand", () => {
    const cmd = validateCommand();
    const vaultCmd = cmd.commands.find((c: any) => c.name() === "vault");
    expect(vaultCmd).toBeDefined();
  });

  it("does NOT register the removed 'iri' subcommand (superseded by validate schema)", () => {
    const cmd = validateCommand();
    const names = cmd.commands.map((c: any) => c.name());
    expect(names).not.toContain("iri");
  });

  it("does NOT register the removed 'frontmatter' subcommand (superseded by validate schema)", () => {
    const cmd = validateCommand();
    const names = cmd.commands.map((c: any) => c.name());
    expect(names).not.toContain("frontmatter");
  });
});
