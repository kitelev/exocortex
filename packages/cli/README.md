# @kitelev/exocortex-cli

Command-line interface for the Exocortex knowledge management system. Query and mutate an Obsidian vault as an RDF knowledge graph from the terminal — no Obsidian required.

## Installation

```bash
npm install -g @kitelev/exocortex-cli
```

Or run directly with npx (recommended — always resolves the published version):

```bash
npx @kitelev/exocortex-cli <command> [options]
```

The installed binary is named `exocortex-cli`. All examples below use the npx form.

## CLI v16 Surface

Since v16.0 (RFC 8e83442b) the CLI follows a Unix-style surface built around **five core verbs** — `find`, `apply`, `query`, `index`, `validate` — plus auxiliary commands retained from v15.

The following v15 verbs were **removed**: `batch`, `batch-repair`, `command`, `dyncommand`, `exoql`, `convert`, `sparql` (deprecated alias).

| Removed verb             | v16 replacement                                                                 |
| ------------------------ | ------------------------------------------------------------------------------- |
| `sparql query` / `exoql` | `query` (top-level)                                                             |
| `sparql index`           | `index` (top-level)                                                             |
| `command <name> <path>`  | `apply <cmd> [path]` — semantics live in vault-defined `exocmd__Command` assets |
| `dyncommand list`        | `find --class exocmd__Command`                                                  |
| `dyncommand exec`        | `apply` with `--dry-run` / `--yes` / `--input`                                  |
| `batch` / `batch-repair` | pipe `find` output into `apply` (multi-target stdin)                            |
| `convert`                | `query` with a CONSTRUCT query and `--format ntriples`                          |

**Documentation:**

- [CLI API Reference](docs/CLI_API_REFERENCE.md) — pointer to this README plus exit codes and JSON response contract
- [Versioning Policy](VERSIONING.md)
- [SPARQL Guide](docs/SPARQL_GUIDE.md) — complete query reference
- [SPARQL Cookbook](docs/SPARQL_COOKBOOK.md) — real-world query examples
- [Ontology Reference](docs/ONTOLOGY_REFERENCE.md) — available predicates

## Command Overview

