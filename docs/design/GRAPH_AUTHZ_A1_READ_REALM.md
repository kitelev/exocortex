# A1: opt-in graph-authorized read realm and portable task-table View

Proposed requirements: [ReadRealmAuthorizedProjectionV1 and PortableTaskTableViewReadV1](https://github.com/kitelev/exoas-exo-reqs/pull/6) — 2383dd12-be64-5434-b995-546613b30bff and d04b0449-30be-5a00-947b-36220a698572.

Experimental read slice only: no production policy activation, permission changes, migration, or write tools. With no `--authz-read`, HTTP and stdio preserve existing behavior. A configured non-legacy OAuth realm is reserved and never falls back to an unfiltered handler.

## Trust/control plane

Existing OAuth owner/profile admission authenticates and limits the upper bound. The administrator pins an immutable bounded source snapshot, an owner-to-principal map, and an active graph revision. The optional owner-only JSON file is provided with `mcp --http --profiles … --authz-read …`. Version 1 fields:

- `realm`: exact existing non-legacy profile name, source and exo__Profile already bound by the existing profiles configuration.
- `policyDir`, `policyDigest`: private real directory containing only supported policy records and their revision (SHA-256 of canonical sorted JSON pairs of filename and file digest).
- `sourceManifest`, `sourceDigest`: owner-only real JSON file and SHA-256 of its exact bytes. Manifest v1 lists `{path,space,sha256}` for each approved file. Path `assetspaces/<owner>/<repo>/…/<full UUID>.md`; no symlink, hardlink, duplicate UID/path, unknown mount-space association or hash mismatch.
- `principals`: existing OAuth owner key to `{uid,view?}`. View selection `{uid,revision,active}` pins complete Layout/Block/NamedQuery exact bytes with the same pair digest. Distinct owners cannot bind the same principal. Preview does not activate.

Control paths must be disjoint from served vaults, sources, store and copies. Proposed A1 graph vocabulary (not a published TBox): authz__Policy (exact realm resource), authz__Principal, authz__ResourceSelector (exact space, class/asset or explicit allWithinSpace), authz__Rule (policy/principal/selector links, Allow/Deny, operations). ReadMetadata, ReadBody, Query and ExecuteNamedQuery; full UUIDs, unique records, exact keys, no ambiguous YAML/JSON, resolved references, default deny and deny overrides. A normal asset, layout or client cannot supply or activate policy, grant rights, or select another principal. Same-user host administrator and immutable snapshots are trusted; hostile concurrent OS-level writers, compromised host, constant-time isolation and generalized inference are out of scope.

## Projection and View

Canonical Profile resolution is the upper bound. Source preflight caps 8192 directory entries, 2048 Markdown files, 512 KiB per file and 64 MiB total; manifest 512 records/32 MiB. Only approved, bound and digest-matching source asset shapes enter a fresh private projection. All visible assets require the conservative intersection of ReadMetadata and Query. A1 handles Task label/class/UID and separately approved plain body; class-level Layout, query-table Block, and approved query-only NamedQuery. Unknown properties, references, unsupported classes and unsafe bodies are excluded. Plain body permission is not a secret scanner. A block referring to a denied/missing layout/query is excluded. Named query requires explicit ExecuteNamedQuery and read-only parser checks; no arbitrary client parameters. Some existing query assets have explanatory prose and are intentionally unsupported in A1.

All seven established read tools act on the physical projection, not a source query filtered afterwards. Existing sandbox and fixed CLI runner, no network, private HOME/tmp/cache, bounded heap, max 35s tool call, 4 MiB output, low priority. Source, credentials, control plane and other generations are denied. Mac standalone Node is required as for the existing strict profile sandbox; dynamically linked Homebrew Node fails closed. Linux tests HTTP/projection through an explicit test seam; no unsandboxed production fallback.

New `view_preview` and `view_read` accept no client-supplied query, principal or layout. Explicitly selected complete package is parsed through existing core Layout parser/assembler. Versioned descriptor has stable Layout/Block/NamedQuery UIDs, revision, activation and read-only capabilities. View execution returns the authorized named query's row order (use ORDER BY for deterministic ordering), capped block/answer rows and truncation. Sharing transfers neither data nor rights. No generic renderer, chart, action, edit, automatic mount, federation, App Store release or live deployment.

One protected request per realm at a time. Before computed output release the live OAuth grant, control revision, policy and manifest digest are rechecked; obsolete results discarded. Each projection/cache is discarded after use; existing startup sweep removes orphan generations. Active manifest pins source bytes; a new source revision requires new approved manifest revision. Do not deploy against mutable private live sources without independent review and separate approval.

## Verification

Build core, services and CLI using established workspace build scripts; then run packages/cli/tests/integration/mcp-authz-a1-2383dd12.integration.test.ts. Disposable synthetic Unix HTTP tests use actual CLI: two principals share a layout, different authorized Task rows; denied UID/body/references not projected; revoked grant suppresses in-flight output; legacy unchanged. Mac-only real narrowed sandbox axis verifies source denial. No live credentials or endpoints.
