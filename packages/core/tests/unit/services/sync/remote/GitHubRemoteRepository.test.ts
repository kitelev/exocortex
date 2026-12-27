/**
 * GitHub provider of the remote-repository port (req
 * 8523b2d5-8544-4c09-8e40-c981ac38af7a, RFC abf58840 §Ч1).
 *
 * Every operation answers what the existing Git Data helper answers on the
 * same data AND issues the same requests, byte for byte — the provider is a
 * re-addressing of the GitHub path, not a new client. Run against the
 * production-shape `FakeGitHubRepo` with a recorder on each side.
 */

import { gzipSync } from "node:zlib";
import { createTar } from "nanotar";

import {
  GITHUB_CAPS,
  GitHubRemoteRepository,
  getBlobBytes,
  getBlobText,
  getCommitInfo,
  getHeadSha,
  getTree,
  restCreateCommit,
  type RestCommitTransport,
} from "../../../../../src";
import {
  getPathBlobShaAt,
  listPathCommitShas,
} from "../../../../../src/services/sync/githubRepoReader";
import { FakeGitHubRepo, mdAsset } from "../fakeGitHub";
import { recordTransport } from "../goldenRequestLog";

/**
 * A GitHub Enterprise API base: every axis runs on it, so an operation that
 * drops the configured base (and sends the token to api.github.com) shows in
 * the request log. The fake serves the api.github.com form; the adapter maps
 * the base AFTER the recorders.
 */
const GHE = "https://ghe.example/api/v3";
const viaGhe = (t: RestCommitTransport): RestCommitTransport => (req) =>
  t({ ...req, url: req.url.replace(GHE, "https://api.github.com") });

const A = "assets/a.md";
const B = "assets/b.md";
const BIN = new Uint8Array([0x00, 0xff, 0x80, 0x41]);

/** Two recorders over ONE fake: `old` drives the helper, `port` the provider. */
function bench(): {
  gh: FakeGitHubRepo;
  old: ReturnType<typeof recordTransport>;
  port: ReturnType<typeof recordTransport>;
  remote: GitHubRemoteRepository;
} {
  const gh = new FakeGitHubRepo({ [A]: mdAsset("u1"), "bin/x.bin": BIN });
  gh.commitDirect("main", { [B]: mdAsset("u2") }, "second");
  gh.commitDirect("main", { [A]: mdAsset("u1", "edit") }, "third");
  const t = viaGhe(gh.transport());
  const old = recordTransport(t);
  const port = recordTransport(t);
  const remote = new GitHubRemoteRepository({
    transport: port.transport,
    owner: gh.owner,
    repo: gh.repo,
    baseURL: GHE,
  });
  return { gh, old, port, remote };
}

const O = "test-owner";
const R = "test-repo";

/** Every request of the log went to the configured base. */
function onGhe(log: Array<{ url: string }>): void {
  expect(log.length).toBeGreaterThan(0);
  expect(log.filter((r) => !r.url.startsWith(`${GHE}/`))).toEqual([]);
}

describe("GitHubRemoteRepository — same answers, same requests as the helpers", () => {
  it("R1 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a headSha, commit, listTree", async () => {
    const { old, port, remote } = bench();
    const head = await getHeadSha(old.transport, O, R, "main", GHE);
    expect(await remote.headSha("main")).toBe(head);

    const info = await getCommitInfo(old.transport, O, R, head, GHE);
    const commit = await remote.commit(head);
    expect(commit).toEqual({ sha: info.sha, parents: info.parents, treeId: info.treeSha });

    expect(await remote.listTree(commit.treeId)).toEqual(
      await getTree(old.transport, O, R, info.treeSha, GHE),
    );
    expect(port.log).toEqual(old.log);
    onGhe(port.log);
  });

  it("R2 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a blobText, blobBytes, blobIdAt, pathHistory", async () => {
    const { gh, old, port, remote } = bench();
    const head = gh.headSha();
    const tree = gh.trees.get(gh.commits.get(head)!.treeSha)!;
    const textSha = tree.get(A)!;
    const binSha = tree.get("bin/x.bin")!;

    expect(await remote.blobText(textSha)).toBe(
      await getBlobText(old.transport, O, R, textSha, GHE),
    );
    expect([...(await remote.blobBytes(binSha))]).toEqual([
      ...(await getBlobBytes(old.transport, O, R, binSha, GHE)),
    ]);
    expect(await remote.blobIdAt(A, head)).toBe(
      await getPathBlobShaAt(old.transport, O, R, A, head, GHE),
    );
    expect(await remote.pathHistory(A, head, 30)).toEqual(
      await listPathCommitShas(old.transport, O, R, A, head, 30, GHE),
    );
    expect(port.log).toEqual(old.log);
    onGhe(port.log);
  });
});

