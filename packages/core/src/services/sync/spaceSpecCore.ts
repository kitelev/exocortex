/**
 * Platform-free space-declaration classification core (ExoSync Phase E, E1 —
 * RFC 4e4dc453).
 *
 * ONE source of truth for "which vault frontmatter declares a sync unit and
 * what `SyncRepoSpec` does it map to". The plugin's `collectSyncRepoSpecs`
 * (App/metadataCache walk) and the CLI's `exosync-parity` collector (node-fs
 * walk) both delegate here — the four behavioural quirks below previously
 * lived only in the plugin and would otherwise drift apart across consumers
 * (the exact multi-parser failure mode the parity-gate CI check exists for):
 *
 *  1. dual-read `exo__AssetSpace_source ?? _git` (RFC 01a83de8 v10);
 *  2. `.git` suffix normalised ONCE, case-insensitively, and the SAME string
 *     fed to both the URL parser and the mount-path deriver;
 *  3. a declaration carrying BOTH disjoint Space classes resolves to `asset`
 *     (its md-only allowlist can never corrupt attachments) with a warning;
 *  4. the same repo declared twice with CONFLICTING kinds resolves to
 *     `asset` deterministically regardless of walk order.
 *
 * Pure functions + an order-explicit accumulator — no I/O, no platform API.
 * The only platform-specific step (does the mount folder exist on disk?) is
 * left to the caller, BETWEEN `offer()` and `commit()`.
 */

import { FILE_SPACE_CLASS_UID } from "../FileSpaceDiscovery";
import { derivePath } from "../AssetSpacePathDeriver";
import type { SpaceKind, SyncRepoSpec } from "./syncTypes";

/**
 * Class UID of `exo__AssetSpace` (TBox root). Used to discriminate AssetSpace
 * ABox instances from other assets when scanning the vault. Hardcoded by RFC
 * 0a0791c1 (UID frozen by RFC v2 `2a98f345`, implemented 2026-05-17).
 * Previously lived in the plugin's `AssetSpaceFrontmatter` — moved here so
 * the CLI shares the identical predicate (the plugin re-exports it).
 */
export const ASSET_SPACE_CLASS_UID = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";

/**
 * Per-repo sync branch. AssetSpace ABox declares no branch property and the
 * REST mount layer pulls `ref="main"` — same constant here. NOTE: changing
 * this later (e.g. API-resolved default branch) changes `repoKey` and resets
 * watermarks → one-time first-sync full-conflict per repo.
 */
export const SYNC_BRANCH = "main";

/**
 * Strict wikilink regex — matches `[[<uuid>]]` or `[[<uuid>|<label>]]`,
 * capturing the canonical UUIDv4 form (8-4-4-4-12 hex, case-insensitive).
 * Anchored to the wikilink brackets so substring matches like
 * `notavalid-73bd00e4-...` do not falsely register as the AssetSpace class.
 * See Issue #3312 MEDIUM #1.
 */
const WIKILINK_UID_RE =
  /\[\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\|[^\]]*)?\]\]/gi;

/** Shared strict-wikilink membership test over `exo__Instance_class`. */
function instanceClassHasUid(
  fm: Record<string, unknown>,
  classUid: string,
): boolean {
  const classes = fm["exo__Instance_class"];
  const candidates: unknown[] = Array.isArray(classes) ? classes : [classes];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    WIKILINK_UID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIKILINK_UID_RE.exec(c)) !== null) {
      if (m[1].toLowerCase() === classUid) return true;
    }
  }
  return false;
}

/**
 * Predicate — does this frontmatter declare `exo__Instance_class` containing
 * the AssetSpace class UID? Handles both wikilink-string and array-of-string
 * shapes. Membership is decided by strict wikilink regex (not loose
 * substring). See Issue #3312.
 */
export function isAssetSpaceFrontmatter(fm: Record<string, unknown>): boolean {
  return instanceClassHasUid(fm, ASSET_SPACE_CLASS_UID);
}

/** Predicate — `exo__Instance_class` references `exo__FileSpace` (UUID form)? */
export function isFileSpaceFrontmatter(fm: Record<string, unknown>): boolean {
  return instanceClassHasUid(fm, FILE_SPACE_CLASS_UID);
}

