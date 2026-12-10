import { Command } from "commander";
import { basename, resolve, relative as relativePath } from "path";
import { existsSync } from "fs";
import { readFileSync } from "fs";
import {
  ShapeLoader,
  ShapeRegistry,
  GenericAssetCreationService,
  liveClock,
  liveUidGenerator,
  nameBasedUid,
  canonicalYamlKey,
  type GenericAssetCreationConfig,
} from "@kitelev/exocortex-core";
import { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { PlanningFsAdapter } from "../adapters/PlanningFsAdapter.js";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import {
  ClassResolverService,
  ClassRefNotFoundError,
} from "../services/ClassResolverService.js";
import {
  WikilinkValidator,
  CreatedByRefNotFoundError,
} from "../services/WikilinkValidator.js";
import { PropertyNameValidator } from "../services/PropertyNameValidator.js";
import { EffortStatusResolver } from "../services/EffortStatusResolver.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";
import { guardStdioAgainstClosedReader } from "../utils/stdioClosedReader.js";
import { ExitCodes } from "../utils/ExitCodes.js";
import {
  InboxFailOpenRefusedError,
  ShaclConformanceError,
  VaultNotFoundError,
} from "../utils/errors/index.js";
import { registerOrderSpecFromVault } from "../services/registerOrderSpec.js";
import {
  coLocationFolderFromPath,
  scanClassNeighbours,
  pickCanonicalHome,
  type ClassNeighbourScan,
} from "../executors/folderRepairHelpers.js";
import type {
  AssetLookupIndex,
  CacheManager,
  ClassScanIndex,
  ClassValue,
} from "../cache/CacheManager.js";
import { assertNoFrontmatterCopy } from "./bodyFrontmatterGuard.js";
import { assertIsDefinedByIsOntology } from "./isDefinedByRangeGuard.js";
import { assertReferenceValues } from "./referenceValueGuard.js";
import {
  createCliCreationGateSession,
  createFsPolicySource,
  isCreationGateClassObject,
  toCliCreationGateError,
} from "../services/CreationGateCli.js";
import {
  createFsStatementsAbout,
  isStatementClassObject,
} from "../services/CreationGateStatements.js";

/**
 * Fallback folder for new assets whose `exo__Asset_isDefinedBy` cannot be
 * co-located (missing/`!`-prefixed/unresolvable). Matches the historical
 * `cli create` default.
 */
const DEFAULT_INBOX_FOLDER = "01 Inbox";

/**
 * Default timezone for `cli create` timestamps. The core service stays
 * timezone-agnostic; `cli create` opts into Asia/Almaty unless `--timezone`
 * overrides it (preserves the historical CLI default).
 */
const DEFAULT_TIMEZONE = "Asia/Almaty";

/**
 * Default creator for `cli create` assets — the ExoAssistant identity. When
 * `--created-by` is not supplied the CLI stamps this (making the `--created-by`
 * help text truthful). The core service applies no implicit default (the
 * plugin / apply paths stay byte-identical); the default lives here so it is
 * scoped to `cli create` only. Issue #3849.
 */
const DEFAULT_CREATED_BY_UID = "4ef3962d-b8a7-42b5-bd28-88ec846f1d13";

/**
 * Default effort status for a status-bearing class (an `ems__Effort` subclass)
 * created via `cli create` with no `--status`. Mirrors the Backlog a
 * Write-template gives for free, so a fresh Task/Project reaches its default
 * status without the two-step `set-draft-status → move-to-backlog` chain
 * (issue #3849).
 */
const DEFAULT_STATUS_NAME = "Backlog";

/** Frontmatter key for the effort status wikilink. */
const EFFORT_STATUS_KEY = "ems__Effort_status";

/**
 * Options parsed from CLI flags for the create command.
 */
export interface CreateCommandOptions {
  vault: string;
  class: string;
  label: string;
  aliases?: string[];
  property?: string[];
  body?: string;
  bodyFile?: string;
  dryRun?: boolean;
  createdBy?: string;
  // `--status <name>` → string; `--no-status` → false (Commander pairs the
  // `--no-` flag with the `status` key; issue #3928); neither → undefined.
  status?: string | boolean;
  yes?: boolean;
  timezone?: string;
  skipWikilinkValidation?: boolean;
  /**
   * req f719510f — explicit consent to the `01 Inbox/` fail-open when the
   * class demonstrably has a home elsewhere. Without it that case is refused
   * (exit 2, nothing written); with it `create` writes into the inbox, exits 0
   * and prints the req ec3e7b15 warning, as before the refusal existed. A no-op
   * on every other path.
   */
  allowInbox?: boolean;
  /**
   * Opt-in SHACL-lite conformance gate (project 38800c80 W3). Default OFF —
   * without it `create` is byte-identical (no vault load, no extra output).
   */
  validate?: boolean;
  /**
   * #4264 — persistent triple cache. `create`'s default path parses no RDF at
   * all (its cost is frontmatter / shape scans), so the flag governs exactly
   * two things: the vault triples `--validate` loads (through
   * `loadVaultTriples`, hit / delta / rebuild instead of a full parse) and,
   * together with `--write-through`, the write-through of the new asset into
   * an EXISTING cache after a real write so the next `--use-cache` process is
   * a plain hit. Default OFF — byte-identical without it.
   * `ShapeLoader.loadFromVaultFS` (SHACL shapes for cardinality-aware
   * serialization) is a separate load path and is NOT covered by the flag.
   */
  useCache?: boolean;
  /**
   * #4264 — with `--use-cache`: fold the created asset into the persisted
   * cache in THIS process (the delta is paid here; the next `--use-cache`
   * process is a plain hit). Default OFF: the next reader pays the delta
   * itself (delta-only — decision ae0b4fce, measured on the bot chain).
   * Refused without `--use-cache`.
   */
  writeThrough?: boolean;
  /**
   * req d30bb1c0 — the new asset gets exactly this uid (lower-cased). With it
   * `create` is idempotent: an asset that already carries the uid is reported
   * (`existed: true`) and nothing is written. Mutually exclusive with `uidV5`.
   */
  uid?: string;
  /**
   * req d30bb1c0 — derive the uid as UUIDv5 of this name in the documented
   * namespace (`nameBasedUid`). Same idempotency as `uid`.
   */
  uidV5?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The nil and max UUIDs are the values a caller gets from a default-initialised
 * variable; accepting them would collapse every record of that caller into one
 * asset (each later call answering `existed: true`).
 */
const RESERVED_UIDS = new Set([
  "00000000-0000-0000-0000-000000000000",
  "ffffffff-ffff-ffff-ffff-ffffffffffff",
]);

/**
 * req d30bb1c0 — the uid the caller chose, or why the choice is refused.
 * Pure: decided from the flags alone, before anything is read or written.
 * `{}` ⇒ neither flag was given and `create` mints a random uid as before.
 */
export function resolveRequestedUid(
  options: Pick<CreateCommandOptions, "uid" | "uidV5">,
): { uid?: string; error?: string } {
  const hasUid = options.uid !== undefined;
  const hasV5 = options.uidV5 !== undefined;
  if (hasUid && hasV5) {
    return { error: "--uid and --uid-v5 are mutually exclusive" };
  }
  if (hasUid) {
    const value = String(options.uid).trim();
    if (!UUID_RE.test(value)) {
      return {
        error: `--uid "${options.uid}" is not a UUID (expected 8-4-4-4-12 hex digits)`,
      };
    }
    const uid = value.toLowerCase();
    if (RESERVED_UIDS.has(uid)) {
      return {
        error: `--uid ${uid} is the nil or max UUID, which identifies nothing`,
      };
    }
    return { uid };
  }
  if (hasV5) {
    const name = String(options.uidV5);
    // Refused when it holds nothing but whitespace; otherwise hashed exactly
    // as given (not trimmed) — the documented formula has no trimming, so a
    // caller computing the uid itself must get the same value.
    if (name.trim().length === 0) {
      return { error: "--uid-v5 needs a non-empty name" };
    }
    try {
      return { uid: nameBasedUid(name) };
    } catch {
      // UUIDv5 hashes the UTF-8 bytes; a lone surrogate has none.
      return { error: "--uid-v5 name is not valid text (it cannot be encoded as UTF-8)" };
    }
  }
  return {};
}

/**
 * req d30bb1c0 — the asset that already carries `uid`: a file named exactly
 * `<uid>.md` (no file is read, so a malformed frontmatter does not hide it),
 * then a file whose `exo__Asset_uid` is the uid (covers assets whose file name
 * is not their uid, e.g. a daily note). ⛔ Not the prefix walk that validates a
 * UUID wikilink (`<uid> …`, `<uid>-…`): for idempotency a file whose name only
 * STARTS with the uid may be a different asset, and reporting it would skip
 * the caller's write. `label` is the existing asset's own label, `null` when it
 * has none or its frontmatter is unreadable.
 */
async function findExistingAsset(
  fsAdapter: NodeFsAdapter,
  uid: string,
): Promise<{ path: string; label: string | null } | null> {
  const wanted = `${uid}.md`;
  const byName = (await fsAdapter.getMarkdownFiles()).find(
    (file) => basename(file).toLowerCase() === wanted,
  );
  const path = byName ?? (await fsAdapter.findFileByUID(uid));
  if (!path) return null;
  let label: string | null = null;
  try {
    const raw = (await fsAdapter.getFileMetadata(path))?.exo__Asset_label;
    if (typeof raw === "string" && raw.trim().length > 0) label = raw.trim();
  } catch {
    // An unreadable frontmatter still identifies the asset by its file name.
  }
  return { path, label };
}

/** req d30bb1c0 — the `existed: true` report (stdout JSON + a stderr note). */
function reportExisting(
  uid: string,
  existing: { path: string; label: string | null },
): void {
  process.stderr.write(
    `ℹ an asset with uid ${uid} already exists at ${existing.path} — nothing was written\n`,
  );
  process.stdout.write(
    JSON.stringify({
      uuid: uid,
      path: existing.path,
      label: existing.label,
      existed: true,
    }) + "\n",
  );
}

/**
 * Parse --property flags into a key-value map.
 *
 * Each --property flag has the format "key=value". A key supplied ONCE maps to
 * a scalar string (back-compat). The SAME key supplied more than once
 * accumulates its values into an array (issue #3759) — the standard multi-value
 * CLI pattern — which the downstream serializer emits as a YAML array. A single
 * `--property 'key=["a","b"]'` flow-array is NOT parsed as an array; it stays a
 * literal value (use the repeatable flag for multi-value).
 *
 * @example
 * parseProperties(["ztlk__Note_developedFrom=[[uuid|Label]]", "custom_prop=value"])
 * // => { "ztlk__Note_developedFrom": "[[uuid|Label]]", "custom_prop": "value" }
 * @example
 * parseProperties(["exo__Asset_relates=[[A]]", "exo__Asset_relates=[[B]]"])
 * // => { "exo__Asset_relates": ["[[A]]", "[[B]]"] }
 */
/**
 * Fields `create` populates itself, keyed by their CANONICAL YAML key, mapped to
 * the dedicated flag a caller should use instead. Passing them through
 * `--property` cannot work: the creation service skips them (it derives them
 * from `--label` / `--aliases` / the generated identity), so the value would be
 * dropped without a word. Refusing at parse time turns that silent loss into an
 * actionable message (req 869561bf).
 *
 * ⚠ Keyed on the canonical key deliberately, so BOTH spellings are caught —
 * `aliases` and `exo__Asset_aliases` canonicalise to the same entry.
 *
 * Deliberately holds ONLY `aliases`, which is what req 869561bf specifies. The
 * other self-managed fields (`exo__Asset_label`, `exo__Instance_class`) are
 * dropped just as silently today, but refusing them is a behaviour change no
 * requirement states — widening this table without one would make the shipped
 * behaviour exceed its spec. Tracked as a follow-up on `ems__Bug` 43e41c8f.
 */
const CREATE_SELF_MANAGED_FLAGS: Record<string, string> = {
  aliases: "--aliases <a> <b>",
};

/**
 * Ticket bb855bb2 — `--aliases` is VARIADIC (`<names...>`), so the caller passes
 * each alias as its own argument. A single comma-joined token is therefore not a
 * list: it is ONE alias whose text happens to contain commas, and it was accepted
 * without a word. That is how eight concept assets ended up carrying an alias
 * `Стек,стек,LIFO,stack` (dedup pass 73d7304b) — the caller believed it had
 * written four.
 *
 * Refused rather than split, and the choice is not stylistic: the variadic flag
 * ALREADY offers the correct form, so a silent split would hide a wrong
 * invocation instead of correcting it — the same reasoning that makes
 * `--property aliases=…` a refusal rather than a re-route (req 869561bf).
 *
 * The discriminator is a comma NOT followed by a space, which is the shape a
 * machine-joined list has. A human alias keeps its comma-space (`Иванов, Иван`,
 * `Ltd., Co.`) and is untouched.
 *
 * ⛤ This is STRICTER than the reader that motivated it, and the difference is
 * stated rather than glossed. `build-concepts-index.py:is_alias_list` calls a
 * value a list only when EVERY comma lacks trailing whitespace AND at least two
 * parts are non-empty; this guard refuses on ANY comma without a following
 * space. So `a, b,c`, `foo,`, `,` and `a,<TAB>b` are refused here and would NOT
 * be split there. The direction is the safe one — everything the reader would
 * cut is refused at write time, never the reverse — and refusing a malformed
 * `foo,` is desirable on its own. Writer and reader therefore AGREE on the
 * list-shaped case and this guard is deliberately wider on the malformed edge.
 */
function assertAliasesAreNotAList(aliases: string[] | undefined): void {
  if (!aliases || aliases.length === 0) return;
  const listLike = aliases.filter((alias) => /,(?! )/.test(alias));
  if (listLike.length === 0) return;
  const shown = listLike.map((alias) => JSON.stringify(alias)).join(", ");
  // Split on the SAME predicate the guard matched — splitting on every comma
  // would suggest cutting `a, b` apart, which the guard itself treats as one
  // alias. A value whose only comma is trailing (`foo,`) yields nothing to
  // suggest, so no invocation is printed rather than an empty one.
  const suggested = listLike[0]
    .split(/,(?! )/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const invocation =
    suggested.length > 0
      ? ` Pass each alias as its own argument: --aliases ${suggested
          .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
          .join(" ")}.`
      : "";
  throw new Error(
    `--aliases looks like a comma-joined list: ${shown}. ` +
      `The flag is variadic.${invocation} ` +
      `(A comma FOLLOWED BY A SPACE is treated as part of one alias and is accepted.)`,
  );
}

function parseProperties(
  propertyArgs: string[] | undefined,
): Record<string, string | string[]> {
  if (!propertyArgs || propertyArgs.length === 0) {
    return {};
  }

  const properties: Record<string, string | string[]> = {};

  for (const prop of propertyArgs) {
    const eqIndex = prop.indexOf("=");
    if (eqIndex === -1) {
      throw new Error(
        `Invalid property format: "${prop}". Expected "key=value" format.`,
      );
    }

    const key = prop.substring(0, eqIndex).trim();
    // ⛔ The value is taken VERBATIM — no .trim(). Edge whitespace is meaningful
    // for display properties (a ` · ` separator, an indent, a prefix), and this
    // was the only thing losing it: the serializer downstream already quotes a
    // value whose edges differ from its trimmed form, so ` X ` round-trips as
    // `" X "` once it survives parsing (issue #4014).
    //
    // The KEY is still trimmed, so `--property "k = v"` yields key `k` and
    // value ` v`. Asymmetric on purpose: whitespace around a key is never
    // meaningful, whitespace inside a value can be.
    const value = prop.substring(eqIndex + 1);

    if (!key) {
      throw new Error(
        `Invalid property format: "${prop}". Key cannot be empty.`,
      );
    }

    // ⛤ Refuse the spellings whose CANONICAL key collides with something
    // `create` manages itself (req 869561bf). Canonicalisation alone would send
    // them into the self-managed skip-list and the value would vanish SILENTLY
    // — strictly worse than today's dead literal key, because nothing tells the
    // caller their input was ignored. Refusing mirrors how `set-property`
    // rejects guarded properties: name the dedicated flag instead.
    const dedicatedFlag = CREATE_SELF_MANAGED_FLAGS[canonicalYamlKey(key)];
    if (dedicatedFlag !== undefined) {
      throw new Error(
        `Refusing to set "${key}" via --property — create manages this field itself. Use:  ${dedicatedFlag}`,
      );
    }

    const existing = properties[key];
    if (existing === undefined) {
      // First occurrence → scalar (back-compat with every single-value create).
      properties[key] = value;
    } else if (Array.isArray(existing)) {
      // Third+ occurrence → append to the accumulating array.
      existing.push(value);
    } else {
      // Second occurrence → promote the scalar to a two-element array.
      properties[key] = [existing, value];
    }
  }

  return properties;
}

/**
 * Read body content from the specified source.
 *
 * Sources:
 * - "--body <text>" - Inline text
 * - "--body -" - Read from stdin
 * - "--body-file <path>" - Read from file
 *
 * @returns Body content string, or undefined if no body source specified
 */
async function resolveBody(
  options: CreateCommandOptions,
): Promise<{ text: string; source: "file" | "stdin" | "inline" } | undefined> {
  // --body-file takes precedence if both specified
  if (options.bodyFile) {
    if (!existsSync(options.bodyFile)) {
      throw new Error(`Body file not found: ${options.bodyFile}`);
    }
    return { text: readFileSync(options.bodyFile, "utf-8"), source: "file" };
  }

  if (options.body === "-") {
    // Read from stdin with timeout
    return { text: await readStdin(30_000), source: "stdin" };
  }

  if (options.body) {
    return { text: options.body, source: "inline" };
  }

  return undefined;
}

/**
 * Read all content from stdin with a timeout.
 *
 * @param timeoutMs - Timeout in milliseconds (default: 30s)
 * @returns Content read from stdin
 */
function readStdin(timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];

    const timer = setTimeout(() => {
      process.stdin.removeAllListeners();
      process.stdin.destroy();
      reject(new Error(`Stdin read timed out after ${timeoutMs}ms. Ensure you pipe content to stdin or close the pipe.`));
    }, timeoutMs);

    process.stdin.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolvePromise(Buffer.concat(chunks).toString("utf-8"));
    });

    process.stdin.on("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });

    // If stdin is a TTY (not piped), end immediately with empty
    if (process.stdin.isTTY) {
      clearTimeout(timer);
      resolvePromise("");
    }

    process.stdin.resume();
  });
}

