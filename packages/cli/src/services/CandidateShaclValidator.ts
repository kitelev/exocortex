import { basename, extname } from "path";
import {
  NoteToRDFConverter,
  parseYamlFrontmatterTolerant,
  frontmatterBlockBody,
  DomainTriple,
  DomainIRI,
  Namespace,
  type IFile,
} from "@kitelev/exocortex-core";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import {
  runShapesValidation,
  applyLegacyExceptionFilter,
  filterReportToStagedFocusNodes,
  type ShapesValidationScope,
} from "../commands/validate-schema.js";
import type { ShaclConformanceViolation } from "../utils/errors/ShaclConformanceError.js";
import {
  loadVaultTriples,
  cacheLoadNotice,
} from "../cache/loadVaultTriples.js";
import type { CacheManager } from "../cache/CacheManager.js";

/**
 * #4264 — how the validator loads the vault context. The default (no cache)
 * is the pre-#4264 full `convertVault()`.
 */
export interface CandidateShaclValidatorOptions {
  /** `true` → `loadVaultTriples({ useCache: true })` for the vault triples. */
  useCache?: boolean;
  /**
   * The `CacheManager` the caller owns (so `create` can write the asset it is
   * about to create through the SAME loaded state afterwards). Ignored
   * without `useCache`.
   */
  cacheManager?: CacheManager;
  /** Receives the one-line cache notice when `useCache` is set (stderr by the caller). */
  log?: (line: string) => void;
}

/**
 * The candidate-scoped verdict of a SHACL-lite conformance run.
 */
export interface CandidateConformanceResult {
  /** Gating `sh:Violation` results whose focus node IS the candidate. */
  violations: ShaclConformanceViolation[];
  /**
   * Non-gating `sh:Warning` results for the candidate — unresolvable /
   * cross-vault / symbolic references that open-world semantics cannot
   * hard-fail (issue #3488). Surfaced, never blocking.
   */
  warnings: ShaclConformanceViolation[];
  /**
   * ems__Bug ffa387eb — how much of the graph the shapes run held and judged
   * (absent when the candidate failed before that run: an invariant or a
   * conversion refusal). Diagnostic; `create` does not print it.
   */
  scope?: ShapesValidationScope;
}

/**
 * Runs the SAME SHACL-lite pipeline as `validate schema --shapes-mode` against a
 * single **not-yet-written** candidate asset, scoped to that candidate's own
 * violations (project 38800c80 W3).
 *
 * ## Why this exists
 *
 * A CLI `create` runs through Bash, so the PreToolUse Write/Edit hooks never
 * fire. `create` already re-implements three of the four guarantees those hooks
 * give — co-location by `exo__Asset_isDefinedBy` (#3520/#3934), dangling
 * wikilink VALUE rejection (`WikilinkValidator`), and unknown property NAME
 * rejection (`PropertyNameValidator`, RFC 430e84f1). The fourth, SHACL-lite
 * conformance, had no CLI counterpart: the `ShapeRegistry` `create` already
 * loads is used only for cardinality-aware property *serialization*
 * (#3099/#3179), never for validation. The opt-in `create --validate` flag
 * closes that last gap.
 *
 * ## Design
 *
 * - **Reuse, do not re-implement.** The verdict comes from the very functions
 *   `validate schema --shapes-mode` uses (`runShapesValidation` —
 *   `ShapeLoader.loadFromRDFGraph` + `TripleClassHierarchy` — then
 *   `applyLegacyExceptionFilter`), so the CLI verdict is *by construction*
 *   identical to the hook's, and a shapes-semantics change lands in both at
 *   once. The Write-path hook gets the same answer by writing a temp file into
 *   the vault and filtering violations to that file's focus node; this class
 *   does the equivalent entirely in memory.
 * - **Pre-write.** The candidate's triples are produced from the exact bytes a
 *   real write would produce (`GenericAssetCreationService.buildAsset`), parsed
 *   with the SAME tolerant YAML parser `FileSystemVaultAdapter.getFrontmatter`
 *   uses, and converted through the production
 *   `NoteToRDFConverter.convertNoteFromFrontmatter` (documented to accept a
 *   synthetic `IFile` — only `path`/`basename` are read). Nothing touches disk.
 * - **Candidate-scoped.** LOAD-BEARING: without the focus-node filter every
 *   create would fail on any vault that already has violations elsewhere
 *   (vault-ecorp has 7). Mirrors the hook's temp-file filter
 *   (`filterReportToStagedFocusNodes`, #3245).
 * - **Severity parity.** Only `sh:Violation` gates; `sh:Warning` is surfaced but
 *   never blocks — the same exit-code semantics `shapes-mode` applies (#3488).
 */
