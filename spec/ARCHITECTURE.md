# Architecture

> Open Specification document: components, how they interact, and the decisions that shape them.
> The full reference — layers, dependency injection, data-flow walkthroughs, error handling — is
> [docs/explanation/architecture.md](../docs/explanation/architecture.md).

## Components

| Component            | Package / location                                                | Responsibility                                                                                                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core                 | `packages/core` — `@kitelev/exocortex-core`                       | Domain models, Markdown-to-RDF conversion, in-memory triple store, SPARQL engine, the homoiconic command engine (resolver, preconditions, grounding executor), ExoSync engine, validation (SHACL-lite, audits). Storage-agnostic: talks to storage only through ports. |
| Services             | `packages/services` — `@kitelev/exocortex-services`               | Grounding-service factories shared by the plugin and the CLI, so a command does the same thing in both.                                                                                                                                                                |
| Obsidian plugin      | `packages/obsidian-plugin` — `@kitelev/exocortex-obsidian-plugin` | User interface in Obsidian on desktop and mobile: layouts, buttons, palette commands, property editor, profiles, sync. Implements the storage ports over the Obsidian vault API.                                                                                       |
| CLI                  | `packages/cli` — `@kitelev/exocortex-cli` (published to npm)      | Command-line access to the same operations: query, find, apply a command, create and edit assets, validate, profiles, ExoSync, an MCP server. Implements the storage ports over the file system.                                                                       |
| Requirements tooling | `packages/req-audit`                                              | Checks that every active requirement is linked to a test and compiles the requirements into an OpenSpec specification. Repository tooling, not part of the product.                                                                                                    |
| Test utilities       | `packages/test-utils`                                             | Shared mocks and fixtures.                                                                                                                                                                                                                                             |
| Core ontology data   | `packages/exoas-exo`, `packages/exoas-exocmd` (git submodules)    | The `exo` vocabulary and the command assets the tests read. Data, not code.                                                                                                                                                                                            |

## How they interact

```mermaid
flowchart TB
    Plugin["Obsidian plugin"] --> Core
    CLI["CLI"] --> Core
    Plugin --> Services
    CLI --> Services
    Services --> Core["Core (ports: IVaultAdapter, IFileSystemAdapter)"]
    Plugin -. implements ports over .-> Obsidian["Obsidian vault API"]
    CLI -. implements ports over .-> FS["Node file system"]
    Core --> Vault[("Vault: Markdown files + mounted AssetSpaces")]
```

- A vault is a folder of Markdown files. Ontologies, commands and settings are mounted into it as
  **AssetSpaces** — versioned knowledge packages, currently backed by git repositories, with an
  explicit audience (public or private). Storage is abstracted by ports; GitHub and GitLab are
  implemented providers. S3, WebDAV and provider-independent local packages are future options,
  not implemented remote providers. Local vaults already work as files.
- On load, the core converts frontmatter into RDF triples and answers SPARQL over them.
- A button or palette command is a chain of vault assets (binding → command → grounding →
  precondition). The core resolves the chain and executes it; the plugin and the CLI only supply I/O.
- **Profiles** declare which AssetSpaces are materialised on a device; applying a profile mounts and
  unmounts them, including declared AssetSpace dependency closure. Mount composition is not an ACL.
  **ExoSync** uses provider-specific REST APIs for GitHub and GitLab; see the [roadmap](./ROADMAP.md)
  for merged implementation evidence and remaining release/self-hosted verification.

## Remote access and portable presentation

The existing local CLI is a privileged local tool; the HTTP MCP surface is read-only and
authenticated. Keep principal, resource, policy revision and data scope independent of the
client's declarations. The graph-authorized A1 realm implementation is an opt-in bounded read projection
with fail-closed denial and revocation checks, plus one portable class-level Task table Layout.
Its two requirements are Approved, not Active ([requirements PR #6](https://github.com/kitelev/exoas-exo-reqs/pull/6));
the implementation merged via [PR #4811](https://github.com/kitelev/exocortex/pull/4811) on
2026-12-27. Merged source is not evidence of release, production activation, user permission changes
or mobile deployment. It does not authorize remote semantic writes.

Target architecture: clients interpret one versioned graph-native Layout/queries/commands
contract, adapting supported components to device capabilities. The server exposes authorized
projections and explicit capabilities; a visible action is not authorization. Imported packages
must be reviewed and locally bound; arbitrary executable code, automatic grant transfer and
unapproved effects are outside the contract. LLM intent interpretation is distinct from the
deterministic engine; query/validation/reasoning results remain conditional on data and rules.

## Decisions

| Decision                                                                                                                                   | Why                                                                                                      | Trade-off                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| User-configurable behaviour is vault data (homoiconicity); code holds only the processing core, platform integration and integrity guards. | The user changes behaviour without a release; the graph can describe and query its own behaviour.        | Behaviour is spread across data repositories, and a defect may live in data rather than code.               |
| One core behind ports; the plugin and the CLI are thin adapters.                                                                           | A shared core is the basis for parity; each capability needs verification in its target clients.         | Platform-specific needs (Obsidian's metadata cache, mobile limits) must be bridged through the ports.       |
| RDF triples and an in-process SPARQL engine over Markdown files.                                                                           | Standard query language over plain files the user keeps; no database to run.                             | The graph is rebuilt from files, and load time grows with the vault (mitigated by caches and profiles).     |
| Files are named by UID; links point to UIDs; labels live in data.                                                                          | Stable UID-based references survive label renames; resolution depends on mounted data and local context. | Opaque filenames do not anonymize labels, bodies, history or link aliases. Calendar notes are an exception. |
| Ontologies are separate repositories (AssetSpaces) with declared dependencies.                                                             | Each domain is versioned independently; private data can be kept separate from public schema.            | Mounting and dependency resolution become part of the product.                                              |
| Requirements live in their own graph repositories and are compiled to OpenSpec; they are not hand-maintained in this repository.           | One source of truth, shared with the tests that prove each requirement.                                  | Reading the full specification needs the compiled artifact — see [SPECIFICATION.md](./SPECIFICATION.md).    |

## What is fixed and what may change

- **Fixed:** the ports between core and clients; UID-based identity; the rule that user-changeable
  behaviour is data; parity between plugin and CLI, desktop and mobile.
- **May change:** the storage format of caches, the SPARQL engine internals, the set of mounted
  ontologies, how sync resolves conflicts, the CLI command surface (additively).

Architecture decision records are executable and checked in CI: see `.archgate/adrs/`.
