/**
 * GitLab provider of the remote-repository port — the read half (req
 * d72584ab-402a-4fa2-a509-61d04543cdd8, RFC abf58840 §Ч2; AC7, AC9, AC11).
 *
 * Every axis runs the provider through its real request building and response
 * parsing against the HTTP-level `FakeGitLabRepo` stand (Ф1t), over a
 * transport with the production error contract. Mutants:
 * GitLabRemoteRepository.spec.json.
 */

import * as yaml from "js-yaml";
import {
  GITLAB_CAPS,
  GITLAB_REF_NOT_FOUND_HINT,
  GitLabRemoteError,
  GitLabRemoteRepository,
  ParityValidator,
  SyncEngine,
  classifyGitLabError,
  gitLabRemoteFor,
  type RestCommitRequest,
  type RestCommitTransport,
  type SyncRepoSpec,
} from "../../../../../src";
import { gzipSync } from "node:zlib";
import { REF_NOT_FOUND_HINT } from "../../../../../src/services/sync/CredentialStore";
import { FakeGitLabRepo, readTarGz, writeTarGz } from "../fakeGitLab";
import { FakeLocalFiles, FakeWatermarkStore, alwaysMaterialized, mdAsset, sha1Hex } from "../fakeGitHub";
import { standTransport, type FetchLike } from "./gitlabStandTransport";

const REQ = "@req:d72584ab-402a-4fa2-a509-61d04543cdd8";

const fetchOf = (stand: FakeGitLabRepo): FetchLike => (url, init) => stand.fetch(url, init);

function provider(
  stand: FakeGitLabRepo,
  opts: { transport?: RestCommitTransport; log?: RestCommitRequest[] } = {},
): GitLabRemoteRepository {
  return new GitLabRemoteRepository({
    transport: opts.transport ?? standTransport(fetchOf(stand), { log: opts.log }),
    host: stand.host,
    projectPath: stand.projectPath,
  });
}

/** Stand paths (no host) of the requests it answered. */
const paths = (stand: FakeGitLabRepo): string[] => stand.requests.map((r) => `${r.method} ${r.path}`);

const BINARY = new Uint8Array([0, 1, 2, 255, 254, 0x0d, 0x0a, 0x00, 0x80, 0xc3, 0x28]);
const CYRILLIC = "заметки/Новая заметка с пробелами.md";
const CYRILLIC_TEXT = "---\nexo__Asset_uid: u-cyr\n---\n\nТекст заметки — «кириллица».\n";
const BOM_TEXT = "﻿bom first\n";

function manyFiles(n: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) out[`assets/a${String(i).padStart(3, "0")}.md`] = mdAsset(`u${i}`);
  return out;
}

