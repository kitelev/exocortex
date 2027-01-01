import { IRI as DomainIRI } from "../domain/models/rdf/IRI";
import { Literal as DomainLiteral } from "../domain/models/rdf/Literal";
import { Namespace } from "../domain/models/rdf/Namespace";
import type { Triple as DomainTriple } from "../domain/models/rdf/Triple";
import type { ITripleStore } from "../interfaces/ITripleStore";
import { ShapeLoader } from "./ShapeLoader";
import {
  type ClassHierarchy,
  ShapeRegistry,
  type ValidationReport,
  validate,
} from "./ShaclLiteValidator";

const PREFIX_RE = new RegExp(`^${Namespace.PREFIX_PATTERN_SOURCE}$`);
const RDF_TYPE_IRI = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/**
 * Known Exocortex namespace prefixes used in frontmatter property keys.
 * Maps the double-underscore prefix to the ontology namespace URI.
 */
export const NAMESPACE_PREFIX_MAP: ReadonlyMap<string, string> = new Map([
  ["exo__", "https://exocortex.my/ontology/exo#"],
  ["ems__", "https://exocortex.my/ontology/ems#"],
  ["exocmd__", "https://exocortex.my/ontology/exocmd#"],
  ["ims__", "https://exocortex.my/ontology/ims#"],
  // RFC 78c2b7d0 C4 — read-side query ontology (exoql__Query) + its C4
  // refinement (query__NamedQuery). Without these, TripleClassHierarchy's
  // labelToOntologyIRI returns null for query__/exoql__ class labels, so the
  // ontology-URI subClassOf edges (query#NamedQuery → exoql#Query → exo#Asset)
  // are never built — making `sh:class exo__Asset` range checks on a
  // `targetValueQuery → query__NamedQuery` reference (C5 «Archive Ontologically»)
  // a false violation even though NamedQuery IS-A exo__Asset via that chain.
  // NoteToRDFConverter already derives these IRIs dynamically (Namespace.fromPropertyKey);
  // this keeps the validator's curated prefix registry in sync.
  ["exoql__", "https://exocortex.my/ontology/exoql#"],
  ["query__", "https://exocortex.my/ontology/query#"],
  ["ztlk__", "https://exocortex.my/ontology/ztlk#"],
  ["ptms__", "https://exocortex.my/ontology/ptms#"],
  ["lit__", "https://exocortex.my/ontology/lit#"],
  ["inbox__", "https://exocortex.my/ontology/inbox#"],
  ["place__", "https://exocortex.my/ontology/place#"],
  ["pn__", "https://exocortex.my/ontology/pn#"],
  ["period__", "https://exocortex.my/ontology/period#"],
  // External W3C vocabularies — canonical bases, matching core's
  // Namespace.KNOWN_NAMESPACES (req aceaa2cc-15b6-4e1c-bf63-72c7c209de51).
  // `xsd__`/`sh__` were absent while rdf/rdfs/owl were already canonical here;
  // once core emits all five canonically, a missing entry means this map builds
  // subClassOf edges under a DIFFERENT IRI than the converter emits, so
  // isSubClassOf returns false → false `sh:class` violations (the `person__`
  // incident documented at labelToOntologyIRI below).
  ["rdf__", "http://www.w3.org/1999/02/22-rdf-syntax-ns#"],
  ["rdfs__", "http://www.w3.org/2000/01/rdf-schema#"],
  ["owl__", "http://www.w3.org/2002/07/owl#"],
  ["xsd__", "http://www.w3.org/2001/XMLSchema#"],
  ["sh__", "http://www.w3.org/ns/shacl#"],
  // req e750782f-907b-4573-99ce-f9a5e3150418: core registers skos canonically,
  // so the skos__Concept subClassOf edge must be built under the same W3C IRI —
  // otherwise every SKOS mapping whose range is skos__Concept is a false sh:class.
  ["skos__", "http://www.w3.org/2004/02/skos/core#"],
]);

const RDFS_SUBCLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
const EXO_CLASS_SUPER_CLASS = "https://exocortex.my/ontology/exo#Class_superClass";
const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";

