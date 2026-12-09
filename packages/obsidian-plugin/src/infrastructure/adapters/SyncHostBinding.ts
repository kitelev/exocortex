import type { App, DataAdapter } from "obsidian";
import {
  EXPECTED_HOST_PATH,
  GITHUB_HOST,
  SpaceSetRefusalError,
  gitLabRemoteFor,
  parseExpectedHostText,
  platformApiBase,
  redactTokens,
  type RemoteRepository,
  type RestCommitTransport,
  type SourcePlatform,
  type SpaceHost,
  type SyncRepoSpec,
} from "@kitelev/exocortex-core";

import { GitHubRestClient } from "./GitHubRestClient";
import { gitLabRequestUrlTransport } from "./GitLabRequestUrlTransport";
import { LocalSecretsStore } from "./LocalSecretsStore";

/**
 * Host binding of a plugin ExoSync run (RFC abf58840 Ф5, req de7e45bc; the
 * CLI's `exosyncHostBinding` rules, req bd51bdfc п. 3-5).
 *
 * Decided while the sync set is COLLECTED — before any secret is read and
 * before any request:
 *
 *  1. the declared set names one host (the core accumulator refuses two);
 *  2. that host equals the device's expected host — `.exocortex/exosync-host`
 *     read through `vault.adapter` and parsed by the core
 *     (`parseExpectedHostText`: no file ⇒ github.com, a malformed file is a
 *     refusal). A set on any other host is refused;
 *  3. the secret is looked up for THAT host's platform: GitHub — the stored
 *     `pat` (unchanged); GitLab — its own stored secret `gitlab-pat`. The
 *     GitHub secret never goes to a GitLab host, nor the GitLab one to
 *     github.com.
 *
 * {@link syncRemoteFor} then gives the engine, the parity validator and the
 * resolver ONE transport and ONE remote factory for the bound host: GitHub —
 * `GitHubRestClient.restTransport()` and no factory (the engine's GitHub
 * default, request for request as before); GitLab — the `requestUrl` GitLab
 * transport bound to `https://<host>/api/v4` and the core's `gitLabRemoteFor`.
 * Desktop and mobile share every line: no Node API, no platform branch.
 */

/** Secret of the GitHub token (unchanged key, see `firstRunOnboarding`). */
export const GITHUB_PAT_SECRET_KEY = "pat";
/** Secret of the GitLab token — never sent to github.com. */
export const GITLAB_PAT_SECRET_KEY = "gitlab-pat";

/** The host a run talks to. */
export interface SyncHostBinding {
  host: string;
  platform: SourcePlatform;
  /** Where the expected host came from. */
  expectedHostSource: "default" | "device";
}

/** The binding of a set wholly on github.com without a device pin — the pre-Ф5 behaviour. */
export const GITHUB_DEFAULT_BINDING: SyncHostBinding = Object.freeze({
  host: GITHUB_HOST,
  platform: "github",
  expectedHostSource: "default",
});

/** The secret key of a platform. */
export function secretKeyFor(platform: SourcePlatform): string {
  return platform === "github" ? GITHUB_PAT_SECRET_KEY : GITLAB_PAT_SECRET_KEY;
}

/** A user-facing name of the token a binding needs (for the R8 notice). */
export function tokenNameFor(binding: SyncHostBinding): string {
  return binding.platform === "github"
    ? "a GitHub PAT"
    : `a GitLab token for ${binding.host}`;
}

/**
 * Read `.exocortex/exosync-host` through `vault.adapter`. Absent ⇒ `null`.
 * A read failure of an existing file propagates: an unreadable pin must fail
 * the run, not fall back to "any host".
 */
export async function readExpectedHostText(adapter: DataAdapter): Promise<string | null> {
  if (!(await adapter.exists(EXPECTED_HOST_PATH))) return null;
  return adapter.read(EXPECTED_HOST_PATH);
}

/**
 * Pin (or unpin) the device's expected host through `vault.adapter` — the same
 * file and the same core parser as the CLI, on desktop AND mobile (req
 * de7e45bc п. 1, 7: without it a phone could not bind a GitLab set at all).
 * A blank value removes the pin (the device then expects github.com). A value
 * the core parser refuses throws and nothing is written. Returns the pinned
 * host, lower-cased, or `null`.
 */
export async function writeExpectedHost(
  adapter: DataAdapter,
  value: string | null,
): Promise<string | null> {
  const trimmed = (value ?? "").trim();
  if (trimmed.length === 0) {
    if (await adapter.exists(EXPECTED_HOST_PATH)) await adapter.remove(EXPECTED_HOST_PATH);
    return null;
  }
  const host = parseExpectedHostText(`${trimmed}\n`);
  const dir = EXPECTED_HOST_PATH.slice(0, EXPECTED_HOST_PATH.lastIndexOf("/"));
  if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
  await adapter.write(EXPECTED_HOST_PATH, `${host}\n`);
  return host;
}

