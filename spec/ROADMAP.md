# Roadmap

> Open Specification document: ordered phases, what each delivers and when it counts as done.
> Phases describe the product; work inside a phase is planned in the maintainer's knowledge graph
> and lands here as pull requests. No phase has a date: dates are not estimated until a phase starts.

| #   | Phase                                      | Status                                         |
| --- | ------------------------------------------ | ---------------------------------------------- |
| 1   | The vault is the product                   | Shipped                                        |
| 2   | Specifications from the graph              | Shipped (2026-12)                              |
| 3   | Change records                             | Shipped (2026-12)                              |
| 4   | Assistants and quick capture               | In progress                                    |
| 5   | Reading windows                            | Proposed                                       |
| 6   | Sync with self-hosted GitLab               | Implementation merged; acceptance open         |
| 7   | Local AssetSpace store                     | Implementation merged; offline acceptance open |
| 8   | Personal digital gateway                   | Target / A1 read requirements approved         |
| 9   | Reusable digital competencies and contexts | Vision                                         |
| 10  | Voluntary cross-organization data access   | Later vision                                   |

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

## 6. Sync with self-hosted GitLab — implementation merged, acceptance open

**Delivers.** A second sync provider behind one remote-repository interface in the core: AssetSpaces
hosted on a self-hosted GitLab (15.10 or later) are bootstrapped, mounted and synced from it, and the
AssetSpace descriptor states the platform explicitly. A device configured for one host sends no request
to any other host. Two steps: reading (bootstrap, mount, pull-only readers), then writing; the Obsidian
plugin follows the CLI.

**Evidence (merged, not a release or every-host verification).** On 2026-12-05 the read provider
([#4701](https://github.com/kitelev/exocortex/pull/4701)), CLI bootstrap/mount
([#4702](https://github.com/kitelev/exocortex/pull/4702)) and pull-only mode
([#4704](https://github.com/kitelev/exocortex/pull/4704)) merged. On 2026-12-09 the write provider
([#4714](https://github.com/kitelev/exocortex/pull/4714)), host/token guard
([#4715](https://github.com/kitelev/exocortex/pull/4715)) and plugin transport + sync/conflict/parity
([#4719](https://github.com/kitelev/exocortex/pull/4719), [#4720](https://github.com/kitelev/exocortex/pull/4720))
merged. GitLab.com and synthetic evidence are not proof for every self-managed GitLab version or
installation, nor an installed-release check.

**Done when.** On a GitLab test bench the CLI chain bootstrap → sync → push → pull passes with zero
requests to github.com, an existing GitHub vault syncs exactly as before, and two writers editing one
file lose no change.

**Depends on** phase 1.

## 7. Local AssetSpace store — implementation merged, offline acceptance open

**Delivers.** One store of AssetSpace revisions per device, keyed by host, owner, repository and
commit and separated by audience, to reuse authorized complete revisions without downloading
the same archive again.

**Evidence (merged 2026-12-15).** The revision store and CLI store command
([#4751](https://github.com/kitelev/exocortex/pull/4751)) keep immutable complete revisions.
Desktop recovery snapshots preserve local unpushed edits separately
([#4752](https://github.com/kitelev/exocortex/pull/4752)); mobile behavior was unchanged by that PR.
The CLI mount pipeline uses the store
([#4753](https://github.com/kitelev/exocortex/pull/4753)). Guard tests
([#4754](https://github.com/kitelev/exocortex/pull/4754)) explicitly require remote commit/access
checks even on a full-SHA warm hit (GitHub and GitLab), with no archive/blob transfer when the
authorized complete revision is reused. Incomplete revisions may require downloading again.

**Done when.** The original network-free mount/profile-switch aspiration is independently
demonstrated under explicit offline authority, without treating a cached revision as an access
grant. Current complete warm hits avoid repeated archive transfer, not all network requests;
full offline switching, mobile store parity and release verification remain open.

**Depends on** phase 6.

## 8. Personal digital gateway — target, A1 requirements approved

**Delivers (B2C direction).** The path in the [onboarding vision](../docs/explanation/onboarding-vision.md):
connect an existing owner-chosen HTTPS MCP endpoint, or explicitly provision an owned vault and
Profile; authenticate, preview packages, open a graph-defined useful screen. Later, authorized
service integrations make Exocortex the everyday mobile gateway. Services retain their authority,
consent and trusted handoffs. Target unlisted App Store distribution requires Apple approval.

**Evidence.** Current read-only HTTP MCP and Layout/Profile engines are foundations.
A1 protected read projection and portable task-table View requirements were approved
([requirements PR #6](https://github.com/kitelev/exoas-exo-reqs/pull/6)) and remain Approved,
not Active. The implementation merged on 2026-12-27
([PR #4811](https://github.com/kitelev/exocortex/pull/4811)); release, production activation,
user permission changes and mobile deployment are not established by this merge.
Remote writes, mobile OAuth, provisioning, native layout parity, App Store release and external
service integration need separate specifications, consent and verification.

**Done when.** Measure time to first useful authorized action (five-minute target for an available
endpoint), then prove portable presentation and an approved semantic action with verified
persistence, denial, revocation, and recovery. Separately verify new-user provisioning, distribution,
and incremental integrations; no assumption that a prototype is a release.

## 9. Reusable digital competencies and contexts — vision

**Delivers (B2B/C2C directions).** Protected organizational vocabularies, workflows and methods;
individuals exchange versioned AssetSpaces, composed Profiles and Views. A CFO could share a
reporting configuration without their private numbers or the recipient's data. Import preview,
dependency resolution, capability review and explicit activation must precede use; permissions
remain local and deny by default. Storage ports aim for provider choice beyond GitHub/GitLab:
S3, WebDAV and provider-independent local package sources are future candidates.

**Done when.** A shared package works against two independent authorized graphs, with no
transferred data, credentials or grant; unsupported components deny safely. Verify enterprise
boundaries and provider-specific contracts before calling them supported.

## 10. Voluntary cross-organization data access — later vision

**Delivers (C2B direction).** An individual may deliberately authorize a narrow purpose-bound
view of their own data for a business, with clear provenance and revocation. No automatic
sharing, federation, data sale or authority transfer is implied.

**Done when.** Separately approved consent, security, privacy, legal and service integration
requirements are verified; current A1 read requirements do not authorize this phase.
