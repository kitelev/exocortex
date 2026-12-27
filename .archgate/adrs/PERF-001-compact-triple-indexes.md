---
id: PERF-001
title: Keep only the necessary triple-store permutation indexes
domain: backend
rules: false
---

# Compact permutation indexes in InMemoryTripleStore

Status: **Proposed** (review required before merge). Scope: a bounded, measured contribution to [#4592](https://github.com/kitelev/exocortex/issues/4592), not closure of the whole memory-pressure incident.

## Context

The report identifies the full in-memory graph per process as a major source of memory pressure, with triple-store indexes dominating the post-GC heap in the maintainer's prior measurement. At the current baseline `956adddfc`, the store maintains six nested Map/Set permutation indexes for every unique triple. OPS is never read. The SOP leaf `(subject, object) → predicates` duplicates the OSP leaf `(object, subject) → predicates`, and both are populated/removed in identical triple insertion order. OSP already serves `match(?, ?, object)`.

## Proposed acceptance contract

- When a unique triple is added or removed, maintain exactly four permutation indexes (SPO, PSO, POS, OSP), alongside the existing triple map, UUID index, named graph isolation and match cache. Do not allocate/write redundant SOP and OPS indexes. The structural resource budget is two fewer index updates per admitted/removed triple.
- When matching any of the eight bound/wildcard masks, preserve the same exact triple identities and existing insertion/grouping order, including `match(subject, ?, object)`; that pair must use the existing OSP leaf directly, not scan a group or the graph.
- When duplicate triples are added, a triple is removed or reinserted, a graph is cleared or its match results are cached, preserve the existing graph-local behavior, order and cache invalidation. Named graphs, blank nodes, literals, transactions and UUID-index behavior are unchanged.
- When the consumer builds a graph from a synthetic vault's cache (fresh or stale) or full parse, the CLI query/validation results and exit semantics must match the same baseline graph. No cache format/API/setting change.
- Measure post-GC retained heap and load/match latency in separate bounded Node processes with reproducible synthetic graphs; measure CLI peak RSS and latency on a small synthetic vault. Report actual baseline/head observations, not platform-independent timing assertions. A deterministic test asserts index maintenance count, which does not depend on OS memory pressure.

## Non-goals and limitations

This reduces redundant graph-index retention in graph-holding commands. It does not make the whole graph demand-loaded, does not bound unbounded caller data or catch OS SIGKILL, does not change query pruning, cache deserialization or ExoSync parity, and does not guarantee every large-vault/multi-process scenario fits in memory. Do not reproduce via a machine-wide OOM or read any private vault. Keep #4592 open until the broader problem is addressed.

This is an architectural/non-functional resource decision, not a new functional `req__Requirement`; see [requirements authoring](../../docs/requirements-authoring.md). Functional parity is verified by tests; the architectural count budget is a deterministic regression axis rather than an arbitrary heap threshold in CI.