/**
 * Converts a frontmatter label string (e.g. "ims__Concept") to its ontology URI
 * (e.g. "https://exocortex.my/ontology/ims#Concept").
 *
 * Resolution is namespace-agnostic (Issue #3512): the curated NAMESPACE_PREFIX_MAP
 * is consulted first (it carries the non-exocortex.my namespaces — rdf/rdfs/owl —
 * whose URIs do NOT follow the standard ontology pattern), then ANY well-formed
 * lowercase-leading prefix falls back to the canonical
 * `https://exocortex.my/ontology/<prefix>#<Local>` form. This mirrors
 * Namespace.forPrefix / NoteToRDFConverter, which already derive ad-hoc namespaces
 * for unlisted prefixes.
 *
 * Returns null if the label is not a well-formed `<prefix>__<Local>` token.
 */
export function labelToOntologyIRI(label: string): string | null {
  const dunderIdx = label.indexOf("__");
  if (dunderIdx === -1) return null;
  const prefixWithDunder = label.slice(0, dunderIdx + 2); // e.g. "ims__"
  const prefix = label.slice(0, dunderIdx); // e.g. "ims"
  const local = label.slice(dunderIdx + 2); // e.g. "Concept"
  if (!local) return null;

  // 1. Curated map first — preserves the non-standard namespaces (rdf/rdfs/owl)
  //    and the canonical exocortex prefixes verbatim.
  const ns = NAMESPACE_PREFIX_MAP.get(prefixWithDunder);
  if (ns) return ns + local;

  // 2. Namespace-agnostic fallback (Issue #3512): derive the canonical ontology
  //    IRI for any well-formed lowercase prefix not in the curated map. Without
  //    this, ontology-URI subClassOf edges for classes in namespaces like
  //    `person__` were never materialised in TripleClassHierarchy, so
  //    isSubClassOf("person#Person", "ems#Agent") returned false — a false
  //    sh:class violation even though person__Person IS-A ems__Agent via
  //    exo__Class_superClass. (The legacy `ims__Person` bridged only because
  //    `ims__` happened to be in the curated map; the only difference between the
  //    two classes is the prefix.) Prefix shape mirrors Namespace.forPrefix; the
  //    local-name guard mirrors NoteToRDFConverter.expandClassValue (which rejects
  //    `[\s()]` local names) so the derived IRI always matches the converter's
  //    emitted rdf:type — never an inert, unmatchable hierarchy entry.
  //    Issue #4350: a hyphenated prefix (`ecorp-corpbot__LessonLearned`) is emitted
  //    as a symbolic class IRI too, so its subClassOf edge must be derived here
  //    as well — or every instance of that class trips a false sh:class.
  if (PREFIX_RE.test(prefix) && !/[\s()]/.test(local)) {
    return `https://exocortex.my/ontology/${prefix}#${local}`;
  }
  return null;
}

/**
 * Tries to extract an ontology URI from a file IRI by examining the filename.
 * File IRIs for label-named class files look like:
 *   obsidian://vault/03%20Knowledge/exo/exo__Asset.md
 * The filename stem "exo__Asset" can be converted to "https://exocortex.my/ontology/exo#Asset".
 * Returns null for UUID-named files or unrecognised prefixes.
 */
function fileIriToOntologyURIFromFilename(fileIri: string): string | null {
  const decodedIri = decodeURIComponent(fileIri);
  const lastSlash = decodedIri.lastIndexOf("/");
  if (lastSlash === -1) return null;
  const filename = decodedIri.slice(lastSlash + 1);
  const stem = filename.endsWith(".md") ? filename.slice(0, -3) : filename;
  return labelToOntologyIRI(stem);
}

type AlgebraIRI = { type: "iri"; value: string };
type AlgebraLiteral = { type: "literal"; value: string; datatype?: string; language?: string };
type AlgebraBlank = { type: "blank"; value: string };
type AlgebraNode = AlgebraIRI | AlgebraLiteral | AlgebraBlank;

interface AlgebraStyleTriple {
  subject: AlgebraNode;
  predicate: AlgebraNode;
  object: AlgebraNode;
}

/**
 * Converts domain Triple[] (class-based) to algebra-compatible Triple[] (interface-based).
 * Required because ShaclLiteValidator.validate() expects algebra Triple types.
 */
