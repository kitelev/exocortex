/**
 * Error classification of the GitHub provider (req
 * 8523b2d5-8544-4c09-8e40-c981ac38af7a, RFC abf58840 §Ч1 «Классификаторы»).
 *
 * The consumers' text matchers stay where they are until each consumer moves
 * to the port; this suite pins that, for every error the GitHub path can
 * throw, `classify` agrees with the matcher a consumer used — so swapping
 * `isNonFastForwardError(e)` for `remote.classify(e) === "race"` changes no
 * decision. The one deliberate widening is named: the commit chain's
 * compare-and-swap refusal is a `race` (no consumer applied the old matcher to
 * it — the main push loop never sets the guard).
 */

import {
  classifyGitHubError,
  isAuthError,
  isRateLimitError,
  type RemoteErrorKind,
} from "../../../../../src";
// Deprecated since RFC abf58840 Ф1 and no longer re-exported by the package index.
import { isNonFastForwardError } from "../../../../../src/services/sync/SyncEngine";
import { isRefNotFoundError } from "../../../../../src/services/sync/CredentialStore";

const API = "https://api.github.com/repos/o/r";
const http = (method: string, path: string, status: number, body = ""): Error =>
  new Error(`GitHub request ${method} ${API}/${path} → HTTP ${status}: ${body}`);
const GHE = "https://ghe.example/api/v3/repos/o/r";
const httpGhe = (method: string, path: string, status: number, body = ""): Error =>
  new Error(`GitHub request ${method} ${GHE}/${path} → HTTP ${status}: ${body}`);

/** Every error shape the GitHub path throws today, with its kind. */
const CORPUS: Array<[string, Error, RemoteErrorKind]> = [
  ["422 on the ref PATCH (non-fast-forward)", http("PATCH", "git/refs/heads/main", 422, "Update is not a fast forward"), "race"],
  ["ref update mismatch (chain)", new Error("GitHub createCommit: ref update mismatch (expected a, got b)"), "race"],
  ["422 BadObjectState on the tree POST (#3476)", http("POST", "git/trees", 422, "GitRPC::BadObjectState"), "race"],
  ["CAS refusal (chain)", new Error("GitHub createCommit: head heads/main moved since the caller's check (expected a, found b) — refusing to avoid overwriting a concurrent change"), "race"],
  ["429", http("GET", "git/trees/abc", 429, "slow down"), "rate-limit"],
  ["403 secondary rate limit", http("POST", "git/trees", 403, "You have exceeded a secondary rate limit"), "rate-limit"],
  ["403 abuse detection", http("GET", "git/blobs/abc", 403, "triggered an abuse detection mechanism"), "rate-limit"],
  ["401", http("GET", "git/refs/heads/main", 401, "Bad credentials"), "auth"],
  ["403 plain", http("POST", "git/commits", 403, "Resource not accessible by personal access token"), "auth"],
  ["404 on the head ref", http("GET", "git/refs/heads/main", 404, "Not Found"), "ref-not-found"],
  ["404 on a commit", http("GET", "git/commits/abc", 404, "Not Found"), "commit-unknown"],
  ["422 on a commit", http("GET", "git/commits/xyz", 422, "No commit found for SHA"), "commit-unknown"],
  ["404 on contents", http("GET", "contents/a.md?ref=abc", 404, "Not Found"), "not-found"],
  ["404 on a vault file under notes/git/commits/", http("GET", "contents/notes/git/commits/x.md?ref=abc", 404, "Not Found"), "not-found"],
  ["404 on the head ref behind a GHE base", httpGhe("GET", "git/refs/heads/main", 404, "Not Found"), "ref-not-found"],
  ["422 on the ref PATCH behind a GHE base", httpGhe("PATCH", "git/refs/heads/main", 422, "Update is not a fast forward"), "race"],
  ["404 on a blob", http("GET", "git/blobs/abc", 404, "Not Found"), "not-found"],
  ["404 on the empty-tree POST", http("POST", "git/trees", 404, "Not Found"), "not-found"],
  ["422 on a tree POST without BadObjectState", http("POST", "git/trees", 422, "tree entry without content"), "rejected"],
  ["500", http("GET", "git/trees/abc", 500, "boom"), "fatal"],
  ["network", new Error("GitHub request failed: fetch failed"), "fatal"],
  ["malformed answer", new Error("ExoSync: malformed tree response for abc"), "fatal"],
  ["not an Error", "plain string" as unknown as Error, "fatal"],
];

describe("classifyGitHubError — one kind per error shape", () => {
  it.each(CORPUS)("C1 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a %s", (_label, err, kind) => {
    expect(classifyGitHubError(err)).toBe(kind);
  });
});

describe("classifyGitHubError agrees with the consumers' matchers", () => {
  const all = CORPUS.map(([, e]) => e);
  const casRefusal = CORPUS[3][1];

  it("C2 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a race ⇔ isNonFastForwardError, the CAS refusal being the one named widening", () => {
    for (const e of all) {
      if (e === casRefusal) continue;
      expect([e.message, classifyGitHubError(e) === "race"]).toEqual([e.message, isNonFastForwardError(e)]);
    }
    expect(isNonFastForwardError(casRefusal)).toBe(false);
    expect(classifyGitHubError(casRefusal)).toBe("race");
  });

  it("C3 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a rate-limit ⇔ isRateLimitError, auth ⇔ isAuthError, ref-not-found ⇔ isRefNotFoundError", () => {
    for (const e of all) {
      const kind = classifyGitHubError(e);
      expect([e.message ?? e, kind === "rate-limit"]).toEqual([e.message ?? e, isRateLimitError(e)]);
      expect([e.message ?? e, kind === "auth"]).toEqual([e.message ?? e, isAuthError(e)]);
      expect([e.message ?? e, kind === "ref-not-found"]).toEqual([e.message ?? e, isRefNotFoundError(e)]);
    }
  });

  it("C4 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a a status literal inside a response BODY does not decide the kind", () => {
    expect(classifyGitHubError(http("GET", "contents/a.md?ref=x", 500, "upstream said HTTP 404"))).toBe("fatal");
    expect(classifyGitHubError(http("GET", "git/trees/x", 500, "see /git/commits/abc → HTTP 404"))).toBe("fatal");
  });

  /**
   * The named divergence (b): shapes the old matchers read wrongly because
   * they searched the whole message. Each row states BOTH verdicts, so a
   * consumer moving to `classify` sees exactly which decisions change.
   */
  it.each<[string, Error, RemoteErrorKind, (e: unknown) => boolean, boolean]>([
    ["500 quoting HTTP 401 in its body", http("GET", "git/trees/x", 500, "upstream: HTTP 401"), "fatal", isAuthError, true],
    ["502 quoting HTTP 429 in its body", http("GET", "git/trees/x", 502, "upstream: HTTP 429"), "fatal", isRateLimitError, true],
    ["500 quoting the chain's ref update mismatch", http("PATCH", "git/refs/heads/main", 500, "ref update mismatch"), "fatal", isNonFastForwardError, true],
    ["404 on a vault file under notes/git/refs/heads/", http("GET", "contents/notes/git/refs/heads/x.md?ref=a", 404, "Not Found"), "not-found", isRefNotFoundError, true],
    ["422 on a contents PUT whose path has git/refs/", http("PUT", "contents/notes/git/refs/x.md", 422, "sha wasn't supplied"), "rejected", isNonFastForwardError, true],
  ])("C4 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a named divergence: %s", (_label, err, kind, oldMatcher, oldVerdict) => {
    expect(classifyGitHubError(err)).toBe(kind);
    expect(oldMatcher(err)).toBe(oldVerdict);
  });
});
