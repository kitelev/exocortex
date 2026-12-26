import { SPARQLParser } from "../../../src/infrastructure/sparql/SPARQLParser";
import { AlgebraTranslator } from "../../../src/infrastructure/sparql/algebra/AlgebraTranslator";
import { QueryExecutor } from "../../../src/infrastructure/sparql/executors/QueryExecutor";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { formatAggregateSkipNotice, aggregateSkipNoticeForEntry } from "../../../src/infrastructure/sparql/executors/aggregateSkipNotice";
import { evaluateWithExoEval } from "../../../src/exoql/evaluateWithExoEval";

const EX = "http://example.org/";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const XSD_INTEGER = new IRI(`${XSD}integer`);
const XSD_DATETIME = new IRI(`${XSD}dateTime`);

type Value = string | number | Literal | undefined;
const term = (t: unknown) => t as { value: string; datatype?: { value: string } };

/**
 * req a38c0b2f (founder decision 26.12.2026): SUM / AVG skip a value that is not a number
 * and a solution whose argument fails, compute over the rest, and COUNT what they skipped,
 * so the CLI can name it. A plain variable argument that is unbound is absent, not skipped.
 *
 * Axes (first token of each title — the mutant driver keys on it):
 *   K1  «12кг» is not 12: SUM 12, AVG 6, one value skipped by each aggregate.
 *   K2  a failing argument (text + 0) skips its solution and is counted.
 *   K3  an unbound variable argument is absent: no skip recorded.
 *   K4  0x / 0b / 0o texts are not numbers (Number() reads them as 31, 1, 7).
 *   K21 nor are their upper-case forms 0X / 0B / 0O.
 *   K5  every kind of non-number is counted: "", "true", a dateTime, "NaN", "12,5", JS NaN.
 *   K6  infinite values stay skipped (the old rule) and are counted too.
 *   K7  counts add up over the groups of GROUP BY.
 *   K8  an aggregate inside an expression is named without « AS ?var ».
 *   K9  nothing skipped: no record, no notice — and numbers written as text still sum.
 *   K10 the notice: its exact form, one count per aggregate (no total).
 *   K11 two subqueries binding the same name keep their own counts.
 *   K12 evaluateWithExoEval carries the record with the rows, and leaves it out when empty.
 *   K13 the record is per query: a second executor starts from zero.
 *   K17 an uncorrelated subquery run once per outer row (EXISTS) is counted once.
 *   K18 the record lists SUM / AVG in SELECT order, whichever skips first.
 *   K19 one executor, two queries: the record is the last query's.
 *   K20 HAVING / ORDER BY repeating a SELECT aggregate: one record, under its SELECT name.
 *   K22 a stored notice gets the entry name when a batch prints it; other lines stay as they are.
 *   K23 equal skipped values from different rows are each counted.
 *   K24 a subquery joined per outer row counts each row's run.
 *   K25 the same aggregate text under two SELECT names is two entries.
 *   K26 an ASK on the same executor starts a new record.
 *   K16 a cast argument (xsd:decimal(STR(?v))) yields a term: unwrapped, summed, not skipped.
 *   K15 the batch form of the notice leads with the entry name.
 *   K14 DISTINCT counts a repeated non-number once, and the argument is named «DISTINCT ?v».
 */
