import path from "path";
import crypto from "crypto";
import fs from "fs-extra";
import { promises as fsPromises } from "fs";
import {
  NoteToRDFConverter,
  Triple,
  IRI,
  vaultPathToIRI,
  frontmatterDeclaresFileSpace,
  type IFile,
  type IFolder,
} from "@kitelev/exocortex-core";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import {
  serializeNode,
  deserializeNode,
  type SerializedNode,
  type SerializedTriple,
  isCanonicalSerializedTriple,
} from "./tripleSerialization.js";
import { materializeInferredTriples } from "./materializeInferred.js";
import { PREFIX_PATTERN_SOURCE } from "../utils/namespacePrefix.js";

// Re-export for callers that previously imported these from CacheManager
// (kept for backward compatibility within the cli package surface).
export { serializeNode, deserializeNode };
export type { SerializedNode, SerializedTriple };

/**
 * On-disk format version of `.exocortex/cache/triples.json`.
 *
 * #4263 (v2): the cache is keyed per FILE — every walked `.md` file has an
 * entry with its `mtimeMs` and the triples its conversion committed — plus one
 * `inferred` bucket for the layer `index` materializes. The pre-#4263 format
 * (flat `triples[]` + `metadata.vaultMtime`) has no version field; it is read
 * as "invalid" and rebuilt once (no migration).
 *
 * d5ad5217 (v3): the converter now tags a whole YAML number `xsd:integer`
 * (was `xsd:decimal` for every number). The cached triples carry the tag, so a
 * v2 cache would keep serving `"3"^^xsd:decimal` next to freshly converted
 * `"3"^^xsd:integer` for as long as the files' mtimes stay unchanged — the
 * version bump makes every v2 cache "invalid" and rebuilt once.
 *
 * #4350 (v4): a hyphenated namespace prefix (`ecorp-corpbot__`) now parses, so
 * UNCHANGED files convert differently — such keys emit triples, such labels and
 * aliases become IRIs, and a `[[uid]]` link to such a class becomes its
 * symbolic IRI instead of the class's file IRI. A v3 cache would keep serving
 * the old graph for every file whose mtime did not move, and a delta would mix
 * the two; the bump makes every v3 cache "invalid" and rebuilt once.
 *
 * req e750782f (v5): the `skos` prefix now resolves to the W3C SKOS namespace,
 * so UNCHANGED files that mention a `skos__*` label (the `skos__Concept` stub,
 * its instances, a statement whose predicate is `skos__exactMatch`) emit
 * `http://www.w3.org/2004/02/skos/core#…` instead of
 * `https://exocortex.my/ontology/skos#…`. A v4 cache is manifest-valid for them
 * and would keep serving the ad-hoc IRI; the bump rebuilds every v4 cache once.
 */
export const CACHE_FORMAT_VERSION = 5;

/**
 * Cache metadata stored alongside the triple cache
 */
export interface CacheMetadata {
  /** CLI version used to create cache */
  version: string;
  /** Cache creation timestamp (Unix ms) */
  timestamp: number;
  /** Absolute path to vault */
  vaultPath: string;
  /** Number of triples cached (explicit + inferred) */
  tripleCount: number;
  /** On-disk format version — {@link CACHE_FORMAT_VERSION} */
  formatVersion: number;
  /** Number of per-file entries (= walked `.md` files at build time) */
  fileCount: number;
  /** Number of triples in the inferred layer (0 = no layer) */
  inferredCount: number;
  /**
   * FileSpace mount-folder exclusion prefixes discovered by the last FULL
   * walk. A delta pass reuses them instead of re-running the discovery
   * (`getFrontmatter` per vault file) — see
   * `NoteToRDFConverter.convertVaultWithValidation({ fileSpacePrefixes })`.
   */
  fileSpacePrefixes: string[];
  /**
   * Vault paths of the FileSpace DECLARATION assets found by the last full
   * walk (`fileSpaces.declarationPaths`). A delta touching one of them
   * (modified or removed) cannot know the new exclusion set without a
   * discovery sweep, so it falls back to a full rebuild.
   */
  fileSpaceDeclarations: string[];
  /**
   * `true` once `index` persisted an inferred layer via `saveInferredTriples`
   * (even an EMPTY one — a vault whose only prototype was deleted still has
   * inference switched on). A delta re-materializes the layer iff this flag
   * is set; `index`'s own full build resets it (the flag is a property of how
   * the cache was built, not of the data — reading it off `inferred.length`
   * would leave a cache without a layer forever once the layer happened to be
   * empty). #4277: a READER's rebuild (`loadOrBuild` displacing a readable
   * cache) inherits the flag and materializes the layer itself — see `rebuild`.
   */
  inferenceEnabled: boolean;
}

/**
 * One walked `.md` file: its stat stamp at build time and the triples its
 * conversion committed (empty for skipped / excluded files, which still
 * need an entry so that fixing them later counts as a change).
 */
export interface CacheFileEntry {
  path: string;
  mtimeMs: number;
  /** byte size at build time — a same-mtime rewrite (`touch -r`, `rsync -t`) still shows */
  size: number;
  triples: SerializedTriple[];
  /**
   * The file's OWN `exo__Asset_label` (or basename) has the TBox form
   * `prefix__Name`, so referrers emit SYMBOLIC IRIs derived from it. Persisted
   * because for a file the converter SKIPPED (invariant violation → no
   * triples) the label cannot be read back from `triples`, yet referrers
   * read the target's frontmatter directly and still emit symbolically.
   */
  tboxLabel?: true;
}

/**
 * Cache file structure (format v2)
 */
interface CacheData {
  metadata: CacheMetadata;
  files: CacheFileEntry[];
  inferred: SerializedTriple[];
}

/** Stat stamp of one walked file. */
export interface FileStamp {
  mtimeMs: number;
  size: number;
}

/**
 * Vault-relative path → stat stamp of every `.md` file the converter would
 * walk. Insertion order = `FileSystemVaultAdapter.getAllFiles()` order.
 */
export type FileManifest = Map<string, FileStamp>;

/**
 * Difference between the persisted manifest and the vault's current one.
 */
export interface ManifestDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

/** How {@link CacheManager.loadOrBuild} produced its result. */
export type CacheLoadMode = "hit" | "delta" | "rebuild";

/**
 * Statistics about the current cache
 */
export interface CacheStats {
  /** Number of triples in cache */
  tripleCount: number;
  /** Cache creation timestamp */
  createdAt: Date;
  /** Whether cache is currently valid */
  isValid: boolean;
  /** Cache file size in bytes */
  sizeBytes: number;
}

/**
 * Result of loadOrBuild operation
 */
export interface DemandReadPlan {
  /** Raw AST predicates: conservative dense-cut rejection before declaration objects. */
  directPredicates: ReadonlySet<string>;
  analyze: (context: import("@kitelev/exocortex-core").PredicateAnalysisContext) =>
    import("@kitelev/exocortex-core").PredicateAnalysis;
  namespaceStillCurrent: () => boolean;
}
export type PrepareDemandRead = () => Promise<DemandReadPlan | null> | DemandReadPlan | null;

export interface LoadOrBuildResult {
  /** req 62f84af3: present only for admitted cut; count of all examined raw records. */
  totalScanned?: number;
  /** The loaded or built triples */
  triples: Triple[];
  /**
   * Whether the triples came from the cache. `true` for a plain hit AND for a
   * delta refresh (the full re-parse was avoided); `false` for a rebuild.
   */
  cacheHit: boolean;
  /** Time taken to load/build in milliseconds */
  durationMs: number;
  /** #4263 — hit / delta / rebuild */
  mode: CacheLoadMode;
  /** #4263 — files re-parsed by a delta refresh (0 for hit; all files for rebuild) */
  reparsedFiles: number;
  /** #4263 — why a rebuild was chosen (absent for hit / delta) */
  rebuildReason?: string;
  /**
   * #4263 — delta only: `true` when the inferred layer was re-materialized,
   * `false` when the persisted layer was kept verbatim because no engine
   * input changed (absent for hit / rebuild).
   */
  inferredRecomputed?: boolean;
  /**
   * #4272 — `triples[0 .. explicitCount)` are the EXPLICIT triples (file order),
   * the rest is the inferred layer. The CLI store keeps both in its default
   * graph (`addAll`), so a consumer that must see only what a file's own
   * frontmatter states (`TripleStoreIndexedFsAdapter`) reads this boundary
   * instead of the store.
   */
  explicitCount: number;
  /**
   * #4272 — vault-relative paths of the walked markdown files the loader
   * committed NO triples for: skipped by an invariant violation (two-phase
   * commit #2997 — e.g. an optional property present but empty) or genuinely
   * empty (no frontmatter). The tolerant frontmatter scan still reads them,
   * so an index over the triples must read exactly these to stay identical.
   */
  zeroTriplePaths: string[];
}

/**
 * #4264 — outcome of {@link CacheManager.refreshAfterWrite} (write-through).
 */
export interface WriteThroughResult {
  /**
   * `delta` — the changed files (+ referrers) were re-parsed and the cache was
   * persisted; `noop` — nothing changed since the loaded state, nothing
   * written; `skipped` — the cache was left exactly as it was (`reason` says
   * why: no cache to refresh, the vault could not be walked, or the change is
   * one the delta cannot express — a rebuild-class diff is deliberately left
   * to the next reader, see `refreshAfterWrite`).
   */
  mode: "delta" | "noop" | "skipped";
  /** Files re-parsed (0 unless `delta`). */
  reparsedFiles: number;
  /** Why the cache was left alone (`skipped` only). */
  reason?: string;
}

/**
 * Result of buildCache operation
 */
export interface BuildCacheResult {
  /** Number of triples cached */
  tripleCount: number;
  /** Time taken to build cache in milliseconds */
  durationMs: number;
}

/**
 * Information about a file that was skipped during indexing
 */
export interface SkippedFileInfo {
  /** Path of the skipped file */
  path: string;
  /** Reason why the file was skipped */
  reason: string;
}

/**
 * Result of buildCacheWithValidation operation
 */
export interface BuildCacheWithValidationResult extends BuildCacheResult {
  /** Files that were skipped during indexing */
  skippedFiles: SkippedFileInfo[];
  /** Summary statistics */
  summary: {
    /** Total number of files in vault */
    total: number;
    /** Number of files successfully indexed */
    indexed: number;
    /** Number of files skipped */
    skipped: number;
  };
}

/**
 * Options for building cache with validation
 */
export interface BuildCacheOptions {
  /** If true, throws on first invalid IRI instead of skipping */
  strict?: boolean;
}

/**
 * Fraction of the manifest above which a delta is abandoned for a full
 * rebuild (#4263). A delta's fixed cost (cache read + referrer scan + cache
 * write) is paid regardless of the diff size, and a per-file re-parse costs
 * the same as in a full walk, so the threshold guards clean-slate semantics
 * on a large churn (e.g. a fresh `exosync pull` of half the vault) rather
 * than raw speed. Half the vault is the documented cut-off.
 */
export const DELTA_REBUILD_RATIO = 0.5;

/**
 * A `triples.json.<pid>.<rand>.tmp` older than this is an orphan (the writer
 * was killed between the write and `rename`) and is removed before the next
 * write / on invalidate; younger ones may belong to a live concurrent writer.
 */
export const STALE_TMP_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * `prefix__LocalName` — the label / basename form the converter turns into a
 * SYMBOLIC ontology IRI for every file that LINKS to the asset
 * (`NoteToRDFConverter.valueToRDFObject` → `expandClassValue`). Same shape as
 * `Namespace.fromPropertyKey` accepts; deliberately prefix-agnostic because
 * the converter derives ad-hoc namespaces for unknown prefixes too. The prefix
 * comes from the shared CLI copy of that grammar (issue #4350: hyphenated
 * prefixes such as `ecorp-corpbot__` are TBox form as well — a relabel of one of
 * those must re-emit its linkers exactly like a relabel of `ems__Task`).
 */
const TBOX_FORM = new RegExp(`^${PREFIX_PATTERN_SOURCE}__\\S+$`);

const ASSET_LABEL_IRI_SUFFIX = "#Asset_label";
/**
 * #4291 — a cache-derived, vault-complete index for the single-key frontmatter
 * lookups `create` makes. `unknownPaths` names the entries the cache holds no
 * triples for: it cannot say what THEY carry, so a consumer must keep them as
 * candidates rather than treat the index as the whole vault.
 */
