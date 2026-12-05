/**
 * CLI `fetch` transport for a GitLab-bound run (RFC abf58840 Ф3, req
 * 10ae04a4-080d-457e-9575-de1376fc459f): plain JSON `Accept`, no GitHub-only
 * header, `Bearer` authorization (GitLab accepts it for personal access
 * tokens), errors in the `GitLab request …` contract the GitLab provider
 * classifies, the configured token value masked in error text, and no API
 * default — a GitLab transport without `apiBase` is refused. The GitHub
 * transport is the control: byte-identical headers and error word.
 */

import { describe, expect, it, jest } from "@jest/globals";
import { RestPushService } from "../../../src/services/RestPushService";

const R = "@req:10ae04a4-080d-457e-9575-de1376fc459f";
const GL_TOKEN = "glpat-SECRETVALUE123";
const URL_ = "https://gitlab.example.test/api/v4/projects/7/repository/tree?ref=x";

function fetchReturning(status: number, body: string) {
  return jest.fn(async (_url: string, _init?: RequestInit) =>
    new Response(body, { status, headers: { "content-type": "application/json" } }),
  );
}

describe("RestPushService — GitLab transport (req 10ae04a4)", () => {
  it(`Q1 ${R} GitLab requests carry a JSON Accept and Bearer, and no GitHub-only header; GitHub keeps its headers`, async () => {
    const gl = fetchReturning(200, "[]");
    await new RestPushService({ token: GL_TOKEN, platform: "gitlab", apiBase: "https://gitlab.example.test/api/v4", fetchImpl: gl as unknown as typeof fetch })
      .transport()({ method: "GET", url: URL_ });
    const glHeaders = gl.mock.calls[0][1]!.headers as Record<string, string>;
    expect(glHeaders.Accept).toBe("application/json");
    expect(glHeaders.Authorization).toBe(`Bearer ${GL_TOKEN}`);
    expect(glHeaders["X-GitHub-Api-Version"]).toBeUndefined();

    const gh = fetchReturning(200, "{}");
    await new RestPushService({ token: "ghp_" + "A".repeat(36), fetchImpl: gh as unknown as typeof fetch })
      .transport()({ method: "GET", url: "https://api.github.com/repos/o/r/git/refs/heads/main" });
    const ghHeaders = gh.mock.calls[0][1]!.headers as Record<string, string>;
    expect(ghHeaders.Accept).toBe("application/vnd.github+json");
    expect(ghHeaders["X-GitHub-Api-Version"]).toBe("2022-11-28");
  });

  it(`Q2 ${R} a GitLab error reads «GitLab request {METHOD} {url} → HTTP {status}»; GitHub keeps «GitHub request»`, async () => {
    const gl = fetchReturning(404, '{"message":"404 Project Not Found"}');
    const glErr = await new RestPushService({ token: GL_TOKEN, platform: "gitlab", apiBase: "https://gitlab.example.test/api/v4", fetchImpl: gl as unknown as typeof fetch })
      .transport()({ method: "GET", url: URL_ })
      .catch((e: unknown) => e as Error);
    expect((glErr as Error).message).toBe(`GitLab request GET ${URL_} → HTTP 404: {"message":"404 Project Not Found"}`);

    const gh = fetchReturning(404, "Not Found");
    const ghErr = await new RestPushService({ token: "ghp_" + "A".repeat(36), fetchImpl: gh as unknown as typeof fetch })
      .transport()({ method: "GET", url: "https://api.github.com/repos/o/r/git/refs/heads/main" })
      .catch((e: unknown) => e as Error);
    expect((ghErr as Error).message).toMatch(/^GitHub request GET https:\/\/api\.github\.com\//);
  });

  it(`Q3 ${R} a GitLab transport without apiBase is refused — there is no GitLab default`, () => {
    expect(() => new RestPushService({ token: GL_TOKEN, platform: "gitlab" })).toThrow(/needs apiBase/);
    expect(() => new RestPushService({ token: GL_TOKEN, platform: "gitlab", apiBase: "" })).toThrow(/needs apiBase/);
  });

  it(`Q4 ${R} the GitLab token value is masked in error text`, async () => {
    const gl = fetchReturning(401, `{"message":"401 Unauthorized","echo":"${GL_TOKEN}","again":"${GL_TOKEN}"}`);
    const err = await new RestPushService({ token: GL_TOKEN, platform: "gitlab", apiBase: "https://gitlab.example.test/api/v4", fetchImpl: gl as unknown as typeof fetch })
      .transport()({ method: "GET", url: URL_ })
      .catch((e: unknown) => e as Error);
    expect((err as Error).message).not.toContain(GL_TOKEN);
    expect((err as Error).message).toContain("***REDACTED***");
  });

  it(`Q5 ${R} a GitLab transport refuses a request off the origin of its API base before fetch — the token cannot reach another host`, async () => {
    const gl = fetchReturning(200, "{}");
    const t = new RestPushService({ token: GL_TOKEN, platform: "gitlab", apiBase: "https://gitlab.example.test/api/v4", fetchImpl: gl as unknown as typeof fetch }).transport();
    for (const url of ["https://api.github.com/repos/o/r/git/refs/heads/main", "http://gitlab.example.test/api/v4/version", "https://gitlab.example.test:8443/api/v4/version", "https://evil.test/x"]) {
      await expect(t({ method: "GET", url })).rejects.toThrow(/refused — not on https:\/\/gitlab\.example\.test; no request was made/);
    }
    expect(gl).not.toHaveBeenCalled();
    await t({ method: "GET", url: URL_ });
    expect(gl).toHaveBeenCalledTimes(1);
  });
});
