/**
 * The API base of a sync source, derived from its platform and host — ONE
 * place (req 7bc5b61e-8215-4eec-acae-49d6577b18a6, RFC abf58840 §Ч4 «Адреса по
 * умолчанию»).
 *
 * GitHub on github.com — `https://api.github.com`; GitLab — the host's own
 * `https://<host>/api/v4`. There is no default for anything else: GitHub on
 * another host (GitHub Enterprise is out of scope), an empty or malformed
 * host and an unknown platform are refused, so no request can fall back to
 * api.github.com for a source that is not on github.com.
 */

import { GITHUB_HOST, type SourcePlatform } from "./spaceSpecCore";

/** The API base of GitHub (github.com). */
export const GITHUB_API_BASE = "https://api.github.com";

/** A platform / host pair that has no API base. */
export class PlatformApiBaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformApiBaseError";
  }
}

/**
 * `host[:port]` as URL parsing prints it — lower case, a default port dropped
 * — or a refusal when `host` is not a bare host name.
 */
function hostOf(host: string): string {
  let url: URL | undefined;
  try {
    // A backslash is a path separator to the WHATWG URL parser ("a\\b" → host
    // a): refused with the other non-host characters (review r1 of PR #4715).
    url = host.trim() === "" || /[/?#@\\\s]/.test(host) ? undefined : new URL(`https://${host}`);
  } catch {
    url = undefined;
  }
  if (url === undefined || url.host === "") {
    throw new PlatformApiBaseError(`ExoSync: ${JSON.stringify(host)} is not a host name (host[:port]) — no API base`);
  }
  return url.host;
}

/** The API base of a source on `platform` at `host`. */
export function platformApiBase(platform: SourcePlatform, host: string): string {
  const h = hostOf(host);
  switch (platform) {
    case "github":
      if (h !== GITHUB_HOST) {
        throw new PlatformApiBaseError(
          `ExoSync: a GitHub source on ${h} has no API base — only github.com is supported`,
        );
      }
      return GITHUB_API_BASE;
    case "gitlab":
      return `https://${h}/api/v4`;
    default:
      throw new PlatformApiBaseError(
        `ExoSync: unknown platform ${JSON.stringify(platform)} — no API base`,
      );
  }
}