export interface AssetLookupIndex {
  byUid: ReadonlyMap<string, string[]>;
  byLabel: ReadonlyMap<string, string[]>;
  unknownPaths: string[];
}

const ASSET_UID_IRI_SUFFIX = "#Asset_uid";

/** One `exo__Instance_class` object of a file, as the converter emitted it. */
export interface ClassValue {
  type: "IRI" | "Literal";
  value: string;
}

/**
 * ems__Bug de7a7592 — the cache's view for the class index and the
 * class-sibling scan of `cli create` ({@link CacheManager.classScanIndex}).
 */
export interface ClassScanIndex {
  /** Every vault-relative path the cache holds an entry for. */
  paths: ReadonlySet<string>;
  /** A file's own `exo__Instance_class` objects; absent ⇒ none recorded. */
  classValues: ReadonlyMap<string, readonly ClassValue[]>;
  /** Entries with no own `exo__Asset_uid` literal or no own label literal. */
  withoutIdentity: ReadonlySet<string>;
  /** Every own label literal (`exo__Asset_label` / `rdfs:label`) in the cache. */
  labels: ReadonlySet<string>;
  /**
   * `exo__Asset_uid`, as written → the paths carrying it. Exact, like the
   * frontmatter scan's own `exo__Asset_uid === classUid`.
   */
  byUid: ReadonlyMap<string, readonly string[]>;
}

/**
 * #4291 — `<prefix>__` and NOTHING about the tail: deliberately WIDER than
 * {@link TBOX_FORM}, which requires `\S+` and therefore rejects a label with a
 * space after the separator.
 *
 * ⛔ Reusing `TBOX_FORM` here was a real divergence, not a style point (review
 * of PR #4476): `PropertyNameValidator.KEY_SHAPE` is `^(<prefix>)__.+$`, so a
 * def labelled `ems__Foo Bar` IS a known property name to the full scan — and
 * a domainless, rangeless def is a case that validator documents as normal, so
 * no other clause here would admit it. Under the strict form it dropped out of
 * the narrowed scan silently, and `create --property "ems__Foo Bar"=x` changed
 * its verdict depending on whether the cache happened to be valid.
 *
 * The rule for this predicate is one-directional: it must be at least as
 * permissive as EVERY consumer of the scan it filters. Over-admitting costs
 * one file read; under-admitting changes what `create` accepts.
 */
const TBOX_LABEL_PREFIX = new RegExp(`^${PREFIX_PATTERN_SOURCE}__`);
const RDFS_LABEL_IRI_SUFFIX = "rdf-schema#label";
const ASSET_ALIASES_IRI_SUFFIX = "#Asset_aliases";
const ASSET_PROTOTYPE_IRI_SUFFIX = "#Asset_prototype";
const INSTANCE_CLASS_IRI_SUFFIX = "#Instance_class";

/**
 * Predicates the two inference engines READ (`RDFSInferenceEngine`:
 * `Instance_class` + `Class_superClass`; `PrototypeChainMaterializer`:
 * `Asset_prototype` edges plus every own triple of a prototype / of an
 * instance that has one). A delta whose changed files touch none of these —
 * and are neither prototypes nor prototype-bearing instances — cannot change
 * the inferred layer, so it is kept verbatim instead of being recomputed over
 * the whole vault (see `inferenceInputsChanged`).
 */
const INFERENCE_PREDICATE_SUFFIXES = [
  INSTANCE_CLASS_IRI_SUFFIX,
  "#Class_superClass",
  "#type",
  ASSET_PROTOTYPE_IRI_SUFFIX,
];

/**
 * ems__Bug 2f55af81 — the cache file is written and read ONE RECORD PER LINE.
 *
 * `fs.writeJson` serialized the whole cache into one string and `fs.readJson`
 * decoded the whole file into one string. V8 caps a string at 2^29 − 24
 * characters, so a vault whose cache outgrows ~512 MB could never persist it:
 * `index` and every `--use-cache` rebuild failed with
 * `RangeError: Invalid string length` (vault-exodev, 76 k files, 23.12.2026).
 *
 * The layout is still ONE valid JSON document, byte-for-byte the same value:
 *
 * ```
 * {"metadata":{…},"files":[
 * {…entry…},
 * {…entry…}
 * ],"inferred":[
 * {…triple…}
 * ]}
 * ```
 *
 * so the format version does not change, an older CLI (`fs.readJson`) reads a
 * small cache written here, and the metadata line is unchanged: the bot engine
 * and `vteam-select.sh` read its first 4 KB for `"formatVersion":` and
 * `"inferenceEnabled":true` — the latter follows the FileSpace arrays, so it
 * stays inside 4 KB while those hold fewer than ~35 entries (≈500 bytes on the
 * three vaults, 24.12.2026; the same as before this change). No string ever
 * holds more than one record.
 * `JSON.stringify` escapes CR and LF inside strings, so a record never spans
 * two lines.
 *
 * Reading is byte-based (`Buffer`, split on `\n`) for the same reason. A file
 * that does not open with the line header is the pre-fix single-line layout
 * (or a test fixture written with `fs.writeJson`) and is parsed whole, as
 * before — a corrupt or truncated file still throws and is rebuilt. A record
 * missing its separating comma, or a comma after the last record, is refused
 * too, so this reader accepts exactly what `fs.readJson` would. Limit, named:
 * `readFile` refuses files over 2 GiB (`ERR_FS_FILE_TOO_LARGE`) — about four
 * times the largest cache measured (564 MB, vault-exodev).
 *
 * Exported as an object so tests can spy on "the cache file was read /
 * written" without depending on which fs call does it.
 */
const CACHE_LINE_HEAD = '{"metadata":';
const CACHE_LINE_FILES = ',"files":[';
const CACHE_LINE_INFERRED = '],"inferred":[';
const CACHE_LINE_END = "]}";
/** Flush threshold for the write buffer, in UTF-16 code units. */
const CACHE_WRITE_CHUNK = 4 * 1024 * 1024;

export const cacheFileIO = {
  /** Flush threshold of {@link cacheFileIO.write}; tests lower it to cross several flushes. */
  chunkChars: CACHE_WRITE_CHUNK,

  async write(filePath: string, data: CacheData): Promise<void> {
    const handle = await fsPromises.open(filePath, "w");
    try {
      let buf = CACHE_LINE_HEAD + JSON.stringify(data.metadata) + CACHE_LINE_FILES + "\n";
      const records = async (items: readonly unknown[]): Promise<void> => {
        for (let i = 0; i < items.length; i++) {
          buf += JSON.stringify(items[i]) + (i < items.length - 1 ? ",\n" : "\n");
          if (buf.length >= cacheFileIO.chunkChars) {
            await handle.writeFile(buf, "utf-8");
            buf = "";
          }
        }
      };
      await records(data.files);
      buf += CACHE_LINE_INFERRED + "\n";
      await records(data.inferred);
      buf += CACHE_LINE_END + "\n";
      await handle.writeFile(buf, "utf-8");
    } finally {
      await handle.close();
    }
  },

  async read(filePath: string): Promise<unknown> {
    const bytes = await fsPromises.readFile(filePath);
    const head = Buffer.from(CACHE_LINE_HEAD, "utf-8");
    const firstEnd = bytes.indexOf(0x0a);
    const firstLine =
      firstEnd < 0 ? "" : bytes.toString("utf-8", 0, firstEnd).replace(/\r$/, "");
    if (
      bytes.subarray(0, head.length).compare(head) !== 0 ||
      !firstLine.endsWith(CACHE_LINE_FILES)
    ) {
      // Pre-fix layout: one JSON value, possibly larger than a string can hold
      // (then this throws and the caller rebuilds — the old behaviour).
      return JSON.parse(bytes.toString("utf-8"));
    }
    const metadata: unknown = JSON.parse(
      firstLine.slice(CACHE_LINE_HEAD.length, firstLine.length - CACHE_LINE_FILES.length),
    );
    const files: unknown[] = [];
    const inferred: unknown[] = [];
    let section: "files" | "inferred" | "end" = "files";
    // `true` once a record ended WITHOUT a comma: only a section marker may follow.
    let closed = true;
    let start = firstEnd + 1;
    while (start < bytes.length) {
      let end = bytes.indexOf(0x0a, start);
      if (end < 0) end = bytes.length;
      const line = bytes.toString("utf-8", start, end).replace(/\r$/, "");
      start = end + 1;
      if (section === "end") {
        if (line.trim() !== "") throw new Error("triple cache: data after the end of the document");
        continue;
      }
      const marker = section === "files" ? CACHE_LINE_INFERRED : CACHE_LINE_END;
      if (line === marker) {
        if (!closed) throw new Error("triple cache: comma after the last record");
        section = section === "files" ? "inferred" : "end";
        closed = true;
        continue;
      }
      const empty = (section === "files" ? files : inferred).length === 0;
      if (!empty && closed) throw new Error("triple cache: records without a separating comma");
      closed = !line.endsWith(",");
      const record = JSON.parse(closed ? line : line.slice(0, -1)) as unknown;
      (section === "files" ? files : inferred).push(record);
    }
    if (section !== "end") throw new Error("triple cache: truncated file");
    return { metadata, files, inferred };
  },
};

/**
 * Manages persistent triple cache for SPARQL queries.
 *
 * The cache stores RDF triples converted from vault notes, eliminating the
 * need to re-parse the entire vault on each query.
 *
 * #4263 — validity and refresh are keyed per FILE, not on the vault root
 * directory's mtime (which a nested `assetspaces/**` edit never touches):
 *
 * - `isCacheValid()` compares the persisted per-file manifest
 *   (`relPath → mtimeMs`) with a fresh stat-walk of the same file set the
 *   converter indexes (`FileSystemVaultAdapter.getAllFiles()`).
 * - `loadOrBuild()` on a non-empty diff re-parses ONLY the changed files (plus
 *   the files that link to an added/removed target, whose emitted object IRI
 *   depends on the target's existence), drops the entries of removed files,
 *   re-materializes the inferred layer when one is present, and persists the
 *   result. A TBox-form asset change that alters what its referrers derive
 *   from it (its label feeds the SYMBOLIC IRI every referrer emits, its first
 *   `exo__Instance_class` the type triples they co-emit, its TBox-form aliases
 *   how a `[[prefix__Name]]` link resolves — #4277: a modified TBox-form asset
 *   whose projection is UNCHANGED is an ordinary delta), a FileSpace
 *   declaration change, a legacy/corrupt cache, a failed walk or a diff above
 *   {@link DELTA_REBUILD_RATIO} fall back to the full rebuild that existed
 *   before (#4277: inheriting the displaced cache's inferred layer).
 *
 * @example
 * ```typescript
 * const cache = new CacheManager("/path/to/vault");
 *
 * // Load from cache or build fresh
 * const { triples, cacheHit, mode } = await cache.loadOrBuild();
 * console.log(`Loaded ${triples.length} triples (${mode})`);
 *
 * // Check cache stats
 * const stats = await cache.getCacheStats();
 * if (stats) {
 *   console.log(`Cache has ${stats.tripleCount} triples, valid: ${stats.isValid}`);
 * }
 *
 * // Force rebuild
 * await cache.invalidate();
 * await cache.buildCache();
 * ```
 */
export class CacheManager {
  private readonly vaultPath: string;
  private readonly cachePath: string;
  private readonly cliVersion: string = "1.0.0"; // Will be replaced by actual version
  /**
   * #4264 — the cache state this instance last loaded or persisted
   * (every read via `readCacheData`, every persisted state via
   * `writeCacheData` — always together with {@link loadedStamp}). A
   * write-through diffs the vault against THIS state instead of re-reading
   * the ~100 MB file it just deserialized. `null` until the first read in
   * this process.
   */
  private loaded: CacheData | null = null;

  /** #4291 — memoised {@link verifiedSnapshot}; both consumers share one read. */
  private verifiedSnapshotLoad?: Promise<CacheData | null>;
  /**
   * #4264 — stat stamp of the cache FILE that `loaded` was read from (or
   * written as). `refreshAfterWrite` compares it with the file's current stamp
   * before trusting `loaded`: a concurrent `index` (inferred layer +
   * `inferenceEnabled`) or another process's delta changes the cache file
   * without touching any vault file, so the manifest diff alone would let a
   * write-through overwrite their result with this process's older snapshot.
   */
  private loadedStamp: FileStamp | null = null;