/** Dual-read `exo__AssetSpace_source ?? _git` (RFC 01a83de8 v10). */
export function readSpaceSource(fm: Record<string, unknown>): string | null {
  const source = fm["exo__AssetSpace_source"];
  if (typeof source === "string" && source.length > 0) return source;
  const git = fm["exo__AssetSpace_git"];
  if (typeof git === "string" && git.length > 0) return git;
  return null;
}

// ── Source platform and host (RFC abf58840 Ф2, §Ч3) ─────────────────────

/** Hosting platform of a Space's source repository (`exo__SourcePlatform`). */
export type SourcePlatform = "github" | "gitlab";

/** `exo__SourcePlatformGitHub` — the default when a descriptor carries none. */
export const SOURCE_PLATFORM_GITHUB_UID = "88b38d18-cbe3-4a44-ad75-fd53c0448e11";
/** `exo__SourcePlatformGitLab` — GitLab REST v4, self-hosted included. */
export const SOURCE_PLATFORM_GITLAB_UID = "771b62a0-162f-43e7-bc2b-5496919f0970";

/** The only host a descriptor WITHOUT `exo__AssetSpace_platform` may point at. */
export const GITHUB_HOST = "github.com";

const PLATFORM_BY_UID = new Map<string, SourcePlatform>([
  [SOURCE_PLATFORM_GITHUB_UID, "github"],
  [SOURCE_PLATFORM_GITLAB_UID, "gitlab"],
]);
const PLATFORM_BY_LABEL = new Map<string, SourcePlatform>([
  ["exo__SourcePlatformGitHub", "github"],
  ["exo__SourcePlatformGitLab", "gitlab"],
]);

/** Outcome of reading `exo__AssetSpace_platform`. `platform: null` = absent. */
export type SpacePlatformRead =
  | { ok: true; platform: SourcePlatform | null }
  | { ok: false; reason: string };

/**
 * Read `exo__AssetSpace_platform` (cardinality 0..1, range
 * `exo__SourcePlatform`). Accepted forms: a wikilink to the value's UID
 * (`[[<uid>]]`, `[[<uid>|<label>]]` — the UID decides, as in the graph) or to
 * its label, the bare UID or label, and a one-element list of any of these.
 * Absent / empty ⇒ `platform: null` (the caller reads it as GitHub). Anything
 * else — an unknown value, two values — is NOT silently GitHub: it returns a
 * reason, and the classifier refuses the declaration (a misspelt GitLab value
 * must never send the set to github.com).
 */
export function readSpacePlatform(
  fm: Record<string, unknown>,
): SpacePlatformRead {
  let raw: unknown = fm["exo__AssetSpace_platform"];
  if (Array.isArray(raw)) {
    const values = raw.filter(
      (v) => !(v === null || (typeof v === "string" && v.trim() === "")),
    );
    if (values.length > 1) {
      return {
        ok: false,
        reason: `exo__AssetSpace_platform carries ${values.length} values (cardinality 0..1)`,
      };
    }
    raw = values[0];
  }
  if (raw === undefined || raw === null) return { ok: true, platform: null };
  if (typeof raw !== "string") {
    return {
      ok: false,
      reason: `exo__AssetSpace_platform is not a reference: ${JSON.stringify(raw)}`,
    };
  }
  const text = raw.trim();
  if (text.length === 0) return { ok: true, platform: null };
  const link = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/.exec(text);
  const target = (link !== null ? link[1] : text).trim();
  const platform =
    PLATFORM_BY_UID.get(target.toLowerCase()) ?? PLATFORM_BY_LABEL.get(target);
  if (platform === undefined) {
    return {
      ok: false,
      reason: `unknown exo__AssetSpace_platform value ${JSON.stringify(text)} (expected exo__SourcePlatformGitHub or exo__SourcePlatformGitLab)`,
    };
  }
  return { ok: true, platform };
}

