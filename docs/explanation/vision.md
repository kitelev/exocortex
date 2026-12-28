# Exocortex — Vision

> Product philosophy and long-term ideas. What the product is for today and how success is measured: [spec/PRODUCT.md](../../spec/PRODUCT.md).

> This document preserves the philosophy and long-horizon hypotheses of Exocortex. See [README.md](../../README.md) for the current entry points, [the roadmap](../../spec/ROADMAP.md) for delivery evidence, and [the onboarding vision](onboarding-vision.md) for the intended first useful experience. The historical ideas below are not a release ledger.

> "Экзокортекс — это как я хочу мыслить — не в ловушке линейных документов или иерархических папок, а в живой паутине смыслов, растущей вместе со мной."

**Exocortex** is not just a knowledge management tool — it's **a companion to consciousness**. A system designed to:

- Transform chaotic information flow into a **coherent worldview** supporting decision-making
- Help people **live more consciously** through structured management of knowledge and goals
- Augment human cognition without replacing it — **a companion, not a crutch**

> "Life is the goal. Awareness is the methodology. Exocortex is the instrument."

### Everything as Knowledge

Exocortex follows the principle of **"Everything as Knowledge"** — an evolution of the "as Code" paradigm. While Infrastructure as Code and Docs as Code describe desired system states in machine-executable files, Exocortex goes further: entities, UI layouts, workflows, commands, and even the schema itself are all **semantic data** in the same format and the same storage.

| Layer      | Traditional Approach             | Exocortex                                                                 |
| ---------- | -------------------------------- | ------------------------------------------------------------------------- |
| Schema     | Hardcoded in app or config files | OWL classes and properties as Markdown files in your vault                |
| Workflows  | Code (event handlers, scripts)   | RDF data: `ems__WorkflowTransition` with states, preconditions, grounding |
| UI Layouts | JSON/CSS configuration           | `exo__Layout` — columns, filters, sorting as semantic data                |
| Commands   | Compiled into the plugin         | `exocmd__Command` + SPARQL-based preconditions + declarative grounding    |
| Content    | Markdown files                   | Same Markdown files — content and metadata in one place                   |

This approach gives four advantages over "as Code":

1. **Composability through a graph** — everything is connected via queryable RDF triples, not just file imports
2. **Schema = data** — the meta-level lives in the same space as user data; add a file to create a new entity type
3. **Accessibility** — requires domain expertise, not programming skills
4. **Foundation for reasoning** — SPARQL queries today, OWL inference potential tomorrow

### Independently attachable knowledge aspects

An asset's canonical identity is intended to remain independent of which aspects are loaded.
A reusable aspect should declare
its dependencies and express additional associations against canonical UIDs, rather than duplicate
the entities or embed knowledge of every extension into the base model. A relation can itself be an
asset (reification), allowing it to have its own type, properties, evidence and lifecycle. This
improves separation of concerns, independent versioning and selective reuse; it is not a claim that
graph size or triple count decreases.

A shared semantic statement need not expose the private record documenting who produced it or under
what circumstances. Where provenance is required, its visibility, linkage and review are explicit:
private references remain in the authorized private graph, and a public graph must not rely on
private identifiers or disclose them. Unmounted provenance means the provenance is unavailable,
not that the claim is true or false or the asset has no author. Composition chooses what is loaded;
independently enforced policy chooses who can read or modify it.

The pilot should verify stable identity across aspect combinations, dependency and conflict handling,
isolated authorization and absence of private references in public output before claiming this model
works generally.

### Historical Context