| Command                                   | Purpose                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| [`find`](#find)                           | Select vault assets via SPARQL or class filter; prints file paths one per line     |
| [`apply`](#apply)                         | Apply a vault-defined `exocmd__Command` to one or more assets                      |
| [`query`](#query)                         | Execute a SPARQL query against the vault                                           |
| [`index`](#index)                         | Build or refresh the persistent triple cache                                       |
| [`validate`](#validate)                   | Validate vault files: `iri`, `schema`, `frontmatter`                               |
| [`classes`](#classes)                     | List vault classes or describe one class                                           |
| [`create`](#create)                       | Create a new vault asset with auto-generated UUID and frontmatter                  |
| [`card`](#card)                           | Print an asset's card: properties, body start, grouped buttons, relations          |
| [`resolve`](#resolve)                     | Resolve a UUID (full or partial) to a file path                                    |
| [`workflow`](#workflow)                   | List / show / validate workflow definitions                                        |
| [`recover`](#recover)                     | Detect and recover orphaned claude-child tmux sessions                             |
| [`scaffold`](#scaffold)                   | Scaffold homoiconic configuration assets (validation-check settings)               |
| [`audit`](#audit)                         | Regression-pattern audits (`co-location`, `ontology-imports`)                      |
| [`apply-profile`](#apply-profile)         | Apply an `exo__Profile` (mount-state filesystem mutation)                          |
| [`bootstrap`](#bootstrap)                 | Bootstrap a vault with the SDK floor AssetSpace                                    |
| [`assetspace-add`](#assetspace-add)       | Add a single AssetSpace to a vault by GitHub URL                                   |
| [`assetspace-remove`](#assetspace-remove) | Unmount a single AssetSpace from a vault (inverse of `assetspace-add`)             |
| [`store`](#store)                         | The device store of AssetSpace revisions: `fetch`, `stats`, `verify`, `gc`         |
| [`exosync`](#exosync)                     | Sync / pull / push the materialized AssetSpace set over the GitHub REST API        |
| [`exosync-parity`](#exosync-parity)       | Read-only ExoSync divergence report (M1/M2 parity check)                           |
| [`resolve-deps`](#resolve-deps)           | Resolve an AssetSpace's transitive `dependsOn` closure from the registry (CI gate) |

---

## Core Verbs

### find

Find vault assets via SPARQL — outputs vault-relative file paths one per line on stdout. Designed to compose with `xargs`, `apply`, or any other Unix tool.

```bash
npx @kitelev/exocortex-cli find --class ems__Task --vault ~/vault
```

**Options:**

| Option             | Default | Description                                                                                   |
| ------------------ | ------- | --------------------------------------------------------------------------------------------- |
| `--vault <path>`   | cwd     | Path to Obsidian vault                                                                        |
| `--sparql <query>` | —       | SPARQL SELECT query (must bind `?path`)                                                       |
| `--class <value>`  | —       | Filter by class label via the vault's `find__Alias` asset labelled `class` (e.g. `ems__Task`) |

Exactly one of `--sparql` or `--class` is required; they are mutually exclusive. `--class` requires a `find__Alias` asset with `exo__Asset_label: class` in the vault.

**Examples:**

```bash
# All tasks, raw SPARQL form
npx @kitelev/exocortex-cli find --vault ~/vault --sparql "
  SELECT ?path WHERE {
    ?s exo:Instance_class ems:Task .
    BIND(?s AS ?path)
  }"

# Compose with apply: archive every matching asset
npx @kitelev/exocortex-cli find --class ems__Task --vault ~/vault \
  | npx @kitelev/exocortex-cli apply <archive-command-uuid> --vault ~/vault --yes
```

### apply

Apply a vault-defined `exocmd__Command` to one or more vault assets. The command's semantics (precondition SPARQL ASK + grounding) live entirely in RDF assets in the vault.

```bash
npx @kitelev/exocortex-cli apply <cmd> [path] [options]
```

**Arguments:**

| Argument | Description                                                                           |
| -------- | ------------------------------------------------------------------------------------- |
| `<cmd>`  | UUID of an `exocmd__Command` asset, or its `exocmd__Command_cliName` slug             |
| `[path]` | Vault-relative path to the target asset; omit to read paths from stdin (one per line) |

**Options:**

| Option                 | Default | Description                                                                                                                                    |
| ---------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>`       | cwd     | Path to Obsidian vault                                                                                                                         |
| `--dry-run`            | off     | Evaluate precondition and preview; do not write                                                                                                |
| `--yes`                | off     | Skip destructive-command confirmation                                                                                                          |
| `--input <json>`       | —       | JSON object forwarded to the grounding as `userInput`; its declared REQUIRED keys are checked before the grounding runs (see below)            |
| `--seed <uuid>`        | —       | Deterministic UID seed for test/replay                                                                                                         |
| `--frozen-clock <iso>` | —       | Freeze clock to an ISO timestamp for test/replay                                                                                               |
| `--json`               | off     | Emit a machine-readable `{command,target,created:[…]}` envelope                                                                                |
| `--use-cache`          | off     | Load the triple store from the persistent cache (the next `--use-cache` process picks the mutation up as a delta) (#4264)                      |
| `--write-through`      | off     | With `--use-cache`: fold the mutation into the cache in this process so the next process is a plain hit; refused without `--use-cache` (#4264) |

**Behavior:**

- The precondition is evaluated per target; a non-passing ASK aborts before the grounding runs.
- When the command's grounding declares an `exocmd__Grounding_inputSchema`, a REQUIRED key it
  declares is checked **after the command resolves and its precondition passes, but before the
  grounding runs** — on the dry-run and the executing path alike (req `656bd2d9`). The refusal
  names the key, and fires only when nothing declared supplies it: the schema's own non-blank
  `defaultValue`, a `propertyDefault` / `inheritanceRule` / `serviceCallPayload` /
  `Grounding_isDefinedBy` anywhere in the grounding tree, or — for the engine-reserved `label` —
  a `labelTemplate` / `omitLabel`. A grounding that declares no schema is not checked at all.
- ⛤ A key the schema does NOT declare is **accepted**, by design: passing an extra property key
  through `--input` is a supported way to populate the asset a `create_instance` grounding builds
  (`--input '{"label":"…","ems__Effort_blocker":"[[uid]]"}'`). Only `label`, `body` and
  `plannedDate` are consumed by the engine itself rather than written as properties.
- Commands marked `exocmd__Command_destructive: true` refuse to run without `--dry-run` or `--yes`.
- Multi-target runs (stdin) use continue-on-error semantics and print a `N/M` summary; the exit code is `5` if any target failed.
- `--use-cache` (#4264): the triple store comes from `<vault>/.exocortex/cache/triples.json`
  (hit / delta / rebuild, same loader as `query --use-cache`) instead of a full vault parse.
  By default the mutating process leaves the cache file untouched (**delta-only**): the next
  `--use-cache` process folds the change in as its own delta (only the changed files + their
  referrers re-parsed), and its preconditions see the write. With `--write-through` the
  writer pays that delta itself right after the grounding executed, so the next process is a
  plain hit — worth it when readers outnumber writers (measured on the bot's 3-writer chain,
  delta-only is 1–3 s cheaper and 0.2–0.6 GB lighter in the writer; #4264 has the matrix).
  `--write-through` without `--use-cache` is refused (exit 2) before anything is applied.
  Best-effort: a write-through that cannot persist prints a `⚠ triple cache:` warning and
  leaves the exit code and stdout untouched; the next reader refreshes the cache itself. A
  change the delta cannot express (a TBox-form asset whose label / TBox-form alias set /
  class changed, a FileSpace declaration) is left to the next reader's rebuild. One stderr line per cache phase (`⚡ triple cache: hit`,
  `💾 triple cache: write-through persisted (N file(s) re-parsed)`); stdout is unchanged.
  Without the flag nothing is read from or written to the cache. On a cache built by
  `index` the store additionally carries the inferred layer (as `query --use-cache` does);
  use `index --no-inference` if a precondition must see the explicit graph only.

**Examples:**

```bash
# Single target
npx @kitelev/exocortex-cli apply 6e050240-58e9-4695-9dce-d73fc32cc1d7 \
  "tasks/abc-123.md" --vault ~/vault

# Preview without writing
npx @kitelev/exocortex-cli apply <uuid> "tasks/abc-123.md" --dry-run --vault ~/vault

# Pass userInput to a service_call grounding
npx @kitelev/exocortex-cli apply <uuid> "daily/2026-05-02.md" \
  --input '{"label":"Lunch — vegetable soup"}' --vault ~/vault

# Bulk: pipe a find selection through apply
npx @kitelev/exocortex-cli find --class ems__Task --vault ~/vault \
  | npx @kitelev/exocortex-cli apply <uuid> --vault ~/vault
```

### query

Execute a SPARQL query against the vault. Supports SELECT, ASK, and CONSTRUCT forms.

```bash
npx @kitelev/exocortex-cli query "SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10" --vault ~/vault
```

**Arguments:**

| Argument  | Description                                                                        |
| --------- | ---------------------------------------------------------------------------------- |
| `[query]` | SPARQL query string or path to a `.sparql` file (optional if `--template` is used) |

**Options:**

| Option                  | Default | Description                                                                                  |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `--vault <path>`        | cwd     | Path to Obsidian vault                                                                       |
| `--format <type>`       | `table` | Output format: `table`, `json`, `csv`, `ntriples`                                            |
| `--output <type>`       | `text`  | Response format: `text` or `json` (for MCP tools)                                            |
| `--timeout <duration>`  | `30s`   | Query timeout (e.g. `30s`, `5000ms`); env fallback `EXOCORTEX_SPARQL_TIMEOUT`                |
| `--dry-run`             | off     | Validate query syntax without executing (no vault loading)                                   |
| `--explain`             | off     | Show the optimized query plan                                                                |
| `--stats`               | off     | Show execution statistics, incl. the predicate-pruning line (also on a result-cache hit)     |
| `--no-optimize`         | —       | Disable query optimization                                                                   |
| `--use-cache`           | off     | Use the persistent triple cache (faster vault loading)                                       |
| `--demand-read`         | off     | Opt in to a verified fresh-cache predicate cut with `--read-only --use-cache --output json` |
| `--cache-ttl <seconds>` | `300`   | Query result cache TTL in seconds                                                            |
| `--no-cache`            | —       | Bypass the query result cache                                                                |
| `--template <name>`     | —       | Use a predefined query template                                                              |
| `--param <params>`      | —       | Template parameters (`key=value,key2=value2`)                                                |
| `--strict`              | off     | Fail on unresolved label-form wikilinks in property paths (sets `EXOCORTEX_SPARQL_STRICT=1`) |
| `--batch <file>`        | —       | Many named queries from a JSON file over ONE graph load — see [Batch mode](#batch-mode)      |

**Fresh-cache demand read (opt-in).** For a single basic-pattern read-only SELECT or ASK with named predicates, `--demand-read` may reduce peak memory by materializing only the verified predicate closure. It requires `--read-only --use-cache --output json`; otherwise the option is refused. Small caches (fewer than 32,000 raw records), dense cuts (over 50% of raw records), unsupported query forms/options or unreliable caches use the ordinary loader. The ordinary default is unchanged. The JSON `triplesScanned` remains the logical count of all raw explicit and inferred records inspected, not the materialized subset. This is not a memory bound or a fix for every stale-cache/index workload.

```bash
npx @kitelev/exocortex-cli query 'SELECT ?l WHERE { ?s exo:Asset_uid "00000000-0000-0000-0000-000000000001"; exo:Asset_label ?l }' \
  --vault /path/to/vault --read-only --use-cache --output json --demand-read
```

**Built-in templates:** `tasks-by-date`, `tasks-by-status`, `projects-active`, `concepts-by-domain`, `sleep-analysis`.

**Federated `SERVICE` is off by default.** Unless the process environment sets `EXOCORTEX_SPARQL_SERVICE` to exactly `on`, `1`, `true`, `yes` or `enabled` (case and surrounding spaces ignored), `SERVICE <endpoint> { … }` is refused without sending a request: in a graph pattern the query fails; inside `FILTER EXISTS`, `FILTER NOT EXISTS` or `BIND(EXISTS …)` it evaluates as an error (the row is dropped or the variable stays unbound). The same applies to preconditions evaluated by `resolve-buttons` and `apply`. In the Obsidian plugin it can be enabled only by starting Obsidian with the variable set; a runtime without an environment keeps it off. `run-query` rejects `SERVICE` outright, whatever the switch says.

**One vault per call.** The query store is built from the AssetSpaces mounted in `--vault` only (a vault is an environment; its profile decides what is mounted). The former `--also <path>` flag was removed in #3646. To query data your working vault does not mount — for example a cold archive AssetSpace — point `--vault` at a vault whose profile mounts it; no separate flag is needed.

**Examples:**

```bash
# Find all tasks
npx @kitelev/exocortex-cli query \
  "PREFIX exo: <https://exocortex.my/ontology/exo#>
   PREFIX ems: <https://exocortex.my/ontology/ems#>
   SELECT ?task ?label WHERE {
     ?task exo:Instance_class ems:Task .
     ?task exo:Asset_label ?label .
   }" --vault ~/vault

# Query an AssetSpace your working vault does not mount (e.g. a cold archive):
# run against a vault where it IS mounted — there is no extra-vault flag
npx @kitelev/exocortex-cli query "SELECT ?s WHERE { ?s ?p ?o }" --vault ~/vault-with-archive

# Template with parameters
npx @kitelev/exocortex-cli query --template tasks-by-date --param date=2026-01-15 --vault ~/vault

# Graph dump (CONSTRUCT) as N-Triples
npx @kitelev/exocortex-cli query "CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }" \
  --format ntriples --vault ~/vault > vault.nt
```

#### Batch mode

`query --batch <file>` answers many queries over **one** graph load (a single `query` call pays a full load
every time). The file is a JSON array of entries `{"name": "...", "sparql": "..."}`; names are unique and match
`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`. Any path except a directory is accepted. `/dev/stdin` (a pipe)
works however the CLI is started; `<(...)` works only when the CLI runs directly (the installed
`exocortex-cli` bin or `node dist/index.js`) — under `npx` the descriptor is not passed on and the batch is
refused with `cannot be read (EBADF)`, so use `/dev/stdin` or a file there.

```bash
cat > batch.json <<'EOF'
[
  {"name": "tasks", "sparql": "SELECT ?t WHERE { ?t exo:Instance_class ems:Task } LIMIT 5"},
  {"name": "areas", "sparql": "SELECT ?a WHERE { ?a exo:Instance_class ems:Area }"}
]
EOF
npx @kitelev/exocortex-cli query --batch batch.json --vault ~/vault --no-cache
```

**Output — NDJSON on stdout, progress and notices on stderr:**

- one `{"type":"result","name":...}` line per entry, in the order of the file:
  - success — `"ok":true` plus `"kind":"select"`, `"count"`, `"bindings"` (rows as `--format json` prints them)
    or `"kind":"construct"`, `"triples"`;
  - failure — `"ok":false`, `"error":{"type": ...}` with type `syntax`, `update-rejected`, `timeout`,
    `execution` or `load` (the timeout answer also carries the CLI's own message);
  - every line also carries `"durationMs"`; a successful one carries `"queryResultCacheHit"` (true / false);
- then one `{"type":"summary",...}` line: `queries`, `ok`, `failed`, `graphLoads` (0 or 1),
  `queryResultCacheHits`, `loadMode`, `loadDurationMs`, `triples`, `durationMs`.

**Reading it:**

- Tell lines apart by `"type"`, never by `"name"` — an entry may be called `summary`.
- Split on `"\n"` only (U+2028, U+2029 and U+0085 inside values are written as JSON escapes).
- **No summary line ⇒ the batch did not finish** (killed, out of memory). Re-run the entries that have no
  answer one by one (a single `query`, or a batch of one) and always put an external `timeout` over a batch.
- `--timeout` applies to each entry but does not interrupt a compute-bound query (bug `8fe905e9`): such a
  query can take the whole batch down with it, where a series of single calls would lose only that query.
- Each line is written to the pipe before the next entry starts, so answers already printed survive a kill.

**Semantics:** an entry that fails does not stop the batch; `INSERT DATA` / `DELETE DATA` entries are refused,
not executed; no error quotes the content of the batch file. With the result cache on, the vault signature is
computed once per batch and entries are served from (and stored to) the same cache a single `query` uses;
under `--no-cache` no signature is computed at all. A failed write to the result cache keeps the computed
answer (a warning on stderr). As for a single `query`, an edit behind a directory symlink inside the vault does
not invalidate cached answers within the TTL (the signature does not follow links) — use `--no-cache` there.
If the graph cannot be loaded, every entry that needs it answers `load` (one attempt per batch).

**Exit codes:** `0` — every entry succeeded; `5` — at least one entry failed; `2` — refused before start
(the file is not a valid batch, is a directory or cannot be read — only the errno code is shown — or an
incompatible flag); `3` — no batch file, or no vault; `1` — the reader closed stdout (no further entry runs).

**Flags:** `--batch` cannot be combined with a positional query, `--template`, `--param`, `--dry-run`,
`--explain`, `--stats`, `--output json` or `--format csv|ntriples`. Allowed: `--vault`, `--use-cache`,
`--no-cache`, `--cache-ttl`, `--timeout`, `--no-optimize`, `--strict`, `--format table|json` (ignored — the
batch always prints NDJSON).

**`run-query --batch <file>`** — the same mode for named queries (`query__NamedQuery` assets): entries are
`{"name", "uid", "currentAsset"?, "params"?, "paramsIri"?}` — the context of a single `run-query <uid>`
moves into each entry (`params` are literals, `paramsIri` and `currentAsset` are vault paths passed as IRIs).
Each answer carries the same data `run-query <uid> --format json` prints (`kind` plus `rows` / `result` /
`triples`). Error types add `not-found` (no such query, or it has no `sparql` block) and `unset-token` (the
body keeps a `$parameter` the entry did not fill — a typo would otherwise match every row); errors carry the
type only, never a message. `--batch` cannot be combined with a positional uid, `--current-asset`, `--param`,
`--param-iri` or `--output json`; `run-query` with neither a uid nor `--batch` exits 2.

### index

Build or refresh the persistent triple cache used by `--use-cache` consumers. The cache lives at `<vault>/.exocortex/cache/triples.json`.

**Validity and refresh (#4263).** The cache is keyed per file: it stores the mtime, the
size and the triples of every indexed `.md`. A `--use-cache` command compares that manifest
with a stat-walk of the vault, so an add / edit / delete anywhere under `assetspaces/**` is
detected (the vault root directory's mtime is no longer consulted). A small change is
refreshed incrementally — only the changed files and the files that refer to an added,
removed or alias-changed target are re-parsed, and the inferred layer `index` materialized
is recomputed when a touched file feeds an inference engine (class / superclass / type /
prototype), otherwise kept — while a legacy or corrupt cache, a TBox-form asset
(`prefix__Name` label or alias) that is added, one with a TBox-form label (or basename) that
is removed, or one whose referrer-visible projection (label, TBox-form alias set,
`exo__Instance_class`) changed, a FileSpace declaration change
or a diff above half the vault falls back to a full rebuild (#4277: a TBox-form asset
modified WITHOUT changing that projection — a `setting__SettingKey_datatype` edit, a body
edit — is an ordinary delta). A reader's rebuild inherits the inferred layer of the cache it
replaces when that cache carried one (#4277). The cache file is written atomically, so
concurrent commands never read a torn file. `index --force` always rebuilds; `query` reports
"♻️ Cache refreshed incrementally" on a delta and "🚀 Cache hit!" on a hit.

```bash
npx @kitelev/exocortex-cli index --vault ~/vault --stats
```

**Options:**

| Option            | Default | Description                                         |
| ----------------- | ------- | --------------------------------------------------- |
| `--vault <path>`  | cwd     | Path to Obsidian vault                              |
| `--output <type>` | `text`  | Response format: `text` or `json`                   |
| `--stats`         | off     | Show cache statistics after building                |
| `--force`         | off     | Force rebuild even if the cache is valid            |
| `--strict`        | off     | Fail on the first invalid IRI instead of skipping   |
| `--no-inference`  | —       | Disable RDFS `subClassOf` inference materialization |

### validate

Validate vault files. Parent command with `schema` and `vault` subcommands.

```bash
npx @kitelev/exocortex-cli validate <schema|vault> [options]
```

#### validate schema

Check frontmatter properties against the ontology (schema linting), or run SHACL-lite shapes validation with `--shapes-mode`. Exits `1` if violations are found.

| Option            | Default | Description                                                            |
| ----------------- | ------- | ---------------------------------------------------------------------- |
| `--vault <path>`  | cwd     | Path to Obsidian vault                                                 |
| `--output <type>` | `text`  | Response format: `text` or `json`                                      |
| `--staged`        | off     | Only validate git-staged `.md` files (for pre-commit hooks)            |
| `--use-cache`     | off     | Use the persistent triple cache                                        |
| `--shapes-mode`   | off     | Run SHACL-lite shapes validation instead of schema linting             |
| `--format <type>` | `text`  | Shapes-mode output format: `text`, `json`, `earl`                      |
| `--class <iri>`   | —       | Only validate assets whose `exo__Instance_class` matches this IRI/slug |

```bash
# Strict SHACL-lite validation of the whole vault
npx @kitelev/exocortex-cli validate schema --shapes-mode --vault ~/vault

# Pre-commit: lint only staged files
npx @kitelev/exocortex-cli validate schema --staged --vault ~/vault
```

#### validate vault

Run the vault-integrity checks enabled by validation-check `setting__Setting` instances (`scaffold validation-settings` creates them); `--all` runs every known check. Exits `1` if any enabled check fails or errors.

Checks: `uid-uniqueness`, `co-location`, `filename-uid`, `broken-links`, and `shacl` / `dag-ontology-imports` (not wired in the CLI yet — enabling them reports an error, never a silent pass).

`broken-links` (RFC dc99ef69) — a wikilink of a note (body, or a frontmatter value that is a link as a whole) that opens no file of THIS vault by the Obsidian rule: file name or path suffix, case-insensitive, anchor and alias cut off. Links in code and comments are not links; `[[#heading]]` of the same note and a `prefix__Name` equal to an asset label are not findings. Each finding names the note, the link text (`link`) and its kind (`kind`: `uuid`, `named-differently`, `uuid-prefix`, `label`, `prefix-name`, `bang`, `path`, `attachment`, `empty`, `text`); `--output json` adds a count by kind (`byKind`). The check is not scaffolded: it is red while any link is broken.

```bash
npx @kitelev/exocortex-cli validate vault --vault ~/vault --all --output json
```

---

## Auxiliary Commands

### classes

List all classes in the vault, or show details of one class. Alias: `describe-class`.

```bash
npx @kitelev/exocortex-cli classes --vault ~/vault
npx @kitelev/exocortex-cli classes ems__Task --vault ~/vault
```

| Argument / Option | Default | Description                                            |
| ----------------- | ------- | ------------------------------------------------------ |
| `[class-name]`    | —       | Optional class name to show details (e.g. `ems__Task`) |
| `--vault <path>`  | cwd     | Path to Obsidian vault                                 |
| `--format <type>` | `table` | Output format: `table` or `json`                       |
| `--output <type>` | `text`  | Response format: `text` or `json` (for MCP tools)      |
| `--use-cache`     | off     | Use the persistent cache (faster for repeated queries) |

### create

Create a new vault asset with auto-generated UUID, timestamps, and frontmatter. Resolves class short names to UUIDs and validates wikilinks in property values. The new asset is written as `<uuid>.md` into the folder of the ontology its `exo__Asset_isDefinedBy` names; failing that, next to the most siblings of the same class that share its anchor; failing that, into `01 Inbox/` — but only when the class has no home elsewhere. When it has one, `create` refuses (exit `2`, nothing written) and lists the homes with their anchors; `--allow-inbox` writes into `01 Inbox/` anyway and prints a warning. On success a JSON object `{uuid, path, label}` is printed to stdout.

```bash
npx @kitelev/exocortex-cli create --class ztlk__PermanentNote --label "My Note" --vault ~/vault
```

| Option                       | Default       | Description                                                                                                                                   |
| ---------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `--class <name>`             | **required**  | Class short name (e.g. `ztlk__PermanentNote`) or UUID                                                                                         |
| `--label <text>`             | **required**  | Human-readable label for the asset                                                                                                            |
| `--vault <path>`             | cwd           | Path to Obsidian vault                                                                                                                        |
| `--aliases <names...>`       | —             | Additional aliases for the asset                                                                                                              |
| `--property <key=value...>`  | —             | Property key-value pairs (repeatable)                                                                                                         |
| `--body <text>`              | —             | Markdown body content (use `-` to read from stdin)                                                                                            |
| `--body-file <path>`         | —             | Read body content from a file                                                                                                                 |
| `--dry-run`                  | off           | Preview the exact file content (stderr) without writing                                                                                       |
| `--created-by <uuid>`        | —             | Creator UUID; refused when it has no file in the vault (#4448)                                                                                |
| `--timezone <tz>`            | `Asia/Almaty` | Timezone for timestamps                                                                                                                       |
| `--skip-wikilink-validation` | off           | Skip wikilink existence validation                                                                                                            |
| `--validate`                 | off           | SHACL-lite conformance gate BEFORE writing (refuses a non-conformant asset)                                                                   |
| `--use-cache`                | off           | Cached vault load for `--validate`; the next `--use-cache` process picks the new asset up as a delta (#4264)                                  |
| `--write-through`            | off           | With `--use-cache`: fold the created asset into an existing cache in this process (next process = hit); refused without `--use-cache` (#4264) |
| `--allow-inbox`              | off           | Write into `01 Inbox/` even when the class has a home elsewhere and no anchor leads there; without it that case is refused with exit `2`      |
| `--uid <uuid>`               | random v4     | Give the new asset exactly this uid (lower-cased); idempotent — see below (req d30bb1c0)                                                      |
| `--uid-v5 <name>`            | —             | Derive the uid as UUIDv5 of `<name>` (namespace below); idempotent; mutually exclusive with `--uid` (req d30bb1c0)                            |

**Caller-chosen uid and idempotent create (req d30bb1c0).** `--uid` and `--uid-v5` let a caller
that records a fact with a natural identity (e.g. "this session started at that moment") derive the
asset's uid from that identity, so that a retry finds the asset instead of writing a duplicate.
`--uid-v5 <name>` computes UUIDv5 of `<name>` (exactly as given, not trimmed) in the namespace
`b0583179-2f68-5e4b-815d-6cfa990d9b04` (itself UUIDv5 of `https://exocortex.my/` in the RFC 4122
URL namespace), so the same uid can be computed without the CLI — in Python:
`uuid.uuid5(uuid.uuid5(uuid.NAMESPACE_URL, "https://exocortex.my/"), name)`.

The existing asset is looked up by the exact file name `<uid>.md`, then by `exo__Asset_uid` — not
by a file name that merely starts or ends with the uid; the lookup sees what the vault listing sees
(hidden folders skipped, `node_modules` included, a `<uid>.md` that is itself a link — even a dangling
one — and one directly inside a linked folder seen; the name comparison ignores case, so `<uid>.MD`
matches where the listing returns it: macOS and Windows). When one exists, nothing is written, the exit code is
`0` and the JSON is `{uuid, path, label, existed: true}` with the existing asset's path and label
(`label` is `null` when it has none). Otherwise the JSON carries `existed: false` (under `--dry-run`
nothing is written either). The write is exclusive: of two calls racing with the same uid, one
writes and the other reports it. The existing asset is not compared with the request. A malformed
`--uid`, the nil or max UUID, a blank or unencodable `--uid-v5` name and both flags together are
refused with exit `2`. Without either flag the output is `{uuid, path, label}` as before.

`--use-cache` governs the two places `create` touches the triple graph: the vault context
`--validate` loads (through the shared loader — hit / delta / rebuild instead of a full
parse) and, together with `--write-through`, the write-through of the new asset into an
EXISTING `.exocortex/cache/triples.json` after a real write (an absent cache is never built
by `create`; without `--write-through` the next `--use-cache` process picks the asset up as
a delta). The default `create` path parses no RDF, and SHACL shape loading
(`ShapeLoader.loadFromVaultFS`) is not covered by the flag.

```bash
# With custom properties and body from stdin
echo "# Content" | npx @kitelev/exocortex-cli create \
  --class ztlk__PermanentNote \
  --label "My Note" \
  --property "ztlk__Note_developedFrom=[[<uuid>]]" \
  --body - \
  --vault ~/vault
```

### create-batch

Create many assets from one JSON file in **one invocation** (issue #4347). Every item goes through the same pipeline as `create` — the same guards, class resolution, status default, wikilink validation and co-location — but the vault-wide scans `create` pays for (class index, TBox walk, shape load, anchor and neighbour resolution) run **once per invocation** instead of once per item. Measured on a 35K-file vault (2026-09-25): one `create` took 17–29 s and read every vault file 4 times; a `create-batch` of 1, 20, 200 or 2,000 items took 26–34 s and read every vault file 3 times, whatever the batch size.

```bash
npx @kitelev/exocortex-cli create-batch items.json --vault ~/vault
generate-items | npx @kitelev/exocortex-cli create-batch - --vault ~/vault --dry-run
```

`items.json` is a JSON array; each item maps onto the `create` flags:

```json
[
  {
    "class": "ems__Task",
    "label": "Exercise 1.1",
    "uid": "0b6a3c52-1f0e-4c3a-9d6e-6f1f4d7a2b10",
    "properties": { "exo__Asset_isDefinedBy": "[[<ontology-uid>]]" }
  },
  {
    "class": "ems__Task",
    "label": "Step 1",
    "aliases": ["First step"],
    "properties": {
      "ems__Effort_parent": "[[0b6a3c52-1f0e-4c3a-9d6e-6f1f4d7a2b10]]",
      "exo__Asset_relates": ["[[<uid-a>]]", "[[<uid-b>]]"]
    },
    "body": "# Step 1\n\nText.",
    "status": "Draft"
  }
]
```

| Item key     | `create` equivalent | Notes                                                                                                                                                                                                                         |
| ------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `class`      | `--class`           | **Required.** Short name or UUID                                                                                                                                                                                              |
| `label`      | `--label`           | **Required**                                                                                                                                                                                                                  |
| `uid`        | —                   | Optional caller-chosen identity (canonical lower-case UUID); omitted → generated anew each run                                                                                                                                |
| `aliases`    | `--aliases`         | Array of strings                                                                                                                                                                                                              |
| `properties` | `--property k=v`    | Object; a string / number / boolean value is one flag, an array is the key repeated (multi-value). A number is written as JavaScript prints it (`1.0` → `1`); an integer beyond 2^53 is refused — pass exact text as a string |
| `body`       | `--body-file`       | Taken verbatim — no `\n` escape expansion                                                                                                                                                                                     |
| `status`     | `--status <name>`   | `false` ⇔ `--no-status`                                                                                                                                                                                                       |
| `createdBy`  | `--created-by`      | Falls back to the batch-wide `--created-by`, then to the `create` default                                                                                                                                                     |
| `allowInbox` | `--allow-inbox`     | Boolean; any other type is refused. Wins over the batch-wide `--allow-inbox` (`false` withdraws it)                                                                                                                           |

| Option                       | Default       | Description                                                                             |
| ---------------------------- | ------------- | --------------------------------------------------------------------------------------- |
| `<file>`                     | **required**  | The JSON file, or `-` for stdin (read to the end, no time limit; a terminal is refused) |
| `--vault <path>`             | cwd           | Path to Obsidian vault                                                                  |
| `--dry-run`                  | off           | Plan and validate every item, preview each one's exact bytes (stderr), write nothing    |
| `--created-by <uuid>`        | —             | Creator for items that set no `createdBy`; must exist (#4448)                           |
| `--timezone <tz>`            | `Asia/Almaty` | Timezone for timestamps                                                                 |
| `--skip-wikilink-validation` | off           | Skip wikilink existence validation                                                      |
| `--allow-inbox`              | off           | As `create --allow-inbox`, for every item (per item: `"allowInbox": true`)              |
| `--yes`                      | —             | Accepted for symmetry (no-op)                                                           |

- **All-or-nothing.** Every item is planned and validated before the first write. If any item fails, **nothing** is written, stderr lists every failing item (`✗ item[<index>] "<label>": <reason>` — an item's first shape problem, or else its uid / anchor problems and its first planning failure) and the exit code is `2`. Messages from `create`'s own guards name the equivalent `create` flag. The filesystem is not transactional: an I/O error during the write phase stops the remaining writes, names the items already written and exits `5`.
- **Links inside the batch.** Give the target item a `uid` and link to it as `[[<uid>]]` (UUID form — a label-form link needs the target on disk); wikilink validation treats the batch's uids as existing. A `uid` that is malformed, repeated in the batch, or already the uid of an asset in the vault (by filename or by `exo__Asset_uid`) is refused — so re-running a file whose items carry `uid`s is refused instead of duplicating. ⚠ Items **without** `uid` get a fresh identity every run: re-running such a file creates them again.
- **Anchors must exist.** An `exo__Asset_isDefinedBy` that names another item of the same batch — or the item's own uid (a self-anchored ontology) — is refused, in every form the range guard resolves (wikilink, aliased, quoted or bare uid): the range guard and co-location read the anchor's file. Create the ontology first, in its own run.
- **Output.** On success stdout is one JSON array `[{uuid, path, label}]` in input order, and the command exits only after stdout and stderr have been flushed (safe to pipe); a reader that closes the pipe early (`| head`) does not change the exit code. `--dry-run` prints the planned mapping — for items without `uid` the uids are generated for that run. Diagnostics are prefixed with the item that raised them, printed once, and followed by the list of other items that raised them. `null` for an optional key means "absent"; a UTF-8 BOM is ignored.
- **Not in v1:** `--validate`, `--use-cache`, `--write-through` (run `validate schema --shapes-mode` after the batch); existing assets are never updated.

### card

Print an asset's card as one document — what the asset page shows, outside Obsidian: the asset (uid, path, display name, classes), every frontmatter property with its display label, the start of the body, the command buttons grouped by category with the flags a client needs to run them (req `5a88440e`), and the asset's relations by its Layout (req `66b5d674`).

```bash
npx @kitelev/exocortex-cli card <target> [--json] [--use-cache] [--show-hidden] [--body-chars <n>] [--query <uid>]... --vault ~/vault
```

| Argument / Option  | Default      | Description                                                                                                       |
| ------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `<target>`         | **required** | Vault-relative path to the asset (a `.md` file, not a link to a file), or its `exo__Asset_uid` (36 characters)    |
| `--vault <path>`   | cwd          | Path to Obsidian vault                                                                                            |
| `--json`           | off          | One JSON document `{asset, properties, body, buttons, relations}` instead of text; with `--query` also `queries`  |
| `--use-cache`      | off          | Load the triple store from the persistent cache (notes are not changed; the cache file may be rebuilt or updated) |
| `--show-hidden`    | off          | Also list the commands that bind but are hidden by their precondition                                             |
| `--body-chars <n>` | `500`        | Length of the body start in Unicode code points (an integer ≥ 0; anything else refuses)                           |
| `--query <uid>`    | none         | Run a `query__NamedQuery` asset for the target and add its rows as `queries` (repeatable; the 36-character uid)   |

What the document holds:

- **`asset`** — `uid`, `path`, `displayName` (the name `resolve-display-name` prints) and `classes` (the class label when the reference resolves, else the reference as written).
- **`properties`** — every frontmatter key in file order: `label` (the plugin's Properties-block label: short name, `<Class>.<name>` when two keys share it), `service` (`true` for `exo__Asset_uid`, `exo__Instance_class`, `exo__Asset_isDefinedBy`, `exo__Asset_createdAt`, `exo__Asset_updatedAt`, `exo__Asset_createdBy`, `aliases` — a list in code until the graph carries such a flag) and `values`. A value is `{kind, text, uid, path}`: `link` when the whole value is a wikilink (a resolved one carries the target's display name, uid and path; an unresolved one its alias or link text), `date` when its text is ISO 8601, otherwise `text` as written. An empty value gives `[]`; a list gives one value per item.
- **`body`** — `text` (the start of the body after the frontmatter, Markdown as written, never cut inside a character), `length` (the whole body in code points) and `truncated`.
- **`buttons`** — `groups` (`category`, `title`, `buttons`) of the visible commands, grouped by the plugin's command-panel rule; a button carries `id`, `label`, `cliName` (as in `resolve-inline-buttons`), `destructive` (`apply` refuses it without `--yes`), `confirmMessage`, `needsInput` (its grounding declares input fields, so the plugin opens a form) and `inputFields` (req `fec5d5b6`): the fields of that form, one per property of the input schema of the command's own grounding, in schema order — `name` (the key `apply --input` expects), `type` (`text`, `assetRef`, or the declared type such as `integer` / `date`; `null` if none), `label` (the `title`, otherwise the name), `required`, `defaultValue` (the static prefill as text, or `null`) and `targetClassUid` (the class a reference picker offers, or `null`). `needsInput` is true exactly when `inputFields` is non-empty; the steps of a composite grounding are not read (`apply` still refuses a call missing a required key declared there). `hidden` is empty without `--show-hidden`; with it, the hidden commands in resolver order with their `category` and `reason`.
- **`relations`** (req `66b5d674`) — the asset's relations by the rules the plugin draws them with, computed by the core (`buildAssetRelationsView`, req `48009c63`): `layoutUid` (the `exo__Layout` of the asset's classes, `null` when none), `blocks` (the Layout's `backlinks-table` and `query-table` blocks in `exo__LayoutBlock_order`, each with `uid`, `title`, `kind`, `rows` and `total` — the rows shown without the block limit; an empty block has `rows: []` and `total: 0`; a query block that cannot give rows carries `problem`) and `groups` (the default view by referencing property, `property: null` for body links: all incoming relations without a Layout, the remainder below a Layout that coexists with the default view, `[]` below a replacing one; archived, Trashed and Cancelled sources left out). A row is `{uid, path, name, classes, status, closed}`; in a block closed rows come last. A note is a relation when its own (explicit) triples link to the asset — a frontmatter value naming it by file name, uid, label, alias or bare `prefix__Name` is a relation by that property, any other link a body link; sources are taken in path order. The sources are the graph's links, so a link by label or alias counts here, while the plugin's sources are Obsidian's resolved links. A `query-table` block without `ORDER BY` lists its rows in the graph's order.

- **`queries`** (req `ab30f4c5`, only with `--query`) — one entry per flag, in flag order: `uid`, `columns` (the projected variables in declared order) and `rows`. The query runs read-only with `$currentAsset` = the target, over the same explicit graph as `relations`. A cell is `{kind, text, uid, path}` like a property value, or `null` when unbound: an asset is a `link` with its display name, uid and path (an enum value the graph names by a symbolic IRI included); a date written in the target's frontmatter has the text of the file, any other date — and a moment the target writes in two ways — the graph's form (`…000Z` for a date-time without a zone); a date of another asset that is the same moment as a date of the target takes the target's text; of two assets with one `prefix__Name` label a cell shows the one the target links to, otherwise the first in path order. A query that cannot give rows — an unknown uid, not a SELECT, a `$parameter` other than `$currentAsset`, a parse error — has no rows and carries `problem`; the card is still printed with exit code 0. There is no time limit per query.

The button set is the one `resolve-inline-buttons` prints for the same target. One call loads the vault graph once. With `--use-cache` one stderr line names the load mode, and stdout is the same as without the flag. A missing target, a folder, a file whose name does not end in `.md`, a symbolic link to a file, any other path the vault walk does not load (a hidden folder, a folder link it does not follow), a target outside the vault, an unknown uid, a uid declared by two files, an invalid `--body-chars` and a `--query` that is not a uid exit non-zero; with `--json` stdout then holds the error as JSON and no card. The command changes no note (a `--use-cache` run may rebuild or update the cache file). The relations are computed in the same call, over the explicit triples of the same graph. Not in the card: ready-made value options for an input field, running commands (that is `apply`).

### resolve-inline-buttons

Print the inline command button-set the plugin would render for an asset — binding-match (Layer A, class hierarchy) ∩ precondition-eval (Layer B). Alias: `resolve-buttons`. The authoritative button-visibility oracle (issue #3833): strictly more complete than `apply <cmd> --dry-run`, which checks the precondition only.

```bash
npx @kitelev/exocortex-cli resolve-inline-buttons <target> [--json] [--show-hidden] [--use-cache] --vault ~/vault
```

| Option           | Default | Description                                                                                                               |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>` | cwd     | Path to Obsidian vault                                                                                                    |
| `--json`         | off     | Structured `{target, classes, prototype, visible[], hidden[]}` instead of text                                            |
| `--show-hidden`  | off     | Also list commands that bind but are hidden by their precondition                                                         |
| `--use-cache`    | off     | Load the triple store from the persistent cache (notes are not changed; the cache file may be rebuilt or updated) (#4264) |

With `--use-cache` one stderr line names the load mode (`⚡ triple cache: hit` / delta / rebuild); the stdout document is the same as without the flag, except that a cache built by `index` also carries the inferred layer (see `apply --use-cache`).

A missing target, a folder, a file whose name does not end in `.md`, a symbolic link to a file, any other path the vault walk does not load (a hidden folder, a folder link it does not follow) and a target outside the vault exit non-zero; with `--json` stdout then holds the error as JSON and no button set. The command changes no note (a `--use-cache` run may rebuild or update the cache file).

### resolve

Resolve a UUID (full or partial, minimum 4 hex characters) to a file path. Exits `1` if the UUID is not found.

```bash
npx @kitelev/exocortex-cli resolve a1b2c3d4-e5f6-7890-abcd-ef1234567890 --vault ~/vault
npx @kitelev/exocortex-cli resolve a1b2 --partial --format path --vault ~/vault
```

What a UUID resolves to:

- A file **named** after the UUID (`<uuid>.md`, `<uuid> - title.md`) wins, alone, and is found without reading any file.
- When no file name carries it, the asset whose frontmatter **declares** it (`exo__Asset_uid`) is returned — a note named by title, a daily note named by date. A UUID that only appears in another property or in the body is not a match. The reported `uuid` is the declared one.
- Without `--partial`, the argument has to be the whole UUID or a leading part of it up to a dash (`resolve a1b2c3d4`), for a file name and for a declared UUID alike.
- With `--partial`, the files whose name contains the fragment and the assets that declare a UUID containing it are listed together.

A UUID that is a file name costs one directory walk. A UUID no file is named after costs one short read per file on top of it (about 2.5 s on a 74,000-file vault). Hidden folders are not searched, and symlinked files and folders are not followed.

| Argument / Option | Default      | Description                                                         |
| ----------------- | ------------ | ------------------------------------------------------------------- |
| `<uuid>`          | **required** | Full or partial UUID: a file name, else a declared `exo__Asset_uid` |
| `--vault <path>`  | cwd          | Path to Obsidian vault                                              |
| `--format <type>` | `uri`        | Output format: `uri`, `path`, or `json`                             |
| `--output <type>` | `text`       | Response format: `text` or `json` (for MCP tools)                   |
| `--partial`       | off          | Match partial UUIDs (returns all matches)                           |

A file named after **another** UUID than the one it declares is searched last, and only when nothing else matched, with or without `--partial`: that step reads the head of every remaining file.

### scaffold

Scaffold homoiconic configuration assets. Currently exposes one subcommand, `validation-settings`, which materializes the five validation-check `setting__Setting` instances (`uid-uniqueness=true`, `filename-uid=true`, the rest `false`) co-located in the chosen ontology's folder, so `validate vault` has an enabled-set to read (RFC f402002b; `filename-uid` — RFC dc99ef69: a file named `<UUID>.md` whose `exo__Asset_uid` is another uid).

```bash
npx @kitelev/exocortex-cli scaffold validation-settings \
  --vault ~/vault-2025 \
  --ontology <ontology-uid>
```

| Option             | Default      | Description                                                           |
| ------------------ | ------------ | --------------------------------------------------------------------- |
| `--vault <path>`   | **required** | Vault root directory                                                  |
| `--ontology <uid>` | **required** | UID of the ontology whose folder the check settings are co-located in |
| `--output <type>`  | `text`       | Response format: `text` \| `json`                                     |

---

## Vault Management Commands

### audit

Audit the vault for regression patterns. Parent command with subcommands.

#### audit cycles

Check direct declarations in one local vault. Run the full audit on a materialized vault containing all three populations. For a descriptor registry, select the level present there.

```sh
exocortex-cli audit cycles --vault ~/vault
exocortex-cli audit cycles --vault ./registry --level assetspace --check
exocortex-cli audit cycles --vault ~/vault --level profile --output json
```

Each level uses its own predicate. The default `all` checks `assetspace` (`exo__AssetSpace_dependsOn`), `profile` (`exo__Profile_imports`) and `ontology` (`exo__Ontology_imports`) in order. Every declared import counts, including self-imports. Body links and derived dependencies are ignored. Qualified vault-relative references resolve only at their exact paths; a missing path is never repaired by a matching basename elsewhere. Bare names retain unique label/alias/basename resolution. On POSIX a literal backslash is part of a filename, not a path separator. This command reads local Markdown only and makes no repairs. Hidden entries, template paths and node_modules are excluded. Every other symbolic link beneath the selected root (file, directory, dangling, any extension) is reported by relative path as a symbolic-link diagnostic, making the audit BROKEN without following, reading or enumerating the target. Known cycles from ordinary files remain visible. The selected root itself may be a path alias; this is a static snapshot check, not a sandbox against concurrent filesystem replacement.

The report shows one real closed path per cyclic strongly connected component. The members and internal edges identify the entire group even when the path visits a subset. Use `--check` for compact text in CI. It preserves the verdict and JSON. Successful text goes to stdout, failures to stderr. `--output json` writes one document to stdout with `schemaVersion: 1`, `vaultPath`, `verdict`, `clean`, `levels` and `diagnostics`. Each level includes counts, diagnostics and components with UID/label/path members, UID witnesses and source/target edges.

| Exit | Meaning |
| --- | --- |
| 0 | OK. Every selected level has descriptors and is acyclic. |
| 1 | FAIL. At least one cycle was found in a complete audit. |
| 2 | BROKEN. A selected population is empty, a declaration cannot be resolved uniquely, or input could not be read or parsed, including an in-scope symbolic link. Known cycles remain visible. |
| 3 / 4 / 5 | Fatal vault path, access or operation error respectively. |

Invalid option values exit 2. Usage errors can exit before an audit starts. Gate CI on zero and inspect the JSON verdict for completed audits.

#### audit co-location

Detect asset–ontology co-location violations: any asset not located in the folder of its `exo__Asset_isDefinedBy` ontology file. Fail-open with skip accounting — exits `0` when there are no violations (skips are still reported), `1` when one or more violations exist.

```bash
npx @kitelev/exocortex-cli audit co-location --vault ~/vault
```

Both subcommands: `--vault <path>` (**required**), `--output text|json` (default: `text`).

### apply-profile

Apply the specified `exo__Profile` (mount-state filesystem mutation): materialize the profile's effective AssetSpace set and tear down the rest. Requires `--yes` in headless mode — without it the command prints the plan decision and exits `0` without mutating.

```bash
npx @kitelev/exocortex-cli apply-profile <profile-uid> --vault ~/vault --yes --verbose
```

| Argument / Option | Default      | Description                                                                       |
| ----------------- | ------------ | --------------------------------------------------------------------------------- |
| `<profile-uid>`   | **required** | Target Profile UID                                                                |
| `--vault <path>`  | **required** | Path to Obsidian vault                                                            |
| `--yes`           | off          | Confirm apply (headless safety override)                                          |
| `--verbose`       | off          | Print the plan summary to stderr before deciding                                  |
| `--ref <branch>`  | `main`       | Git ref to pull when materializing AssetSpaces                                    |
| `--token <pat>`   | —            | GitHub PAT for private-repo materialization (or env `GITHUB_TOKEN` / `GH_TOKEN`)  |
| `--offline`       | off          | Make no network request: every AssetSpace comes from the device store (see below) |

Refuses (exit `5`) when profile resolution is degraded or the plan would strip the TS-floor AssetSpaces. Use `find --class exo__Profile` to list available profiles.

**Removing an AssetSpace needs zero unsent edits.** An AssetSpace that leaves the profile over a hard edge (`tbox`) is removed only when every file of its folder is on the remote. Synced files (`.md` outside `.local.` and `.conflict.`; every file of a file space) are compared, with no request, with the vault's sync watermark of the repository — or, without one, with the stored revision the vault's mount base records; an edited, added or deleted file refuses the whole switch before any change and names the repository and up to five paths (a deleted one with the warning that a sync would delete it on the remote too), and so does a folder with no base to compare with. A file sync never sends (`.local.`, `.conflict.`, a non-`.md` file) must be shown to be on the remote as it is: by a complete stored revision of the repository; else, online and on GitHub, by the remote tree of the watermark's commit and then of the mount base's commit (paths and blob shas only, at most two trees; a failed request or a truncated listing refuses); offline, or on another host, only a complete stored revision proves it (`store fetch`). Operating-system litter (`.DS_Store`, `Thumbs.db`, `desktop.ini`) is ignored; a file that cannot be read and a symbolic link refuse. The removals run under the vault's lock (the one `exosync sync` and a mount take; a lock held past its wait refuses the switch before the first move). The folder is then moved to `.exocortex/removing/` (one rename), checked once more there and only then deleted: a file not on the remote that appeared meanwhile moves it back and stops the switch, and a new folder at the mount path stops it with both kept — do not sync the vault until that is resolved, or the sync deletes on the remote what the new folder lacks. The next run deletes a copy an interrupted removal left after its check and names one it left before (it is never deleted), leaves alone a copy whose removal still runs, and names a copy it cannot delete. Run `exosync sync` first. Parked (`reference`) AssetSpaces are moved aside as before.

**`--offline`.** No branch head, commit, archive or blob is requested, and no token is needed. Every AssetSpace the switch brings back comes from the store of the vault's audience: the revision the vault's watermark records, else the one its mount base records, else the most recently stored complete revision. Offline, the vault's own record stands in for the token's access check: an AssetSpace this vault never mounted or synced is refused (mount it once with the network). Any AssetSpace without a stored revision — or one whose stored directory is missing or holds other files or sizes than its manifest, or a vault that is not registered in the store — refuses the whole switch before any change. The output names each offline revision and where it was chosen from, and warns when it is not the watermark's. Parks, unparks and removals need no network and run offline as they are. `--ref` has no effect offline.

### bootstrap

Bootstrap a vault with the SDK floor AssetSpace (`exo`). Pulls tarballs from public GitHub repos, extracts to `assetspaces/`, and writes `.gitmodules`. Only `--exo` is required; `--exocmd` (the optional UI-command library) is opt-in.

```bash
npx @kitelev/exocortex-cli bootstrap \
  --vault ~/new-vault \
  --exo https://github.com/kitelev/exoas-exo \
  --exocmd https://github.com/kitelev/exoas-exocmd
```

| Option           | Default      | Description                                                                                                                                                                            |
| ---------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>` | **required** | Path to the target vault                                                                                                                                                               |
| `--exo <url>`    | **required** | Public GitHub URL of the exo TBox AssetSpace                                                                                                                                           |
| `--exocmd <url>` | —            | Optional GitHub URL of the exocmd UI-command AssetSpace; omit for a bare SDK/headless vault                                                                                            |
| `--ref <branch>` | `main`       | Branch ref to pull from                                                                                                                                                                |
| `--token <pat>`  | —            | GitHub PAT for private repos (or env `GITHUB_TOKEN` / `GH_TOKEN`); optional — anonymous for public repos. With `--platform gitlab`: the GitLab token (or env `GITLAB_TOKEN`), required |
| `--platform <p>` | `github`     | `gitlab` for a self-hosted GitLab project `https://<host>/<group>/<repo>` (see below)                                                                                                  |
| `--pull-only`    | off          | Reader mode: list the repository in `.exocortex/exosync-pull-only` after the mount                                                                                                     |
| `--json`         | off          | Emit result as JSON                                                                                                                                                                    |

**GitLab (`--platform gitlab`).** The project must be `https://<host>/<group>/<repo>` (one group, no subgroups) on GitLab 15.10 or newer, with a `main` branch that has at least one commit. The token is `--token` or `GITLAB_TOKEN` (`GITHUB_TOKEN` / `GH_TOKEN` are never sent to it). The mount goes through GitLab REST v4; its commit SHA becomes the base of the first `exosync sync`. The device's expected host is pinned in `.exocortex/exosync-host` on the first GitLab mount (another pinned host is refused before any request). A GitLab address without `--platform gitlab` is refused, never rewritten to github.com. `exosync push` / `sync` write each repository's changes to GitLab as one commit (`POST repository/commits`, every file base64; resolved conflicts waiting in the outbox go as a commit of their own): a file another device changed since this run read the branch makes GitLab refuse the commit, and ExoSync re-reads, merges and retries as on GitHub; a commit body above 20 MiB is refused before it is sent — ExoSync cannot split it, so put the large files on GitLab by hand (`exosync pull` keeps bringing the remote changes meanwhile). Writing needs a token with the `api` scope; a `read_api` (Reporter) token gets a refusal naming the write right and the reader mode below. The token value, the GitLab token families (`glpat-`, `glcbt-`, `gldt-`, `glrt-`, `glptt-`, `glft-`, `gloas-`) and the credential of a project address typed as `https://<user>:<token>@<host>/…` are masked in the errors, progress lines, run log and `--json` documents of the exosync commands, `bootstrap` and `assetspace add`; a file that carries a GitLab token is skipped from the push of a sync and quarantined with a redacted copy, like a GitHub token; a resolved conflict waiting in the outbox whose chosen content carries a secret (a GitHub or GitLab token, a private key) is not sent either — it leaves the outbox, the choice stays on disk and the path goes back to the normal sync (a conflict opens again; a clean merge stays a local change the push scan keeps off the remote), and a warning names the path and every kind of secret found. The API base comes from the platform and host (`https://<host>/api/v4`) — there is no api.github.com default for a GitLab source.

**Reader mode (`--pull-only`).** The mounted repository is listed in `.exocortex/exosync-pull-only` (created if absent; a repository already listed is not added twice). `exosync` never pushes a listed repository, and a pull overwrites its local edits with the remote version, naming each path on stderr. A list that does not parse refuses the flag before any request. A group name may contain a dot (`my.group/repo`), but not as its first character.

### assetspace-add

Add a single AssetSpace to an existing vault by public GitHub URL. Pulls a tarball, extracts to `assetspaces/<folder>/`, and updates `.gitmodules`. The default folder name is derived from the URL (`exoas-pmbok` → `pmbok`).

```bash
npx @kitelev/exocortex-cli assetspace-add \
  --vault ~/vault \
  --url https://github.com/kitelev/exoas-pmbok-ontology
```

| Option            | Default      | Description                                                                                                                                                                            |
| ----------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>`  | **required** | Path to the target vault                                                                                                                                                               |
| `--url <url>`     | **required** | Public GitHub URL of the AssetSpace                                                                                                                                                    |
| `--folder <name>` | URL-derived  | Local folder name under `assetspaces/`                                                                                                                                                 |
| `--ref <branch>`  | `main`       | Branch ref to pull from                                                                                                                                                                |
| `--token <pat>`   | —            | GitHub PAT for private repos (or env `GITHUB_TOKEN` / `GH_TOKEN`); optional — anonymous for public repos. With `--platform gitlab`: the GitLab token (or env `GITLAB_TOKEN`), required |
| `--platform <p>`  | `github`     | `gitlab` for a self-hosted GitLab project — as for `bootstrap`                                                                                                                         |
| `--pull-only`     | off          | Reader mode — as for `bootstrap`                                                                                                                                                       |
| `--json`          | off          | Emit result as JSON                                                                                                                                                                    |

### assetspace-remove

Unmount a single AssetSpace from a vault — the inverse of [`assetspace-add`](#assetspace-add). Strips the AssetSpace's `.gitmodules` stanza and deletes its mount folder. TS-floor AssetSpaces (`{exo}`) are refused (removing the floor would self-brick the engine).

```bash
npx @kitelev/exocortex-cli assetspace-remove \
  --vault ~/vault \
  --folder assetspaces/kitelev/exoas-pmbok-ontology
```

| Option            | Default      | Description                                                                                                            |
| ----------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>`  | **required** | Path to the target vault                                                                                               |
| `--folder <path>` | —            | Vault-relative mount path to unmount (e.g. `assetspaces/kitelev/exoas-pmbok-ontology`). Takes precedence over `--url`. |
| `--url <url>`     | —            | Public GitHub URL of the AssetSpace — derives the canonical mount path (parity with `assetspace-add`).                 |
| `--json`          | off          | Emit result as JSON                                                                                                    |

Provide exactly one of `--folder` or `--url`.

### store

The device store of AssetSpace revisions (RFC `daa1988f` phase 1): a revision is kept once per device for its audience, so it is downloaded once. `store fetch` fills it, and so does every mount and pull of a vault bound to an audience. The store lives in `~/.exocortex/store` (`--store-root` or `EXOCORTEX_STORE_ROOT` move it) with **one root per audience** (personal, work, shared, public): a vault is bound to its audience on its first `store fetch --audience <name>`, and the binding never changes. A revision is addressed by `<host>/<owner>/<repo>@<full commit sha>` and kept as a read-only directory tree `revs/<host>/<owner>/<repo>/<sha>/` plus a manifest `<sha>.json` (every file with its git blob sha and size, the commit's tree id) written last; a new revision of a repository already stored starts as a clone of the newest one plus the changed files (copy-on-write where the volume supports it — APFS on macOS; elsewhere a byte copy). Host, owner and repository are case-insensitive; a stored tree holds regular files only. `gc` reads every registered vault's records first and refuses — removing nothing — when one of them cannot be read.

**Mounting through the store.** `assetspace add`, `bootstrap` and `apply-profile` mount through a staging folder under the vault lock (a mount takes it alone; `exosync` runs share it with each other): the files are placed in `.exocortex/staging/<owner>/<repo>/`, renamed into the mount folder in one step, and the sync watermark is replaced last (only where the vault already had one). For a vault bound to an audience the revision comes from that audience's store — the remote is still asked for the branch head and its commit, which also checks the token's access; a revision already stored costs no archive and no blob request. A mount that stops part-way leaves a marker that both sync gates (CLI and plugin) honour by skipping the repository; the next mount or `exosync` run, under the same lock, completes it (the folder is in place) or rolls it back. `exosync pull` and `sync` add a revision to the store when the repository is clean after the pull.

```bash
npx @kitelev/exocortex-cli store fetch kitelev/exoas-exo --vault ~/vault --audience personal
npx @kitelev/exocortex-cli store stats
npx @kitelev/exocortex-cli store verify            # exit 1 when a stored file differs from its manifest
npx @kitelev/exocortex-cli store gc --keep 2 --dry-run
```

| Subcommand     | What it does                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch <repo>` | Resolve `--ref` (default `main`) to its full commit sha and store that revision for the audience of `--vault`; a stored revision costs no archive  |
| `stats`        | Repositories, revisions, files and size per audience                                                                                               |
| `verify`       | Re-hash every stored file against its manifest; names altered, missing and extra files                                                             |
| `gc`           | Remove revisions no registered vault records (watermark, mount base) beyond the newest `--keep` per repository (default 2); `--dry-run` lists them |

`<repo>` is `owner/repo`, a `https://github.com/<owner>/<repo>` URL, or — with `--platform gitlab` — a GitLab project URL. `stats`, `verify` and `gc` take `--audience <name>` or `--vault <path>` to narrow to one audience; all take `--json`.

### exosync

ExoSync over the REST API of each space's host — GitHub, or GitLab REST v4 for a vault bound to a GitLab host (mounted with `--platform gitlab`, see [bootstrap](#bootstrap)) — the CLI counterpart of the plugin's **`Exocortex: Sync`** command (RFC `4e4dc453` Phase B). Syncs the **materialized** AssetSpace/FileSpace set against each space's repository; no `git` binary required. Three direction subcommands share the same options. See [docs/exosync.md](../../docs/how-to/exosync.md) for the full sync model, merge layer, and conflict quarantine.

```bash
npx @kitelev/exocortex-cli exosync sync --vault ~/vault --token-from-gh   # full pull→merge→push
npx @kitelev/exocortex-cli exosync pull --vault ~/vault --token-from-gh   # apply remote only
npx @kitelev/exocortex-cli exosync push --vault ~/vault --token-from-gh   # send local delta only
```

| Subcommand | Description                                                                       |
| ---------- | --------------------------------------------------------------------------------- |
| `sync`     | Full pull → merge → push cycle for every materialized repo                        |
| `pull`     | Apply remote changes only (nothing leaves the device; local changes re-derive)    |
| `push`     | Send the local delta only (remote changes pin to re-derive on the next pull/sync) |

All three accept:

| Option                      | Default      | Description                                                                                                                                                                                                             |
| --------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>`            | **required** | Vault root path                                                                                                                                                                                                         |
| `--config-dir <name>`       | `.obsidian`  | Obsidian config dir name (watermark location)                                                                                                                                                                           |
| `--token <pat>`             | —            | GitHub PAT (or env `GITHUB_TOKEN` / `GH_TOKEN`). Prefer `--token-from-gh`. For a vault bound to a host other than github.com: the GitLab token (or env `GITLAB_TOKEN`); `GITHUB_TOKEN` / `GH_TOKEN` are not used there. |
| `--token-from-gh`           | off          | Resolve the PAT via `gh auth token` (github.com only; refused for any other host)                                                                                                                                       |
| `--json`                    | off          | Print the full per-repo result array as JSON — the only thing on stdout; diagnostics go to stderr                                                                                                                       |
| `--api-base <url>`          | —            | GitHub API base (testing)                                                                                                                                                                                               |
| `--no-conditional-requests` | off          | Do not send `If-None-Match` on Git Data reads (a 304 costs no primary quota)                                                                                                                                            |
| `--no-object-cache`         | off          | Do not serve immutable git objects (commits/trees/blobs) from the local cache                                                                                                                                           |
| `--repo <owner/name>`       | every repo   | Limit the run to this materialized repo (repeatable; `owner/name` or `owner/name#branch`). Runs with different `--repo` on one vault are **not** safe in parallel (shared watermark/cache files)                        |

Exit codes: `0` all clean · `1` at least one repo unresolved/errored · `2` vacuous (no materialized AssetSpaces found).

> ⚠ Do not run the CLI sync while the plugin is mid-sync on the same vault — the in-flight guard is per-process (watermark write is last-writer-wins across processes).

### exosync-parity

Read-only ExoSync divergence report (RFC `4e4dc453` Phase E, M1/M2). Compares the materialized sync units against their remote heads **without writing** — useful for verifying that a vault is in sync, or auditing a parallel-run.

```bash
npx @kitelev/exocortex-cli exosync-parity --vault ~/vault --token-from-gh
```

| Option                      | Default      | Description                                                                                                                                                                                                             |
| --------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--vault <path>`            | **required** | Vault root path                                                                                                                                                                                                         |
| `--config-dir <name>`       | `.obsidian`  | Obsidian config dir name (watermark location)                                                                                                                                                                           |
| `--token <pat>`             | —            | GitHub PAT (or env `GITHUB_TOKEN` / `GH_TOKEN`). Prefer `--token-from-gh`. For a vault bound to a host other than github.com: the GitLab token (or env `GITLAB_TOKEN`); `GITHUB_TOKEN` / `GH_TOKEN` are not used there. |
| `--token-from-gh`           | off          | Resolve the PAT via `gh auth token` (github.com only; refused for any other host)                                                                                                                                       |
| `--json`                    | off          | Print the full round record as JSON — the only thing on stdout; diagnostics go to stderr                                                                                                                                |
| `--api-base <url>`          | —            | GitHub API base (testing)                                                                                                                                                                                               |
| `--no-conditional-requests` | off          | Do not send `If-None-Match` on Git Data reads (a 304 costs no primary quota)                                                                                                                                            |
| `--no-object-cache`         | off          | Do not serve immutable git objects (commits/trees/blobs) from the local cache                                                                                                                                           |

Exit codes: `0` in parity · `1` divergence found · `2` vacuous (no materialized sync units).

### resolve-deps

Resolve an AssetSpace repo's transitive `dependsOn` closure from the central registry and print dependency clone URLs (issue #3513). Primarily used by the **per-AssetSpace SHACL CI gate** to materialize dependent TBox before validation.

```bash
npx @kitelev/exocortex-cli resolve-deps \
  --registry ./exoas-registry \
  --self kitelev/exoas-ems-ontology
```

| Option              | Default      | Description                                                                                                                    |
| ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `--registry <path>` | **required** | Path to a checked-out central registry (`kitelev/exoas-registry`)                                                              |
| `--self <id>`       | **required** | Identity of the calling repo: an `owner/repo` slug (matches GitHub's `github.repository`), a full git URL, or a bare namespace |
| `--format <type>`   | `urls`       | Output format: `urls` (one clone URL per line) or `json` (full diagnostics)                                                    |
| `--strict`          | off          | Exit non-zero (`2`) when `self` is not registered, instead of validating standalone                                            |

---

## Exit Codes

All commands use standardized exit codes following Unix conventions (`src/utils/ExitCodes.ts`):

| Code | Constant                   | Description                                     |
| ---- | -------------------------- | ----------------------------------------------- |
| `0`  | `SUCCESS`                  | Command completed successfully                  |
| `1`  | `GENERAL_ERROR`            | General error (catch-all)                       |
| `2`  | `INVALID_ARGUMENTS`        | Invalid command-line arguments or options       |
| `3`  | `FILE_NOT_FOUND`           | File or directory not found                     |
| `4`  | `PERMISSION_DENIED`        | Permission denied (file system access)          |
| `5`  | `OPERATION_FAILED`         | Command execution failed (business logic error) |
| `6`  | `INVALID_STATE_TRANSITION` | Invalid asset state transition                  |
| `7`  | `TRANSACTION_FAILED`       | Atomic operation could not complete             |
| `8`  | `CONCURRENT_MODIFICATION`  | File changed during operation                   |

Validation commands (`validate schema`, `validate vault`, `audit co-location`, `audit ontology-imports`) exit `1` when issues/violations are found, for CI/pre-commit integration.

## Structured JSON Responses

Commands that accept `--output json` (e.g. `query`, `classes`, `resolve`, `index`, `validate`, `workflow`, `audit`) emit a structured response envelope for MCP tools and automation:

```json
{
  "success": true,
  "data": {},
  "meta": { "durationMs": 45, "itemCount": 3 }
}
```

On error:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_FILE_NOT_FOUND",
    "category": "validation",
    "message": "File not found: tasks/missing.md",
    "exitCode": 3,
    "recovery": { "message": "...", "suggestion": "..." }
  }
}
```

Error categories: `validation`, `permission`, `state`, `internal`. The full `ErrorCode` enum and response interfaces live in `src/responses/StructuredResponse.ts`; see [CLI API Reference](docs/CLI_API_REFERENCE.md) for the code tables.

## Architecture

The CLI is an ESM package (`"type": "module"`) that consumes the `exocortex` core package (RDF, SPARQL, services) through Node.js adapters:

```
packages/cli/
├── src/
│   ├── index.ts                 - Commander program: registers all commands
│   ├── adapters/                - FileSystemVaultAdapter, NodeFsAdapter
│   ├── commands/                - One module per command (find, apply, sparql-query, ...)
│   ├── services/                - CLI-side services (class resolution, archive, profile apply)
│   ├── cache/                   - Persistent triple cache (.exocortex/cache/triples.json)
│   ├── templates/               - Built-in SPARQL query templates
│   └── utils/                   - ErrorHandler, ExitCodes, prefix injection
└── dist/                        - Bundled output (esbuild)
```

## Requirements

- Node.js >= 18.0.0
- A vault with Exocortex-compatible markdown files (YAML frontmatter with `exo__*` properties)

## Development

```bash
# Install dependencies (run from the monorepo root)
npm install

# Build
npm run build

# Run locally
node dist/index.js --help

# Watch mode
npm run dev
```

## License

MIT