/**
 * Host of a repository address, lower-cased, without port or credentials —
 * for the URL forms (`<scheme>://[user@]host[:port]/…`) and the scp-like SSH
 * form (`user@host:owner/repo`). `null` when no host can be read. Used to
 * decide which host a declaration points at BEFORE its exact shape is
 * checked, so a non-GitHub address is refused rather than skipped.
 */
export function sourceHostOf(source: string): string | null {
  const s = source.trim();
  // A backslash or whitespace anywhere makes the authority ambiguous between
  // parsers (`https://gl.corp\@github.com/…` is host gl.corp for a WHATWG
  // parser): no host is read, and the caller refuses.
  if (/[\\\s]/.test(s)) return null;
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:?#@]+)/i.exec(s);
  if (url !== null) return canonicalHost(url[1]);
  if (!s.includes("://")) {
    const scp = /^[^/@]+@([^/:]+):/.exec(s);
    if (scp !== null) return canonicalHost(scp[1]);
  }
  return null;
}

/**
 * Why an AssetSpace descriptor `fm` whose address is `source` is NOT on GitHub,
 * or `undefined` when it is — the rule `apply-profile` refuses by, in the CLI
 * and in the plugin (RFC abf58840 §Ч4; plugin parity: bug 1cdcf0a8, req
 * de7e45bc п. 9). The platform property decides (an unreadable value is a
 * reason, never silently GitHub); without it, a source host other than
 * github.com is not GitHub either. `.git` at the end of the address is ignored.
 */
export function nonGitHubDescriptorReason(
  fm: Record<string, unknown>,
  source: string,
): string | undefined {
  const platform = readSpacePlatform(fm);
  if (!platform.ok) return platform.reason;
  if (platform.platform !== null && platform.platform !== "github") {
    return `exo__AssetSpace_platform is ${platform.platform}`;
  }
  // GitHub only when proven: an unreadable host is not GitHub either.
  const host = sourceHostOf(source.replace(/\.git$/i, ""));
  if (host !== GITHUB_HOST) {
    return `source host ${host ?? "(unreadable)"} is not ${GITHUB_HOST}`;
  }
  return undefined;
}

/** Lower-cased, one trailing DNS root dot removed (`github.com.` ≡ `github.com`). */
function canonicalHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