/**
 * Body text handed to {@link planCreate} instead of reading `--body` /
 * `--body-file` / stdin. `create-batch` passes each item's body this way,
 * tagged `"file"` so it is taken verbatim (no `\n` escape expansion).
 */
export interface ResolvedBody {
  text: string;
  source: "file" | "stdin" | "inline";
}

/** What {@link planCreate} decided — the exact config the build/write uses. */
export interface PlannedCreate {
  config: GenericAssetCreationConfig;
  /** The trimmed label, echoed back in the command's JSON output. */
  label: string;
}

export interface CreateContextOptions {
  /**
   * The filesystem adapter every lookup goes through. Default: a
   * {@link PlanningFsAdapter} — the same memoising adapter `create-batch`
   * passes (#4291). It is not an optimisation of one lookup but of their
   * NUMBER: `planCreate`'s collaborators each walk the vault independently
   * (class index, status resolution ×2, class-neighbour scan, shape load), and
   * the base {@link NodeFsAdapter} caches nothing, so the same file was read
   * once per collaborator — measured five full passes, 84 618 reads over
   * 16 923 files, 12 s wall.
   *
   * Safe for the single `create` for the same reason it is safe for a batch:
   * planning never writes. The write half runs on a separate
   * `FileSystemVaultAdapter`, so nothing memoised here can be read back after
   * a write — and the adapter drops every memo on a mutation anyway.
   */
  fsAdapter?: NodeFsAdapter;
  /** Diagnostics sink. Default: `process.stderr.write` — `create` unchanged. */
  warn?: (text: string) => void;
  /**
   * UIDs of the assets the same batch is about to write; a UUID wikilink to one
   * of them passes validation. Empty for `create`.
   */
  pendingUids?: ReadonlySet<string>;
}