export class CandidateShaclValidator {
  constructor(
    private readonly vaultPath: string,
    private readonly options: CandidateShaclValidatorOptions = {},
  ) {}

  /**
   * Validate one candidate asset that has NOT been written yet.
   *
   * @param relPath - Vault-relative path the asset WOULD be written to
   *                  (`<folder>/<uid>.md`), used as the focus-node key.
   * @param content - The exact bytes the write would produce.
   */
  async validateCandidate(
    relPath: string,
    content: string,
  ): Promise<CandidateConformanceResult> {
    const adapter = new FileSystemVaultAdapter(this.vaultPath);
    const converter = new NoteToRDFConverter(adapter);
    const file = syntheticFile(relPath);
    const frontmatter = extractFrontmatter(content);

    // Parity with `convertVault`'s two-phase commit (#2997 Phase 2): it
    // validates file-level invariants BEFORE converting, and SKIPS any file
    // that fails one (or throws mid-conversion) so a malformed asset cannot
    // leak partial triples. Calling `convertNoteFromFrontmatter` directly would
    // bypass that gate — an empty `ems__Effort_status` would surface as a raw
    // `Literal value cannot be empty` crash instead of a structured verdict.
    //
    // For a PRE-WRITE gate an unindexable candidate is a WORSE outcome than a
    // shape violation: it contributes ZERO triples, so the asset would be
    // invisible to every query / layout / graph relation — the exact
    // "silently dead asset" class this workstream exists to prevent. So it is
    // reported as a gate failure (fail-closed, structured), not passed. Checked
    // FIRST so a malformed candidate fails fast, before the vault-wide load.
    const invariant = frontmatter
      ? converter.validateExocortexAsset(frontmatter, file.basename)
      : null;
    if (invariant) {
      return {
        violations: [
          {
            propertyPath: invariant.property,
            propertyIri: invariant.property,
            constraint: invariant.code,
            message: `${invariant.message} — the asset would be SKIPPED by the indexer (no triples emitted), making it invisible to every query, layout and graph relation.`,
          },
        ],
        warnings: [],
      };
    }

    // Vault context: the shapes (TBox) plus every existing asset, so `sh:class`
    // range checks can resolve the candidate's references. #4264: through the
    // shared loader — the default is the same full `convertVault()` on THIS
    // converter/adapter as before; with `useCache` the per-file cache (hit /
    // delta / rebuild). The candidate itself is converted below by this
    // converter either way: `convertNoteFromFrontmatter` resolves the
    // candidate's wikilinks through the adapter's own (lazily built) indexes,
    // not through state a prior `convertVault()` would have left behind.
    const useCache = this.options.useCache ?? false;
    const loaded = await loadVaultTriples(this.vaultPath, {
      useCache,
      cacheManager: this.options.cacheManager,
      vaultAdapter: adapter,
    });
    if (useCache) {
      this.options.log?.(cacheLoadNotice(loaded));
    }
    const vaultTriples = loaded.triples as DomainTriple[];

    // Candidate triples from the assembled bytes — no temp file, no disk write.
    // The try/catch is the backstop half of the parity above: `convertVault`
    // discards the buffer and skips the file on ANY conversion throw, so a
    // throw here means the same thing — unindexable, hence a gate failure.
    let candidateTriples: DomainTriple[];
    try {
      candidateTriples = (await converter.convertNoteFromFrontmatter(
        file,
        frontmatter,
      )) as DomainTriple[];
    } catch (error) {
      return {
        violations: [
          {
            propertyPath: relPath,
            propertyIri: relPath,
            constraint: "indexability",
            message: `The asset could not be converted to RDF (${error instanceof Error ? error.message : String(error)}) — the indexer would SKIP it, making it invisible to every query, layout and graph relation.`,
          },
        ],
        warnings: [],
      };
    }

    const allTriples = [...vaultTriples, ...candidateTriples];
    // ems__Bug ffa387eb — judge the CANDIDATE's subjects only. Previously the
    // whole vault was judged (76 622 subjects on vault-exodev) and every focus
    // node but the candidate thrown away by the filter below; a subject's
    // verdict never depends on another subject's values, so restricting the
    // run to the candidate's subjects yields the same scoped report. The class
    // index (`sh:class` checks of the candidate's references) is still built
    // from every type triple of the vault. The focus-node filter below stays:
    // it is what maps a focus IRI back to the candidate's relPath.
    const focusNodes = new Set<string>();
    for (const t of candidateTriples) {
      if (t.subject instanceof DomainIRI) focusNodes.add(t.subject.value);
    }
    let scope: ShapesValidationScope | undefined;
    const rawReport = await runShapesValidation(
      this.vaultPath,
      allTriples,
      { focusNodes },
      (s) => {
        scope = s;
      },
    );
    const report = applyLegacyExceptionFilter(allTriples, rawReport);
    const scoped = filterReportToStagedFocusNodes(
      report,
      new Set([relPath]),
    );

    const violations: ShaclConformanceViolation[] = [];
    const warnings: ShaclConformanceViolation[] = [];
    for (const v of scoped.violations) {
      const entry: ShaclConformanceViolation = {
        propertyPath: iriToFrontmatterKey(v.propertyPath),
        propertyIri: v.propertyPath,
        constraint: String(v.constraint),
        message: v.message,
        ...(v.actualValue !== undefined ? { actualValue: v.actualValue } : {}),
        ...(v.expectedRange !== undefined
          ? { expectedRange: v.expectedRange }
          : {}),
      };
      if (v.severity === "sh:Violation") {
        violations.push(entry);
      } else {
        warnings.push(entry);
      }
    }

    return { violations, warnings, ...(scope ? { scope } : {}) };
  }
}

