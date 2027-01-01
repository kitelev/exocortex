# Cross-Runtime Parity Contract (P1.13)

> **Scope note.** This document describes **one specific enforcement instance** of the broader **UI/CLI Parity Invariant** — namely, the SHACL-lite _validator_ parity contract between the CLI and plugin runtimes. It is not the definition of the invariant. For the principle itself (every user-facing capability must be invokable from both the Obsidian plugin and the CLI, enforced via a shared platform-agnostic core behind ports), see [VISION.md](vision.md#uicli-parity-invariant) and the enforced ports/adapters statement in [ARCHITECTURE.md](../../spec/ARCHITECTURE.md). This file stays focused on the validator contract.

## What the two clients share

For the same RDF snapshot and shapes, the CLI and Obsidian use the same
`TripleClassHierarchy`, `domainToAlgebraTriples` and SHACL-lite engine.
The comparison covers full reports before CLI-specific filtering, formatting
or plugin notification thresholds. The fixture checks the serialized report
and the order of violations by focus node and property path.

| Entry point | Shape source | Scope |
| --- | --- | --- |
| CLI `runShapesValidation` | Projection from `ShapeLoader.shapeGraphTriples` | Full graph or explicitly selected focus nodes |
| Obsidian `scheduleValidation` | `validateShaclStore` reads the live RDF store | Full graph on save when validation is enabled and shapes exist |

Both loaders use `ShapeLoader.loadFromRDFGraph`. The hierarchy is built from
all domain triples on each validation pass, including when the CLI limits
the focus nodes. Removing a bridge therefore invalidates earlier subclass
answers. The plugin skips notification handling when there are no shapes.

## Regression tests

- `cross-runtime-parity.test.ts` converts the existing SHACL integration vault
  and compares CLI and plugin reports. It invokes the store validator directly.
  The Obsidian UI, timer and notification delivery are outside the test.
- `validate-schema-person-subclass.integration.test.ts` exercises a real
  conversion of UUID-linked Markdown class definitions for issue #3512.
- `assetspace-bridge.test.ts` composes two small RDF vocabularies in memory.
  A directed Person → Agent bridge must admit Person and Employee as responsible
  parties while keeping File outside the allowed range. The test checks both
  directions and detects a new Agent → Document inference through File.
  It also compares the SPARQL answers for subclasses of Document.

The fixture treats Agent and Document as disjoint and checks the five named
classes for inheritance from both. This covers a specific incompatibility
chosen for this test. Arbitrary OWL unsatisfiability and the meaning of new
mappings require separate checks. For each new bridge, specify its intended
direction, protected internal relations, incompatible classes and expected
query results. The tests simulate composition in memory and do not mount or
modify user vaults.

## Running the checks

The existing `test-coverage-cli` workflow job discovers these suites via
`packages/cli/jest.config.js`. The separate `parity-gate` job compares
converted triples and has a different scope.

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js \
  --config packages/cli/jest.config.js --runInBand \
  cross-runtime-parity assetspace-bridge validate-schema-person-subclass
```

## Regenerating the Golden File

The underlying fixture golden file (`golden-report.json`) is shared with P1.7:

```bash
UPDATE_GOLDEN=1 NODE_OPTIONS="--experimental-vm-modules" \
  npx jest --config packages/cli/jest.config.js \
  tests/integration/validate-schema-shapes.integration.test.ts
```
