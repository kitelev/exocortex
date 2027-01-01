import { Command } from "commander";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { resolve, relative, join } from "path";
import { execSync } from "child_process";
import * as yaml from "js-yaml";
import {
  InMemoryTripleStore,
  ExoQLParser,
  ExoQLAlgebraTranslator,
  AlgebraOptimizer,
  ExoQLQueryExecutor,
  Triple,
  ShapeLoader,
  ShaclShapeRegistry,
  shaclValidate,
  shaclExtractUidFromIRI,
  DomainIRI,
  NAMESPACE_PREFIX_MAP,
  TripleClassHierarchy,
  domainToAlgebraTriples,
  labelToOntologyIRI,
  DomainTriple,
  OBSIDIAN_VAULT_SCHEME,
  Namespace,
  type ValidationReport,
  type Violation,
} from "@kitelev/exocortex-core";
import { ErrorHandler, type OutputFormat } from "../utils/ErrorHandler.js";
import { detectTermIriCollisions } from "../services/termIriCollisions.js";
import { VaultNotFoundError } from "../utils/errors/index.js";
import { ResponseBuilder } from "../responses/index.js";
import { loadVaultTriples } from "../cache/loadVaultTriples.js";
import { injectExocortexPrefixes } from "../utils/QueryPrefixInjector.js";

// Preserve the CLI imports used by existing callers and regression suites.
export { NAMESPACE_PREFIX_MAP, TripleClassHierarchy, domainToAlgebraTriples, labelToOntologyIRI };

/**
 * Non-ontology YAML keys used by Obsidian or convention.
 * These are never checked against the ontology.
 */
export const NON_ONTOLOGY_KEYS: ReadonlySet<string> = new Set([
  "aliases",
  // Legacy bare archive flag — still READ by the indexer as `exo:Asset_archived`
  // and whitelisted here for the transition period; the canonical key is the
  // TBox-declared `exo__Asset_archived` (req 960d7a3f), which is validated
  // against the ontology like any other prefixed property.
  "archived",
  "tags",
  "cssclasses",
  "publish",
  "permalink",
  "description",
  "image",
  "cover",
  "banner",
  "title",
  // Obsidian Share plugin
  "share",
  "share_link",
  "share_updated",
  // Metadata / other plugins
  "metadata",
  "uri",
]);

export type ShapesFormat = "text" | "json" | "earl";

export interface ValidateSchemaOptions {
  vault: string;
  output?: OutputFormat;
  staged?: boolean;
  useCache?: boolean;
  shapesMode?: boolean;
  format?: ShapesFormat;
  /** RFC 8e83442b T1.4: only validate files whose exo__Instance_class contains this IRI/slug. */
  class?: string;
}

/**
 * RFC 8e83442b T1.4: Check whether a file's frontmatter exo__Instance_class
 * declarations include the requested class. Match is permissive — substring
 * match on the wikilink target (so users can pass either the full IRI, the
 * slug like "ems__Task", or the bare UUID).
 */
export function frontmatterMatchesClass(
  frontmatter: Record<string, unknown> | null,
  classFilter: string,
): boolean {
  if (!frontmatter) return false;
  const raw = frontmatter["exo__Instance_class"];
  if (raw === undefined || raw === null) return false;
  const values = Array.isArray(raw) ? raw : [raw];
  for (const v of values) {
    if (typeof v !== "string") continue;
    // Strip wikilink brackets and alias suffix
    const match = v.match(/\[\[([^|\]]+)/);
    const target = match ? match[1] : v;
    if (target === classFilter) return true;
    if (target.includes(classFilter)) return true;
  }
  return false;
}

/**
 * Loads triples from the vault into a single array.
 */
async function loadTriplesFromAllVaults(
  vaultPath: string,
  useCache: boolean,
): Promise<{ triples: DomainTriple[]; cacheHit: boolean }> {
  // #4263: shared loader (cache hit / delta / rebuild, or full parse)
  const loaded = await loadVaultTriples(vaultPath, { useCache });
  return { triples: loaded.triples as DomainTriple[], cacheHit: loaded.cacheHit };
}

const RDF_TYPE_IRI = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/**
 * Resolves a focusNode IRI (obsidian://vault/<relPath>) to the absolute
 * filesystem path inside one of the vault roots. Returns the first vault
 * root whose <root>/<relPath> exists; falls back to primary vault otherwise.
 */
export function qualifyFocusNodePath(
  focusNode: string,
  vaultPaths: string[],
): string {
  const prefix = OBSIDIAN_VAULT_SCHEME;
  let relPath = focusNode;
  if (focusNode.startsWith(prefix)) {
    relPath = decodeURIComponent(focusNode.substring(prefix.length));
  } else {
    return focusNode;
  }
  for (const root of vaultPaths) {
    const candidate = join(root, relPath);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(vaultPaths[0] ?? "", relPath);
}

export interface SchemaViolation {
  file: string;
  property: string;
  reason: string;
}

export interface SchemaValidationResult {
  vaultPath: string;
  filesChecked: number;
  violations: SchemaViolation[];
  healthy: boolean;
}

/**
 * Extract frontmatter from a .md file's raw content.
 * Returns null if no valid frontmatter block is found.
 */
export function extractFrontmatter(content: string): Record<string, unknown> | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    // Handle empty frontmatter: ---\n---
    if (content.match(/^---\r?\n---/)) return {};
    return null;
  }

  // Simple YAML key extraction — we only need top-level keys
  const lines = match[1].split("\n");
  const result: Record<string, unknown> = {};
  for (const line of lines) {
    // Match top-level YAML keys: "key:" or "key: value"
    const keyMatch = line.match(/^(\w[\w]*):\s*(.*)$/);
    if (keyMatch) {
      result[keyMatch[1]] = true; // We only care about key existence
    }
  }
  return result;
}

/**
 * Check if a frontmatter key uses a known Exocortex namespace prefix.
 */
