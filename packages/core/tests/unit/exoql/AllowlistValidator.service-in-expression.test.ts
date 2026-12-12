/**
 * ems__Bug ba23f576 — the ExoQL allowlist promises to reject SERVICE, but its
 * walk followed only `patterns` / `where`. sparqljs hangs the group pattern of
 * EXISTS / NOT EXISTS inside an EXPRESSION (`expression.args`), so
 * `FILTER EXISTS { SERVICE <…> { … } }` reached the executor and sent a real
 * HTTP request through run-query.
 *
 * E-axes: every expression position that can host a group pattern is refused.
 * P-axes: queries that only LOOK like SERVICE (variable, prefixed name, string,
 * EXISTS without SERVICE) are still permitted.
 * R-axis: the end-to-end entry point (evaluateWithExoEval — what run-query and
 * NamedQuery use) refuses before execution. The switch EXOCORTEX_SPARQL_SERVICE
 * is set to "off" so that, if the allowlist let the query through, no request
 * leaves the process — the axis then fails on the missing refusal instead.
 */
import {
  evaluateWithExoEval,
  validateExoQLAllowlist,
} from "../../../src/exoql";
import { ExoQLForbiddenKeywordError } from "../../../src/exoql/eval-errors";
import { ExoQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Triple } from "../../../src/domain/models/rdf/Triple";

const SVC = "SERVICE <http://127.0.0.1:9/sparql> { ?x ?y ?z }";

const refusedKeyword = (query: string): string | undefined => {
  const ast = new ExoQLParser().parse(query);
  try {
    validateExoQLAllowlist(ast);
    return undefined;
  } catch (err) {
    if (err instanceof ExoQLForbiddenKeywordError) return err.keyword;
    throw err;
  }
};

describe("validateExoQLAllowlist — SERVICE inside expressions (ems__Bug ba23f576)", () => {
  it.each([
    ["E1 FILTER EXISTS", `SELECT ?s WHERE { ?s ?p ?o FILTER EXISTS { ${SVC} } }`],
    ["E2 FILTER NOT EXISTS", `SELECT ?s WHERE { ?s ?p ?o FILTER NOT EXISTS { ${SVC} } }`],
    ["E3 BIND(EXISTS)", `SELECT ?s ?b WHERE { ?s ?p ?o BIND(EXISTS { ${SVC} } AS ?b) }`],
    ["E4 projection expression", `SELECT ?s (EXISTS { ${SVC} } AS ?b) WHERE { ?s ?p ?o }`],
    ["E5 FILTER EXISTS inside OPTIONAL", `SELECT ?s WHERE { ?s ?p ?o OPTIONAL { ?s ?p ?q FILTER EXISTS { ${SVC} } } }`],
    ["E6 FILTER EXISTS inside a subquery", `SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o FILTER EXISTS { ${SVC} } } } }`],
    ["E7 nested EXISTS", `SELECT ?s WHERE { ?s ?p ?o FILTER EXISTS { ?s ?p ?q FILTER EXISTS { ${SVC} } } }`],
    ["E8 EXISTS inside a boolean expression", `SELECT ?s WHERE { ?s ?p ?o FILTER(true || EXISTS { ${SVC} }) }`],
    ["E9 ASK with FILTER EXISTS", `ASK { ?s ?p ?o FILTER EXISTS { ${SVC} } }`],
    ["E10 ORDER BY EXISTS", `SELECT ?s WHERE { ?s ?p ?o } ORDER BY (EXISTS { ${SVC} })`],
    ["E11 HAVING EXISTS", `SELECT ?s (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?s HAVING (EXISTS { ${SVC} })`],
    ["E12 GROUP BY expression", `SELECT ?g (COUNT(?s) AS ?n) WHERE { ?s ?p ?o } GROUP BY (EXISTS { ${SVC} } AS ?g)`],
    ["E13 aggregate argument", `SELECT (COUNT(EXISTS { ${SVC} }) AS ?n) WHERE { ?s ?p ?o }`],
  ])("%s is refused with SERVICE", (_name, query) => {
    expect(refusedKeyword(query)).toBe("SERVICE");
  });

  it.each([
    ["P1 variable named ?service", "SELECT ?service WHERE { ?service ?p ?o }"],
    ["P2 prefixed name ex:service", "PREFIX ex: <http://example.org/> SELECT ?s WHERE { ?s ex:service ?o }"],
    ["P3 string literal", 'SELECT ?s WHERE { ?s ?p "SERVICE <http://127.0.0.1:9/>" }'],
    ["P4 EXISTS without SERVICE", "SELECT ?s WHERE { ?s ?p ?o FILTER EXISTS { ?s ?p ?q } }"],
    ["P5 BIND(EXISTS) without SERVICE", "SELECT ?s ?b WHERE { ?s ?p ?o BIND(EXISTS { ?s ?p ?q } AS ?b) }"],
  ])("%s is permitted", (_name, query) => {
    expect(refusedKeyword(query)).toBeUndefined();
  });
});

describe("evaluateWithExoEval — SERVICE in FILTER EXISTS is refused before execution", () => {
  const saved = process.env.EXOCORTEX_SPARQL_SERVICE;
  afterEach(() => {
    if (saved === undefined) delete process.env.EXOCORTEX_SPARQL_SERVICE;
    else process.env.EXOCORTEX_SPARQL_SERVICE = saved;
  });

  it("R1 run-query entry point rejects with ExoQLForbiddenKeywordError", async () => {
    process.env.EXOCORTEX_SPARQL_SERVICE = "off";
    const store = new InMemoryTripleStore();
    await store.add(
      new Triple(new IRI("http://example.org/a"), new IRI("http://example.org/p"), new IRI("http://example.org/b")),
    );
    await expect(
      evaluateWithExoEval(`SELECT ?s WHERE { ?s ?p ?o FILTER EXISTS { ${SVC} } }`, { store }),
    ).rejects.toBeInstanceOf(ExoQLForbiddenKeywordError);
  });
});
