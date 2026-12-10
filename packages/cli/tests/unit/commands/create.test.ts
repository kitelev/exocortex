import { jest } from "@jest/globals";
import { Command } from "commander";

// req 869561bf — pull the REAL canonicaliser in by its deep path. Only the
// package specifier `@kitelev/exocortex-core` is mocked below, so this import
// reaches the actual module and the mock stays honest (see the comment at the
// `canonicalYamlKey` entry).
const {
  canonicalYamlKey: realCanonicalYamlKey,
  isPosixBracketExpression: realIsPosixBracketExpression,
} = await import("../../../../core/src/services/NoteToRDFConverter.js");
// Ticket 75d0867d — create.ts → WikilinkValidator now also imports core's
// `bodyWikilinks` (the body-link rule of set-body). The REAL function by its
// deep path, for the same reason as the two above: a stub would let the suite
// pass against a rule the broken-links check no longer shares.
const { bodyWikilinks: realBodyWikilinks } = await import(
  "../../../../core/src/services/validation/wikilinks.js"
);

// Mock uuid (transitively a GenericAssetCreationService dependency)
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

jest.unstable_mockModule("uuid", () => ({
  v4: jest.fn(() => "mock-uuid"),
}));

// Mock exocortex (NodeFsAdapter + GenericAssetCreationService dependencies).
// The create command's action is not exercised here (only option registration),
// so a stub service class is enough to satisfy the ESM named-import binding.
jest.unstable_mockModule("@kitelev/exocortex-core", () => ({
  rewriteWikilinksInContent,
  matchFrontmatterBlock,
  frontmatterBlockBody,
  leadingBomLength,
  DateFormatter: { toLocalTimestamp: jest.fn(() => "2026-03-23T12:00:00") },
  MetadataHelpers: { buildFileContent: jest.fn(() => "---\n---\n") },
  GenericAssetCreationService: class GenericAssetCreationService {},
  ShapeRegistry: class ShapeRegistry {},
  /**
   * req 869561bf — `create.ts` consults the SINGLE canonical-key source in core
   * to decide whether a `--property` names a field `create` manages itself.
   *
   * ⛤ The REAL function is wired in, not a hand-written mirror. A mirror would
   * be a third copy of the very rule this requirement exists to de-duplicate:
   * add a fifth entry to `UNPREFIXED_ASSET_FIELDS` and the copy diverges
   * silently, so the suite would keep passing against a rule the product no
   * longer has. Only the package specifier is mocked — the deep path resolves
   * to the actual module.
   */
  canonicalYamlKey: realCanonicalYamlKey,
  /**
   * Issue #4219 — transitively required: create.ts → WikilinkValidator, which
   * asks core whether a `[[…]]` target is a POSIX bracket expression rather
   * than a link.
   *
   * ⛤ Same reasoning as `canonicalYamlKey` above: the REAL predicate is wired
   * in, not a stub. A stub here would let the suite pass against a rule the
   * indexer no longer shares — and "indexer and validator agree" is precisely
   * the property the fix exists to guarantee.
   */
  isPosixBracketExpression: realIsPosixBracketExpression,
  // Ticket 75d0867d — transitively required, see the import above.
  bodyWikilinks: realBodyWikilinks,
  // Transitively required: create.ts → folderRepairHelpers.ts imports this.
  extractAssetReference: jest.fn((v: unknown) =>
    typeof v === "string"
      ? v
          .trim()
          .replace(/^["']|["']$/g, "")
          .replace(/^\[\[|\]\]$/g, "")
          .split("|")[0]
          .trim() || null
      : null,
  ),
  IFileSystemAdapter: {},
  FileNotFoundError: class FileNotFoundError extends Error {},
  FileAlreadyExistsError: class FileAlreadyExistsError extends Error {},
  registerOrderSpecLoader: jest.fn(),
  clearOrderSpecLoader: jest.fn(),
  loadDefaultSpec: jest.fn(() => null),
  orderProperties: jest.fn((p: unknown) => p),
  Namespace: {
    fromPropertyKey: (key: string) => {
      const match = /^([a-z][a-zA-Z0-9]*)__(.+)$/.exec(key);
      if (!match) return null;
      return {
        namespace: {
          term: (localName: string) => ({
            value: `https://exocortex.my/ontology/${match[1]}#${localName}`,
          }),
        },
        localName: match[2],
      };
    },
  },
  ShapeLoader: {
    loadFromVaultFS: jest.fn(async () => ({
      get: () => undefined,
      getAll: () => [],
      register: () => undefined,
      size: 0,
    })),
  },
  // #3800: NodeFsAdapter (in the graph) now imports this. Not exercised here
  // (only option registration) → a stub satisfies the ESM named-import binding.
  parseYamlFrontmatterTolerant: jest.fn(),
  // req 2a020489: FileSystemVaultAdapter (in the graph) now imports this for
  // `updateFrontmatter`. Not exercised here → a shape-stub satisfies the ESM
  // named-import binding.
  FrontmatterService: { applyPatch: jest.fn() },
  // W3 (`create --validate`): create.ts pins the uid + clock before the
  // pre-write SHACL gate so the validated bytes are the written bytes. Never
  // invoked here (no `--validate` in these option-registration tests) → a
  // shape-stub satisfies the ESM named-import binding.
  liveClock: jest.fn(() => ({ now: () => new Date(0) })),
  liveUidGenerator: jest.fn(() => ({ next: () => "00000000-0000-0000-0000-000000000000" })),
  // req d30bb1c0 — create.ts derives a `--uid-v5` uid through core's
  // nameBasedUid. Never invoked here (no `--uid-v5` in these
  // option-registration tests) → a shape-stub satisfies the ESM binding.
  nameBasedUid: jest.fn(() => "00000000-0000-0000-0000-000000000000"),
  // req f5b79260 — create.ts → services/CreationGateCli.ts (the creation gate)
  // imports these from the barrel. Never invoked here (option registration
  // only) → shape-stubs satisfy the ESM named-import bindings.
  CREATION_GATE_CLASS_UID: "d4cde00a-c211-437b-9ba1-71223a15551b",
  CREATION_GATE_CLASS_LABEL: "exocmd__CreationGate",
  CreationGateRefusedError: class CreationGateRefusedError extends Error {},
  CreationGateSession: class CreationGateSession {},
  IRI: class IRI {},
  iriToVaultPath: jest.fn(() => null),
  isUuid: jest.fn(() => false),
  // RFC f6aa0aec — CreationGateStatements (reified direction links); shape-stubs as above.
  STATEMENT_CLASS_UID: "7920028c-8613-4756-9761-95846155ce9c",
  STATEMENT_CLASS_LABEL: "exo__Statement",
  STATEMENT_SUBJECT_KEY: "exo__Statement_subject",
  refsOf: jest.fn(() => []),
}));

// Mock fs-extra (NodeFsAdapter dependency)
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

// Mock glob (NodeFsAdapter dependency)
jest.unstable_mockModule("glob", () => ({
  glob: jest.fn(() => []),
}));

const { createCommand } = await import("../../../src/commands/create.js");

/**
 * Issue #2333: Tests for create CLI command registration
 *
 * Validates that the Commander.js command is correctly configured with
 * all required/optional options and proper defaults.
 */
describe("Issue #2333: create command", () => {
  it("should create a command with name 'create'", () => {
    const cmd = createCommand();
    expect(cmd.name()).toBe("create");
  });

  it("should have a description mentioning asset creation", () => {
    const cmd = createCommand();
    expect(cmd.description()).toBeTruthy();
    expect(cmd.description().toLowerCase()).toContain("asset");
  });

  it("should have required option --class", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--class",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBe(true);
  });

  it("should have required option --label", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--label",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBe(true);
  });

  it("should have optional --vault option with default", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--vault",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
    expect(option!.defaultValue).toBeDefined();
  });

  it("should have optional --aliases option for variadic names", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--aliases",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --property option (repeatable)", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--property",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
    expect(option!.defaultValue).toEqual([]);
  });

  it("should have optional --body option", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--body",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --body-file option", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--body-file",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --dry-run flag", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--dry-run",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --created-by option for custom creator UUID", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--created-by",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --timezone option", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--timezone",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --skip-wikilink-validation flag", () => {
    const cmd = createCommand();
    const option = cmd.options.find(
      (opt) => opt.long === "--skip-wikilink-validation",
    );
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --status option (issue #3849)", () => {
    const cmd = createCommand();
    const option = cmd.options.find((opt) => opt.long === "--status");
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should have optional --yes flag (issue #3849)", () => {
    const cmd = createCommand();
    const option = cmd.options.find((opt) => opt.long === "--yes");
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("should register exactly 20 options", () => {
    const cmd = createCommand();
    // 15th = `--validate` (W3: opt-in pre-write SHACL-lite conformance gate),
    // 16th = `--use-cache` (#4264: cached vault load for --validate),
    // 17th = `--write-through` (#4264: opt-in write-through, needs --use-cache),
    // 18th = `--allow-inbox` (req f719510f: consent to the inbox fail-open),
    // 19th = `--uid`, 20th = `--uid-v5` (req d30bb1c0: caller-chosen uid).
    expect(cmd.options).toHaveLength(20);
  });

  it("should register --allow-inbox as an optional opt-in flag (req f719510f)", () => {
    const cmd = createCommand();
    const option = cmd.options.find((o) => o.long === "--allow-inbox");
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
    expect(option!.defaultValue).toBeUndefined();
  });

  it("should register --validate as an optional opt-in flag", () => {
    const cmd = createCommand();
    const option = cmd.options.find((o) => o.long === "--validate");
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
  });

  it("@req:cb707868-356f-495d-825a-182e66ba8bcd should register --use-cache as an optional opt-in flag (default off)", () => {
    const cmd = createCommand();
    const option = cmd.options.find((o) => o.long === "--use-cache");
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
    expect(option!.defaultValue).toBeUndefined();
  });

  it("@req:cb707868-356f-495d-825a-182e66ba8bcd should register --write-through as an optional opt-in flag (default off, i.e. delta-only)", () => {
    const cmd = createCommand();
    const option = cmd.options.find((o) => o.long === "--write-through");
    expect(option).toBeDefined();
    expect(option!.mandatory).toBeFalsy();
    expect(option!.defaultValue).toBeUndefined();
  });
});