export function hasKnownPrefix(key: string): boolean {
  for (const prefix of NAMESPACE_PREFIX_MAP.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Convert a frontmatter key to its full ontology URI.
 * e.g., "ems__Effort_status" → "https://exocortex.my/ontology/ems#Effort_status"
 *
 * Returns null if no matching prefix is found.
 */
export function keyToURI(key: string): string | null {
  for (const [prefix, uri] of NAMESPACE_PREFIX_MAP) {
    if (key.startsWith(prefix)) {
      return uri + key.substring(prefix.length);
    }
  }
  return null;
}

/**
 * Convert a full ontology URI back to a frontmatter key.
 * e.g., "https://exocortex.my/ontology/ems#Effort_status" → "ems__Effort_status"
 *
 * Returns null if no matching namespace is found.
 */
export function uriToKey(uri: string): string | null {
  for (const [prefix, nsUri] of NAMESPACE_PREFIX_MAP) {
    if (uri.startsWith(nsUri)) {
      return prefix + uri.substring(nsUri.length);
    }
  }
  return null;
}

/**
 * Determine which frontmatter keys should be validated against the ontology.
 * Filters out NON_ONTOLOGY_KEYS and keys without a known namespace prefix.
 *
 * Keys without a known prefix that are NOT in the whitelist are flagged
 * with reason "unknown_prefix".
 */
export function classifyKeys(
  keys: string[],
): { toValidate: string[]; unknownPrefix: string[] } {
  const toValidate: string[] = [];
  const unknownPrefix: string[] = [];

  for (const key of keys) {
    if (NON_ONTOLOGY_KEYS.has(key)) continue;
    if (hasKnownPrefix(key)) {
      toValidate.push(key);
    } else {
      unknownPrefix.push(key);
    }
  }

  return { toValidate, unknownPrefix };
}

/**
 * Get list of git-staged .md files relative to vault path.
 *
 * Inherits the environment ON PURPOSE (req 91b2c01a allow-list): `--staged`
 * runs from the vault's own pre-commit hook, and `git diff --cached` must read
 * the index git is committing — for a partial commit that is the temporary
 * GIT_INDEX_FILE git exports, not `.git/index`. The price: run from ANOTHER
 * repository's hook against this vault, it would read that repository's index.
 */
export function getStagedMdFiles(vaultPath: string): string[] {
  try {
    const stdout = execSync("git diff --cached --name-only", {
      cwd: vaultPath,
      encoding: "utf-8",
    });
    return stdout
      .split("\n")
      .filter((f) => f.endsWith(".md") && f.trim().length > 0);
  } catch {
    return [];
  }
}

/**
 * Collect all .md files in a vault directory (recursive).
 */
function collectMdFiles(dirPath: string): string[] {
  const result: string[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (entry.endsWith(".md")) {
        result.push(relative(dirPath, fullPath));
      }
    }
  }

  walk(dirPath);
  return result;
}

/**
 * Extract property name from an obsidian:// vault URI.
 * e.g., "obsidian://vault/03%20Knowledge/ems/ems__Effort_status.md"
 *   → "ems__Effort_status"
 *
 * Returns null if the filename doesn't look like an Exocortex property key.
 */
export function extractPropertyNameFromURI(uri: string): string | null {
  // Get the filename from the URI path
  const lastSlash = uri.lastIndexOf("/");
  if (lastSlash === -1) return null;
  let filename = decodeURIComponent(uri.substring(lastSlash + 1));
  if (filename.endsWith(".md")) {
    filename = filename.slice(0, -3);
  }
  // Only return if it looks like an Exocortex property (has known prefix)
  if (hasKnownPrefix(filename)) {
    return filename;
  }
  return null;
}

/**
 * Build the set of declared property URIs from the ontology in the vault.
 *
 * Two-pass approach:
 * 1. Query all notes typed as *Property → extract property names from
 *    subject URIs (filename) and from exo:Asset_label IRI values
 * 2. Convert property names to full ontology URIs
 *
 * One SPARQL query total — O(1) not O(files).
 */
export async function loadDeclaredProperties(
  triples: Triple[],
): Promise<Set<string>> {
  const tripleStore = new InMemoryTripleStore();
  await tripleStore.addAll(triples);

  const parser = new ExoQLParser();

  // Query: Get all subjects that are Property instances via two paths:
  // 1. rdf:type (properly resolved exo__Instance_class values)
  // 2. exo:Instance_class literal (UUID wikilinks stored as strings)
  const queryString = injectExocortexPrefixes(
    `SELECT ?s ?label WHERE {
      {
        ?s a ?type .
        FILTER(CONTAINS(STR(?type), "Property"))
        FILTER(!CONTAINS(STR(?type), "PropertySchema"))
        FILTER(!CONTAINS(STR(?type), "PropertySetRule"))
        FILTER(!CONTAINS(STR(?type), "PropertyCardinality"))
      }
      UNION
      {
        ?s exo:Instance_class ?class .
        FILTER(CONTAINS(STR(?class), "Property"))
        FILTER(!CONTAINS(STR(?class), "PropertySchema"))
        FILTER(!CONTAINS(STR(?class), "PropertySetRule"))
        FILTER(!CONTAINS(STR(?class), "PropertyCardinality"))
      }
      OPTIONAL { ?s exo:Asset_label ?label }
    }`
  );

  const ast = parser.parse(queryString);
  const translator = new ExoQLAlgebraTranslator();
  let algebra = translator.translate(ast);
  const optimizer = new AlgebraOptimizer();
  algebra = optimizer.optimize(algebra);

  const executor = new ExoQLQueryExecutor(tripleStore);
  const results = await executor.executeAll(algebra);

  const declaredProperties = new Set<string>();

  for (const result of results) {
    const json = result.toJSON();

    // Source 1: Extract property name from subject URI filename
    const subject = json.s;
    if (typeof subject === "string") {
      const propName = extractPropertyNameFromURI(subject);
      if (propName) {
        const uri = keyToURI(propName);
        if (uri) declaredProperties.add(uri);
      }
    }

    // Source 2: IRI labels (full ontology URIs stored as exo:Asset_label).
    // req e750782f: any term IRI a REGISTERED or ad-hoc namespace resolves —
    // not only the exocortex.my base. A `skos__exactMatch` property-def's label
    // is emitted under the W3C SKOS base, and `keyToURI("skos__exactMatch")`
    // builds that same IRI, so the exocortex-only test left every SKOS mapping
    // key "undeclared" in the legacy (non-shapes) mode.
    const label = json.label;
    if (typeof label === "string" && Namespace.fromTermIRI(label)) {
      declaredProperties.add(label);
    }
  }

  return declaredProperties;
}

/**
 * Detect frontmatter that a STRICT YAML parser rejects — most notably a
 * duplicated mapping key (#3800). Such files are invisible to
 * SPARQL/preconditions (an adapter falls back to `{}` → 0 triples) yet the
 * regex-based {@link extractFrontmatter} above still key-extracts them, so
 * `validate schema` used to skip them silently. Returns a one-line reason, or
 * null when the frontmatter parses strictly (or there is no frontmatter block).
 */
export function detectUnparseableFrontmatter(content: string): string | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  try {
    yaml.load(match[1], { schema: yaml.YAML11_SCHEMA });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message.split("\n")[0] : String(error);
  }
}

