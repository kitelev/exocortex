import type { DataAdapter } from "obsidian";
import {
  EXPECTED_HOST_PATH,
  GITHUB_HOST,
  GitLabRemoteRepository,
  createRateLimitBudget,
  parseExpectedHostText,
  parseHostedRepoURL,
  platformApiBase,
  redactTokens,
  withRateLimitBackoff,
  type BackoffOptions,
  type RestCommitTransport,
  type Sha1Fn,
} from "@kitelev/exocortex-core";

import type { RestMountResult } from "./RestAssetSpaceMount";
import { gitLabRequestUrlTransport } from "./GitLabRequestUrlTransport";
import { readExpectedHostText, writeExpectedHost } from "./SyncHostBinding";

/**
 * Mounting a knowledge pack from GitLab in the plugin (req de7e45bc п. 8, RFC
 * abf58840 Ф6) — the plugin side of `bootstrap` / `assetspace add
 * --platform gitlab`, on desktop AND mobile through one path: `requestUrl` and
 * `vault.adapter`, no Node `fs`, git or `.gitmodules`.
 *
 * Decided BEFORE the secret is read and before any request ({@link prepare}),
 * by the CLI's rules (`platformMount.ts`):
 *
 *  - the address is `https://<host>/<group>/<repo>` (one group, no subgroups,
 *    the core's `parseHostedRepoURL`); a github.com address is refused;
 *  - the device's expected host (`.exocortex/exosync-host` through
 *    `vault.adapter`, the core's parser): a pin on another host is refused; no
 *    pin while the vault already has a knowledge pack is refused too (without a
 *    pin the device is GitHub, and one vault syncs with one host);
 *  - the token is the GitLab secret (`gitlab-pat`); none ⇒ refused.
 *
 * The files are read without the repository archive — gitlab.com answers it 406
 * to every `Sec-Fetch-Mode` but `navigate` (measured 2026-12-11), which
 * `requestUrl` cannot send — through the GitLab provider's `revisionFiles`
 * (tree + GraphQL blob batches, every file checked by git blob id, REST raw for
 * the rest). The transport is wrapped in the engine's rate-limit backoff: a 429
 * is waited out and only the refused request is repeated, so files already
 * read stay in memory. After the first successful mount of a device without a
 * pin the host is pinned.
 *
 * A GitHub address on a device pinned to another host is refused too
 * ({@link checkGitHubMountHost}): the next sync would refuse the whole set anyway.
 */

/** Total rate-limit wait one mount may spend (the free plan of gitlab.com resets a minute). */
export const GITLAB_MOUNT_RATE_LIMIT_BUDGET_MS = 10 * 60_000;

/** Largest total of files one mount reads into memory (the renderer guard of the GitHub tarball path). */
export const GITLAB_MOUNT_MAX_BYTES = 200 * 1024 * 1024;

/** Why a GitLab mount was refused before any request — drives the result panel's recovery copy. */
export type GitLabMountRefusalCause = "bad-url" | "auth";

/** A refusal raised before the secret is read or any request is made. */
export class GitLabMountRefusal extends Error {
  constructor(
    readonly failureCause: GitLabMountRefusalCause,
    message: string,
  ) {
    super(message);
    this.name = "GitLabMountRefusal";
  }
}

/** A GitLab project the mount reads. */
export interface GitLabMountTarget {
  /** `host[:port]` as URL parsing prints it, lower-case. */
  host: string;
  owner: string;
  repo: string;
}

/** Everything {@link GitLabAssetSpaceMounter.mount} needs — produced only by {@link GitLabAssetSpaceMounter.prepare}. */
export interface GitLabMountPlan extends GitLabMountTarget {
  /** The address as the user gave it (shown in notices, masked). */
  url: string;
  /** Pin the host after a successful mount: the device had no pin. */
  pinAfter: boolean;
  /** The stored GitLab token (never logged; masked in every error). */
  token: string;
}