export function domainToAlgebraTriples(triples: DomainTriple[]): AlgebraStyleTriple[] {
  const mapNode = (node: unknown): AlgebraNode | null => {
    if (node instanceof DomainIRI) return { type: "iri", value: node.value };
    if (node instanceof DomainLiteral) {
      const lit: AlgebraLiteral = { type: "literal", value: node.value };
      if (node.datatype) lit.datatype = node.datatype.value;
      if (node.language) lit.language = node.language;
      return lit;
    }
    return null;
  };

  const result: AlgebraStyleTriple[] = [];
  for (const t of triples) {
    const s = mapNode(t.subject);
    const p = mapNode(t.predicate);
    const o = mapNode(t.object);
    if (s && p && o) result.push({ subject: s, predicate: p, object: o });
  }
  return result;
}

/**
 * Builds a ClassHierarchy by extracting rdfs:subClassOf triples.
 *
 * The hierarchy is built in two IRI spaces simultaneously:
 *   1. File IRIs  — from rdfs:subClassOf triples as emitted by NoteToRDFConverter
 *   2. Ontology URIs — derived via rdfs:label + NAMESPACE_PREFIX_MAP
 *
 * This dual mapping is necessary because exo__Instance_class values are converted
 * to ontology URIs (e.g. "ims#Concept") while rdfs:subClassOf triples use file IRIs.
 * Without the dual mapping, isSubClassOf("ims#Concept", "exo#Asset") always returns false.
 */
export class TripleClassHierarchy implements ClassHierarchy {
  private readonly subClassMap: Map<string, Set<string>> = new Map();

  /**
   * Memo for {@link isSubClassOf}, keyed child -> parent -> verdict (#4369).
   *
   * NESTED maps rather than one composite key: a `child + SEP + parent` key needs a separator
   * that cannot occur in an IRI, and picking one is a footgun with no upside here.
   *
   * Sound BY CONSTRUCTION, not by convention: `subClassMap` is `private readonly` and every write
   * to it lives in the constructor (Passes 2a/2b/3); the two methods that read it afterwards
   * (`collectAncestors`, `walkIsSubClassOf`) never mutate. There is no mutator, so there is
   * nothing that could invalidate an entry. `runShapesValidation` builds a fresh instance per
   * invocation, so the memo does not outlive the map it caches either.
   */
  private readonly subClassMemo = new Map<string, Map<string, boolean>>();

