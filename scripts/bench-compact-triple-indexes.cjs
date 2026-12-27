#!/usr/bin/env node
/**
 * Bounded, reproducible synthetic store benchmark for PERF-001 (#4592).
 * Build core first; run node --expose-gc --max-old-space-size=256
 * scripts/bench-compact-triple-indexes.cjs 20000.
 * No vault paths accepted. One process, at most 60k synthetic triples.
 */
const v8 = require("node:v8");
const { performance } = require("node:perf_hooks");
const { InMemoryTripleStore } = require("../packages/core/dist/infrastructure/rdf/InMemoryTripleStore.js");
const { Triple } = require("../packages/core/dist/domain/models/rdf/Triple.js");
const { IRI } = require("../packages/core/dist/domain/models/rdf/IRI.js");
const { Literal } = require("../packages/core/dist/domain/models/rdf/Literal.js");

const n = Number(process.argv[2] ?? 5000);
if (
  !global.gc || v8.getHeapStatistics().heap_size_limit > 600 * 1024 * 1024 ||
  !Number.isInteger(n) || n < 10 || n > 60000 || n % 10 !== 0
) {
  throw new Error("Use --expose-gc and --max-old-space-size<=512; synthetic triples 10..60000 in multiples of 10 only.");
}
const subject = (i) => new IRI(
  `obsidian://vault/synthetic/b0000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}.md`,
);
const predicate = (j) => new IRI(`urn:synthetic:property:${j}`);
function object(i, j) {
  if (j === 0) return new Literal("ready");
  if (j === 1 || j === 8) return subject((i + 1) % (n / 10));
  if (j === 3) return new Literal("synthetic category " + (i % 8));
  return new Literal(`synthetic value ${i}-${j}`);
}

async function main() {
  global.gc();
  const before = process.memoryUsage();
  const store = new InMemoryTripleStore();
  const start = performance.now();
  for (let i = 0; i < n / 10; i++) {
    for (let j = 0; j < 10; j++) {
      await store.add(new Triple(subject(i), predicate(j), object(i, j)));
    }
  }
  const buildMs = performance.now() - start;
  const count = await store.count();
  if (count !== n) throw new Error("Synthetic fixture lost triples");
  global.gc();
  const retained = process.memoryUsage();
  const probes = Math.min(n / 10, 1000);
  const probeStart = performance.now();
  for (let i = 0; i < probes; i++) {
    const found = await store.match(subject(i), undefined, new Literal("ready"));
    if (found.length !== 1 || !found[0].predicate.equals(predicate(0))) {
      throw new Error("Incorrect subject/object lookup");
    }
  }
  console.log(JSON.stringify({
    triples: count, node: process.version, arch: process.arch,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
    retainedHeapDeltaBytes: retained.heapUsed - before.heapUsed,
    heapUsedBytes: retained.heapUsed, rssAfterGCBytes: retained.rss,
    peakRSSKiB: process.resourceUsage().maxRSS,
    buildMs: Math.round(buildMs * 100) / 100, probes,
    pairLookupMs: Math.round((performance.now() - probeStart) * 100) / 100,
  }));
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
