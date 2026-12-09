/**
 * Token masking of ExoSync — ONE place (req 90220a12-6e9a-43d6-b391-ee53edbc63b2,
 * RFC abf58840 §Ч5 «Маскировка», AC5).
 *
 * Masks, in this order:
 *  1. the configured secret itself (at least {@link MIN_SECRET_LENGTH}
 *     characters) — whatever its prefix, including one an administrator of a
 *     self-managed GitLab chose;
 *  2. the GitHub token shapes, as before (classic `gh[pousr]_…`, fine-grained
 *     `github_pat_…`);
 *  3. the GitLab token families of RFC abf58840 («по документации и
 *     исходникам GitLab»): `glpat-`, `glcbt-`, `gldt-`, `glrt-`, `glptt-`,
 *     `glft-`, `gloas-`, each followed by at least 20 token characters;
 *  4. the userinfo of a URL (`https://oauth2:<token>@host/…`, the form `git
 *     clone` and GitLab CI's `$CI_REPOSITORY_URL` use) — whatever the token's
 *     prefix, since a user-typed project address is echoed by the refusals
 *     and progress lines of `bootstrap` / `assetspace add` (review r1 of PR
 *     #4715).
 *
 * The same family patterns feed the secret scan before a push
 * (`secretScan.ts`, kind `gitlab-token`). A prefix configured on the device —
 * the third source of RFC §Ч5 — is not part of this delivery: no such setting
 * exists (req 90220a12, Non-goals).
 */

/** The replacement of every masked token. */
export const TOKEN_REDACTED = "***REDACTED***";

/** A configured secret shorter than this is not masked by value (it would eat ordinary words). */
export const MIN_SECRET_LENGTH = 8;

/** GitHub token shapes: classic (ghp_/gho_/ghu_/ghs_/ghr_, 36+) and fine-grained. */
export const GITHUB_TOKEN_SOURCE =
  "gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,}_[A-Za-z0-9_]{59,}";

/** The GitLab token families (RFC abf58840 §Ч5). */
export const GITLAB_TOKEN_PREFIXES: readonly string[] = Object.freeze([
  "glpat-",
  "glcbt-",
  "gldt-",
  "glrt-",
  "glptt-",
  "glft-",
  "gloas-",
]);

/** A GitLab family prefix followed by at least 20 token characters. */
export const GITLAB_TOKEN_SOURCE = `(?:${GITLAB_TOKEN_PREFIXES.map((p) => p.replace(/-$/, "")).join("|")})-[0-9A-Za-z_.\\-]{20,}`;

const TOKEN_RE = new RegExp(`(?:${GITHUB_TOKEN_SOURCE})|(?:${GITLAB_TOKEN_SOURCE})`, "g");

/** `<scheme>://<userinfo>@` — the userinfo runs to the first `@` before any `/ ? #` or space. */
const URL_USERINFO_RE = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#@]+@/g;

/**
 * Mask every token in `text`: the configured `secret` by value (when it is at
 * least {@link MIN_SECRET_LENGTH} characters), then every GitHub and GitLab
 * token shape, then the userinfo of every URL. Idempotent.
 */
export function redactTokens(text: string, secret?: string): string {
  let out = text;
  if (secret !== undefined && secret.length >= MIN_SECRET_LENGTH) {
    out = out.split(secret).join(TOKEN_REDACTED);
  }
  return out.replace(TOKEN_RE, TOKEN_REDACTED).replace(URL_USERINFO_RE, `$1${TOKEN_REDACTED}@`);
}