  constructor(vaultPath: string) {
    this.vaultPath = path.resolve(vaultPath);
    this.cachePath = path.join(this.vaultPath, ".exocortex", "cache", "triples.json");
  }

  /**
   * Returns the path to the cache file
   */
  getCachePath(): string {
    return this.cachePath;
  }

  /**
   * Checks if the cache is valid.
   *
   * Cache is valid when:
   * - Cache file exists and carries the current CACHE_FORMAT_VERSION with complete metadata
   * - The persisted per-file manifest equals a fresh walk of the vault
   *   (no `.md` file added, modified or removed since the cache was written —
   *   nested paths included; the vault root directory's mtime plays no part)
   */
  async isCacheValid(): Promise<boolean> {
    const diff = await this.computeManifestDiff();
    return diff !== null && isEmptyDiff(diff);
  }

  /**
   * #4291 — the persisted cache, but ONLY when a fresh manifest walk says it
   * still describes this vault file for file; `null` otherwise.
   *
   * Memoised per instance because BOTH #4291 consumers need it and the read
   * is not cheap: `triples.json` is 95.8 MB on the measured vault (134 ms to
   * read, 395 ms to parse) and the manifest walk stats 17 136 files. Resolving
   * it twice cost more than the corpus pass this ticket removes.
   *
   * ⛔ Deliberately NOT `loadOrBuild()`: that MATERIALISES all 300 748 triples
   * (1 028 ms) and, on a miss, BUILDS the cache by parsing the corpus — which
   * would make the cold path slower than the walk it replaces. The AC asks for
   * cache-opportunistic, and this is what that means mechanically.
   */
  private verifiedSnapshot(): Promise<CacheData | null> {
    this.verifiedSnapshotLoad ??= (async () => {
      const diff = await this.computeManifestDiff();
      if (diff === null || !isEmptyDiff(diff)) {
        // Absent / corrupt / legacy cache, an unwalkable vault, or a vault
        // that moved on since the cache was written: the per-file claims can
        // no longer be trusted, so say so rather than narrow on stale data.
        return null;
      }
      // `computeManifestDiff` returns non-null only after `readCacheData`
      // succeeded, which is what populates `loaded`.
      return this.loaded ?? null;
    })();
    return this.verifiedSnapshotLoad;
  }