/**
 * Validate a single file's frontmatter against the declared properties set.
 */
export function validateFile(
  filePath: string,
  relativePath: string,
  declaredPropertyURIs: Set<string>,
): SchemaViolation[] {
  const violations: SchemaViolation[] = [];

  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }

  // #3800: surface frontmatter a strict YAML parser rejects (e.g. a duplicated
  // mapping key) — otherwise the file is invisible to SPARQL/preconditions AND
  // to this validator. Reported so the user can fix it via `repair-frontmatter`.
  const parseError = detectUnparseableFrontmatter(content);
  if (parseError) {
    violations.push({
      file: relativePath,
      property: "(frontmatter)",
      reason: `Unparseable YAML frontmatter (${parseError}) — invisible to SPARQL/preconditions; repair with: exocortex repair-frontmatter "${relativePath}"`,
    });
  }

  const frontmatter = extractFrontmatter(content);
  if (!frontmatter) return violations;

  const keys = Object.keys(frontmatter);
  const { toValidate, unknownPrefix } = classifyKeys(keys);

  // Report unknown prefix keys
  for (const key of unknownPrefix) {
    violations.push({
      file: relativePath,
      property: key,
      reason: `Unknown namespace prefix in "${key}"`,
    });
  }

  // Check known-prefix keys against ontology
  for (const key of toValidate) {
    const uri = keyToURI(key);
    if (uri && !declaredPropertyURIs.has(uri)) {
      violations.push({
        file: relativePath,
        property: key,
        reason: `Property "${key}" is not declared in the ontology`,
      });
    }
  }

  return violations;
}

export interface EARLReport {
  "@context": Record<string, string>;
  "@graph": unknown[];
}

/**
 * Maps a SHACL severity onto an EARL outcome.
 *
 * EARL has no "warning" outcome — its vocabulary offers passed / failed /
 * cantTell / inapplicable / untested. `earl:cantTell` is the one that means
 * "the assertion was made, but the result is neither a pass nor a fail",
 * which is exactly what an sh:Warning (or sh:Info) is here: the CLI keeps
 * `conforms` true and exits 0 for them, so reporting them as `earl:failed`
 * made the EARL surface contradict the other two.
 *
 * The set enumerates the NON-failing severities rather than the failing one
 * on purpose: an unrecognised severity then lands on `earl:failed`, so an
 * EARL consumer gating on failures errs towards a false alarm rather than
 * towards silence.
 */
const NON_FAILING_SEVERITIES = new Set(["sh:Warning", "sh:Info"]);

function earlOutcomeFor(severity: string): string {
  return NON_FAILING_SEVERITIES.has(severity) ? "earl:cantTell" : "earl:failed";
}

/**
 * Formats a ValidationReport as W3C EARL JSON-LD.
 */
export function buildEARLReport(vaultPath: string, report: ValidationReport): EARLReport {
  const subjectId = `file://${vaultPath}`;
  const assertorId = "https://exocortex.my/cli/shacl-validator";

  const context = {
    earl: "http://www.w3.org/ns/earl#",
    dc: "http://purl.org/dc/terms/",
    xsd: "http://www.w3.org/2001/XMLSchema#",
    sh: "http://www.w3.org/ns/shacl#",
  };

  const graph: unknown[] = [
    {
      "@type": "earl:Assertor",
      "@id": assertorId,
      "dc:title": "Exocortex CLI SHACL-lite Validator",
    },
    {
      "@type": "earl:TestSubject",
      "@id": subjectId,
      "dc:title": vaultPath,
    },
  ];

  if (report.violations.length === 0) {
    graph.push({
      "@type": "earl:Assertion",
      "earl:assertedBy": { "@id": assertorId },
      "earl:subject": { "@id": subjectId },
      "earl:result": {
        "@type": "earl:TestResult",
        "earl:outcome": { "@id": "earl:passed" },
        "dc:description": "All nodes conform to shapes",
      },
    });
  } else {
    for (const v of report.violations) {
      graph.push({
        "@type": "earl:Assertion",
        "earl:assertedBy": { "@id": assertorId },
        "earl:subject": { "@id": subjectId },
        "earl:test": { "@id": v.propertyPath },
        "earl:result": {
          "@type": "earl:TestResult",
          "earl:outcome": { "@id": earlOutcomeFor(v.severity) },
          "dc:description": v.message,
          "sh:focusNode": v.focusNode,
          "sh:resultPath": v.propertyPath,
          "sh:resultSeverity": { "@id": `sh:${v.severity.replace("sh:", "")}` },
          ...(v.actualValue !== undefined ? { "sh:value": v.actualValue } : {}),
        },
      });
    }
  }

  return { "@context": context, "@graph": graph };
}