/**
 * Parse a GitLab address — the same shape and refusals as the CLI's
 * `resolveMountPlatform` with `--platform gitlab`. Throws
 * {@link GitLabMountRefusal} (`bad-url`); never makes a request.
 */
export function parseGitLabMountUrl(url: string): GitLabMountTarget {
  const shown = redactTokens(url);
  const hosted = parseHostedRepoURL(url.trim().replace(/\.git$/i, ""));
  if (hosted === null) {
    throw new GitLabMountRefusal(
      "bad-url",
      `a GitLab knowledge pack needs a plain https://<host>/<group>/<repo> address (one group, no subgroups), got ${shown} — no request was made`,
    );
  }
  if (isGitHubHostName(hosted.host)) {
    throw new GitLabMountRefusal(
      "bad-url",
      `${shown} is on ${GITHUB_HOST} — choose GitHub as the hosting for it; no request was made`,
    );
  }
  let host: string;
  try {
    host = new URL(`https://${hosted.host}`).host;
  } catch {
    throw new GitLabMountRefusal("bad-url", `${shown} has no valid host — no request was made`);
  }
  return { host, owner: hosted.owner, repo: hosted.repo };
}

/** `github.com` or a subdomain of it, whatever the port. */
function isGitHubHostName(host: string): boolean {
  const name = host.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
  return name === GITHUB_HOST || name.endsWith(`.${GITHUB_HOST}`);
}

/** Parse the device pin, turning a malformed file into a refusal. `null` = no pin. */
async function readPin(adapter: DataAdapter): Promise<string | null> {
  const text = await readExpectedHostText(adapter);
  if (text === null) return null;
  try {
    return parseExpectedHostText(text);
  } catch (e) {
    throw new GitLabMountRefusal(
      "bad-url",
      `${e instanceof Error ? e.message : String(e)} — no request was made`,
    );
  }
}

/**
 * Before a GitHub mount: a device pinned to another host refuses it (the next
 * sync would refuse the whole set anyway). Throws {@link GitLabMountRefusal};
 * no pin or a github.com pin passes. Reads only the pin — no secret, no request.
 */
export async function checkGitHubMountHost(adapter: DataAdapter): Promise<void> {
  const pin = await readPin(adapter);
  if (pin !== null && pin !== GITHUB_HOST) {
    throw new GitLabMountRefusal(
      "bad-url",
      `this device expects ${pin} (${EXPECTED_HOST_PATH}) — a ${GITHUB_HOST} repository cannot be mounted into it; one vault syncs with one host; no request was made`,
    );
  }
}

/** The device's pinned host when it is not github.com; `null` otherwise (a malformed pin is a refusal). */
export async function pinnedGitLabHost(adapter: DataAdapter): Promise<string | null> {
  const pin = await readPin(adapter);
  return pin !== null && pin !== GITHUB_HOST ? pin : null;
}

export interface GitLabAssetSpaceMounterOptions {
  adapter: DataAdapter;
  /** The stored GitLab secret (`gitlab-pat`); `null` or empty ⇒ refused. Read only after the host checks. */
  getToken: () => Promise<string | null>;
  /** True when the vault already has a knowledge pack folder (`assetspaces/<owner>/<repo>`). */
  hasMountedPacks: () => Promise<boolean>;
  /** Materialise a read revision (`RestAssetSpaceMount.mountRevision`). */
  mountRevision: (
    owner: string,
    repo: string,
    submodulePath: string,
    revision: { commitSha: string; files: Array<{ relPath: string; content: Uint8Array }> },
  ) => Promise<RestMountResult>;
  /** SHA-1 over bytes (WebCrypto in production). */
  sha1: Sha1Fn;
  /** Test seam — the GitLab transport for an API base and token. Defaults to the `requestUrl` transport. */
  transportFor?: (apiBase: string, token: string) => RestCommitTransport;
  /** Test seam — backoff tuning (sleep, budget). Defaults to the engine's, with {@link GITLAB_MOUNT_RATE_LIMIT_BUDGET_MS}. */
  backoff?: BackoffOptions;
  /** Defaults to {@link GITLAB_MOUNT_MAX_BYTES}. */
  maxBytes?: number;
}

