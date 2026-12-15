# ExoSync — GitHub-backed vault sync

> RFC `4e4dc453` (Phases A1/A2/A3, B, C2) · PRs #3457, #3459, #3460, #3461, #3462

ExoSync synchronizes the **materialized AssetSpace/FileSpace set** of a vault
directly against the spaces' GitHub repositories over the REST API. It needs no
Obsidian Sync subscription and no `git` binary — pull, merge and push all run
through HTTP (`requestUrl` in the plugin), so the same path works on desktop
and iOS. The engine itself
(`packages/core/src/services/sync/SyncEngine.ts`) is platform-free; all
platform specifics (file access, credential storage, SHA-1, transport) are
injected ports composed by the plugin in
`packages/obsidian-plugin/src/infrastructure/adapters/SyncDepsFactory.ts`.

## How to use

1. **Configure a PAT.** Settings → Exocortex → _Profile: GitHub PAT_. The
   token is stored under the key `pat` in
   `.obsidian/plugins/exocortex/data.local.json` (`LocalSecretsStore`) — the
   `.local.` infix keeps it out of Obsidian Sync replication, and it is never
   committed. A fine-grained PAT with a per-repository allowlist scoped to
   your space repos is recommended. The sync engine is rebuilt from the
   currently stored PAT on every invocation, so a newly saved PAT is honoured
   without a reload.
2. **Run `Exocortex: Sync`** from the command palette (command id
   `exosync-sync`). The command is registered on both platforms,
   unconditionally; without a PAT it shows a "configure PAT" notice instead
   of hiding.

One run syncs every repo of the sync unit, children-before-parents (deeper
mount paths first), best-effort: one failing repo never blocks the rest. A
summary notice reports `pushed / pulled / merged / quarantined` counts;
per-repo warnings and details go to the developer console (`[ExoSync] …`).

### From the CLI (desktop)

The same sync runs from `@kitelev/exocortex-cli`, driving the identical
platform-free `SyncEngine` over `node:fs` ports instead of `vault.adapter`:

```bash
exocortex exosync sync  --vault <path> --token-from-gh   # full pull→merge→push
exocortex exosync pull  --vault <path> --token-from-gh   # apply remote only
exocortex exosync push  --vault <path> --token-from-gh   # send local delta only
```

The token resolves like `exosync-parity` / `exosync`
(`--token-from-gh` → `--token` → `GITHUB_TOKEN` / `GH_TOKEN`). The CLI writes
the same `exosync-watermarks.local.json` the plugin uses, so the two share one
base. Exit codes: `0` all clean · `1` at least one repo unresolved/errored ·
`2` vacuous (no materialized AssetSpaces found). For a read-only divergence
check without writing, use `exosync-parity`.

With `--json` (`exosync sync|pull|push` and `exosync-parity` alike) the result —
the per-repo array or the round record — is the **only** thing on stdout, so a
caller can read stdout whole (`json.load`, `jq .`). Every diagnostic line (run
header, `warn:` lines, `--repo:` lines, refusals, and — `exosync-parity` only —
the `[ExoSync …]` telemetry) goes to stderr, written before the document;
`exosync sync|pull|push --json` print no telemetry at all. A refused run leaves
stdout empty. Read
the two streams separately: a caller merging them (`2>&1`) gets the document
in one piece only while the stderr written before it fits the pipe buffer
(64 KiB); a larger stderr may interleave with it.

> ⚠ The engine's D11 in-flight guard is per-process: do NOT run the CLI sync
> while the plugin is mid-sync on the same vault (watermark write is
> last-writer-wins across processes).

### What gets synced

The sync unit is collected from vault declarations
(`collectSyncRepoSpecs`): every asset whose `exo__Instance_class` references
`exo__AssetSpace` or `exo__FileSpace` (UUID-form wikilink), that has an
`exo__AssetSpace_source` (or legacy `_git`) of the form
`https://github.com/<owner>/<repo>`, and whose derived mount folder
(`assetspaces/<owner>/<repo>`) currently exists on disk. Unmounted spaces are
skipped silently; other source forms are skipped with a warning. The branch
is fixed to `main` (`SYNC_BRANCH`).