/**
 * The services one `create` run uses — shared, for `create-batch`, by every
 * item of the run (req 1848dff9-bb2e-43a9-95e7-d917d6cef552).
 *
 * Each member is built on FIRST USE, at the point in {@link planCreate} where
 * `create` has always built it, so a single `create` constructs the same
 * objects in the same order as before this class existed. What a batch gains
 * is that the second item finds them built: the class index, the TBox property
 * walk and the shape load run once per invocation instead of once per item.
 * Those are the vault-wide scans a `create` pays for — every vault file read 4
 * times, measured 2026-09-25 on vault-exodev (34,935 files, 17-23 s per create).
 */
export class CreateContext {
  readonly vaultPath: string;
  readonly warn: (text: string) => void;
  private readonly options: CreateContextOptions;
  private fsAdapterInstance?: NodeFsAdapter;
  private classResolverInstance?: ClassResolverService;
  private wikilinkValidatorInstance?: WikilinkValidator;
  private propertyNameValidatorInstance?: PropertyNameValidator;
  private statusResolverInstance?: EffortStatusResolver;
  private shapeRegistryLoad?: Promise<ShapeRegistry>;
  private tboxScanFilterLoad?: Promise<
    ((absolutePath: string) => boolean) | undefined
  >;
  private assetUidIndexLoad?: Promise<AssetLookupIndex | undefined>;
  private cacheManagerLoad?: Promise<CacheManager>;
  private unvouchedLoad?: Promise<
    { scan: ClassScanIndex; files: ReadonlySet<string> } | undefined
  >;
  private basenameIndexLoad?: Promise<ReadonlyMap<string, readonly string[]>>;
  private readonly neighbourScans = new Map<string, Promise<ClassNeighbourScan>>();

  constructor(vaultPath: string, options: CreateContextOptions = {}) {
    this.vaultPath = vaultPath;
    this.options = options;
    this.warn =
      options.warn ??
      ((text: string): void => {
        process.stderr.write(text);
      });
  }

  get fsAdapter(): NodeFsAdapter {
    this.fsAdapterInstance ??=
      this.options.fsAdapter ??
      new PlanningFsAdapter(this.vaultPath, {
        // #4291 — the anchor lookup (`findFileByUID` → `findFilesByMetadata`)
        // reads every file's frontmatter to find ONE asset. The cache already
        // holds `exo__Asset_uid` per file; hand it over so the lookup narrows
        // its candidates instead of scanning. `undefined` ⇒ today's scan.
        lookupIndex: () => this.assetLookupIndex(),
      });
    return this.fsAdapterInstance;
  }

  /**
   * #4291 — the cache-derived lookup index, resolved once per invocation.
   * Shares nothing with {@link tboxScanFilter} but the cache file, which
   * `CacheManager` reads once per instance.
   */
  private assetLookupIndex(): Promise<AssetLookupIndex | undefined> {
    this.assetUidIndexLoad ??= (async () => {
      try {
        const index = await (await this.cacheManager()).assetLookupIndex();
        return index ?? undefined;
      } catch {
        return undefined;
      }
    })();
    return this.assetUidIndexLoad;
  }

  /**
   * The ONE `CacheManager` of this invocation (#4264 + #4291).
   *
   * Every consumer that touches the cache goes through this instance — the two
   * #4291 lookups here, and `--validate` / `--write-through` in the command
   * half — because `CacheManager` only skips re-reading `triples.json` (95.8 MB
   * on the measured vault) for a caller holding the SAME instance. Two
   * instances would parse it twice and hand back identical data.
   *
   * ⛤ #4291 widened this deliberately: before it, a bare `create` never loaded
   * the cache module at all, and the narrow module graph of the default path
   * was the reason. That trade is now the other way round — the default path
   * is exactly the one whose corpus pass the cache removes.
   */
  cacheManager(): Promise<CacheManager> {
    this.cacheManagerLoad ??= (async () => {
      const { CacheManager } = await import("../cache/CacheManager.js");
      return new CacheManager(this.vaultPath);
    })();
    return this.cacheManagerLoad;
  }

  get classResolver(): ClassResolverService {
    this.classResolverInstance ??= new ClassResolverService(this.fsAdapter, {
      narrow: (name) => this.classDefinitionCandidates(name),
    });
    return this.classResolverInstance;
  }

  /**
   * ems__Bug de7a7592 — the files the cache cannot vouch for, which every
   * narrowed scan therefore reads: files `getMarkdownFiles()` lists that have
   * no cache entry (the cache walk skips symlinks, the glob follows them) and
   * entries with no own `exo__Asset_uid` or label literal (a converter-skipped
   * file; an Exo 0.0.3-format note, whose entry holds only a filename).
   * `undefined` — no valid cache — means "scan everything", as before.
   */
  private unvouchedFiles(): Promise<
    { scan: ClassScanIndex; files: ReadonlySet<string> } | undefined
  > {
    this.unvouchedLoad ??= (async () => {
      try {
        const scan = await (await this.cacheManager()).classScanIndex();
        if (!scan) {
          return undefined;
        }
        const files = new Set<string>(scan.withoutIdentity);
        for (const file of await this.fsAdapter.getMarkdownFiles()) {
          if (!scan.paths.has(file)) {
            files.add(file);
          }
        }
        return { scan, files };
      } catch {
        return undefined;
      }
    })();
    return this.unvouchedLoad;
  }

  /** Vault-relative markdown paths by file name without `.md`, built once. */
  private markdownByBasename(): Promise<ReadonlyMap<string, readonly string[]>> {
    this.basenameIndexLoad ??= (async () => {
      const byName = new Map<string, string[]>();
      for (const file of await this.fsAdapter.getMarkdownFiles()) {
        const name = (file.split("/").pop() ?? file).replace(/\.md$/, "");
        const at = byName.get(name);
        if (at) at.push(file);
        else byName.set(name, [file]);
      }
      return byName;
    })();
    return this.basenameIndexLoad;
  }

  /**
   * ems__Bug de7a7592 — the files that can define class `name`: everything
   * labelled `name`, `exo__Class` or `ims__Class`, every file NAMED `name`
   * (the class index keys a definition by its basename too, and the cache
   * knows only labels), and every file the cache cannot vouch for. Before this
   * the class index read every file of the vault to resolve one short name
   * (75 964 reads on a vault-exodev clone, 2026-12-04).
   * `undefined` — no valid cache — keeps the full scan.
   */
  private async classDefinitionCandidates(
    name: string,
  ): Promise<ReadonlySet<string> | undefined> {
    const index = await this.assetLookupIndex();
    const unvouched = await this.unvouchedFiles();
    if (!index || !unvouched) {
      return undefined;
    }
    // `unvouched.files` holds the converter-skipped entries (`unknownPaths`) too.
    const candidates = new Set<string>(unvouched.files);
    for (const label of [name, "exo__Class", "ims__Class"]) {
      for (const p of index.byLabel.get(label) ?? []) {
        candidates.add(p);
      }
    }
    for (const p of (await this.markdownByBasename()).get(name) ?? []) {
      candidates.add(p);
    }
    return candidates;
  }

