/**
 * Host binding of an ExoSync CLI run (RFC abf58840 Ф2, §Ч4 «token-host», AC6).
 *
 * Decided BEFORE the first request and before any token is read:
 *
 *  1. the declared set names one host (the accumulator refuses two);
 *  2. that host equals the device's expected host — `.exocortex/exosync-host`,
 *     absent ⇒ `github.com`. A set on any other host (a forgotten address
 *     rewrite in a copied registry, a substituted descriptor) is refused and
 *     no token leaves the process;
 *  3. the token is looked up for THAT host's platform: GitHub — `--token`,
 *     `GITHUB_TOKEN`, `GH_TOKEN` or `--token-from-gh` (unchanged precedence);
 *     GitLab — `--token` or `GITLAB_TOKEN` only. `GITHUB_TOKEN` / `GH_TOKEN`
 *     never go to a non-GitHub host and `--token-from-gh` is refused there.
 *
 * The CLI has no GitLab provider yet (reading arrives with RFC abf58840 Ф3), so
 * a GitLab set that passes the binding is still refused — by the command, with
 * its own message — before a transport is built. Nothing in this module talks
 * to the network.
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  EXPECTED_HOST_PATH,
  GITHUB_HOST,
  parseExpectedHostText,
  type SourcePlatform,
  type SpaceHost,
} from "@kitelev/exocortex-core";

/** The platform-specific environment variable for a GitLab token. */
export const GITLAB_TOKEN_ENV = "GITLAB_TOKEN";

/** Options of the command that bear on the binding. */
export interface HostBindingOptions {
  token?: string;
  tokenFromGh?: boolean;
}

/** A run refused by the binding — printed, then the command exits 2. */
export class HostBindingRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostBindingRefusal";
  }
}

/** The host the run talks to, and the token bound to it. */
export interface HostBinding {
  host: string;
  platform: SourcePlatform;
  /** Where the expected host came from (for the hosts line). */
  expectedHostSource: "default" | "device";
}

/**
 * Read `<vault>/.exocortex/exosync-host`. Absent ⇒ `null`. Any other read
 * failure propagates — an unreadable pin must fail the run, not fall back to
 * "any host". Read-then-catch, no exists()/read() window.
 */