// GitLab project address: one group, no subgroups (RFC abf58840 §Ч3
// «раскладка»); the group charset admits a dot. Host: DNS charset with an
// optional port. Anchored — no extra path, query or fragment.
const HOSTED_REPO_URL_REGEX =
  /^https:\/\/([A-Za-z0-9.-]+(?::[0-9]{1,5})?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

/**
 * Strict `https://<host>/<group>/<repo>` parse for a non-GitHub platform.
 * ≤256 chars, exactly two path segments, no traversal (`.`/`..` or a leading
 * dot in either segment). The host is returned lower-cased; the caller has
 * already removed a trailing `.git`.
 */
export function parseHostedRepoURL(
  url: string,
): { host: string; owner: string; repo: string } | null {
  if (typeof url !== "string" || url.length === 0 || url.length > 256) {
    return null;
  }
  const m = HOSTED_REPO_URL_REGEX.exec(url);
  if (m === null) return null;
  const [, host, owner, repo] = m;
  if (owner.startsWith(".") || repo.startsWith(".")) return null;
  return { host: canonicalHost(host), owner, repo };
}

// Strict allowlist — anchored, no paths/queries/fragments, no scheme
// variants. Mirrors `GitHubRestClient.REPO_URL_REGEX` (the plugin keeps its
// own copy for tarball pulls; the SYNC-unit shape is decided here).
const REPO_URL_REGEX = /^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/;

/**
 * Strict GitHub repo URL parse — the sync layer's allowlist (same semantics
 * as the plugin's `validateRepoURL` + `parseGitHubURL` pair, collapsed into
 * one pure function): anchored `https://github.com/<owner>/<repo>`, ≤256
 * chars, no extra path segments, no path-traversal patterns. Returns null
 * on any mismatch (callers warn-and-skip; D12 warn-not-block).
 *
 * Verbatim quirk #5 (code-reviewer LOW, PR #3474): the legacy chain
 * stripped `.git` TWICE — the caller's normalisation plus the
 * `(?:\.git)?$` in `parseGitHubURL` — so `…/r.git.git` parsed as repo `r`.
 * Preserved here (case-sensitive second strip, exactly like the legacy
 * regex) to keep repoKeys — and therefore watermarks — stable.
 */
export function parseStrictGitHubRepoURL(
  url: string,
): { owner: string; repo: string } | null {
  if (typeof url !== "string" || url.length === 0 || url.length > 256) {
    return null;
  }
  if (!REPO_URL_REGEX.test(url)) return null;
  const trailing = url.slice("https://github.com/".length);
  const [owner, rawRepo, ...rest] = trailing.split("/");
  if (rest.length > 0) return null;
  if (owner === ".." || rawRepo === ".." || rawRepo.startsWith(".")) {
    return null;
  }
  const repo = rawRepo.replace(/\.git$/, "");
  if (repo.length === 0) return null;
  return { owner, repo };
}

/** One classified sync-unit candidate (existence check still pending). */
export interface SpaceSpecCandidate {
  spec: SyncRepoSpec;
  spaceKind: SpaceKind;
  /**
   * Hosting platform (RFC abf58840): absent property ⇒ `"github"`. Optional
   * only for hand-built candidates (tests, older callers) — the accumulator
   * reads a missing value as GitHub; {@link classifySpaceDeclaration} always
   * sets it.
   */
  platform?: SourcePlatform;
  /** Lower-cased host of the source address; missing ⇒ `github.com`. */
  host?: string;
  /** `exo__Asset_uid` of the declaration asset (staging-dir veto input, D19). */
  asUid?: string;
}

/** Outcome of classifying ONE declaration's frontmatter. */
export type SpaceClassification =
  | { kind: "not-space" }
  | { kind: "skip"; warning?: string }
  /**
   * RFC abf58840 Ф2 — the declaration names a host or platform the run must
   * not guess about (a non-GitHub host without `exo__AssetSpace_platform`, a
   * platform that contradicts the host, an unreadable platform value). The
   * collectors refuse the WHOLE run before the first request: skipping it
   * would sync the rest of the set as if the vault were single-host GitHub.
   */
  | { kind: "refuse"; reason: string }
  | { kind: "candidate"; candidate: SpaceSpecCandidate; warning?: string };

/**
 * Classify one markdown asset's frontmatter as a sync-unit declaration.
 * Pure — no dedupe (that is the accumulator's job) and no existence check
 * (platform-specific). Behaviour is the exact port of the plugin's
 * `collectSyncRepoSpecs` per-file logic (PR #3461 lineage).
 */
export function classifySpaceDeclaration(
  fm: Record<string, unknown>,
  declPath: string,
): SpaceClassification {
  const isAsset = isAssetSpaceFrontmatter(fm);
  const isFile = isFileSpaceFrontmatter(fm);
  if (!isAsset && !isFile) return { kind: "not-space" };

  // Phase C: both Space subtypes are sync units. A declaration carrying
  // BOTH class UIDs is contradictory (disjoint in the TBox, R5
  // declarative-only) — the conservative `asset` wins (its md-only
  // allowlist can never corrupt attachments) with a warning.
  let bothClassesWarning: string | undefined;
  if (isAsset && isFile) {
    bothClassesWarning = `declaration at ${declPath} carries BOTH exo__AssetSpace and exo__FileSpace classes (disjoint) — treating as AssetSpace (conservative)`;
  }
  const spaceKind: SpaceKind = isAsset ? "asset" : "file";

  const source = readSpaceSource(fm);
  if (source === null) {
    if (spaceKind === "file") {
      return {
        kind: "skip",
        warning: `skipped FileSpace at ${declPath}: no exo__AssetSpace_source/_git — mount path underivable`,
      };
    }
    return { kind: "skip" };
  }

  // RFC abf58840 Ф2 — platform first: an unreadable value refuses the run
  // (never a silent GitHub default for a misspelt GitLab value).
  const platformRead = readSpacePlatform(fm);
  if (!platformRead.ok) {
    return { kind: "refuse", reason: `${declPath}: ${platformRead.reason}` };
  }
  const platform: SourcePlatform = platformRead.platform ?? "github";

  // Normalize ONCE and feed the SAME string everywhere — the URL parser
  // strips `.git` case-sensitively while derivePath strips it
  // case-insensitively, so an unnormalized `.GIT` source would diverge
  // repo vs mount path (code-reviewer LOW, PR #3461).
  const normalized = source.replace(/\.git$/i, "");
  const sourceHost = sourceHostOf(normalized);

  let parsed: { owner: string; repo: string } | null;
  let host: string;
  if (platform === "github") {
    // GitHub only when PROVEN: a host other than github.com — or no readable
    // host at all (`gl.corp/g/r`, `//gl.corp/g/r`) — is never taken as
    // GitHub. Without the platform property it is a refusal (RFC abf58840
    // AC6), not the old silent skip; with platform GitHub, a contradiction.
    if (sourceHost !== GITHUB_HOST) {
      return {
        kind: "refuse",
        reason:
          platformRead.platform === null
            ? `${declPath}: source host ${sourceHost ?? "(unreadable)"} is not ${GITHUB_HOST} and the declaration carries no exo__AssetSpace_platform — set the platform explicitly`
            : `${declPath}: exo__AssetSpace_platform is GitHub but the source host is ${sourceHost ?? "(unreadable)"}`,
      };
    }
    parsed = parseStrictGitHubRepoURL(normalized);
    host = GITHUB_HOST;
    if (parsed === null) {
      return {
        kind: "skip",
        warning: `skipped AssetSpace at ${declPath}: source is not a plain https://github.com/<owner>/<repo> URL`,
      };
    }
  } else {
    if (sourceHost === GITHUB_HOST) {
      return {
        kind: "refuse",
        reason: `${declPath}: exo__AssetSpace_platform is GitLab but the source host is ${GITHUB_HOST}`,
      };
    }
    // A GitLab address of an unsupported shape (subgroups, a path prefix, a
    // scheme other than https) is a refusal, not a skip: a skipped AssetSpace
    // would silently stay unsynced (orchestrator ruling on req bd51bdfc).
    const hosted = parseHostedRepoURL(normalized);
    if (hosted === null) {
      return {
        kind: "refuse",
        reason: `${declPath}: GitLab source is not a plain https://<host>/<group>/<repo> URL (one group, no subgroups)`,
      };
    }
    parsed = { owner: hosted.owner, repo: hosted.repo };
    host = hosted.host;
  }

  const localPath = derivePath(normalized);
  if (localPath === null) {
    return {
      kind: "skip",
      warning: `skipped AssetSpace at ${declPath}: cannot derive mount path from source`,
    };
  }

  const repoKey = `${parsed.owner}/${parsed.repo}#${SYNC_BRANCH}`;
  const rawUid = fm["exo__Asset_uid"];
  const asUid =
    typeof rawUid === "string" && rawUid.trim().length > 0
      ? rawUid.trim()
      : undefined;

  return {
    kind: "candidate",
    candidate: {
      spec: {
        owner: parsed.owner,
        repo: parsed.repo,
        branch: SYNC_BRANCH,
        repoKey,
        localPath,
        ...(spaceKind === "file" ? { spaceKind } : {}),
        // req bd51bdfc п. 11 — the watermark label's source; absent for
        // github.com so a GitHub spec keeps its exact shape.
        ...(host !== GITHUB_HOST ? { host } : {}),
      },
      spaceKind,
      platform,
      host,
      ...(asUid !== undefined ? { asUid } : {}),
    },
    ...(bothClassesWarning !== undefined
      ? { warning: bothClassesWarning }
      : {}),
  };
}

// ── Pull-only repos (req c0810b83) ────────────────────────────────────────

/**
 * Vault-relative path of the DEVICE-LOCAL pull-only list (req c0810b83). One
 * `owner/repo` per line; blank lines and lines whose first non-blank
 * character is `#` are ignored. Lives under `.exocortex/` (device state, not
 * a synced asset) so a pushed vault can never carry it to another device.
 */
export const PULL_ONLY_LIST_PATH = ".exocortex/exosync-pull-only";

/**
 * The `owner/repo` shape a list line must have — the sync-unit charset. The
 * owner admits a dot after its first character: a GitLab group may be named
 * `my.group` (RFC abf58840 §Ч5, req ee0da967); a leading dot stays refused.
 */
const PULL_ONLY_LINE_RE = /^([A-Za-z0-9_-][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)$/;

/**
 * A malformed line in the pull-only list. Fail-LOUD on purpose: a line that
 * was meant to name a protected repo but does not parse would otherwise leave
 * that repo silently two-way (its local edits would be pushed). The message
 * names the file, the 1-based line number and the line's content.
 */
export class PullOnlyListError extends Error {
  readonly lineNumber: number;
  readonly lineContent: string;
  constructor(lineNumber: number, lineContent: string) {
    super(
      `invalid pull-only list ${PULL_ONLY_LIST_PATH} line ${lineNumber}: expected "owner/repo" (blank lines and # comments are ignored), got ${JSON.stringify(lineContent)}`,
    );
    this.name = "PullOnlyListError";
    this.lineNumber = lineNumber;
    this.lineContent = lineContent;
  }
}

/** One accepted line of the pull-only list. */
export interface PullOnlyListEntry {
  /** Canonical match key: lower-cased `owner/repo`, `.git` suffix removed. */
  key: string;
  /** 1-based line number in the file (for diagnostics). */
  line: number;
}

/**
 * Parse the pull-only list text. Throws {@link PullOnlyListError} on the
 * FIRST malformed line — never a silent skip. Matching is case-insensitive
 * (GitHub owner/repo names are) and a trailing `.git` is dropped, the same
 * normalisation the declaration parser applies to `_source`.
 */
export function parsePullOnlyList(text: string): PullOnlyListEntry[] {
  const entries: PullOnlyListEntry[] = [];
  // No separate BOM strip: `trim()` below removes U+FEFF (ECMAScript
  // whitespace), so a leading byte-order mark never reaches the matcher.
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, "");
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const m = PULL_ONLY_LINE_RE.exec(line);
    const repo = m === null ? "" : m[2].replace(/\.git$/i, "");
    // `repo.startsWith(".")` also refuses `..` and a bare `.git` (the owner
    // cannot start with a dot either) — the same traversal guard as
    // `parseStrictGitHubRepoURL`.
    if (m === null || repo.length === 0 || repo.startsWith(".")) {
      throw new PullOnlyListError(i + 1, raw);
    }
    entries.push({ key: `${m[1]}/${repo}`.toLowerCase(), line: i + 1 });
  }
  return entries;
}

