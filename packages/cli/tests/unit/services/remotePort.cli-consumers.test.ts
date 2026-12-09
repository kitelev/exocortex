/**
 * The CLI consumers on the remote-repository port (req 8523b2d5 п. 5,
 * scenario «потребители идут через порт»; RFC abf58840 §Ч1):
 * `BootstrapAssetSpaceService.pullAssetSpace` — the GitHub mount, and through
 * it `CliApplyProfileService.execute` — and `RestPushService.push`.
 *
 * The golden recording of req f54823ff (scenario `cli-bootstrap-then-sync`)
 * proves the GitHub tarball request is byte-identical; these axes prove the
 * request now comes from the provider, and name the one divergence: the
 * provider URL-encodes the ref (a branch with `/` reaches GitHub as `%2F`,
 * which GitHub resolves to the same branch — measured 2026-12-05).
 */

import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { createTar } from "nanotar";
import { GitHubRemoteRepository, GitLabRemoteRepository } from "@kitelev/exocortex-core";
import { BootstrapAssetSpaceService } from "../../../src/services/BootstrapAssetSpaceService";
import { RestPushService } from "../../../src/services/RestPushService";
import { FakeGitLabRepo } from "../../../../core/tests/unit/services/sync/fakeGitLab";

const R = "@req:8523b2d5-8544-4c09-8e40-c981ac38af7a";

function tarball(owner: string, repo: string, sha7: string, files: Record<string, string>): Uint8Array {
  const wrapper = `${owner}-${repo}-${sha7}`;
  const tar = createTar(
    Object.entries(files).map(([p, c]) => ({ name: `${wrapper}/${p}`, data: new TextEncoder().encode(c) })),
  );
  return gzipSync(Buffer.from(tar));
}