describe("SUM / AVG skip what is not a number and count it (req a38c0b2f)", () => {
  let store: InMemoryTripleStore;
  let executor: QueryExecutor;

  const seed = async (rows: Array<Record<string, Value>>) => {
    store = new InMemoryTripleStore();
    executor = new QueryExecutor(store);
    let i = 0;
    for (const row of rows) {
      const s = new IRI(`${EX}s${i++}`);
      await store.addAll([new Triple(s, new IRI(`${EX}row`), new Literal("x"))]);
      for (const [p, v] of Object.entries(row)) {
        if (v === undefined) continue;
        const o = v instanceof Literal ? v : typeof v === "number" ? new Literal(String(v), XSD_INTEGER) : new Literal(v);
        await store.addAll([new Triple(s, new IRI(`${EX}${p}`), o)]);
      }
    }
  };
  const run = async (select: string, where = "?s ex:row ?x . OPTIONAL { ?s ex:v ?v }", tail = "") => {
    const q = new AlgebraTranslator().translate(
      new SPARQLParser().parse(`PREFIX ex: <${EX}> PREFIX xsd: <${XSD}> SELECT ${select} WHERE { ${where} } ${tail}`),
    );
    return executor.executeAll(q);
  };
  const one = async (fn: string) => term((await run(`(${fn} AS ?r)`))[0].get("r"));
  const skipped = () => executor.aggregateSkips().map((s) => [s.aggregation, s.variable, s.argument, s.skipped]);

  it("K1 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 a text with a number at its start is not a number", async () => {
    await seed([{ v: 5 }, { v: "12кг" }, { v: "7" }]);
    const [row] = await run("(SUM(?v) AS ?s) (AVG(?v) AS ?a)");
    expect(Number(term(row.get("s")).value)).toBe(12);
    expect(Number(term(row.get("a")).value)).toBe(6);
    expect(skipped()).toEqual([
      ["sum", "s", "?v", 1],
      ["avg", "a", "?v", 1],
    ]);
  });

  it("K2 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 a failing argument skips its solution and is counted", async () => {
    await seed([{ v: "Asset A" }, { v: 7 }]);
    expect(Number((await one("SUM(?v + 0)")).value)).toBe(7);
    expect(skipped()).toEqual([["sum", "r", "expression", 1]]);
  });

  it("K3 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 an unbound variable argument is absent, not skipped", async () => {
    await seed([{ v: 3 }, {}]);
    expect(Number((await one("SUM(?v)")).value)).toBe(3);
    expect(skipped()).toEqual([]);
  });

  it("K4 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 0x / 0b / 0o texts are not numbers", async () => {
    await seed([{ v: "0x1f" }, { v: "0b1" }, { v: "0o7" }, { v: "1" }]);
    expect(Number((await one("SUM(?v)")).value)).toBe(1);
    expect(skipped()).toEqual([["sum", "r", "?v", 3]]);
  });

  it("K21 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 the upper-case prefixes 0X / 0B / 0O are not numbers either", async () => {
    await seed([{ v: "0X1F" }, { v: "0B1" }, { v: "0O7" }, { v: "2" }]);
    expect(Number((await one("SUM(?v)")).value)).toBe(2);
    expect(skipped()).toEqual([["sum", "r", "?v", 3]]);
  });

  it("K5 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 every kind of non-number is counted", async () => {
    await seed([
      { v: Literal.emptyString() },
      { v: "true" },
      { v: new Literal("2026-11-10T10:00:00", XSD_DATETIME) },
      { v: "NaN" },
      { v: "12,5" },
      { v: 2 },
    ]);
    expect(Number((await one("AVG(?v)")).value)).toBe(2);
    expect(skipped()).toEqual([["avg", "r", "?v", 5]]);
    // A JS NaN from an expression (0/0 is an error here; xsd:double("NaN") yields NaN).
    await seed([{ v: 4 }]);
    expect(Number((await one("SUM(?v + xsd:double(\"NaN\"))")).value)).toBe(0);
    expect(skipped()).toEqual([["sum", "r", "expression", 1]]);
  });

  it("K6 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 infinite values stay skipped and are counted", async () => {
    await seed([{ v: "1" }, { v: "Infinity" }, { v: "1e309" }]);
    expect(Number((await one("SUM(?v)")).value)).toBe(1);
    expect(skipped()).toEqual([["sum", "r", "?v", 2]]);
    await seed([{ v: "Infinity" }]);
    const r = await one("SUM(?v)");
    expect([r.value, r.datatype?.value]).toEqual(["NaN", `${XSD}double`]);
  });

  it("K7 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 counts add up over the groups of GROUP BY", async () => {
    await seed([
      { g: "a", v: 1 },
      { g: "a", v: "x" },
      { g: "b", v: "x" },
      { g: "b", v: "y" },
      { g: "b", v: 2 },
    ]);
    const rows = await run("?g (SUM(?v) AS ?s)", "?s ex:g ?g . OPTIONAL { ?s ex:v ?v }", "GROUP BY ?g ORDER BY ?g");
    expect(rows.map((r) => Number(term(r.get("s")).value))).toEqual([1, 2]);
    expect(skipped()).toEqual([["sum", "s", "?v", 3]]);
  });

  it("K14 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 DISTINCT counts a repeated non-number once and is named", async () => {
    await seed([{ v: "x" }, { v: "x" }, { v: 3 }]);
    expect(Number((await one("SUM(DISTINCT ?v)")).value)).toBe(3);
    expect(skipped()).toEqual([["sum", "r", "DISTINCT ?v", 1]]);
  });

  it("K8 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 an aggregate inside an expression is named without AS", async () => {
    await seed([{ v: 1 }, { v: "12кг" }]);
    const [row] = await run("((SUM(?v) * 2) AS ?d)");
    expect(Number(String(row.get("d")))).toBe(2); // an expression answers a JS number
    const skips = executor.aggregateSkips();
    expect(skips).toHaveLength(1);
    expect(skips[0].variable.startsWith("__agg")).toBe(true);
    expect(formatAggregateSkipNotice(skips)).toBe(
      "⚠️ SUM/AVG skipped values that are not numbers or failed to evaluate; the answers are computed over the remaining values: SUM(?v) — 1",
    );
  });

  it("K9 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 nothing skipped: no record, no notice; numbers written as text still sum", async () => {
    await seed([{ v: "-12.50" }, { v: "0.5" }, { v: 3 }, {}]);
    expect(Number((await one("SUM(?v)")).value)).toBe(-9);
    expect(executor.aggregateSkips()).toEqual([]);
    expect(formatAggregateSkipNotice(executor.aggregateSkips())).toBeNull();
    expect(formatAggregateSkipNotice(undefined)).toBeNull();
  });

  it("K10 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 the notice: its exact form, one count per aggregate", async () => {
    await seed([{ v: 5 }, { v: "12кг" }, { v: "x" }, { v: "7" }]);
    await run("(SUM(?v) AS ?s) (AVG(?v) AS ?a) (COUNT(?v) AS ?n)");
    const line = "SUM/AVG skipped values that are not numbers or failed to evaluate; the answers are computed over the remaining values: SUM(?v) AS ?s — 2, AVG(?v) AS ?a — 2";
    expect(formatAggregateSkipNotice(executor.aggregateSkips())).toBe(`⚠️ ${line}`);
  });

  it("K15 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 the batch form of the notice leads with the entry name", async () => {
    await seed([{ v: 5 }, { v: "12кг" }]);
    await run("(SUM(?v) AS ?s)");
    expect(formatAggregateSkipNotice(executor.aggregateSkips(), "costs")).toBe(
      '⚠️ "costs": SUM/AVG skipped values that are not numbers or failed to evaluate; the answers are computed over the remaining values: SUM(?v) AS ?s — 1',
    );
  });

  it("K11 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 two subqueries binding the same name keep their own counts", async () => {
    await seed([{ v: 1, w: "x" }, { v: "x", w: "y" }]);
    const rows = await run(
      "?s",
      "{ SELECT (SUM(?v) AS ?s) WHERE { ?r ex:v ?v } } UNION { SELECT (SUM(?w) AS ?s) WHERE { ?r ex:w ?w } }",
    );
    expect(rows).toHaveLength(2);
    // One record per aggregate, keyed by the aggregate itself, not by the name it binds.
    expect(executor.aggregateSkips().map((s) => [s.variable, s.argument, s.skipped])).toEqual([
      ["s", "?v", 1],
      ["s", "?w", 2],
    ]);
  });

  it("K12 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 evaluateWithExoEval carries the record, and leaves it out when empty", async () => {
    await seed([{ v: 5 }, { v: "12кг" }]);
    const withSkip = await evaluateWithExoEval(`PREFIX ex: <${EX}> SELECT (SUM(?v) AS ?s) WHERE { ?r ex:v ?v }`, { store });
    expect(withSkip.kind).toBe("select");
    expect(withSkip.kind === "select" && withSkip.aggregateSkips).toEqual([
      { aggregation: "sum", variable: "s", argument: "?v", skipped: 1 },
    ]);
    const clean = await evaluateWithExoEval(`PREFIX ex: <${EX}> SELECT (SUM(?v) AS ?s) WHERE { ?r ex:v ?v FILTER(isNumeric(?v)) }`, { store });
    expect(Object.keys(clean).sort()).toEqual(["kind", "rows", "variables"]);
  });

  it("K16 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 a cast argument yields a term and is unwrapped, not skipped", async () => {
    await seed([{ v: "1.5" }, { v: "2" }]);
    expect(Number((await one("SUM(xsd:decimal(STR(?v)))")).value)).toBe(3.5);
    expect(executor.aggregateSkips()).toEqual([]);
  });

  it("K17 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 a subquery run once per outer row counts each skipped value once", async () => {
    await seed([{ v: 1 }, { v: "x" }, { v: "y" }]);
    for (let i = 0; i < 5; i++) await store.addAll([new Triple(new IRI(`${EX}o${i}`), new IRI(`${EX}outer`), new Literal(String(i)))]);
    const rows = await run("?q", "?q ex:outer ?o FILTER EXISTS { SELECT (SUM(?v) AS ?s) WHERE { ?r ex:v ?v } }");
    expect(rows).toHaveLength(5);
    expect(skipped()).toEqual([["sum", "s", "?v", 2]]);
  });

  it("K18 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 the record lists SUM / AVG in SELECT order, whichever skips first", async () => {
    const where = "?s ex:g ?g . OPTIONAL { ?s ex:a ?a } OPTIONAL { ?s ex:b ?b }";
    // Learn which group the engine computes first, then put the ?b skip there and the ?a
    // skip in the last one: the first skip met is ?b's, the record still lists ?a first.
    await seed([{ g: "h1", a: 1 }, { g: "h2", a: 1 }, { g: "h3", a: 1 }]);
    const order = (await run("?g", where, "GROUP BY ?g")).map((r) => term(r.get("g")).value);
    expect(order).toHaveLength(3);
    const rows = order.map((g, i) => ({ g, a: i === order.length - 1 ? "y" : 1, b: i === 0 ? "x" : 2 }));
    await seed(rows);
    expect((await run("?g", where, "GROUP BY ?g")).map((r) => term(r.get("g")).value)).toEqual(order);
    await run("?g (SUM(?a) AS ?x) (SUM(?b) AS ?y)", where, "GROUP BY ?g");
    expect(skipped()).toEqual([
      ["sum", "x", "?a", 1],
      ["sum", "y", "?b", 1],
    ]);
  });

  it("K19 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 one executor, two queries: the record is the last query's", async () => {
    await seed([{ v: "x" }, { v: 1 }]);
    await one("SUM(?v)");
    expect(skipped()).toEqual([["sum", "r", "?v", 1]]);
    await run("(SUM(?v) AS ?r)", "?s ex:row ?x . OPTIONAL { ?s ex:v ?v FILTER(isNumeric(?v)) }");
    expect(skipped()).toEqual([]);
  });

  it("K20 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 HAVING / ORDER BY repeating a SELECT aggregate is one record under its SELECT name", async () => {
    await seed([{ v: 3 }, { v: "x" }, { v: "y" }]);
    await run("(SUM(?v) AS ?s)", "?s0 ex:row ?x . OPTIONAL { ?s0 ex:v ?v }", "HAVING (SUM(?v) > 0) ORDER BY DESC(SUM(?v))");
    expect(skipped()).toEqual([["sum", "s", "?v", 2]]);
  });

  it("K22 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 a stored notice gets the entry name when a batch prints it; other lines stay as they are", async () => {
    await seed([{ v: 5 }, { v: "12кг" }]);
    await run("(SUM(?v) AS ?s)");
    const stored = formatAggregateSkipNotice(executor.aggregateSkips()) as string;
    expect(aggregateSkipNoticeForEntry(stored, "costs")).toBe(formatAggregateSkipNotice(executor.aggregateSkips(), "costs"));
    expect(aggregateSkipNoticeForEntry("something else", "costs")).toBe("something else");
  });

  it("K23 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 equal skipped values from different rows are each counted", async () => {
    await seed([{ v: 1 }]);
    expect(Number(term((await run("(SUM(?v) AS ?s)", 'VALUES ?v { "x" "x" 1 }'))[0].get("s")).value)).toBe(1);
    expect(skipped()).toEqual([["sum", "s", "?v", 2]]);
  });

  it("K24 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 a subquery joined per outer row counts each row's run", async () => {
    await seed([]);
    for (const p of ["p1", "p2", "p3"]) {
      const s = new IRI(`${EX}${p}`);
      await store.addAll([
        new Triple(s, new IRI(`${EX}kind`), new Literal("proj")),
        new Triple(s, new IRI(`${EX}h`), new Literal("n/a")),
        new Triple(s, new IRI(`${EX}h`), new Literal("2", XSD_INTEGER)),
      ]);
    }
    const rows = await run("?p ?t", '?p ex:kind "proj" . { SELECT ?p (SUM(?h) AS ?t) WHERE { ?p ex:h ?h } GROUP BY ?p }');
    expect(rows.map((r) => Number(term(r.get("t")).value))).toEqual([2, 2, 2]);
    expect(skipped()).toEqual([["sum", "t", "?h", 3]]);
  });

  it("K25 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 the same aggregate text under two SELECT names is two entries", async () => {
    await seed([{ v: "x", w: "y" }, { w: "z" }]);
    await run(
      "?a ?b",
      "{ SELECT (SUM(?v) AS ?a) WHERE { ?s ex:v ?v } } { SELECT (SUM(?v) AS ?b) WHERE { ?s ex:w ?v } }",
    );
    expect(skipped()).toEqual([
      ["sum", "a", "?v", 1],
      ["sum", "b", "?v", 2],
    ]);
  });

  it("K26 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 an ASK on the same executor starts a new record", async () => {
    await seed([{ v: "x" }, { v: 1 }]);
    await one("SUM(?v)");
    expect(skipped()).toEqual([["sum", "r", "?v", 1]]);
    const ask = new AlgebraTranslator().translate(new SPARQLParser().parse(`PREFIX ex: <${EX}> ASK { ?s ex:row ?x }`));
    await executor.executeAsk(ask as never);
    expect(skipped()).toEqual([]);
  });

  it("K13 @req:a38c0b2f-56fb-4a8a-b33f-0a12ef3ae682 the record is per query: a new executor starts from zero", async () => {
    await seed([{ v: "x" }, { v: 1 }]);
    await one("SUM(?v)");
    expect(executor.aggregateSkips()).toHaveLength(1);
    const fresh = new QueryExecutor(store);
    expect(fresh.aggregateSkips()).toEqual([]);
  });
});