/**
 * Apply the pull-only list to the collected sync units (req c0810b83) — the
 * ONE place both collectors (plugin `collectSyncRepoSpecs`, CLI
 * `collectVaultSpecs`) delegate to, so a list means the same thing on every
 * surface. `text === null` ⇒ no list file ⇒ nothing is marked (behaviour
 * byte-identical to the pre-feature engine). Marks every listed spec with
 * `pullOnly: true` (in place) and returns warnings for entries that name no
 * materialized sync unit (a typo, or a repo not mounted on this device —
 * visible, never a refusal). Throws {@link PullOnlyListError} on a malformed
 * line.
 */
export function applyPullOnlyListText(
  specs: SyncRepoSpec[],
  text: string | null,
): string[] {
  if (text === null) return [];
  const entries = parsePullOnlyList(text);
  const warnings: string[] = [];
  const byKey = new Map<string, SyncRepoSpec[]>();
  for (const spec of specs) {
    const key = `${spec.owner}/${spec.repo}`.toLowerCase();
    const bucket = byKey.get(key);
    if (bucket === undefined) byKey.set(key, [spec]);
    else bucket.push(spec);
  }
  for (const entry of entries) {
    const matched = byKey.get(entry.key);
    if (matched === undefined) {
      warnings.push(
        `pull-only list ${PULL_ONLY_LIST_PATH} line ${entry.line} names ${entry.key}, which is not a materialized sync unit on this device — nothing to protect`,
      );
      continue;
    }
    for (const spec of matched) spec.pullOnly = true;
  }
  return warnings;
}

