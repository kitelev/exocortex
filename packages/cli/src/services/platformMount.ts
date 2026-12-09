/**
 * `bootstrap` and `assetspace add` with `--platform` (RFC abf58840 §Ч3, §Ч4,
 * req 10ae04a4-080d-457e-9575-de1376fc459f).
 *
 * The commands take a bare URL — no descriptor exists yet — so the platform is
 * an explicit flag. Everything here is decided BEFORE the first request:
 *
 *  - `--platform github` (the default) keeps the historical GitHub path; a
 *    plain https address on another host is refused with a hint, never
 *    rewritten to github.com;
 *  - `--platform gitlab` takes `https://<host>/<group>/<repo>` (one group, no
 *    subgroups) and refuses a github.com address;
 *  - the device's expected host (`.exocortex/exosync-host`) is checked before a
 *    token is read: another host is refused; an absent file is written after a
 *    successful mount, unless the vault already mounts GitHub AssetSpaces (one
 *    vault syncs with one host);
 *  - the token is `--token` or `GITLAB_TOKEN` — never `GITHUB_TOKEN`/`GH_TOKEN`.
 *
 * The mount itself goes through the GitLab provider of the remote port: the
 * archive's commit SHA comes from the head read and becomes the first-sync base.
 */

import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import {
  EXPECTED_HOST_PATH,
  GITHUB_HOST,
  GitLabRemoteRepository,
  PULL_ONLY_LIST_PATH,
  PullOnlyListError,
  parseExpectedHostText,
  parseHostedRepoURL,
  parsePullOnlyList,
  parseStrictGitHubRepoURL,
  platformApiBase,
  redactTokens,
} from "@kitelev/exocortex-core";
import {
  HostBindingRefusal,
  readExpectedHostText,
  resolveBoundToken,
} from "./exosyncHostBinding.js";
import { RestPushService } from "./RestPushService.js";
import { InvalidArgumentsError } from "../utils/errors/index.js";

/** A GitLab project the command mounts. */
export interface GitLabMountTarget {
  host: string;
  owner: string;
  repo: string;
}

/**
 * Decide the platform of a bare URL. `null` ⇒ the GitHub path (unchanged);
 * otherwise the GitLab project. Throws {@link InvalidArgumentsError} before any
 * request on a contradiction or an unsupported shape.
 */
export function resolveMountPlatform(
  url: string,
  platform: string | undefined,
): GitLabMountTarget | null {
  // A user-typed address may carry a credential (`https://oauth2:<token>@…`):
  // every refusal below echoes it masked (req 90220a12, review r1 of PR #4715).
  const shown = redactTokens(url);
  const p = platform ?? "github";
  if (p !== "github" && p !== "gitlab") {
    throw new InvalidArgumentsError(
      `--platform must be github or gitlab, got ${JSON.stringify(platform)} (no request was made)`,
    );
  }
  const hosted = parseHostedRepoURL(url.replace(/\.git$/i, ""));
  // github.com in any spelling — with a port, a subdomain (api., www.) — is
  // GitHub: never a GitLab host to send a GitLab token to.
  const onGitHub = hosted !== null && isGitHubHostName(hosted.host);
  if (p === "github") {
    if (hosted !== null && !onGitHub) {
      throw new InvalidArgumentsError(
        `${shown} is not on ${GITHUB_HOST} — for a GitLab project pass --platform gitlab (no request was made)`,
      );
    }
    return null;
  }
  if (hosted === null) {
    throw new InvalidArgumentsError(
      `--platform gitlab needs a plain https://<host>/<group>/<repo> URL (one group, no subgroups), got ${shown} (no request was made)`,
    );
  }
  if (onGitHub) {
    throw new InvalidArgumentsError(
      `--platform gitlab with a ${GITHUB_HOST} address (${shown}) — drop --platform for a GitHub repository (no request was made)`,
    );
  }
  // The host as URL parsing prints it (a default port dropped): the pin, the
  // expected-host check and the API base all see one spelling.
  let host: string;
  try {
    host = new URL(`https://${hosted.host}`).host;
  } catch {
    throw new InvalidArgumentsError(`${shown} has no valid host (no request was made)`);
  }
  return { ...hosted, host };
}

/** `github.com` or a subdomain of it, whatever the port. */
function isGitHubHostName(host: string): boolean {
  const name = host.replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
  return name === GITHUB_HOST || name.endsWith(`.${GITHUB_HOST}`);
}

/**
 * Check the device's expected host before any token is read. Returns whether
 * the file must be written after a successful mount (it is absent).
 */
export function checkExpectedHostForMount(
  vaultPath: string,
  host: string,
): { writeAfter: boolean } {
  const text = readExpectedHostText(vaultPath);
  let expected: string;
  try {
    expected = parseExpectedHostText(text);
  } catch (e) {
    throw new InvalidArgumentsError(`${(e as Error).message} (no request was made)`);
  }
  if (text !== null) {
    if (expected !== host) {
      throw new InvalidArgumentsError(
        `this device expects ${expected} (${EXPECTED_HOST_PATH}) but the project is on ${host} — one vault syncs with one host; no request was made and no token was sent`,
      );
    }
    return { writeAfter: false };
  }
  // No pin yet: the device is GitHub by default. A vault that already mounts
  // GitHub AssetSpaces must not be flipped to another host by an `add`.
  if (mountsGitHub(vaultPath)) {
    throw new InvalidArgumentsError(
      `this vault already mounts GitHub AssetSpaces (.gitmodules) and has no ${EXPECTED_HOST_PATH} — one vault syncs with one host; no request was made`,
    );
  }
  return { writeAfter: true };
}

