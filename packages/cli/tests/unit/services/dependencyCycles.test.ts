import { it, expect } from "@jest/globals";
import { detectCyclicComponents } from "../../../src/services/dependencyCycles.js";
import { type AdjacencyMap } from "../../../src/services/ontologyImportsGraph.js";

function cycles(adjacency: AdjacencyMap) {
  const nodes = new Map(
    [...adjacency.keys()].map((uid) => [
      uid,
      { uid, path: uid + ".md", label: uid },
    ]),
  );
  return detectCyclicComponents({ nodes, adjacency });
}
it("matches independent reachability on every three-node directed graph including self-loops", () => {
  const ids = ["a", "b", "c"];
  for (let mask = 0; mask < 512; mask++) {
    const edges: AdjacencyMap = new Map(
      ids.map((s, i) => [
        s,
        new Set(ids.filter((_, j) => mask & (1 << (3 * i + j)))),
      ]),
    );
    const reach = ids.map((s) => ids.map((t) => edges.get(s)!.has(t)));
    for (let k = 0; k < 3; k++)
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++) reach[i][j] ||= reach[i][k] && reach[k][j];
    const actual = cycles(edges);
    expect(actual.flatMap((c) => c.members.map((m) => m.uid)).sort()).toEqual(
      ids.filter((_, i) => reach[i][i]),
    );
    for (const c of actual) {
      const i = ids.indexOf(c.members[0].uid);
      const members = ids.filter((_, j) => reach[i][j] && reach[j][i]);
      expect(c.members.map((m) => m.uid)).toEqual(members);
      expect(c.edges).toEqual(
        members.flatMap((source) =>
          members
            .filter((t) => edges.get(source)!.has(t))
            .map((target) => ({ source, target })),
        ),
      );
      expect(c.witness[0]).toEqual(c.witness[c.witness.length - 1]);
      expect(new Set(c.witness).size).toBe(c.witness.length - 1);
      expect(
        c.witness
          .slice(1)
          .every((target, j) => edges.get(c.witness[j])!.has(target)),
      ).toBe(true);
    }
    expect(
      cycles(
        new Map(
          [...edges].reverse().map(([k, v]) => [k, new Set([...v].reverse())]),
        ),
      ),
    ).toEqual(actual);
  }
});
it("handles a chain and return path of 100000 vertices without recursion", () => {
  const edges: AdjacencyMap = new Map();
  for (let i = 0; i < 100000; i++)
    edges.set(String(i), new Set(i === 99999 ? [] : [String(i + 1)]));
  expect(cycles(edges)).toHaveLength(0);
  edges.get("99999")!.add("0");
  expect(cycles(edges)[0].witness).toHaveLength(100001);
}, 30000);
