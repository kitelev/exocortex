# Specification

> Open Specification document: what the system does. This file is an **overview by section**.
> The requirements themselves are not written here — they live as records in two requirement
> repositories and are compiled into an [OpenSpec](https://github.com/Fission-AI/OpenSpec)
> specification on every CI run. Read this file to find the right section; read the compiled
> specification for the requirements and their scenarios.

## Where the requirements live

| Repository                                                          | Content                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [kitelev/exoas-exo-reqs](https://github.com/kitelev/exoas-exo-reqs) | Requirements of the core, CLI, plugin, sync, validation and the requirement tooling itself. |
| [kitelev/exoas-ems-reqs](https://github.com/kitelev/exoas-ems-reqs) | Requirements of the `ems` task-lifecycle module.                                            |

Each requirement is a Markdown record with a section, a short name, a statement and scenarios.
A requirement becomes **active** only when tests bound to it pass; tests reference it with an
`@req:<uid>` tag. How to write one: [docs/requirements-authoring.md](../docs/requirements-authoring.md).

## How to read the full specification

- **From CI.** Every run of the `requirements-trace` job, and the `Requirements OpenSpec` workflow
  that rebuilds it when a requirement repository changes, uploads an artifact named
  `openspec_<exo-reqs>-<sha>_<ems-reqs>-<sha>` with `openspec/specs/<section>/spec.md` and a report.
  The build is checked by the pinned OpenSpec validator; on `main` a failed build blocks the job.
- **Locally**, after `npm ci` in this repository:

  ```bash
  mkdir -p /tmp/reqs
  git clone --depth 1 https://github.com/kitelev/exoas-exo-reqs /tmp/reqs/exoas-exo-reqs
  git clone --depth 1 https://github.com/kitelev/exoas-ems-reqs /tmp/reqs/exoas-ems-reqs
  npx tsx packages/req-audit/src/openspec-artifact.ts build \
    --reqs /tmp/reqs --out /tmp/openspec --gate hard
  ```

## Sections

Counts are a snapshot of the build of 2026-12-04 (`exoas-exo-reqs@27aaafc8`,
`exoas-ems-reqs@2f6cf62d`): 290 active requirements, 1441 scenarios, 12 sections. The CI artifact
always holds the current numbers.

| Section                  | What it covers                                                                                                                                                    | Requirements | Scenarios |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -----------: | --------: |
| `assetspaces`            | Vault composition: AssetSpaces, their dependencies, mounting, profiles and applying them, bootstrapping a vault.                                                  |           17 |        54 |
| `cli`                    | Commands of the CLI written in code (`create`, `set-property`, `set-body`, `query`, `run-query`, audits): arguments, output, exit codes.                          |           50 |       347 |
| `commands`               | Commands described as graph data (`exocmd`): applicability and preconditions, steps, substitutions, binding to classes, execution by `apply`.                     |           51 |       189 |
| `domains`                | Behaviour of domain classes (`ems`, `life`, `pn` and others): task statuses and transitions, daily notes, episodes, reminders.                                    |           12 |        50 |
| `ems`                    | Task-lifecycle commands of the `ems` module: completion, trash, archive and restore, next iteration, nested actions, WBS prototype expansion.                     |            8 |        27 |
| `exosync`                | Syncing a vault with GitHub: pull, push, merge, quarantine, watermarks, parity check.                                                                             |           26 |        86 |
| `graph-model`            | How frontmatter becomes triples: classes and their hierarchy, properties and their domains, prototypes, IRI forms of links, labels and names.                     |           23 |       147 |
| `obsidian-plugin`        | Plugin behaviour on desktop and mobile: palette commands, buttons, property editor, notifications, desktop–mobile parity.                                         |           19 |        87 |
| `obsidian-plugin/layout` | How the plugin shows an asset: the class layout, relation tables, columns, button groups, display names. The largest part of the plugin, kept as its own section. |           30 |       139 |
| `requirements`           | Product requirements and their link to tests: `requirements-trace`, the guard on activating a requirement, the OpenSpec build, the test system.                   |           15 |        95 |
| `sparql`                 | The query engine: parsing and evaluating SPARQL, stored and batch queries, the triple cache, on-demand loading.                                                   |           15 |       134 |
| `validation`             | Graph integrity checks: SHACL-lite shapes, audits (co-location, AssetSpace dependencies, ontologies), write guards.                                               |           24 |        86 |

## Changing behaviour

A change in behaviour starts with its requirement: the requirement is written (or changed) in its
repository, the tests that prove it carry its `@req:` tag, and it becomes active when they pass.
See [AGENTS.md](../AGENTS.md) for how this repository's process maps onto
[OPENSPEC.md](../OPENSPEC.md).