function recordingFetch(body: Uint8Array): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("CLI consumers on the remote-repository port", () => {
  let dir: string | undefined;
  afterEach(() => {
    jest.restoreAllMocks();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it(`Y1 ${R} the GitHub mount of bootstrap goes through the GitHub provider's archive — the request keeps the bootstrap's own shape`, async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "port-bootstrap-"));
    const archive = jest.spyOn(GitHubRemoteRepository.prototype, "archive");
    const { fetchImpl, calls } = recordingFetch(tarball("kitelev", "exoas-exo", "abc1234", { "exo/a.md": "alpha" }));
    const svc = new BootstrapAssetSpaceService({ fetchImpl, token: "ghp_" + "A".repeat(36) });
    const target = path.join(dir, "assetspaces", "exo");

    const result = await svc.pullAssetSpace("https://github.com/kitelev/exoas-exo", "main", target);

    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive.mock.calls[0][0]).toBe("main");
    expect(result).toEqual({ sha: "abc1234", fileCount: 1 });
    expect(readFileSync(path.join(target, "exo/a.md"), "utf8")).toBe("alpha");
    expect(calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/kitelev/exoas-exo/tarball/main"]);
    expect(calls[0].init?.headers).toEqual({
      Authorization: `Bearer ${"ghp_" + "A".repeat(36)}`,
      "User-Agent": "exocortex-cli",
      "X-GitHub-Api-Version": "2022-11-28",
    });
  });

  it(`Y2 ${R} a ref with a slash reaches GitHub percent-encoded — the provider builds the tarball URL (named divergence)`, async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "port-bootstrap-"));
    const { fetchImpl, calls } = recordingFetch(tarball("kitelev", "exoas-exo", "abc1234", { "exo/a.md": "alpha" }));
    const svc = new BootstrapAssetSpaceService({ fetchImpl });

    await svc.pullAssetSpace("https://github.com/kitelev/exoas-exo", "feature/x", path.join(dir, "exo"));

    expect(calls.map((c) => c.url)).toEqual(["https://api.github.com/repos/kitelev/exoas-exo/tarball/feature%2Fx"]);
    // Anonymous: no headers at all, as before.
    expect(calls[0].init?.headers).toBeUndefined();
  });

  /** A fetch that answers every request with one status (no body worth reading). */
  function failingFetch(status: number, statusText: string, headers: Record<string, string> = {}): typeof fetch {
    return (async () =>
      ({
        ok: false,
        status,
        statusText,
        headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
        arrayBuffer: async () => new ArrayBuffer(0),
      }) as unknown as Response) as unknown as typeof fetch;
  }

  async function bootstrapOnce(): Promise<Array<{ url: string; init: RequestInit | undefined }>> {
    dir = mkdtempSync(path.join(os.tmpdir(), "port-bootstrap-"));
    const { fetchImpl, calls } = recordingFetch(tarball("kitelev", "exoas-exo", "abc1234", { "exo/a.md": "alpha" }));
    await new BootstrapAssetSpaceService({ fetchImpl }).pullAssetSpace(
      "https://github.com/kitelev/exoas-exo",
      "main",
      path.join(dir, "exo"),
    );
    return calls;
  }

  it(`Y5 ${R} the tarball transport keeps the bootstrap's request bound — a timeout signal on every request`, async () => {
    const calls = await bootstrapOnce();
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it(`Y8 ${R} the bound is the bootstrap's own 60 s — the request carries the signal of that very timeout`, async () => {
    const timeout = jest.spyOn(AbortSignal, "timeout");
    const calls = await bootstrapOnce();
    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(calls[0].init?.signal).toBe(timeout.mock.results[0].value);
  });

  it(`Y6 ${R} the tarball transport keeps the bootstrap's anonymous rate-limit text`, async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "port-bootstrap-"));
    const limited = new BootstrapAssetSpaceService({
      fetchImpl: failingFetch(403, "Forbidden", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" }),
    });
    await expect(
      limited.pullAssetSpace("https://github.com/kitelev/exoas-exo", "main", path.join(dir, "a")),
    ).rejects.toThrow(
      "pullAssetSpace: GitHub anonymous API rate-limit exceeded (60 req/hour). Reset at 2027-01-15T08:00:00.000Z. Wait or use authenticated CLI.",
    );
  });

  it(`Y7 ${R} the tarball transport keeps the bootstrap's text for any other failing status`, async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "port-bootstrap-"));
    const broken = new BootstrapAssetSpaceService({ fetchImpl: failingFetch(502, "Bad Gateway") });
    await expect(
      broken.pullAssetSpace("https://github.com/kitelev/exoas-exo", "main", path.join(dir, "b")),
    ).rejects.toThrow(
      "pullAssetSpace: fetch failed (502 Bad Gateway) for https://api.github.com/repos/kitelev/exoas-exo/tarball/main",
    );
  });

  it(`Y3 ${R} RestPushService.push on GitHub commits through the GitHub provider's commitBatch`, async () => {
    const batch = jest
      .spyOn(GitHubRemoteRepository.prototype, "commitBatch")
      .mockResolvedValue("c".repeat(40));
    const svc = new RestPushService({ token: "ghp_" + "A".repeat(36) });

    const sha = await svc.push("o", "r", "main", new Map([["a.md", "x"]]), "msg");

    expect(sha).toBe("c".repeat(40));
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toEqual({ branch: "main", writes: new Map([["a.md", "x"]]), message: "msg" });
  });

  it(`Y4 ${R} RestPushService.push on GitLab is the GitLab provider's write — one POST repository/commits on the project (req 8df8c12c)`, async () => {
    const batch = jest.spyOn(GitLabRemoteRepository.prototype, "commitBatch");
    const stand = new FakeGitLabRepo({ "a.md": "a" }, { host: "gitlab.example.test", projectPath: "group/repo", token: "glpat-x" });
    const fetchImpl = ((url: string, init?: Parameters<FakeGitLabRepo["fetch"]>[1]) =>
      stand.fetch(url, init)) as unknown as typeof fetch;
    const svc = new RestPushService({
      token: "glpat-x",
      platform: "gitlab",
      apiBase: "https://gitlab.example.test/api/v4",
      fetchImpl,
    });

    const sha = await svc.push("group", "repo", "main", new Map([["a.md", "x"]]), "msg");

    expect(batch).toHaveBeenCalledTimes(1);
    expect(sha).toBe(stand.headSha());
    expect(stand.headText("a.md")).toBe("x");
    // Reads (GET, and the HEAD probe of the written path) aside, one write request.
    expect(stand.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD")).toEqual([
      { method: "POST", path: `/api/v4/projects/${stand.projectId}/repository/commits` },
    ]);
  });
  it(`Y9 ${R} a long Cyrillic path absent on GitLab is created through the CLI transport: the path probe's 404 keeps its status (req 8df8c12c)`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" }, { host: "gitlab.example.test", projectPath: "group/repo", token: "glpat-x" });
    const fetchImpl = ((url: string, init?: Parameters<FakeGitLabRepo["fetch"]>[1]) =>
      stand.fetch(url, init)) as unknown as typeof fetch;
    const svc = new RestPushService({ token: "glpat-x", platform: "gitlab", apiBase: "https://gitlab.example.test/api/v4", fetchImpl });
    // ≈ 650 characters once percent-encoded: past the 512-character cut of a body.
    const long = `заметки/${"очень-длинное-имя-".repeat(6)}.md`;
    expect(long.length).toBeGreaterThan(100);

    await svc.push("group", "repo", "main", new Map([[long, "x"]]), "msg");

    expect(stand.headText(long)).toBe("x");
    expect(stand.requests.some((r) => r.method === "HEAD")).toBe(true);
  });
});