/**
 * Order-explicit accumulator for sync-unit candidates: dedupe by repoKey +
 * deterministic disjoint-kind conflict resolution (`asset` always wins —
 * vault iteration order is non-deterministic, advisor H6 of PR #3461).
 *
 * Caller protocol per declaration, preserving the plugin's exact semantics:
 *
 *   const spec = acc.offer(candidate);       // null ⇒ duplicate, consumed
 *   if (spec !== null && await exists(spec.localPath)) acc.commit(candidate);
 *
 * NOTE `offer()` registers the repoKey as seen even when the caller's
 * existence check later fails — a second declaration of the same repo never
 * re-enters (matches the historical plugin behaviour).
 */
export class SpaceSpecAccumulator {
  readonly specs: SyncRepoSpec[] = [];
  readonly warnings: string[] = [];
  /** AssetSpace ABox uid per repoKey — staging-dir veto input (D19). */
  readonly asUidByRepoKey = new Map<string, string>();
  /**
   * RFC abf58840 Ф2 — `refuse` verdicts of {@link classifySpaceDeclaration},
   * pushed by the collector through {@link refuse}. Non-empty ⇒ the run must
   * not start (see {@link refusalReasons}).
   */
  private readonly classifierRefusals: string[] = [];
  private readonly seen = new Set<string>();
  private readonly kindByRepoKey = new Map<string, SpaceKind>();
  /** Every host seen per repoKey, over RAW candidates (before dedupe). */
  private readonly hostsByRepoKey = new Map<string, Set<string>>();
  /** Raw candidate count and platform per host (first declaration wins). */
  private readonly hostStats = new Map<
    string,
    { platform: SourcePlatform; declarations: number }
  >();

