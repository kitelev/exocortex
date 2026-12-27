/**
 * req 62f84af3 — narrow, explicit fresh-cache demand-read admission.
 * The command passes its own canonical AST, not query text or a second parser.
 */
import { analyzeParsedQuery, ExoQLAlgebraTranslator } from "@kitelev/exocortex-core";
import { CacheManager } from "../cache/CacheManager.js";

function allowed(o: unknown, keys: string[]): boolean {
  return !!o && typeof o === "object" && Object.keys(o).every(k => keys.includes(k));
}
function term(t: unknown, types: string[]): boolean {
  if (!t || typeof t !== "object" || !("termType" in t)) return false;
  const n = t as { termType: string; value?: unknown; datatype?: unknown; language?: unknown; direction?: unknown };
  if (!types.includes(n.termType)) return false;
  // RDFJS wildcard uses prototype properties. All admitted term shapes
  // are explicit; any extension must be reviewed before it joins this set.
  if (n.termType === "Wildcard") return allowed(n, ["termType", "value"]) && n.value === "*";
  if (typeof n.value !== "string") return false;
  if (n.termType === "NamedNode" && n.value.includes("|")) return false;
  if (n.termType === "Literal") {
    return allowed(n, ["termType", "value", "datatype", "language"]) &&
      typeof n.language === "string" && term(n.datatype, ["NamedNode"]);
  }
  return allowed(n, ["termType", "value"]);
}

export function isDemandReadBGP(input: unknown): boolean {
  if (!allowed(input, ["type", "queryType", "variables", "where", "prefixes", "base"])) return false;
  const ast = input as { type?: string; queryType?: string; variables?: unknown[]; where?: unknown[] };
  if (ast.type !== "query" || !["SELECT", "ASK"].includes(ast.queryType ?? "")) return false;
  if (ast.queryType === "SELECT" && (!Array.isArray(ast.variables) || ast.variables.length === 0 ||
      !ast.variables.every(v => term(v, ["Variable", "Wildcard"])))) return false;
  if (!Array.isArray(ast.where) || ast.where.length !== 1) return false;
  const bgp = ast.where[0] as { type?: string; triples?: unknown[] };
  return allowed(bgp, ["type", "triples"]) && bgp.type === "bgp" &&
    Array.isArray(bgp.triples) && bgp.triples.length > 0 &&
    bgp.triples.every(raw => {
      if (!allowed(raw, ["subject", "predicate", "object"])) return false;
      const t = raw as { subject: unknown; predicate: unknown; object: unknown };
      return term(t.subject, ["NamedNode", "Variable"]) && term(t.predicate, ["NamedNode"]) &&
        term(t.object, ["NamedNode", "Variable", "Literal"]);
    });
}

export async function tryDemandRead(
  manager: CacheManager,
  ast: { type: string },
  namespaceStillCurrent: () => boolean,
) {
  if (!isDemandReadBGP(ast)) return null;
  try {
    return await manager.loadFreshPredicateCut(
      context => analyzeParsedQuery(ast, q => new ExoQLAlgebraTranslator().translate(q), context),
      namespaceStillCurrent,
    );
  } catch {
    // An unavailable proof is not a query answer. Ordinary loader retains the
    // existing decoder/manifest and refusal/error behavior.
    return null;
  }
}