const LEGACY_EXCEPTION_IRI = "https://exocortex.my/ontology/exo#Asset_legacyValidationException";

/**
 * P4.3: Filters out violations for assets marked with exo__Asset_legacyValidationException.
 * Grandfathered assets have pre-existing violations that are intentionally silenced.
 */
export function applyLegacyExceptionFilter(
  triples: DomainTriple[],
  report: ValidationReport,
): ValidationReport {
  const exemptNodes = new Set<string>(
    triples
      .filter(t => t.predicate instanceof DomainIRI && t.predicate.value === LEGACY_EXCEPTION_IRI)
      .map(t => (t.subject instanceof DomainIRI ? t.subject.value : null))
      .filter((v): v is string => v !== null),
  );
  if (exemptNodes.size === 0) return report;
  const violations = report.violations.filter(v => !exemptNodes.has(v.focusNode));
  return {
    conforms: violations.every(v => v.severity !== "sh:Violation"),
    violations,
  };
}

/**
 * ems__Bug ffa387eb — the triples a focus-restricted `shaclValidate` reads.
 *
 * With `focusNodes` the core validator judges only the focus subjects, so it
 * reads (a) their own triples and (b) TYPE triples of the nodes it looks a
 * class up for: the focus subjects themselves and every IRI their values
 * reference — directly, or through the `uid:<uid>` twin key it also builds
 * from a typed subject's IRI (a cross-vault synth `obsidian://vault/<uid>.md`
 * joins the full-path subject of the same uid). Nothing else can reach a
 * verdict, so passing the whole vault would only copy it into the algebra form
 * a second time. The relative order of the kept triples is preserved.
 */
export function focusedTriples(
  triples: DomainTriple[],
  focusNodes: ReadonlySet<string>,
  typePredicateIRI: string,
): DomainTriple[] {
  const typePredicates = new Set([typePredicateIRI, RDF_TYPE_IRI]);
  const classLookups = new Set<string>(focusNodes);
  const classLookupUids = new Set<string>();
  const addLookup = (iri: string): void => {
    classLookups.add(iri);
    const uid = shaclExtractUidFromIRI(iri);
    if (uid) classLookupUids.add(uid);
  };
  for (const iri of focusNodes) addLookup(iri);
  for (const t of triples) {
    if (
      t.subject instanceof DomainIRI &&
      focusNodes.has(t.subject.value) &&
      t.object instanceof DomainIRI
    ) {
      addLookup(t.object.value);
    }
  }
  return triples.filter((t) => {
    if (!(t.subject instanceof DomainIRI)) return false;
    const subject = t.subject.value;
    if (focusNodes.has(subject)) return true;
    if (!(t.predicate instanceof DomainIRI) || !typePredicates.has(t.predicate.value)) {
      return false;
    }
    if (classLookups.has(subject)) return true;
    const uid = shaclExtractUidFromIRI(subject);
    return uid !== null && classLookupUids.has(uid);
  });
}

/** ems__Bug ffa387eb — options of {@link runShapesValidation}. */
export interface ShapesValidationOptions {
  /**
   * Judge only these focus-node IRIs (core `ValidatorOptions.focusNodes`).
   * Absent → every subject of `triples` is judged, as before.
   */
  focusNodes?: ReadonlySet<string>;
}

/**
 * ems__Bug ffa387eb — how much of the graph one {@link runShapesValidation}
 * call actually held and judged. Diagnostic only: it lets a caller (and the
 * memory axes) see that a candidate-scoped run no longer indexes or judges
 * the whole vault.
 */
export interface ShapesValidationScope {
  /** Triples given to the run (the vault plus any candidate). */
  inputTriples: number;
  /** Triples indexed into the store the shapes are loaded from. */
  shapeGraphTriples: number;
  /** Triples handed to the validator itself. */
  validatedTriples: number;
}

/**
 * Runs SHACL-lite shapes validation against vault triples.
 *
 * `onScope` receives the {@link ShapesValidationScope} of the run.
 */
export async function runShapesValidation(
  vaultPath: string,
  triples: DomainTriple[],
  options: ShapesValidationOptions = {},
  onScope?: (scope: ShapesValidationScope) => void,
): Promise<ValidationReport> {
  // Load shapes from the merged RDF graph rather than the filesystem. After
  // RFC-004 UUID-canonicalization, exo__Property_domain/range frontmatter is
  // pure-UID wikilinks (`[[<uid>]]`) that the filesystem loader cannot resolve
  // to canonical class IRIs without scanning every TBox class file. The graph
  // loader uses in-memory rdfs:label triples to bridge file IRI → namespace
  // IRI.
  //
  // ⛤ ems__Bug ffa387eb — the store holds ONLY the sub-graph the loader reads
  // (`ShapeLoader.shapeGraphTriples`: its match predicates, labels that name a
  // term, property-class types), not every triple of the vault. Every loader
  // `match` binds one of those predicates, so its answers — and the shapes —
  // are the same; indexing all 1.35 M vault-exodev triples instead retained
  // +1.69 GB and, with the vault load and the create context, overran the
  // default 4 GB heap.
  void vaultPath;
  const shapeGraph = await ShapeLoader.shapeGraphTriples(
    triples as unknown as Triple[],
  );
  const tripleStore = new InMemoryTripleStore();
  await tripleStore.addAll(shapeGraph);
  const registry = new ShaclShapeRegistry(
    (await ShapeLoader.loadFromRDFGraph(tripleStore)).getAll(),
  );
  const hierarchy = new TripleClassHierarchy(triples);

  const focusNodes = options.focusNodes;
  const judged =
    focusNodes === undefined
      ? triples
      : focusedTriples(triples, focusNodes, registry.typePredicateIRI);
  const algebraTriples = domainToAlgebraTriples(judged);
  onScope?.({
    inputTriples: triples.length,
    shapeGraphTriples: shapeGraph.length,
    validatedTriples: algebraTriples.length,
  });
  return shaclValidate(
    algebraTriples,
    registry,
    hierarchy,
    focusNodes !== undefined ? { focusNodes } : undefined,
  );
}

