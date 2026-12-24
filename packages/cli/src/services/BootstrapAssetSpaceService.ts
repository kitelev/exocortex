/**
 * Phase 6.2 + 6.3 CLI Bootstrap service — pulls AssetSpace tarballs from
 * public GitHub repos and extracts к vault `assetspaces/<folder>/`.
 *
 * Per RFC 13da049f Phase 6.2 (Bootstrap UX) + Phase 6.3 (Add AssetSpace UX).
 *
 * ## Thin adapter over the shared mount core (Issue #3423)
 *
 * The mount pipeline (fetch tarball → discover `<owner>-<repo>-<sha>/` wrapper
 * → extract SHA → zip-slip validate → materialise → `.gitmodules` mutation)
 * lives ONCE in `exocortex`: the archive of the remote-repository port (req
 * 8523b2d5 — the GitHub provider's `archive` and its `parseMountArchive`) +
 * `.gitmodules` text transforms. This service supplies the two Node-coupled
 * pieces:
 *
 *   - **{@link FileSystemPort}** over Node `fs` — `materialize()` keeps the CLI's
 *     historic **atomic stage-then-rename** strategy (temp dir → `renameSync`,
 *     EXDEV copy fallback), refusing a non-empty target. No partial state on
 *     failure.
 *   - **the tarball transport** of the GitHub provider over Node `fetch` —
 *     anonymous or PAT-authenticated tarball pull with 403 rate-limit / 404
 *     hint handling and a 50 MB size cap.
 *
 * Scope (CLI-only, desktop-only):
 *  - Uses Node 18+ native `fetch` (no Obsidian deps)
 *  - Tarball pull via `https://api.github.com/repos/<owner>/<repo>/tarball/<ref>`
 *  - Atomic extraction: temp dir → rename к target (no partial state)
 *  - Idempotent `.gitmodules` mutation (text manipulation, no `git` binary)
 *
 * Security:
 *  - URL allowlist: strict `https://github.com/<owner>/<repo>` shape only
 *  - Zip-slip protection: core rejects sym/hard links + `..` + non-wrapper
 *    entries; `materialize()` keeps a defense-in-depth resolve check
 *  - PAT redaction on every error path
 */

import { mkdirSync, writeFileSync, existsSync, renameSync, rmSync, readFileSync, readdirSync, appendFileSync, type Dirent } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, basename, resolve, sep } from "node:path";
import {
  GITHUB_API_BASE,
  GITHUB_HOST,
  GitHubRemoteRepository,
  appendGitmodulesEntry,
  redactTokens,
  stripGitmodulesEntry as coreStripGitmodulesEntry,
  parkedPathFor,
  SYNC_BRANCH,
  type FileSystemPort,
  type MountBaseStorePort,
  type MountFile,
  type RemoteRepository,
  type RestCommitTransport,
  RepositoryAudienceError,
  RepositoryAudiencesUnreadableError,
} from "@kitelev/exocortex-core";
import { RestPushService } from "./RestPushService.js";
import { OfflineMountError, mountThroughStaging, type MountPipelineContext } from "./store/mountPipeline.js";
import { isProcessAlive } from "./store/cliStore.js";

const REPO_URL_REGEX = /^https:\/\/github\.com\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/;

const MAX_TARBALL_BYTES = 50 * 1024 * 1024; // 50 MB cap (matches plugin)

export interface PullResult {
  /** Wrapper dir SHA from GitHub tarball — abbreviated (anonymous, 7-char) or full (authenticated, 40-char) hex. */
  sha: string;
  /** Number of files extracted (excludes directories). */
  fileCount: number;
}

export interface BootstrapServiceOptions {
  /** Override fetch implementation for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * GitHub PAT for authenticated tarball pulls (private repos). When empty /
   * undefined the service stays in anonymous mode (public repos only) — the
   * exact behaviour shipped before token support. Resolved by the commands
   * from `--token` flag OR `GITHUB_TOKEN`/`GH_TOKEN` env (option > env).
   */
  token?: string;
  /**
   * #3590 — records the mounted commit SHA (the first-sync 3-way merge base)
   * keyed by `repoKey`, the instant an AssetSpace is pulled. Optional: absent ⇒
   * no base recorded ⇒ first-sync of a diverged repo stays the conservative
   * full-conflict (zero regression). The CLI commands build it over the vault's
   * device-local `exosync-mountbase.local.json` (same file `exosync sync`
   * reads). See {@link MountBaseStorePort}.
   */
  mountBaseStore?: MountBaseStorePort;
  /**
   * RFC daa1988f Ф1 (req 5822b8f4) — mount through the device store, a
   * staging folder inside the vault and the vault lock, recording the
   * watermark LAST ({@link mountThroughStaging}). Set by every command that
   * knows its vault; absent ⇒ the historic temp-dir-and-rename path (unit
   * callers without a vault).
   */
  pipeline?: Omit<MountPipelineContext, "mountBaseStore">;
  /**
   * RFC daa1988f Ч2 — `apply-profile --offline`: every mount takes its
   * revision from the store (the pipeline's), the remote is never asked.
   * Without an injected `fetchImpl` the transport refuses every request —
   * defence in depth: a path that still reached for the network fails loud
   * instead of downloading.
   */
  offline?: boolean;
}