  constructor(triples: DomainTriple[]) {
    // Pass 1: build fileIRI → ontologyURI map.
    // Primary source: rdfs:label triples (e.g. from UUID-named class files with exo__Asset_label).
    // Fallback: filename stem (e.g. "exo__Asset.md" → exo#Asset for label-named class files).
    const fileIriToOntologyUri = new Map<string, string>();

    // Collect file IRIs that appear in rdfs:subClassOf or exo:Class_superClass triples
    // (candidates for class files that need their ontologyURI resolved)
    const classFileIris = new Set<string>();
    const isSubClassPredicate = (iri: string) =>
      iri === RDFS_SUBCLASS_OF || iri === EXO_CLASS_SUPER_CLASS;
    for (const t of triples) {
      if (
        t.predicate instanceof DomainIRI &&
        isSubClassPredicate(t.predicate.value) &&
        t.subject instanceof DomainIRI &&
        t.object instanceof DomainIRI
      ) {
        classFileIris.add(t.subject.value);
        classFileIris.add(t.object.value);
      }
    }

    // Populate from rdfs:label triples first (preferred — explicit label)
    for (const t of triples) {
      if (
        t.predicate instanceof DomainIRI &&
        t.predicate.value === RDFS_LABEL &&
        t.subject instanceof DomainIRI &&
        t.object instanceof DomainLiteral
      ) {
        const ontologyUri = labelToOntologyIRI(t.object.value);
        if (ontologyUri) {
          fileIriToOntologyUri.set(t.subject.value, ontologyUri);
        }
      }
    }

    // Fallback: derive from filename for class-file IRIs not covered by rdfs:label
    for (const fileIri of classFileIris) {
      if (!fileIriToOntologyUri.has(fileIri)) {
        const ontologyUri = fileIriToOntologyURIFromFilename(fileIri);
        if (ontologyUri) {
          fileIriToOntologyUri.set(fileIri, ontologyUri);
        }
      }
    }

    // Pass 2a: add identity entries so that fileIri is-a ontologyUri.
    // Example: <dda12c48-file-IRI> rdfs:label "ims__Concept"
    // → isSubClassOf("dda12c48-file-IRI", "ims#Concept") must return true.
    // This handles the case where exo__Instance_class stores a UUID wikilink
    // (resolves to file IRI) but the range check uses the ontology URI.
    for (const [fileIri, ontUri] of fileIriToOntologyUri) {
      const selfSet = this.subClassMap.get(fileIri) ?? new Set<string>();
      selfSet.add(ontUri);
      this.subClassMap.set(fileIri, selfSet);
    }

    // Pass 2b: build subClassMap for both file IRIs and ontology URIs.
    // Processes both rdfs:subClassOf and exo:Class_superClass (the Exocortex-native
    // superclass declaration predicate). Without exo:Class_superClass support, classes
    // declared via exo__Class_superClass (e.g. ims#Concept → exo#Asset) are invisible
    // to the hierarchy, causing false sh:class violations on properties like exo:Asset_relates.
    for (const t of triples) {
      if (
        t.predicate instanceof DomainIRI &&
        isSubClassPredicate(t.predicate.value) &&
        t.subject instanceof DomainIRI &&
        t.object instanceof DomainIRI
      ) {
        const childFileIri = t.subject.value;
        const parentFileIri = t.object.value;

        // File IRI hierarchy entry (original behaviour)
        const fileSet = this.subClassMap.get(childFileIri) ?? new Set<string>();
        fileSet.add(parentFileIri);
        this.subClassMap.set(childFileIri, fileSet);

        // Ontology URI hierarchy entry (enables isSubClassOf for ontology URIs).
        // The parent object may already be an ontology URI (when [[exo__Asset]] wikilink
        // resolves to a class-named file and NoteToRDFConverter emits the namespace IRI
        // directly). In that case, use it as-is; otherwise look it up via fileIriToOntologyUri
        // or fall back to the filename-derived mapping.
        const childOntUri = fileIriToOntologyUri.get(childFileIri);
        const parentOntUri = parentFileIri.startsWith("obsidian://")
          ? fileIriToOntologyUri.get(parentFileIri)
          : parentFileIri; // already an ontology URI
        if (childOntUri && parentOntUri) {
          const ontSet = this.subClassMap.get(childOntUri) ?? new Set<string>();
          ontSet.add(parentOntUri);
          this.subClassMap.set(childOntUri, ontSet);
        }
      }
    }

    // Pass 3: Single-level metaclass propagation (Issue #3247).
    //
    // Rule (one level only): ∀C: if `<C> rdf:type <Mc>` AND `<Mc> rdfs:subClassOf <Super>`
    //                              (directly or transitively, as already in subClassMap),
    //                              then `<C> rdfs:subClassOf <Super>` (inferred).
    //
    // Specifically: any class file typed as exo:Class (the meta-class for classes)
    // inherits exo:Class's own superClass declarations. Without this pass, class
    // files that fail to declare `exo__Class_superClass: [[exo__Asset]]` produce
    // false sh:class violations for every instance, even though the chain is
    // logically derivable from the metaclass declaration alone.
    //
    // Scope note: this is single-level OWL Full punning, NOT a fixpoint loop.
    // It propagates ONE step from Mc → C using `subClassMap` as populated by
    // Pass 2b. Multi-level meta chains (Mc2 rdf:type Mc1, Mc1 subClassOf X,
    // C rdf:type Mc2 → expect C subClassOf X) are order-dependent and may miss
    // the propagation. Sufficient for the current vault shape (only `exo:Class`
    // serves as a meta-class). If multi-level meta is introduced in future,
    // wrap this pass in a do/while loop until `subClassMap.size` stabilises.
    //
    // Naming: variables are named generically (childIri / metaclassIri) because
    // rdf:type triples carry EITHER file IRIs OR ontology URIs depending on the
    // emission path in NoteToRDFConverter:
    //   - main path (valueToClassURI): object is ontology URI for labeled
    //     classes, file IRI for label-less (Issue #3242 fall-back).
    //   - enum-instance path: both subject and object are ontology URIs.
    // The dual indexing (file IRI scope + ontology URI scope) handles both
    // uniformly through subClassMap.
    //
    // Instance pollution caveat: this pass fires for ALL rdf:type triples,
    // including instance-level ones (e.g. `<task> rdf:type ems:Task`). The
    // resulting `<task> subClassMap += {ems:Effort, exo:Asset}` is semantically
    // incorrect (an instance is a *member*, not a *subclass*), but currently
    // INERT because `ShaclLiteValidator.isSubClassOf(...)` only ever calls with
    // class IRIs in the `child` position (sourced from `subjectClasses` map
    // built from rdf:type objects). Future callers must NOT rely on subClassMap
    // for class-vs-instance discrimination.
    //
    // Cost: empirically vault-2025 emits ~12-15K rdf:type triples (one per
    // exo__Instance_class value + enum paths). With chain depth ≤4 and
    // dual-index ops O(1), total ~50-100K Set operations — sub-second.
    const typeTriples = triples.filter(
      (t) =>
        t.predicate instanceof DomainIRI &&
        t.predicate.value === RDF_TYPE_IRI &&
        t.subject instanceof DomainIRI &&
        t.object instanceof DomainIRI,
    );
    for (const t of typeTriples) {
      const childIri = (t.subject as DomainIRI).value;
      const metaclassIri = (t.object as DomainIRI).value;

      // Collect all supers of the metaclass (transitive BFS over current subClassMap)
      const metaSupers = this.collectAncestors(metaclassIri);

      // Primary IRI scope: child inherits each meta-super (skip self-loops)
      for (const sup of metaSupers) {
        if (childIri === sup) continue;
        const set = this.subClassMap.get(childIri) ?? new Set<string>();
        set.add(sup);
        this.subClassMap.set(childIri, set);
      }

      // Ontology URI scope: if both child and the meta-supers resolve to
      // ontology URIs, propagate them as well. This keeps the dual-index
      // behaviour from Pass 2b consistent — `isSubClassOf` callers may use
      // either IRI form.
      const childOntUri = fileIriToOntologyUri.get(childIri);
      if (!childOntUri) continue;
      // Ontology-URI supers may be either ontology URIs (when meta-super was
      // already an ontology URI parent) or file IRIs that we can resolve back
      // to ontology URIs.
      for (const sup of metaSupers) {
        const supOntUri = sup.startsWith("obsidian://")
          ? fileIriToOntologyUri.get(sup)
          : sup;
        if (!supOntUri || childOntUri === supOntUri) continue;
        const set = this.subClassMap.get(childOntUri) ?? new Set<string>();
        set.add(supOntUri);
        this.subClassMap.set(childOntUri, set);
      }
    }
  }