describe("GitLabRemoteRepository — read half (req d72584ab)", () => {
  it(`L1 ${REQ} a GitLab below 15.10 is refused before any project request; 15.10 itself passes`, async () => {
    const old = new FakeGitLabRepo({ "a.md": "a" }, { version: "15.9.0" });
    await expect(provider(old).headSha("main")).rejects.toThrow(/15\.9\.0.*minimum 15\.10/);
    expect(paths(old)).toEqual(["GET /api/v4/version"]);

    const edge = new FakeGitLabRepo({ "a.md": "a" }, { version: "15.10.0-ee" });
    await expect(provider(edge).headSha("main")).resolves.toBe(edge.headSha());

    const garbled = new FakeGitLabRepo({ "a.md": "a" }, { version: "nightly" });
    await expect(provider(garbled).headSha("main")).rejects.toThrow(/readable version/);
    expect(paths(garbled)).toEqual(["GET /api/v4/version"]);
  });

  it(`L2 ${REQ} version and project id are read once; later requests address the project by its numeric id`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "alpha", "b.md": "beta" });
    const p = provider(stand);
    const head = await p.headSha("main");
    const commit = await p.commit(head);
    const tree = await p.listTree(commit.treeId);
    await p.blobText(tree[0].blobSha);
    await p.headSha("main");
    const all = paths(stand);
    expect(all.filter((r) => r === "GET /api/v4/version")).toHaveLength(1);
    expect(all.filter((r) => r === "GET /api/v4/projects/group%2Frepo")).toHaveLength(1);
    const rest = all.filter((r) => r !== "GET /api/v4/version" && r !== "GET /api/v4/projects/group%2Frepo");
    expect(rest.length).toBeGreaterThan(0);
    for (const r of rest) expect(r).toMatch(/^(GET|HEAD) \/api\/v4\/projects\/4242\//);
  });

  it(`L3 ${REQ} a tree of 150 files is read over several pages, blobs only, no size`, async () => {
    const files: Record<string, string | Uint8Array> = { ...manyFiles(146) };
    files[CYRILLIC] = CYRILLIC_TEXT;
    files["assets/bom.md"] = BOM_TEXT;
    files["attachments/blob.bin"] = BINARY;
    files["deep/nested/dir/x.md"] = "x";
    const stand = new FakeGitLabRepo(files);
    const p = provider(stand);
    const head = await p.headSha("main");
    const tree = await p.listTree((await p.commit(head)).treeId);
    expect(tree.map((e) => e.path).sort()).toEqual(Object.keys(files).sort());
    expect(stand.requests.filter((r) => r.path.includes("/repository/tree?")).length).toBeGreaterThanOrEqual(2);
    for (const e of tree) expect(e.size).toBeUndefined();
  });

  it(`L22 ${REQ} Cyrillic text, a leading BOM and a binary file come back exact`, async () => {
    const files: Record<string, string | Uint8Array> = {
      [CYRILLIC]: CYRILLIC_TEXT,
      "assets/bom.md": BOM_TEXT,
      "attachments/blob.bin": BINARY,
    };
    const stand = new FakeGitLabRepo(files);
    const p = provider(stand);
    const byPath = new Map((await p.listTree(await p.headSha("main"))).map((e) => [e.path, e.blobSha]));
    expect(await p.blobText(byPath.get(CYRILLIC)!)).toBe(CYRILLIC_TEXT);
    expect(await p.blobText(byPath.get("assets/bom.md")!)).toBe(BOM_TEXT);
    expect(Array.from(await p.blobBytes(byPath.get("attachments/blob.bin")!))).toEqual(Array.from(BINARY));
  });

  it(`L4 ${REQ} only the page_token of a next-page link is used — the address is the project's own, wherever the link points`, async () => {
    const stand = new FakeGitLabRepo(manyFiles(250));
    for (const elsewhere of [
      "https://evil.test/api/v4/projects/4242/repository/tree",
      `https://${stand.host}/api/v4/projects/9999/repository/tree`,
      `http://${stand.host}/api/v4/projects/4242/repository/tree`,
      // What a GitLab behind a TLS-terminating proxy may print as its own URL.
      `http://${stand.host}:443/api/v4/projects/4242/repository/tree`,
    ]) {
      const sent: string[] = [];
      const inner = standTransport(fetchOf(stand));
      const rewriting: RestCommitTransport = async (req) => {
        sent.push(req.url);
        const resp = await inner(req);
        if (!req.url.includes("/repository/tree?")) return resp;
        return {
          ...resp,
          headers: (name) => {
            const v = resp.headers?.(name);
            if (name.toLowerCase() !== "link" || v === undefined || v === null) return v;
            return v.replace(/<[^>?]*\?/, `<${elsewhere}?`);
          },
        };
      };
      const p = provider(stand, { transport: rewriting });
      const tree = await p.listTree(await p.headSha("main"));
      expect(tree).toHaveLength(250);
      const treeReqs = sent.filter((u) => u.includes("/repository/tree?"));
      expect(treeReqs.length).toBeGreaterThanOrEqual(3);
      for (const u of treeReqs) expect(u.startsWith(`https://${stand.host}/api/v4/projects/4242/repository/tree?`)).toBe(true);
    }
  });

  it(`L5 ${REQ} the treeId of a GitLab commit is its SHA; caps say there is no real tree id`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "1" });
    const first = stand.headSha()!;
    const second = stand.commitDirect({ "a.md": "2" });
    const c = await provider(stand).commit(second);
    expect(c).toEqual({ sha: second, parents: [first], treeId: second });
    expect(GITLAB_CAPS.realTreeId).toBe(false);
    expect(GITLAB_CAPS.treeEntrySize).toBe(false);
  });

  it(`L6 ${REQ} D22 on GitLab: a self-consistent watermark syncs, a rootTreeSha that is not lastSyncedSha is a base-mismatch`, async () => {
    const files = { "assets/a.md": mdAsset("u1"), "assets/b.md": mdAsset("u2") };
    const stand = new FakeGitLabRepo(files);
    const spec: SyncRepoSpec = {
      owner: "group",
      repo: "repo",
      branch: "main",
      repoKey: "group/repo#main",
      localPath: "assetspaces/group/repo",
    };
    const local = new FakeLocalFiles({ ...files });
    const watermarks = new FakeWatermarkStore();
    const engine = new SyncEngine({
      transport: standTransport(fetchOf(stand)),
      watermarkStore: watermarks,
      materializationCheck: alwaysMaterialized(),
      localFilesFor: () => local,
      sha1: sha1Hex,
      remoteFor: gitLabRemoteFor({ host: stand.host }),
    });
    expect((await engine.sync(spec)).status).toBe("synced");
    const rec = watermarks.records.get(spec.repoKey)!;
    expect(rec.lastSyncedSha).toBe(stand.headSha());
    expect(rec.rootTreeSha).toBe(rec.lastSyncedSha);

    stand.commitDirect({ "assets/b.md": mdAsset("u2", "remote edit") });
    const pulled = await engine.sync(spec);
    expect(pulled.status).toBe("synced");
    expect(local.files.get("assets/b.md")).toBe(mdAsset("u2", "remote edit"));

    const good = watermarks.records.get(spec.repoKey)!;
    // Corruption: the stored root tree is the commit's REAL tree id — what a
    // GitHub-shaped watermark would hold — not the commit SHA.
    watermarks.records.set(spec.repoKey, { ...good, rootTreeSha: stand.store.commit(good.lastSyncedSha)!.treeSha });
    stand.commitDirect({ "assets/a.md": mdAsset("u1", "second remote edit") });
    const caught = await engine.sync(spec);
    expect(caught.status).toBe("full-conflict");
  });

  it(`L7 ${REQ} the archive strips its single root of any name and takes the SHA from the head read`, async () => {
    const files: Record<string, string | Uint8Array> = { "a.md": "a", [CYRILLIC]: CYRILLIC_TEXT, "attachments/blob.bin": BINARY };
    const stand = new FakeGitLabRepo(files);
    const inner = standTransport(fetchOf(stand));
    const sent: string[] = [];
    // The root folder renamed to a name with no SHA in it: a provider that read
    // the SHA from the root name cannot pass.
    const renaming: RestCommitTransport = async (req) => {
      sent.push(`${req.method} ${req.url}`);
      const resp = await inner(req);
      if (!req.url.includes("/repository/archive.tar.gz") || resp.bytes === undefined) return resp;
      const tar = readTarGz(resp.bytes);
      const root = tar.entries[0].path.split("/")[0];
      const renamed = tar.entries.map((e) => ({ ...e, path: `weird-root${e.path.slice(root.length)}` }));
      return { ...resp, bytes: writeTarGz(tar.global, renamed, 0) };
    };
    const p = provider(stand, { transport: renaming });
    const arch = await p.archive("main");
    expect(arch.commitSha).toBe(stand.headSha());
    const got = new Map(arch.files.map((f) => [f.relPath, f.content]));
    expect([...got.keys()].sort()).toEqual(Object.keys(files).sort());
    expect(new TextDecoder().decode(got.get(CYRILLIC))).toBe(CYRILLIC_TEXT);
    expect(Array.from(got.get("attachments/blob.bin")!)).toEqual(Array.from(BINARY));
    const archiveReq = sent.find((r) => r.includes("/repository/archive.tar.gz"))!;
    expect(archiveReq).toContain(`sha=${stand.headSha()}`);
    expect(sent.findIndex((r) => r.includes("/repository/branches/main"))).toBeLessThan(sent.indexOf(archiveReq));

    // A full SHA is taken as is — no head read.
    const old = stand.headSha()!;
    stand.commitDirect({ "a.md": "newer" });
    const before = sent.length;
    const pinned = await p.archive(old);
    expect(pinned.commitSha).toBe(old);
    expect(sent.slice(before).some((r) => r.includes("/repository/branches/"))).toBe(false);
  });

  it(`L8 ${REQ} an archive larger than maxBytes is refused before it is parsed`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a".repeat(5000) });
    await expect(provider(stand).archive("main", { maxBytes: 10 })).rejects.toThrow(/exceeds maxBytes/);
  });

  it(`L42 ${REQ} the size is checked before the archive is parsed — bytes that are not even gzip get the size refusal`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a".repeat(5000) });
    // Bytes that are not even gzip: a provider that parsed first would fail
    // with a parse error, not the size refusal.
    const inner = standTransport(fetchOf(stand));
    const garbage: RestCommitTransport = async (req) => {
      const resp = await inner(req);
      return req.url.includes("/repository/archive.tar.gz") ? { ...resp, bytes: new Uint8Array(64).fill(7) } : resp;
    };
    await expect(provider(stand, { transport: garbage }).archive("main", { maxBytes: 10 })).rejects.toThrow(/exceeds maxBytes \(64 > 10\)/);
  });

  /** A chain of 121 commits; a.md changes at the root and every 10th commit, b.md elsewhere. */
  function historyStand(version: string): { stand: FakeGitLabRepo; chain: string[]; touchingA: string[] } {
    const stand = new FakeGitLabRepo({ "a.md": "0", "b.md": "0" }, { version });
    const chain = [stand.headSha()!];
    for (let i = 1; i <= 120; i++) chain.push(stand.commitDirect(i % 10 === 0 ? { "a.md": String(i) } : { "b.md": String(i) }));
    const touchingA = chain.filter((_, i) => i === 0 || i % 10 === 0).reverse();
    return { stand, chain, touchingA };
  }

  it(`L9 ${REQ} path history lists the commits of the path newest first, at most limit`, async () => {
    const { stand, touchingA } = historyStand("18.6.0");
    const p = provider(stand);
    const head = stand.headSha()!;
    expect(await p.pathHistory("a.md", head, 3)).toEqual(touchingA.slice(0, 3));
    expect(await p.pathHistory("a.md", head, 100)).toEqual(touchingA);
    expect(await p.pathHistory("a.md", head, 0)).toEqual([]);
    // b.md changed in 108 commits: a limit above one page (100) needs the next page.
    const touchingB = await p.pathHistory("b.md", head, 105);
    expect(touchingB).toHaveLength(105);
    expect(new Set(touchingB).size).toBe(105);
  });

  it(`L17 ${REQ} from GitLab 18.10 path history sends follow=false`, async () => {
    const { stand } = historyStand("18.10.1");
    await provider(stand).pathHistory("a.md", stand.headSha()!, 5);
    const history = stand.requests.filter((r) => r.path.includes("path=a.md"));
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((r) => r.path.includes("follow=false"))).toBe(true);
  });

  it(`L18 ${REQ} below GitLab 18.10 path history sends no follow parameter`, async () => {
    const { stand } = historyStand("18.9.0");
    await provider(stand).pathHistory("a.md", stand.headSha()!, 5);
    expect(stand.requests.some((r) => r.path.includes("follow="))).toBe(false);
  });

  it(`L19 ${REQ} first-parent ancestry pages through the commits list and stops at bound`, async () => {
    const { stand, chain } = historyStand("18.6.0");
    const p = provider(stand);
    const head = stand.headSha()!;
    const target = chain[10];
    expect(await p.firstParentAncestor(head, target, 150)).toEqual({ sha: target, parents: [chain[9]], treeId: target });
    expect(stand.requests.filter((r) => r.path.includes("first_parent=true")).length).toBeGreaterThanOrEqual(2);
    expect(await p.firstParentAncestor(head, target, 50)).toBeNull();
  });

  it(`L20 ${REQ} first-parent ancestry matches an abbreviated SHA; an empty candidate is no ancestor`, async () => {
    const { stand, chain } = historyStand("18.6.0");
    const p = provider(stand);
    const head = stand.headSha()!;
    expect((await p.firstParentAncestor(head, chain[115].slice(0, 7), 10))?.sha).toBe(chain[115]);
    expect(await p.firstParentAncestor(head, "", 150)).toBeNull();
  });

  it(`L10 ${REQ} writing to GitLab in this phase is refused without a single request`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const p = provider(stand);
    const attempt = p.commitBatch({ branch: "main", writes: new Map([["a.md", "b"]]), message: "m" });
    await expect(attempt).rejects.toThrow(/phase Ф4 — nothing was sent/);
    await expect(attempt.catch((e: unknown) => p.classify(e))).resolves.toBe("rejected");
    expect(stand.requests).toHaveLength(0);
  });

  const glErr = (method: string, path: string, status: number, body = ""): Error =>
    new Error(`GitLab request ${method} https://gl.test/api/v4/projects/7${path} → HTTP ${status}: ${body}`);
  const SCOPE = '{"error":"insufficient_scope","error_description":"The request requires higher privileges"}';

  it(`L11 ${REQ} 401 is auth; 403 is read-only on a write and auth on a read; 429 is rate-limit; the rest is fatal`, async () => {
    const corpus: Array<[Error | string, string]> = [
      [glErr("GET", "/repository/branches/main", 401, '{"message":"401 Unauthorized"}'), "auth"],
      [glErr("POST", "/repository/commits", 403, SCOPE), "read-only"],
      [glErr("GET", "/repository/tree?ref=x", 403, SCOPE), "auth"],
      [glErr("POST", "/repository/commits", 403, '{"message":"403 Forbidden - You are not allowed to push into this branch"}'), "read-only"],
      [glErr("GET", "/repository/tree?ref=x", 403, '{"message":"403 Forbidden"}'), "auth"],
      [glErr("GET", "/repository/tree?ref=x", 429, "Retry later"), "rate-limit"],
      [glErr("GET", "/repository/tree?ref=x", 500, "boom"), "fatal"],
      [new Error("GitLab request failed: fetch failed"), "fatal"],
      ["not an error", "fatal"],
    ];
    for (const [err, kind] of corpus) expect([String(err), classifyGitLabError(err)]).toEqual([String(err), kind]);
    expect(classifyGitLabError(new GitLabRemoteError("race", "x"))).toBe("race");

    // A real refusal of the stand: a read_api token on a write.
    const stand = new FakeGitLabRepo({ "a.md": "a" }, { tokenScopes: ["read_api"] });
    const t = standTransport(fetchOf(stand));
    const real = await t({
      method: "POST",
      url: `${stand.projectUrl}/repository/commits`,
      contentType: "application/json",
      body: JSON.stringify({ branch: "main", commit_message: "m", actions: [{ action: "create", file_path: "b.md", content: "b" }] }),
    }).catch((err: unknown) => err);
    expect(classifyGitLabError(real)).toBe("read-only");
  });

  it(`L21 ${REQ} 404: branch or invisible project is ref-not-found, a commit is commit-unknown, anything else not-found`, () => {
    const corpus: Array<[Error, string]> = [
      [glErr("GET", "/repository/branches/main", 404, '{"message":"404 Branch Not Found"}'), "ref-not-found"],
      [glErr("GET", "", 404, '{"message":"404 Project Not Found"}'), "ref-not-found"],
      [glErr("GET", "/repository/tree?ref=x", 404, '{"message":"404 Project Not Found"}'), "ref-not-found"],
      [glErr("GET", "/repository/commits/abc?stats=false", 404, '{"message":"404 Commit Not Found"}'), "commit-unknown"],
      [glErr("GET", "/repository/blobs/abc/raw", 404, '{"message":"404 Blob Not Found"}'), "not-found"],
      [glErr("HEAD", "/repository/files/a.md?ref=x", 404, ""), "not-found"],
    ];
    for (const [err, kind] of corpus) expect([String(err), classifyGitLabError(err)]).toEqual([String(err), kind]);
  });

  it(`L12 ${REQ} an empty project is refused with the first-commit hint, as ref-not-found`, async () => {
    const stand = new FakeGitLabRepo(null);
    const p = provider(stand);
    const err = await p.headSha("main").catch((e: unknown) => e);
    expect(String(err)).toMatch(/is empty .*\(create the first commit\)/);
    expect(p.classify(err)).toBe("ref-not-found");
    expect(stand.requests.some((r) => r.path.includes("/repository/branches/"))).toBe(false);
  });

  it(`L13 ${REQ} a missing branch is the transport's 404, classified ref-not-found`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const p = provider(stand);
    const err = await p.headSha("develop").catch((e: unknown) => e);
    expect(String(err)).toMatch(/404 Branch Not Found/);
    expect(p.classify(err)).toBe("ref-not-found");
  });

  it(`L14 ${REQ} an API base on another host is refused at construction`, () => {
    expect(
      () =>
        new GitLabRemoteRepository({
          transport: async () => ({}),
          host: "gitlab.corp",
          projectPath: "g/r",
          baseURL: "https://api.github.com",
        }),
    ).toThrow(/not on the project host gitlab\.corp/);
  });

  it(`L15 ${REQ} the blob of a path at a revision comes from X-Gitlab-Blob-Id, Cyrillic path encoded`, async () => {
    const stand = new FakeGitLabRepo({ [CYRILLIC]: CYRILLIC_TEXT, "a.md": "a" });
    const p = provider(stand);
    const head = await p.headSha("main");
    const tree = await p.listTree(head);
    const expected = tree.find((x) => x.path === CYRILLIC)!.blobSha;
    expect(await p.blobIdAt(CYRILLIC, head)).toBe(expected);
    const err = await p.blobIdAt("missing.md", head).catch((x: unknown) => x);
    expect(p.classify(err)).toBe("not-found");
  });

  it(`L16 ${REQ} the remote factory keeps one provider per repository — the probe is paid once per run`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const remoteFor = gitLabRemoteFor({ host: stand.host });
    const spec: SyncRepoSpec = { owner: "group", repo: "repo", branch: "main", repoKey: "group/repo#main", localPath: "x" };
    const t = standTransport(fetchOf(stand));
    expect(remoteFor(spec, t)).toBe(remoteFor(spec, t));
    await remoteFor(spec, t).headSha("main");
    await remoteFor(spec, t).headSha("main");
    expect(paths(stand).filter((r) => r === "GET /api/v4/version")).toHaveLength(1);
  });

  /** A transport answering one endpoint with `answer(resp)` instead of the stand's response. */
  function overriding(stand: FakeGitLabRepo, match: string, answer: (resp: Awaited<ReturnType<RestCommitTransport>>) => Awaited<ReturnType<RestCommitTransport>>): RestCommitTransport {
    const inner = standTransport(fetchOf(stand));
    return async (req) => {
      const resp = await inner(req);
      return req.url.includes(match) ? answer(resp) : resp;
    };
  }

  /** A gzipped tar holding `root/a.md` and a symbolic link `root/link.md`. */
  function tarGzWithLink(root: string): Uint8Array {
    const block = (name: string, type: string, data: Buffer, linkname = ""): Buffer => {
      const h = Buffer.alloc(512, 0);
      h.write(name, 0, 100, "utf-8");
      h.write("0000644\0", 100, "ascii");
      h.write("0000000\0", 108, "ascii");
      h.write("0000000\0", 116, "ascii");
      h.write(`${data.byteLength.toString(8).padStart(11, "0")}\0`, 124, "ascii");
      h.write("00000000000\0", 136, "ascii");
      h.write("        ", 148, "ascii");
      h.write(type, 156, "ascii");
      h.write(linkname, 157, 100, "utf-8");
      h.write("ustar\0", 257, "ascii");
      h.write("00", 263, "ascii");
      let sum = 0;
      for (const b of h) sum += b;
      h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
      return Buffer.concat([h, data, Buffer.alloc((512 - (data.byteLength % 512)) % 512, 0)]);
    };
    return new Uint8Array(
      gzipSync(Buffer.concat([block(`${root}/a.md`, "0", Buffer.from("a")), block(`${root}/link.md`, "2", Buffer.alloc(0), "../../outside.md"), Buffer.alloc(1024, 0)])),
    );
  }

  it(`L23 ${REQ} a transport without response headers is refused on the tree — never a partial tree`, async () => {
    const stand = new FakeGitLabRepo(manyFiles(150));
    const bare = overriding(stand, "/repository/tree?", (resp) => ({ ...resp, headers: undefined }));
    const p = provider(stand, { transport: bare });
    await expect(p.listTree(await p.headSha("main"))).rejects.toThrow(/no response headers — GitLab tree pagination/);
  });

  it(`L24 ${REQ} a full commit-list page without headers is refused; a short one is the last page`, async () => {
    const { stand, touchingA } = historyStand("18.6.0");
    const bare = overriding(stand, "/repository/commits?", (resp) => ({ ...resp, headers: undefined }));
    const p = provider(stand, { transport: bare });
    const head = stand.headSha()!;
    await expect(p.firstParentAncestor(head, "0".repeat(40), 300)).rejects.toThrow(/no response headers — GitLab commit list pagination/);
    await expect(p.pathHistory("a.md", head, 50)).resolves.toEqual(touchingA);
  });

  it(`L39 ${REQ} a full commit-list page without headers that already holds what was asked for needs no successor`, async () => {
    const { stand } = historyStand("18.6.0");
    const bare = overriding(stand, "/repository/commits?", (resp) => ({ ...resp, headers: undefined }));
    const p = provider(stand, { transport: bare });
    const head = stand.headSha()!;
    await expect(p.pathHistory("b.md", head, 5)).resolves.toHaveLength(5);
    await expect(p.firstParentAncestor(head, head, 10)).resolves.toMatchObject({ sha: head });
  });

  it(`L25 ${REQ} an archive with a symbolic link or a .. path is refused — the mount's security checks apply`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const linked = overriding(stand, "/repository/archive.tar.gz", (resp) => ({ ...resp, bytes: tarGzWithLink("weird-root") }));
    await expect(provider(stand, { transport: linked }).archive("main")).rejects.toThrow(/symbolicLink entry .* rejected for security/);
    const dotdot = overriding(stand, "/repository/archive.tar.gz", (resp) => ({
      ...resp,
      bytes: writeTarGz({}, [
        { path: "weird-root/a.md", type: "file", bytes: new TextEncoder().encode("a") },
        { path: "weird-root/../evil.md", type: "file", bytes: new TextEncoder().encode("x") },
      ], 0),
    }));
    // The tar reader may normalise the path before the root check — either
    // refusal is the mount's own; what matters is that nothing is returned.
    await expect(provider(stand, { transport: dotdot }).archive("main")).rejects.toThrow(/path traversal detected|not under wrapper/);
  });

  it(`L26 ${REQ} a tree answer that is not an array is refused — never read as an empty tree`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const odd = overriding(stand, "/repository/tree?", (resp) => ({ ...resp, json: { message: "something else" } }));
    const p = provider(stand, { transport: odd });
    await expect(p.listTree(await p.headSha("main"))).rejects.toThrow(/malformed tree response/);
  });

  it(`L27 ${REQ} a commit is read with stats=false`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const log: RestCommitRequest[] = [];
    const p = provider(stand, { log });
    const head = await p.headSha("main");
    await p.commit(head);
    expect(log.map((r) => r.url)).toContain(`https://${stand.host}/api/v4/projects/4242/repository/commits/${head}?stats=false`);
  });

  it(`L28 ${REQ} only blobs are tree entries — a submodule (commit) entry is dropped`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const withGitlink = overriding(stand, "/repository/tree?", (resp) => ({
      ...resp,
      json: [...(resp.json as unknown[]), { id: "b".repeat(40), name: "sub", type: "commit", path: "sub", mode: "160000" }],
    }));
    const p = provider(stand, { transport: withGitlink });
    expect((await p.listTree(await p.headSha("main"))).map((e) => e.path)).toEqual(["a.md"]);
  });

  it(`L29 ${REQ} a page chain that repeats its page_token is refused as endless`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    let treeCalls = 0;
    const inner = standTransport(fetchOf(stand));
    // Every tree page — the first and each "next" — answers with the same token.
    const looping: RestCommitTransport = async (req) => {
      if (!req.url.includes("/repository/tree?")) return inner(req);
      if (++treeCalls > 20) throw new Error("test: the provider kept paging");
      return {
        status: 200,
        json: [{ id: "a".repeat(40), name: "a.md", type: "blob", path: "a.md", mode: "100644" }],
        headers: (n) => (n.toLowerCase() === "link" ? `<https://${stand.host}/api/v4/projects/4242/repository/tree?page_token=SAME>; rel="next"` : null),
      };
    };
    const p = provider(stand, { transport: looping });
    await expect(p.listTree(await p.headSha("main"))).rejects.toThrow(/does not end/);
  });

  it(`L41 ${REQ} a next-page link without page_token is refused`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const tokenless = overriding(stand, "/repository/tree?", (resp) => ({
      ...resp,
      headers: (n) => (n.toLowerCase() === "link" ? `<https://${stand.host}/api/v4/projects/4242/repository/tree?page=2>; rel="next"` : resp.headers?.(n)),
    }));
    const q = provider(stand, { transport: tokenless });
    await expect(q.listTree(await q.headSha("main"))).rejects.toThrow(/carries no page_token/);
  });

  it(`L30 ${REQ} a failed version probe is not remembered — the next operation probes again`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const inner = standTransport(fetchOf(stand));
    let failures = 1;
    const flaky: RestCommitTransport = async (req) => {
      if (req.url.endsWith("/version") && failures-- > 0) {
        throw new Error(`GitLab request GET ${req.url} → HTTP 502: bad gateway`);
      }
      return inner(req);
    };
    const p = provider(stand, { transport: flaky });
    await expect(p.headSha("main")).rejects.toThrow(/HTTP 502/);
    await expect(p.headSha("main")).resolves.toBe(stand.headSha());
  });

  it(`L31 ${REQ} an empty project is read again — after its first commit the same provider sees the head`, async () => {
    const stand = new FakeGitLabRepo(null);
    const p = provider(stand);
    await expect(p.headSha("main")).rejects.toThrow(/is empty/);
    const first = stand.commitDirect({ "a.md": "a" });
    await expect(p.headSha("main")).resolves.toBe(first);
  });

  it(`L32 ${REQ} the project host is compared as URL parsing prints it — a default port or upper case is the same host`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    for (const host of [`${stand.host}:443`, stand.host.toUpperCase()]) {
      const p = new GitLabRemoteRepository({ transport: standTransport(fetchOf(stand)), host, projectPath: stand.projectPath });
      await expect(p.headSha("main")).resolves.toBe(stand.headSha());
    }
  });

  it(`L38 ${REQ} a non-default port is part of the host — every request carries it`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const sent: string[] = [];
    const inner = standTransport(fetchOf(stand));
    const portAware: RestCommitTransport = async (req) => {
      sent.push(req.url);
      return inner({ ...req, url: req.url.replace(`${stand.host}:8443`, stand.host) });
    };
    const q = new GitLabRemoteRepository({ transport: portAware, host: `${stand.host}:8443`, projectPath: stand.projectPath });
    await expect(q.headSha("main")).resolves.toBe(stand.headSha());
    expect(sent.length).toBeGreaterThan(0);
    for (const u of sent) expect(u.startsWith(`https://${stand.host}:8443/api/v4/`)).toBe(true);
  });

  it(`L33 ${REQ} the remote factory keeps providers per transport — a second consumer's transport is its own`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const remoteFor = gitLabRemoteFor({ host: stand.host });
    const spec: SyncRepoSpec = { owner: "group", repo: "repo", branch: "main", repoKey: "group/repo#main", localPath: "x" };
    const logA: RestCommitRequest[] = [];
    const logB: RestCommitRequest[] = [];
    const a = standTransport(fetchOf(stand), { log: logA });
    const b = standTransport(fetchOf(stand), { log: logB });
    expect(remoteFor(spec, a)).not.toBe(remoteFor(spec, b));
    await remoteFor(spec, b).headSha("main");
    expect(logB.length).toBeGreaterThan(0);
    expect(logA).toHaveLength(0);
  });

  /** A spec for a project the stand does not have — the token cannot see it. */
  const ghostSpec: SyncRepoSpec = { owner: "group", repo: "ghost", branch: "main", repoKey: "group/ghost#main", localPath: "assetspaces/group/ghost" };

  it(`L34 ${REQ} an invisible GitLab project ends the sync unit with the GitLab hint — never the GitHub fine-grained-token one`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const engine = new SyncEngine({
      transport: standTransport(fetchOf(stand)),
      watermarkStore: new FakeWatermarkStore(),
      materializationCheck: alwaysMaterialized(),
      localFilesFor: () => new FakeLocalFiles({ "a.md": "a" }),
      sha1: sha1Hex,
      remoteFor: gitLabRemoteFor({ host: stand.host }),
    });
    const out = await engine.sync(ghostSpec);
    expect(out.status).toBe("error");
    expect(out.detail).toContain("404 Project Not Found");
    expect(out.detail).toContain(GITLAB_REF_NOT_FOUND_HINT);
    expect(out.detail).not.toContain(REF_NOT_FOUND_HINT);
  });

  it(`L35 ${REQ} exosync-parity names the same GitLab hint for an invisible project`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const validator = new ParityValidator({
      transport: standTransport(fetchOf(stand)),
      sha1: sha1Hex,
      localFilesFor: () => new FakeLocalFiles({ "a.md": "a" }),
      watermarks: new FakeWatermarkStore(),
      yaml: { parse: (t) => yaml.load(t, { schema: yaml.CORE_SCHEMA }), stringify: (v) => yaml.dump(v, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }) },
      now: () => "2026-12-05T00:00:00.000Z",
      remoteFor: gitLabRemoteFor({ host: stand.host }),
    });
    const round = await validator.runRound([ghostSpec], { trigger: "standalone" });
    expect(round.repos[0].status).toBe("error");
    expect(round.repos[0].detail).toContain(GITLAB_REF_NOT_FOUND_HINT);
    expect(round.repos[0].detail).not.toContain(REF_NOT_FOUND_HINT);
  });

  it(`L36 ${REQ} a real-shaped page_token (standard base64: + / =, percent-encoded in Link) is decoded and sent back encoded`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const inner = standTransport(fetchOf(stand));
    const token = "eyJ+/0x==";
    const treeUrls: string[] = [];
    const blob = (path: string) => ({ id: path.padEnd(40, "0").slice(0, 40), name: path, type: "blob", path, mode: "100644" });
    const gitalyShaped: RestCommitTransport = async (req) => {
      if (!req.url.includes("/repository/tree?")) return inner(req);
      treeUrls.push(req.url);
      const sentToken = new URL(req.url).searchParams.get("page_token");
      if (sentToken === null) {
        return {
          status: 200,
          json: [blob("first.md")],
          headers: (n) => (n.toLowerCase() === "link" ? `<https://${stand.host}/api/v4/projects/4242/repository/tree?page_token=${encodeURIComponent(token)}&pagination=keyset>; rel="next"` : null),
        };
      }
      if (sentToken !== token) throw new Error(`test: server got page_token ${JSON.stringify(sentToken)}`);
      return { status: 200, json: [blob("second.md")], headers: () => null };
    };
    const p = provider(stand, { transport: gitalyShaped });
    const tree = await p.listTree(await p.headSha("main"));
    expect(tree.map((e) => e.path)).toEqual(["first.md", "second.md"]);
    expect(treeUrls[1]).toContain("page_token=eyJ%2B%2F0x%3D%3D");
  });

  it(`L37 ${REQ} a host with a path, user info, a query or a fragment is refused at construction — never dropped silently`, () => {
    for (const host of ["gitlab.corp/gitlab", "someone@gitlab.corp", "gitlab.corp?x=1", "gitlab.corp#top", "user:pw@gitlab.corp"]) {
      expect(() => new GitLabRemoteRepository({ transport: async () => ({}), host, projectPath: "g/r" })).toThrow(/is not a host name \(host\[:port\] only\)/);
    }
  });

  it(`L40 ${REQ} a page_token percent-encoded in the Link is decoded before use — a padding-only token comes back exact`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a" });
    const inner = standTransport(fetchOf(stand));
    const token = "eyJ0x==";
    const blob = (path: string) => ({ id: path.padEnd(40, "0").slice(0, 40), name: path, type: "blob", path, mode: "100644" });
    const gitalyShaped: RestCommitTransport = async (req) => {
      if (!req.url.includes("/repository/tree?")) return inner(req);
      const sentToken = new URL(req.url).searchParams.get("page_token");
      if (sentToken === null) {
        return {
          status: 200,
          json: [blob("first.md")],
          headers: (n) => (n.toLowerCase() === "link" ? `<https://${stand.host}/api/v4/projects/4242/repository/tree?page_token=${encodeURIComponent(token)}>; rel="next"` : null),
        };
      }
      if (sentToken !== token) throw new Error(`test: server got page_token ${JSON.stringify(sentToken)}`);
      return { status: 200, json: [blob("second.md")], headers: () => null };
    };
    const p = provider(stand, { transport: gitalyShaped });
    expect((await p.listTree(await p.headSha("main"))).map((e) => e.path)).toEqual(["first.md", "second.md"]);
  });
});
