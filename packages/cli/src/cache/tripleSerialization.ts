import { Triple, IRI, Literal, BlankNode } from "@kitelev/exocortex-core";

/**
 * Serializable RDF node representation used by the JSON triple-cache format.
 */
export interface SerializedNode {
  type: "IRI" | "Literal" | "BlankNode";
  value: string;
  datatype?: string;
  language?: string;
}

/**
 * Serializable triple representation used by the JSON triple-cache format.
 */
export interface SerializedTriple {
  subject: SerializedNode;
  predicate: SerializedNode;
  object: SerializedNode;
}

/**
 * Serializes an RDF node to JSON-compatible format.
 *
 * Used by both CacheManager (single-vault cache) and CombinedCacheManager
 * (cross-vault cache, Issue #3281). Keep these helpers in their own module
 * so test mocks of either cache class do not need to re-export them.
 */
export function serializeNode(
  node: Triple["subject"] | Triple["predicate"] | Triple["object"],
): SerializedNode {
  if (node instanceof IRI) {
    return { type: "IRI", value: node.value };
  }

  if (node instanceof Literal) {
    const result: SerializedNode = { type: "Literal", value: node.value };
    if (node.datatype) {
      result.datatype = node.datatype.value;
    }
    if (node.language) {
      result.language = node.language;
    }
    return result;
  }

  if (node instanceof BlankNode) {
    // ⛔ `.id`, NOT `.value` — BlankNode has no `value` member. Reading it gave
    // `undefined`, JSON.stringify then DROPPED the key, and deserialising the
    // record called `new BlankNode(undefined)` → TypeError on `.trim()`. The
    // poisoned record persists in .exocortex/cache/triples.json and breaks the
    // five commands fed by loadOrBuild() until the file is deleted by hand.
    //
    // packages/cli/src is type-checked nowhere (root tsconfig excludes it,
    // esbuild does not check types), so the compiler never saw the missing
    // member. Surfaced by the ratchet in #4074; same class as the collision
    // detector fixed in #4070.
    return { type: "BlankNode", value: node.id };
  }

  // Fallback for QuotedTriple or unknown types
  return { type: "IRI", value: String(node) };
}

/**
 * Deserializes an RDF node from JSON format.
 */
export function deserializeNode(data: SerializedNode): IRI | Literal | BlankNode {
  switch (data.type) {
    case "IRI":
      return new IRI(data.value);
    case "Literal":
      if (data.datatype) {
        return new Literal(data.value, new IRI(data.datatype));
      }
      if (data.language) {
        return new Literal(data.value, undefined, data.language);
      }
      return new Literal(data.value);
    case "BlankNode":
      return new BlankNode(data.value);
    default:
      return new IRI(data.value);
  }
}

/**
 * Demand-read admission guard (req 62f84af3). This is deliberately stricter
 * than the legacy decoder: a noncanonical record takes the ordinary loader,
 * which retains its existing interpretation/error. Do not weaken the decoder
 * or silently skip invalid unrelated records.
 */
export function isCanonicalSerializedTriple(
  t: SerializedTriple,
  isValidIri: (value: string) => boolean = IRI.isValidIRI,
): boolean {
  const valid = (n: SerializedNode, position: "s" | "p" | "o"): boolean => {
    if (!n || typeof n.value !== "string") return false;
    // The existing store key joins subject|predicate|object without escaping.
    // A delimiter in either leading component can collide across predicates:
    // the full store could deduplicate an admitted record against an excluded
    // one. Bound nonliteral objects can become subjects of later BGP joins.
    // Until that separate core issue is fixed, route all such nonliteral
    // terms to the ordinary path. Literal objects alone cannot shift either
    // leading separator (the BGP executor rejects literal subjects).
    if (n.type !== "Literal" && n.value.includes("|")) return false;
    const keys = Object.keys(n);
    if (n.type === "IRI") {
      return keys.length === 2 && n.value === n.value.trim() && isValidIri(n.value);
    }
    if (n.type === "BlankNode") {
      return position !== "p" && keys.length === 2 && n.value.length > 0 && n.value === n.value.trim();
    }
    if (n.type !== "Literal" || position !== "o" || n.value.length === 0) return false;
    if (keys.some(k => !["type", "value", "datatype", "language"].includes(k))) return false;
    if (n.datatype !== undefined && n.language !== undefined) return false;
    if (n.datatype !== undefined &&
        (typeof n.datatype !== "string" || n.datatype.includes("|") || n.datatype !== n.datatype.trim() || !isValidIri(n.datatype))) return false;
    if (n.language !== undefined && (typeof n.language !== "string" || !n.language)) return false;
    return true;
  };
  return !!t && Object.keys(t).length === 3 && valid(t.subject, "s") &&
    valid(t.predicate, "p") && valid(t.object, "o");
}