/**
 * Term IRI → `<ns>__<Local>` — the frontmatter KEY the caller typed, so a
 * reported violation maps straight back to the offending `--property` flag.
 * Namespace-agnostic on purpose (unlike `uriToKey`, which is limited to the
 * curated `NAMESPACE_PREFIX_MAP` and would return null for any newer
 * namespace). Returns the raw IRI unchanged when it is not a term of any
 * known or derivable namespace.
 *
 * Through core's `Namespace.fromTermIRI` (the inverse of the converter's own
 * prefix table): hyphen-separated prefixes (issue #4350, `ecorp-corpbot__x` →
 * `…/ontology/ecorp-corpbot#x`) AND registered W3C vocabularies (req
 * e750782f-907b-4573-99ce-f9a5e3150418: `skos__exactMatch` →
 * `http://www.w3.org/2004/02/skos/core#exactMatch`) both name their key. The
 * `…/ontology/<ns>#` regex this replaces returned the raw W3C IRI.
 */
function iriToFrontmatterKey(iri: string): string {
  const term = Namespace.fromTermIRI(iri);
  return term ? `${term.namespace.prefix}__${term.localName}` : iri;
}

/**
 * A minimal `IFile` for a path that does not exist on disk yet.
 * `convertNoteFromFrontmatter` reads only `path` / `basename`.
 */
function syntheticFile(relPath: string): IFile {
  const name = basename(relPath);
  return {
    path: relPath,
    basename: basename(relPath, extname(relPath)),
    name,
    parent: null,
  };
}

/**
 * Parse the candidate's frontmatter with the SAME tolerant parser
 * `FileSystemVaultAdapter.getFrontmatter` applies when reading a real file back
 * — the SAME block predicate BY CONSTRUCTION (both import core's
 * `frontmatterBlockBody`) plus `parseYamlFrontmatterTolerant`, so the
 * candidate's triples equal the ones a post-write `convertVault` would emit —
 * with the deliberate exception of the SKIP case: where `convertVault` silently
 * drops an unindexable file, the gate reports it as a violation (see
 * `validateCandidate`). Returns `null` when the content has no frontmatter block
 * (the converter then yields no triples — nothing to validate).
 *
 * ⛔ THE PARITY SENTENCE ABOVE USED TO BE A CLAIM, AND IT WAS FALSE (#4459).
 * It said "byte-identical block regex" while this file kept the pre-#4441
 * LF-only literal and the adapter had moved to `\r?\n`+BOM in #4450. A
 * CRLF-fenced or BOM-led candidate therefore parsed to `null` here — "no
 * frontmatter block … nothing to validate" — while the SAME bytes on disk
 * produce real triples. That is a FALSE NEGATIVE in the permissive direction:
 * the dry-run gate waved through a write whose post-write triples violate
 * SHACL, and nothing surfaced. The sentence is now true BY DERIVATION (one
 * import, one copy) rather than by assertion.
 */
function extractFrontmatter(content: string): Record<string, unknown> | null {
  const body = frontmatterBlockBody(content);
  if (body === null) return null;
  return parseYamlFrontmatterTolerant(body) as Record<string, unknown> | null;
}
