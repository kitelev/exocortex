# Roadmap

> Open Specification document: ordered phases, what each delivers and when it counts as done.
> Phases describe the product; work inside a phase is planned in the maintainer's knowledge graph
> and lands here as pull requests. No phase has a date: dates are not estimated until a phase starts.

| #   | Phase                         | Status            |
| --- | ----------------------------- | ----------------- |
| 1   | The vault is the product      | Shipped           |
| 2   | Specifications from the graph | Shipped (2026-12) |
| 3   | Change records                | Shipped (2026-12) |
| 4   | Assistants and quick capture  | In progress       |
| 5   | Reading windows               | Proposed          |
| 6   | Sync with self-hosted GitLab  | Proposed          |
| 7   | Local AssetSpace store        | Approved, after 6 |

## 1. The vault is the product — shipped

**Delivers.** A domain-agnostic engine over a folder of Markdown files: assets and relations as RDF,
SPARQL queries, commands, layouts and settings defined as vault data, ontology packages (AssetSpaces)
mounted per device through profiles, sync with GitHub that works on mobile, and the same operations
in the Obsidian plugin and the CLI.

**Done when.** Both clients build the same graph from the same vault (`parity-gate`), no plugin
command is desktop-only (`archgate` `MOBILE-004`), and the CLI is published to npm. All three hold.

## 2. Specifications from the graph — shipped

**Delivers.** Requirements kept as records in their own repositories, traced to the tests that prove
them (`requirements-trace`), and compiled into an OpenSpec specification on every CI run; the Open
Specification documents in `spec/`.

**Done when.** The compiled specification passes the pinned validator with a blocking gate on `main`,
and a change to a requirement repository produces a new specification without a code change.
Both hold since December 2026.

## 3. Change records — shipped

**Delivers.** Every change — a task, a bug or a design proposal — records what it does to the
requirements: added, changed, removed or renamed, or explicitly nothing. The record lives on the change
itself, so the specification's history answers "which changes touched this requirement".

**Done when.** For any merged change the graph answers which requirements it added, changed and
removed, and for any requirement it lists the changes that touched it. Both hold since December 2026:
the record lives on the change in the maintainer's graph, an edit to a requirement without one is
refused, and a nightly audit reports finished changes that carry no record.

**Depends on** phase 2.

## 4. Assistants and quick capture — in progress

**Delivers.** Chat assistants that read and write the vault through the CLI on the user's behalf:
capture in one message or one tap, reminders and prompts defined as vault data (including repeating
ones and ones triggered by an event rather than a clock), and quick marks of the user's own state
as structured records.

**Done when.** A capture from a phone reaches the vault as a typed record without opening Obsidian,
and every reminder or prompt the assistants send is defined by vault data, not by assistant code.

**Depends on** phase 1.

## 5. Reading windows — proposed

**Delivers.** Views generated from the same requirements: a map of the system with the
[arc42](https://arc42.org/) structure, and answers to "what can this part do" from an assistant.

**Done when.** The map regenerates from the requirements without manual editing, and an assistant
answers "what can X do" from the requirements of section X.

**Depends on** phase 2.

## 6. Sync with self-hosted GitLab — proposed

**Delivers.** A second sync provider behind one remote-repository interface in the core: AssetSpaces
hosted on a self-hosted GitLab (15.10 or later) are bootstrapped, mounted and synced from it, and the
AssetSpace descriptor states the platform explicitly. A device configured for one host sends no request
to any other host. Two steps: reading (bootstrap, mount, pull-only readers), then writing; the Obsidian
plugin follows the CLI.

**Done when.** On a GitLab test bench the CLI chain bootstrap → sync → push → pull passes with zero
requests to github.com, an existing GitHub vault syncs exactly as before, and two writers editing one
file lose no change.

**Depends on** phase 1.

## 7. Local AssetSpace store — approved, after 6

**Delivers.** One store of AssetSpace revisions per device, keyed by host, owner, repository and
commit, so a profile switch needs no network.

**Done when.** A second vault mounting the same revision makes no network request, and a profile
switch works offline.

**Depends on** phase 6.