/** RFC daa1988f Ч2 — where a removal moves a mount folder before deleting it. */
export const REMOVING_ROOT = ".exocortex/removing";
const PENDING_INFIX = ".pending-";
const CHECKED_INFIX = ".checked-";
/**
 * The state, pid and time a removal appends to a moved copy's name. Only the
 * TAIL of the name is read: a repository may itself be named `x.checked-y`
 * or `x.pending-y`, and the vault's path may hold either word.
 */
const REMOVAL_TAIL = /\.(pending|checked)-(\d+)-(\d+)$/;

/** RFC daa1988f Ч2 — a folder appeared at the mount path next to its moved copy. */
function reappearedMessage(submodulePath: string, stagedRel: string): string {
  return `a new folder appeared at ${submodulePath} while its copy at ${stagedRel} was being checked; both are kept — do not sync the vault until this is resolved by hand: a sync would delete on the remote every file the new folder lacks`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads the blobs of one revision from the remote — paths and blob shas only,
 * never an archive or a blob (RFC daa1988f Ч2: the removal check of
 * `apply-profile` proves with it that a file sync never sends is on the
 * remote as it is).
 */
export interface RemoteTreeReader {
  /**
   * Every blob of the revision `sha` — a full commit sha, or an abbreviated
   * one that is first resolved through the commits API. `treeId`, when known
   * (a watermark records it), saves the commit request. Throws on a failed
   * request, a listing the remote truncated, or an abbreviated sha that does
   * not resolve to one commit.
   */
  treeOf(sha: string, treeId?: string): Promise<Array<{ path: string; blobSha: string }>>;
}

/** The transport of an offline service: no request leaves the process. */
const refuseNetwork: typeof fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  throw new Error(`offline: network request refused (${redactTokens(url)})`);
};

export class BootstrapAssetSpaceService {
  private readonly fetchImpl: typeof fetch;
  private readonly token: string;
  private readonly mountBaseStore?: MountBaseStorePort;
  private readonly pipeline?: Omit<MountPipelineContext, "mountBaseStore">;
  private readonly offline: boolean;

  constructor(opts: BootstrapServiceOptions = {}) {
    this.offline = opts.offline === true;
    this.fetchImpl = opts.fetchImpl ?? (this.offline ? refuseNetwork : globalThis.fetch);
    this.token = opts.token ?? "";
    this.mountBaseStore = opts.mountBaseStore;
    this.pipeline = opts.pipeline;
  }

  /**
   * RFC daa1988f Ч2 — the reader of remote trees with which the removal check
   * of `apply-profile` proves that a file sync never sends is on GitHub as it
   * is: paths and blob shas of one revision through the git data API, an
   * abbreviated sha first resolved through the commits API. Never built for
   * a host other than github.com, so this service's GitHub token never leaves
   * for another host.
   */
  remoteTreeReader(owner: string, repo: string): RemoteTreeReader {
    const remote = this.pipelineGitHubRemote(owner, repo);
    const rest = new RestPushService({
      ...(this.token.length > 0 ? { token: this.token } : {}),
      fetchImpl: this.fetchImpl,
    }).transport();
    return {
      treeOf: async (sha, treeId) => {
        let tree = treeId ?? "";
        if (tree.length === 0) {
          let full = sha.toLowerCase();
          if (!/^[0-9a-f]{40}$/.test(full)) {
            // The git data API takes only a full sha; the commits API resolves
            // an abbreviated one (an ambiguous prefix fails the request).
            const resp = await rest({
              method: "GET",
              url: `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(full)}`,
            });
            const json = resp?.json as { sha?: unknown } | undefined;
            const got = typeof json?.sha === "string" ? json.sha.toLowerCase() : "";
            if (!/^[0-9a-f]{40}$/.test(got) || !got.startsWith(full)) {
              throw new Error(
                `the abbreviated commit ${sha} does not resolve to one commit of ${owner}/${repo}`,
              );
            }
            full = got;
          }
          tree = (await remote.commit(full)).treeId;
        }
        return (await remote.listTree(tree)).map((e) => ({ path: e.path, blobSha: e.blobSha }));
      },
    };
  }