/**
 * Issue #3245: Filter a SHACL ValidationReport to only those violations whose
 * focusNode resolves to a path in the staged-files set. focusNode IRIs emitted
 * by NoteToRDFConverter use the `obsidian://vault/<encoded-relPath>` form, so
 * decode the suffix and intersect with the staged relPath set.
 *
 * Violations whose focusNode does NOT use the obsidian://vault/ scheme (e.g.
 * synthetic IRIs or shape-level diagnostics) are dropped — staged-mode is
 * scoped to per-file ABox violations by definition.
 */
export function filterReportToStagedFocusNodes(
  report: ValidationReport,
  stagedRelPaths: ReadonlySet<string>,
): ValidationReport {
  const prefix = OBSIDIAN_VAULT_SCHEME;
  const violations = report.violations.filter((v) => {
    if (!v.focusNode.startsWith(prefix)) return false;
    let relPath: string;
    try {
      relPath = decodeURIComponent(v.focusNode.substring(prefix.length));
    } catch {
      relPath = v.focusNode.substring(prefix.length);
    }
    return stagedRelPaths.has(relPath);
  });
  return {
    conforms: violations.every((v) => v.severity !== "sh:Violation"),
    violations,
  };
}

/**
 * Issue #3245: Emit the "no staged files" success response in the same shape
 * runShapesModeAction would normally produce, so pre-commit hooks see a
 * consistent contract (conforms=true, violationCount=0, exit 0).
 */
function emitEmptyStagedShapesResult(
  vaultPath: string,
  fmt: ShapesFormat,
): void {
  if (fmt === "earl") {
    const earl = buildEARLReport(vaultPath, { conforms: true, violations: [] });
    console.log(JSON.stringify(earl, null, 2));
  } else if (fmt === "json") {
    const response = ResponseBuilder.success({
      vaultPath,
      conforms: true,
      violationCount: 0,
      violations: [],
    });
    console.log(JSON.stringify(response, null, 2));
  } else {
    console.log("✅ No staged .md files to validate.");
  }
}

/**
 * Ticket `e3bac7b5` — the DEFAULT (text) surface must name the REASONS behind the
 * warning count, not just the count.
 *
 * Why this exists at all: `sh:Warning` results are printed as ONE aggregate
 * number, so a count cannot distinguish normal profile isolation (a reference
 * into an assetspace this vault does not mount) from a real breakage (a mounted
 * file whose type stopped resolving). The neighbouring audits already own this
 * shape — `audit ontology-membership` (req `c23f6f50`) and `audit ontology-url`
 * (req `df6c979e`) both state that skips are "counted by reason" and that the
 * totals are "always printed so '0 violations' never masks 'nothing was
 * actually checked'". Inside THIS command the narrow precedent is the term-IRI
 * collision block below (req `00e8079e`), which names its offenders on the
 * default surface for exactly one constraint.
 *
 * ⛔ The reason is derived from the MECHANISM that produced `actualValue`, not
 * from the message prose:
 *
 *   - NOT under `obsidian://vault/` — the wikilink was a `prefix__LocalName`
 *     class reference expanded by `NoteToRDFConverter.expandClassValue` into a
 *     symbolic term IRI; no asset in this vault emits that term as a subject.
 *   - under the scheme AND a subject of the loaded graph — the wikilink
 *     RESOLVED to a file here (`notePathToIRI`), so the file is present and it
 *     is its TYPE that does not resolve (cross-vault class def, missing
 *     `exo__Instance_class`, dual-IRI).
 *   - under the scheme and NOT a subject — the IRI was synthesised by
 *     `NoteToRDFConverter.synthesizeWikilinkTargetIRI`, whose own contract says
 *     the path "is NOT a file in this vault": a cross-vault / unmounted
 *     reference.
 *
 * ⛤ The ad-hoc 2026-08-08 measurement in the ticket parsed the IRI out of the
 * message PROSE and therefore had a fourth bucket ("target not extracted", 1 of
 * 417). Reading the structured `actualValue` removes that bucket by
 * construction — three class buckets here, not four.
 */
const WARNING_REASON_NO_PATH =
  "class target IRI has no path segment under obsidian://vault/";
const WARNING_REASON_WITH_PATH =
  "class target IRI has a path segment under obsidian://vault/";
const WARNING_REASON_SYMBOLIC =
  "class target IRI is not under obsidian://vault/ (symbolic term IRI)";
const WARNING_REASON_COLLISION =
  "term-IRI collision (one IRI emitted by several assets)";
const WARNING_REASON_UNKNOWN_PROPERTY =
  "unknown property (no registered shape)";
const WARNING_REASON_UNCLASSIFIABLE =
  "class constraint with no target recorded (nothing to classify by)";

