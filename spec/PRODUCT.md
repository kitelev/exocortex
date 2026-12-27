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
Features are accepted when they close a need observed in that use. The broader segments below are
product directions, not deployed offerings or demonstrated market adoption.

## Product direction

The target is a first useful graph-defined task or knowledge view within five minutes of
connecting to an available endpoint, or a first authorized action in a newly provisioned context.
Five minutes is a target, not a measured result. Self-hosted provisioning is measured separately. The user chooses where their data lives;
an optional provisioning service is a future choice, not a dependency or a current hosted product.

| Segment     | Intended value, not a current offering                                                                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B2C         | Professionals own one evolving graph for tasks, decisions, concepts, goals and their everyday digital workflows.                                                                                                     |
| B2B         | Teams and organizations share protected digital competencies: domain vocabulary, methods, requirements and reusable workflows, with explicit organizational authority and isolation.                                 |
| C2C         | People share versioned AssetSpaces, composed Profiles and portable Views; e.g. a CFO shares a finance context and reporting layout, without sharing their private ledger or granting access to the recipient’s data. |
| C2B (later) | Individuals may voluntarily authorize specific access to their own data for a business purpose, with explicit scope, revocation and applicable consent; no default transfer of personal data or monetization.        |

A shared package may include definitions, queries, commands and Layouts. Treat imports as
untrusted until reviewed, preview dependencies and capabilities, resolve local bindings, and
activate explicitly. Sharing configuration does not confer access to private instances, credentials,
or the power to grant rights. A Profile composes AssetSpaces and their declared dependencies, not
an ACL; the server must authorize every request and effect independently.

Long-term, one everyday mobile interface renders graph-native Layouts across devices and acts as a
gateway to independently authoritative services. The service still controls login, consent,
confirmation, and execution; unsupported operations require a trusted handoff. The target is an
unlisted App Store client subject to Apple review, not a released application. See the
[onboarding vision](../docs/explanation/onboarding-vision.md).

LLMs help interpret intent and formalize it into graph data, queries or command proposals. SPARQL
queries, supported SHACL-lite constraints and explicit reasoning rules provide reproducible,
inspectable results over their inputs, not a truth oracle. Data may be incomplete, incorrect or
outdated; authority, provenance and validation matter. Reducing dependence on LLMs through
formalized reasoning is a research direction, not a current capability.

## Success criteria

Each criterion names how it is checked. Criteria marked **CI** are enforced on every pull request.

| Criterion                                                                                                                                     | How it is checked                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Knowledge stays in the user's vault as plain Markdown; no server is required to read or query it.                                             | The plugin and the CLI work on a local folder; sync to a supported provider is optional (ExoSync).                                                              |
| Behaviour the user may want to change — classes, commands and their visibility, layouts, settings — is defined as vault data, not hard-coded. | Design rule applied in review; no automated check covers it as a whole.                                                                                         |
| The plugin and the CLI read the same vault into the same graph.                                                                               | `parity-gate` (**CI**): zero triple difference between the two clients on five reference vaults.                                                                |
| No plugin command is registered for desktop only.                                                                                             | `archgate` rule `MOBILE-004` (**CI**).                                                                                                                          |
| Every active product requirement is traced to tests.                                                                                          | `requirements-trace` (**CI**): a test tag that points to no requirement fails the check; requirements without a test are reported with the coverage percentage. |
| The full specification compiles from the requirements and passes a standard validator.                                                        | OpenSpec build in `requirements-trace` (**CI**, hard gate) — see [SPECIFICATION.md](./SPECIFICATION.md).                                                        |

## What this is NOT

- **Not dependent on a hosted service.** The local core needs neither a server nor a central account;
  data lives in owner-controlled files. Optional self-hosted MCP is a separate access surface with
  authentication and a read-only HTTP contract. Managed provisioning is a future option, not a
  shipped hosted offering.
- **Not a replacement for thinking.** It records and connects what the user decides to record;
  it does not generate a worldview.
- **Not a general graph database.** The store is built for one person's vault, in process, not for
  multi-tenant workloads.
- **Not tied to one client.** Obsidian is the first user interface; the CLI and the core library share
  the processing core. Native and remote clients are intended to reuse the same graph and semantics,
  not automatically inherit all local capabilities or permissions.
- **Not a fixed domain model.** The engine ships no built-in tasks or statuses; domain vocabularies
  come from ontology packages (AssetSpaces) the user mounts.