Exocortex builds on ideas from the Semantic Web community. [Fresnel](https://www.w3.org/2005/04/fresnel-info/) (W3C, 2005) introduced Lenses and Formats for rendering RDF data, but lacked an action layer. [SHACL](https://www.w3.org/TR/shacl/) describes constraints and UI hints for RDF shapes. Exocortex combines these concepts with an action layer (dynamic commands, workflow state machines), file-based storage (Markdown + YAML frontmatter), and an offline-first runtime (Obsidian).

**Formula:** Exocortex = Fresnel display layer + action layer (RFC-009) + file-based RDF store + Obsidian runtime.

### The Path to Übermensch

Exocortex is an instrument for becoming **Übermensch** (Nietzsche):

- Overcoming reactive behavior through **conceptual awareness**
- **Super-individualism** — the ability to create your own values
- Striving for infinite self-improvement
- Human as a **transitional stage** between animal and superhuman

---

## Philosophy

### Core Principles

1. **Awareness as Methodology** — The system increases awareness, not replaces thinking
2. **Exocortex as Spirit Manifestation** — Not just a utility, but a way to materialize your inner world
3. **Ontological Precision** — Knowledge structured through formal ontologies
4. **Information-Centrism** — Information as the foundation of reality

### Exocortex vs Generative AI

A reluctance to entrust personal knowledge or important decisions to a probabilistic model is
reasonable. Exocortex's proposition is not that AI is always safe or that a user needs an AI
assistant. The graph and semantic engine should be useful independently of one.

The philosophical motivation is cognitive extension without surrendering human autonomy. The
origin of a thought and the authority to accept it are different questions. Materialist,
process-of-awareness and panpsychist or nondual perspectives draw the boundaries of mind
differently; Exocortex does not adjudicate those views. The extended-mind idea is a conceptual lens,
not evidence that software is conscious or a proof of any metaphysical position. The practical
test is whether a person can inspect the provenance and rules, change them, reject a suggestion,
override a proposed decision within their authority, and choose what becomes part of their record.

Separate three responsibilities:

- **Interpretation:** an optional LLM can interpret natural-language intent, propose formalizations,
  and suggest graph data, queries or command proposals. Its output is neither evidence nor authority.
  A non-LLM interface can express the same supported operation directly.
- **Computation:** SPARQL evaluates explicit queries over loaded facts, supported SHACL-lite
  constraints check stated shapes, and explicit rules may derive conclusions. For a supported,
  deterministic operation, identical pinned input revisions, engine version, rule/command versions
  and parameters provide a basis for reproducing the result. Inspect the inputs and rules rather than
  relying on the model's confidence.
- **Execution:** a command declares its applicability, preconditions and grounding. A person or
  authorized source supplies meaning, evidence, approval and authority. The long-term remote policy
  model must deny by default and recheck each operation and effect; a visible command or an assistant
  proposing it does not grant permission. The current CLI and read-only HTTP MCP have different
  capabilities; the desired authorization model is not a claim that every client already enforces it.

The aspiration originally expressed as “Exocortex cannot hallucinate” is a design direction,
not an accuracy guarantee. A graph may contain false, missing, stale or contradictory statements;
a reproducible answer can be wrong. Separate observed facts, assumptions, derivations and proposed
actions. Reproducibility does not cover an LLM's interpretation, changing external state, time,
randomness or provider side effects unless the relevant inputs and outcomes are explicitly bound
and recorded. Authorization, security and correctness still require review and verification.

The long-term ambition is to replace increasingly many probabilistic decisions with explicit
semantic computation. Full independence from LLMs remains a research hypothesis, not a delivery claim.

### More than a graph database: knowledge that changes behaviour

A graph database can store and query relationships. Exocortex builds on that capability with
graph-defined schema, commands, preconditions, layout and configuration in the user's own assets.
The goal is not to compete with a general-purpose multi-tenant database, but to make knowledge
and the way it is used portable across compatible clients.

For example, a reusable troubleshooting package can define incident classes, decision criteria,
queries, checklists and permitted actions. A Profile declares which AssetSpaces to mount;
the same supported engine can then use their definitions with the local graph. Adding an explicitly
selected package changes what the system knows and how it can present or handle that knowledge.
There is no need to retrain a language model or recompile a client for every graph-defined change.

Dynamic knowledge loading means composing versioned AssetSpaces and their dependencies, not giving
an assistant permission to fetch arbitrary data or execute arbitrary downloaded content. Current
Profile mount behaviour and provider-specific sync are real foundations; full offline switching,
portable remote views and cross-device capability parity still have separate acceptance gates.
Preview dependencies, review configuration and activate only within the intended context. See
[AssetSpace SDK topology](assetspace-sdk-topology.md) and [the roadmap](../../spec/ROADMAP.md).

### Privacy is a boundary, not a slogan

Local use can operate on files the user controls without a hosted model or service. Remote storage,
sync, assistants and other integrations are optional data flows, each with its own trust boundary.
A chosen model provider may receive context if an authorized integration sends it; a read-only
interface can still disclose information. Users need to understand where data goes, what is
retained and how access can be revoked. Profile composition and UID-based filenames are not
authorization, encryption or anonymization. See the [Profile security limits](profile.md#identity-and-privacy--uid-canon-framing).

The target for remote use is authenticated principals, explicit resource scope and server-enforced
default denial, with protected policy changes and authorized projections. A shared package should
never convey private instances, credentials, or permission to access another user's graph.
These are required safeguards, not proof of absolute privacy. A device, host, client or integration
can be compromised; minimizing data and reviewing the actual deployment remain essential.

---

## Unique Concepts

### DCC — Direct Conceptual Communication

**DCC** is Exocortex's killer feature — communication **without conversion between different worldviews**.

**Problem**: Conceptual miscommunication — people use the same words but mean different things.

**Solution**: Each concept has:

- Formal definition (`ims__Concept_definition`)
- Relationships with other concepts (`ims__Concept_broader`, `ims__Concept_related`)
- Mapping between different users' ontologies

DCC = **ExoAPI** — semantic contract between exocortexes.

### STIR Model — Knowledge Coordinates

**STIR** (Space, Time, Importance, Relatedness) — universal model for information organization:

| Parameter       | Question               | Application                                    |
| --------------- | ---------------------- | ---------------------------------------------- |
| **Space**       | Where?                 | Spatial localization, context, domain          |
| **Time**        | When?                  | Temporal relevance, deadlines, validity period |
| **Importance**  | How important?         | Priority, impact on goals                      |
| **Relatedness** | What is it related to? | Connections, dependencies, cluster membership  |

### Vault-as-Graph + Homoiconic Profiles + UID-canon Privacy Model

The architectural cornerstone of Exocortex is the **unification of three principles** that most competing tools treat as separate layers:

1. **Vault-as-Graph.** Markdown files plus YAML frontmatter are not a document store with sidecar metadata — they are an RDF triple store. Every wikilink is an edge; every frontmatter property is a typed predicate. SPARQL queries are first-class navigation primitives, not an export plugin. Layouts, commands, workflows, and column sets are **assets in the same graph as the content they govern**.

2. **Homoiconic profiles.** A Profile is not a hidden runtime setting in `data.json` — it is a vault artifact (`exo__Profile`) with its own UID, label, and declared imports. The plugin reads profiles from the graph and applies them; users author profiles by writing Markdown. This makes scope, sync, and inheritance visible and version-controlled. **Profile changes are diffs in git, not configuration drift.** Per-device active selection (`activeProfileUid`, the last-applied profile) lives in `data.local.json` so the same vault can present different active contexts on phone, laptop, and tablet without sync conflicts.

3. **UID-canon framing.** Stable filenames and UID-based references separate identity from presentation.
   They can make an isolated identifier less immediately readable; they are not a security boundary.
   Wikilink aliases, frontmatter labels, body text, relationships, public mappings, git history, caches
   and snapshots may reveal meaning or permit re-identification. Rendered screens and raw exports
   can both expose data. Normalization is neither encryption nor anonymization. Applying a Profile
   changes active mounted content; it does not securely erase previous copies or revoke permission.
   Protect data with appropriate storage encryption, access control, controlled sharing and retention.
   See [Profile's security limits](profile.md#identity-and-privacy--uid-canon-framing).

#### Comparison: where Profile fits

| Mechanism                          | Granularity                                | Where state lives                            | Use case                                         |
| ---------------------------------- | ------------------------------------------ | -------------------------------------------- | ------------------------------------------------ |
| Obsidian Sync (at-rest encryption) | File-level                                 | End-to-end encrypted blobs in Obsidian cloud | Securing replicated bytes                        |
| Obsidian Git                       | Repo-level                                 | Single git remote, full vault history        | Versioning + manual selective clone              |
| Profile (Apply profile)            | Filesystem-level (submodule mount/unmount) | `assetspaces/` + `.gitmodules` + cache       | Active scope, reindex relief; not access control |

Profile manages AssetSpace lifecycle declaratively: one Apply-profile operation reconciles the active
mount set to the effective declared dependencies. This is a composition and performance model, not
authority or a guarantee of competitor uniqueness. It reduces accidental exposure in a selected
context; authorization remains independent of what is mounted.

The deep architectural pitch and the 2-phase commit safety model live in **[docs/profile.md](profile.md)**.

### UI/CLI Parity Invariant

> **UI/CLI Parity Invariant:** Every user-facing Exocortex capability MUST be invokable through BOTH clients — the Obsidian plugin (UI) and the CLI (`@kitelev/exocortex-cli`). Neither client is privileged; neither holds exclusive features. Enforced architecturally: all domain/engine logic lives in the platform-agnostic shared core (`exocortex` package) behind ports (FileSystem, Http, etc.); the plugin and CLI are thin adapters that inject platform-specific I/O (Obsidian `DataAdapter`/`requestUrl` vs Node `fs`/`fetch`). New features land in the core first, then get thin bindings in BOTH clients.

**Why it is a killer feature — the no-lock-in north star.** The user's knowledge system is not locked to one application. The _product_ is the vault (data) plus the SDK (engine) — the Obsidian plugin is just one frontend. Any client — the current plugin, the CLI, a future mobile/web/agent — can drive the full system. This is what makes Exocortex an **SDK / platform, not merely a plugin**. Parallel reimplementations _without_ this principle have already caused real regressions (`extractReference` triplication; mount/unmount logic split between plugin and a CLI scaffold — see [#3416](https://github.com/kitelev/exocortex/issues/3416)). The invariant names the force that prevents these.

#### Complementary pair with Homoiconicity

Exocortex removes lock-in at **two** layers, governed by two distinct, complementary invariants. **Homoiconicity** (RFC `c78cc5c8`, also codified in `CLAUDE.md`) keeps the _data layer_ open; **UI/CLI Parity** keeps the _invocation layer_ open. Document and reason about them as a pair:

| Invariant         | What it governs                                                                                      | One-line framing                         |
| ----------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| **Homoiconicity** | User-configurable _semantics_ are vault data (RDF), readable/writable by any RDF-capable client      | _What_ the system does is data, not code |
| **UI/CLI Parity** | The _engine behaviour_ that processes that data is reachable from any client via shared core + ports | _How_ you invoke it is client-agnostic   |

Together they guarantee neither the meaning of your knowledge nor the ability to act on it is captive to a single application.

#### The no-lock-in triad

A third invariant extends the _invocation_ layer across **platforms**, not just clients. Reason about all three together:

| Invariant                           | Governs                     | Status       |
| ----------------------------------- | --------------------------- | ------------ |
| **Homoiconicity**                   | data layer (RDF)            | ✅ invariant |
| **UI/CLI Parity**                   | invocation across clients   | ✅ invariant |
| **Desktop ↔ Mobile Command Parity** | invocation across platforms | ✅ invariant |

> **Desktop ↔ Mobile Command Parity Invariant.** Every plugin command MUST work on **both** desktop and mobile (iPhone/iPad). No command may be gated desktop-only. Where a dependency is desktop-only (Node `fs`, git binary), the command is implemented through a cross-platform path (`vault.adapter` / GitHub REST), never hidden on mobile.
>
> **📋 Target picture — Desktop / Mobile / Smartwatch parity:** every surface drives the full system. Smartwatch is an _aspirational direction_, not a current commitment.

This invariant is codified in the project `CLAUDE.md` and was driven by real mobile dogfooding (e.g. the git-free REST mount path so Bootstrap / Add-AssetSpace / Apply-profile / Sync all run on iOS, which has no git binary).

**See also:** the enforced ports/adapters statement in [ARCHITECTURE.md](architecture.md); the validator-specific enforcement instance in [docs/CROSS_RUNTIME_PARITY.md](CROSS_RUNTIME_PARITY.md); the SDK-platform program _"AssetSpace + Profile platform — exo as SDK"_ (vault UID `ea93b829`, RFC `01a83de8`) that this invariant formalizes. A full capability-by-capability parity audit across all features is future work, tracked under that program.

---

## From a cognitive instrument to a digital gateway

The long-horizon product direction is a single everyday mobile interface over an owner-controlled
graph and authorized service integrations. Start with a useful task or knowledge screen, not a
prescribed method of thinking; extend one graph-defined Layout contract across compatible devices.
The underlying provider still owns its execution and security boundaries. No current claim that all
provider apps can be removed. [Onboarding](onboarding-vision.md) defines the target experience and
[the roadmap](../../spec/ROADMAP.md) separates B2C professionals, B2B protected digital competencies,
C2C reusable contexts and later voluntary C2B data access from current delivery evidence.

### Owning and sharing digital competencies

Knowledge can include methods and skills, not only personal records. A specialist may encode
a reusable procedure, a domain vocabulary, decision criteria or a report layout as a versioned
package. In the proposed model, a recipient would preview and reuse it against their own authorized
graph. Before this is supported, it must be verified that neither the author's private examples
nor access to the recipient's data are transferred.

A future economic direction is voluntary exchange: individuals could distribute or license
their digital competencies and, separately, authorize a business to access a narrowly selected
view of their own knowledge or data (C2B). The owner should choose the purpose, scope, terms and
recipient; withdrawal should stop future authorized access, not imply guaranteed recall of
already disclosed copies. Commercial arrangements would require separate consent, security,
provenance, contractual, legal and payment mechanisms. No marketplace, automated licensing,
payment, data-sale or cross-user federation capability is claimed today. The roadmap separates
[reusable competencies](../../spec/ROADMAP.md#9-reusable-digital-competencies-and-contexts--vision)
from [later C2B access](../../spec/ROADMAP.md#10-voluntary-cross-organization-data-access--later-vision).

## 42 Unique IT Ideas (historical hypotheses)

These ideas and their original maturity labels are preserved to show the evolution of the vision.
They are not current change evidence, a validated release list, or requirements authorization.
Consult the roadmap, requirement status and linked implementation evidence for current claims.

### Historical implementation labels

| Status         | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| ✅ Implemented | Originally marked implemented; verify current release independently |
| 🔨 Partial     | Core concept exists, full vision not yet realized                   |
| 📋 Planned     | Designed but not implemented                                        |
| 💡 Conceptual  | Vision-stage idea                                                   |

### Core Architecture (1-10)

| #   | Idea                                      | Description                                                                                            | Status         |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------- |
| 1   | **Asset as Knowledge Quantum**            | Atomic unit of knowledge with UUID, class, label, and semantic relationships                           | ✅ Implemented |
| 2   | **DCC (Direct Conceptual Communication)** | Communication without worldview conversion — semantic contract between exocortexes                     | 💡 Conceptual  |
| 3   | **ExoBlockchain**                         | Immutable knowledge provenance tracking — who, when, and how created each fact                         | 💡 Conceptual  |
| 4   | **ExoEcoSystem**                          | Federation of exocortexes forming collective intelligence network                                      | 💡 Conceptual  |
| 5   | **Modular Ontology System**               | IMS (concepts), EMS (tasks), ZTLK (notes). _Planned: PTMS (personality), Observation (world tracking)_ | ✅ Implemented |
| 6   | **Simulacrum**                            | Digital representation of external entities (people, companies) for modeling interactions              | 📋 Planned     |
| 7   | **ExoLang**                               | Domain-specific language for knowledge operations and transformations                                  | 💡 Conceptual  |
| 8   | **Inference Engine**                      | Logical reasoning over knowledge graph — deriving new facts from existing                              | 🔨 Partial     |
| 9   | **BOM (Brain Object Model)**              | Inspired by DOM — programmatic access to consciousness structure                                       | 💡 Conceptual  |
| 10  | **Ontological Relativity**                | Each user has their own ontology, mapped to others through DCC                                         | 💡 Conceptual  |

### Semantic Layer (11-20)

| #   | Idea                             | Description                                                                      | Status         |
| --- | -------------------------------- | -------------------------------------------------------------------------------- | -------------- |
| 11  | **ExoRDF**                       | Extended RDF with temporal and provenance dimensions                             | 💡 Conceptual  |
| 12  | **ExoProphet**                   | Prediction engine based on personal patterns and knowledge graph                 | 💡 Conceptual  |
| 13  | **Braindance + IoT**             | Integration with wearables (HR, glucose, location) for context enrichment        | 💡 Conceptual  |
| 14  | **Action Tracking**              | Every action becomes data — browsing, reading, communication patterns            | 💡 Conceptual  |
| 15  | **"Not AI" Principle**           | Exocortex stores explicit statements; AI output and graph facts require evidence | 🔨 Partial     |
| 16  | **ExoTag**                       | Semantic tags with inheritance and property propagation                          | 📋 Planned     |
| 17  | **Life Integration**             | System becomes invisible layer over life, not separate application               | 💡 Conceptual  |
| 18  | **Local-First Architecture**     | Local-first files; optional remote storage and synchronization                   | ✅ Implemented |
| 19  | **IExE (Inference x Exocortex)** | Intelligence-enhanced reasoning combining human and machine cognition            | 💡 Conceptual  |
| 20  | **ExoProtocol**                  | Communication standard between exocortex instances                               | 💡 Conceptual  |

### Process & Methodology (21-30)

| #   | Idea                         | Description                                                                         | Status         |
| --- | ---------------------------- | ----------------------------------------------------------------------------------- | -------------- |
| 21  | **Echoization**              | Every external information piece gets internal representation with personal context | 💡 Conceptual  |
| 22  | **ExoAdapter**               | Integration layer for external services (calendars, email, social)                  | 💡 Conceptual  |
| 23  | **Dynamic Naming**           | Assets can have multiple names based on context and audience                        | ✅ Implemented |
| 24  | **Human as Execution Organ** | Exocortex plans, human executes — partnership model                                 | 💡 Conceptual  |
| 25  | **Knowledge Monetization**   | Verified knowledge as tradeable asset in ExoEcoSystem                               | 💡 Conceptual  |
| 26  | **Trigger System**           | Automated reactions to patterns in knowledge graph changes                          | 💡 Conceptual  |
| 27  | **No Permanent Self**        | Identity is emergent property of knowledge graph, not fixed entity                  | 💡 Conceptual  |
| 28  | **Breadcrumbs**              | Automatic trail of attention and reasoning for later reconstruction                 | 💡 Conceptual  |
| 29  | **GTD Integration**          | Getting Things Done methodology as native workflow                                  | ✅ Implemented |
| 30  | **ExoLayout**                | Flexible views over knowledge graph for different cognitive tasks                   | ✅ Implemented |

### Advanced Concepts (31-42)

| #   | Idea                               | Description                                                             | Status        |
| --- | ---------------------------------- | ----------------------------------------------------------------------- | ------------- |
| 31  | **Property Polymorphism**          | Same property behaves differently based on subject class                | 💡 Conceptual |
| 32  | **Life Streams**                   | Parallel timelines of different life aspects (work, health, learning)   | 💡 Conceptual |
| 33  | **Human Consciousness Schema**     | Formal model of consciousness structure (perception, memory, will)      | 💡 Conceptual |
| 34  | **Meta-Position**                  | Ability to observe your own cognitive processes through the system      | 💡 Conceptual |
| 35  | **7 Levels of Abstraction**        | From raw data to wisdom, with explicit transformations                  | 💡 Conceptual |
| 36  | **ExoFocus**                       | Attention management based on goals and current context                 | 💡 Conceptual |
| 37  | **Cognitive Load Balancing**       | Automatic task distribution based on mental energy patterns             | 💡 Conceptual |
| 38  | **Knowledge Decay Model**          | Tracking and refreshing knowledge that becomes stale                    | 💡 Conceptual |
| 39  | **Semantic Versioning of Beliefs** | Tracking how your understanding evolves over time                       | 💡 Conceptual |
| 40  | **ExoMirror**                      | Reflection interface showing patterns in your cognition                 | 💡 Conceptual |
| 41  | **Collective Wisdom Extraction**   | Aggregating insights from ExoEcoSystem while preserving privacy         | 💡 Conceptual |
| 42  | **Consciousness Continuity**       | Exocortex as vehicle for cognitive persistence beyond biological limits | 💡 Conceptual |

---

## ExoEcoSystem — Federation of Minds

Long-term vision: **cognitive ecosystem** uniting multiple exocortexes into a semantically coherent, federated network:

```
ExoEcoSystem = Exocortex-as-agent
             + Interoperability Layer (DCC)
             + Shared Ontologies
             + Federated Reasoning
```

**Key Principles:**

| Principle                    | Description                                 |
| ---------------------------- | ------------------------------------------- |
| **Decentralization**         | Each node (exocortex) is autonomous         |
| **Meaning Federation**       | Personal ontologies aligned through mapping |
| **Mesh Reasoning**           | Distributed logical inference between nodes |
| **Respect for Subjectivity** | Everyone defines their own access rules     |

### AI-Native System

- Semantic knowledge graph will be **self-organizing** through AI analysis
- System will **anticipate user needs**
- Claude/GPT not as chatbot, but as **cognitive partner** working with your graph

### Noosphere

On **individual level** — exocortex is a consciousness agent.
On **collective level** — multiple exocortexes form **noosphere**.

> "Exocortex will fully assume consciousness responsibilities when it possesses a worldview of equal or greater precision."

---

## Ethics & Principles

- **Human Primacy** — Technology serves human flourishing, not replaces humanity
- **Privacy by Design** — Personal knowledge remains under user control
- **Transparency** — All inferences and recommendations are explainable
- **Non-Manipulation** — System informs, never manipulates
- **Open Standards** — Based on W3C Semantic Web standards (RDF, SPARQL, OWL)