/**
 * Before a GitHub mount: a device pinned to another host (a GitLab vault)
 * refuses it — one vault syncs with one host, and the next exosync would
 * refuse the whole set anyway.
 */
export function checkGitHubMountHost(vaultPath: string): void {
  const text = readExpectedHostText(vaultPath);
  if (text === null) return;
  let expected: string;
  try {
    expected = parseExpectedHostText(text);
  } catch (e) {
    throw new InvalidArgumentsError(`${(e as Error).message} (no request was made)`);
  }
  if (expected !== GITHUB_HOST) {
    throw new InvalidArgumentsError(
      `this device expects ${expected} (${EXPECTED_HOST_PATH}) — a ${GITHUB_HOST} repository cannot be mounted into it; one vault syncs with one host; no request was made`,
    );
  }
}

function mountsGitHub(vaultPath: string): boolean {
  let text: string;
  try {
    text = readFileSync(path.join(vaultPath, ".gitmodules"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  return /^\s*url\s*=\s*\S*github\.com[/:]/im.test(text);
}

/**
 * Pin the device's expected host after the first GitLab mount. Created with
 * `wx` (no read-then-write window); an existing file must name the same host.
 */
export function recordExpectedHost(vaultPath: string, host: string): void {
  const file = path.join(vaultPath, EXPECTED_HOST_PATH);
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeFileSync(file, `${host}\n`, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const pinned = parseExpectedHostText(readFileSync(file, "utf8"));
    if (pinned !== host) {
      throw new Error(
        `${EXPECTED_HOST_PATH} appeared during the mount and names ${pinned}, not ${host}`,
      );
    }
  }
}

/** The token for a GitLab host: `--token` or `GITLAB_TOKEN` only. */
export function gitLabMountToken(
  target: GitLabMountTarget,
  opts: { token?: string },
  env: NodeJS.ProcessEnv,
): string {
  try {
    return resolveBoundToken(
      { host: target.host, platform: "gitlab", expectedHostSource: "device" },
      opts.token !== undefined ? { token: opts.token } : {},
      env,
      () => "",
    );
  } catch (e) {
    if (e instanceof HostBindingRefusal) {
      throw new InvalidArgumentsError(`${e.message} (no request was made)`);
    }
    throw e;
  }
}

/** The GitLab provider for one project, over a GitLab-shaped CLI transport. */
export function gitLabMountRemote(
  target: GitLabMountTarget,
  token: string,
  fetchImpl?: typeof fetch,
): GitLabRemoteRepository {
  const apiBase = platformApiBase("gitlab", target.host);
  const transport = new RestPushService({
    token,
    platform: "gitlab",
    apiBase,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  }).transport();
  // One API base for both: the provider builds every URL from it, the
  // transport only checks it is set.
  return new GitLabRemoteRepository({
    transport,
    host: target.host,
    projectPath: `${target.owner}/${target.repo}`,
    baseURL: apiBase,
  });
}

/**
 * `owner/repo` of the AssetSpace a `--pull-only` mount marks (req ee0da967):
 * the GitLab project, or the GitHub repository of the URL. Throws before any
 * request when the GitHub URL is not a plain repository address.
 */
export function pullOnlyRepoOf(url: string, gitlab: GitLabMountTarget | null): { owner: string; repo: string } {
  if (gitlab !== null) return { owner: gitlab.owner, repo: gitlab.repo };
  const parsed = parseStrictGitHubRepoURL(url.replace(/\.git$/i, ""));
  if (parsed === null) {
    throw new InvalidArgumentsError(
      `--pull-only needs a plain https://github.com/<owner>/<repo> URL, got ${redactTokens(url)} (no request was made)`,
    );
  }
  return { owner: parsed.owner, repo: parsed.repo };
}

function readPullOnlyText(vaultPath: string): string | null {
  try {
    return readFileSync(path.join(vaultPath, PULL_ONLY_LIST_PATH), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Before the first request of a `--pull-only` mount: an existing list must
 * parse — a malformed one would be refused by every later sync anyway, and
 * the mount must not succeed only to leave the repository two-way.
 */
export function checkPullOnlyListForMount(vaultPath: string): void {
  const text = readPullOnlyText(vaultPath);
  if (text === null) return;
  try {
    parsePullOnlyList(text);
  } catch (e) {
    if (e instanceof PullOnlyListError) {
      throw new InvalidArgumentsError(`${e.message} — fix the list before --pull-only (no request was made)`);
    }
    throw e;
  }
}

/**
 * Mark a mounted repository pull-only (req ee0da967): append `owner/repo` to
 * the device-local list, creating it when absent; a repository already listed
 * (case-insensitively, as the list matches) is left as is.
 */
export function recordPullOnlyRepo(vaultPath: string, owner: string, repo: string): "added" | "present" {
  const line = `${owner}/${repo}`;
  const text = readPullOnlyText(vaultPath);
  if (text !== null && parsePullOnlyList(text).some((e) => e.key === line.toLowerCase())) {
    return "present";
  }
  const file = path.join(vaultPath, PULL_ONLY_LIST_PATH);
  mkdirSync(path.dirname(file), { recursive: true });
  const prefix = text === null || text.length === 0 || text.endsWith("\n") ? "" : "\n";
  // Append only the new line: rewriting the whole file would lose a line
  // another command added between our read and our write (and a crash mid
  // write would leave an empty list). A race on the duplicate check costs a
  // repeated line at worst — harmless, the list marks the repo twice.
  appendFileSync(file, `${prefix}${line}\n`, "utf8");
  return "added";
}