  /**
   * Collect all ancestors of `iri` reachable through the existing subClassMap.
   * Cycle-safe via visited set. Used by metaclass inference (Pass 3) to find the
   * transitive superclass chain of a metaclass before propagating to instances.
   */
  private collectAncestors(iri: string): Set<string> {
    const result = new Set<string>();
    const visited = new Set<string>();
    const queue: string[] = [iri];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      if (visited.has(current)) continue;
      visited.add(current);
      const supers = this.subClassMap.get(current);
      if (!supers) continue;
      for (const s of supers) {
        if (s === iri) continue; // skip ancestors equal to the starting node
        result.add(s);
        if (!visited.has(s)) queue.push(s);
      }
    }
    return result;
  }

  /**
   * Transitive subclass test over {@link subClassMap}, memoised per (child, parent).
   *
   * ⛔ The NEGATIVE verdict is cached too, and that is the point rather than a nicety: a `false`
   * is the EXHAUSTIVE walk — it visited every reachable superclass and found nothing — so a memo
   * that only stored hits would leave the expensive case uncached.
   *
   * Measured 2026-09-26 on vault-my (`create --dry-run --validate --use-cache`, warm cache):
   * SHACL asks this 14 220 679 times for a single create — once per (subject × shape) for the
   * domain test plus once per (value × range class). 99.72 % of those calls repeat a pair
   * already answered, so without the memo the walk runs 425 424 309 BFS steps where 1 229 733
   * suffice.
   *
   * ⛤ RE-DERIVING those four numbers — they are a snapshot of one corpus on one day, and nothing
   * in the build keeps them honest. THREE counters and TWO runs; two counters and one run reach
   * only half of them, which is why the split is spelled out rather than left to the reader:
   *
   *   counters — `calls++` at the top of this method; `hits++` inside the `memoised !== undefined`
   *   branch; `steps++` inside the `while` of {@link walkIsSubClassOf}. Print all three from a
   *   `process.on("exit")` guarded by an env flag, `npm run build -w @kitelev/exocortex-cli`.
   *
   *   run 1, memo intact  → `calls` = 14 220 679, `hits / calls` = 99.72 %, `steps` = 1 229 733.
   *   run 2, memo bypassed → `steps` = 425 424 309. Bypass it with the splice the shipped mutant
   *   `M1_memo_never_hits` already carries (`triple-class-hierarchy-memo-4369.spec.json`): the
   *   lookup key gets a suffix that can never match, so every call falls through to the walk.
   *   ⛔ The without-memo figure is NOT obtainable from run 1 — `walkIsSubClassOf` only executes
   *   on a miss, so its counter there measures the memo, not its absence.
   *
   * The `subjects=19472 shapes=533` pair quoted in the issue is a separate print around
   * `registry.getAllShapes()` in `ShaclLiteValidator`; it explains where most of `calls` comes
   * from (19 472 × 533 ≈ 10.4 M of the 14.2 M, the rest being the `sh:class` range check) and is
   * not needed to reproduce the four numbers above.
   *
   * ⚠ A re-run will not match to the digit, and that is the corpus moving rather than the recipe
   * failing: replayed the same day it drifted 0.007 % on `calls` (14 219 637) and 0.009 % on the
   * without-memo steps (425 385 464), while `steps` with the memo and the 99.72 % rate reproduced
   * exactly. Treat the four figures as a snapshot of vault-my on 2026-09-26, not as constants.
   *
   * The instrumentation is deliberately NOT shipped: it would cost a branch on the hottest path
   * in the validator to answer a question nobody asks at runtime. The recipe above was verified by
   * executing it — both runs, all four numbers — rather than reasoned about.
   */
  isSubClassOf(child: string, parent: string): boolean {
    let byParent = this.subClassMemo.get(child);
    if (byParent) {
      const memoised = byParent.get(parent);
      // `undefined` = never asked; `false` = asked and genuinely not a subclass. Distinguishing
      // them is what keeps the exhaustive-walk case out of the recomputation path.
      if (memoised !== undefined) return memoised;
    } else {
      byParent = new Map();
      this.subClassMemo.set(child, byParent);
    }

    const verdict = this.walkIsSubClassOf(child, parent);
    byParent.set(parent, verdict);
    return verdict;
  }

  /** The un-memoised walk. Split out so the memo wraps it rather than being tangled into it. */
  private walkIsSubClassOf(child: string, parent: string): boolean {
    const visited = new Set<string>();
    const queue: string[] = [child];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      if (current === parent) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      const superClasses = this.subClassMap.get(current);
      if (superClasses) {
        for (const sc of superClasses) queue.push(sc);
      }
    }
    return false;
  }
}

/** Validate the live store on save. Rebuild the hierarchy on each invocation
 * so a removed bridge cannot survive in the previous snapshot's memo.
 * An empty shape registry preserves the plugin's no-op behaviour.
 */
export async function validateShaclStore(
  store: ITripleStore,
): Promise<ValidationReport | undefined> {
  const shapes = await ShapeLoader.loadFromRDFGraph(store);
  if (shapes.size === 0) return undefined;

  const triples = await store.match();
  return validate(
    domainToAlgebraTriples(triples),
    new ShapeRegistry(shapes.getAll()),
    new TripleClassHierarchy(triples),
  );
}