  /**
   * The GitHub remote of the staging pipeline: archive requests ride the
   * bootstrap's own tarball transport (its headers, timeout, 50 MB cap and
   * actionable 403/404 messages), every other read — the branch head and the
   * commit, asked only when the full sha is needed — the CLI REST transport.
   */
  private pipelineGitHubRemote(owner: string, repo: string): RemoteRepository {
    const tarball = this.tarballTransport();
    const rest = new RestPushService({
      ...(this.token.length > 0 ? { token: this.token } : {}),
      fetchImpl: this.fetchImpl,
    }).transport();
    return new GitHubRemoteRepository({
      transport: (req) => (/\/tarball\//.test(req.url) ? tarball(req) : rest(req)),
      owner,
      repo,
    });
  }

  private async mountViaPipeline(
    remote: RemoteRepository,
    host: string,
    owner: string,
    repo: string,
    ref: string,
    targetDir: string,
  ): Promise<PullResult> {
    const ctx: MountPipelineContext = {
      ...this.pipeline!,
      ...(this.mountBaseStore !== undefined ? { mountBaseStore: this.mountBaseStore } : {}),
    };
    try {
      const r = await mountThroughStaging(ctx, {
        remote,
        host,
        owner,
        repo,
        ref,
        targetDir,
        maxBytes: MAX_TARBALL_BYTES,
        ...(this.offline ? { offline: true } : {}),
      });
      return { sha: r.sha, fileCount: r.fileCount };
    } catch (err) {
      if (err instanceof OfflineMountError) throw err;
      // req f4d7a278 — a refusal by the audience rule keeps its type: it names
      // no request and no token, only the repository and the vault.
      if (
        err instanceof RepositoryAudienceError ||
        err instanceof RepositoryAudiencesUnreadableError
      )
        throw err;
      throw new Error(this.redact(err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * Replace any token-shaped substring — GitHub, and the GitLab families of
   * req 90220a12 — with ***REDACTED*** (core `redactTokens`, one place).
   * Idempotent. Defends against a token leaking via a third-party fetch-error
   * formatter that echoes request headers. Non-string inputs coerced via
   * String(). This is the GitHub tarball path: the token value is not masked
   * by value here, the GitHub masking stays as before.
   */
  private redact(message: unknown): string {
    const s = typeof message === "string" ? message : String(message);
    return redactTokens(s);
  }

  /**
   * Validate URL shape + extract owner/repo.
   * @throws if URL doesn't match strict github.com allowlist.
   */
  static parseGitHubURL(url: string): { owner: string; repo: string } {
    const m = url.match(REPO_URL_REGEX);
    if (m === null) {
      throw new Error(
        `parseGitHubURL: invalid URL shape — expected https://github.com/<owner>/<repo>, got: ${redactTokens(url)}`,
      );
    }
    return { owner: m[1], repo: m[2] };
  }

  /**
   * Derive default folder name from URL.
   * `https://github.com/kitelev/exoas-exo` → `exo` (strips `exoas-` prefix).
   * `https://github.com/kitelev/foo` → `foo` (no prefix).
   */
  static deriveFolderName(url: string): string {
    const { repo } = BootstrapAssetSpaceService.parseGitHubURL(url);
    return repo.startsWith("exoas-") ? repo.slice("exoas-".length) : repo;
  }

  /**
   * Pull tarball from a GitHub repo and extract к target dir, delegating the
   * fetch → wrapper → SHA → zip-slip → materialise pipeline to the shared core.
   * Atomic: extracts к temp dir first, then renames к target.
   * Idempotent: if target dir already exists с non-empty content, throws
   * (caller should pass --force OR pick fresh target).
   */
  async pullAssetSpace(
    repoUrl: string,
    ref: string,
    targetDir: string,
  ): Promise<PullResult> {
    const { owner, repo } = BootstrapAssetSpaceService.parseGitHubURL(repoUrl);

    // Refuse-non-empty BEFORE the network fetch (preserves original ordering —
    // no wasted tarball download when the target is already populated).
    if (existsSync(targetDir)) {
      const contents = readdirSync(targetDir);
      if (contents.length > 0) {
        throw new Error(
          `pullAssetSpace: target ${targetDir} exists и not empty — refusing к overwrite`,
        );
      }
    }

    if (this.offline && this.pipeline === undefined) {
      throw new OfflineMountError(
        `${GITHUB_HOST}/${owner}/${repo}`,
        "no device store is wired for this mount, so nothing can be mounted without the network",
      );
    }
    if (this.pipeline !== undefined) {
      return this.mountViaPipeline(
        this.pipelineGitHubRemote(owner, repo),
        GITHUB_HOST,
        owner,
        repo,
        ref,
        targetDir,
      );
    }

    // req 8523b2d5 — the GitHub path goes through the remote-repository port
    // too: `archive` of the GitHub provider over the bootstrap's own tarball
    // transport (its headers, timeout and messages), then the same parse,
    // zip-slip checks and atomic materialise as before.
    const archive = await new GitHubRemoteRepository({
      transport: this.tarballTransport(),
      owner,
      repo,
    }).archive(ref, { maxBytes: MAX_TARBALL_BYTES });
    const result: PullResult = {
      sha: archive.commitSha,
      fileCount: await this.fsPort().materialize(targetDir, archive.files),
    };

    // #3590 — record the mounted commit SHA (correct-by-construction from the
    // tarball wrapper) as the first-sync 3-way merge base, keyed by the SAME
    // `repoKey` the sync engine reads. Best-effort: a store-write failure must
    // NOT fail the pull (worst case is the conservative full-conflict on first
    // sync, never data loss).
    if (this.mountBaseStore !== undefined) {
      try {
        await this.mountBaseStore.set(
          `${owner}/${repo}#${SYNC_BRANCH}`,
          result.sha,
        );
      } catch {
        /* non-fatal — first-sync falls back to full-conflict, never a loss */
      }
    }

    return result;
  }

  /**
   * Mount through the remote-repository port (RFC abf58840 Ф3, req 10ae04a4) —
   * the GitLab path of `bootstrap` / `assetspace add --platform gitlab`. The
   * provider's `archive` reads the head first and hands back its FULL commit
   * SHA (GitLab's archive root name is never parsed); the files go through the
   * same atomic fs port as the GitHub path, under the same 50 MB cap, and that
   * SHA is recorded as the first-sync 3-way base (AC8).
   */
  async pullAssetSpaceFromRemote(
    remote: RemoteRepository,
    owner: string,
    repo: string,
    ref: string,
    targetDir: string,
    host?: string,
  ): Promise<PullResult> {
    if (this.pipeline !== undefined) {
      if (host === undefined) {
        throw new Error(`pullAssetSpace: ${owner}/${repo}: the host of the remote is required to mount through the store`);
      }
      return this.mountViaPipeline(remote, host.toLowerCase(), owner, repo, ref, targetDir);
    }
    // Refuse-non-empty BEFORE the archive is fetched (as pullAssetSpace).
    if (existsSync(targetDir) && readdirSync(targetDir).length > 0) {
      throw new Error(
        `pullAssetSpace: target ${targetDir} exists и not empty — refusing к overwrite`,
      );
    }
    let archive: { commitSha: string; files: MountFile[] };
    try {
      archive = await remote.archive(ref, { maxBytes: MAX_TARBALL_BYTES });
    } catch (err) {
      throw new Error(
        this.redact(
          `pullAssetSpace: ${owner}/${repo}@${ref}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
    const fileCount = await this.fsPort().materialize(targetDir, archive.files);
    if (this.mountBaseStore !== undefined) {
      try {
        await this.mountBaseStore.set(
          `${owner}/${repo}#${SYNC_BRANCH}`,
          archive.commitSha,
        );
      } catch {
        /* non-fatal — first-sync falls back to full-conflict, never a loss */
      }
    }
    return { sha: archive.commitSha, fileCount };
  }

  /**
   * Node `fetch`-backed tarball transport of the GitHub provider's `archive`
   * (req 8523b2d5). The provider builds the URL — the API tarball endpoint
   * `https://api.github.com/repos/<owner>/<repo>/tarball/<ref>` (wrapper
   * `<owner>-<repo>-<sha>`; the codeload tarball's `<repo>-<branch>` loses
   * the SHA) with each segment URL-encoded. Anonymous by default; attaches
   * the PAT + GitHub-required headers ONLY when a token is present (anonymous
   * request shape stays byte-identical to the pre-token behaviour). Surfaces
   * actionable 403 rate-limit / 404 hint messages, redacts PATs, and enforces
   * the 50 MB size cap.
   */
  private tarballTransport(): RestCommitTransport {
    const fetchImpl = this.fetchImpl;
    const token = this.token;
    const redact = (m: unknown): string => this.redact(m);
    return async (req) => {
      const tarballUrl = req.url;
      const init: RequestInit = { signal: AbortSignal.timeout(60_000) };
      if (token.length > 0) {
        init.headers = {
          Authorization: `Bearer ${token}`,
          "User-Agent": "exocortex-cli",
          "X-GitHub-Api-Version": "2022-11-28",
        };
      }
      let response: Awaited<ReturnType<typeof fetch>>;
      try {
        response = await fetchImpl(tarballUrl, init);
      } catch (err) {
        // Redact before re-throw: some fetch implementations embed the request
        // (incl. Authorization header) in the thrown error.
        throw new Error(
          redact(
            `pullAssetSpace: fetch error for ${tarballUrl}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
      if (!response.ok) {
        // Surface GitHub anonymous rate-limit (60 req/hour) with actionable
        // message instead of generic "fetch failed".
        if (response.status === 403) {
          const remaining = response.headers?.get?.("x-ratelimit-remaining");
          const resetEpoch = response.headers?.get?.("x-ratelimit-reset");
          if (remaining === "0" || (resetEpoch !== null && resetEpoch !== undefined)) {
            const resetAt = resetEpoch !== null && resetEpoch !== undefined
              ? new Date(Number(resetEpoch) * 1000).toISOString()
              : "unknown";
            throw new Error(
              `pullAssetSpace: GitHub anonymous API rate-limit exceeded (60 req/hour). Reset at ${resetAt}. Wait or use authenticated CLI.`,
            );
          }
        }
        // GitHub returns 404 (not 403) for private repos the caller can't see.
        if (response.status === 404) {
          const hint = token.length > 0
            ? "repo not found, or the provided token lacks access to it"
            : "if this is a private repo, pass --token <pat> (or set GITHUB_TOKEN / GH_TOKEN)";
          throw new Error(
            redact(
              `pullAssetSpace: fetch failed (404 Not Found) for ${tarballUrl} — ${hint}`,
            ),
          );
        }
        throw new Error(
          redact(
            `pullAssetSpace: fetch failed (${response.status} ${response.statusText}) for ${tarballUrl}`,
          ),
        );
      }
      const arrayBuf = await response.arrayBuffer();
      if (arrayBuf.byteLength > MAX_TARBALL_BYTES) {
        throw new Error(
          `pullAssetSpace: tarball too large (${arrayBuf.byteLength} bytes > ${MAX_TARBALL_BYTES})`,
        );
      }
      return { status: response.status, bytes: new Uint8Array(arrayBuf) };
    };
  }

  /**
   * Node `fs`-backed file-system port. `materialize()` keeps the CLI's
   * historic **atomic stage-then-rename** strategy: write every file under a
   * fresh temp dir, then `renameSync` (EXDEV copy fallback) onto the target so
   * a mid-write failure never leaves a partial tree. The core already rejected
   * `..` / non-wrapper / link entries; the per-entry resolve check below is
   * defense-in-depth against a regression in the core validation.
   */
  private fsPort(): FileSystemPort {
    return {
      async exists(p: string): Promise<boolean> {
        return existsSync(p);
      },
      async read(p: string): Promise<string> {
        return readFileSync(p, "utf8");
      },
      async write(p: string, content: string): Promise<void> {
        writeFileSync(p, content, { encoding: "utf8" });
      },
      async removeDir(p: string): Promise<void> {
        rmSync(p, { recursive: true, force: true });
      },
      async materialize(
        targetDir: string,
        files: MountFile[],
        onFileWritten?: (processed: number) => void,
      ): Promise<number> {
        const stagingDir = await mkdtemp(join(tmpdir(), `exo-bootstrap-${basename(targetDir)}-`));
        let fileCount = 0;
        try {
          for (const file of files) {
            const rel = file.relPath;
            // Segment-based `..` check (substring would reject legitimate names
            // like `foo..bar.md`) — defense-in-depth over the core's check.
            if (rel.split("/").some((s) => s === "..")) {
              throw new Error(`pullAssetSpace: path traversal detected for entry "${rel}"`);
            }
            // Zip-slip defense: resolve target, verify it stays under stagingDir.
            const target = resolve(stagingDir, rel);
            if (target !== stagingDir && !target.startsWith(stagingDir + sep)) {
              throw new Error(`pullAssetSpace: zip-slip detected for entry "${rel}"`);
            }
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, file.content);
            fileCount++;
            // Per-file progress tick (al-mount-observability) — the core
            // throttles it; the CLI bootstrap path omits onProgress so this is a
            // no-op closure here (zero cost).
            onFileWritten?.(fileCount);
          }

          // Atomic move к target.
          mkdirSync(dirname(targetDir), { recursive: true });
          try {
            renameSync(stagingDir, targetDir);
          } catch (err) {
            // EXDEV fallback. mkdtemp may put staging on a different filesystem
            // than the vault (macOS /private/var/folders/ vs ~). Copy + rm.
            if ((err as NodeJS.ErrnoException).code === "EXDEV") {
              const { cpSync } = await import("node:fs");
              cpSync(stagingDir, targetDir, { recursive: true });
              rmSync(stagingDir, { recursive: true, force: true });
            } else {
              throw err;
            }
          }
        } catch (err) {
          // Cleanup staging on any failure.
          rmSync(stagingDir, { recursive: true, force: true });
          throw err;
        }
        return fileCount;
      },
    };
  }

  /**
   * Idempotent `.gitmodules` entry insertion via the shared
   * {@link appendGitmodulesEntry} text transform. Appends only the new stanza
   * (flag `a`, TOCTOU-safe single syscall chain) when absent; no-op when the
   * `submodulePath` key is already present.
   */
  ensureGitmodulesEntry(
    vaultPath: string,
    submodulePath: string,
    repoUrl: string,
  ): { added: boolean } {
    const gitmodulesPath = join(vaultPath, ".gitmodules");
    let existing = "";
    try {
      existing = readFileSync(gitmodulesPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const { content, added } = appendGitmodulesEntry(existing, submodulePath, repoUrl);
    if (!added) return { added: false };
    // `content` is `existing + sep + newEntry`; append only the delta so the
    // write stays an `appendFileSync` (open flag `a`) rather than a read-modify-
    // write rewrite (CodeQL HIGH TOCTOU on the prior existsSync→writeFileSync).
    appendFileSync(gitmodulesPath, content.slice(existing.length), { encoding: "utf8" });
    return { added: true };
  }

  /**
   * Idempotent `.gitmodules` entry removal via the shared
   * {@link coreStripGitmodulesEntry} text transform — the unmount counterpart
   * of {@link ensureGitmodulesEntry}. No-op (returns `{ removed: false }`) when
   * `.gitmodules` is absent or has no matching stanza.
   */
  removeGitmodulesEntry(
    vaultPath: string,
    submodulePath: string,
  ): { removed: boolean } {
    const gitmodulesPath = join(vaultPath, ".gitmodules");
    let original: string;
    try {
      original = readFileSync(gitmodulesPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { removed: false };
      }
      throw err;
    }
    const rewritten = coreStripGitmodulesEntry(original, submodulePath);
    if (rewritten === original) return { removed: false };
    writeFileSync(gitmodulesPath, rewritten, { encoding: "utf8" });
    return { removed: true };
  }

  /**
   * Pure `.gitmodules` stanza strip — delegates to the shared core transform.
   * Static + side-effect free, retained for backward-compatible callers.
   */
  static stripGitmodulesEntry(content: string, submodulePath: string): string {
    return coreStripGitmodulesEntry(content, submodulePath);
  }

  /**
   * Unmount an AssetSpace: strip its `.gitmodules` stanza, then recursively
   * remove its vault folder. Idempotent — a missing folder or absent
   * `.gitmodules` stanza is a no-op.
   *
   * Ordering (stanza-first) mirrors the plugin's `RestAssetSpaceMount.unmount`.
   *
   * Safety (defense-in-depth): the `rmSync` is recursive+force, so a bad
   * `submodulePath` (empty, traversal, or non-`assetspaces/`) could escape to
   * the vault root or an unrelated directory. The path is validated — and the
   * resolved target confirmed strictly under the vault root — BEFORE any
   * mutation (including the `.gitmodules` edit).
   *
   * @param vaultPath absolute vault root.
   * @param submodulePath vault-relative mount folder (e.g. `assetspaces/kitelev/exoas-testlib`).
   * @throws if `submodulePath` is empty, contains a `..`/`.` segment, is not
   *   under `assetspaces/`, or resolves outside the vault root.
   */
  unmountAssetSpace(vaultPath: string, submodulePath: string): void {
    const target = this.assertSafeVaultTarget(
      vaultPath,
      submodulePath,
      "unmountAssetSpace",
    );
    this.removeGitmodulesEntry(vaultPath, submodulePath);
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
    }
  }

  /**
   * RFC daa1988f Ч2 — the first step of a removal: MOVE the mount folder to
   * `.exocortex/removing/<owner>/<repo>.pending-<pid>-<time>` with one rename
   * on the vault's volume. Neither a sync nor the vault loader looks there, so
   * an interrupted removal can no longer leave a partial folder in place that
   * a sync would read as deletions. The caller checks the moved copy, then
   * {@link finishRemoval} or {@link restoreRemoval}.
   *
   * @returns the vault-relative path of the moved copy, or `null` when
   *   nothing is mounted.
   */
  stageRemoval(vaultPath: string, submodulePath: string): string | null {
    const target = this.assertSafeVaultTarget(vaultPath, submodulePath, "stageRemoval");
    if (!existsSync(target)) return null;
    const segments = submodulePath.split("/").filter((x) => x.length > 0);
    const repo = segments[segments.length - 1];
    const owner = segments[segments.length - 2];
    const stagedRel = `${REMOVING_ROOT}/${owner}/${repo}${PENDING_INFIX}${process.pid}-${Date.now()}`;
    const staged = this.assertSafeVaultTarget(vaultPath, stagedRel, "stageRemoval", {
      requireAssetspacesRoot: false,
    });
    mkdirSync(dirname(staged), { recursive: true });
    try {
      renameSync(target, staged);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EXDEV") {
        throw new Error(
          `${submodulePath} cannot be moved to ${REMOVING_ROOT} with one rename: the two are on different volumes (EXDEV), and a removal needs both on the vault's volume`,
        );
      }
      throw err;
    }
    return stagedRel;
  }

  /**
   * RFC daa1988f Ч2 — undo {@link stageRemoval}: move the copy back onto its
   * mount folder. Refuses — overwriting nothing — when a folder appeared at
   * the mount path in the meantime: both are kept and named.
   */
  restoreRemoval(vaultPath: string, submodulePath: string, stagedRel: string): void {
    const target = this.assertSafeVaultTarget(vaultPath, submodulePath, "restoreRemoval");
    const staged = this.assertSafeVaultTarget(vaultPath, stagedRel, "restoreRemoval", {
      requireAssetspacesRoot: false,
    });
    if (existsSync(target)) throw new Error(reappearedMessage(submodulePath, stagedRel));
    renameSync(staged, target);
  }

  /**
   * RFC daa1988f Ч2 — the last step of a removal whose moved copy passed its
   * check: strip the `.gitmodules` stanza, mark the copy checked (a rename),
   * then delete it. A delete that stops part-way leaves a checked copy, which
   * the next {@link sweepRemovals} deletes. A folder that appeared at the
   * mount path meanwhile stops it before any change: the copy stays pending.
   */
  finishRemoval(vaultPath: string, submodulePath: string, stagedRel: string): void {
    const target = this.assertSafeVaultTarget(vaultPath, submodulePath, "finishRemoval");
    const staged = this.assertSafeVaultTarget(vaultPath, stagedRel, "finishRemoval", {
      requireAssetspacesRoot: false,
    });
    const tail = REMOVAL_TAIL.exec(basename(staged));
    if (tail === null || tail[1] !== "pending") {
      throw new Error(`finishRemoval: ${stagedRel} is not a copy moved for a removal`);
    }
    if (existsSync(target)) throw new Error(reappearedMessage(submodulePath, stagedRel));
    this.removeGitmodulesEntry(vaultPath, submodulePath);
    const checked = join(
      dirname(staged),
      `${basename(staged).slice(0, tail.index)}${CHECKED_INFIX}${tail[2]}-${tail[3]}`,
    );
    renameSync(staged, checked);
    this.removeTree(checked);
  }

  /**
   * RFC daa1988f Ч2 — what an interrupted removal left under
   * `.exocortex/removing/`, and only there: a checked copy is deleted; a
   * pending copy (moved, not yet checked) is kept and named — it may hold
   * work the check did not see. A copy whose process still runs is a removal
   * in progress and is left alone. A copy that cannot be deleted is named and
   * the rest goes on. Returns one line per copy found.
   */
  sweepRemovals(vaultPath: string): string[] {
    const root = join(vaultPath, REMOVING_ROOT);
    const out: string[] = [];
    if (!existsSync(root)) return out;
    let owners: Dirent[];
    try {
      owners = readdirSync(root, { withFileTypes: true });
    } catch (err) {
      return [`could not read ${REMOVING_ROOT}: ${messageOf(err)}`];
    }
    for (const owner of owners) {
      if (!owner.isDirectory()) continue;
      let entries: Dirent[];
      try {
        entries = readdirSync(join(root, owner.name), { withFileTypes: true });
      } catch (err) {
        out.push(`could not read ${REMOVING_ROOT}/${owner.name}: ${messageOf(err)}`);
        continue;
      }
      for (const e of entries) {
        const tail = REMOVAL_TAIL.exec(e.name);
        if (tail === null) continue;
        const rel = `${REMOVING_ROOT}/${owner.name}/${e.name}`;
        const pid = Number(tail[2]);
        // The sweep runs before this process removes anything: a copy named
        // with its own pid was left by an earlier process that had that pid.
        if (pid !== process.pid && this.isRemoverAlive(pid)) {
          out.push(`${rel} belongs to a removal still running (process ${pid}); it is left as it is`);
          continue;
        }
        if (tail[1] === "checked") {
          try {
            this.removeTree(join(vaultPath, rel));
            out.push(`removed the rest of an interrupted removal: ${rel}`);
          } catch (err) {
            out.push(`could not remove the rest of an interrupted removal ${rel} (${messageOf(err)}); it was checked before its removal — delete it by hand`);
          }
        } else {
          const repo = e.name.slice(0, tail.index);
          out.push(
            `an interrupted removal left ${rel} unchecked — it was moved there before its last check; move it back to assetspaces/${owner.name}/${repo} or delete it by hand`,
          );
        }
      }
    }
    return out;
  }

  /** Whether the process that moved a copy still runs (a seam for tests). */
  protected isRemoverAlive(pid: number): boolean {
    return isProcessAlive(pid);
  }

  /** Delete a moved copy (a seam: tests interrupt a removal here). */
  protected removeTree(abs: string): void {
    rmSync(abs, { recursive: true, force: true });
  }

  /**
   * req `d4ccc901` — PARK an AssetSpace: strip its `.gitmodules` stanza, then
   * MOVE its mount folder to `.exocortex/parked/<owner>/<repo>` instead of
   * removing it. The bytes stay on the device, so returning is a local rename
   * rather than a network pull ({@link unparkAssetSpace}).
   *
   * Reserved for SOFT (`exo__DependencyKindReference`) edges — the park/destroy
   * decision belongs to `classifyMountTransition`, not to this primitive.
   *
   * Ordering mirrors {@link unmountAssetSpace} (stanza-first) so both departures
   * from the mounted state leave the same partial state if interrupted.
   *
   * The parked root lives INSIDE the vault deliberately: `renameSync` across a
   * filesystem boundary raises `EXDEV`, and the "no download, works offline"
   * property is the whole point. `.obsidian/plugins/exocortex/` would be the
   * other in-vault candidate and is rejected — BRAT overwrites that tree on
   * plugin update, which would silently delete parked content.
   *
   * Idempotent when nothing is mounted (no-op). REFUSES — rather than
   * overwriting — when a parked copy already exists: two copies of one
   * AssetSpace is a state a crash can produce, and picking a winner silently
   * would discard whichever holds unpushed local edits.
   *
   * @throws if `submodulePath` fails the traversal guard, if either resolved
   *   path escapes the vault root, or if a parked copy already exists.
   */
  parkAssetSpace(vaultPath: string, submodulePath: string): void {
    const target = this.assertSafeVaultTarget(
      vaultPath,
      submodulePath,
      "parkAssetSpace",
    );
    const parkedRel = parkedPathFor(submodulePath);
    const parked = this.assertSafeVaultTarget(
      vaultPath,
      parkedRel,
      "parkAssetSpace",
      { requireAssetspacesRoot: false },
    );
    if (!existsSync(target)) return;
    if (existsSync(parked)) {
      throw new Error(
        `parkAssetSpace: refusing to park "${submodulePath}" — a parked copy already exists at "${parkedRel}". Resolve by hand: one of the two holds work the other does not.`,
      );
    }
    this.removeGitmodulesEntry(vaultPath, submodulePath);
    mkdirSync(dirname(parked), { recursive: true });
    renameSync(target, parked);
  }

  /**
   * req `d4ccc901` — UNPARK an AssetSpace: move it back from
   * `.exocortex/parked/<owner>/<repo>` onto its mount folder.
   *
   * Deliberately does NOT touch `.gitmodules`: the caller re-registers the
   * stanza through the SAME `ensureGitmodulesEntry` call a network pull uses, so
   * an unparked AssetSpace reaches `active` through one code path with one piece
   * of bookkeeping. Doing it here would fork that path and let the two forms of
   * materialisation drift.
   *
   * @throws if nothing is parked (the caller's plan was stale), or if the mount
   *   folder is already occupied (would clobber a live mount).
   */
  unparkAssetSpace(vaultPath: string, submodulePath: string): void {
    const target = this.assertSafeVaultTarget(
      vaultPath,
      submodulePath,
      "unparkAssetSpace",
    );
    const parkedRel = parkedPathFor(submodulePath);
    const parked = this.assertSafeVaultTarget(
      vaultPath,
      parkedRel,
      "unparkAssetSpace",
      { requireAssetspacesRoot: false },
    );
    if (!existsSync(parked)) {
      throw new Error(
        `unparkAssetSpace: nothing parked at "${parkedRel}" for "${submodulePath}"`,
      );
    }
    if (existsSync(target)) {
      throw new Error(
        `unparkAssetSpace: refusing to unpark onto existing mount "${submodulePath}"`,
      );
    }
    mkdirSync(dirname(target), { recursive: true });
    renameSync(parked, target);
  }

  /**
   * Shared traversal guard for every vault-relative path this service mutates
   * (`rmSync` / `renameSync` are recursive and force, so a bad path could escape
   * to the vault root or an unrelated directory). Validates BEFORE any mutation,
   * including the `.gitmodules` edit.
   *
   * Extracted from {@link unmountAssetSpace} when park/unpark arrived — three
   * copies of a destructive-path guard is how one of them ends up subtly weaker
   * than the others.
   *
   * @param opName caller name, so the thrown message names the real operation.
   * @param requireAssetspacesRoot `false` for the parked root, which lives under
   *   `.exocortex/` rather than `assetspaces/`; the traversal + escape checks
   *   still apply.
   */
  private assertSafeVaultTarget(
    vaultPath: string,
    relPath: string,
    opName: string,
    opts: { requireAssetspacesRoot?: boolean } = {},
  ): string {
    const requireAssetspacesRoot = opts.requireAssetspacesRoot ?? true;
    const segments = relPath.split("/");
    if (
      relPath.length === 0 ||
      (requireAssetspacesRoot && !relPath.startsWith("assetspaces/")) ||
      segments.some((s) => s.length === 0 || s === "." || s === "..")
    ) {
      throw new Error(`${opName}: refusing unsafe submodulePath "${relPath}"`);
    }
    const root = resolve(vaultPath);
    const target = resolve(root, relPath);
    if (target === root || !target.startsWith(root + sep)) {
      throw new Error(
        `${opName}: target "${target}" escapes vault root "${root}"`,
      );
    }
    return target;
  }
}