export class GitLabAssetSpaceMounter {
  constructor(private readonly opts: GitLabAssetSpaceMounterOptions) {}

  /**
   * Every check that must hold before the secret is read and before any
   * request: the address, the device pin, then the token. Throws
   * {@link GitLabMountRefusal}.
   */
  async prepare(url: string): Promise<GitLabMountPlan> {
    const target = parseGitLabMountUrl(url);
    const pin = await readPin(this.opts.adapter);
    let pinAfter = false;
    if (pin !== null) {
      if (pin !== target.host) {
        throw new GitLabMountRefusal(
          "bad-url",
          `this device expects ${pin} (${EXPECTED_HOST_PATH}) but the project is on ${target.host} — one vault syncs with one host; no request was made and no token was sent`,
        );
      }
    } else {
      if (await this.opts.hasMountedPacks()) {
        throw new GitLabMountRefusal(
          "bad-url",
          `this vault already has knowledge packs and no ${EXPECTED_HOST_PATH} — without it the device syncs with ${GITHUB_HOST}, and one vault syncs with one host; no request was made`,
        );
      }
      pinAfter = true;
    }
    const token = (await this.opts.getToken()) ?? "";
    if (token.length === 0) {
      throw new GitLabMountRefusal(
        "auth",
        `no GitLab token for ${target.host} is stored — set it in Settings → Exocortex → GitLab token; no request was made`,
      );
    }
    return { ...target, url, pinAfter, token };
  }

  /**
   * Read the revision `ref` of the planned project and materialise it under
   * `submodulePath`; when the plan says so, pin the host between the read and
   * the first write.
   */
  async mount(plan: GitLabMountPlan, submodulePath: string, ref = "main"): Promise<RestMountResult> {
    const apiBase = platformApiBase("gitlab", plan.host);
    // The transport masks the token in every error it raises (req de7e45bc
    // п. 5); the provider's own errors never carry it.
    const base =
      this.opts.transportFor?.(apiBase, plan.token) ??
      gitLabRequestUrlTransport({ apiBase, token: plan.token });
    const transport = withRateLimitBackoff(base, {
      budget: createRateLimitBudget(GITLAB_MOUNT_RATE_LIMIT_BUDGET_MS),
      ...this.opts.backoff,
    });
    const remote = new GitLabRemoteRepository({
      transport,
      host: plan.host,
      projectPath: `${plan.owner}/${plan.repo}`,
      baseURL: apiBase,
    });
    const revision = await remote.revisionFiles(ref, {
      sha1: this.opts.sha1,
      maxBytes: this.opts.maxBytes ?? GITLAB_MOUNT_MAX_BYTES,
    });
    // req de7e45bc п. 8 — the pin goes in after the read and BEFORE the first
    // file: a mount that fails while writing leaves its folder, and an unpinned
    // folder would read as «packs but no pin» (the retry refused) and, in «Set
    // up the engine», as a GitHub pack to re-fetch from github.com.
    if (plan.pinAfter) await this.pinHost(plan.host);
    return this.opts.mountRevision(plan.owner, plan.repo, submodulePath, revision);
  }

  /**
   * Pin the host of the first mount — after the read, before the first write.
   * A pin that appeared during the read must name the same host; another one,
   * or one that cannot be read, stops the mount before any file is written.
   */
  private async pinHost(host: string): Promise<void> {
    let appeared: string | null;
    try {
      appeared = await readPin(this.opts.adapter);
    } catch {
      throw new Error(
        `${EXPECTED_HOST_PATH} appeared during the mount and cannot be read — the mount stopped before writing any file`,
      );
    }
    if (appeared !== null) {
      if (appeared !== host) {
        throw new Error(
          `${EXPECTED_HOST_PATH} appeared during the mount and names ${appeared}, not ${host} — the mount stopped before writing any file`,
        );
      }
      return;
    }
    await writeExpectedHost(this.opts.adapter, host);
  }
}