describe("GitHubRemoteRepository — firstParentAncestor walks the first-parent chain", () => {
  it("R3 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a finds an ancestor by full or abbreviated SHA, one commit GET per step", async () => {
    const { gh, port, remote } = bench();
    const head = gh.headSha();
    const parent = gh.commits.get(head)!.parents[0];
    const root = gh.commits.get(parent)!.parents[0];

    const byFull = await remote.firstParentAncestor(head, root, 10);
    expect(byFull?.sha).toBe(root);
    expect(port.log.map((r) => r.url.split("/git/")[1])).toEqual([
      `commits/${head}`,
      `commits/${parent}`,
      `commits/${root}`,
    ]);
    expect((await remote.firstParentAncestor(head, root.slice(0, 7), 10))?.sha).toBe(root);
    expect(await remote.firstParentAncestor(head, head, 10)).toEqual(await remote.commit(head));
    onGhe(port.log);
  });

  it("R4 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a stops at the bound and at the root, answering null", async () => {
    const { gh, port, remote } = bench();
    const head = gh.headSha();
    const root = gh.commits.get(gh.commits.get(head)!.parents[0])!.parents[0];
    port.log.length = 0;
    expect(await remote.firstParentAncestor(head, root, 2)).toBeNull();
    expect(port.log).toHaveLength(2);
    onGhe(port.log);
    port.log.length = 0;
    expect(await remote.firstParentAncestor(head, "f".repeat(40), 50)).toBeNull();
    expect(port.log).toHaveLength(3); // head, parent, root — then no parent
    port.log.length = 0;
    // An empty candidate is no SHA at all — refused without a request.
    expect(await remote.firstParentAncestor(head, "", 50)).toBeNull();
    expect(port.log).toHaveLength(0);
  });
});