/**
 * Does the target IRI carry a path segment under the vault scheme?
 *
 * ⛔ This is ALL the breakdown claims, and the narrowness is deliberate. An
 * earlier redaction labelled the two forms "target not present in this vault"
 * and "target resolved in this vault, but carries no resolvable type". Both were
 * signatures the mechanism does not support, and review disproved the second by
 * EXECUTION: `constraint: "class"` has TWO origins at the emitter
 * (`ShaclLiteValidator`, `severity: unresolvableRef ? 'sh:Warning' :
 * shape.severity`) — an unresolvable reference, AND a target whose class DOES
 * resolve but does not satisfy the range, when the shape itself declared
 * `exo__Property_severity: sh:Warning`. The second carries a PATH-BEARING
 * `actualValue`, so the old label asserted "no resolvable type" about a target
 * whose type had resolved. Measured on a fixture, not argued: message
 * `sh:class violation: <obsidian://vault/data/<uid>.md> does not conform to
 * expected class …`, severity `sh:Warning`.
 *
 * ⛤ Declared limits, so they are a stated boundary rather than a lie:
 *   - the two `class` origins are NOT distinguished here (a public `Violation`
 *     discriminator belongs in core, with its own requirement);
 *   - a target at the VAULT ROOT also has no path segment, so it lands in the
 *     no-path bucket even though the wikilink resolved.
 * Both are named in req `f28051a9`. The breakdown reports the FORM; it never
 * claims resolution, presence, or type status.
 */
function targetHasPathSegment(target: string): boolean {
  return target.slice(OBSIDIAN_VAULT_SCHEME.length).includes("/");
}

/** One reason label for one warning. Pure; total over a set always equals its size. */
function classifyWarningReason(warning: Violation): string {
  switch (warning.constraint) {
    case "term-iri-collision":
      return WARNING_REASON_COLLISION;
    case "unknown-property":
      return WARNING_REASON_UNKNOWN_PROPERTY;
    case "class": {
      const target = warning.actualValue;
      // ⛔ `actualValue` is what the IRI-form half of the discriminator reads, so
      // its ABSENCE must produce its own named bucket, never a neighbouring
      // reason. Folding it into one of the three below would be the
      // `self-satisfying-metric-weak-verifier` §A29 shape: for an undeclared
      // feature the honest answer is "nothing to judge by", not a class.
      // Reachability, measured by READING the emitter rather than assumed:
      // ShaclLiteValidator's class branch passes `actualValue: obj.value` on
      // every push, so today no live warning lands here. The bucket exists so
      // that a future emitter which omits the target is NAMED in the output
      // instead of silently inflating one of the real reasons.
      if (target === undefined || target === "") return WARNING_REASON_UNCLASSIFIABLE;
      if (!target.startsWith(OBSIDIAN_VAULT_SCHEME)) return WARNING_REASON_SYMBOLIC;
      return targetHasPathSegment(target)
        ? WARNING_REASON_WITH_PATH
        : WARNING_REASON_NO_PATH;
    }
    default:
      // `minCount` / `maxCount` / `datatype` reach this function only when a
      // shape DECLARED `exo__Property_severity: sh:Warning` — the engine itself
      // gives them `shape.severity`. Three of the five emitters carry no
      // `actualValue` at all (minCount, maxCount, unknown-property), which is
      // exactly why this breakdown keys on `constraint` — the one field every
      // emitter sets — and reads `actualValue` only inside the `class` arm.
      return `${warning.constraint} constraint (shape-declared warning severity)`;
  }
}

/**
 * Warnings grouped by reason, ordered count-descending then reason-ascending so
 * the printed block is byte-stable for a given vault (an unordered map would
 * make every axis on the output a future flake).
 */
