/**
 * Token masking in ONE place — the configured secret by value and the GitHub
 * and GitLab token shapes (req 90220a12-6e9a-43d6-b391-ee53edbc63b2, RFC
 * abf58840 §Ч5 «Маскировка», AC5); the GitLab families also feed the secret
 * scan before a push. Mutants: tokenRedaction.spec.json, secretScan.gitlab.spec.json.
 */

import {
  GITLAB_TOKEN_PREFIXES,
  MIN_SECRET_LENGTH,
  TOKEN_REDACTED,
  redactSecrets,
  redactTokens,
  scanForSecrets,
} from "../../../../src";

const REQ = "@req:90220a12-6e9a-43d6-b391-ee53edbc63b2";

/** A token body of exactly `n` token characters (letters, digits, `_`, `.`, `-`). */
const body = (n: number): string => "Ab1_.-xYz9".repeat(Math.ceil(n / 10)).slice(0, n);

describe("tokenRedaction — one place for token masking (req 90220a12)", () => {
  it(`K1 ${REQ} the seven GitLab families with 20+ token characters are masked — every occurrence`, () => {
    expect([...GITLAB_TOKEN_PREFIXES]).toEqual(["glpat-", "glcbt-", "gldt-", "glrt-", "glptt-", "glft-", "gloas-"]);
    for (const prefix of GITLAB_TOKEN_PREFIXES) {
      const token = `${prefix}${body(20)}`;
      const out = redactTokens(`a ${token} b ${token} c`);
      expect([prefix, out]).toEqual([prefix, `a ${TOKEN_REDACTED} b ${TOKEN_REDACTED} c`]);
    }
    // A longer, routable-format token (dots inside) goes whole.
    expect(redactTokens(`x=glpat-${body(27)}.01.${body(9)};`)).toBe(`x=${TOKEN_REDACTED};`);
  });

  it(`K2 ${REQ} a family prefix with fewer than 20 token characters is not a token — prose and placeholders stay`, () => {
    for (const text of [`glpat-${body(19)}`, "a glpat- placeholder", "use glpat-…", "glpat_ABCDEFGHIJKLMNOPQRSTUV"]) {
      expect(redactTokens(text)).toBe(text);
    }
  });

  it(`K3 ${REQ} the configured secret is masked by value, every occurrence, whatever its prefix`, () => {
    const secret = "corp-Xy7Q2-k9"; // an administrator-chosen prefix, no family shape
    expect(redactTokens(`401 for ${secret} (again ${secret})`, secret)).toBe(`401 for ${TOKEN_REDACTED} (again ${TOKEN_REDACTED})`);
    expect(redactTokens(`no secret given ${secret}`)).toBe(`no secret given ${secret}`);
  });

  it(`K12 ${REQ} a configured secret shorter than ${MIN_SECRET_LENGTH} characters is not masked by value — it would eat ordinary words`, () => {
    expect(redactTokens("short abc123 short", "abc123")).toBe("short abc123 short");
    expect(redactTokens("x Ab3_q9Z y", "Ab3_q9Z")).toBe("x Ab3_q9Z y");
  });

  it(`K4 ${REQ} the GitHub shapes are masked as before`, () => {
    const classic = `ghp_${"A".repeat(36)}`;
    const fine = `github_pat_${"B".repeat(22)}_${"C".repeat(59)}`;
    expect(redactTokens(`t=${classic} f=${fine}`)).toBe(`t=${TOKEN_REDACTED} f=${TOKEN_REDACTED}`);
    expect(redactTokens(`ghp_${"A".repeat(35)}`)).toBe(`ghp_${"A".repeat(35)}`);
  });

  it(`K5 ${REQ} masking is idempotent`, () => {
    const once = redactTokens(`glpat-${body(24)} and SeCrEt-VaLuE-1`, "SeCrEt-VaLuE-1");
    expect(redactTokens(once, "SeCrEt-VaLuE-1")).toBe(once);
  });

  it(`K7 ${REQ} the userinfo of a URL is masked whatever the token's prefix — the address a user typed with a credential`, () => {
    expect(redactTokens(`got https://oauth2:corp-Xy7Q2-k9-custom@gitlab.example.org/group/repo.git (no request)`)).toBe(
      `got https://${TOKEN_REDACTED}@gitlab.example.org/group/repo.git (no request)`,
    );
    expect(redactTokens(`Pulling https://gitlab-ci-token:token-of-the-job@gitlab.example.org/g/r@main`)).toBe(
      `Pulling https://${TOKEN_REDACTED}@gitlab.example.org/g/r@main`,
    );
    // Not userinfo: an @ after the first path / query segment, an e-mail, the scp-like ssh form.
    for (const text of ["https://gitlab.example.org/g/r@main", "https://host/a?x=1@2", "mail me@example.org", "git@github.com:owner/repo.git"]) {
      expect(redactTokens(text)).toBe(text);
    }
    const once = redactTokens("see https://u:p4ss-w0rd@host/x");
    expect(redactTokens(once)).toBe(once);
  });

  it(`K9 ${REQ} masking is linear in the text: 100 000 characters of a crafted error body take well under a second`, () => {
    for (const unit of ["a.", "a+", "x://", "a:", "oauth2:", "?private_token=a", "ab:cd ", "=a", "a=b&", "=a:b", "&private_token=a"]) {
      const big = unit.repeat(Math.ceil(100_000 / unit.length));
      const t0 = performance.now();
      redactTokens(big);
      expect([unit, performance.now() - t0 < 1000]).toEqual([unit, true]);
    }
  });

  it(`K10 ${REQ} the credential of an address typed without a scheme is masked whatever its prefix`, () => {
    expect(redactTokens("got oauth2:corp-cred-X9@gitlab.example.org/g/r (no request)")).toBe(`got ${TOKEN_REDACTED}@gitlab.example.org/g/r (no request)`);
    expect(redactTokens("got 'oauth2:corp-cred-X9@gitlab.example.org:443/g/r'")).toBe(`got '${TOKEN_REDACTED}@gitlab.example.org:443/g/r'`);
    expect(redactTokens("got --url=oauth2:corp-cred-X9@gitlab.example.org/g/r")).toBe(`got --url=${TOKEN_REDACTED}@gitlab.example.org/g/r`);
    // Not a credential: a word with a colon and no host after the @.
    expect(redactTokens("see a:b@c")).toBe("see a:b@c");
  });

  it(`K11 ${REQ} the value of a credential query parameter is masked whatever its prefix`, () => {
    expect(redactTokens("Pulling https://gitlab.example.org/g/r?private_token=corp-cred-X9@main")).toBe(
      `Pulling https://gitlab.example.org/g/r?private_token=${TOKEN_REDACTED}@main`,
    );
    for (const q of ["access_token", "job_token", "oauth_token", "PRIVATE_TOKEN"]) {
      expect(redactTokens(`x?a=1&${q}=corp-cred-X9&b=2`)).toBe(`x?a=1&${q}=${TOKEN_REDACTED}&b=2`);
    }
    expect(redactTokens("(see https://h/g/r?private_token=corp-cred-X9)")).toBe(`(see https://h/g/r?private_token=${TOKEN_REDACTED})`);
    // Not a credential parameter.
    for (const text of ["https://gitlab.example.org/g/r@main", "x?token_count=5"]) expect(redactTokens(text)).toBe(text);
  });

  it(`K8 ${REQ} a configured secret of exactly ${MIN_SECRET_LENGTH} characters is masked by value`, () => {
    expect(MIN_SECRET_LENGTH).toBe(8);
    expect(redactTokens("x Ab3_q9Zx y", "Ab3_q9Zx")).toBe(`x ${TOKEN_REDACTED} y`);
  });

  it(`K6 ${REQ} the secret scan before a push finds a GitLab token (kind gitlab-token) and its redacted copy names the kind`, () => {
    const files = new Map([
      ["notes/leak.md", `token: glptt-${body(24)}\n`],
      ["notes/clean.md", "a glpat- placeholder\n"],
    ]);
    expect(scanForSecrets(files)).toEqual([{ path: "notes/leak.md", kind: "gitlab-token" }]);
    expect(redactSecrets(files.get("notes/leak.md")!)).toBe("token: [REDACTED:gitlab-token]\n");
  });
});