Within an AssetSpace only UID-bearing markdown participates: `*.md`, minus
any path containing the `.local.` infix (device-local artifacts) or
`.conflict.` (quarantine copies). This allowlist is applied symmetrically —
local snapshot, remote diff, pull-apply and delete-inference — so excluded
paths can never corrupt or be corrupted. FileSpaces sync **every** file
byte-exact instead (see below).

### Pull-only repos (read-only on this device)

A device can declare some repos **read-only** (req c0810b83) — for example a
bot vault whose instructions repo must never be changed by the bot. List them
in the device-local file `<vault>/.exocortex/exosync-pull-only`, one
`owner/repo` per line (`#` comment lines and blank lines are ignored; matching
is case-insensitive and a trailing `.git` is dropped):

```text
# instructions are authored elsewhere — this device only mirrors them
kitelev/exoas-bot-instructions
```

For every listed repo:

- `exosync push` and the push phase of `exosync sync` never send it — the
  repo's outcome is `skipped-pull-only` and the exit code stays `0`;
- `exosync pull` and the pull phase of `exosync sync` make the mount folder a
  **mirror of the remote head**: locally edited files are overwritten, local
  extra files are deleted, missing files are written back. Nothing is merged,
  quarantined, pinned or queued for push. The affected paths are listed on
  stdout (`pull-only mirror (local changes overwritten by the remote head):
restored …; added …; removed …`) and, one per line, on stderr
  (`[ExoSync pull-only] <owner/repo>: restored <path>`);
- `exosync-parity --json` marks the repo `"pullOnly": true` (the human report
  tags its line `[pull-only]`).

A line that is not of the form `owner/repo` refuses the whole run with exit
`2` before any request, naming the line number and its content — a broken list
must never silently unprotect a repo. A listed repo that is not materialized on
the device only produces a warning (on stdout and stderr; under `--json` on
stderr only). No file ⇒ behaviour
exactly as before. The plugin's Sync / Pull / Push commands read the same file.

Trust boundary and limits:

