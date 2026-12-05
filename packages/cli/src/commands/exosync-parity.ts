/**
 * `exocortex exosync-parity` — ExoSync M1/M2 parity report from the CLI
 * (RFC 4e4dc453 Phase E / E1 — parallel-run validation harness).
 *
 * Read-only desktop probe over the SAME platform-free `ParityValidator`
 * the plugin runs after every sync round: compares the vault's
 * materialized sync units against their remote heads (cross-device parity
 * by rendezvous transitivity — see the validator docstring).
 *
 * Strictly read-only by construction:
 *  - the watermark file (`exosync-watermarks.local.json`, written by the
 *    LIVE plugin whose write chain serialises in-process only) is opened
 *    through an IO whose write path THROWS;
 *  - the local-files port refuses write/delete;
 *  - no parity journal is written (the plugin owns the JSONL journal) —
 *    the CLI prints the round instead.
 *
 * Exit codes: 0 = M1=0 AND M2=∅; 1 = violations/diffs found;
 * 2 = VACUOUS (nothing was actually checked — all repos errored or never
 * synced on this device; a green exit here would be a false certificate).
 */

import { Command } from "commander";
import {
  promises as fsp,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { webcrypto } from "node:crypto";
import * as path from "node:path";
import * as yaml from "js-yaml";
import {
  FileWatermarkStore,
  PULL_ONLY_LIST_PATH,
  ParityValidator,
  PullOnlyListError,
  SpaceSpecAccumulator,
  SyncPhaseTimer,
  type SpaceHost,
  formatQuota,
  CONDITIONAL_STORE_FILENAME,
  WATERMARK_STORE_FILENAME,
  applyPullOnlyListText,
  checkParkedStaleness,
  classifySpaceDeclaration,
  parkedPathFor,
  summarizeParityRound,
  type LocalFilesPort,
  type ParityRoundRecord,
  type ParkedStalenessVerdict,
  type RestCommitTransport,
  type Sha1Fn,
  type SyncRepoSpec,
  type YamlCodec,
} from "@kitelev/exocortex-core";
import { FileSystemVaultAdapter } from "../adapters/FileSystemVaultAdapter.js";
import { RestPushService } from "../services/RestPushService.js";
import { bindHostOrRefuse } from "../services/exosyncHostBinding.js";
import {
  appendSyncRunLog,
  runLogEntry,
  runLogPathFor,
} from "../services/syncRunLog.js";
import {
  nodeConditionalStoreIO,
  wireConditionalRequests,
  withSettledConditionalStores,
} from "../services/conditionalRequestTransport.js";
import { wireObjectCache } from "../services/objectCacheTransport.js";
import { ErrorHandler } from "../utils/ErrorHandler.js";

export interface ExosyncParityOptions {
  vault: string;
  /** Obsidian config dir NAME (it is configurable per vault). */
  configDir?: string;
  json?: boolean;
  token?: string;
  tokenFromGh?: boolean;
  apiBase?: string;
  /** `false` from `--no-conditional-requests` (req af002ec4). Default on. */
  conditionalRequests?: boolean;
  /** `false` from `--no-object-cache` (req 086df113). Default on. */
  objectCache?: boolean;
}

/** Injectable dependencies (tests). */
export interface ExosyncParityDeps {
  transportFactory?: (token: string, apiBase?: string) => RestCommitTransport;
  ghTokenRunner?: () => string;
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  /** stderr sink (req c0810b83 — refusals are mirrored there). */
  err?: (line: string) => void;
}

/**
 * Git blob content addressing (NOT a security context): the remote IS git,
 * which addresses blobs by SHA-1 — parity with `GET git/trees` requires the
 * same digest. WebCrypto via `node:crypto`, mirroring the plugin's
 * `webCryptoSha1` (same injected `Sha1Fn` seam the engine uses).
 */
const nodeSha1: Sha1Fn = async (bytes) => {
  const digest = await webcrypto.subtle.digest(
    "SHA-1",
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

const coreSchemaYaml: YamlCodec = {
  parse: (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }),
  stringify: (value) =>
    yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

/** Token precedence mirrors `exosync`. Read-only API calls
 * still need auth: the sync units are private repos (404-hidden without a
 * PAT — the documented fine-grained blind spot). */
function resolveToken(
  opts: ExosyncParityOptions,
  deps: ExosyncParityDeps,
): string {
  if (opts.tokenFromGh === true) {
    return RestPushService.resolveGhToken(deps.ghTokenRunner);
  }
  const env = deps.env ?? process.env;
  const token = opts.token || env.GITHUB_TOKEN || env.GH_TOKEN || "";
  if (token.length === 0) {
    throw new Error(
      "A GitHub token is required (private sync units read as 404 without one). Use --token-from-gh, --token <pat>, or set GITHUB_TOKEN / GH_TOKEN.",
    );
  }
  return token;
}

/** Read-only LocalFilesPort over the node fs, scoped to one mount folder. */
function nodeLocalFilesPort(root: string): LocalFilesPort {
  const abs = (rel: string): string => path.join(root, rel);
  const walk = async (dir: string, out: string[]): Promise<void> => {
    let entries: Awaited<ReturnType<typeof fsp.readdir>>;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue; // submodule plumbing, never sync content
        await walk(full, out);
      } else if (entry.isFile()) {
        out.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  return {
    async list(): Promise<string[]> {
      const out: string[] = [];
      if (existsSync(root)) await walk(root, out);
      return out;
    },
    read: (rel) => fsp.readFile(abs(rel), "utf-8"),
    async readBinary(rel): Promise<Uint8Array> {
      return new Uint8Array(await fsp.readFile(abs(rel)));
    },
    async write(): Promise<void> {
      throw new Error("exosync-parity is read-only — write refused");
    },
    async delete(): Promise<void> {
      throw new Error("exosync-parity is read-only — delete refused");
    },
  };
}

interface CollectedSpecs {
  specs: SyncRepoSpec[];
  /**
   * Declarations whose DERIVED mount is absent while a copy sits in the park.
   * Kept strictly apart from {@link CollectedSpecs.specs}: a parked repo is not
   * a sync unit and must never reach the parity round (req 4eca4900).
   */
  parked: SyncRepoSpec[];
  warnings: string[];
  /**
   * req c0810b83 — the subset of `warnings` about the pull-only list (an entry
   * naming no materialized repo). Also part of `warnings`; kept apart so the
   * commands can repeat it on stderr — a typo there leaves the intended repo
   * two-way, and a caller discarding stdout must still see that.
   */
  pullOnlyWarnings: string[];
  /**
   * RFC abf58840 Ф2 — hosts named by the RAW declarations (before dedupe,
   * mounted or not), with platform and count. Feeds the token binding and the
   * hosts line printed before the first request.
   */
  hosts: SpaceHost[];
  /**
   * RFC abf58840 Ф2, AC6 — why the run must not start: a declaration refused by
   * the classifier (non-GitHub host without platform, contradicting platform,
   * unreadable platform value), one owner/repo on two hosts, or two hosts in
   * the set. Empty ⇒ the run may proceed. The commands refuse through
   * {@link collectVaultSpecsOrRefuse}; local-only callers may ignore it.
   */
  refusals: string[];
}

/**
 * A declaration is PARKED when its derived mount is gone but a copy lives under
 * `.exocortex/parked/<owner>/<repo>`.
 *
 * `parkedPathFor` THROWS on a mount folder it refuses to map (a legacy flat path,
 * a traversal segment) — a deliberate fail-loud for the parking command, which
 * must never move bytes to a path it cannot reason about. Here the same throw
 * would abort enumeration of every OTHER declaration in the vault, so it degrades
 * to "not parked" instead.
 *
 * Today that catch is defence in depth, not a live path: `localPath` only ever
 * comes from `AssetSpacePathDeriver`, whose charset guard already rejects empty
 * and traversal segments, so no derived value can be refused. It stays because
 * the day that stops being true, one malformed declaration must not blind the
 * probe to the whole vault.
 */
function isParked(vaultPath: string, localPath: string): boolean {
  let parkedRel: string;
  try {
    parkedRel = parkedPathFor(localPath);
  } catch {
    return false;
  }
  return existsSync(path.join(vaultPath, parkedRel));
}

/**
 * Enumerate the vault's materialized sync units — the SAME platform-free
 * classification core the plugin's `collectSyncRepoSpecs` delegates to
 * (one parser, no drift); only the walk (node fs) and the existence check
 * differ.
 *
 * Parked declarations are collected ALONGSIDE, never into `specs`: `commit()` is
 * still reached only for a materialized mount, so the parity round, its
 * `ok`/`vacuous` flags and the process exit code stay byte-identical. Parking
 * also stays silent — it is a state, not a warning.
 */
export function collectVaultSpecs(vaultPath: string): CollectedSpecs {
  const adapter = new FileSystemVaultAdapter(vaultPath);
  const acc = new SpaceSpecAccumulator();
  const parked: SyncRepoSpec[] = [];
  const vaultReal = realPathOrResolved(vaultPath);
  const reachedThroughLink: string[] = [];
  for (const file of adapter.getAllFiles()) {
    const fm = adapter.getFrontmatter(file) as Record<string, unknown> | null;
    if (!fm) continue;
    const verdict = classifySpaceDeclaration(fm, file.path);
    if (verdict.kind === "not-space") continue;
    // ticket 0a7ddb0d — the vault walk follows a directory symlink that leads
    // OUT of the vault, so a COPY whose `assetspaces/` is such a link now sees
    // the ORIGINAL's space declarations. Before that ticket they were invisible
    // and the copy had no sync units; taking them would sync another vault's
    // files under this vault's (absent) watermark. A declaration whose real
    // path lies outside the vault is therefore not a sync unit of THIS vault —
    // named on stderr, not dropped silently. A mount folder that is itself a
    // link, declared by a file that is not, is enumerated as before.
    if (!isWithinRealPath(path.join(vaultPath, file.path), vaultReal)) {
      reachedThroughLink.push(file.path);
      continue;
    }
    if (verdict.kind === "refuse") {
      acc.refuse(verdict.reason);
      continue;
    }
    if (verdict.warning !== undefined) acc.warnings.push(verdict.warning);
    if (verdict.kind === "skip") continue;
    const spec = acc.offer(verdict.candidate);
    if (spec === null) continue;
    if (!existsSync(path.join(vaultPath, spec.localPath))) {
      if (isParked(vaultPath, spec.localPath)) parked.push(spec);
      continue;
    }
    acc.commit(verdict.candidate);
  }
  if (reachedThroughLink.length > 0) {
    acc.warnings.push(
      `${reachedThroughLink.length} space declaration(s) lie behind a symbolic link to outside this vault and are not sync units of it (first: ${reachedThroughLink[0]})`,
    );
  }
  // req c0810b83 — mark pull-only sync units from the device-local list. The
  // SAME core helper the plugin collector calls, so the list means one thing
  // on both surfaces. Throws `PullOnlyListError` on a malformed line — the
  // commands refuse the whole run rather than silently unprotect a repo.
  const pullOnlyWarnings = applyPullOnlyListText(
    acc.specs,
    readPullOnlyListText(vaultPath),
  );
  return {
    specs: acc.specs,
    parked,
    warnings: [...acc.warnings, ...pullOnlyWarnings],
    pullOnlyWarnings,
    hosts: acc.hostSet(),
    refusals: acc.refusalReasons(),
  };
}

function realPathOrResolved(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** `file`'s real path is `rootReal` or lies under it (ticket 0a7ddb0d). */
function isWithinRealPath(file: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, realPathOrResolved(file));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Read `<vault>/.exocortex/exosync-pull-only` (req c0810b83). Absent ⇒ `null`
 * (no list ⇒ byte-identical pre-feature behaviour). Any other read failure
 * (a directory in its place, no permission) propagates: an unreadable
 * protection list must fail the run, never silently drop the protection.
 * Read-then-catch — no exists()/read() window.
 */
export function readPullOnlyListText(vaultPath: string): string | null {
  try {
    return readFileSync(path.join(vaultPath, PULL_ONLY_LIST_PATH), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Collect the sync units for a command, turning a malformed pull-only list
 * into a printed refusal (req c0810b83). Returns `null` after printing the
 * refusal to `out` AND `err` — the caller exits 2 before any REST request
 * (under --json the callers pass a no-op `out`, so stderr carries it alone,
 * req e312155b). Any other collection error propagates unchanged. On success
 * the pull-only list warnings are written to `err` as `warn: …` lines.
 */
export function collectVaultSpecsOrRefuse(
  vaultPath: string,
  out: (line: string) => void,
  err: (line: string) => void,
): CollectedSpecs | null {
  let collected: CollectedSpecs;
  try {
    collected = collectVaultSpecs(vaultPath);
  } catch (e) {
    if (!(e instanceof PullOnlyListError)) throw e;
    const line = `❌ ${e.message} — refusing to run: a broken pull-only list must not silently unprotect a repo`;
    out(line);
    err(line);
    return null;
  }
  // RFC abf58840 Ф2, AC6 — a set naming a host the run must not guess about,
  // or two hosts, is refused before any token is read or request is made.
  if (collected.refusals.length > 0) {
    for (const reason of collected.refusals) {
      const refusalLine = `❌ ExoSync refused before the first request: ${reason}`;
      out(refusalLine);
      err(refusalLine);
    }
    return null;
  }
  // In human mode the caller prints these again on stdout through `warnings`;
  // under --json it skips them, so this stderr copy is the only one.
  for (const w of collected.pullOnlyWarnings) err(`warn: ${w}`);
  return collected;
}

function printHumanReport(
  record: ParityRoundRecord,
  out: (line: string) => void,
): void {
  for (const repo of record.repos) {
    const head = repo.headSha !== undefined ? ` @${repo.headSha.slice(0, 7)}` : "";
    // req c0810b83 — mark a pull-only repo in the human report too.
    const pullOnly = repo.pullOnly === true ? " [pull-only]" : "";
    out(
      `${repo.repoKey}${head}${pullOnly}: ${repo.status} — ${repo.inParity}/${repo.filesChecked} in parity, M2 diffs ${repo.m2SemanticDiffs}, accounted ${repo.accountedCount}, M1 violations ${repo.m1Violations.length}${repo.attachmentHashSetIdentical !== undefined ? `, attachment hash-set ${repo.attachmentHashSetIdentical ? "identical" : "DIFFERS"}` : ""}`,
    );
    if (repo.detail !== undefined) out(`  ${repo.detail}`);
    for (const w of repo.warnings) out(`  warn: ${w}`);
    for (const d of repo.discrepancies) {
      out(`  ${d.cls}: ${d.path}${d.detail !== undefined ? ` (${d.detail})` : ""}`);
    }
    for (const v of repo.m1Violations) {
      out(`  M1 VIOLATION: ${v.path} — ${v.detail}`);
    }
  }
  out(summarizeParityRound(record));
}

/**
 * Report how far each PARKED AssetSpace has drifted (req 75dba148).
 *
 * Printed even when there is no parity round to run: a vault whose AssetSpaces
 * are ALL parked is exactly the case where "Nothing to check" would otherwise be
 * the whole answer.
 */
function printParkedSection(
  verdicts: ParkedStalenessVerdict[],
  out: (line: string) => void,
): void {
  if (verdicts.length === 0) return;
  out(
    `Parked AssetSpaces (frozen on this device, not synced): ${verdicts.length}`,
  );
  for (const v of verdicts) {
    const synced =
      v.lastSyncedSha !== null ? v.lastSyncedSha.slice(0, 7) : "never";
    const head =
      v.remoteHeadSha !== null ? v.remoteHeadSha.slice(0, 7) : "unread";
    switch (v.freshness) {
      case "behind":
        out(
          `  ${v.repoKey}: BEHIND — parked at ${synced}, remote head is ${head}`,
        );
        break;
      case "current":
        out(
          `  ${v.repoKey}: current — parked at ${synced}, matches the remote head`,
        );
        break;
      case "unknown":
        out(`  ${v.repoKey}: unknown — ${v.reason ?? "no verdict"}`);
        break;
    }
  }
}

/**
 * Core flow, exported for tests. Returns the intended exit code.
 *
 * Settles the ETag store this run wired before returning or re-throwing
 * (req 0700c0e0 — see `withSettledConditionalStores`).
 */
export async function runExosyncParity(
  opts: ExosyncParityOptions,
  deps: ExosyncParityDeps = {},
): Promise<number> {
  return withSettledConditionalStores(() =>
    runExosyncParityUnsettled(opts, deps),
  );
}

async function runExosyncParityUnsettled(
  opts: ExosyncParityOptions,
  deps: ExosyncParityDeps = {},
): Promise<number> {
  const out = deps.out ?? ((line: string): void => console.log(line));
  const errOut = deps.err ?? ((line: string): void => console.error(line));
  // ticket 0b24c5d1 — under --json stdout carries ONLY the JSON document, so a
  // caller can read it whole (`json.load`, `jq .`). Every diagnostic line —
  // header, `warn:`, telemetry, "Nothing to check" — goes to stderr instead.
  const diag = opts.json === true ? errOut : out;
  const vaultPath = path.resolve(opts.vault);
  if (!existsSync(vaultPath)) {
    throw new Error(`Vault path does not exist: ${vaultPath}`);
  }

  const configDir = opts.configDir ?? ".obsidian";
  // req c0810b83 — a malformed pull-only list refuses the run (exit 2) before
  // any REST request; the refusal names the line and its content.
  // Under --json the refusal is printed on stderr only: the helper mirrors it
  // there already, and a second copy on stdout would be a non-JSON stdout.
  const collected = collectVaultSpecsOrRefuse(
    vaultPath,
    opts.json === true ? () => undefined : out,
    errOut,
  );
  if (collected === null) {
    await appendSyncRunLog(
      runLogPathFor(vaultPath, configDir),
      runLogEntry({
        command: "parity",
        vault: vaultPath,
        restCalls: 0,
        quota: undefined,
        exitCode: 2,
      }),
    );
    return 2;
  }

  // RFC abf58840 Ф2 — the token is bound to the device's expected host and
  // resolved only now, after the declared host set is known. A refusal makes
  // no request and sends no token (it was never read).
  const bound = bindHostOrRefuse({
    vaultPath,
    hosts: collected.hosts,
    opts,
    env: deps.env ?? process.env,
    resolveGitHubToken: () => resolveToken(opts, deps),
    out: opts.json !== true ? out : () => undefined,
    err: errOut,
    ...(opts.apiBase !== undefined ? { apiBase: opts.apiBase } : {}),
  });
  if (bound === null) {
    await appendSyncRunLog(
      runLogPathFor(vaultPath, configDir),
      runLogEntry({
        command: "parity",
        vault: vaultPath,
        restCalls: 0,
        quota: undefined,
        exitCode: 2,
      }),
    );
    return 2;
  }
  // RFC abf58840 Ф3 — a GitLab binding reads through the GitLab provider.
  const { token, remote } = bound;
  const pushService = new RestPushService({
    token,
    platform: remote.transport.platform,
    ...(remote.transport.apiBase !== undefined ? { apiBase: remote.transport.apiBase } : {}),
  });
  const rawTransport =
    deps.transportFactory?.(token, remote.transport.apiBase) ?? pushService.transport();

  const { specs, parked, warnings } = collected;
  for (const w of warnings) {
    // The helper has already put the pull-only warnings on stderr.
    if (opts.json === true && collected.pullOnlyWarnings.includes(w)) continue;
    diag(`warn: ${w}`);
  }

  const watermarkPath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    WATERMARK_STORE_FILENAME,
  );
  // req af002ec4 — conditional Git Data reads. Every request an idle parity
  // makes (refs + commits + trees) is 304-able, and a 304 costs no primary
  // quota. Store is device-local, next to the watermark.
  const etagPath = path.join(
    vaultPath,
    configDir,
    "plugins",
    "exocortex",
    CONDITIONAL_STORE_FILENAME,
  );
  // req af002ec4 × req 086df113 — ORDER MATTERS and the two do not overlap.
  // The SHA cache sits OUTSIDE: an immutable object it already holds costs no
  // request at all, so it must answer before a conditional request is even
  // built. Conditional reads sit INSIDE, for what the cache cannot serve —
  // mutable `git/refs`, and a SHA it has not seen.
  const { transport: conditionalTransport, cache: conditionalCache } =
    wireConditionalRequests(rawTransport, {
      // GitHub URL shapes only — a GitLab run bypasses the ETag store.
      ...(remote.gitlab
        ? { enabled: false }
        : opts.conditionalRequests !== undefined
          ? { enabled: opts.conditionalRequests }
          : {}),
      io: nodeConditionalStoreIO(etagPath),
    });
  const { transport, cache: objectCache } = wireObjectCache(
    conditionalTransport,
    {
      ...(remote.gitlab
        ? { enabled: false }
        : opts.objectCache !== undefined
          ? { enabled: opts.objectCache }
          : {}),
      sha1: nodeSha1,
    },
  );

  // req e5e45283 — parity is the most expensive ExoSync operation (83 requests
  // for 21 mounts, ≈210 for 37) and until now it printed NO numbers at all,
  // while `exosync sync` printed both. One counting decorator over the fully
  // assembled chain covers every consumer below (parked staleness AND the
  // validator), and reads the quota GitHub reports on each successful response.
  //
  // ⛔ It wraps the chain from OUTSIDE on purpose: `restCalls` then counts
  // LOGICAL reads (a cache hit or a 304 counts too), which is the honest
  // measure of what the run asked for. The quota number next to it is what the
  // wire actually reported, so the two together show cost AND budget.
  const runTimer = new SyncPhaseTimer(() => Date.now());
  const countedTransport: RestCommitTransport = async (req) => {
    runTimer.bumpRest();
    const res = await transport(req);
    runTimer.observeQuota(res.headers);
    return res;
  };

  // req e5e45283 — durable record of what this run spent. Written on EVERY
  // exit path, including the early "nothing to check" one: a run that made
  // requests and then bailed still spent budget, and a journal that silently
  // skips those understates the day's spending.
  const reportQuota = (): void => {
    const t = runTimer.snapshot();
    diag(`[ExoSync quota] ${t.counts.restCalls} REST | ${formatQuota(t.quota)}`);
  };

  const journalRun = async (exitCode: number): Promise<void> => {
    const t = runTimer.snapshot();
    await appendSyncRunLog(
      runLogPathFor(vaultPath, configDir),
      runLogEntry({
        command: "parity",
        vault: vaultPath,
        restCalls: t.counts.restCalls,
        quota: t.quota,
        exitCode,
      }),
    );
  };

  // READ-ONLY watermark IO: the live plugin's write chain serialises
  // in-process only — a concurrent CLI write could lose its update.
  const watermarks = new FileWatermarkStore({
    read: async () => {
      try {
        return await fsp.readFile(watermarkPath, "utf-8");
      } catch {
        return null;
      }
    },
    writeAtomic: async () => {
      throw new Error("exosync-parity: watermark access is read-only by contract");
    },
  });

  // Parked staleness (req 75dba148) — ONE refs call per parked repo, none on
  // behalf of an active one (they never enter this loop). Sequential so the
  // report order is deterministic and the call budget is countable.
  const parkedVerdicts: ParkedStalenessVerdict[] = [];
  // Parked staleness builds GitHub URLs itself (not on the remote port yet): a
  // GitLab run names the parked repos and skips the check — no request to
  // github.com.
  if (remote.gitlab && parked.length > 0) {
    diag(
      `[ExoSync GitLab] staleness of ${parked.length} parked AssetSpace(s) is not on the remote port yet — not checked (${parked.map((s) => s.repoKey.split("#")[0]).join(", ")})`,
    );
  }
  for (const spec of remote.gitlab ? [] : parked) {
    parkedVerdicts.push(
      await checkParkedStaleness(spec, {
        transport: countedTransport,
        watermarks: { get: (repoKey) => watermarks.get(repoKey) },
        redact: (m) => pushService.redact(m),
        ...(opts.apiBase !== undefined ? { baseURL: opts.apiBase } : {}),
      }),
    );
  }
  if (opts.json !== true) printParkedSection(parkedVerdicts, out);

  if (specs.length === 0) {
    diag(
      "Nothing to check — no materialized AssetSpaces with a GitHub source found in this vault.",
    );
    // Parked-staleness above may already have spent requests — report and
    // journal them. An early exit is still a run that touched the budget.
    reportQuota();
    // ⛔ The JSON document is the LAST write of the run: a caller that merges
    // the streams (`2>&1`) would otherwise get a stderr line spliced into a
    // document larger than the pipe buffer (see the end of the round below).
    if (opts.json === true && parkedVerdicts.length > 0) {
      out(JSON.stringify({ parked: parkedVerdicts }, null, 2));
    }
    await journalRun(2);
    return 2;
  }

  const validator = new ParityValidator({
    transport: countedTransport,
    sha1: nodeSha1,
    localFilesFor: (spec) =>
      nodeLocalFilesPort(path.join(vaultPath, spec.localPath)),
    watermarks: { get: (repoKey) => watermarks.get(repoKey) },
    yaml: coreSchemaYaml,
    // Defence-in-depth: the transport already redacts its own error
    // strings, but validator warnings land in the report/--json output too.
    redact: (m) => pushService.redact(m),
    ...(!remote.gitlab && opts.apiBase !== undefined ? { baseURL: opts.apiBase } : {}),
    ...(remote.remoteFor !== undefined ? { remoteFor: remote.remoteFor } : {}),
  });

  diag(`ExoSync parity check: ${specs.length} repo(s), vault ${vaultPath}`);
  const reportObjectCache = (): void => {
    const stats = objectCache?.stats();
    if (stats === undefined || stats.hits + stats.stores === 0) return;
    diag(
      `[ExoSync objects] ${stats.hits} served from cache, ${stats.misses} fetched, ${stats.stores} stored${stats.evictions > 0 ? `, ${stats.evictions} evicted` : ""}`,
    );
  };
  // req af002ec4 — сделать экономию НАБЛЮДАЕМОЙ, тем же доводом, что у кэша
  // объектов строкой выше: SyncPhaseTimer считает ЛОГИЧЕСКИЕ вызовы
  // транспорта (304 инкрементит так же, как 200), поэтому ЕДИНСТВЕННАЯ
  // величина, отвечающая «помогло ли», — счётчик самого механизма.
  const reportConditional = (): void => {
    const stats = conditionalCache?.stats();
    if (stats === undefined || stats.conditional + stats.stored === 0) return;
    diag(
      `[ExoSync conditional] ${stats.notModified} not modified (304 — primary quota not spent) of ${stats.conditional} validated, ${stats.stored} validator(s) stored`,
    );
  };
  const record = await validator.runRound(specs, { trigger: "standalone" });

  if (opts.json !== true) printHumanReport(record, out);

  reportObjectCache();
  reportConditional();
  reportQuota();

  const exitCode = record.vacuous ? 2 : record.ok ? 0 : 1;
  if (opts.json === true) {
    // ⛔ The document goes LAST, after every stderr line. Node writes a pipe
    // asynchronously on macOS: a document larger than the pipe buffer (64 KiB)
    // is sent in parts, and a stderr line written meanwhile lands BETWEEN them
    // for a caller that merges the streams (`2>&1`, the bot quarantine watch).
    // That guarantees the WRITE order only: a large stderr written just before
    // the document may still reach a lagging merging reader after the
    // document's first bytes — read the two streams separately.
    // Additive key — the round record's own shape is untouched, so existing
    // consumers keep reading `version`/`ok`/`repos` exactly as before.
    out(JSON.stringify({ ...record, parked: parkedVerdicts }, null, 2));
  }
  await journalRun(exitCode);
  return exitCode;
}

export function exosyncParityCommand(): Command {
  return new Command("exosync-parity")
    .description(
      "ExoSync M1/M2 parity report: compare materialized sync units against their remote heads (read-only; RFC 4e4dc453 Phase E)",
    )
    .requiredOption("--vault <path>", "Vault root path")
    .option(
      "--config-dir <name>",
      "Obsidian config dir name (watermark location)",
      ".obsidian",
    )
    .option(
      "--json",
      "Print the full round record as JSON — the only thing on stdout; diagnostics go to stderr",
    )
    .option(
      "--token <pat>",
      "GitHub PAT (or env GITHUB_TOKEN / GH_TOKEN). Prefer --token-from-gh.",
    )
    .option("--token-from-gh", "Resolve the PAT via `gh auth token`")
    .option("--api-base <url>", "GitHub API base (testing)")
    .option(
      "--no-conditional-requests",
      "Do not send If-None-Match on Git Data reads (a 304 costs no primary quota)",
    )
    .option(
      "--no-object-cache",
      "Do not serve immutable git objects (commits/trees/blobs) from the local cache",
    )
    .action(async (options: ExosyncParityOptions) => {
      try {
        process.exitCode = await runExosyncParity(options);
      } catch (error) {
        ErrorHandler.handle(error as Error, { command: "exosync-parity" });
        process.exitCode = 1;
      }
    });
}