  /** Record a `refuse` verdict (RFC abf58840 Ф2). */
  refuse(reason: string): void {
    this.classifierRefusals.push(reason);
  }

  offer(candidate: SpaceSpecCandidate): SyncRepoSpec | null {
    const { spec, spaceKind } = candidate;
    const host = candidate.host ?? GITHUB_HOST;
    const platform = candidate.platform ?? "github";
    // RFC abf58840 Ф2 — the one-host invariant is judged over RAW candidates,
    // BEFORE the dedupe below: the dedupe keeps the first declaration of a key
    // and would hide a second one naming the same owner/repo on another host.
    const keyHosts = this.hostsByRepoKey.get(spec.repoKey);
    if (keyHosts === undefined) {
      this.hostsByRepoKey.set(spec.repoKey, new Set([host]));
    } else {
      keyHosts.add(host);
    }
    const stats = this.hostStats.get(host);
    if (stats === undefined) {
      this.hostStats.set(host, {
        platform,
        declarations: 1,
      });
    } else {
      stats.declarations += 1;
    }
    if (this.seen.has(spec.repoKey)) {
      // Same repo declared twice with CONFLICTING kinds: the resolution must
      // be deterministic regardless of which declaration was seen first —
      // `asset` always wins (its md-only allowlist can never corrupt
      // attachments; the inverse could push text-decoded binary).
      const priorKind = this.kindByRepoKey.get(spec.repoKey);
      if (priorKind !== undefined && priorKind !== spaceKind) {
        this.warnings.push(
          `repo ${spec.repoKey} is declared as BOTH AssetSpace and FileSpace by different assets — treating as AssetSpace (deterministic, conservative); fix the vault (disjoint subtypes)`,
        );
        if (priorKind === "file") {
          this.kindByRepoKey.set(spec.repoKey, "asset");
          const committed = this.specs.find((s) => s.repoKey === spec.repoKey);
          if (committed !== undefined) delete committed.spaceKind;
        }
      }
      return null;
    }
    this.seen.add(spec.repoKey);
    this.kindByRepoKey.set(spec.repoKey, spaceKind);
    return spec;
  }

  commit(candidate: SpaceSpecCandidate): void {
    this.specs.push(candidate.spec);
    if (candidate.asUid !== undefined) {
      this.asUidByRepoKey.set(candidate.spec.repoKey, candidate.asUid);
    }
  }