- The protection covers every writer whose change would leave the device
  through ExoSync's sync cycle (CLI `exosync push` / `sync`, the plugin's Sync /
  Pull / Push commands, queued conflict resolutions). The plugin's «Push current
  knowledge pack» command does not read the list (its dirty-set is never filled
  today, so it pushes nothing). The list itself and the rest of the
  device-local state (`.exocortex/`, the plugin's `.local.` stores) are trusted
  configuration: a process with arbitrary file access on the device can remove
  the line, forge cached refs or plant symlinks. The asset-mutating CLI
  commands address assets, not these files (`set-body` / `set-property` /
  `remove-property` refuse a non-asset path).
- A mount folder emptied of every file reads as not materialized and is not
  refilled by `pull`.
- In a FileSpace, a remote file above the size cap is not fetched, so its local
  copy is left as is (warned).
- Plugin only: Obsidian's adapter lists paths normalised (`\` → `/`, NFC). A
  NFC/NFD difference is bridged, but a local file whose name contains `\` cannot
  be addressed through the adapter — on desktop the run fails loudly, on mobile
  the file may be reported removed while it stays. The CLI (the bot path) lists
  names as stored and removes such a file.

## Sync model

Per repo, one cycle is **pull → conflict check → merge → push**, orchestrated
around the pre-existing write primitive `restCreateCommit`
(`packages/core/src/infrastructure/github/restCommit.ts`) — the GitHub
**Git Data API** 4-call chain: `GET git/refs/heads/{branch}` → `POST
git/trees` (multi-file, atomic) → `POST git/commits` → `PATCH
git/refs/heads/{branch}` with `force: false`. Reads use the same API family
(`githubRepoReader.ts`: refs, commits, trees, blobs). Binary files are
uploaded as base64 blobs (`POST git/blobs`) and enter the tree by SHA — plain
git content, no LFS.

- **Watermarks** (`FileWatermarkStore`). The 3-way base is a per-device,
  per-repo snapshot of the remote tree at the last fully-synced commit
  (`lastSyncedSha`, `rootTreeSha`, file list with blob SHAs and asset uids),
  stored in `.obsidian/plugins/exocortex/exosync-watermarks.local.json`. It
  is never trusted blindly: the stored root tree SHA is validated against
  the actual remote commit before any diff; a mismatch (backup restore,
  history rewrite, corrupt store) yields a `full-conflict` result and
  touches nothing.
- **Change detection** (`ChangeDetector`). Local identity is
  `exo__Asset_uid` from frontmatter where present: a renamed asset (same
  uid, new path) classifies as a modify with a `basePath`, not delete+add;
  uid-less files match by path; duplicate uids on disk degrade to path
  identity with a warning.
- **First sync.** Asset mode: the watermark bootstraps only when the local
  tree is _exactly_ identical to the remote head (fresh mount); any
  divergence is a `full-conflict` — nothing is overwritten. File mode builds
  a synthetic base from already-identical blobs and lets every divergence
  resolve through the remote-wins layer.
- **Convergence without CAS.** The write primitive has no expected-head
  parameter; a concurrent push surfaces as HTTP 422 on the final `PATCH`
  and the engine re-pulls, re-checks and retries, capped at 3 retries.
  After the cap, the contended files go to **terminal quarantine** and the
  watermark is not advanced (everything re-derives next sync). A residual
  race window (commit landing between the conflict check and the
  primitive's own ref read) is detected post-push and reported as a
  warning — the previous version stays recoverable from git history.
- **Pull-apply safety.** Remote changes land on disk only after the push
  succeeded, through atomic writes (temp file + rename), with a TOCTOU
  guard: a file the user edited mid-sync is skipped and _pinned_ in the
  watermark so the divergence re-derives next sync instead of being
  silently reverted. Unsafe remote paths (`..`, absolute, backslash) are
  refused.
- **Exclusion guards.** One sync/apply operation at a time: a second `Sync`
  invocation reports busy, a sync started during a profile apply (or
  vice-versa) refuses, and a repo that is not fully materialized (folder
  missing/empty, staging dir allocated, apply in flight) is skipped — with
  deletes never inferred from local absence.
- **CLI mounts and the vault lock.** `assetspace add`, `bootstrap` and
  `apply-profile` take the vault's lock alone (`.exocortex/exosync.lock`);
  `exosync sync|pull|push` runs take it together (one entry each in
  `.exocortex/exosync.shared/`), so concurrent runs on one vault still work
  side by side while no mount runs beside them. A holder left by a dead
  process is taken over or cleared; a live one is waited for —
  `EXOCORTEX_VAULT_LOCK_WAIT_MS`, default two minutes — and then named in the
  refusal. A CLI mount stages its files in
  `.exocortex/staging/<owner>/<repo>/` behind a marker
  `.exocortex/staging/<owner>/<repo>.json`; while the marker exists both the
  CLI and the plugin skip that repository. The next locked mount or `exosync`
  run completes an interrupted mount (the folder is in place: its watermark
  is recorded) or rolls it back (the staging and the marker are removed).

## Merge layer (AssetSpaces)

Overlapping local + remote changes on the same uid or path are conflicts.
Convergent cases (identical edit, both-sides delete, identical rename) are
consumed silently. Real conflicts go through `GatedStructuredMerger`:

- **Frontmatter** — per-key 3-way merge. Multi-valued keys (any side an
  array: `aliases`, `exo__Asset_relates`, `exo__Instance_class`, …) merge as
  set-union with base-tombstones: a value removed on one side stays removed,
  values added on either side survive. Scalar keys follow the classic 3-way
  rule; a key changed differently on both sides is a conflict. A merge that
  would strip _all_ `exo__Instance_class` values via crossed tombstones is
  refused.
- **Body** — structured section merge, explicitly not last-write-wins. The
  body splits at ATX headings (code-fence-aware); per-section 3-way; a
  section modified on both sides falls back to paragraph-level `diff3`, then
  line-level `diff3` (git's granularity). Overlapping edits of the same
  region are a conflict. A section whose heading disappeared on both sides
  while each side has a new heading of its own is a conflict too: sections
  are matched by heading text, so a heading renamed differently on each side
  cannot be told from an unrelated delete + add, and keeping both would hold
  the section twice. Heading changes the keys cannot pair at all — a rename
  onto a heading the base already has (renumbering), a heading put over or
  taken off existing text, a rename against a delete — are caught on the
  output, paragraph by paragraph: a base paragraph the merge would keep more
  times than the two sides' own additions account for, or — held once in the
  base — keep after one side deleted it, is a conflict. Counts cannot tell a move from a delete plus an
  identical re-add, so these conflict too: a paragraph moved on one side and
  deleted on the other, and a paragraph deleted on both sides and written
  again — by one side, or by each side in its own place (a journal entry
  pruned on both devices, each appending its own entry with the same `---`).
  The unit is a whole paragraph: a renamed section whose only paragraph (a
  table, a dense list) was also edited still merges against a delete.
- **SHACL merge-gate** (`MergeShaclGate`) — validates the merged candidate
  with the existing SHACL-lite validator before it may ship: intrinsic
  violations (minCount/maxCount/datatype) always gate; `sh:class` range
  checks gate only for references resolvable inside the mounted scope
  (open-world: a ref into an unmounted space is not a violation). A gated
  merge quarantines both versions instead of shipping. _Note: the gate
  module ships in the core package, but the plugin's Phase B composition
  does not wire it yet (`SyncDepsFactory` marks it a follow-up) —
  unresolvable merges still quarantine._

Anything the merger cannot resolve — delete-vs-modify, ambiguous multi-remote
overlap, unparseable frontmatter, conflicting scalar edits — is never
guessed: it goes to quarantine.

## FileSpaces (attachments)

An `exo__FileSpace` (class UID `aad8913e-5e9f-4047-879d-93cc46befd52`,
onto-RFC `18808c73`) is a git-backed space of opaque blobs:

- **Indexer skip.** `FileSpaceDiscovery` turns FileSpace declarations into
  folder-exclusion prefixes for the RDF indexer — content inside a FileSpace
  mount is never parsed, never enters the triple store, never SHACL-checked.
  The skip is derived from the `rdf:type` declaration, not hardcoded paths,
  and reacts live to declaration create/edit/delete/rename. The declaration
  asset itself must live _outside_ its mount folder.
- **Sync.** Every file syncs byte-exact (no `.md` restriction; the
  `.local.`/`.conflict.` infix exclusions still apply). No uid identity —
  blobs match by path. Pushes go through base64 blob upload; binary content
  never round-trips through string decode.
- **Conflicts: deterministic remote-wins.** Opaque blobs cannot merge, so
  the remote version lands on disk and the losing **local** version is
  preserved byte-exact in quarantine, in the device-local conflict cache (see
  [Conflict quarantine](#conflict-quarantine)). Local-delete vs remote-change
  restores the remote with nothing to quarantine. Because the losing bytes
  exist nowhere else, the destructive apply is withheld unless the cache write
  succeeded.
- **Size cap.** Files over 30 MiB (default `maxFileBytes`) are excluded
  symmetrically on both sides with a warning, and pinned so that a file
  crossing back under the cap derives as a conflict, never as a blind push.

## Conflict quarantine

Conflict entries are kept in a device-local conflict cache
(`LocalConflictCacheStore`), a single JSON file at
`.obsidian/plugins/exocortex/exosync-conflicts.local.json`. There is no
quarantine repository to configure, in the plugin or the CLI. Design points:

- Each entry holds the repo, path, reason, first-quarantine timestamp and the
  base / local / remote contents (the losing local bytes of a FileSpace
  conflict are stored base64-encoded).
- The `.local.` infix keeps the file out of ExoSync and Obsidian Sync, so
  entries never leave the device and are not visible on other devices.
  Contents are stored byte-exact, except that an entry created by the secret
  scan holds a redacted copy.
- Conflicting AssetSpace paths stay untouched on disk and are pinned in the
  watermark — the conflict re-derives on every sync until resolved. Resolve it
  with the `Exocortex: Resolve sync conflicts` command, or with
  `exocortex exosync quarantine list` and
  `exocortex exosync quarantine resolve <path> --take local|remote|file`.
  FileSpace conflicts are settled by remote-wins and are not offered there.
  A conflict that resolves convergently is removed from the cache
  automatically.

## Security

- **PAT storage** — per-device only: `data.local.json` (plugin), key `pat`;
  never in `data.json`, never in the vault, never committed. The CLI-side
  push path resolves its token from `gh auth token` (OS keychain).
- **Secret scan** (`secretScan.ts`) — every push payload is scanned for
  GitHub classic tokens (`ghp_/gho_/ghu_/ghs_/ghr_…`), fine-grained tokens
  (`github_pat_…`) and private-key blocks. Any finding refuses the _whole_
  push (a partial set could ship an inconsistent asset graph); the report
  names the path and pattern kind, never the secret. In file mode,
  UTF-8-decodable contents still scan; true binary is skipped (secret
  patterns are text-shaped — documented residual).
- **Redaction everywhere** — error details, warnings and notices pass
  through the PAT redactor (`GitHubRestClient.redactTokens`) as
  defence-in-depth.

## Limitations and troubleshooting

- **Deletes and renames are pushed.** A local delete leaves the remote in the
  next `push` / `sync`; a rename adds the new path and removes the old one in
  the same commit. A path is reported as `deferredDeletes` and re-surfaces on
  the next run when the run only pulls, when the change it belongs to
  conflicted, when the push did not complete, or when it would remove every
  remaining file of a repo (GitHub cannot create an empty tree). Remote deletes
  are applied locally.
- **`auth-required`** — HTTP 401, or 403 without rate-limit markers: the
  PAT is expired, revoked or under-scoped; never treated as success. A
  fine-grained PAT that _can_ see the repo but lacks the **Contents**
  permission gets **403 «Resource not accessible by personal access
  token»** → `auth-required` (also on the watermark base lookup, #4234).
  A fine-grained PAT whose _repository allowlist omits_ the private repo
  gets **404** from GitHub (existence-hiding), never `auth-required` — the
  same answer a deleted/renamed repo gives, and the same answer a visible
  repo gives when it has no `main` branch (ExoSync syncs `main` only; a repo
  created with `master` lands here), so the engine cannot tell the three
  apart. On every path (first sync, the cached steady-state head prefetch,
  and the base-commit lookup — which probes the head ref once before
  trusting a 404, #4236) it surfaces as `error` with the detail
  «`<owner>/<repo>@main` is not reachable … check the token's repository
  allowlist first». Only when the repo IS visible and the base commit alone
  is unknown does the sync report `full-conflict — base-mismatch` (a
  genuinely rewritten / GC'd base).
- **Rate limits** — every transport call is wrapped in exponential backoff
  with jitter (default 3 retries, 1 s base) on HTTP 429 / 403-rate-limit.
  After the retries the repo's cycle fails warn-not-block.
- **Conditional reads** (#3975) — `git/refs`, `git/commits` and `git/trees`
  are re-read with `If-None-Match`; an unchanged resource answers **304**, and
  GitHub does not charge the primary rate limit for one. Measured 2026-09-26:
  25 conditional requests moved `x-ratelimit-used` by +7 (background noise)
  against +24 for the same 25 unconditional ones. The ETag store sits beside
  the watermark (`exosync-etags.local.json`, device-local, Sync-excluded).
  Fail-open throughout: no ETag, an unreadable or corrupt store, or a 304
  whose body is no longer remembered all fall back to an ordinary
  unconditional read — a 304 is never handed on as an empty success. Disable
  with `--no-conditional-requests` or `EXOCORTEX_EXOSYNC_CONDITIONAL=0`.
  ⛤ Composes with the cache below. Written as the path a REQUEST takes:
  `engine → object cache → conditional request → GitHub`. The cache answers
  first, because an object it already holds costs no request at all; only
  what it cannot serve (mutable refs, an unseen SHA) is worth a conditional
  round trip. (Stating the direction matters: the wrapping order is the
  mirror image — `wireConditionalRequests` wraps the raw transport and
  `wireObjectCache` wraps that — so an arrow diagram with no direction named
  reads correctly either way and therefore says nothing.)
- **Immutable-object cache** (#4410) — `git/commits/{sha}`, `git/trees/{sha}`
  and `git/blobs/{sha}` are content-addressed, so a SHA that has been read once
  is served from a local store and costs **no request at all** on any later
  read. The store is **device-wide**
  (`$EXOCORTEX_EXOSYNC_CACHE_DIR`, else `$XDG_CACHE_HOME/exocortex/…`, else
  `~/.cache/exocortex/exosync-objects`), so an AssetSpace mounted in several
  vaults is downloaded once rather than once per vault. Measured on an idle
  21-repo parity: 42 of its 83 requests are those commits+trees.
  Mutable `git/refs` is never cached. Bounded by LRU
  (`$EXOCORTEX_EXOSYNC_CACHE_MAX_BYTES`, default 256 MiB; `0` means "store
  nothing"); a stored entry whose content no longer hashes to its SHA fails
  **that repo's cycle** loudly rather than being applied — other repos in the
  same run are unaffected. Each run reports what the cache saved on an
  `[ExoSync objects]` line. Disable with `--no-object-cache` or
  `EXOCORTEX_EXOSYNC_CACHE=0`.
- **`full-conflict`** — first sync over a diverged tree, or a watermark
  whose base commit no longer matches the remote. Nothing is touched;
  align the local tree with the remote (or clear the watermark file) and
  re-sync.
- **`retry-exhausted`** — a concurrent writer kept moving the branch
  through all 422 retries; contended files are in quarantine, the
  watermark did not advance, everything re-derives next sync.
- **Watermark kind-flips** — a repo whose declaration changed between
  AssetSpace and FileSpace refuses (file→asset) or rebuilds its base
  through the file-mode first-sync layer (asset→file).
- **Notes named `*.local.*.md`** never sync (substring exclusion) —
  symmetric on both sides, so nothing corrupts; they are simply not
  synced.

## Source map

| Module (`packages/core/src/`)                                  | Role                                                                                      |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `services/sync/SyncEngine.ts`                                  | pull→merge→push orchestrator, retry loop, watermark advance                               |
| `services/sync/ChangeDetector.ts`                              | uid/path 3-way change detection vs the watermark base                                     |
| `services/sync/StructuredMerger.ts` + `diff3.ts`               | frontmatter + section/paragraph 3-way merge                                               |
| `services/sync/GatedStructuredMerger.ts` + `MergeShaclGate.ts` | merge layer composition + SHACL gate                                                      |
| `services/sync/LocalConflictCacheStore.ts`                     | device-local conflict cache (quarantine sink)                                             |
| `services/sync/QuarantineResolver.ts`                          | manual conflict resolution (plugin + CLI)                                                 |
| `services/sync/FileWatermarkStore.ts`                          | per-device watermark persistence                                                          |
| `services/sync/CredentialStore.ts`                             | PAT port contract + auth-failure detection                                                |
| `services/sync/secretScan.ts` / `transportBackoff.ts`          | push refusal on secrets / rate-limit backoff                                              |
| `services/sync/githubRepoReader.ts`                            | Git Data API read helpers                                                                 |
| `services/sync/immutableObjectCache.ts`                        | content-addressed cache for commits/trees/blobs (#4410)                                   |
| `services/sync/conditionalRequestCache.ts`                     | If-None-Match / ETag on refs, commits, trees (#3975)                                      |
| `services/sync/spaceSpecCore.ts`                               | shared sync-unit classification (plugin + CLI, one parser)                                |
| `services/sync/ParityValidator.ts` + `assetSemanticCompare.ts` | Phase E M1/M2 parity harness ([parallel-run doc](../explanation/exosync-parallel-run.md)) |
| `services/FileSpaceDiscovery.ts`                               | FileSpace → indexer-exclusion prefixes                                                    |
| `infrastructure/github/restCommit.ts`                          | the 4-call commit+push write primitive                                                    |

Plugin wiring: `packages/obsidian-plugin/src/infrastructure/adapters/SyncCommands.ts`
(palette handler) and `SyncDepsFactory.ts` (engine composition over
`vault.adapter`, WebCrypto SHA-1, `requestUrl` transport).

## References

- RFC `4e4dc453` — ExoSync (vault asset)
- onto-RFC `18808c73` — `exo__FileSpace` (Phase 5 = indexer skip)
- PRs: [#3457](https://github.com/kitelev/exocortex/pull/3457) (A1 engine),
  [#3459](https://github.com/kitelev/exocortex/pull/3459) (A2 merge + gate),
  [#3460](https://github.com/kitelev/exocortex/pull/3460) (A3 quarantine /
  credential / watermark stores),
  [#3461](https://github.com/kitelev/exocortex/pull/3461) (Phase B plugin
  command), [#3462](https://github.com/kitelev/exocortex/pull/3462) (C2
  FileSpaces)
- Related docs: [profile.md](../explanation/profile.md) (mount-state apply — the
  materialized set ExoSync syncs),
  [settings-homoiconization.md](../explanation/settings-homoiconization.md) (ExoSync Phase
  D: settings as vault assets),
  [exosync-parallel-run.md](../explanation/exosync-parallel-run.md) (Phase E: parallel-run
  mode + M1/M2 validation harness)