function summarizeWarningReasons(
  warnings: readonly Violation[],
): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const warning of warnings) {
    const reason = classifyWarningReason(warning);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    // ⛔ Code points, not `localeCompare`: that compares under the host's ICU
    // collation, which is environment-dependent and MAY return 0 for strings
    // that differ — reintroducing the very tie-to-insertion-order
    // nondeterminism this comparator exists to remove.
    .sort((a, b) => (b.count - a.count) || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
}

/**
 * Issue #3245: Dependency-injection seam for tests. Production callers omit
 * `deps` and the action uses {@link getStagedMdFiles}. Tests can pass a
 * pre-computed staged list and avoid relying on a real git repository in the
 * test fixture, which keeps the suite robust against environments (such as a
 * husky pre-commit hook) that leak GIT_INDEX_FILE / GIT_DIR into child
 * processes.
 */
export interface RunShapesModeActionDeps {
  getStagedMdFiles?: (vaultPath: string) => string[];
}

export async function runShapesModeAction(
  options: ValidateSchemaOptions,
  deps: RunShapesModeActionDeps = {},
): Promise<void> {
  const fmt = (options.format || "text") as ShapesFormat;
  const stagedResolver = deps.getStagedMdFiles ?? getStagedMdFiles;

  try {
    const vaultPath = resolve(options.vault);
    if (!existsSync(vaultPath)) {
      throw new VaultNotFoundError(vaultPath);
    }

    // Issue #3245: when --staged is set, scope SHACL violations to git-staged
    // files. Short-circuit on the zero-staged case to mirror frontmatter-mode
    // behaviour (line ~1157-1172 below) and avoid a full-vault parse on every
    // pre-commit invocation with nothing to check.
    let stagedFilter: ReadonlySet<string> | null = null;
    if (options.staged) {
      const stagedFiles = stagedResolver(vaultPath);
      if (stagedFiles.length === 0) {
        emitEmptyStagedShapesResult(vaultPath, fmt);
        return;
      }
      stagedFilter = new Set(stagedFiles);
    }

    if (fmt === "text") {
      console.log(`📦 Loading vault (shapes-mode): ${vaultPath}...`);
    }

    const { triples, cacheHit } = await loadTriplesFromAllVaults(
      vaultPath,
      Boolean(options.useCache),
    );
    if (fmt === "text" && cacheHit) {
      console.log("🚀 Cache hit! Loading from persistent cache...");
    }

    if (fmt === "text") {
      console.log(`✅ Loaded ${triples.length} triples`);
      console.log(`🔍 Running SHACL-lite validation...`);
    }

    const rawReport = await runShapesValidation(vaultPath, triples);
    const report = assembleShapesReport(rawReport, triples, stagedFilter);

    const qualifyNode = (focusNode: string): string => focusNode;

    // Issue #3488: split results by severity. `sh:Violation` are genuine
    // (errors); `sh:Warning` are unresolvable cross-vault / symbolic / external
    // references that cannot be hard-failed under open-world semantics. Warnings
    // are reported with a dedicated counter but do NOT break the exit code.
    const errorResults = report.violations.filter((v) => v.severity === "sh:Violation");
    const warningResults = report.violations.filter((v) => v.severity !== "sh:Violation");
    const crossVaultRefWarnings = warningResults.filter((v) => v.constraint === "class").length;
    const collisionWarningCount = warningResults.filter((v) => v.constraint === "term-iri-collision").length;
    const collidingIris = new Set(
      warningResults.filter((v) => v.constraint === "term-iri-collision").map((v) => v.actualValue ?? ""),
    );

    if (fmt === "earl") {
      const earl = buildEARLReport(vaultPath, report);
      console.log(JSON.stringify(earl, null, 2));
    } else if (fmt === "json") {
      const annotate = (v: Violation) => ({
        ...v,
        vaultQualifiedPath: qualifyNode(v.focusNode),
      });
      const response = ResponseBuilder.success({
        vaultPath,
        conforms: report.conforms,
        violationCount: errorResults.length,
        warningCount: warningResults.length,
        crossVaultRefWarnings,
        termIriCollisionWarnings: collisionWarningCount,
        violations: errorResults.map(annotate),
        warnings: warningResults.map(annotate),
      });
      console.log(JSON.stringify(response, null, 2));
    } else {
      if (errorResults.length > 0) {
        const byNode = new Map<string, Violation[]>();
        for (const v of errorResults) {
          const existing = byNode.get(v.focusNode) ?? [];
          existing.push(v);
          byNode.set(v.focusNode, existing);
        }
        console.log(`⚠️  Found ${errorResults.length} SHACL violation(s) in ${byNode.size} node(s):\n`);
        for (const [node, violations] of byNode) {
          console.log(`   ❌ ${node}`);
          for (const v of violations) {
            const sev = v.severity.replace("sh:", "");
            console.log(`      [${sev}] ${v.message}`);
          }
        }
      } else {
        console.log(`✅ Vault conforms to all shapes (no violations).`);
      }
      if (warningResults.length > 0) {
        console.log(
          `\nℹ️  ${warningResults.length} warning(s)` +
            (crossVaultRefWarnings > 0
              ? ` (${crossVaultRefWarnings} unresolvable class/symbolic ref(s) — not validated)`
              : "") +
            ` — these do not affect the exit code.`,
        );
        // Ticket e3bac7b5 — the breakdown by reason. Printed on the TEXT surface
        // only: `--format json` already ships `warnings[]` and `--format earl`
        // ships `dc:description`, so adding it there would duplicate data the
        // machine reader already has. Placed BEFORE the collision block so the
        // total-then-detail order reads top-down; the collision block (req
        // 00e8079e) is untouched.
        const reasonBreakdown = summarizeWarningReasons(warningResults);
        const countWidth = Math.max(
          ...reasonBreakdown.map((entry) => String(entry.count).length),
        );
        console.log(`   Breakdown by reason (${warningResults.length} total):`);
        for (const entry of reasonBreakdown) {
          console.log(`     ${String(entry.count).padStart(countWidth)}  ${entry.reason}`);
        }
        // req 00e8079e — name the colliding IRIs here. The point of the check is
        // that the condition was previously INVISIBLE; reporting it only as a few
        // extra units inside a several-hundred-warning aggregate would leave it
        // just as invisible on the default surface. Detail lines above are printed
        // for errors only, so warnings need their own breakdown.
        if (collisionWarningCount > 0) {
          console.log(
            `   ⚠️  ${collidingIris.size} term-IRI collision(s) — one IRI emitted by several assets ` +
              `(${collisionWarningCount} entr${collisionWarningCount === 1 ? "y" : "ies"}):`,
          );
          for (const iri of [...collidingIris].sort()) {
            console.log(`      • ${iri}`);
          }
          console.log(`   Run with --format json for the emitting assets.`);
        }
      }
    }

    if (!report.conforms) {
      process.exitCode = 1;
    }
  } catch (error) {
    ErrorHandler.handle(error as Error);
  }
}

/**
 * Assemble the final shapes report: shape-engine findings PLUS term-IRI collisions,
 * then both report filters.
 *
 * ⛔ Ordering is the whole point of extracting this, and it is asserted by tests.
 * Collisions are folded in BEFORE `applyLegacyExceptionFilter` and the staged
 * filter, deliberately:
 *   • the legacy-exception filter must be able to exempt a collision like any other
 *     finding on that asset;
 *   • `--staged` must scope collisions too. The per-emitter fan-out is what makes
 *     that correct — a commit INTRODUCING a collision still surfaces (the staged
 *     file is itself an emitter), while pre-existing collisions among untouched
 *     files fall away, which is exactly what `--staged` advertises. Appending
 *     AFTER the filters (the shape review measured this) made every commit in a
 *     vault with old collisions carry warnings about unrelated files.
 *
 * ⛔ Why folding in early cannot flip `conforms` — and the trap in the obvious
 * explanation. It is NOT that "both filters recompute conforms": with no
 * exemptions `applyLegacyExceptionFilter` returns the report object untouched
 * (see its `exemptNodes.size === 0` early return), and the staged filter only
 * runs under `--staged`, so on the DEFAULT path nothing recomputes it — `conforms`
 * is a passthrough from `rawReport`. Collisions are safe for two separate reasons,
 * one per path: on the default path we never touch `conforms`, and on the paths
 * that DO recompute it the predicate is
 * `violations.every(v => v.severity !== "sh:Violation")`, which warnings satisfy.
 * ⚠ Consequence for anyone extending this: folding a `sh:Violation`-severity
 * finding in here would NOT flip `conforms` on the default path — it would ship a
 * silent exit 0. Such a finding must set `conforms` explicitly.
 * (Measured 2026-08-17 by review round 3, probe P4.)
 *
 * req `00e8079e-fb36-4ce3-b33f-abb18c212143`
 */
export function assembleShapesReport(
  rawReport: ValidationReport,
  triples: DomainTriple[],
  stagedFilter: ReadonlySet<string> | null,
): ValidationReport {
  const collisionWarnings = detectTermIriCollisions(triples);
  const withCollisions =
    collisionWarnings.length > 0
      ? { ...rawReport, violations: [...rawReport.violations, ...collisionWarnings] }
      : rawReport;

  let report = applyLegacyExceptionFilter(triples, withCollisions);
  if (stagedFilter) {
    report = filterReportToStagedFocusNodes(report, stagedFilter);
  }
  return report;
}

/**
 * Creates the 'validate schema' subcommand for checking frontmatter
 * properties against the ontology.
 *
 * Issue #2713: Schema linter for frontmatter properties.
 */
export function validateSchemaCommand(): Command {
  return new Command("schema")
    .description("Check frontmatter properties against ontology (Issue #2713)")
    .option("--vault <path>", "Path to Obsidian vault", process.cwd())
    .option("--output <type>", "Response format: text|json (for MCP tools)", "text")
    .option("--staged", "Only validate git-staged .md files (for pre-commit hooks)")
    .option("--use-cache", "Use persistent triple cache (faster vault loading)")
    .option("--shapes-mode", "Run SHACL-lite shapes validation instead of schema linting")
    .option("--format <type>", "Output format for shapes-mode: text|json|earl", "text")
    .option("--class <iri>", "Only validate assets whose exo__Instance_class matches this IRI/slug (RFC 8e83442b T1.4)")
    .action(async (options: ValidateSchemaOptions) => {
      const outputFormat = (options.output || "text") as OutputFormat;
      ErrorHandler.setFormat(outputFormat);

      if (options.shapesMode) {
        await runShapesModeAction(options);
        return;
      }

      try {
        const vaultPath = resolve(options.vault);
        if (!existsSync(vaultPath)) {
          throw new VaultNotFoundError(vaultPath);
        }

        // 1. Determine target files
        let targetFiles: string[];
        if (options.staged) {
          targetFiles = getStagedMdFiles(vaultPath);
          if (targetFiles.length === 0) {
            if (outputFormat === "json") {
              const response = ResponseBuilder.success<SchemaValidationResult>({
                vaultPath,
                filesChecked: 0,
                violations: [],
                healthy: true,
              });
              console.log(JSON.stringify(response, null, 2));
            } else {
              console.log("✅ No staged .md files to validate.");
            }
            return;
          }
        } else {
          targetFiles = collectMdFiles(vaultPath);
        }

        // RFC 8e83442b T1.4: apply --class filter
        if (options.class) {
          const classFilter = options.class;
          targetFiles = targetFiles.filter((relPath) => {
            try {
              const content = readFileSync(resolve(vaultPath, relPath), "utf-8");
              const fm = extractFrontmatter(content);
              return frontmatterMatchesClass(fm, classFilter);
            } catch {
              return false;
            }
          });
        }

        // 2. Load vault into triple store
        if (outputFormat === "text") {
          console.log(`📦 Loading vault: ${vaultPath}...`);
        }

        const { triples: loadedTriples, cacheHit } = await loadTriplesFromAllVaults(
          vaultPath,
          Boolean(options.useCache),
        );
        const triples: Triple[] = loadedTriples as Triple[];
        if (outputFormat === "text" && cacheHit) {
          console.log("🚀 Cache hit! Loading from persistent cache...");
        }

        if (outputFormat === "text") {
          console.log(`✅ Loaded ${triples.length} triples`);
          console.log(`🔍 Querying ontology for declared properties...`);
        }

        // 3. Build set of declared property URIs
        const declaredPropertyURIs = await loadDeclaredProperties(triples);

        if (outputFormat === "text") {
          console.log(`📋 Found ${declaredPropertyURIs.size} declared properties in ontology`);
          console.log(`🔍 Validating ${targetFiles.length} file(s)...\n`);
        }

        // 4. Validate each file
        const allViolations: SchemaViolation[] = [];
        for (const relPath of targetFiles) {
          const fullPath = resolve(vaultPath, relPath);
          const violations = validateFile(fullPath, relPath, declaredPropertyURIs);
          allViolations.push(...violations);
        }

        // 5. Output results
        const result: SchemaValidationResult = {
          vaultPath,
          filesChecked: targetFiles.length,
          violations: allViolations,
          healthy: allViolations.length === 0,
        };

        if (outputFormat === "json") {
          const response = ResponseBuilder.success(result);
          console.log(JSON.stringify(response, null, 2));
        } else {
          if (allViolations.length === 0) {
            console.log(`✅ All ${targetFiles.length} file(s) pass schema validation.`);
          } else {
            // Group violations by file
            const byFile = new Map<string, SchemaViolation[]>();
            for (const v of allViolations) {
              const existing = byFile.get(v.file) || [];
              existing.push(v);
              byFile.set(v.file, existing);
            }

            console.log(`⚠️  Found ${allViolations.length} schema violation(s) in ${byFile.size} file(s):\n`);
            for (const [file, violations] of byFile) {
              console.log(`   ❌ ${file}`);
              for (const v of violations) {
                console.log(`      • ${v.reason}`);
              }
            }
            console.log("\n📝 To fix these issues:");
            console.log("   - Remove undeclared properties from frontmatter");
            console.log("   - Or declare them in the ontology as Property instances");
          }
        }

        // Exit with code 1 if there are violations
        if (allViolations.length > 0) {
          process.exitCode = 1;
        }
      } catch (error) {
        ErrorHandler.handle(error as Error);
      }
    });
}