  /**
   * Hosts named by the raw candidates, sorted, with the platform and the
   * number of declarations naming each (RFC abf58840 §Ч4 — the line printed
   * before the first request). Unmaterialized and parked declarations count:
   * the invariant is about what the vault DECLARES, not what is mounted.
   */
  hostSet(): SpaceHost[] {
    return [...this.hostStats.entries()]
      .map(([host, s]) => ({
        host,
        platform: s.platform,
        declarations: s.declarations,
      }))
      .sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  }

  /**
   * Why the run must not start, or `[]` (RFC abf58840 Ф2, AC6): the
   * classifier's refusals, then one owner/repo declared on two hosts, then
   * two hosts in the set. Checked over raw candidates, so it holds even when
   * the dedupe kept only one of the conflicting declarations.
   */
  refusalReasons(): string[] {
    const reasons = [...this.classifierRefusals];
    for (const [repoKey, hosts] of this.hostsByRepoKey) {
      if (hosts.size > 1) {
        reasons.push(
          `repo ${repoKey} is declared on ${hosts.size} hosts (${[...hosts].sort().join(", ")}) — one vault syncs with one host`,
        );
      }
    }
    const hosts = this.hostSet();
    if (hosts.length > 1) {
      reasons.push(
        `the vault declares sync units on ${hosts.length} hosts (${hosts.map((h) => h.host).join(", ")}) — one vault syncs with one host`,
      );
    }
    return reasons;
  }
}

/** One host of the declared set (see {@link SpaceSpecAccumulator.hostSet}). */
export interface SpaceHost {
  host: string;
  platform: SourcePlatform;
  /** Raw declarations naming this host (duplicates included). */
  declarations: number;
}

/**
 * A run refused before its first request (RFC abf58840 Ф2): the declared set
 * names a host the run must not reach, or more than one host. Carries every
 * reason so the surface can print them all.
 */
export class SpaceSetRefusalError extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(
      `ExoSync refused before the first request: ${reasons.join("; ")}`,
    );
    this.name = "SpaceSetRefusalError";
    this.reasons = reasons;
  }
}

// ── Expected host of this device (RFC abf58840 §Ч4, «token-host») ────────

/**
 * Vault-relative path of the DEVICE-LOCAL expected sync host: one host per
 * file (blank lines and `#` comments ignored). Absent ⇒ `github.com`. The
 * token is bound to this host: a declared set on any other host is refused
 * before the first request and no token is sent (RFC abf58840 §Ч4). Lives
 * under `.exocortex/` so a pushed vault never carries it to another device.
 */
export const EXPECTED_HOST_PATH = ".exocortex/exosync-host";

/** A malformed expected-host file — fail-loud, never a silent default. */
export class ExpectedHostError extends Error {
  constructor(detail: string) {
    super(`invalid expected-host file ${EXPECTED_HOST_PATH}: ${detail}`);
    this.name = "ExpectedHostError";
  }
}

const HOST_LINE_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;

/**
 * Parse the expected-host file. `null` text (no file) ⇒ `github.com`. Exactly
 * one host line is required; it is lower-cased. A scheme, a path, two hosts
 * or no host at all throw {@link ExpectedHostError}: a file meant to pin the
 * token to one host must never be read as "any host".
 */
export function parseExpectedHostText(text: string | null): string {
  if (text === null) return GITHUB_HOST;
  const hosts: string[] = [];
  for (const rawLine of text.split("\n")) {
    const hostLine = rawLine.replace(/\r$/, "").trim();
    if (hostLine === "" || hostLine.startsWith("#")) continue;
    hosts.push(hostLine);
  }
  if (hosts.length !== 1) {
    throw new ExpectedHostError(
      `expected exactly one host line, found ${hosts.length}`,
    );
  }
  const host = hosts[0].toLowerCase();
  if (!HOST_LINE_RE.test(host)) {
    throw new ExpectedHostError(
      `${JSON.stringify(hosts[0])} is not a bare host (no scheme, no path)`,
    );
  }
  return host;
}
