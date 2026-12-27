# Exocortex — Onboarding Vision

> **Status:** Target product experience, not an implementation claim or an approved technical specification.
> **Audience:** Product designers, maintainers, and contributors.
> **North star:** A new user can own a knowledge graph and perform a useful action in five minutes, without learning RDF, configuring Telegram, or adopting a prescribed way of thinking.

Exocortex is not a task manager with a fixed set of screens. It is a personal knowledge platform:
the graph contains knowledge, its schema, commands, and presentation. Onboarding should make this
model approachable without hiding ownership or confusing configuration with authorization.
See the broader [product vision](vision.md) and [product specification](../../spec/PRODUCT.md).

## Two entry paths, one Exocortex

The initial iPhone distribution target is an [unlisted App Store app](https://developer.apple.com/support/unlisted-app-distribution/):
a user receives a direct link, installs the client after Apple approves distribution, and chooses
one of two paths. The link is a discovery mechanism, not an authorization boundary. Anyone with
the link may obtain the app; the user's server must enforce access independently.

| Step                         | Connect my Exocortex                                                                                                                                      | Create my Exocortex                                                                                                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Establish a connection    | Enter the user's own HTTPS MCP endpoint; validate the endpoint and discover protocol and authorization capabilities.                                      | Choose the deployment path: bring/provision a self-hosted server, or use a hosted provisioning option if one becomes available.                                                                    |
| 2. Establish identity        | Authenticate with the server using its supported mobile OAuth flow. Discover the authenticated principal, available profiles, and effective capabilities. | Establish a user identity and initialize an owned vault and initial Profile. Explain where the data resides and who controls it before confirmation.                                               |
| 3. Choose a starting context | Open an available Profile and its authorized layout. Do not reset existing data or mount a different profile implicitly.                                  | Choose starter packages: tasks, knowledge, goals, or an optional domain such as finance. Preview dependencies and data/configuration effects before explicit activation.                           |
| 4. Get a result              | Open a graph-defined screen; find an asset or perform an authorized semantic action.                                                                      | Display a useful initial screen. Create the first task or knowledge note if write authorization is available; otherwise demonstrate a real read action with a clear explanation of the limitation. |

Self-hosting remains a first-class option. A hosted offering is a product design decision, not a
dependency or an existing feature. Complex self-hosted provisioning cannot be assumed to fit
the five-minute objective; measure it separately from first use of an already available endpoint.

## The first useful moment

A user selects a task starter package and sees a day view with a list of their tasks, a knowledge
entry point, and actions enabled by the server. They can add a task, schedule it, or simply read
what is already there. They can change the layout later, without a client release or a Telegram
account. Another compatible client (desktop, CLI, or an authorized assistant) works with the same
graph; each client receives only what its identity and current policy allow.

This is a target for data and command parity, not an instruction to implement a parallel
mobile database, a Telegram dependency, or a hardcoded mobile task schema.

## One everyday interface: the Exocortex gateway

The long-horizon vision extends beyond knowledge management: **Exocortex becomes the user's
single everyday mobile application and gateway to other digital services.** The user expresses
intent, receives relevant information, and performs authorized actions through Exocortex, rather
than switching between a different app for every provider. The ideal is that no additional
provider apps need to remain installed on the phone.

Underlying services remain independent systems of record and authority. The gateway discovers
their capabilities, invokes supported operations through reviewed integrations, and presents
the outcome in the user's graph-defined interface. It must preserve service-specific consent,
account boundaries, confirmation, auditability, and the distinction between requested and
confirmed execution. Authentication and authorization are not removed: where providers support
them, federated OAuth, passkeys, or managed identity can use the gateway or system browser and
OS security UI instead of a separately installed provider app.

This is an aspiration, not current functionality or a recommendation to uninstall apps today.
Some services may lack suitable APIs, require native apps or security interactions, or impose
platform, legal, or safety constraints. Exocortex should explain the limitation and hand off to
the required trusted interface without bypassing permissions or safeguards. Coverage expands
by verified, authorized integrations; success means more useful workflows completed in
Exocortex without an unnecessary app switch, not removing essential security controls.

## Graph-native configuration and access

| Concern            | Target model                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data and semantics | Assets and their relations, organized in [AssetSpaces](assetspace-sdk-topology.md); a user retains control of their knowledge.                                                                                                                                                                                                                        |
| Composition        | A [Profile](profile.md) declares which AssetSpaces are mounted. It is a composition mechanism, **not an ACL**.                                                                                                                                                                                                                                        |
| Authorization      | Authentication identifies a principal, application/device, and resource. A protected graph policy authoritatively determines effective reading and semantic command permissions. The server checks each operation and every effect, denies by default, and protects policy changes from self-escalation.                                              |
| Presentation       | [Layouts](../../packages/obsidian-plugin/docs/EXO_LAYOUT.md), queries, tabs, lists, charts, and action declarations form versioned semantic configuration. Clients render a negotiated, bounded set of supported components; the server supplies only authorized projections and command capabilities.                                                |
| Sharing            | A portable view or starter package can be reused by another user with its version and dependencies. Import is previewed and inactive until explicitly mounted and activated. Local bindings resolve against the recipient's graph. Sharing configuration never shares private instances, tokens, effective permissions, or authority to grant rights. |

A client must not infer permission from a visible button, a tool name, a mounted Profile, or a
shared layout. Unsupported components have a safe fallback. An unavailable command is omitted or
shown with a meaningful denial, and the server rechecks authorization when it is invoked. No
layout may provide executable remote code or bypass validation.

## Trust, continuity, and recovery

- Only send credentials to the selected, validated server/authorization context. Keep them in
  secure, endpoint-scoped storage; make reconnect, endpoint changes, account changes, and
  disconnect explicit. Never place personal endpoints or credentials in the distributed client.
- Make data ownership, hosting, local-only records, pending remote synchronization, confirmed
  persistence, and conflicts distinguishable. Never report a remote mutation complete when
  only a local or queued operation succeeded.
- Allow users to revoke a device or application, reconnect, and export their own knowledge
  through authorized paths. A revoked principal must not regain access through cached
  capability metadata or a copied layout.
- Provide a clearly marked, functional synthetic demonstration independent of any private
  server account for prospective users and reviewers. Distribution acceptance remains subject
  to Apple review; a staging or incomplete app is not a release candidate.

## Realization and evidence

| Phase                     | Outcome to demonstrate before proceeding                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Connection             | User-supplied MCP endpoint, negotiated protocol, mobile OAuth, read-only access, revocation, and explicit error states.                                                                   |
| 2. First graph experience | Real authorized graph projection, canonical portable layout rendering, and starter-package preview/activation.                                                                            |
| 3. Semantic action        | One end-to-end authorized write, with server-side policy and preconditions, idempotency/conflict behavior, and verified persistence/sync. Repeat with another principal and prove denial. |
| 4. New user path          | Provision an owned vault, identity, initial Profile, and chosen packages with clear deployment/ownership boundaries. Test both existing and new-user flows.                               |
| 5. Distribution           | TestFlight, release readiness, functional reviewer demonstration, App Review, and the unlisted distribution request.                                                                      |

The current read-only HTTP MCP and existing profile/layout engines are foundations, not evidence
that these phases have been completed. Specific mobile OAuth, policy, layout, write, and
provisioning contracts need their own reviewed specifications and verification.

Track onboarding completion, time to first useful authorized action (median and p90 by entry
path; five minutes is the target, not a measured result), funnel abandonment, authorization and
configuration failures, confirmed write/sync outcomes, and successful use without Telegram.
Collect the minimum evidence needed to evaluate these outcomes; onboarding telemetry must
not expose knowledge contents or credentials.