describe("GitHubRemoteRepository — commitBatch is the 4-call chain", () => {
  it("R5 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a writes + deletions issue the requests restCreateCommit issues", async () => {
    const left = new FakeGitHubRepo({ [A]: mdAsset("u1"), [B]: mdAsset("u2") });
    const right = new FakeGitHubRepo({ [A]: mdAsset("u1"), [B]: mdAsset("u2") });
    const old = recordTransport(viaGhe(left.transport()));
    const port = recordTransport(viaGhe(right.transport()));
    // The head this "cycle" examined — read before the write, as the engine does.
    const examined = right.headSha();
    const writes = new Map([["assets/c.md", mdAsset("u3")]]);
    const shaOld = await restCreateCommit(old.transport, {
      owner: O, repo: R, branch: "main", files: writes, deletions: [B], message: "m", baseURL: GHE,
    });
    const shaPort = await new GitHubRemoteRepository({ transport: port.transport, owner: O, repo: R, baseURL: GHE })
      .commitBatch({ branch: "main", examinedHead: examined, writes, deletions: [B], message: "m" });
    expect(shaPort).toBe(shaOld);
    expect(port.log).toEqual(old.log);
    onGhe(port.log);
  });

  it("R6 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a examinedHead alone is NOT a compare-and-swap on GitHub; requireHead is", async () => {
    const gh = new FakeGitHubRepo({ [A]: mdAsset("u1") });
    const stale = gh.headSha();
    gh.commitDirect("main", { [B]: mdAsset("u2") }, "moved");
    const remote = new GitHubRemoteRepository({ transport: gh.transport(), owner: O, repo: R });
    const writes = new Map([["assets/c.md", mdAsset("u3")]]);
    await expect(
      remote.commitBatch({ branch: "main", examinedHead: stale, writes, message: "m" }),
    ).resolves.toMatch(/^[0-9a-f]{40}$/);
    await expect(
      remote.commitBatch({ branch: "main", requireHead: stale, writes, message: "m2" }),
    ).rejects.toThrow(/moved since the caller's check/);
  });

  it("R6b @req:8523b2d5-8544-4c09-8e40-c981ac38af7a requireHead refuses with the chain's own requests — no extra head read before it", async () => {
    const mirror = (): FakeGitHubRepo => {
      const gh = new FakeGitHubRepo({ [A]: mdAsset("u1") });
      return gh;
    };
    const left = mirror();
    const right = mirror();
    const stale = left.headSha();
    left.commitDirect("main", { [B]: mdAsset("u2") }, "moved");
    right.commitDirect("main", { [B]: mdAsset("u2") }, "moved");
    const old = recordTransport(viaGhe(left.transport()));
    const port = recordTransport(viaGhe(right.transport()));
    const writes = new Map([["assets/c.md", mdAsset("u3")]]);
    await expect(
      restCreateCommit(old.transport, {
        owner: O, repo: R, branch: "main", files: writes, message: "m", expectedHeadSha: stale, baseURL: GHE,
      }),
    ).rejects.toThrow(/moved since the caller's check/);
    await expect(
      new GitHubRemoteRepository({ transport: port.transport, owner: O, repo: R, baseURL: GHE })
        .commitBatch({ branch: "main", requireHead: stale, writes, message: "m" }),
    ).rejects.toThrow(/moved since the caller's check/);
    expect(port.log).toEqual(old.log);
    onGhe(port.log);
  });

  it("R10 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a redact reaches the chain's structural error", async () => {
    const gh = new FakeGitHubRepo({ [A]: mdAsset("u1") });
    const stale = gh.headSha();
    gh.commitDirect("main", { [B]: mdAsset("u2") }, "moved");
    const remote = new GitHubRemoteRepository({
      transport: gh.transport(),
      owner: O,
      repo: R,
      redact: (m) => m.split(stale).join("<SHA>"),
    });
    const err = await remote
      .commitBatch({ branch: "main", requireHead: stale, writes: new Map([["c.md", "x"]]), message: "m" })
      .then(
        () => null,
        (e: unknown) => e as Error,
      );
    expect(err?.message).toContain("expected <SHA>");
    expect(err?.message).not.toContain(stale);
  });
});

describe("GitHubRemoteRepository — archive and caps", () => {
  it("R7 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a archive GETs the tarball as bytes and answers the wrapper's commit SHA and the files", async () => {
    const sha = "a".repeat(40);
    const tar = gzipSync(
      Buffer.from(
        createTar([
          { name: `${O}-${R}-${sha}/assets/a.md`, data: new TextEncoder().encode("hello") },
        ]),
      ),
    );
    const seen: Array<{ method: string; url: string; responseType?: string }> = [];
    const transport: RestCommitTransport = async (req) => {
      seen.push({ method: req.method, url: req.url, ...(req.responseType ? { responseType: req.responseType } : {}) });
      return { status: 200, bytes: new Uint8Array(tar) };
    };
    const got = await new GitHubRemoteRepository({ transport, owner: O, repo: R, baseURL: GHE }).archive("main");
    expect(seen).toEqual([
      { method: "GET", url: `${GHE}/repos/${O}/${R}/tarball/main`, responseType: "bytes" },
    ]);
    expect(got.commitSha).toBe(sha);
    expect(got.files.map((f) => [f.relPath, new TextDecoder().decode(f.content)])).toEqual([
      ["assets/a.md", "hello"],
    ]);
  });

  it("R12 @req:f4d7a278-f087-47d7-9267-495698d19991 archive refuses an archive of another repository — a former name answered by a redirect to the current one", async () => {
    const sha = "c".repeat(40);
    const make = (root: string): RestCommitTransport => async () => ({
      status: 200,
      bytes: new Uint8Array(
        gzipSync(Buffer.from(createTar([{ name: `${root}/a.md`, data: new TextEncoder().encode("x") }]))),
      ),
    });
    await expect(
      new GitHubRemoteRepository({ transport: make(`${O}-other-name-${sha}`), owner: O, repo: R }).archive("main"),
    ).rejects.toThrow(`the archive of ${O}/${R}@main is of another repository (root "${O}-other-name-${sha}") — it was renamed or moved; use its current name`);
    // the same pair in another case is the same repository
    const got = await new GitHubRemoteRepository({
      transport: make(`${O.toUpperCase()}-${R.toUpperCase()}-${sha}`),
      owner: O,
      repo: R,
    }).archive("main");
    expect(got.commitSha).toBe(sha);
  });

  it("R12b @req:f4d7a278-f087-47d7-9267-495698d19991 archive refuses a repository renamed to a name that starts with the one asked (a prefix is not the name)", async () => {
    const sha = "d".repeat(40);
    const transport: RestCommitTransport = async () => ({
      status: 200,
      bytes: new Uint8Array(
        gzipSync(Buffer.from(createTar([{ name: `${O}-${R}-work-${sha}/a.md`, data: new TextEncoder().encode("x") }]))),
      ),
    });
    await expect(
      new GitHubRemoteRepository({ transport, owner: O, repo: R }).archive("main"),
    ).rejects.toThrow(`is of another repository (root "${O}-${R}-work-${sha}")`);
  });

  it("R9 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a archive refuses a download larger than maxBytes, before parsing it", async () => {
    const sha = "b".repeat(40);
    const tar = gzipSync(
      Buffer.from(createTar([{ name: `${O}-${R}-${sha}/a.md`, data: new TextEncoder().encode("x") }])),
    );
    const transport: RestCommitTransport = async () => ({ status: 200, bytes: new Uint8Array(tar) });
    const remote = new GitHubRemoteRepository({ transport, owner: O, repo: R });
    await expect(remote.archive("main", { maxBytes: tar.length - 1 })).rejects.toThrow(
      `exceeds maxBytes (${tar.length} > ${tar.length - 1})`,
    );
    expect((await remote.archive("main", { maxBytes: tar.length })).commitSha).toBe(sha);
    // BEFORE parsing: oversized bytes that are not even a gzip stream are
    // refused by the size guard, not by the parser.
    const junk = new GitHubRemoteRepository({
      transport: async () => ({ status: 200, bytes: new Uint8Array(100) }),
      owner: O,
      repo: R,
    });
    await expect(junk.archive("main", { maxBytes: 99 })).rejects.toThrow("exceeds maxBytes (100 > 99)");
  });

  it("R11 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a classify reads the endpoint after the provider's own repo prefix, even under an API base with a /repos/ segment", () => {
    const base = "https://gw.corp/repos/gh";
    const remote = new GitHubRemoteRepository({ transport: async () => ({}), owner: O, repo: R, baseURL: base });
    const at = (method: string, path: string, status: number, body: string): Error =>
      new Error(`GitHub request ${method} ${base}/repos/${O}/${R}/${path} → HTTP ${status}: ${body}`);
    expect(remote.classify(at("PATCH", "git/refs/heads/main", 422, "Update is not a fast forward"))).toBe("race");
    expect(remote.classify(at("GET", "git/refs/heads/main", 404, "Not Found"))).toBe("ref-not-found");
    expect(remote.classify(at("GET", "git/commits/abc", 404, "Not Found"))).toBe("commit-unknown");
    expect(remote.classify(at("GET", "contents/notes/git/commits/x.md?ref=a", 404, "Not Found"))).toBe("not-found");
  });

  it("R8 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a GitHub caps: real tree id, size in the tree, empty tree refused, ETag", () => {
    const remote = new GitHubRemoteRepository({ transport: async () => ({}), owner: O, repo: R });
    expect(remote.caps).toEqual({
      realTreeId: true,
      treeEntrySize: true,
      emptyTreeRejected: true,
      etag: true,
      branchCompareAndSwap: true,
    });
    expect(remote.caps).toBe(GITHUB_CAPS);
  });
});
