import { InMemoryTripleStore } from "../../../../src/infrastructure/rdf/InMemoryTripleStore";
import { Triple } from "../../../../src/domain/models/rdf/Triple";
import { IRI } from "../../../../src/domain/models/rdf/IRI";
import { Literal } from "../../../../src/domain/models/rdf/Literal";
import { BlankNode } from "../../../../src/domain/models/rdf/BlankNode";

const iri = (suffix: string) => new IRI(`urn:compact-index-test:${suffix}`);
const s1 = iri("s1"), s2 = iri("s2"), p1 = iri("p1"), p2 = iri("p2"), p3 = iri("p3");
const o1 = iri("o1"), o2 = new Literal("o2");

// Deliberately interleave subjects/predicates/objects. The pre-optimization
// store groups single-key results by its second key, not just global insertion.
const t1 = new Triple(s1, p2, o1);
const t2 = new Triple(s2, p1, o1);
const t3 = new Triple(s1, p1, o1);
const t4 = new Triple(s1, p1, o2);
const t5 = new Triple(s2, p2, o1);
const t6 = new Triple(s1, p3, o1);
const all = [t1, t2, t3, t4, t5, t6];

describe("PERF-001 compact triple-store indexes (issue #4592)", () => {
  it("M1 maintains four permutation indexes per admitted/removed triple, no updates for duplicates or missing removes", async () => {
    const store = new InMemoryTripleStore();
    // Observe the real private index-maintenance boundary without replacing
    // any implementation. This deterministic resource axis avoids a brittle
    // heap/RSS threshold and goes RED when redundant index writes are restored.
    const maintenance = store as unknown as {
      addToIndex(...args: unknown[]): void;
      removeFromIndex(...args: unknown[]): void;
    };
    const adds = jest.spyOn(maintenance, "addToIndex");
    const removes = jest.spyOn(maintenance, "removeFromIndex");
    await store.addAll([t1, t1, t3]);
    expect(await store.count()).toBe(2);
    expect(adds).toHaveBeenCalledTimes(8);
    const indexes = new Set(adds.mock.calls.map((call) => call[0] as Map<unknown, unknown>));
    expect(indexes.size).toBe(4);
    expect(await store.remove(t3)).toBe(true);
    expect(await store.remove(t3)).toBe(false);
    expect(removes).toHaveBeenCalledTimes(4);
    expect(new Set(removes.mock.calls.map((call) => call[0])).size).toBe(4);
    expect(await store.match()).toEqual([t1]);
    await store.clear();
    expect(Array.from(indexes, (index) => index.size)).toEqual([0, 0, 0, 0]);
  });

  it("M2 preserves all eight bound/wildcard masks and exact baseline ordering", async () => {
    const store = new InMemoryTripleStore();
    await store.addAll(all);
    expect(await store.match()).toEqual(all);
    expect(await store.match(s1)).toEqual([t1, t3, t4, t6]);
    expect(await store.match(undefined, p1)).toEqual([t2, t3, t4]);
    expect(await store.match(undefined, undefined, o1)).toEqual([t1, t3, t6, t2, t5]);
    expect(await store.match(s1, p1)).toEqual([t3, t4]);
    expect(await store.match(undefined, p1, o1)).toEqual([t2, t3]);
    expect(await store.match(s1, undefined, o1)).toEqual([t1, t3, t6]);
    expect(await store.match(s1, p1, o1)).toEqual([t3]);
    expect(await store.match(s1, undefined, iri("absent-object"))).toEqual([]);
    expect(await store.match(iri("absent-subject"), undefined, o1)).toEqual([]);
  });

  it("M3 pair lookup cache invalidates on remove/reinsert/clear, preserves leaf insertion order", async () => {
    const store = new InMemoryTripleStore();
    await store.addAll(all);
    const first = await store.match(s1, undefined, o1);
    expect(first).toEqual([t1, t3, t6]);
    expect(await store.match(s1, undefined, o1)).toBe(first);
    await store.add(t3); // duplicate must not move the predicate within the leaf
    expect(await store.match(s1, undefined, o1)).toEqual([t1, t3, t6]);
    expect(await store.remove(t3)).toBe(true);
    expect(await store.match(s1, undefined, o1)).toEqual([t1, t6]);
    await store.add(t3);
    expect(await store.match(s1, undefined, o1)).toEqual([t1, t6, t3]);
    expect(await store.removeAll([t1, t6, t3])).toBe(3);
    expect(await store.match(s1, undefined, o1)).toEqual([]);
    expect(await store.match(undefined, undefined, o1)).toEqual([t2, t5]);
    await store.clear();
    expect(await store.match()).toEqual([]);
    expect(await store.match(s1, undefined, o1)).toEqual([]);
    await store.add(t6);
    expect(await store.match(s1, undefined, o1)).toEqual([t6]);
  });

  it("M4 same pair in different named graphs stays isolated across mutation, duplicate and clear", async () => {
    const store = new InMemoryTripleStore();
    const g1 = iri("graph1"), g2 = iri("graph2");
    await store.add(t1);
    await store.addToGraph(t3, g1);
    await store.addToGraph(t6, g1);
    await store.addToGraph(t3, g1);
    await store.addToGraph(t6, g2);
    expect(await store.matchInGraph(s1, undefined, o1, g1)).toEqual([t3, t6]);
    expect(await store.matchInGraph(s1, undefined, o1, g2)).toEqual([t6]);
    expect(await store.match(s1, undefined, o1)).toEqual([t1]);
    expect(await store.removeFromGraph(t3, g1)).toBe(true);
    expect(await store.matchInGraph(s1, undefined, o1, g1)).toEqual([t6]);
    await store.addToGraph(t3, g1);
    expect(await store.matchInGraph(s1, undefined, o1, g1)).toEqual([t6, t3]);
    await store.clearGraph(g1);
    expect(await store.matchInGraph(s1, undefined, o1, g1)).toEqual([]);
    expect(await store.matchInGraph(s1, undefined, o1, g2)).toEqual([t6]);
    expect(await store.match(s1, undefined, o1)).toEqual([t1]);
  });

  it("M5 pair matching preserves RDF term identity for blank subjects and string/language literals", async () => {
    const store = new InMemoryTripleStore();
    const b = BlankNode.create();
    const a = new Triple(b, p1, new Literal("same"));
    const typed = new Triple(b, p2, new Literal("same", new IRI("http://www.w3.org/2001/XMLSchema#string")));
    const en = new Triple(b, p3, new Literal("same", undefined, "en"));
    await store.addAll([a, typed, en]);
    expect(await store.match(b, undefined, new Literal("same"))).toEqual([a, typed]);
    expect(await store.match(b, undefined, new Literal("same", undefined, "en"))).toEqual([en]);
    expect(await store.match(b, undefined, new Literal("same", undefined, "fr"))).toEqual([]);
  });
});