  /**
   * ems__Bug de7a7592 — the files {@link scanClassNeighbours} can count as
   * siblings of the class, or `undefined` (no valid cache) for the full scan.
   *
   * The scan counts a file when a wikilink TARGET of its `exo__Instance_class`
   * equals the class UID, the `--class` argument, or the label of the class's
   * own definition. The cache holds the reference as the converter emitted it
   * (`NoteToRDFConverter.valueToClassURI`): the literal `[[target]]`; a file
   * IRI holding a uid-named target's path; or a symbolic `…/<prefix>#<Name>`
   * IRI — of the target's own TBox-form name, of the label of the file a
   * `[[uid]]` resolves to (by file name, not by declared uid; the uid is not
   * in the IRI), or of the ALIAS of a
   * `[[uid|alias]]` reference (Issue #2742: the target is lost). A file is a
   * candidate when one of its class values
   *   - contains a target, or ends with the `#<Name>` tail of a TBox-form
   *     one; or
   *   - is a symbolic IRI the cache cannot resolve to a known label — another
   *     namespace (W3C), or an alias naming no asset (a typo: measured on
   *     vault-bot-kitelev, `[[<ems__OfflineMeeting>|ems__OffineMeeting]]`);
   * plus every file the cache cannot vouch for and the definition files
   * themselves. (A
   * file with a uid and a label but no class value needs no clause: the
   * converter emits a triple for every class value it is given.)
   *
   * ⛔ Not exact in ONE case, named: an alias that is the label of ANOTHER
   * existing asset (`[[<uid of A>|<label of B>]]`). The graph types that file
   * as B, the frontmatter scan counts it for A, and nothing in the cache keeps
   * A. Measured 2026-12-04: 0 such references on vault-exodev (956 alias-form
   * class references), 1 on vault-bot-kitelev (691) — and that one's uid is a
   * property definition, not a class.
   */
  private async neighbourCandidates(
    classUid: string,
    classLabel: string,
  ): Promise<ReadonlySet<string> | undefined> {
    const unvouched = await this.unvouchedFiles();
    if (!unvouched) {
      return undefined;
    }
    const { scan, files } = unvouched;
    const targets = new Set<string>(
      [classUid, classLabel].filter((t): t is string => Boolean(t)),
    );
    // The converter resolves `[[<uid>]]` by FILE NAME — any file whose name
    // starts with the uid, the last one walked winning
    // (`FileSystemVaultAdapter.buildUuidIndex`) — and takes that file's label,
    // whatever uid the file itself declares (a `<uid>.old.md` backup). So every
    // such file's label is a target too, next to the label of the file that
    // declares the uid. The names come from the cache's own walk as well as
    // the glob: the walk follows a directory link to any depth, the glob one
    // level only, and the converter resolved over the walk.
    const uidLower = classUid.toLowerCase();
    const listed = new Set<string>([
      ...scan.paths,
      ...(await this.fsAdapter.getMarkdownFiles()),
    ]);
    const namedByUid = classUid
      ? [...listed].filter((file) =>
          (file.split("/").pop() ?? file).toLowerCase().startsWith(uidLower),
        )
      : [];
    const definitions = [
      ...(classUid ? (scan.byUid.get(classUid) ?? []) : []),
      ...namedByUid,
      ...files,
    ];
    for (const file of definitions) {
      let metadata: Record<string, unknown>;
      try {
        metadata = await this.fsAdapter.getFileMetadata(file);
      } catch {
        continue;
      }
      const uid = metadata["exo__Asset_uid"];
      // Exact, as the frontmatter scan compares it.
      const declaresUid = uid === classUid;
      if (!classUid || (!declaresUid && !namedByUid.includes(file))) {
        continue;
      }
      const label = metadata["exo__Asset_label"];
      if (typeof label === "string" && label !== "") {
        targets.add(label);
      }
    }
    const tails: string[] = [];
    for (const target of targets) {
      const separator = target.indexOf("__");
      if (separator > 0 && separator + 2 < target.length) {
        const name = target.slice(separator + 2);
        tails.push(`#${name}`);
      }
    }
    // Case-blind: the frontmatter scan matches `[[<UID>]]` to `--class <UID>`
    // as typed, while the cache holds a file IRI with the file's own (lower-
    // case) uid. Over-admitting costs a read; under-admitting moves the asset.
    const needles = [...targets].map((target) => target.toLowerCase());
    const admits = ({ type, value }: ClassValue): boolean => {
      const lower = value.toLowerCase();
      if (needles.some((needle) => lower.includes(needle))) return true;
      if (tails.some((tail) => value.endsWith(tail))) return true;
      if (type !== "IRI" || value.startsWith("obsidian://")) return false;
      const symbolic = /^https:\/\/exocortex\.my\/ontology\/([^#/]+)#(.+)$/.exec(value);
      return !symbolic || !scan.labels.has(`${symbolic[1]}__${symbolic[2]}`);
    };
    const candidates = new Set<string>(definitions);
    for (const [file, values] of scan.classValues) {
      if (values.some(admits)) {
        candidates.add(file);
      }
    }
    return candidates;
  }

  get wikilinkValidator(): WikilinkValidator {
    this.wikilinkValidatorInstance ??= new WikilinkValidator(this.fsAdapter, {
      pendingUids: this.options.pendingUids,
    });
    return this.wikilinkValidatorInstance;
  }

  /**
   * The text reader `planCreate`'s vault-walking collaborators share (#4291).
   *
   * `ShapeLoader` and `PropertyNameValidator` walk the vault themselves rather
   * than through the adapter, so before they shared a reader each re-read the
   * whole corpus. `undefined` when the adapter does not memoise — the
   * collaborator then falls back to `fs/promises`, i.e. exactly its prior
   * behaviour, which is what keeps this an optimisation and not a dependency.
   */
  private get sharedReader():
    | ((filePath: string, encoding: "utf-8") => Promise<string>)
    | undefined {
    const adapter = this.fsAdapter;
    return adapter instanceof PlanningFsAdapter
      ? (filePath: string): Promise<string> => adapter.readFileAbsolute(filePath)
      : undefined;
  }

  /**
   * #4291 — the READ filter both TBox scans share, resolved ONCE per
   * invocation and memoised (they run one after the other, so without this the
   * cache would be read twice).
   *
   * `undefined` — a stale, legacy or absent cache, any failure — means "read
   * every file", i.e. exactly the pre-#4291 walk. That is what makes the
   * optimisation cache-OPPORTUNISTIC: no cache is ever built here, because
   * building one parses the corpus and would make the cold path slower than
   * the walk it replaces.
   */
  private tboxScanFilter(): Promise<((absolutePath: string) => boolean) | undefined> {
    this.tboxScanFilterLoad ??= (async () => {
      try {
        const paths = await (await this.cacheManager()).tboxScanPaths();
        if (paths === null) return undefined;
        // The scans walk with absolute paths; the cache records vault-relative
        // ones. Resolve the vault root ONCE and compare on the relative tail,
        // so a symlinked / non-normalised `--vault` cannot silently reject
        // every file (which would look like "the TBox is empty", not an error).
        const root = resolve(this.vaultPath);
        return (absolutePath: string): boolean => {
          const relative = relativePath(root, absolutePath);
          return paths.has(relative);
        };
      } catch {
        // Fail-open: an unreadable cache must cost a full walk, never a throw.
        return undefined;
      }
    })();
    return this.tboxScanFilterLoad;
  }

  get propertyNameValidator(): PropertyNameValidator {
    this.propertyNameValidatorInstance ??= new PropertyNameValidator(
      this.vaultPath,
      {
        warn: (msg) => this.warn(`⚠ ${msg}\n`),
        readFile: this.sharedReader,
        scanFilter: () => this.tboxScanFilter(),
      },
    );
    return this.propertyNameValidatorInstance;
  }

  get statusResolver(): EffortStatusResolver {
    this.statusResolverInstance ??= new EffortStatusResolver(this.fsAdapter);
    return this.statusResolverInstance;
  }

  /**
   * SHACL-lite shape registry for cardinality-aware serialization (issues
   * #3099, #3179), loaded once. A load failure is non-fatal: an EMPTY registry
   * (not undefined) keeps the core on the cardinality-aware formatter, so
   * `create` stays byte-identical to its prior behaviour.
   */
  shapeRegistry(): Promise<ShapeRegistry> {
    this.shapeRegistryLoad ??= ShapeLoader.loadFromVaultFS(this.vaultPath, {
      readFile: this.sharedReader,
      scanFilter: () => this.tboxScanFilter(),
    }).catch(() => new ShapeRegistry());
    return this.shapeRegistryLoad;
  }

  /**
   * {@link scanClassNeighbours}, memoised per (class, anchor): every item of a
   * batch that shares both would otherwise re-scan the whole vault. The result
   * is read-only to its consumers (`pickCanonicalHome` and the fail-open
   * diagnostic only read it), so sharing it is safe.
   */
  scanClassNeighbours(
    classUid: string,
    classLabel: string,
    isDefinedBy: unknown,
  ): Promise<ClassNeighbourScan> {
    const key = JSON.stringify([classUid, classLabel, isDefinedBy ?? null]);
    let scan = this.neighbourScans.get(key);
    if (!scan) {
      scan = (async () =>
        scanClassNeighbours(
          this.fsAdapter,
          classUid,
          classLabel,
          isDefinedBy,
          await this.neighbourCandidates(classUid, classLabel).catch(
            () => undefined,
          ),
        ))();
      this.neighbourScans.set(key, scan);
    }
    return scan;
  }
}

/**
 * The anchor state named by the fail-open warning (req ec3e7b15) and the
 * refusal (req f719510f) — one wording for both. `absent` and `empty` are
 * distinguished on purpose: `--property exo__Asset_isDefinedBy=` writes the key
 * with an empty value, so "is absent" would be a false statement about the
 * asset that is being created.
 */
function describeAnchorState(isDefinedBy: unknown): string {
  return isDefinedBy === undefined || isDefinedBy === null
    ? "exo__Asset_isDefinedBy is absent"
    : String(isDefinedBy).length === 0
      ? "exo__Asset_isDefinedBy is empty"
      : `exo__Asset_isDefinedBy=${String(isDefinedBy)} resolved no folder and no sibling shares that anchor`;
}

/** How a sibling anchor (a wikilink target, or null for none) is printed. */
function formatAnchor(anchor: string | null): string {
  return anchor === null ? "no anchor" : `[[${anchor}]]`;
}

/**
 * The req f719510f refusal text: the stable prefix, the anchor state, every
 * home (top 3 by sibling count) with the anchors its siblings carry — so the
 * caller can copy the anchor of the intended home instead of guessing — and the
 * `--allow-inbox` escape. Built from the same neighbour scan that decided the
 * placement, so its numbers are the decision's numbers.
 */
function formatInboxRefusal(
  classArg: string,
  isDefinedBy: unknown,
  homes: Array<[string, number]>,
  anchorsByFolder: Map<string, Map<string | null, number>>,
): string {
  const anchorState = describeAnchorState(isDefinedBy);
  const lines = homes.slice(0, 3).map(([folder, count]) => {
    const anchors = Array.from(
      (anchorsByFolder.get(folder) ?? new Map<string | null, number>()).entries(),
    )
      .sort(
        (a, b) =>
          b[1] - a[1] ||
          (formatAnchor(a[0]) < formatAnchor(b[0]) ? -1 : 1),
      )
      .map(([anchor, n]) => `${formatAnchor(anchor)} (${n})`)
      .join(", ");
    return `  - ${folder} (${count}) — anchor ${anchors}`;
  });
  const more =
    homes.length > 3 ? [`  - … +${homes.length - 3} more home(s)`] : [];
  return [
    `CO_LOCATION_FAIL_OPEN_REFUSED: this asset of class ${classArg} would land in \`${DEFAULT_INBOX_FOLDER}/\` — ${anchorState} — while the class has homes elsewhere; nothing was written.`,
    `  Homes of the class (sibling count, anchors their siblings carry):`,
    ...lines,
    ...more,
    `  Set exo__Asset_isDefinedBy to the anchor of the intended home (a \`!\`-prefixed anchor needs --skip-wikilink-validation),`,
    `  or pass --allow-inbox to write into \`${DEFAULT_INBOX_FOLDER}/\` anyway.`,
  ].join("\n");
}

/**
 * Everything `create` decides BEFORE it writes — as ONE function that both
 * `create` and `create-batch` call (req 1848dff9-bb2e-43a9-95e7-d917d6cef552):
 * the label / alias / property-key / body guards, class resolution, the
 * effort-status default and its conflicts, declared-range typing, wikilink
 * validation, the isDefinedBy range guard and co-location.
 *
 * It writes nothing; the caller builds, validates, previews or writes the
 * returned config. That is what lets a batch plan every item before its first
 * write — and why the two commands cannot drift apart: there is no second copy
 * of any of these rules. Errors are thrown exactly as `create` always threw
 * them; `create` hands them to `ErrorHandler`, `create-batch` collects them.
 */
export async function planCreate(
  options: CreateCommandOptions,
  ctx: CreateContext,
  bodyOverride?: ResolvedBody,
): Promise<PlannedCreate> {
  const vaultPath = ctx.vaultPath;

  // Label validation (core is intentionally lenient — it simply omits
  // the label when blank; `cli create` requires a non-empty label).
  if (!options.label || options.label.trim().length === 0) {
    throw new Error("Label cannot be empty");
  }
  const trimmedLabel = options.label.trim();

  assertAliasesAreNotAList(options.aliases);

  // Parse properties from --property flags. Kept mutable so the effort
  // status default can be injected (issue #3849) before `propertyValues`
  // is finalised below.
  const properties = parseProperties(options.property);

  // Validate property NAMES against the mounted TBox (RFC 430e84f1, P1).
  // `create` already rejects a dangling wikilink VALUE (WikilinkValidator);
  // this closes the twin fail-silent hole on the KEY — a `--property` key
  // whose name does not exist in the mounted TBox is rejected fail-loud
  // with a fuzzy suggestion + a machine-readable `{ unknown, suggestions }`
  // structured error, so an LLM agent's typo (`ems__Effort_parentEffort`)
  // cannot silently land a DEAD property. There is deliberately NO skip
  // flag — the guarantee has no bot-accessible escape-hatch (must-have #6);
  // validation is fail-open when NO property definitions are mounted
  // (degenerate/partial profile). Validates the raw USER keys only (the
  // CLI injects its own well-known keys downstream).
  const propertyNameValidator = ctx.propertyNameValidator;
  // The RAW USER keys — deliberately NOT the full set this command ends up
  // writing. The key check judges only what the caller typed; the CLI's own
  // well-known keys are injected downstream and validating them here would
  // be wrong.
  const userPropertyKeys = Object.keys(properties);
  await propertyNameValidator.validate(userPropertyKeys);

  // Req a57f31cd — a `--property` value the graph would read as plain text is
  // refused on a REFERENCE property, before the preview and before any write.
  for (const [key, value] of Object.entries(properties)) {
    await assertReferenceValues(key, value, propertyNameValidator, "create");
  }

  // Resolve body content. `\n` escapes are expanded ONLY for the inline
  // `--body "a\nb"` form — that is exactly what issue #2288 asked for ("Given
  // --body \"Line1\\n\\nLine2\"), because a single shell argument cannot carry a
  // real newline.
  //
  // ⛔ NOT for --body-file or stdin: those already carry real newlines, so a
  // backslash-n in them is authored text (a regex, a Windows path) and expanding
  // it silently corrupts the document.
  // `create-batch` hands the item's body in directly (verbatim, like
  // --body-file); `create` reads it from --body / --body-file / stdin.
  const resolvedBody = bodyOverride ?? (await resolveBody(options));
  let body = resolvedBody?.text;
  if (body !== undefined && resolvedBody?.source === "inline") {
    body = body.replace(/\\n/g, "\n");
  }

  // REFUSE a body that leads with a COPY of a frontmatter block (ticket
  // e6abe049). `create` BUILDS the frontmatter from --class/--property, so
  // a body carrying one would be written as text below it — the asset would
  // be born with two blocks. Applies to all three body sources; a template
  // body (placeholder uid/createdAt) is accepted, see the guard's docblock.
  if (body !== undefined) {
    assertNoFrontmatterCopy(body, "create");
  }

  // CLI-side resolution + validation services (Node filesystem), held by the
  // context so a batch builds each of them — and its vault index — once.
  const fsAdapter = ctx.fsAdapter;
  const classResolver = ctx.classResolver;
  const wikilinkValidator = ctx.wikilinkValidator;

  // Resolve class short name → UUID (UID pass-through if already a UUID).
  const classUid = await classResolver.resolve(vaultPath, options.class);

  // Ticket a3f3939c / issue #4438 — the resolved class MUST exist in the vault.
  //
  // ⛔ A short name is checked by the resolver's index lookup, but a FULL UUID
  // was passed through unchecked, and `exo__Instance_class` is assembled by the
  // core service DOWNSTREAM of `propertyValues` — so the WikilinkValidator call
  // below never saw it. A partially-remembered UID therefore created an asset
  // pointing at nothing, rc=0, with no diagnostic anywhere: `validate schema
  // --shapes-mode` does not report an unresolvable class either (measured: the
  // violation/warning counts were identical before and after a manual repair).
  // The PreToolUse `validate-wikilinks` hook cannot cover this by construction
  // — a CLI create goes through Bash, not Write/Edit — so the gate has to live
  // here.
  //
  // Same escape as every other reference this command writes:
  // `--skip-wikilink-validation`. The class ref IS a wikilink, so a second flag
  // would split one guarantee across two switches. Resolution is delegated to
  // the validator (`targetExists`), which also honours the in-batch
  // `pendingUids` — a `create-batch` item may legitimately instance a class
  // created by an earlier item of the SAME batch.
  if (!options.skipWikilinkValidation) {
    if (!(await wikilinkValidator.targetExists(classUid))) {
      throw new ClassRefNotFoundError(classUid, options.class, vaultPath);
    }
  }

  // Ticket 36bd4ee0 / issue #4448 — an EXPLICIT `--created-by` MUST exist too.
  //
  // ⛔ The SAME mechanism as the class half above, on a sibling property:
  // `exo__Asset_createdBy` is assembled by the core service DOWNSTREAM of
  // `propertyValues`, so the `validatePropertyValues` call further down never
  // inspected it either. Measured on this checkout before the gate:
  // `create --created-by beef0000-0000-4000-8000-000000000111` exited 0 and
  // wrote the asset; `find <vault> -name 'beef0000*'` returned 0 while the same
  // find on a real identity uid returned 1.
  //
  // ⛤ Gated on `options.createdBy`, so the scope is the CALLER'S INPUT and the
  // ExoAssistant default is excluded BY CONSTRUCTION, not by a second
  // condition: the default is applied further down as
  // `options.createdBy || DEFAULT_CREATED_BY_UID`, and it is a product
  // constant, not input. A minimal vault that does not carry that identity file
  // must stay writable (fail-open) — asserted as a negative control axis, and
  // it is clause 4 of req b341020e's Gherkin ("the created asset has
  // exo__Asset_createdBy set to the ExoAssistant wikilink", unconditional).
  //
  // Escape, probe and batch coverage are the class half's, deliberately:
  // `--skip-wikilink-validation` (the creator ref IS a wikilink — a second flag
  // would split one guarantee across two switches), `targetExists` (ONE place
  // owns UID-filename → `exo__Asset_uid` scan → label-form linkpath → in-batch
  // `pendingUids`), and `create-batch` inherits the refusal because it runs
  // every item through this function — so a batch item naming an identity
  // created by ANOTHER item of the same batch stays legal, in either direction:
  // `create-batch` builds `pendingUids` from the WHOLE batch before the planning
  // loop starts, so membership does not depend on item order. (⛔ #4446's comment
  // above says "an EARLIER item" for the class half; measured here, that
  // ordering is not a guarantee the code makes or needs — #4438's own axis K11
  // already pins the later-item direction. Left unchanged there: it is a comment
  // outside this ticket, with no behavioural consequence.)
  //
  // ⚠ The condition is a TRUTHINESS check, so `--created-by ""` — an explicit but
  // empty flag — is treated like no flag at all and falls through to the default
  // below. No dangling reference can result (the empty string is never written),
  // and axis C11 pins that deliberately rather than leaving it to be rediscovered.
  const explicitCreatedBy = options.createdBy;
  if (!options.skipWikilinkValidation && explicitCreatedBy) {
    if (!(await wikilinkValidator.targetExists(explicitCreatedBy))) {
      throw new CreatedByRefNotFoundError(explicitCreatedBy, vaultPath);
    }
  }

  // Effort status default (issue #3849): a status-bearing class
  // (ems__Effort or a subclass, detected by walking exo__Class_superClass
  // to ems__Effort — no hardcoded class list) gets a default
  // ems__Effort_status of Backlog on create, the status a Write-template
  // gives for free, so a fresh Task/Project skips the two-step
  // `set-draft-status → move-to-backlog` chain. A non-status-bearing
  // class never gets a status. An explicit `--property
  // ems__Effort_status=...` always wins (and conflicts with --status).
  //
  // `--no-status` (issue #3928) is the explicit opt-out: for a
  // status-bearing class it SUPPRESSES the default injection so a
  // recurring/template prototype is created without a status (matching
  // its status-less siblings) — a no-op for a non-status-bearing class
  // (none was injected anyway). Commander pairs `--no-status` with the
  // `status` key → `options.status === false`; `--status <name>` → a
  // string; neither → undefined.
  const statusResolver = ctx.statusResolver;
  const noStatus = options.status === false;
  const statusName =
    typeof options.status === "string" ? options.status : undefined;
  const explicitStatus = EFFORT_STATUS_KEY in properties;
  if (noStatus && explicitStatus) {
    throw new Error(
      `Cannot pass both --no-status and --property ${EFFORT_STATUS_KEY}=... (ambiguous — cannot both suppress and set the status). Use one.`,
    );
  }
  if (statusName && explicitStatus) {
    throw new Error(
      `Cannot pass both --status and --property ${EFFORT_STATUS_KEY}=... (ambiguous). Use one.`,
    );
  }
  if (!explicitStatus && !noStatus) {
    const statusBearing = await statusResolver.isStatusBearing(classUid);
    if (statusName) {
      if (!statusBearing) {
        throw new Error(
          `--status only applies to status-bearing classes (ems__Effort subclasses); '${options.class}' is not one.`,
        );
      }
      const statusUid = await statusResolver.resolveStatusUid(statusName);
      if (!statusUid) {
        throw new Error(
          `Unknown status '${statusName}' — no matching ems__EffortStatus<Name> enum asset found in the vault.`,
        );
      }
      properties[EFFORT_STATUS_KEY] = `[[${statusUid}]]`;
    } else if (statusBearing) {
      // Default Backlog — fail-open: if the enum can't be resolved
      // (degenerate vault without the ems status enums mounted) keep the
      // historical no-status behaviour rather than failing the create.
      const backlogUid =
        await statusResolver.resolveStatusUid(DEFAULT_STATUS_NAME);
      if (backlogUid) {
        properties[EFFORT_STATUS_KEY] = `[[${backlogUid}]]`;
      } else {
        ctx.warn(
          `⚠ status-bearing class but no ${DEFAULT_STATUS_NAME} status enum found in the vault — created without ems__Effort_status.\n`,
        );
      }
    }
  }

  // Finalise propertyValues AFTER any status injection so the injected
  // status is wikilink-validated and co-location still reads isDefinedBy.
  const propertyValues =
    Object.keys(properties).length > 0 ? properties : undefined;

  // Ticket 2227d660: the one-pass TBox scan also yields each def's declared
  // `exo__Property_range`; handed to the core service so every scalar is
  // typed by its declaration (a canonical negative under `xsd:integer`
  // stays bare, a number under `xsd:string` is quoted). Empty when no
  // property TBox is mounted → shape-based typing as before.
  //
  // Ticket 3fc34b92: naming the addressed properties also scopes the
  // duplicate-range diagnostic to them — a conflicting twin of some OTHER
  // property in the mounted TBox is not this command's business. The set is
  // taken HERE, from the FINAL state of `properties`, because "addressed"
  // means "actually written" and the CLI injects its own keys above
  // (`ems__Effort_status`, explicit or the default Backlog). Reading the
  // final state rather than listing the known injections is what keeps the
  // next injection covered by construction. ⛔ NOT `userPropertyKeys`:
  // that set is the key check's, and the two concepts differ exactly by
  // what the CLI adds for the caller.
  const writtenProperties = Object.keys(properties);
  const declaredRanges =
    await propertyNameValidator.declaredRanges(writtenProperties);

  // Validate property wikilinks (unless skipped).
  if (propertyValues && !options.skipWikilinkValidation) {
    await wikilinkValidator.validatePropertyValues(propertyValues);
  }

  // Co-location placement (RFC 0b7a2fad CR-1, issue #3520): when
  // `exo__Asset_isDefinedBy` resolves to an on-disk ontology file, place
  // the new asset in that ontology's folder — the same resolver used by
  // `apply repair-folder` / `audit co-location`. Fail-open to the inbox
  // default when isDefinedBy is missing / `!`-prefixed / unresolvable.
  let folderPath = DEFAULT_INBOX_FOLDER;
  const isDefinedByRaw = propertyValues?.["exo__Asset_isDefinedBy"];
  // isDefinedBy is cardinality-1; if a user degenerate-passes it more than
  // once (→ array), co-locate by the first reference.
  const isDefinedBy = Array.isArray(isDefinedByRaw)
    ? isDefinedByRaw[0]
    : isDefinedByRaw;

  // RANGE guard (ticket d8c3c86b): the resolver below only asks WHERE the
  // target lives; nothing asked WHAT it is, so a prototype passed as the
  // anchor was accepted and wrote an sh:class violation. Placed here — before
  // the build, before --dry-run and before the write — so the refusal is the
  // same on every path; the resolution it needs is the one co-location is
  // about to do anyway.
  const isDefinedByCheck = await assertIsDefinedByIsOntology(
    isDefinedByRaw,
    fsAdapter,
    "",
    "create",
  );
  if (isDefinedBy) {
    // ⛤ REUSE the guard's resolution instead of resolving the same anchor a
    // second time. `findReferencedFile`'s last resort globs the vault and
    // parses every file's frontmatter uncached, so the second pass costs
    // about as much as the first (measured ~1.0x, and ~3.4 s on a 40,977-asset
    // vault) — that is the difference between "this guard is free because
    // create already resolves the anchor" being a CLAIM and being TRUE by
    // construction. Co-location takes the first value, as it always has.
    const coLocatedFolder = coLocationFolderFromPath(
      isDefinedByCheck.targetPaths[0] ?? null,
    );
    // Truthy → a resolved subfolder. The empty string "" (root-level
    // ontology, dirname → ".") is intentionally falsy here, so a brand
    // new asset is kept in the inbox rather than written to the vault
    // root — a degenerate case that does not occur under CR-1 (ontologies
    // live under assetspaces/<ns>/).
    if (coLocatedFolder) {
      folderPath = coLocatedFolder;
    }
  }

  // Priority 2 (issue #3934): when isDefinedBy did NOT resolve a folder
  // (bang-anchor `[[!kitelev]]` / `[[!aiKnow]]`, empty, or unresolvable —
  // folderPath is still the inbox default), co-locate the new asset next
  // to existing sibling instances that share BOTH the SAME class AND the
  // SAME isDefinedBy anchor, deriving the folder from where those siblings
  // already live. Data-driven neighbour co-location (no hardcoded
  // class→folder map): the product obeys the co-location invariant itself
  // instead of requiring an explicit `--folder`. Matching on the anchor
  // too (not class alone) is required because one class can span homes —
  // e.g. `inbox__ExoAssistantKnowledge` is used for RFCs (`[[!kitelev]]` →
  // exodev/inbox) AND for ExoAssistant infra knowledge (resolvable
  // isDefinedBy → exoass); class alone would let the latter outvote the
  // RFCs. Fail-open to the inbox default when no class+anchor sibling
  // exists. `options.class` may be a UID or a short-name; it is matched
  // (alongside the resolved classUid) against each instance's
  // `exo__Instance_class` wikilink target in any of its forms.
  if (folderPath === DEFAULT_INBOX_FOLDER) {
    const scan = await ctx.scanClassNeighbours(
      classUid,
      options.class,
      isDefinedBy,
    );
    const neighbourFolder = pickCanonicalHome(scan.sameAnchor);
    if (neighbourFolder) {
      folderPath = neighbourFolder;
    } else {
      // Fail-open diagnostic (issue 3f8b640f, @req:ec3e7b15-766f-4323-8c58-da7d34fb5fd9):
      // BOTH priorities declined, so the asset lands in `01 Inbox/` — a
      // folder that need not even exist and that `audit co-location`
      // skips by design (an empty isDefinedBy is a documented skip
      // reason). ⛔ SUPERSEDED (req f719510f, 2026-12-03): when the class
      // has a home elsewhere this is now a REFUSAL (exit 2, nothing
      // written) unless `--allow-inbox` is given; only with that flag does
      // the original contract hold — rc 0, a single JSON document on
      // stdout, and this warning on stderr.
      //
      // The warning is emitted ONLY when the class demonstrably HAS a
      // home elsewhere (`anyAnchor` holds a folder other than the inbox
      // default / vault root). A class with no instances yet, or one
      // whose instances legitimately live in the inbox, stays silent —
      // the condition is derived from the same scan that made the
      // placement decision, not authored beside it.
      const homes = Array.from(scan.anyAnchor.entries())
        // A subfolder of the inbox is the inbox too (review of PR #4668):
        // naming `01 Inbox/sub` a home would refuse a write the class's own
        // siblings already live next to.
        .filter(
          ([folder]) =>
            folder !== "" &&
            folder !== DEFAULT_INBOX_FOLDER &&
            !folder.startsWith(`${DEFAULT_INBOX_FOLDER}/`),
        )
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      if (homes.length > 0) {
        // req f719510f — the warning condition above IS the proof that the
        // place is wrong (the class has a home, the caller gave no anchor that
        // leads there), so without explicit consent it is a refusal: thrown
        // here, before the build, the `--dry-run` preview and the write, so it
        // is the same on every path and `create-batch` reports it per item.
        if (!options.allowInbox) {
          throw new InboxFailOpenRefusedError(
            formatInboxRefusal(
              options.class,
              isDefinedBy,
              homes,
              scan.anyAnchorAnchors,
            ),
            { class: options.class },
          );
        }
        const shown = homes
          .slice(0, 3)
          .map(([folder, count]) => `${folder} (${count})`)
          .join(", ");
        const more =
          homes.length > 3 ? `, +${homes.length - 3} more` : "";
        const anchorState = describeAnchorState(isDefinedBy);
        // "would land" rather than "lands": the write happens ~150 lines
        // below and `--validate` can still refuse it, while `--dry-run`
        // never writes at all — the placement is decided here, the file
        // is not.
        ctx.warn(
          `⚠ co-location fail-open: this asset would land in \`${DEFAULT_INBOX_FOLDER}/\` — ${anchorState}.\n` +
            `  Existing homes of class ${options.class}: ${shown}${more}.\n` +
            `  Set exo__Asset_isDefinedBy to the anchor used by the intended home ` +
            `(a \`!\`-prefixed anchor needs --skip-wikilink-validation).\n`,
        );
      }
    }
  }

  // Load SHACL-lite shape registry from vault for cardinality-aware
  // property serialization (issues #3099, #3179). Failure here is
  // non-fatal — fall back to an EMPTY registry (not undefined) so the
  // core still takes the cardinality-aware formatter and `cli create`
  // stays byte-identical to its prior behaviour (scalar default per
  // #3179) even when shapes cannot be loaded.
  // The context loads it once per invocation and applies that fallback.
  const shapeRegistry = await ctx.shapeRegistry();

  // Delegate the domain logic (frontmatter assembly, UID-canon class
  // ref, cardinality, timestamp, body) to the shared core service.
  // `cli create` opts into the domain fields the plugin/apply omit:
  //  - classRefForm 'uuid' → `[[<uuid>]]` strip-canon
  //  - createdBy defaults to ExoAssistant when `--created-by` is omitted
  //    (issue #3849 — the default is CLI-scoped; the core applies no
  //    implicit default, so plugin/apply stay byte-identical)
  //  - folder = co-located ontology folder (or `01 Inbox` fail-open),
  //    aliases, timezone (Asia/Almaty default), body
  //  - shapeRegistry → cardinality-aware property emission
  const config: GenericAssetCreationConfig = {
    className: options.class,
    classRefForm: "uuid",
    classUid,
    label: trimmedLabel,
    aliases: options.aliases,
    folderPath,
    createdBy: options.createdBy || DEFAULT_CREATED_BY_UID,
    timezone: options.timezone || DEFAULT_TIMEZONE,
    body,
    propertyValues,
    shapeRegistry,
    declaredRanges,
  };

  return { config, label: trimmedLabel };
}

/**
 * Creates the 'create' subcommand for universal asset creation.
 *
 * @returns Commander Command instance configured for asset creation
 *
 * @example
 * ```bash
 * # Create a permanent note
 * exocortex create --class ztlk__PermanentNote --label "My Note" --vault /path/to/vault
 *
 * # With properties and body
 * exocortex create --class ztlk__PermanentNote \
 *   --label "My Note" \
 *   --property "ztlk__Note_developedFrom=[[uuid|Label]]" \
 *   --body "# Content here" \
 *   --vault /path/to/vault
 *
 * # Dry run
 * exocortex create --class ztlk__PermanentNote --label "Test" --dry-run --vault /path/to/vault
 *
 * # Body from file
 * exocortex create --class ztlk__PermanentNote --label "Test" --body-file /tmp/content.md --vault /path/to/vault
 *
 * # Body from stdin
 * echo "# Content" | exocortex create --class ztlk__PermanentNote --label "Test" --body - --vault /path/to/vault
 * ```
 */
export function createCommand(): Command {
  return new Command("create")
    .description("Create a new vault asset with auto-generated UUID, timestamp, and frontmatter")
    .requiredOption("--class <name>", "Class short name (e.g. ztlk__PermanentNote) or UUID")
    .requiredOption("--label <text>", "Human-readable label for the asset")
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--aliases <names...>", "Additional aliases for the asset")
    .option("--property <key=value...>", "Property key-value pairs (repeatable; the SAME key passed more than once accumulates into a YAML array)", collect, [])
    .option("--body <text>", "Markdown body content (use '-' to read from stdin)")
    .option("--body-file <path>", "Read body content from file")
    .option("--dry-run", "Preview frontmatter without writing file")
    .option("--created-by <uuid>", "Creator UUID (defaults to ExoAssistant; an explicitly passed uid must exist in the vault — issue #4448)")
    .option("--status <name>", "ems__Effort_status for status-bearing classes (default: Backlog; e.g. Draft, Doing, Done). Errors for non-status-bearing classes.")
    .option("--no-status", "For a status-bearing class, do NOT inject the default ems__Effort_status — create a status-less prototype/template (issue #3928). No-op for a non-status-bearing class. Mutually exclusive with --status / --property ems__Effort_status.")
    .option("--yes", "Accepted for symmetry with the apply subcommands (create is non-interactive; no-op)")
    .option("--timezone <tz>", "Timezone for timestamps (defaults to Asia/Almaty)")
    .option(
      "--skip-wikilink-validation",
      "Skip wikilink existence validation — for --property VALUES, for the --class reference written as exo__Instance_class (issue #4438) and for an explicit --created-by written as exo__Asset_createdBy (issue #4448)",
    )
    .option(
      "--allow-inbox",
      "Write into 01 Inbox/ even when the class has a home elsewhere and no anchor leads there (without it that case is refused with exit 2 and nothing is written — req f719510f)",
    )
    .option(
      "--validate",
      "Run SHACL-lite conformance validation on the new asset BEFORE writing it; a non-conformant asset is refused and no file is created (same shapes as `validate schema --shapes-mode`). Opt-in: omit the flag and create behaves exactly as before.",
    )
    .option(
      "--use-cache",
      "Use the persistent triple cache for the vault load of --validate (shape loading is unaffected); the created asset is picked up by the NEXT --use-cache process as a delta unless --write-through is also given",
    )
    .option(
      "--write-through",
      "With --use-cache: fold the created asset into an existing persistent cache in this process, so the next --use-cache process is a plain hit. Refused without --use-cache",
    )
    .option(
      "--uid <uuid>",
      "Give the new asset exactly this uid (lower-cased). If an asset with this uid already exists, nothing is written, the exit code is 0 and the JSON reports existed: true (req d30bb1c0)",
    )
    .option(
      "--uid-v5 <name>",
      "Derive the uid as UUIDv5 of <name> in namespace b0583179-2f68-5e4b-815d-6cfa990d9b04 (= UUIDv5 of https://exocortex.my/ in the URL namespace); same idempotency as --uid. Mutually exclusive with --uid (req d30bb1c0)",
    )
    .action(async (options: CreateCommandOptions) => {
      // ⛔ FIRST statement, and the paired half of dropping process.exit(0) at the
      // end of the success path (#4444) — see the comment at that removal. Without
      // the guard, the exit-less path lets an asynchronous EPIPE from a reader that
      // left early become an uncaught exception (rc=1 + a Node stack trace);
      // measured on `get-body` in #4447 and on `set-body` in #4443.
      // ⛤ Deliberately ABOVE the --write-through refusal below: that branch writes
      // to stderr and then exits too, so it is the same write-then-exit shape.
      guardStdioAgainstClosedReader();
      // #4264 — refused before anything is read or written: without
      // --use-cache there is no cache to write through to.
      if (options.writeThrough && !options.useCache) {
        process.stderr.write(
          "❌ --write-through requires --use-cache (there is no cache to write through to without it); nothing was created\n",
        );
        process.exit(ExitCodes.INVALID_ARGUMENTS);
        return;
      }
      // req d30bb1c0 — the caller-chosen uid is decided from the flags alone;
      // a malformed one is refused before anything is read or written.
      const requested = resolveRequestedUid(options);
      if (requested.error !== undefined) {
        process.stderr.write(`❌ ${requested.error}; nothing was created\n`);
        process.exit(ExitCodes.INVALID_ARGUMENTS);
        return;
      }
      const requestedUid = requested.uid;
      try {
        const vaultPath = resolve(options.vault);

        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }
        registerOrderSpecFromVault(vaultPath);

        // The decision half of create — every guard, every resolution and the
        // co-location that yield the config — is `planCreate`: the SAME
        // function `create-batch` runs for each of its items.
        const ctx = new CreateContext(vaultPath);

        // req d30bb1c0 — idempotency on the caller-chosen uid. Checked BEFORE
        // planning so a repeated call reports the asset it wrote earlier even
        // when the vault around it has changed since (a guard or a class that
        // would now refuse). The existing asset is NOT compared with the
        // request: the uid is the caller's identity key.
        if (requestedUid !== undefined) {
          const existing = await findExistingAsset(ctx.fsAdapter, requestedUid);
          if (existing) {
            reportExisting(requestedUid, existing);
            return;
          }
        }

        const { config, label: trimmedLabel } = await planCreate(options, ctx);

        // The write half: build, optionally validate, then preview or write.
        const vaultAdapter = new FileSystemVaultAdapter(vaultPath);
        const creationService = new GenericAssetCreationService(vaultAdapter);
        // req d30bb1c0 — every build of this invocation (gate candidate,
        // --validate candidate, dry-run preview, the write) carries the uid
        // the caller chose.
        if (requestedUid !== undefined) {
          creationService.withDeterminism({
            uidGenerator: { next: () => requestedUid },
          });
        }

        // req f5b79260 (ticket 316dd2be) — the creation gate. A vault-declared
        // `exocmd__CreationGate` rule judges the ASSEMBLED file — every class
        // and property the build writes, label and body included — not a
        // reconstruction from the flags (a second class passed through
        // `--property exo__Instance_class` would be invisible to one). Placed
        // before `--validate`, `--dry-run` and the write so the refusal is the
        // same on every path. No rule asset in the vault ⇒ a no-op.
        const gateCandidate = creationService.buildAsset(config);
        try {
          await createCliCreationGateSession(
            ctx.fsAdapter,
            createFsPolicySource(ctx.fsAdapter, async () =>
              (await ctx.cacheManager()).instanceClassPaths(
                isCreationGateClassObject,
              ),
            ),
            createFsStatementsAbout(ctx.fsAdapter, async () =>
              (await ctx.cacheManager()).instanceClassPaths(
                isStatementClassObject,
              ),
            ),
          ).assertAllowed(
            gateCandidate.path,
            gateCandidate.content,
          );
        } catch (error) {
          throw toCliCreationGateError(error);
        }

        // #4264 — one CacheManager for the whole invocation when --use-cache:
        // `--validate` loads through it (so the loaded state stays in memory)
        // and the write-through after the write reuses that state.
        //
        // ⛤ #4291 — that instance now comes from the CreateContext, which has
        // already used it to narrow the TBox scan and the single-key lookups.
        // The flag still decides whether a cache is LOADED / WRITTEN THROUGH
        // for `--validate`; it no longer decides whether the module is loaded,
        // because the default path reads the cache too.
        const useCache = options.useCache ?? false;
        let cacheManager: CacheManager | undefined;
        if (useCache && (options.validate || options.writeThrough)) {
          // #4291 — the instance `planCreate` already used, NOT a second one:
          // a fresh manager would re-read the whole cache file to answer the
          // same question (req cb707868 axis A8 pins one read per invocation).
          cacheManager = await ctx.cacheManager();
        }
        const cacheLog = (line: string): void => {
          process.stderr.write(`${line}\n`);
        };


        // Opt-in SHACL-lite conformance gate (project 38800c80 W3) — the last
        // hook-gap of the CLI creation path. A CLI `create` runs through Bash,
        // so the PreToolUse Write hook `validate-asset.sh` (which gives the
        // Write path this guarantee via `validate schema --shapes-mode`) never
        // fires. `--validate` runs the SAME shapes pipeline BEFORE the write,
        // scoped to this candidate, and refuses a non-conformant asset so
        // nothing lands on disk.
        //
        // Determinism is pinned FIRST so the bytes validated here are the exact
        // bytes written below: `buildAsset` mints a fresh uid and stamps the
        // timestamps from the clock on EVERY call, so without pinning the
        // validated candidate and the written asset would differ
        // (dry-run-preview-not-real-output). The generators are the same live
        // ones the service uses by default — only their values are frozen for
        // this invocation, and only when `--validate` is passed (the default
        // path is untouched and byte-identical).
        if (options.validate) {
          const pinnedUid = requestedUid ?? liveUidGenerator().next();
          const pinnedNow = liveClock().now();
          creationService.withDeterminism({
            uidGenerator: { next: () => pinnedUid },
            clock: { now: () => new Date(pinnedNow.getTime()) },
          });

          const candidate = creationService.buildAsset(config);
          // Lazily imported: the validator pulls in the whole shapes/SPARQL
          // module graph, and the flag is opt-in — the DEFAULT `create` path
          // must not pay that load cost (nor widen its module graph).
          const { CandidateShaclValidator } = await import(
            "../services/CandidateShaclValidator.js"
          );
          const shaclValidator = new CandidateShaclValidator(vaultPath, {
            useCache,
            cacheManager,
            log: cacheLog,
          });
          const { violations, warnings } =
            await shaclValidator.validateCandidate(
              candidate.path,
              candidate.content,
            );

          // Warnings never gate (open-world: unresolvable / cross-vault /
          // symbolic refs, issue #3488) — same exit-code semantics shapes-mode
          // applies. Reported on stderr so stdout stays a single JSON document.
          for (const warning of warnings) {
            process.stderr.write(
              `⚠ SHACL warning on ${warning.propertyPath} (${warning.constraint}): ${warning.message}\n`,
            );
          }

          if (violations.length > 0) {
            throw new ShaclConformanceError(candidate.path, violations);
          }
        }

        let uuid: string;
        let path: string;
        if (options.dryRun) {
          // Pure build → preview the exact bytes a real write would produce
          // (canonical property ordering), fixing the prior preview/real-write
          // divergence (dry-run-preview-not-real-output).
          const built = creationService.buildAsset(config);
          uuid = built.uid;
          path = built.path;
          process.stderr.write(
            `--- DRY RUN PREVIEW ---\n${built.content}--- END PREVIEW ---\n`,
          );
        } else {
          let file;
          try {
            file = await creationService.createAsset(config);
          } catch (error) {
            // req d30bb1c0 — a concurrent call with the same uid wrote the file
            // between our check and our (exclusive) write. Look again with a
            // FRESH adapter (the planning one memoises the listing it took
            // before that write) and report the asset that won.
            // Both refusals of the adapter (its pre-check, typical across
            // processes, and its exclusive write) carry `code: "EEXIST"`; every
            // other failure is re-thrown.
            const code = (error as NodeJS.ErrnoException)?.code;
            if (requestedUid !== undefined && code === "EEXIST") {
              const winner = await findExistingAsset(
                new NodeFsAdapter(vaultPath),
                requestedUid,
              );
              if (winner) {
                reportExisting(requestedUid, winner);
                return;
              }
            }
            throw error;
          }
          uuid = file.basename;
          path = file.path;

          // #4264 — write-through (opt-in, --write-through): fold the
          // just-written asset into the persisted cache (delta against the
          // state `--validate` loaded, or against the cache on disk; an absent
          // cache is left absent — create never builds one). Best-effort by
          // construction: `writeThroughCache` never throws, so the JSON below
          // and the exit code do not depend on it — the file is already on
          // disk. Without --write-through the cache is not touched: the next
          // --use-cache reader folds the new asset in as its own delta.
          if (cacheManager && options.writeThrough) {
            const { writeThroughCache, writeThroughNotice } = await import(
              "../cache/loadVaultTriples.js"
            );
            cacheLog(writeThroughNotice(await writeThroughCache(cacheManager)));
          }
        }

        // Always output JSON to stdout on success
        // req d30bb1c0 — `existed` only when the caller chose the uid; without
        // --uid / --uid-v5 the JSON keeps exactly its previous shape.
        const output =
          requestedUid !== undefined
            ? { uuid, path, label: trimmedLabel, existed: false }
            : { uuid, path, label: trimmedLabel };
        process.stdout.write(JSON.stringify(output) + "\n");

        // ⛔ NO process.exit(0) here — the process must end naturally so stderr
        // DRAINS. The `--dry-run` preview is `built.content`, i.e. the WHOLE asset
        // the real write would produce, so with `--body-file` it is unbounded; and
        // `process.exit` does not wait for an asynchronous write, while stderr is
        // asynchronous whenever it is a pipe. Measured on the built bundle with a
        // 549 528-byte `--body-file`: to a FILE 605 895 bytes arrived, through a
        // PIPE only 65 536 (8/8 runs, merged tree with the exit re-added), tail
        // marker absent — ≈89 % silently lost. #4444 measured the two property verbs
        // and named this one by code identity; this is its own measurement.
        // ⛔ The byte count is not a property of the command — the same pattern cut
        // at 73 728 on the pre-#4444 bundle. Stable is the MECHANISM: the write stops
        // at whatever the pipe buffer accepted before the exit landed. (An earlier
        // revision of this comment said 65 658, a third value for one figure;
        // corrected after review.)
        //
        // Nothing here holds the event loop open: the writes are synchronous, and
        // the optional `--write-through` cache fold is awaited above and is
        // best-effort by construction. Measured per path in
        // dryrun-4444-pipe.harness.ts.
      } catch (error) {
        ErrorHandler.handle(error as Error);
      }
    });
}

/**
 * Commander.js collector for repeatable options.
 * Accumulates multiple --property flags into an array.
 */
function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}