/**
 * Bind the declared host set to the device's expected host. Throws
 * {@link SpaceSetRefusalError} — the refusal the sync commands surface as
 * «ExoSync refused before the first request» — when the pin is malformed, the
 * set names two hosts, or the declared host is not the expected one. An empty
 * set binds to the expected host itself (nothing to sync anyway).
 */
export function bindSyncHost(
  hosts: readonly SpaceHost[],
  expectedHostText: string | null,
): SyncHostBinding {
  let expectedHost: string;
  try {
    expectedHost = parseExpectedHostText(expectedHostText);
  } catch (e) {
    throw new SpaceSetRefusalError([e instanceof Error ? e.message : String(e)]);
  }
  const expectedHostSource = expectedHostText === null ? "default" : "device";
  if (hosts.length > 1) {
    // Defence in depth: the accumulator refuses this already.
    throw new SpaceSetRefusalError([
      `the vault declares sync units on ${hosts.length} hosts (${hosts.map((h) => h.host).join(", ")}) — one vault syncs with one host`,
    ]);
  }
  if (hosts.length === 0) {
    return {
      host: expectedHost,
      platform: expectedHost === GITHUB_HOST ? "github" : "gitlab",
      expectedHostSource,
    };
  }
  const declared = hosts[0];
  if (declared.host !== expectedHost) {
    throw new SpaceSetRefusalError([
      `the declared sync units point at ${declared.host}, but this device expects ${expectedHost} (${expectedHostSource === "device" ? EXPECTED_HOST_PATH : `default — no ${EXPECTED_HOST_PATH}`}) — no request is made and no token is sent`,
    ]);
  }
  return { host: declared.host, platform: declared.platform, expectedHostSource };
}

/** What a sync consumer needs to talk to the bound host. */
export interface SyncRemote {
  binding: SyncHostBinding;
  /** The stored secret of the bound platform; `null` ⇒ the caller shows the R8 notice. */
  token: string | null;
  transport: RestCommitTransport;
  /** Absent ⇒ the consumer's GitHub default (unchanged); always set for GitLab. */
  remoteFor?: (spec: SyncRepoSpec, transport: RestCommitTransport) => RemoteRepository;
  /** Error-text masking for the bound platform (GitLab: the token value too). */
  redact: (message: string) => string;
}

/**
 * The transport of a GitLab binding without a stored token (absent or empty):
 * every request is refused before `requestUrl`. The CLI refuses such a run
 * earlier, while binding; here the callers show the R8 notice first, and this
 * keeps «no request without the token» true even for a caller that forgets to.
 */
function noTokenTransport(host: string): RestCommitTransport {
  return async (request) => {
    throw new Error(
      `GitLab request ${request.method} ${request.url} refused — no GitLab token for ${host} is stored; no request was made`,
    );
  };
}

/** `host[:port]` as URL parsing prints it, or null. */
function urlHost(host: string): string | null {
  try {
    return new URL(`https://${host}`).host;
  } catch {
    return null;
  }
}

/**
 * Read the secret of the bound platform and build the transport and remote
 * factory for the bound host (see the module docstring). Reads exactly one
 * secret: the one of the bound platform.
 */
export async function syncRemoteFor(
  app: App,
  binding: SyncHostBinding,
): Promise<SyncRemote> {
  const secrets = new LocalSecretsStore({ app });
  const token = await secrets.getSecret(secretKeyFor(binding.platform));
  if (binding.platform === "github") {
    const client = new GitHubRestClient({ app, pat: token ?? "" });
    return {
      binding,
      token,
      transport: client.restTransport(),
      redact: (m) => GitHubRestClient.redactTokens(m),
    };
  }
  const host = urlHost(binding.host);
  if (host === null) {
    throw new SpaceSetRefusalError([`the bound host ${binding.host} is not a host name — no request is made`]);
  }
  const apiBase = platformApiBase("gitlab", host);
  const value = token ?? "";
  return {
    binding,
    // An empty stored secret is no token: `null`, so the callers' R8 notice
    // (`token === null`) names the token to set (review round 3 of #4719).
    token: value.length > 0 ? value : null,
    transport:
      value.length > 0
        ? gitLabRequestUrlTransport({ apiBase, token: value })
        : noTokenTransport(binding.host),
    remoteFor: gitLabRemoteFor({ host: binding.host, baseURL: apiBase }),
    redact: (m) => redactTokens(m, value),
  };
}
