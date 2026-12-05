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

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import {
  EXPECTED_HOST_PATH,
  GITHUB_HOST,
  GitLabRemoteRepository,
  parseExpectedHostText,
  parseHostedRepoURL,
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
        `${url} is not on ${GITHUB_HOST} — for a GitLab project pass --platform gitlab (no request was made)`,
      );
    }
    return null;
  }
  if (hosted === null) {
    throw new InvalidArgumentsError(
      `--platform gitlab needs a plain https://<host>/<group>/<repo> URL (one group, no subgroups), got ${url} (no request was made)`,
    );
  }
  if (onGitHub) {
    throw new InvalidArgumentsError(
      `--platform gitlab with a ${GITHUB_HOST} address (${url}) — drop --platform for a GitHub repository (no request was made)`,
    );
  }
  // The host as URL parsing prints it (a default port dropped): the pin, the
  // expected-host check and the API base all see one spelling.
  let host: string;
  try {
    host = new URL(`https://${hosted.host}`).host;
  } catch {
    throw new InvalidArgumentsError(`${url} has no valid host (no request was made)`);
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
  const apiBase = `https://${target.host}/api/v4`;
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
