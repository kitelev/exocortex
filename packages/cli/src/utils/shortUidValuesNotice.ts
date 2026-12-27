import type { InMemoryTripleStore, SelectQuery, SPARQLQuery } from "@kitelev/exocortex-core";

const UID_IRI = "https://exocortex.my/ontology/exo#Asset_uid";
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTICE = "⚠️ Short UID in VALUES for exo:Asset_uid: a supplied value has no exact UID match, but is a prefix of a complete UID. SPARQL uses exact equality; use exocortex resolve <prefix> --partial to find the complete UID.";

/**
 * Issue #4712, option B: diagnose an exact UID mismatch without changing
 * SPARQL semantics or quoting a query/asset value. Only inspect inline VALUES
 * joined with explicit Asset_uid patterns in conjunctive SELECT groups:
 * do not infer variable scope across UNION, OPTIONAL, MINUS, GRAPH, SERVICE
 * or nested SELECT. A result may still contain rows for other VALUES terms.
 */
export async function shortUidValuesNotice(
  ast: SPARQLQuery,
  store: InMemoryTripleStore,
): Promise<string | null> {
  if (ast.type !== "query" || ast.queryType !== "SELECT") return null;

  const uidVariables = new Set<string>();
  const values: Array<NonNullable<SelectQuery["values"]>> = [];
  function visit(patterns: NonNullable<SelectQuery["where"]>): void {
    for (const pattern of patterns) {
      if (pattern.type === "bgp") {
        for (const { predicate, object } of pattern.triples) {
          if ("termType" in predicate && predicate.termType === "NamedNode"
            && predicate.value === UID_IRI && object.termType === "Variable") {
            uidVariables.add(`?${object.value}`);
          }
        }
      } else if (pattern.type === "values") {
        values.push(pattern.values);
      } else if (pattern.type === "group") {
        visit(pattern.patterns);
      }
    }
  }
  visit(ast.where ?? []);
  if (uidVariables.size === 0 || values.length === 0) return null;

  const candidates = new Set<string>();
  for (const rows of values) {
    for (const row of rows) {
      for (const variable of uidVariables) {
        const term = row[variable];
        if (term?.termType !== "Literal" || term.datatype.value !== XSD_STRING
          || term.language || term.value.length < 4 || term.value.length >= 36
          || !/^[0-9a-f-]+$/i.test(term.value)) continue;
        candidates.add(term.value);
      }
    }
  }
  if (candidates.size === 0) return null;

  // No file walk or new graph load. Query the existing predicate index only
  // when the parsed query contains a candidate. Bounded prefix lengths avoid
  // comparing each candidate against each asset in a large VALUES table.
  const { DomainIRI, DomainLiteral } = await import("@kitelev/exocortex-core");
  const lengths = new Set(Array.from(candidates, (candidate) => candidate.length));
  const lower = new Set(Array.from(candidates, (candidate) => candidate.toLowerCase()));
  const matchedPrefixes = new Set<string>();
  const exactMatches = new Set<string>();
  for (const { object } of await store.match(undefined, new DomainIRI(UID_IRI))) {
    if (!(object instanceof DomainLiteral) || object.language
      || (object.datatype !== undefined && object.datatype.value !== XSD_STRING)) continue;
    const value = object.value;
    if (candidates.has(value)) exactMatches.add(value);
    if (!UUID.test(value)) continue;
    const uid = value.toLowerCase();
    for (const length of lengths) {
      const prefix = uid.slice(0, length);
      if (lower.has(prefix)) matchedPrefixes.add(prefix);
    }
  }

  for (const candidate of candidates) {
    if (!exactMatches.has(candidate) && matchedPrefixes.has(candidate.toLowerCase())) return NOTICE;
  }
  return null;
}

/** Cache entries are shared between single and batch queries; store no name. */
export function shortUidNoticeForEntry(notice: string, entryName: string): string {
  return notice === NOTICE
    ? `⚠️ ${JSON.stringify(entryName)}: ${notice.slice("⚠️ ".length)}`
    : notice;
}