export function readExpectedHostText(vaultPath: string): string | null {
  try {
    return readFileSync(path.join(vaultPath, EXPECTED_HOST_PATH), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Decide the host of the run from the declared host set and the device pin.
 * An empty set (nothing declared) binds to the expected host itself; its
 * platform is GitHub only when that host is github.com — the run then has
 * nothing to sync anyway, and the command's own "nothing to do" path applies.
 *
 * Throws {@link HostBindingRefusal} when the set names a host other than the
 * expected one. The accumulator has already refused a set of two hosts.
 */
export function bindRunHost(
  hosts: readonly SpaceHost[],
  expectedHostText: string | null,
): HostBinding {
  let expectedHost: string;
  try {
    expectedHost = parseExpectedHostText(expectedHostText);
  } catch (e) {
    throw new HostBindingRefusal((e as Error).message);
  }
  const expectedHostSource = expectedHostText === null ? "default" : "device";
  if (hosts.length > 1) {
    // Defence in depth: the accumulator refuses this already.
    throw new HostBindingRefusal(
      `the vault declares sync units on ${hosts.length} hosts (${hosts.map((h) => h.host).join(", ")}) — one vault syncs with one host`,
    );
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
    throw new HostBindingRefusal(
      `the declared sync units point at ${declared.host}, but this device expects ${expectedHost} (${expectedHostSource === "device" ? EXPECTED_HOST_PATH : `default — no ${EXPECTED_HOST_PATH}`}) — no request is made and no token is sent`,
    );
  }
  return { host: declared.host, platform: declared.platform, expectedHostSource };
}

/**
 * The token for the bound host. GitHub delegates to the command's historical
 * resolver (`resolveGitHubToken`) so its precedence — `--token-from-gh`, then
 * `--token`, `GITHUB_TOKEN`, `GH_TOKEN` — and its error text stay
 * byte-for-byte. A non-GitHub host takes `--token` or `GITLAB_TOKEN` only:
 * `GITHUB_TOKEN` / `GH_TOKEN` are never read for it and `--token-from-gh` is
 * refused.
 */
export function resolveBoundToken(
  binding: HostBinding,
  opts: HostBindingOptions,
  env: NodeJS.ProcessEnv,
  resolveGitHubToken: () => string,
): string {
  if (binding.platform === "github") return resolveGitHubToken();
  if (opts.tokenFromGh === true) {
    throw new HostBindingRefusal(
      `--token-from-gh resolves a GitHub token; the vault syncs with ${binding.host} (${binding.platform}) — use --token <pat> or ${GITLAB_TOKEN_ENV}`,
    );
  }
  const token = opts.token || env[GITLAB_TOKEN_ENV] || "";
  if (token.length === 0) {
    throw new HostBindingRefusal(
      `a token for ${binding.host} is required — use --token <pat> or set ${GITLAB_TOKEN_ENV} (GITHUB_TOKEN / GH_TOKEN are never sent to a non-GitHub host)`,
    );
  }
  return token;
}

/**
 * The line printed on stderr before the first request (RFC abf58840 §Ч4).
 * Under `--json` stdout carries the document, so this goes to stderr always.
 */
export function formatHostsLine(
  hosts: readonly SpaceHost[],
  binding: HostBinding,
): string {
  const declared =
    hosts.length === 0
      ? "none declared"
      : hosts
          .map((h) => `${h.host} (${h.platform}, ${h.declarations} declaration(s))`)
          .join(", ");
  return `[ExoSync hosts] ${declared}; bound to ${binding.host} (${binding.expectedHostSource === "device" ? EXPECTED_HOST_PATH : "default"})`;
}

/**
 * The refusal a GitLab-bound run gets until the CLI has a GitLab provider
 * (RFC abf58840 Ф3). Exists so the binding never ends in a GitHub transport
 * aimed at a GitLab set.
 */
export function unsupportedPlatformMessage(binding: HostBinding): string {
  return `ExoSync over ${binding.platform} (${binding.host}) is not available in this CLI version yet — no request is made (RFC abf58840: the GitLab provider arrives with phase Ф3)`;
}

/** Arguments of {@link bindHost} / {@link bindHostOrRefuse}. */
export interface BindHostArgs {
  vaultPath: string;
  hosts: readonly SpaceHost[];
  opts: HostBindingOptions;
  env: NodeJS.ProcessEnv;
  resolveGitHubToken: () => string;
  /** stderr sink for the hosts line. */
  err: (line: string) => void;
}

/**
 * The whole binding step of a command (RFC abf58840 Ф2), between collection
 * and the first request: bind the host, print the hosts line on stderr,
 * refuse a platform the CLI cannot talk to yet, resolve the token for the
 * bound host. Throws {@link HostBindingRefusal} — no request made, no token
 * read for a host it does not belong to.
 */
export function bindHost(args: BindHostArgs): {
  binding: HostBinding;
  token: string;
} {
  const binding = bindRunHost(args.hosts, readExpectedHostText(args.vaultPath));
  args.err(formatHostsLine(args.hosts, binding));
  if (binding.platform !== "github") {
    throw new HostBindingRefusal(unsupportedPlatformMessage(binding));
  }
  const token = resolveBoundToken(
    binding,
    args.opts,
    args.env,
    args.resolveGitHubToken,
  );
  return { binding, token };
}

/**
 * {@link bindHost} for the commands that exit with a code: a refusal is
 * printed to `out` AND `err` (callers pass a no-op `out` under `--json`) and
 * `null` is returned — the caller exits 2. Any other error propagates.
 */
export function bindHostOrRefuse(
  args: BindHostArgs & { out: (line: string) => void },
): { binding: HostBinding; token: string } | null {
  try {
    return bindHost(args);
  } catch (e) {
    if (!(e instanceof HostBindingRefusal)) throw e;
    const line = `❌ ExoSync refused before the first request: ${e.message}`;
    args.out(line);
    args.err(line);
    return null;
  }
}
