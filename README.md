# Exocortex

**Your knowledge as one graph you own: Markdown files read as RDF, queried with SPARQL, with the
behaviour — classes, commands, buttons, layouts, settings — defined as data in the same files.
Runs today as an Obsidian plugin and CLI, with an optional read-only HTTP MCP entry point.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/kitelev/exocortex/actions/workflows/ci.yml/badge.svg)](https://github.com/kitelev/exocortex/actions/workflows/ci.yml)

## What it is

- **Every record is an asset** — a Markdown file with frontmatter: a UID, a class, properties and links
  to other assets. Exocortex reads the vault into RDF triples you can query with SPARQL.
- **Behaviour is data.** A button on a task, the columns of a table, a status transition or a plugin
  setting is itself an asset in the vault. Change the data and the interface follows — no release
  needed.
- **Ontologies are packages.** Vocabularies (tasks, concepts, people, notes…) come as AssetSpaces —
  separate repositories you mount into a vault. The engine has no built-in domain.
- **One engine, multiple entry points.** The Obsidian plugin (desktop and mobile) and the CLI share
  a semantic core. The HTTP MCP interface exposes a bounded read-only tool set, not the local CLI’s
  full authority. Parity is a design invariant; specific capabilities need verification.
- **Local first.** Your vault is a folder you control; local use requires no service. Optional remote
  GitHub/GitLab storage and synchronization are provider-bound, with different access and rollout
  conditions. A Profile selects mounted AssetSpaces, not permissions.

What the product is for, who it serves and what it is not: [spec/PRODUCT.md](./spec/PRODUCT.md).

**Direction:** one personal digital gateway to knowledge, tasks and other services. Start with
a useful graph-defined screen; over time make authorized workflows reachable through one mobile
interface instead of switching between apps. Services retain their own records, consent and security
controls. The native iPhone client, mobile OAuth onboarding, self-hosted provisioning and unlisted
App Store distribution are targets, not shipped features. See the [onboarding vision](./docs/explanation/onboarding-vision.md)
and [roadmap](./spec/ROADMAP.md) for evidence and next gates.

## Why use it if you are skeptical of AI?

You do not have to trust a language model to use Exocortex. The plugin and CLI work with explicit
facts, queries, validation and command definitions without an LLM. An assistant can help translate
intent into a proposal; the proposal is not evidence or permission to act. The aim is to extend
human cognition while preserving the ability to inspect, change or reject the proposed decision.

Beyond storing relationships, Exocortex uses its graph to describe how to interpret knowledge,
what actions are available, and how to present them. AssetSpaces let users compose and version
knowledge and behaviour, rather than depend on a model's memory or a fixed application schema.

**Composition without forced disclosure.** A proposed next step is to attach independently managed
knowledge aspects to the same canonical asset UIDs. An aspect can add a relation, rule or view
without copying the underlying asset or requiring its base ontology to know about that aspect.
Semantic statements can be shared separately from provenance that is intended to remain private;
a private provenance reference must not be necessary to resolve the public semantic graph.
AssetSpace composition and access authorization remain distinct. This is a design direction and
pilot, not a shipped universal capability.

Local storage is under your control; optional integrations have their own data flows and trust
boundaries. The longer-term vision is to reuse and share digital competencies, and eventually
enable voluntary commercial access to selected knowledge on the owner's terms. This is not a
marketplace or a privacy guarantee that exists today. See the [vision](./docs/explanation/vision.md#exocortex-vs-generative-ai)
and [roadmap](./spec/ROADMAP.md#9-reusable-digital-competencies-and-contexts--vision).

## Get started

### Obsidian plugin

Requires Obsidian 1.5 or later. The plugin is distributed through GitHub releases and installed with
[BRAT](https://github.com/TfTHacker/obsidian42-brat):

1. Install **BRAT** from Obsidian's Community plugins.
2. Run **BRAT: Plugins: Add a beta plugin for testing** from the command palette (Cmd/Ctrl + P).
3. Enter `kitelev/exocortex`, pick a release in **Select a version…**, then click **Add Plugin**.
4. Run **Exocortex: Setup (getting started)** — it connects the engine, the knowledge packs and a
   profile in one guided flow.

Layouts render in **Reading view** (Cmd/Ctrl + E). The full walkthrough is in the
[Getting Started guide](./docs/tutorials/Getting-Started.md).

### Command line

```bash
# Query a vault — the core `exo:` vocabulary works on any vault
npx @kitelev/exocortex-cli query --vault ~/vault "
PREFIX exo: <https://exocortex.my/ontology/exo#>
SELECT ?asset ?label WHERE { ?asset exo:Asset_label ?label } LIMIT 20"

# Apply a command defined in the vault to an asset (preview first)
npx @kitelev/exocortex-cli apply <command> "tasks/my-task.md" --vault ~/vault --dry-run
```

`npx @kitelev/exocortex-cli --help` lists every command: `query`, `find`, `apply`, `create`,
`set-property`, `set-body`, `validate`, `audit`, `apply-profile`, `exosync`, `mcp` and more.

### Your first own button

A button is four assets — a binding, a command, a grounding and a precondition — and no code.
[Build your own command button](./docs/how-to/command-button.md) walks through one you can run.

## In the plugin

Plugin commands appear in the palette under **Exocortex:**. The ones you will use first:

| Command                 | What it does                                                                |
| ----------------------- | --------------------------------------------------------------------------- |
| Setup (getting started) | Guided first-run setup; can be reopened at any time                         |
| Apply profile           | Mount the knowledge packs a profile declares and unmount the rest           |
| Sync · Pull · Push      | Sync the mounted knowledge packs with the configured GitHub/GitLab provider |
| Check sync status       | Show what differs from the configured remote without changing anything      |
| Resolve sync conflicts  | Review changes that sync could not merge                                    |
| Validate vault          | Run the vault checks enabled in your settings and report the result         |
| Edit properties         | Edit the active asset's properties in a form                                |
| Add a knowledge pack    | Mount an AssetSpace from a supported repository                             |

Commands defined in your vault data are added to the palette as well, and their buttons appear on the
assets they apply to.

## Repository map

This repository follows [Open Specification](https://open-specification.org/): the specification
documents are in `spec/` and the working process is in `OPENSPEC.md`.

| Path                                             | What is there                                                                          |
| ------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [spec/PRODUCT.md](./spec/PRODUCT.md)             | Problem, users, success criteria, what the product is not                              |
| [spec/ARCHITECTURE.md](./spec/ARCHITECTURE.md)   | Components, how they interact, key decisions                                           |
| [spec/SPECIFICATION.md](./spec/SPECIFICATION.md) | The requirements by section and where the full specification is built                  |
| [spec/ROADMAP.md](./spec/ROADMAP.md)             | Product phases and their status                                                        |
| [OPENSPEC.md](./OPENSPEC.md)                     | The Open Specification process, unmodified (CC BY 4.0)                                 |
| [AGENTS.md](./AGENTS.md)                         | Instructions for AI agents, including where this repository departs from `OPENSPEC.md` |
| [CONTRIBUTING.md](./CONTRIBUTING.md)             | How to build, test and send a change                                                   |
| [docs/](./docs/README.md)                        | Tutorials, how-to guides, explanations and reference                                   |
| `packages/`                                      | The code (below)                                                                       |
| `.archgate/adrs/`                                | Architecture decision records, checked in CI                                           |

### Packages

| Package                                                           | Published       | Purpose                                                               |
| ----------------------------------------------------------------- | --------------- | --------------------------------------------------------------------- |
| `packages/core` — `@kitelev/exocortex-core`                       | no              | Domain model, RDF and SPARQL engine, command engine, sync, validation |
| `packages/services` — `@kitelev/exocortex-services`               | no              | Shared command services used by both clients                          |
| `packages/obsidian-plugin` — `@kitelev/exocortex-obsidian-plugin` | GitHub releases | The Obsidian plugin                                                   |
| `packages/cli` — `@kitelev/exocortex-cli`                         | npm             | The command-line tool                                                 |
| `packages/req-audit` — `@kitelev/exocortex-req-audit`             | no              | Requirement traceability and the OpenSpec build                       |
| `packages/test-utils` — `@kitelev/exocortex-test-utils`           | no              | Shared test helpers                                                   |
| `packages/exoas-exo`, `packages/exoas-exocmd`                     | —               | Data submodules: the core vocabulary and command assets               |

## Development

```bash
git clone https://github.com/kitelev/exocortex
cd exocortex
git submodule update --init --recursive
npm ci
npm run build
npm run test:all
```

The submodule step fetches `packages/exoas-exo` and `packages/exoas-exocmd`; tests that read those
assets fail with an explicit error without them. Both are public.

The project is developed mostly by AI agents under human review. Start with [AGENTS.md](./AGENTS.md)
and [CONTRIBUTING.md](./CONTRIBUTING.md).

## Background

The philosophy and long-term ideas behind the project:
[docs/explanation/vision.md](./docs/explanation/vision.md). The full architecture reference:
[docs/explanation/architecture.md](./docs/explanation/architecture.md).

## License

MIT — see [LICENSE](./LICENSE). `OPENSPEC.md` is © its authors under CC BY 4.0.
