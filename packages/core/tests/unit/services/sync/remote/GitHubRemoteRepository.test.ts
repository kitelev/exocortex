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
  const t = gh.transport();
  const old = recordTransport(t);
  const port = recordTransport(t);
  const remote = new GitHubRemoteRepository({
    transport: port.transport,
    owner: gh.owner,
    repo: gh.repo,
  });
  return { gh, old, port, remote };
}

const O = "test-owner";
const R = "test-repo";

describe("GitHubRemoteRepository — same answers, same requests as the helpers", () => {
  it("R1 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a headSha, commit, listTree", async () => {
    const { old, port, remote } = bench();
    const head = await getHeadSha(old.transport, O, R, "main");
    expect(await remote.headSha("main")).toBe(head);

    const info = await getCommitInfo(old.transport, O, R, head);
    const commit = await remote.commit(head);
    expect(commit).toEqual({ sha: info.sha, parents: info.parents, treeId: info.treeSha });

    expect(await remote.listTree(commit.treeId)).toEqual(
      await getTree(old.transport, O, R, info.treeSha),
    );
    expect(port.log).toEqual(old.log);
  });

  it("R2 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a blobText, blobBytes, blobIdAt, pathHistory", async () => {
    const { gh, old, port, remote } = bench();
    const head = gh.headSha();
    const tree = gh.trees.get(gh.commits.get(head)!.treeSha)!;
    const textSha = tree.get(A)!;
    const binSha = tree.get("bin/x.bin")!;

    expect(await remote.blobText(textSha)).toBe(await getBlobText(old.transport, O, R, textSha));
    expect([...(await remote.blobBytes(binSha))]).toEqual([
      ...(await getBlobBytes(old.transport, O, R, binSha)),
    ]);
    expect(await remote.blobIdAt(A, head)).toBe(
      await getPathBlobShaAt(old.transport, O, R, A, head),
    );
    expect(await remote.pathHistory(A, head, 30)).toEqual(
      await listPathCommitShas(old.transport, O, R, A, head, 30),
    );
    expect(port.log).toEqual(old.log);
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
  });

  it("R4 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a stops at the bound and at the root, answering null", async () => {
    const { gh, port, remote } = bench();
    const head = gh.headSha();
    const root = gh.commits.get(gh.commits.get(head)!.parents[0])!.parents[0];
    port.log.length = 0;
    expect(await remote.firstParentAncestor(head, root, 2)).toBeNull();
    expect(port.log).toHaveLength(2);
    port.log.length = 0;
    expect(await remote.firstParentAncestor(head, "f".repeat(40), 50)).toBeNull();
    expect(port.log).toHaveLength(3); // head, parent, root — then no parent
  });
});

describe("GitHubRemoteRepository — commitBatch is the 4-call chain", () => {
  it("R5 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a writes + deletions issue the requests restCreateCommit issues", async () => {
    const left = new FakeGitHubRepo({ [A]: mdAsset("u1"), [B]: mdAsset("u2") });
    const right = new FakeGitHubRepo({ [A]: mdAsset("u1"), [B]: mdAsset("u2") });
    const old = recordTransport(left.transport());
    const port = recordTransport(right.transport());
    // The head this "cycle" examined — read before the write, as the engine does.
    const examined = right.headSha();
    const writes = new Map([["assets/c.md", mdAsset("u3")]]);
    const shaOld = await restCreateCommit(old.transport, {
      owner: O, repo: R, branch: "main", files: writes, deletions: [B], message: "m",
    });
    const shaPort = await new GitHubRemoteRepository({ transport: port.transport, owner: O, repo: R })
      .commitBatch({ branch: "main", examinedHead: examined, writes, deletions: [B], message: "m" });
    expect(shaPort).toBe(shaOld);
    expect(port.log).toEqual(old.log);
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
    const got = await new GitHubRemoteRepository({ transport, owner: O, repo: R }).archive("main");
    expect(seen).toEqual([
      { method: "GET", url: `https://api.github.com/repos/${O}/${R}/tarball/main`, responseType: "bytes" },
    ]);
    expect(got.commitSha).toBe(sha);
    expect(got.files.map((f) => [f.relPath, new TextDecoder().decode(f.content)])).toEqual([
      ["assets/a.md", "hello"],
    ]);
  });

  it("R8 @req:8523b2d5-8544-4c09-8e40-c981ac38af7a GitHub caps: real tree id, size in the tree, empty tree refused, ETag", () => {
    const remote = new GitHubRemoteRepository({ transport: async () => ({}), owner: O, repo: R });
    expect(remote.caps).toEqual({
      realTreeId: true,
      treeEntrySize: true,
      emptyTreeRejected: true,
      etag: true,
    });
    expect(remote.caps).toBe(GITHUB_CAPS);
  });
});
