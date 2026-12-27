import { rdfTripleKey, type DomainTriple } from "@kitelev/exocortex-core";

/**
 * Tracks EXPLICIT assertions by source file, not RDF subject (#4554).
 * The default graph is a set; identical assertions by different notes have
 * one store entry and must outlive all but the last supporting source.
 *
 * Mutations are owned/serialized by VaultRDFIndexer. Inference and runtime
 * status triples are not file contributions.
 */
export class FileTripleContributionIndex {
  private readonly perFile = new Map<string, Map<string, DomainTriple>>();
  private readonly sourceCounts = new Map<string, number>();

  get size(): number {
    return this.perFile.size;
  }

  paths(): IterableIterator<string> {
    return this.perFile.keys();
  }

  allTriples(): DomainTriple[] {
    const triples: DomainTriple[] = [];
    for (const contribution of this.perFile.values()) {
      for (const triple of contribution.values()) triples.push(triple);
    }
    return triples;
  }

  get(path: string): DomainTriple[] | undefined {
    const contribution = this.perFile.get(path);
    return contribution && Array.from(contribution.values());
  }

  hasSource(triple: DomainTriple): boolean {
    return this.sourceCounts.has(rdfTripleKey(triple));
  }

  /** Replace one source's SET, returning the assertions that lost all support. */
  replace(path: string, triples: readonly DomainTriple[]): DomainTriple[] {
    const next = new Map(triples.map((triple) => [rdfTripleKey(triple), triple]));
    const previous = this.perFile.get(path);
    const obsolete: DomainTriple[] = [];
    if (previous) {
      for (const [key, triple] of previous) {
        if (next.has(key)) continue;
        const count = this.sourceCounts.get(key);
        if (count === undefined) throw new Error("Missing source count for indexed assertion");
        if (count === 1) {
          this.sourceCounts.delete(key);
          obsolete.push(triple);
        } else {
          this.sourceCounts.set(key, count - 1);
        }
      }
    }
    for (const key of next.keys()) {
      if (previous?.has(key)) continue;
      this.sourceCounts.set(key, (this.sourceCounts.get(key) ?? 0) + 1);
    }
    // Empty entries are meaningful tombstones: a lazy load must not revive
    // a deleted note using stale metadataCache/TFile state.
    this.perFile.set(path, next);
    return obsolete;
  }
}
