import {
  stronglyConnectedComponents,
  type AdjacencyMap,
} from "./ontologyImportsGraph.js";

export interface AssetRef {
  uid: string;
  label: string;
  path: string;
}
export interface DependencyGraph {
  nodes: ReadonlyMap<string, AssetRef>;
  adjacency: AdjacencyMap;
}
export interface CyclicComponent {
  members: AssetRef[];
  witness: string[];
  edges: { source: string; target: string }[];
}

// The SCC's enumeration order need not be a path. Follow one internal edge
// and find a real return path without recursion or per-node path copies.
function witness(start: string, internal: AdjacencyMap): string[] {
  const outgoing = internal.get(start)!;
  if (outgoing.has(start)) return [start, start];
  const first = outgoing.values().next().value!;
  const queue = [first];
  const parent = new Map([[first, start]]);
  for (let i = 0; i < queue.length; i++) {
    const from = queue[i];
    for (const next of internal.get(from)!) {
      if (next === start) {
        const path = [start];
        for (let v = from; v !== start; v = parent.get(v)!) path.push(v);
        path.push(start);
        return path.reverse();
      }
      if (!parent.has(next)) {
        parent.set(next, from);
        queue.push(next);
      }
    }
  }
  throw new Error("Cyclic component has no return path");
}

export function detectCyclicComponents({
  nodes,
  adjacency,
}: DependencyGraph): CyclicComponent[] {
  const result: CyclicComponent[] = [];
  for (const group of stronglyConnectedComponents(
    [...nodes.keys()],
    adjacency,
  )) {
    if (group.length === 1 && !adjacency.get(group[0])?.has(group[0])) continue;
    const ids = group.sort();
    const inside = new Set(ids);
    const internal: AdjacencyMap = new Map();
    const edges: CyclicComponent["edges"] = [];
    for (const source of ids) {
      const targets = [...(adjacency.get(source) ?? [])]
        .filter((t) => inside.has(t))
        .sort();
      internal.set(source, new Set(targets));
      for (const target of targets) edges.push({ source, target });
    }
    result.push({
      members: ids.map((id) => nodes.get(id)!),
      witness: witness(ids[0], internal),
      edges,
    });
  }
  return result.sort((a, b) => (a.members[0].uid < b.members[0].uid ? -1 : 1));
}
