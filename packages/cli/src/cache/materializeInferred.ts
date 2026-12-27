import {
  InMemoryTripleStore,
  IRI,
  BlankNode,
  Literal,
  RDFSInferenceEngine,
  NonInheritablePropertyRegistry,
  PropertyCardinalityRegistry,
  PrototypeChainMaterializer,
  type Triple,
} from "@kitelev/exocortex-core";
import { serializeNode } from "./tripleSerialization.js";

/**
 * Result of {@link materializeInferredTriples}.
 */
export interface MaterializeInferredResult {
  /**
   * Triples the inference engines ADDED on top of the explicit set — the
   * store's default-graph content minus every explicit triple (keyed by the
   * serialized `subject|predicate|object` form, i.e. the same identity the
   * persisted cache uses). This is the inferred LAYER the cache stores
   * separately from the per-file explicit triples (#4263).
   */
  inferred: Triple[];
  /**
   * `RDFSInferenceEngine.materialize` + `PrototypeChainMaterializer.materialize`
   * counts, summed — what `index` has always reported as "Materialized N
   * inferred triples".
   */
  inferredCount: number;
}

/**
 * Serialized identity of a triple — the same form the JSON cache persists, so
 * the explicit/inferred split survives a save → load round-trip unchanged.
 */
export function tripleKey(triple: Triple): string {
  const s = serializeNode(triple.subject);
  const p = serializeNode(triple.predicate);
  const o = serializeNode(triple.object);
  return `${s.type}:${s.value}|${p.type}:${p.value}|${o.type}:${o.value}|${o.datatype ?? ""}|${o.language ?? ""}`;
}

/** The exact fuzzy predicate families read by the current inference engines
 * and prototype registries. Their discovery uses first matching predicate in
 * store insertion order, so do not canonicalize or sort these records. */
const INFERENCE_FAMILIES = [
  "Class_superClass",
  "Instance_class",
  "Asset_prototype",
  "Property_cardinality",
  "Asset_label",
] as const;

/** Current store keys join node keys with an unescaped delimiter. Refuse
 * nonliteral delimiter-bearing nodes (including object IRIs that may become
 * subjects later) rather than expose cross-predicate key collisions. Runtime
 * node types outside this proven subset use the ordinary full pipeline. */
function safeInferenceNode(node: unknown): boolean {
  if (node instanceof IRI) return !node.value.includes("|");
  if (node instanceof BlankNode) return !node.id.includes("|");
  if (node instanceof Literal) return !node.datatype?.value.includes("|");
  return false;
}

/** Conservative working-set projection for req 6d261893. RDFS and both
 * prototype registries query the five predicate families; prototype inheritance
 * additionally reads all outgoing properties of each linked IRI instance and
 * prototype, including transitive endpoints. Retain their full records.
 * If a predicate overlaps families, RDFS could create a new prototype edge
 * with an endpoint outside this initial closure; refuse the cut completely.
 * No change to the explicit list, relative order, or underlying engines.
 */
function projectInferenceInput(explicit: Triple[]): Triple[] {
  const endpoints = new Set<string>();
  for (const t of explicit) {
    if (
      !(t.subject instanceof IRI || t.subject instanceof BlankNode) ||
      !(t.predicate instanceof IRI) ||
      !safeInferenceNode(t.subject) ||
      !safeInferenceNode(t.predicate) ||
      !safeInferenceNode(t.object)
    ) return explicit;
    let families = 0;
    for (const family of INFERENCE_FAMILIES) {
      if (t.predicate.value.includes(family) && ++families > 1) return explicit;
    }
    if (
      t.predicate.value.includes("Asset_prototype") &&
      t.subject instanceof IRI && t.object instanceof IRI
    ) {
      endpoints.add(t.subject.value);
      endpoints.add(t.object.value);
    }
  }
  const include = (t: Triple) =>
    INFERENCE_FAMILIES.some(family => t.predicate.value.includes(family)) ||
    (t.subject instanceof IRI && endpoints.has(t.subject.value));
  // Do not allocate a dense projected array. Exactly 75% is admitted.
  let count = 0;
  for (const t of explicit) {
    if (include(t) && ++count * 4 > explicit.length * 3) return explicit;
  }
  return explicit.filter(include);
}

/** Preserve the legacy serialized identity filter without allocating one key
 * per explicit record for sparse inference. The indexed store retains its
 * original Triple references: exclude those first, then compare every new
 * candidate against the ENTIRE explicit list's structural keys (including
 * duplicate and legacy serialization collisions). Keep store order. */
function extractSparseInferred(
  explicit: Triple[], input: Triple[], all: Triple[],
): Triple[] {
  const inputReferences = new Set(input);
  const candidates = all.filter(t => !inputReferences.has(t));
  const candidateKeys = new Set(candidates.map(tripleKey));
  for (const t of explicit) {
    if (candidateKeys.size === 0) break;
    candidateKeys.delete(tripleKey(t));
  }
  return candidates.filter(t => candidateKeys.has(tripleKey(t)));
}

/**
 * Run the SAME inference pipeline `exocortex index` runs (RDFS `Instance_class`
 * ancestor closure, then prototype-chain inheritance) over an explicit triple
 * set and return only what the engines added.
 *
 * #4263: the persistent triple cache keeps the inferred layer in its own
 * bucket (it is derived from the WHOLE explicit set and belongs to no single
 * file), and a delta refresh re-runs this function over the merged explicit
 * triples so the layer is neither left stale nor silently dropped. `index`
 * and `CacheManager` share this one implementation so the two paths cannot
 * drift (see `tripleSerialization.ts` for the same argument applied to the
 * serializers).
 */
export async function materializeInferredTriples(
  explicit: Triple[],
): Promise<MaterializeInferredResult> {
  const input = projectInferenceInput(explicit);
  const tripleStore = new InMemoryTripleStore();
  await tripleStore.addAll(input);

  const engine = new RDFSInferenceEngine();
  let inferredCount = await engine.materialize(tripleStore);

  // Prototype chain materialization (after RDFS inference)
  const registry = new NonInheritablePropertyRegistry();
  await registry.initialize(tripleStore);
  const cardinalityRegistry = new PropertyCardinalityRegistry();
  await cardinalityRegistry.initialize(tripleStore);
  const protoMaterializer = new PrototypeChainMaterializer(
    registry,
    cardinalityRegistry,
  );
  inferredCount += await protoMaterializer.materialize(tripleStore);

  if (inferredCount <= 0) {
    return { inferred: [], inferredCount: 0 };
  }

  // Avoid a candidate-key set larger than the previous explicit-key approach.
  // Dense input/unknown nodes (input === explicit) retain the complete old
  // pipeline. Dense output uses the old structural filter on the proven cut.
  if (input !== explicit && inferredCount * 4 <= explicit.length) {
    return {
      inferred: extractSparseInferred(explicit, input, await tripleStore.match()),
      inferredCount,
    };
  }

  const explicitKeys = new Set<string>();
  for (const t of explicit) {
    explicitKeys.add(tripleKey(t));
  }
  const all = await tripleStore.match();
  const inferred: Triple[] = [];
  for (const t of all) {
    if (!explicitKeys.has(tripleKey(t))) {
      inferred.push(t);
    }
  }
  return { inferred, inferredCount };
}