  /**
   * req 62f84af3 — opt-in fresh read only, no cache writes. One manager owns
   * the snapshot so an ordinary fallback can reuse its unchanged read.
   * A stale probe must not materialize a cut or silently drop corrupt terms.
   */
  private async loadFreshPredicateCut(
    data: CacheData, startTime: number, request: DemandReadPlan,
  ): Promise<(LoadOrBuildResult & { totalScanned: number }) | null> {
    const { InMemoryTripleStore, SUB_PROPERTY_DECLARATION_SKELETON, computeSubPropertyIndex } =
      await import("@kitelev/exocortex-core");
    const counts = new Map<string, number>();
    const skeleton = new Set(SUB_PROPERTY_DECLARATION_SKELETON);
    const declarations: Triple[] = [];
    const all = function* () {
      for (const entry of data.files) yield* entry.triples;
      yield* data.inferred;
    };
    let totalScanned = 0;
    // Terms repeat across predicates, files and datatypes. Cache only successful
    // canonical IRI checks, bounded independently of corpus size. A negative
    // check always refuses the cut. No cross-request state or decoder change.
    const validIris = new Set<string>();
    const isValidIri = (value: string): boolean => {
      if (validIris.has(value)) return true;
      if (!IRI.isValidIRI(value)) return false;
      if (validIris.size >= 8192) validIris.clear();
      validIris.add(value);
      return true;
    };
    // Count first. Dense queries should fall back without spending time
    // validating every subject/object only to materialize the full graph.
    // No answer is admitted until the second pass validates EVERY record.
    for (const t of all()) {
      if (!t || t.predicate?.type !== "IRI" || typeof t.predicate.value !== "string") return null;
      totalScanned++;
      const p = t.predicate.value;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    if (data.metadata.tripleCount !== totalScanned || totalScanned < 32_000) return null;
    let directCount = 0;
    for (const p of request.directPredicates) directCount += counts.get(p) ?? 0;
    if (directCount * 2 > totalScanned) return null;
    // The full declaration skeleton is needed only after the cheap rejection.
    for (const t of all()) {
      if (skeleton.has(t.predicate.value)) {
        if (!isCanonicalSerializedTriple(t, isValidIri)) return null;
        declarations.push(this.deserializeTriple(t));
      }
    }
    const store = new InMemoryTripleStore();
    await store.addAll(declarations);
    const analysis = request.analyze({
      subPropertyIndex: await computeSubPropertyIndex(store),
      storePredicates: counts.keys(),
    });
    if (analysis.mode !== "prune" || analysis.predicates.size === 0) return null;
    let admitted = 0;
    for (const predicate of analysis.predicates) admitted += counts.get(predicate) ?? 0;
    if (admitted * 2 > totalScanned) return null;

    const triples: Triple[] = [];
    const admit = (t: SerializedTriple): boolean => {
      // Including excluded records: malformed cache data cannot disappear
      // from an opted-in answer. Discard the whole cut on any uncertainty.
      if (!isCanonicalSerializedTriple(t, isValidIri)) return false;
      if (analysis.predicates.has(t.predicate.value)) triples.push(this.deserializeTriple(t));
      return true;
    };
    for (const entry of data.files) {
      for (const t of entry.triples) {
        if (!admit(t)) return null;
      }
    }
    const explicitCount = triples.length;
    for (const t of data.inferred) {
      if (!admit(t)) return null;
    }
    return {
      triples, explicitCount, zeroTriplePaths: CacheManager.zeroTriplePathsOf(data),
      totalScanned, cacheHit: true, mode: "hit", reparsedFiles: 0,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * #4291 — the vault-relative paths a TBox scan still has to READ, or `null`
   * when the cache cannot answer and the caller must walk the whole corpus
   * exactly as before.
   *
   * `create`'s two vault-walking collaborators — `ShapeLoader.loadFromVaultFS`
   * and `PropertyNameValidator.collect()` — harvest TBox facts only: property
   * definitions, class-defs and symbolic labels. They find them by reading
   * EVERY file (17 136 on the measured vault, 2 469 ms — ~80 % of one
   * `create`). The cache already knows, per file, whether it carries any of
   * those facts, so it can name the ~8 % that do and let the walk skip the
   * rest WITHOUT reading them.
   *
   * ⛔ This is a READ filter, not a source of facts: the scans still parse the
   * frontmatter themselves, in the same walk order, with the same parser. A
   * file the filter admits is processed byte-identically to today; a file it
   * rejects provably contributes nothing (see {@link entryFeedsTboxScan}).
   * That is why the ranges / conflict diagnostics / registered shapes cannot
   * shift — the alternative (deriving them FROM the graph) does shift them,
   * measured: `loadFromRDFGraph` keeps an unresolvable bare-UID range as a
   * file IRI where the FS loader drops it.
   *
   * ⛔ Cache-opportunistic by construction: a stale, legacy or absent cache
   * yields `null` — never a rebuild. Building one here would make the cold
   * path SLOWER than the walk it replaces (`loadOrBuild` parses the corpus).
   */
  async tboxScanPaths(): Promise<Set<string> | null> {
    const data = await this.verifiedSnapshot();
    if (!data) {
      return null;
    }
    const paths = new Set<string>();
    for (const entry of data.files) {
      if (entryFeedsTboxScan(entry)) {
        paths.add(entry.path);
      }
    }
    return paths;
  }

  /**
   * #4291 — `exo__Asset_uid` / `exo__Asset_label` → the vault-relative paths carrying it, plus the
   * entries the cache holds NO triples for and therefore cannot speak about.
   * `null` when the cache cannot answer at all (absent / legacy / stale).
   *
   * Why it exists: the two lookups `create` makes by a SINGLE frontmatter key
   * — the `exo__Asset_isDefinedBy` anchor (`findFileByUID`) and the default
   * effort status (`EffortStatusResolver.resolveStatusUid`, by
   * `exo__Asset_label`) — are both `findFilesByMetadata`, i.e. READ the
   * frontmatter of every markdown file in the vault. On the measured vault
   * that is 17 136 reads, twice, to find two files whose paths the cache
   * already knows.
   *
   * ⛔ `unknownPaths` is the honest half and must not be dropped: a file the
   * converter committed nothing for still HAS a uid on disk, and the cache did
   * not record it. A caller may only use this index by keeping those paths as
   * candidates — never by assuming the index is the whole vault.
   */
  async assetLookupIndex(): Promise<AssetLookupIndex | null> {
    const data = await this.verifiedSnapshot();
    if (!data) {
      return null;
    }
    const byUid = new Map<string, string[]>();
    const byLabel = new Map<string, string[]>();
    const unknownPaths: string[] = [];
    const add = (
      into: Map<string, string[]>,
      value: string,
      relPath: string,
    ): void => {
      const paths = into.get(value);
      if (paths) {
        if (!paths.includes(relPath)) paths.push(relPath);
      } else {
        into.set(value, [relPath]);
      }
    };
    for (const entry of data.files) {
      if (entry.triples.length === 0) {
        unknownPaths.push(entry.path);
        continue;
      }
      const ownSubject = vaultPathToIRI(entry.path);
      for (const t of entry.triples) {
        if (
          t.subject.type !== "IRI" ||
          t.subject.value !== ownSubject ||
          t.predicate.type !== "IRI" ||
          t.object.type !== "Literal"
        ) {
          continue;
        }
        const predicate = t.predicate.value;
        if (predicate.endsWith(ASSET_UID_IRI_SUFFIX)) {
          add(byUid, t.object.value, entry.path);
        } else if (
          // ⛔ `rdfs:label` and NOT only `exo:Asset_label`: the converter emits
          // a TBox-form label as a SYMBOLIC IRI under the exo predicate (the
          // measured majority — 17 132 of 17 136 files here), so an
          // exo-only index would be blind to exactly the assets a label lookup
          // is usually after (`ems__EffortStatusBacklog`). The RDFS twin is a
          // Literal for all of them, and carries the label verbatim.
          predicate.endsWith(RDFS_LABEL_IRI_SUFFIX) ||
          predicate.endsWith(ASSET_LABEL_IRI_SUFFIX)
        ) {
          add(byLabel, t.object.value, entry.path);
        }
      }
    }
    return { byUid, byLabel, unknownPaths };
  }

  /**
   * req f5b79260 (ticket 316dd2be) — the vault-relative paths whose OWN
   * `exo__Instance_class` object satisfies `test` (the object's value in
   * whatever IRI form the converter emitted), plus the entries the cache holds
   * NO triples for. `null` when the cache cannot answer (absent / legacy /
   * stale) — the caller then walks the vault as before.
   *
   * Why it exists: the creation gate has to FIND its rule assets, and on
   * `create`'s narrowed path (#4291) reading every file to find a handful of
   * rules would undo the narrowing. ⛔ `unknownPaths` is the honest half, as in
   * {@link assetLookupIndex}: the cache recorded nothing about those files, so
   * the caller must keep them as candidates.
   */
  async instanceClassPaths(
    test: (objectValue: string) => boolean,
  ): Promise<{ paths: string[]; unknownPaths: string[] } | null> {
    const data = await this.verifiedSnapshot();
    if (!data) {
      return null;
    }
    const paths: string[] = [];
    const unknownPaths: string[] = [];
    for (const entry of data.files) {
      // A converter-SKIPPED file carries no triples: it cannot be judged, so
      // it is handed back as unknown (the caller reads it), never as "no class".
      if (!entry.triples.length) {
        unknownPaths.push(entry.path);
        continue;
      }
      const ownSubject = vaultPathToIRI(entry.path);
      const matches = entry.triples.some(
        (t) =>
          t.subject.type === "IRI" &&
          t.subject.value === ownSubject &&
          t.predicate.type === "IRI" &&
          t.predicate.value.endsWith(INSTANCE_CLASS_IRI_SUFFIX) &&
          test(String(t.object.value)),
      );
      if (matches) paths.push(entry.path);
    }
    return { paths, unknownPaths };
  }

  /**
   * ems__Bug de7a7592 — what the cache can and cannot vouch for, for the two
   * scans `cli create` narrows: the class index and the class-sibling scan.
   * `null` when the cache cannot answer (absent / legacy / stale).
   *
   * ⛔ Built for EXCLUSION, not admission: a consumer may skip a file only when
   * this says what the file is. That is why it names the gaps explicitly — the
   * entries with no own `exo__Asset_uid` or no own label literal (a skipped
   * file, an Exo 0.0.3-format note, whose entry holds only a filename triple)
   * and, by omission from {@link ClassScanIndex.paths}, the files the cache has
   * no entry for at all (the cache walk skips symlinks; the CLI's glob does
   * not). Reviewed in PR #4684: an admission-only reading lost exactly these.
   */
  async classScanIndex(): Promise<ClassScanIndex | null> {
    const data = await this.verifiedSnapshot();
    if (!data) {
      return null;
    }
    const paths = new Set<string>();
    const classValues = new Map<string, ClassValue[]>();
    const withoutIdentity = new Set<string>();
    const labels = new Set<string>();
    const byUid = new Map<string, string[]>();
    // A TBox-form label reaches `exo__Asset_label` as a symbolic IRI; its
    // literal lives under `rdfs:label` (see the label index above).
    const labelSuffixes = [RDFS_LABEL_IRI_SUFFIX, ASSET_LABEL_IRI_SUFFIX];
    for (const entry of data.files) {
      paths.add(entry.path);
      const ownSubject = vaultPathToIRI(entry.path);
      let hasUid = false;
      let hasLabel = false;
      for (const t of entry.triples) {
        if (
          t.subject.type !== "IRI" ||
          t.subject.value !== ownSubject ||
          t.predicate.type !== "IRI"
        ) {
          continue;
        }
        const predicate = t.predicate.value;
        if (predicate.endsWith(INSTANCE_CLASS_IRI_SUFFIX)) {
          const values = classValues.get(entry.path) ?? [];
          values.push({
            type: t.object.type === "IRI" ? "IRI" : "Literal",
            value: String(t.object.value),
          });
          classValues.set(entry.path, values);
        } else if (t.object.type !== "Literal") {
          continue;
        } else if (predicate.endsWith(ASSET_UID_IRI_SUFFIX)) {
          hasUid = true;
          const at = byUid.get(t.object.value);
          if (at) at.push(entry.path);
          else byUid.set(t.object.value, [entry.path]);
        } else if (labelSuffixes.some((suffix) => predicate.endsWith(suffix))) {
          hasLabel = true;
          labels.add(t.object.value);
        }
      }
      if (!hasUid || !hasLabel) {
        withoutIdentity.add(entry.path);
      }
    }
    return { paths, classValues, withoutIdentity, labels, byUid };
  }

  /**
   * #4263 — the added / modified / removed vault-relative paths between the
   * persisted manifest and the vault's current state, or `null` when the
   * cache is absent / corrupt / legacy or the vault cannot be walked (the
   * caller then falls back to a full rebuild).
   */
  async computeManifestDiff(): Promise<ManifestDiff | null> {
    const cached = await this.readCacheData();
    if (!cached) {
      return null;
    }
    const current = this.computeFileManifest();
    if (!current) {
      return null;
    }
    return diffManifest(cached.files, current);
  }

  /**
   * Loads triples from cache if valid, refreshes only what changed when the
   * diff is small, otherwise builds and caches them from scratch.
   *
   * @returns LoadOrBuildResult with triples, cache hit status, mode and duration
   */
  async loadOrBuild(prepareDemandRead?: PrepareDemandRead): Promise<LoadOrBuildResult> {
    const startTime = Date.now();

    let cached = await this.readCacheData();
    if (!cached) {
      return this.rebuild(startTime, "cache absent, corrupt or legacy format", null);
    }

    const manifest = this.computeFileManifest();
    if (!manifest) {
      return this.rebuild(startTime, "vault could not be walked", cached);
    }

    const diff = diffManifest(cached.files, manifest);
    if (isEmptyDiff(diff)) {
      // Preserve the ordinary read/delta/rebuild decision. Only a current,
      // sufficiently large snapshot reaches query preparation and the cut.
      // Invalid/missing/stale/small do NOT incur an additional cache read,
      // parser or manifest walk. Existing callers pass no callback.
      if (prepareDemandRead && Number.isSafeInteger(cached.metadata.tripleCount) &&
          cached.metadata.tripleCount >= 32_000 &&
          cached.metadata.fileCount === cached.files.length &&
          cached.metadata.inferredCount === cached.inferred.length) {
        let request: DemandReadPlan | null = null;
        let cut: LoadOrBuildResult | null = null;
        try {
          request = await prepareDemandRead();
          if (request) cut = await this.loadFreshPredicateCut(cached, startTime, request);
        } catch {
          // Failed proof is not an answer; preserve ordinary loader behavior.
          cut = null;
        }
        // Revalidate after the optional planning window; even a rejected
        // cut must not reuse an obsolete graph on the fallback path.
        const current = this.computeFileManifest();
        let namespaceCurrent = !request;
        try {
          if (request) namespaceCurrent = request.namespaceStillCurrent();
        } catch {
          namespaceCurrent = false;
        }
        if (!current || !isEmptyDiff(diffManifest(cached.files, current)) ||
            !(await this.loadedIsCurrent()) || !namespaceCurrent) {
          // A newer cache may have replaced this one. Drop old references
          // before a second read; GC timing itself is not a memory guarantee.
          if (!(await this.loadedIsCurrent())) {
            this.loaded = null;
            this.loadedStamp = null;
            this.verifiedSnapshotLoad = undefined;
          }
          cached = null;
          cut = null;
          request = null;
          return this.loadOrBuild();
        }
        if (cut) return cut;
      }
      return {
        triples: this.materializeTriples(cached),
        explicitCount: CacheManager.explicitCountOf(cached),
        zeroTriplePaths: CacheManager.zeroTriplePathsOf(cached),
        cacheHit: true,
        durationMs: Date.now() - startTime,
        mode: "hit",
        reparsedFiles: 0,
      };
    }

    const adapter = new FileSystemVaultAdapter(this.vaultPath);
    const plan = await this.planDelta(cached, manifest, diff, adapter);
    if (plan.rebuildReason) {
      return this.rebuild(startTime, plan.rebuildReason, cached);
    }

    const refreshed = await this.applyDelta(cached, manifest, diff, plan.reparse, adapter);
    return {
      triples: refreshed.triples,
      explicitCount: CacheManager.explicitCountOf(refreshed.data),
      zeroTriplePaths: CacheManager.zeroTriplePathsOf(refreshed.data),
      cacheHit: true,
      durationMs: Date.now() - startTime,
      mode: "delta",
      reparsedFiles: plan.reparse.length,
      inferredRecomputed: refreshed.inferredRecomputed,
    };
  }

  /** #4272 — number of explicit triples `materializeTriples` puts FIRST. */
  private static explicitCountOf(data: CacheData): number {
    let n = 0;
    for (const entry of data.files) n += entry.triples.length;
    return n;
  }

  /** #4272 — walked files whose entry carries no triples (skipped or empty). */
  private static zeroTriplePathsOf(data: CacheData): string[] {
    const paths: string[] = [];
    for (const entry of data.files) {
      if (entry.triples.length === 0) paths.push(entry.path);
    }
    return paths;
  }

  /**
   * #4264 — write-through: after the calling command has WRITTEN to the vault,
   * fold that write into the persisted cache so the NEXT `--use-cache` process
   * is a plain hit instead of paying the delta (read + diff + re-parse +
   * re-persist) itself.
   *
   * The vault's current file stamps are diffed against the state this instance
   * loaded (or, when nothing was loaded in this process — `create` without
   * `--validate` — against the cache on disk); the diff then goes through the
   * SAME `planDelta` / `applyDelta` a reading process would run, so the
   * persisted entries carry the changed files' NEW stamps AND their freshly
   * converted triples (a re-stamp without a re-parse would be a stale hit — the
   * #3788 class). Two kinds of concurrent writer are covered: one that changed
   * VAULT files shows up in the manifest diff and is re-parsed along with this
   * process's own write; one that replaced the CACHE file without touching the
   * vault (`index` persisting the inferred layer, another process's delta) is
   * detected by the cache file's stat stamp — the in-memory snapshot is then
   * dropped and the write is folded into a fresh read instead (review of
   * 1e8e8204, HIGH). Neither is ever reverted.
   *
   * Deliberately NOT done here: a rebuild-class change (a TBox-form asset
   * whose referrer-visible projection changed — #4277 — a FileSpace
   * declaration, > {@link DELTA_REBUILD_RATIO}) — the mutating
   * command would otherwise pay a full vault parse it did not ask for; the
   * cache is left as it is and the next reader rebuilds, exactly as before.
   * Likewise no cache is ever BUILT here: without an existing (readable) cache
   * there is nothing to write through to.
   *
   * Persistence is the same atomic tmp + `rename` as every other write.
   * Errors propagate; the callers treat them as best-effort (stderr warning,
   * command result unchanged).
   */
  async refreshAfterWrite(): Promise<WriteThroughResult> {
    // Trust the in-memory snapshot only while the cache FILE is still the one
    // it came from; a concurrent `index` / delta replaced it → re-read, so
    // their inferred layer / entries are the base this write is folded into.
    // (Window that remains: a writer renaming between this stat and our own
    // rename — the same window #4263's lock-free design already accepts; the
    // next reader's manifest diff / `index` re-run self-corrects it.)
    const base = (await this.loadedIsCurrent())
      ? this.loaded
      : await this.readCacheData();
    if (!base) {
      return { mode: "skipped", reparsedFiles: 0, reason: "no cache to refresh" };
    }
    const adapter = new FileSystemVaultAdapter(this.vaultPath);
    const manifest = this.computeFileManifest(adapter);
    if (!manifest) {
      return { mode: "skipped", reparsedFiles: 0, reason: "vault could not be walked" };
    }
    const diff = diffManifest(base.files, manifest);
    if (isEmptyDiff(diff)) {
      return { mode: "noop", reparsedFiles: 0 };
    }
    const plan = await this.planDelta(base, manifest, diff, adapter);
    if (plan.rebuildReason) {
      return {
        mode: "skipped",
        reparsedFiles: 0,
        reason: `rebuild needed (${plan.rebuildReason}) — left to the next reader`,
      };
    }
    // applyDelta persisted the merged state — writeCacheData retained it (and
    // its stamp) as the base for a further write-through in this process. The
    // merged triples are not consumed here (the command keeps its own store).
    await this.applyDelta(base, manifest, diff, plan.reparse, adapter, {
      needTriples: false,
    });
    return { mode: "delta", reparsedFiles: plan.reparse.length };
  }

  /**
   * Full re-parse + persist. #4277 — a reader's rebuild INHERITS the inferred
   * layer of the cache it displaces: `inferenceEnabled` on the readable cache
   * a rebuild-class diff (or a failed walk) is replacing means the consumer
   * keeps that layer on purpose (`index` once, deltas since), so the new cache
   * is written WITH a freshly materialized layer and the flag carried over —
   * otherwise every rebuild-class change cost the reader's rebuild AND the
   * consumer's compensating `index --force`. No readable cache (cold, legacy,
   * corrupt) or `inferenceEnabled: false` → layer-less, exactly as before.
   */
  private async rebuild(
    startTime: number,
    reason: string,
    cached: CacheData | null,
  ): Promise<LoadOrBuildResult> {
    const built = await this.buildInternal({
      strict: false,
      materializeInference: cached?.metadata.inferenceEnabled === true,
    });
    return {
      triples: built.triples.concat(built.inferred),
      // `built.triples` is the explicit set (file order); the inherited layer
      // follows it — the #4272 boundary holds for a rebuild too.
      explicitCount: built.triples.length,
      zeroTriplePaths: CacheManager.zeroTriplePathsOf(built.data),
      cacheHit: false,
      durationMs: Date.now() - startTime,
      mode: "rebuild",
      reparsedFiles: built.data.files.length,
      rebuildReason: reason,
    };
  }

  /**
   * Explicit triples in file order, then the inferred layer — the same
   * concatenation a full walk followed by `index`'s materialization yields.
   */
  private materializeTriples(data: CacheData): Triple[] {
    const triples: Triple[] = [];
    for (const entry of data.files) {
      for (const t of entry.triples) {
        triples.push(this.deserializeTriple(t));
      }
    }
    for (const t of data.inferred) {
      triples.push(this.deserializeTriple(t));
    }
    return triples;
  }

  /**
   * Reads and structurally validates the cache file. `null` for absent /
   * unparseable / pre-#4263 (no `formatVersion`, flat `triples`) content.
   */
  private async readCacheData(): Promise<CacheData | null> {
    try {
      // #4291 — a SECOND consumer on this instance must not re-parse the file.
      // `create` now asks the cache three things per invocation (the TBox scan
      // filter, the single-key lookup index and, under `--use-cache`, the
      // triples); `triples.json` is 95.8 MB on the measured vault — 134 ms to
      // read, 395 ms to parse — so each extra parse cost more than the corpus
      // pass this removes.
      //
      // ⛔ Not an unconditional memo: `loadedIsCurrent()` re-stats the file and
      // only answers true while the on-disk stamp still matches the one taken
      // WITH this parse. A cache another process replaced since is re-read,
      // which is exactly the guarantee `refreshAfterWrite` depends on.
      //
      // ⚠ This WIDENS an existing, accepted trade rather than introducing one:
      // `refreshAfterWrite` has used `loadedIsCurrent() ? this.loaded : …`
      // since #4264, so the coarse mtime+size staleness signal was already
      // trusted there. What changes is the population — every reader in one
      // invocation, not only the writer that opted in. Named here so it is a
      // conscious widening (review of PR #4476, LOW).
      if (this.loaded && (await this.loadedIsCurrent())) {
        return this.loaded;
      }
      if (!(await fs.pathExists(this.cachePath))) {
        return null;
      }
      // #4264 — stamp BEFORE the read: if a writer renames a new file over
      // the path between this stat and the read, the stamp is older than the
      // content and a later `refreshAfterWrite` re-reads once too often — the
      // safe direction. (Stat after the read could pair a NEWER stamp with
      // OLDER content and let a stale snapshot pass the guard.)
      const stamp = await this.statCache();
      const raw = (await cacheFileIO.read(this.cachePath)) as Partial<CacheData>;
      if (
        !raw.metadata ||
        raw.metadata.formatVersion !== CACHE_FORMAT_VERSION ||
        typeof raw.metadata.tripleCount !== "number" ||
        !Array.isArray(raw.files) ||
        !Array.isArray(raw.inferred)
      ) {
        return null;
      }
      for (const entry of raw.files) {
        if (
          typeof entry?.path !== "string" ||
          !isSafeRelativePath(entry.path) ||
          typeof entry.mtimeMs !== "number" ||
          typeof entry.size !== "number" ||
          !Array.isArray(entry.triples)
        ) {
          return null;
        }
      }
      const data: CacheData = {
        metadata: {
          ...raw.metadata,
          fileSpacePrefixes: Array.isArray(raw.metadata.fileSpacePrefixes)
            ? raw.metadata.fileSpacePrefixes
            : [],
          fileSpaceDeclarations: Array.isArray(raw.metadata.fileSpaceDeclarations)
            ? raw.metadata.fileSpaceDeclarations
            : [],
          inferenceEnabled:
            typeof raw.metadata.inferenceEnabled === "boolean"
              ? raw.metadata.inferenceEnabled
              : raw.inferred.length > 0,
        },
        files: raw.files,
        inferred: raw.inferred,
      };
      // Retained TOGETHER with the stamp taken above: `loaded` and
      // `loadedStamp` must always describe the same file content, whichever
      // caller read it (`loadOrBuild`, `isCacheValid`, `getCacheStats`,
      // `saveInferredTriples`, a write-through's fallback read).
      this.loaded = data;
      this.loadedStamp = stamp;
      return data;
    } catch {
      return null;
    }
  }

  /** `{mtimeMs,size}` of the cache file, or `null` when it is absent. */
  private async statCache(): Promise<FileStamp | null> {
    try {
      const stat = await fs.stat(this.cachePath);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }

  /**
   * #4264 — `true` when the cache file on disk is still the one `loaded` came
   * from (same stamp). `false` when another process replaced it since, or when
   * nothing was loaded / the file is gone.
   */
  private async loadedIsCurrent(): Promise<boolean> {
    if (!this.loaded || !this.loadedStamp) {
      return false;
    }
    const current = await this.statCache();
    return (
      current !== null &&
      current.mtimeMs === this.loadedStamp.mtimeMs &&
      current.size === this.loadedStamp.size
    );
  }

  /**
   * Stat-walk of exactly the file set the converter indexes
   * (`FileSystemVaultAdapter.getAllFiles()`: every `.md` outside hidden
   * directories), in that adapter's order. `null` if the vault cannot be
   * walked. ~1 stat per file, no file reads.
   */
  private computeFileManifest(adapter?: FileSystemVaultAdapter): FileManifest | null {
    try {
      const vault = adapter ?? new FileSystemVaultAdapter(this.vaultPath);
      const manifest: FileManifest = new Map();
      for (const file of vault.getAllFiles()) {
        try {
          const stat = fs.statSync(path.join(this.vaultPath, file.path));
          manifest.set(file.path, { mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {
          // vanished between readdir and stat — not part of this snapshot
        }
      }
      return manifest;
    } catch {
      return null;
    }
  }

  /**
   * Decide what a delta must re-parse, or why it must give way to a rebuild.
   *
   * Beyond the changed files themselves, the converter's emission for a file
   * depends on OTHER files in two ways (`NoteToRDFConverter.valueToRDFObject`):
   *
   * 1. a `[[<uid>]]` object is the target's file-IRI while the target exists
   *    and the synthesized `obsidian://vault/<uid>.md` (or the raw wikilink
   *    literal for a non-UUID linkpath) while it does not — so every file that
   *    links to an ADDED or REMOVED target is re-parsed as a referrer;
   * 2. a target whose label / basename is `prefix__LocalName` (TBox form) is
   *    emitted as a SYMBOLIC ontology IRI derived from that label — a change
   *    to such an asset can rewrite every referrer's triples, and referrers
   *    cannot be found by scanning for the target's file-IRI, so this case
   *    falls back to a full rebuild. #4277 — but only when the change alters
   *    what referrers DERIVE from the target (its {@link tboxProjection}: the
   *    symbolic label, the TBox-form alias set, the `Instance_class` objects
   *    behind `emitTypeTripleForEnumInstance`); a modified TBox-form asset is
   *    re-parsed once here and, if that projection is byte-identical to its
   *    cached entry's, it follows the ordinary delta path. The two passes
   *    below mean that on a MIXED diff the rebuild reason is the FIRST cheap
   *    one (FileSpace declaration / label-named file) over ALL changed paths,
   *    not the first one in path order — only the reason string differs, the
   *    rebuild itself is the same.
   */
  private async planDelta(
    cached: CacheData,
    manifest: FileManifest,
    diff: ManifestDiff,
    adapter: FileSystemVaultAdapter,
  ): Promise<{ reparse: string[]; rebuildReason?: string }> {
    const changed = diff.added.length + diff.modified.length + diff.removed.length;
    const population = Math.max(cached.files.length, manifest.size, 1);
    if (changed > population * DELTA_REBUILD_RATIO) {
      return {
        reparse: [],
        rebuildReason: `${changed} of ${population} files changed (> ${DELTA_REBUILD_RATIO * 100}%)`,
      };
    }

    const cachedByPath = new Map<string, CacheFileEntry>();
    for (const entry of cached.files) {
      cachedByPath.set(entry.path, entry);
    }
    const declarations = new Set(cached.metadata.fileSpaceDeclarations);

    // Object IRIs and (lower-cased) link targets whose presence in another
    // file's triples marks that file as a referrer of a changed target.
    const referrerIris = new Set<string>();
    const referrerNeedles = new Set<string>();

    for (const removed of diff.removed) {
      if (declarations.has(removed)) {
        return { reparse: [], rebuildReason: `FileSpace declaration removed: ${removed}` };
      }
      if (isTBoxBasename(removed)) {
        return { reparse: [], rebuildReason: `TBox-form file removed: ${removed}` };
      }
      const entry = cachedByPath.get(removed);
      if (entry && entryHasTBoxLabel(entry)) {
        return { reparse: [], rebuildReason: `TBox-form asset removed: ${removed}` };
      }
      // Referrers held the resolved file-IRI; after removal they must emit
      // the unresolved form.
      referrerIris.add(vaultPathToIRI(removed));
    }

    // Pass 1 — the cheap rebuild-class probes (FileSpace declaration, label-
    // NAMED file) over EVERY changed path, before any #4277 projection probe
    // is paid: a diff that rebuilds anyway must not first re-parse the
    // TBox-form files that happen to precede the deciding one (review r1, L4).
    const changedFiles = new Map<
      string,
      { file: IFile | null; frontmatter: Record<string, unknown> | null }
    >();
    for (const changedPath of [...diff.added, ...diff.modified]) {
      if (declarations.has(changedPath)) {
        return { reparse: [], rebuildReason: `FileSpace declaration changed: ${changedPath}` };
      }
      if (isTBoxBasename(changedPath)) {
        return { reparse: [], rebuildReason: `TBox-form file changed: ${changedPath}` };
      }
      const node = adapter.getAbstractFileByPath(changedPath);
      const file = node && isFile(node) ? node : null;
      const frontmatter = file ? adapter.getFrontmatter(file) : null;
      if (frontmatter && frontmatterDeclaresFileSpaceAnyForm(frontmatter)) {
        return {
          reparse: [],
          rebuildReason: `FileSpace declaration changed: ${changedPath}`,
        };
      }
      changedFiles.set(changedPath, { file, frontmatter });
    }

    // Pass 2 — TBox-form projection probe (#4277) and the alias diff.
    let converter: NoteToRDFConverter | null = null;
    for (const [changedPath, { file, frontmatter }] of changedFiles) {
      const previous = cachedByPath.get(changedPath);
      const label = frontmatter?.["exo__Asset_label"];
      // A TBox-form ALIAS (`prefix__Name`) is emitted as a SYMBOLIC IRI, and a
      // `[[prefix__Name]]` link resolving through it flips between the
      // target's file-IRI (alias present) and that symbolic IRI (alias
      // absent) — its referrers hold neither a literal needle nor, while the
      // alias is absent, the file-IRI. Like a TBox-form label, it falls back
      // to the full rebuild (review round 2, N1).
      const tbox: TBoxProbe = {
        newLabel: typeof label === "string" && TBOX_FORM.test(label),
        hadLabel: previous !== undefined && entryHasTBoxLabel(previous),
        newAlias: frontmatterHasTBoxFormAlias(frontmatter),
        hadAlias: previous !== undefined && entryHasTBoxFormAlias(previous),
      };
      // The literal aliases the converter emits for this file — the alias
      // index the referrer scan below keys on. Read from the cached entry's
      // shape (a TBox-form alias is an IRI object there, not a literal) so
      // both sides of the diff describe the same set.
      let newAliases: Set<string>;
      if (tbox.newLabel || tbox.hadLabel || tbox.newAlias || tbox.hadAlias) {
        // #4277 — an ADDED TBox-form asset, or one whose cached entry carries
        // no triples (the converter skipped it — its old projection cannot be
        // read back), rebuilds as before. A MODIFIED one is re-parsed right
        // here, through the same converter the delta uses, and rebuilds only
        // when the referrer-visible projection actually changed. The probe's
        // triples are NOT reused by `applyDelta`: the delta re-parses the file
        // through `convertVaultWithValidation` (invariant validation, two-phase
        // commit — what the walk applies), so a delta'd TBox-form file costs
        // two parses of that one file (review r1, L2). A probe that THROWS —
        // an invariant the walk would have skipped the file for (an empty
        // `exo__*` literal, an invalid IRI) — has no readable projection
        // either: rebuild, never a crashed reader (review r1, F1).
        if (!previous || previous.triples.length === 0 || !file) {
          return { reparse: [], rebuildReason: tboxRebuildReason(tbox, changedPath) };
        }
        converter ??= new NoteToRDFConverter(adapter);
        let fresh: SerializedTriple[];
        try {
          fresh = (await converter.convertNote(file)).map(this.serializeTriple);
        } catch {
          return { reparse: [], rebuildReason: tboxRebuildReason(tbox, changedPath) };
        }
        const reason = tboxProjectionChanged(changedPath, previous.triples, fresh, tbox);
        if (reason) {
          return { reparse: [], rebuildReason: reason };
        }
        newAliases = entryAliases({ path: changedPath, mtimeMs: 0, size: 0, triples: fresh });
      } else {
        newAliases = frontmatterAliases(frontmatter);
      }
      // Alias resolution: `[[<alias>]]` links resolve through the target's
      // frontmatter `aliases` (FileSystemVaultAdapter alias index, lower-cased),
      // so a change to the alias set changes what the referrers emit — the
      // ones that resolved through a REMOVED alias hold the file-IRI (re-parse
      // by IRI; a pure addition changes nothing for them), the ones that will
      // resolve through a new alias hold the raw link (re-parse by needle).
      const oldAliases = previous ? entryAliases(previous) : new Set<string>();
      if (previous && !sameSet(oldAliases, newAliases)) {
        let aliasRemoved = false;
        for (const alias of oldAliases) {
          if (!newAliases.has(alias)) {
            referrerNeedles.add(alias);
            aliasRemoved = true;
          }
        }
        for (const alias of newAliases) if (!oldAliases.has(alias)) referrerNeedles.add(alias);
        if (aliasRemoved) {
          referrerIris.add(vaultPathToIRI(changedPath));
        }
      }
      if (!previous) {
        for (const alias of newAliases) referrerNeedles.add(alias);
      }
    }

    for (const added of diff.added) {
      // Referrers of a target that did not exist hold either the synthesized
      // `obsidian://vault/<uid>.md` IRI (UUID linkpath in frontmatter), the
      // raw `[[…]]` literal (non-UUID frontmatter linkpath) or the bare
      // linkpath literal (`exo:Asset_bodyLink` of an unresolved body link);
      // after the add they resolve to the real file-IRI. All three are keyed
      // on the target's basename (case-insensitive, like the adapter index).
      const basename = path.basename(added);
      referrerIris.add(vaultPathToIRI(basename));
      referrerNeedles.add(path.basename(added, path.extname(added)).toLowerCase());
    }

    const reparse = new Set<string>([...diff.added, ...diff.modified]);
    const removed = new Set(diff.removed);
    if (referrerIris.size > 0 || referrerNeedles.size > 0) {
      for (const entry of cached.files) {
        if (reparse.has(entry.path) || removed.has(entry.path)) {
          continue;
        }
        if (entryRefersTo(entry, referrerIris, referrerNeedles)) {
          reparse.add(entry.path);
        }
      }
    }

    return { reparse: [...reparse] };
  }

  /**
   * Re-parse the planned files with the SAME converter pipeline a full walk
   * uses (invariant validation → `convertNote` → two-phase commit), splice the
   * result into the cached per-file entries, re-materialize the inferred
   * layer if the cache carries one, and persist.
   */
  private async applyDelta(
    cached: CacheData,
    manifest: FileManifest,
    diff: ManifestDiff,
    reparse: string[],
    adapter: FileSystemVaultAdapter,
    options: {
      /**
       * #4264 — `false` for a write-through: the caller does not consume the
       * merged triple set, so it is deserialized only when the inferred layer
       * has to be re-materialized (the engines need it as input). Saves a
       * second full copy of the vault's triples in a process that already
       * holds its own store (≈0.7 GB peak RSS on a 275 k-triple vault).
       */
      needTriples: boolean;
    } = { needTriples: true },
  ): Promise<{ data: CacheData; triples: Triple[]; inferredRecomputed: boolean }> {
    const files: IFile[] = [];
    for (const relPath of reparse) {
      const file = adapter.getAbstractFileByPath(relPath);
      if (file && isFile(file)) {
        files.push(file);
      }
    }

    const perFile = new Map<string, Triple[]>();
    const converter = new NoteToRDFConverter(adapter);
    await converter.convertVaultWithValidation({
      strict: false,
      files,
      fileSpacePrefixes: cached.metadata.fileSpacePrefixes,
      onFileTriples: (file, triples) => {
        perFile.set(file.path, triples);
      },
    });

    const reparsed = new Set(reparse);
    const removed = new Set(diff.removed);
    const makeEntry = (relPath: string): CacheFileEntry =>
      this.makeEntry(relPath, manifest, perFile.get(relPath) ?? [], adapter);

    const nextFiles: CacheFileEntry[] = [];
    for (const entry of cached.files) {
      if (removed.has(entry.path)) {
        continue;
      }
      nextFiles.push(reparsed.has(entry.path) ? makeEntry(entry.path) : entry);
    }
    const known = new Set(nextFiles.map((e) => e.path));
    for (const relPath of manifest.keys()) {
      if (!known.has(relPath)) {
        nextFiles.push(makeEntry(relPath));
      }
    }

    // Explicit triples in file order — returned to the caller AND (when the
    // cache carries an inferred layer) fed to the same engines `index` runs,
    // so the layer is recomputed from the merged state instead of going stale.
    // Deserialized lazily: a write-through needs them only for that recompute.
    let explicitCache: Triple[] | null = null;
    const explicitTriples = (): Triple[] => {
      if (explicitCache === null) {
        explicitCache = [];
        for (const entry of nextFiles) {
          for (const t of entry.triples) {
            explicitCache.push(this.deserializeTriple(t));
          }
        }
      }
      return explicitCache;
    };
    let inferred: SerializedTriple[] = [];
    let inferredTriples: Triple[] = [];
    let inferredRecomputed = false;
    if (cached.metadata.inferenceEnabled) {
      const nextByPath = new Map<string, CacheFileEntry>();
      for (const entry of nextFiles) nextByPath.set(entry.path, entry);
      if (inferenceInputsChanged(cached, nextByPath, [...reparsed, ...removed])) {
        const result = await materializeInferredTriples(explicitTriples());
        inferredTriples = result.inferred;
        inferred = inferredTriples.map(this.serializeTriple);
        inferredRecomputed = true;
      } else {
        // None of the changed files feeds either engine — the persisted
        // layer is still exactly what a recomputation would yield.
        inferred = cached.inferred;
        if (options.needTriples) {
          inferredTriples = cached.inferred.map(this.deserializeTriple);
        }
      }
    }

    const data = this.assembleCacheData(nextFiles, inferred, {
      fileSpacePrefixes: cached.metadata.fileSpacePrefixes,
      fileSpaceDeclarations: cached.metadata.fileSpaceDeclarations,
      inferenceEnabled: cached.metadata.inferenceEnabled,
    });
    await this.writeCacheData(data);
    const triples = options.needTriples
      ? explicitTriples().concat(inferredTriples)
      : [];
    return { data, triples, inferredRecomputed };
  }

  /**
   * One per-file cache entry: stat stamp from the manifest (captured BEFORE
   * the read), the committed triples, and the TBox-label marker — read from
   * the own-label triple when there is one, from the frontmatter when the
   * converter committed nothing (skipped by an invariant) so that a later
   * removal still triggers the rebuild its symbolic referrers need.
   */
  private makeEntry(
    relPath: string,
    manifest: FileManifest,
    triples: Triple[],
    adapter: FileSystemVaultAdapter,
  ): CacheFileEntry {
    const stamp = manifest.get(relPath);
    const entry: CacheFileEntry = {
      path: relPath,
      mtimeMs: stamp?.mtimeMs ?? 0,
      size: stamp?.size ?? 0,
      triples: triples.map(this.serializeTriple),
    };
    let tbox = entryHasTBoxLabel(entry);
    if (!tbox && triples.length === 0) {
      const file = adapter.getAbstractFileByPath(relPath);
      const frontmatter = file && isFile(file) ? adapter.getFrontmatter(file) : null;
      const label = frontmatter?.["exo__Asset_label"];
      tbox = typeof label === "string" && TBOX_FORM.test(label);
    }
    if (tbox) {
      entry.tboxLabel = true;
    }
    return entry;
  }

  /**
   * Builds and persists the triple cache.
   *
   * Converts all vault notes to RDF triples and saves them to the cache file.
   */
  async buildCache(): Promise<BuildCacheResult> {
    const result = await this.buildCacheWithValidation({ strict: false });
    return {
      tripleCount: result.tripleCount,
      durationMs: result.durationMs,
    };
  }

  /**
   * Builds and persists the triple cache with validation.
   *
   * Issue #2205: Enhanced version that provides detailed information about
   * files that were skipped during indexing.
   *
   * #4263: the per-file manifest is captured (stat) BEFORE the conversion
   * reads any file, so a write that lands mid-walk is seen as "modified" by
   * the next validity check rather than silently absorbed.
   *
   * @param options - Build options
   * @param options.strict - If true, throws on first invalid IRI instead of skipping
   * @returns Result with triples, skipped files, and summary statistics
   *
   * @throws Error if strict mode is enabled and an invalid IRI is encountered
   */
  async buildCacheWithValidation(
    options: BuildCacheOptions = {}
  ): Promise<BuildCacheWithValidationResult> {
    return (await this.buildInternal(options)).result;
  }

  /**
   * Full walk + persist; also hands back the freshly converted triples so a
   * rebuild inside `loadOrBuild` need not re-read and re-deserialize the file
   * it just wrote (~100 MB on a 16 k-file vault).
   */
  private async buildInternal(
    options: BuildCacheOptions & {
      /**
       * #4277 — materialize the inferred layer over the fresh explicit set and
       * persist `inferenceEnabled: true` (a reader's rebuild inheriting the
       * displaced cache's layer). `index` never sets it: it builds layer-less
       * and persists its own layer afterwards via `saveInferredTriples`.
       */
      materializeInference?: boolean;
    },
  ): Promise<{
    result: BuildCacheWithValidationResult;
    data: CacheData;
    /** explicit triples, file order (what the persisted entries yield on load) */
    triples: Triple[];
    /** the materialized layer — empty unless `materializeInference` */
    inferred: Triple[];
  }> {
    const startTime = Date.now();

    const vaultAdapter = new FileSystemVaultAdapter(this.vaultPath);
    const files = vaultAdapter.getAllFiles();
    const manifest: FileManifest = new Map();
    for (const file of files) {
      try {
        const stat = fs.statSync(path.join(this.vaultPath, file.path));
        manifest.set(file.path, { mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // vanished between readdir and stat — the converter skips it too
      }
    }

    // Convert vault to triples with validation
    const perFile = new Map<string, Triple[]>();
    const converter = new NoteToRDFConverter(vaultAdapter);
    const validationResult = await converter.convertVaultWithValidation({
      strict: options.strict ?? false,
      files,
      onFileTriples: (file, triples) => {
        perFile.set(file.path, triples);
      },
    });

    const entries: CacheFileEntry[] = [];
    for (const file of files) {
      if (!manifest.has(file.path)) {
        continue;
      }
      entries.push(this.makeEntry(file.path, manifest, perFile.get(file.path) ?? [], vaultAdapter));
    }

    // Same concatenation the persisted entries yield on load: files in walk
    // order, each file's committed triples in commit order.
    const triples: Triple[] = [];
    for (const file of files) {
      if (!manifest.has(file.path)) continue;
      const own = perFile.get(file.path);
      if (own) triples.push(...own);
    }

    // #4277 — the same engines `index` and the delta path run, over the same
    // explicit set the entries below persist; the flag records that the layer
    // is present (even when empty) so later deltas keep re-materializing it.
    let inferred: Triple[] = [];
    if (options.materializeInference) {
      inferred = (await materializeInferredTriples(triples)).inferred;
    }

    const data = this.assembleCacheData(entries, inferred.map(this.serializeTriple), {
      fileSpacePrefixes: validationResult.fileSpaces?.prefixes ?? [],
      fileSpaceDeclarations: validationResult.fileSpaces?.declarationPaths ?? [],
      inferenceEnabled: options.materializeInference === true,
    });
    await this.writeCacheData(data);

    return {
      result: {
        tripleCount: validationResult.triples.length,
        durationMs: Date.now() - startTime,
        skippedFiles: validationResult.skippedFiles,
        summary: validationResult.summary,
      },
      data,
      triples,
      inferred,
    };
  }

  /**
   * Validates vault files for IRI issues without building cache.
   *
   * Issue #2205: Check vault health by identifying files that would
   * cause IRI validation errors during indexing.
   *
   * @returns Array of files with IRI issues and their reasons
   */
  async validateVault(): Promise<SkippedFileInfo[]> {
    const vaultAdapter = new FileSystemVaultAdapter(this.vaultPath);
    const converter = new NoteToRDFConverter(vaultAdapter);
    return converter.validateVault();
  }

  /**
   * Invalidates the cache by deleting the cache file.
   */
  async invalidate(): Promise<void> {
    if (await fs.pathExists(this.cachePath)) {
      await fs.remove(this.cachePath);
    }
    await this.removeStaleTempFiles();
  }

  /**
   * Remove `<cache>.*.tmp` siblings older than STALE_TMP_MAX_AGE_MS — orphans
   * of a writer killed between the write and `rename` (each is a full copy
   * of the cache). Younger ones are left alone: they may be a live concurrent
   * writer's, and it will rename or remove them itself.
   */
  private async removeStaleTempFiles(): Promise<void> {
    const dir = path.dirname(this.cachePath);
    const prefix = `${path.basename(this.cachePath)}.`;
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - STALE_TMP_MAX_AGE_MS;
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(".tmp")) {
        continue;
      }
      const full = path.join(dir, name);
      try {
        const stat = await fs.stat(full);
        if (stat.mtimeMs < cutoff) {
          await fs.remove(full);
        }
      } catch {
        // renamed or removed by its writer between readdir and stat — fine
      }
    }
  }

  /**
   * Returns statistics about the current cache.
   *
   * @returns CacheStats if cache exists, null otherwise
   */
  async getCacheStats(): Promise<CacheStats | null> {
    try {
      if (!await fs.pathExists(this.cachePath)) {
        return null;
      }

      const cacheData = await this.readCacheData();
      if (!cacheData) {
        // Present but legacy / corrupt: report it as an invalid cache rather
        // than pretending it is absent, so `index --stats` shows "Valid: No".
        const fileStats = await fs.stat(this.cachePath);
        return {
          tripleCount: 0,
          createdAt: new Date(fileStats.mtimeMs),
          isValid: false,
          sizeBytes: fileStats.size,
        };
      }
      const fileStats = await fs.stat(this.cachePath);
      const isValid = await this.isCacheValid();

      return {
        tripleCount: cacheData.metadata.tripleCount,
        createdAt: new Date(cacheData.metadata.timestamp),
        isValid,
        sizeBytes: fileStats.size,
      };
    } catch {
      return null;
    }
  }

  /**
   * Persist the INFERRED layer (what `index`'s materialization added on top
   * of the explicit per-file triples — see `materializeInferredTriples`),
   * replacing any previous inferred layer and leaving the per-file entries
   * and their manifest untouched.
   *
   * @throws Error if no format-v2 cache exists (build it first)
   */
  async saveInferredTriples(inferred: Triple[]): Promise<void> {
    const cached = await this.readCacheData();
    if (!cached) {
      throw new Error(
        `Cannot save inferred triples: no valid cache at ${this.cachePath} (build the cache first)`,
      );
    }
    const data = this.assembleCacheData(cached.files, inferred.map(this.serializeTriple), {
      fileSpacePrefixes: cached.metadata.fileSpacePrefixes,
      fileSpaceDeclarations: cached.metadata.fileSpaceDeclarations,
      inferenceEnabled: true,
    });
    await this.writeCacheData(data);
  }

  private assembleCacheData(
    files: CacheFileEntry[],
    inferred: SerializedTriple[],
    provenance: Pick<CacheMetadata, "fileSpacePrefixes" | "fileSpaceDeclarations" | "inferenceEnabled">,
  ): CacheData {
    let explicitCount = 0;
    for (const entry of files) {
      explicitCount += entry.triples.length;
    }
    return {
      metadata: {
        version: this.cliVersion,
        timestamp: Date.now(),
        vaultPath: this.vaultPath,
        tripleCount: explicitCount + inferred.length,
        formatVersion: CACHE_FORMAT_VERSION,
        fileCount: files.length,
        inferredCount: inferred.length,
        fileSpacePrefixes: provenance.fileSpacePrefixes,
        fileSpaceDeclarations: provenance.fileSpaceDeclarations,
        inferenceEnabled: provenance.inferenceEnabled,
      },
      files,
      inferred,
    };
  }

  /**
   * Atomic write: serialize to a sibling temp file, then `rename` over the
   * cache path. `loadOrBuild` now persists on EVERY `--use-cache` command that
   * sees a change, and the bot loop runs several of them concurrently after
   * one edit — an in-place `writeJson` (O_TRUNC) would let a reader parse a
   * half-written ~100 MB file, read it as corrupt, and rebuild from scratch
   * (all readers at once). With rename every reader sees either the previous
   * complete file or the new complete one. No lock is needed: the manifest is
   * captured BEFORE parsing, so the losing writer's snapshot is at worst
   * older and self-corrects on the next check.
   */
  private async writeCacheData(data: CacheData): Promise<void> {
    await fs.ensureDir(path.dirname(this.cachePath));
    await this.removeStaleTempFiles();
    // pid + random: two CacheManager instances in ONE process (or two
    // processes forked in the same ms) must not race on the same temp name.
    const tmp = `${this.cachePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await cacheFileIO.write(tmp, data);
      // #4264 — the stamp of what THIS process is about to publish, taken from
      // the temp file (rename keeps the inode: mtime and size survive it). Read
      // after the rename it could already belong to a concurrent writer's file.
      const stat = await fs.stat(tmp);
      await fs.rename(tmp, this.cachePath);
      // What this process just published is the state a later write-through
      // in the same process diffs against (delta load / rebuild / previous
      // write-through — every persist goes through here).
      this.loaded = data;
      this.loadedStamp = { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
      await fs.remove(tmp).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Serializes a Triple to JSON-compatible format
   */
  private serializeTriple(triple: Triple): SerializedTriple {
    return {
      subject: serializeNode(triple.subject),
      predicate: serializeNode(triple.predicate),
      object: serializeNode(triple.object),
    };
  }

  /**
   * Deserializes a Triple from JSON format
   */
  private deserializeTriple(data: SerializedTriple): Triple {
    return new Triple(
      deserializeNode(data.subject) as Triple["subject"],
      deserializeNode(data.predicate) as IRI,
      deserializeNode(data.object) as Triple["object"],
    );
  }
}

function isEmptyDiff(diff: ManifestDiff): boolean {
  return diff.added.length === 0 && diff.modified.length === 0 && diff.removed.length === 0;
}

/**
 * Compare the persisted entries against a fresh manifest. Pure and exported
 * for tests; `modified` = same path, different mtimeMs.
 */
export function diffManifest(cached: CacheFileEntry[], current: FileManifest): ManifestDiff {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  const cachedByPath = new Map<string, FileStamp>();
  for (const entry of cached) {
    cachedByPath.set(entry.path, { mtimeMs: entry.mtimeMs, size: entry.size });
  }
  for (const [relPath, stamp] of current) {
    const previous = cachedByPath.get(relPath);
    if (previous === undefined) {
      added.push(relPath);
    } else if (previous.mtimeMs !== stamp.mtimeMs || previous.size !== stamp.size) {
      modified.push(relPath);
    }
  }
  for (const relPath of cachedByPath.keys()) {
    if (!current.has(relPath)) {
      removed.push(relPath);
    }
  }
  return { added, modified, removed };
}

function isFile(node: IFile | IFolder): node is IFile {
  return typeof (node as IFile).basename === "string";
}

function isTBoxBasename(relPath: string): boolean {
  return TBOX_FORM.test(path.basename(relPath, path.extname(relPath)));
}

/**
 * Did this file's OWN `exo__Asset_label` have the TBox form? Sources, in
 * order: the persisted marker (set at build time — also for files the
 * converter skipped), then the own-subject label triple. ⛔ The converter
 * emits a TBox-form label as a SYMBOLIC IRI object (`exo:Asset_label
 * <ems#Project>`), not as a literal — so an IRI-typed label object IS the
 * TBox form; the literal check covers the rare label the converter could not
 * expand.
 */
function entryHasTBoxLabel(entry: CacheFileEntry): boolean {
  if (entry.tboxLabel) {
    return true;
  }
  const ownSubject = vaultPathToIRI(entry.path);
  for (const t of entry.triples) {
    if (
      t.subject.type === "IRI" &&
      t.subject.value === ownSubject &&
      t.predicate.type === "IRI" &&
      t.predicate.value.endsWith(ASSET_LABEL_IRI_SUFFIX)
    ) {
      if (t.object.type === "IRI") {
        return true;
      }
      if (t.object.type === "Literal" && TBOX_FORM.test(t.object.value)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * #4291 — predicates whose PRESENCE on a file makes it a possible contributor
 * to a TBox scan. Matched on the IRI suffix, so an ad-hoc namespace counts too.
 *
 * Just the class-hierarchy edge, and BOTH forms of it: a class-def reaches
 * `ShapeLoader.propertyClassKeysFromEdges` / `PropertyNameValidator
 * .buildPropertyMetaclassClosure` only through this edge, and a class may be
 * labelled humanly (`concept__Definition (DEPRECATED)` — a space, so not TBox
 * form), in which case nothing else admits it.
 *
 * ⛤ `exo__Property_domain` and friends are deliberately NOT here, and that was
 * MEASURED rather than reasoned: a file can only become a shape candidate if
 * its property label resolves, and that label comes from `exo__Asset_label` or
 * — for the label-less defs of issue #3099 — from the basename, which the
 * converter synthesises INTO `exo__Asset_label`. Either way `entryHasTBoxLabel`
 * is already true. An earlier revision listed the domain predicates too; the
 * mutant driver showed no input on which removing them changed the admitted
 * set, so they were slack that no axis could ever pin.
 */
const TBOX_SCAN_PREDICATE_SUFFIXES = ["#Class_superClass", "#subClassOf"];

/**
 * #4291 — can this file contribute ANYTHING to a TBox scan
 * (`ShapeLoader.loadFromVaultFS` / `PropertyNameValidator.collect()`)?
 *
 * Deliberately WIDER than either scan needs: a false positive costs one file
 * read, a false negative would silently change what `create` validates. Kept:
 *
 * - **no triples at all** — the converter committed nothing for it (skipped by
 *   an invariant, frontmatter-less, excluded). The cache records the outcome,
 *   not the frontmatter, so it cannot say what such a file declares ⇒ read it.
 *   ⛤ This is also what makes the "≥1 triple ⇒ the whole frontmatter was
 *   converted" reading safe: conversion is per-file all-or-nothing (two-phase
 *   commit, #2997), so a file with triples has no *silently dropped* key.
 * - **a TBox-form own label** — `PropertyNameValidator` harvests the property
 *   NAME from it, `ShapeLoader` its `uid → symbolic label` entry. Read off the
 *   entry's own label triple, NOT off the persisted `tboxLabel` flag: that flag
 *   exists for entries the converter committed nothing for, and those are
 *   already admitted by the clause above — so consulting it here changed the
 *   admitted set on no input (a dead condition, not a defensive one; the mutant
 *   driver showed it could not be made to red).
 * - **a TBox predicate** — see {@link TBOX_SCAN_PREDICATE_SUFFIXES}.
 *
 * ⛤ A class-def is admitted by its `exo__Class_superClass` edge, NOT by a
 * separate "is it typed exo__Class" clause. An earlier revision had one; the
 * mutant driver showed it could not change the admitted set on any input —
 * a class-def only reaches the two scans THROUGH that edge (both build the
 * property-metaclass closure from edges), so an edgeless class-def contributes
 * nothing to either. Keeping an unpinnable branch would have been the more
 * expensive half of the trade.
 */
function entryFeedsTboxScan(entry: CacheFileEntry): boolean {
  if (entry.triples.length === 0) {
    return true;
  }
  const ownSubject = vaultPathToIRI(entry.path);
  for (const t of entry.triples) {
    if (t.predicate.type !== "IRI") {
      continue;
    }
    const predicate = t.predicate.value;
    if (TBOX_SCAN_PREDICATE_SUFFIXES.some((s) => predicate.endsWith(s))) {
      return true;
    }
    if (
      t.subject.type === "IRI" &&
      t.subject.value === ownSubject &&
      predicate.endsWith(ASSET_LABEL_IRI_SUFFIX) &&
      (t.object.type === "IRI" || TBOX_LABEL_PREFIX.test(t.object.value))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Does any triple of this file point at one of the changed targets — by the
 * target's (resolved or synthesized) file-IRI, or by a link literal whose
 * (lower-cased) linkpath is one of the needles? Literal forms the converter
 * emits for an unresolved target: the raw `[[linkpath]]` / `[[linkpath|alias]]`
 * frontmatter value, or the bare `linkpath` of a body link
 * (`exo:Asset_bodyLink`). Each literal is normalised once and looked up in a
 * Set, so the scan stays O(triples) whatever the size of the diff.
 */
function entryRefersTo(
  entry: CacheFileEntry,
  iris: Set<string>,
  needles: Set<string>,
): boolean {
  for (const t of entry.triples) {
    if (t.object.type === "IRI") {
      if (iris.has(t.object.value)) {
        return true;
      }
    } else if (t.object.type === "Literal" && needles.size > 0) {
      if (needles.has(linkpathOf(t.object.value))) {
        return true;
      }
    }
  }
  return false;
}

/** `[[x|alias]]` → `x`, `[[x]]` → `x`, bare `x` → `x`; lower-cased, `.md` stripped. */
function linkpathOf(literal: string): string {
  let inner = literal.trim();
  if (inner.startsWith("[[") && inner.endsWith("]]")) {
    inner = inner.slice(2, -2);
  }
  const pipe = inner.indexOf("|");
  if (pipe >= 0) {
    inner = inner.slice(0, pipe);
  }
  inner = inner.trim().toLowerCase();
  return inner.endsWith(".md") ? inner.slice(0, -3) : inner;
}

/** The file's own `exo:Asset_aliases` literals (lower-cased), from its cached triples. */
function entryAliases(entry: CacheFileEntry): Set<string> {
  const ownSubject = vaultPathToIRI(entry.path);
  const out = new Set<string>();
  for (const t of entry.triples) {
    if (
      t.subject.type === "IRI" &&
      t.subject.value === ownSubject &&
      t.predicate.type === "IRI" &&
      t.predicate.value.endsWith(ASSET_ALIASES_IRI_SUFFIX) &&
      t.object.type === "Literal"
    ) {
      out.add(t.object.value.trim().toLowerCase());
    }
  }
  return out;
}

/** Frontmatter `aliases:` (string or list), lower-cased. */
function frontmatterAliases(frontmatter: Record<string, unknown> | null): Set<string> {
  const out = new Set<string>();
  for (const a of rawFrontmatterAliases(frontmatter)) {
    out.add(a.toLowerCase());
  }
  return out;
}

/** Frontmatter `aliases:` as written (trimmed, non-empty), case preserved. */
function rawFrontmatterAliases(frontmatter: Record<string, unknown> | null): string[] {
  const raw = frontmatter?.["aliases"];
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  const out: string[] = [];
  for (const a of list) {
    if (typeof a === "string" && a.trim() !== "") {
      out.push(a.trim());
    }
  }
  return out;
}

/** Does the frontmatter declare an alias of the TBox form `prefix__Name`? */
function frontmatterHasTBoxFormAlias(frontmatter: Record<string, unknown> | null): boolean {
  return rawFrontmatterAliases(frontmatter).some((a) => TBOX_FORM.test(a));
}

/**
 * Did this file's cached `exo:Asset_aliases` carry a TBox-form value? The
 * converter emits such a value as an IRI object (symbolic), so an IRI-typed
 * alias object IS the marker; a literal in TBox form is accepted too.
 */
function entryHasTBoxFormAlias(entry: CacheFileEntry): boolean {
  const ownSubject = vaultPathToIRI(entry.path);
  for (const t of entry.triples) {
    if (
      t.subject.type === "IRI" &&
      t.subject.value === ownSubject &&
      t.predicate.type === "IRI" &&
      t.predicate.value.endsWith(ASSET_ALIASES_IRI_SUFFIX)
    ) {
      if (t.object.type === "IRI") {
        return true;
      }
      if (t.object.type === "Literal" && TBOX_FORM.test(t.object.value.trim())) {
        return true;
      }
    }
  }
  return false;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Which of the four TBox-form probes fired for a changed file (#4263 guards). */
interface TBoxProbe {
  /** the NEW frontmatter's `exo__Asset_label` has the TBox form */
  newLabel: boolean;
  /** the cached entry carried a TBox-form label (`entryHasTBoxLabel`) */
  hadLabel: boolean;
  /** the NEW frontmatter declares a TBox-form alias */
  newAlias: boolean;
  /** the cached entry carried a TBox-form alias (`entryHasTBoxFormAlias`) */
  hadAlias: boolean;
}

/** The pre-#4277 rebuild reason for a changed TBox-form file, in the pre-#4277 order. */
function tboxRebuildReason(tbox: TBoxProbe, relPath: string): string {
  if (tbox.newLabel) return `TBox-form asset changed: ${relPath}`;
  if (tbox.hadLabel) return `asset lost its TBox-form label: ${relPath}`;
  return `TBox-form alias: ${relPath}`;
}

/**
 * #4277 — what a REFERRER derives from this file, read off the file's own
 * triples. `NoteToRDFConverter` reads exactly three things from a link
 * TARGET when emitting the linking file's triples:
 *
 *   - `valueToRDFObject` on a `[[<uid>]]` link: the target's `exo__Asset_label`
 *     expanded to the SYMBOLIC IRI (the object the referrer emits) — the own
 *     `exo:Asset_label` triple with an IRI object; a literal label means the
 *     referrer emits the file-IRI and the label value is irrelevant to it;
 *   - `emitTypeTripleForEnumInstance`: the target's FIRST `exo__Instance_class`
 *     through `valueToClassURI` — pushed as `<labelIRI> rdf:type / exo:Instance_class <class>`
 *     INTO THE REFERRER's triples. The own `exo:Instance_class` objects are
 *     produced by the same `valueToClassURI`, in frontmatter order;
 *   - the alias index (`getFirstLinkpathDest`) for a `[[prefix__Name]]` link:
 *     a TBox-form alias is emitted as an IRI object (`entryHasTBoxFormAlias`),
 *     and its presence flips the referrer between file-IRI and symbolic IRI.
 *     Literal aliases are handled by the ordinary alias diff (`entryAliases`).
 *
 * Two files with the same projection make every referrer emit the same
 * triples, so re-parsing the changed file alone reproduces a full parse.
 */
interface TBoxProjection {
  /** own `exo:Asset_label` IRI objects, emission order */
  label: string[];
  /** own `exo:Asset_aliases` IRI objects, sorted (a set) */
  tboxAliases: string[];
  /** own `exo:Instance_class` object keys, emission order (the first one is what referrers co-emit) */
  instanceClass: string[];
}

function tboxProjection(relPath: string, triples: SerializedTriple[]): TBoxProjection {
  const ownSubject = vaultPathToIRI(relPath);
  const label: string[] = [];
  const tboxAliases: string[] = [];
  const instanceClass: string[] = [];
  for (const t of triples) {
    if (
      t.subject.type !== "IRI" ||
      t.subject.value !== ownSubject ||
      t.predicate.type !== "IRI"
    ) {
      continue;
    }
    const predicate = t.predicate.value;
    if (predicate.endsWith(ASSET_LABEL_IRI_SUFFIX)) {
      if (t.object.type === "IRI") label.push(t.object.value);
    } else if (predicate.endsWith(ASSET_ALIASES_IRI_SUFFIX)) {
      if (t.object.type === "IRI") tboxAliases.push(t.object.value);
    } else if (predicate.endsWith(INSTANCE_CLASS_IRI_SUFFIX)) {
      instanceClass.push(
        `${t.object.type}:${t.object.value}|${t.object.datatype ?? ""}|${t.object.language ?? ""}`,
      );
    }
  }
  tboxAliases.sort();
  return { label, tboxAliases, instanceClass };
}

/**
 * #4277 — `null` when the re-parsed file's projection equals its cached
 * entry's (the delta may proceed); otherwise the rebuild reason, in the
 * pre-#4277 wording for the label / alias cases.
 */
function tboxProjectionChanged(
  relPath: string,
  before: SerializedTriple[],
  after: SerializedTriple[],
  tbox: TBoxProbe,
): string | null {
  const was = tboxProjection(relPath, before);
  const now = tboxProjection(relPath, after);
  if (!sameList(was.label, now.label)) {
    return tboxRebuildReason(tbox, relPath);
  }
  if (!sameList(was.tboxAliases, now.tboxAliases)) {
    return `TBox-form alias: ${relPath}`;
  }
  if (!sameList(was.instanceClass, now.instanceClass)) {
    return `TBox-form asset class changed: ${relPath}`;
  }
  return null;
}

/**
 * `frontmatterDeclaresFileSpace` is the cheap UUID-only probe; the label form
 * `[[exo__FileSpace]]` resolves through the vault in a full discovery walk.
 * The guard here must catch BOTH, or a label-form declaration slips through
 * the delta and its mount folder keeps being indexed.
 */
function frontmatterDeclaresFileSpaceAnyForm(frontmatter: Record<string, unknown>): boolean {
  if (frontmatterDeclaresFileSpace(frontmatter)) {
    return true;
  }
  const raw = frontmatter["exo__Instance_class"];
  const candidates: unknown[] = Array.isArray(raw) ? raw : [raw];
  return candidates.some(
    (c) => typeof c === "string" && /\bexo__FileSpace\b/.test(c),
  );
}

/**
 * Reject absolute paths (POSIX, drive-letter or root-slash) and `..` segments
 * before they reach `getAbstractFileByPath`. Both separators are segment
 * boundaries: the adapter's `path.relative` yields backslashes on Windows, and
 * rejecting them outright would make the cache never valid there (review
 * round 2, N3).
 */
export function isSafeRelativePath(relPath: string): boolean {
  if (
    relPath.length === 0 ||
    path.isAbsolute(relPath) ||
    /^[a-zA-Z]:/.test(relPath) ||
    /^[\\/]/.test(relPath)
  ) {
    return false;
  }
  return !relPath.split(/[\\/]/).some((seg) => seg === "..");
}

function isInferenceRelevant(t: SerializedTriple): boolean {
  return (
    t.predicate.type === "IRI" &&
    INFERENCE_PREDICATE_SUFFIXES.some((suffix) => t.predicate.value.endsWith(suffix))
  );
}

function hasPrototype(entry: CacheFileEntry | undefined): boolean {
  return (
    !!entry &&
    entry.triples.some(
      (t) => t.predicate.type === "IRI" && t.predicate.value.endsWith(ASSET_PROTOTYPE_IRI_SUFFIX),
    )
  );
}

/**
 * Would re-running the inference engines over the merged explicit set change
 * the persisted layer? `true` when any touched file (before OR after):
 *   - contributes an inference-read predicate whose triple set changed
 *     (`Instance_class` / `Class_superClass` / `rdf:type` / `Asset_prototype`);
 *   - has an `Asset_prototype` (every own property of such an instance masks
 *     an inherited one, so ANY change to it moves the layer);
 *   - is the TARGET of somebody's `Asset_prototype` (its own properties are
 *     what gets inherited).
 * Everything else — the common bot turn: a status / label / timestamp edit
 * on a plain asset — leaves both engines' inputs untouched.
 */
export function inferenceInputsChanged(
  cached: CacheData,
  next: Map<string, CacheFileEntry>,
  touched: string[],
): boolean {
  const cachedByPath = new Map<string, CacheFileEntry>();
  for (const entry of cached.files) cachedByPath.set(entry.path, entry);
  const prototypeTargets = new Set<string>();
  for (const entry of cached.files) {
    for (const t of entry.triples) {
      if (
        t.object.type === "IRI" &&
        t.predicate.type === "IRI" &&
        t.predicate.value.endsWith(ASSET_PROTOTYPE_IRI_SUFFIX)
      ) {
        prototypeTargets.add(t.object.value);
      }
    }
  }
  for (const relPath of touched) {
    const before = cachedByPath.get(relPath);
    const after = next.get(relPath);
    if (hasPrototype(before) || hasPrototype(after)) return true;
    if (prototypeTargets.has(vaultPathToIRI(relPath))) return true;
    const key = (t: SerializedTriple): string =>
      `${t.subject.type}:${t.subject.value}|${t.predicate.value}|${t.object.type}:${t.object.value}`;
    const relevantBefore = (before?.triples ?? []).filter(isInferenceRelevant).map(key).sort();
    const relevantAfter = (after?.triples ?? []).filter(isInferenceRelevant).map(key).sort();
    if (relevantBefore.length !== relevantAfter.length) return true;
    for (let i = 0; i < relevantBefore.length; i++) {
      if (relevantBefore[i] !== relevantAfter[i]) return true;
    }
  }
  return false;
}

// serializeNode/deserializeNode now live in ./tripleSerialization.ts —
// re-exported above for backward compatibility with imports that
// previously pulled them from this module.
