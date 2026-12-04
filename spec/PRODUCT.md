# Product

> Open Specification document: what Exocortex is for, who it serves, how success is measured and
> what it is not. Architecture lives in [ARCHITECTURE.md](./ARCHITECTURE.md), behaviour in
> [SPECIFICATION.md](./SPECIFICATION.md), phases in [ROADMAP.md](./ROADMAP.md). The longer
> philosophy behind the product is in [docs/explanation/vision.md](../docs/explanation/vision.md).

## Problem

A person who records what they do, think and notice ends up with that knowledge scattered across
notes, task lists, calendars and chat logs. Each tool keeps its own schema and its own buttons, so
the knowledge cannot be queried as a whole, and changing how it is organised means changing — or
abandoning — the tool.

Exocortex treats knowledge, and the way it is handled, as one graph that the user owns:

- every record is a Markdown file with frontmatter, read as RDF triples and queryable with SPARQL;
- classes, properties, commands, layouts and settings are records in the same graph, so the user
  changes behaviour by editing data, not code.

## Users

- **Knowledge workers who keep a personal knowledge base in Obsidian** and want typed records
  (tasks, projects, concepts, notes) with relations, statuses and queries.
- **People who automate their knowledge base** from scripts or AI agents: the CLI exposes the same
  operations as the plugin.
- **AI assistants acting on the user's behalf** (chat bots, coding agents) that read and write the
  graph through the CLI rather than through ad-hoc file edits.

Today the product has one primary user — its author — and is shaped by the author's daily use.
Features are accepted when they close a need observed in that use.

## Success criteria

Each criterion names how it is checked. Criteria marked **CI** are enforced on every pull request.

| Criterion                                                                                                                                     | How it is checked                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Knowledge stays in the user's vault as plain Markdown; no server is required to read or query it.                                             | The plugin and the CLI work on a local folder; sync to GitHub is optional (ExoSync).                                                                            |
| Behaviour the user may want to change — classes, commands and their visibility, layouts, settings — is defined as vault data, not hard-coded. | Design rule applied in review; no automated check covers it as a whole.                                                                                         |
| The plugin and the CLI read the same vault into the same graph.                                                                               | `parity-gate` (**CI**): zero triple difference between the two clients on five reference vaults.                                                                |
| No plugin command is registered for desktop only.                                                                                             | `archgate` rule `MOBILE-004` (**CI**).                                                                                                                          |
| Every active product requirement is traced to tests.                                                                                          | `requirements-trace` (**CI**): a test tag that points to no requirement fails the check; requirements without a test are reported with the coverage percentage. |
| The full specification compiles from the requirements and passes a standard validator.                                                        | OpenSpec build in `requirements-trace` (**CI**, hard gate) — see [SPECIFICATION.md](./SPECIFICATION.md).                                                        |

## What this is NOT

- **Not a hosted service.** There is no Exocortex server and no account; data lives in files.
- **Not a replacement for thinking.** It records and connects what the user decides to record;
  it does not generate a worldview.
- **Not a general graph database.** The store is built for one person's vault, in process, not for
  multi-tenant workloads.
- **Not tied to one client.** Obsidian is the first user interface; the CLI and the core library are
  equal entry points, and no feature may exist in only one of them.
- **Not a fixed domain model.** The engine ships no built-in tasks or statuses; domain vocabularies
  come from ontology packages (AssetSpaces) the user mounts.
