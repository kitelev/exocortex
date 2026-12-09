/**
 * The API base of a sync source comes from its platform and host — one place,
 * no api.github.com default for anything that is not GitHub on github.com
 * (req 7bc5b61e-8215-4eec-acae-49d6577b18a6, RFC abf58840 §Ч4).
 * Mutants: platformApiBase.spec.json.
 */

import {
  GITHUB_API_BASE,
  GitLabRemoteRepository,
  PlatformApiBaseError,
  platformApiBase,
  type RestCommitRequest,
} from "../../../../src";

const REQ = "@req:7bc5b61e-8215-4eec-acae-49d6577b18a6";

describe("platformApiBase (req 7bc5b61e)", () => {
  it(`B1 ${REQ} GitLab: https://<host>/api/v4 — the host as URL parsing prints it (lower case, default port dropped, another port kept)`, () => {
    expect(platformApiBase("gitlab", "gitlab.example.org")).toBe("https://gitlab.example.org/api/v4");
    expect(platformApiBase("gitlab", "GitLab.Example.org:443")).toBe("https://gitlab.example.org/api/v4");
    expect(platformApiBase("gitlab", "gitlab.example.org:8443")).toBe("https://gitlab.example.org:8443/api/v4");
  });

  it(`B2 ${REQ} GitHub on github.com: https://api.github.com`, () => {
    expect(GITHUB_API_BASE).toBe("https://api.github.com");
    expect(platformApiBase("github", "github.com")).toBe("https://api.github.com");
    expect(platformApiBase("github", "GitHub.com:443")).toBe("https://api.github.com");
  });

  it(`B3 ${REQ} GitHub on another host has no API base — refused, never api.github.com`, () => {
    for (const host of ["gitlab.example.org", "github.example.org", "api.github.com"]) {
      expect(() => platformApiBase("github", host)).toThrow(PlatformApiBaseError);
    }
  });

  it(`B4 ${REQ} an empty or non-host value and an unknown platform are refused`, () => {
    const verdict = (host: string): string => {
      try {
        return platformApiBase("gitlab", host);
      } catch (e) {
        return e instanceof PlatformApiBaseError ? "refused" : String(e);
      }
    };
    for (const host of ["", " ", "gitlab.example.org/gitlab", "user@gitlab.example.org", "gitlab.example.org?x", "gitlab.example.org#x", "gitlab example", "gitlab.corp\\evil.example", "evil.example\\gitlab.corp"]) {
      expect([host, verdict(host)]).toEqual([host, "refused"]);
    }
    expect(() => platformApiBase("bitbucket" as never, "bitbucket.org")).toThrow(/unknown platform/);
  });
  it(`B5 ${REQ} the GitLab provider without an explicit base talks to https://<host>/api/v4 — the base from the platform`, async () => {
    const seen: RestCommitRequest[] = [];
    const remote = new GitLabRemoteRepository({
      transport: async (req) => {
        seen.push(req);
        throw new Error(`GitLab request ${req.method} ${req.url} → HTTP 503: stop`);
      },
      host: "GitLab.Example.org:443",
      projectPath: "group/repo",
    });
    await remote.headSha("main").catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.url.startsWith("https://gitlab.example.org/api/v4/"))).toBe(true);
  });
});
