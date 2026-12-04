/**
 * Axes G1-G28 of FakeGitLabRepo (RFC abf58840 Ф1t). Mutants: fakeGitLab.spec.json.
 * Every axis talks to the stand through `fetch` — the HTTP level a provider uses.
 */

import {
  FakeGitLabRepo,
  FILE_CHANGED_TEXT,
  FILE_EXISTS_TEXT,
  FILE_NOT_FOUND_TEXT,
  INSUFFICIENT_SCOPE_DESCRIPTION,
  NOT_ON_BRANCH_TEXT,
  PROTECTED_BRANCH_TEXT,
  branchExistsText,
  readTarGz,
  refUpdateText,
} from "./fakeGitLab";

const REQ = "@req:80e1d531-a7c1-438a-9e53-59a600b0a090";
const TOKEN = "glpat-stand-token";

async function call(
  repo: FakeGitLabRepo,
  path: string,
  opts: { method?: string; body?: unknown; token?: string | null; base?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token !== null) headers["PRIVATE-TOKEN"] = token;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  return repo.fetch(`${opts.base ?? repo.projectUrl}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
}

async function commit(repo: FakeGitLabRepo, body: Record<string, unknown>, token?: string): Promise<Response> {
  return call(repo, "/repository/commits", {
    method: "POST",
    token,
    body: { branch: "main", commit_message: "msg", ...body },
  });
}

async function listAll(repo: FakeGitLabRepo, ref: string): Promise<{ pages: number; entries: Array<Record<string, unknown>> }> {
  let next: string | undefined =
    `${repo.projectUrl}/repository/tree?ref=${ref}&recursive=true&per_page=100&pagination=keyset`;
  const entries: Array<Record<string, unknown>> = [];
  let pages = 0;
  while (next !== undefined) {
    const resp = await repo.fetch(next, { headers: { "PRIVATE-TOKEN": TOKEN } });
    expect(resp.status).toBe(200);
    entries.push(...((await resp.json()) as Array<Record<string, unknown>>));
    pages++;
    next = /<([^>]+)>; rel="next"/.exec(resp.headers.get("link") ?? "")?.[1];
  }
  return { pages, entries };
}

describe("FakeGitLabRepo", () => {
  it(`G1 ${REQ} the project is addressed by numeric id and by URL-encoded path; an unencoded path is 404`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const byId = await call(repo, "", {});
    const byPath = await call(repo, "", { base: `${repo.baseUrl}/projects/group%2Frepo` });
    expect(byId.status).toBe(200);
    expect(byPath.status).toBe(200);
    expect(await byPath.json()).toEqual(await byId.json());
    const raw = await call(repo, "/repository/branches/main", { base: `${repo.baseUrl}/projects/group/repo` });
    expect(raw.status).toBe(404);
    expect((await call(repo, "", { base: `${repo.baseUrl}/projects/9999` })).status).toBe(404);
  });

  it(`G2 ${REQ} GET /version answers the stand's version`, async () => {
    const repo = new FakeGitLabRepo({}, { version: "15.9.3" });
    const resp = await repo.fetch(`${repo.baseUrl}/version`, { headers: { "PRIVATE-TOKEN": TOKEN } });
    expect(resp.status).toBe(200);
    expect(((await resp.json()) as { version: string }).version).toBe("15.9.3");
  });

  it(`G3 ${REQ} the branch head is the branch's commit; a missing branch is 404 Branch Not Found`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const head = repo.commitDirect({ "b.md": "b" });
    const resp = await call(repo, "/repository/branches/main");
    expect(((await resp.json()) as { commit: { id: string } }).commit.id).toBe(head);
    const missing = await call(repo, "/repository/branches/dev");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ message: "404 Branch Not Found" });
  });

  it(`G4 ${REQ} a commit carries parent_ids and no tree id; an unknown sha is 404`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const first = repo.headSha()!;
    const second = repo.commitDirect({ "b.md": "b" });
    const body = (await (await call(repo, `/repository/commits/${second}`)).json()) as Record<string, unknown>;
    expect(body.id).toBe(second);
    expect(body.parent_ids).toEqual([first]);
    expect(Object.keys(body).filter((k) => /tree/i.test(k))).toEqual([]);
    expect((await call(repo, `/repository/commits/${"0".repeat(40)}`)).status).toBe(404);
  });

  it(`G5 ${REQ} the recursive tree comes in keyset pages of at most 100, the last page has no next link`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 230; i++) files[`f${String(i).padStart(3, "0")}.md`] = `n${i}`;
    const repo = new FakeGitLabRepo(files);
    const first = await call(repo, "/repository/tree?ref=main&recursive=true&per_page=500&pagination=keyset");
    expect(((await first.json()) as unknown[]).length).toBe(100);
    const { pages, entries } = await listAll(repo, "main");
    expect(pages).toBe(3);
    expect(entries.map((e) => e.path)).toEqual(Object.keys(files));
  });

  it(`G6 ${REQ} tree entries carry id/name/type/path/mode, no size; directories are type tree`, async () => {
    const repo = new FakeGitLabRepo({ "d/x.md": "x", "a.md": "a" });
    const body = (await (await call(repo, "/repository/tree?ref=main&recursive=true&per_page=100&pagination=keyset")).json()) as Array<
      Record<string, unknown>
    >;
    expect(body.map((e) => `${String(e.type)} ${String(e.path)}`)).toEqual(["blob a.md", "tree d", "blob d/x.md"]);
    for (const e of body) expect(Object.keys(e).sort()).toEqual(["id", "mode", "name", "path", "type"]);
    expect(body[1].mode).toBe("040000");
    expect(body[2].name).toBe("x.md");
  });

  it(`G7 ${REQ} the next link points at the same host and carries a page_token`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 101; i++) files[`f${i}.md`] = `n${i}`;
    const repo = new FakeGitLabRepo(files);
    const resp = await call(repo, "/repository/tree?ref=main&recursive=true&per_page=100&pagination=keyset");
    const next = new URL(/<([^>]+)>; rel="next"/.exec(resp.headers.get("link") ?? "")![1]);
    expect(next.host).toBe(repo.host);
    expect(next.searchParams.get("page_token")).not.toBeNull();
    expect(next.searchParams.get("pagination")).toBe("keyset");
  });

  it(`G8 ${REQ} the tree of a commit sha is that revision's tree; offset pagination is refused loudly`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const old = repo.headSha()!;
    repo.commitDirect({ "b.md": "b" });
    const { entries } = await listAll(repo, old);
    expect(entries.map((e) => e.path)).toEqual(["a.md"]);
    expect((await call(repo, "/repository/tree?ref=main&recursive=true")).status).toBe(400);
    expect((await call(repo, `/repository/tree?ref=${"0".repeat(40)}&pagination=keyset`)).status).toBe(404);
  });

  it(`G9 ${REQ} blobs/:sha/raw returns the bytes untouched; an unknown blob is 404`, async () => {
    const bytes = new Uint8Array([0, 255, 0xc3, 0x28, 10, 0x80]);
    const repo = new FakeGitLabRepo({ "bin.dat": bytes });
    const sha = repo.store.blobAt(repo.headSha()!, "bin.dat")!;
    const resp = await call(repo, `/repository/blobs/${sha}/raw`);
    expect(resp.status).toBe(200);
    expect(Buffer.compare(Buffer.from(await resp.arrayBuffer()), Buffer.from(bytes))).toBe(0);
    expect((await call(repo, `/repository/blobs/${"0".repeat(40)}/raw`)).status).toBe(404);
  });

  it(`G10 ${REQ} HEAD files/:path?ref= answers X-Gitlab-Blob-Id of the path at that ref, no body`, async () => {
    const repo = new FakeGitLabRepo({ "папка/заметка.md": "v1" });
    const v1 = repo.headSha()!;
    repo.commitDirect({ "папка/заметка.md": "v2" });
    const path = encodeURIComponent("папка/заметка.md");
    const atOld = await call(repo, `/repository/files/${path}?ref=${v1}`, { method: "HEAD" });
    const atHead = await call(repo, `/repository/files/${path}?ref=main`, { method: "HEAD" });
    expect(atOld.status).toBe(200);
    expect(atOld.headers.get("x-gitlab-blob-id")).toBe(repo.store.blobAt(v1, "папка/заметка.md"));
    expect(atHead.headers.get("x-gitlab-blob-id")).toBe(repo.store.blobAt(repo.headSha()!, "папка/заметка.md"));
    expect(atOld.headers.get("x-gitlab-blob-id")).not.toBe(atHead.headers.get("x-gitlab-blob-id"));
    expect(Buffer.from(atOld.headers.get("x-gitlab-file-path")!, "latin1").toString("utf-8")).toBe("папка/заметка.md");
    expect((await atOld.arrayBuffer()).byteLength).toBe(0);
  });

  it(`G11 ${REQ} HEAD files of a missing path is 404; an unencoded slash does not route`, async () => {
    const repo = new FakeGitLabRepo({ "d/a.md": "a" });
    expect((await call(repo, "/repository/files/d%2Fnope.md?ref=main", { method: "HEAD" })).status).toBe(404);
    expect((await call(repo, "/repository/files/d/a.md?ref=main", { method: "HEAD" })).status).toBe(404);
    expect((await call(repo, "/repository/files/d%2Fa.md?ref=main", { method: "HEAD" })).status).toBe(200);
  });

  it(`G12 ${REQ} archive.tar.gz?sha= is a tar with a pax global header and one oddly named root`, async () => {
    const bytes = new Uint8Array([1, 2, 0, 255]);
    const long = `${"глубоко/".repeat(12)}файл.md`;
    const repo = new FakeGitLabRepo({ "a.md": "A", "d/b.bin": bytes, [long]: "L" });
    const sha = repo.headSha()!;
    const resp = await call(repo, `/repository/archive.tar.gz?sha=${sha}`);
    expect(resp.status).toBe(200);
    const tar = readTarGz(new Uint8Array(await resp.arrayBuffer()));
    expect(tar.global.comment).toBe(sha);
    const roots = new Set(tar.entries.map((e) => e.path.split("/")[0]));
    expect([...roots]).toEqual([`repo-${sha}-${sha}`]);
    const files = new Map(tar.entries.filter((e) => e.type === "file").map((e) => [e.path.slice(e.path.indexOf("/") + 1), e.bytes]));
    expect([...files.keys()].sort()).toEqual(["a.md", "d/b.bin", long].sort());
    expect(Buffer.compare(Buffer.from(files.get("d/b.bin")!), Buffer.from(bytes))).toBe(0);
    expect(Buffer.from(files.get(long)!).toString()).toBe("L");
  });

  it(`G13 ${REQ} POST commits applies create/update/delete/move and answers 201 with parent_ids of the head`, async () => {
    const repo = new FakeGitLabRepo({ "u.md": "u1", "d.md": "d", "m.md": "moved" });
    const examined = repo.headSha()!;
    const resp = await commit(repo, {
      actions: [
        { action: "create", file_path: "c.md", content: "new" },
        { action: "update", file_path: "u.md", content: "u2", last_commit_id: examined },
        { action: "delete", file_path: "d.md", last_commit_id: examined },
        { action: "move", previous_path: "m.md", file_path: "n/m.md", last_commit_id: examined },
      ],
    });
    expect(resp.status).toBe(201);
    const body = (await resp.json()) as { id: string; parent_ids: string[] };
    expect(body.parent_ids).toEqual([examined]);
    expect(body.id).toBe(repo.headSha());
    const head = repo.store.filesAt(body.id);
    expect([...head.keys()].sort()).toEqual(["c.md", "n/m.md", "u.md"]);
    expect([repo.headText("c.md"), repo.headText("u.md"), repo.headText("n/m.md")]).toEqual(["new", "u2", "moved"]);
  });

  it(`G14 ${REQ} base64 content is decoded byte-exact`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const bytes = Buffer.from([0, 0xff, 0xfe, 10, 0x80]);
    const resp = await commit(repo, {
      actions: [{ action: "create", file_path: "bin.dat", content: bytes.toString("base64"), encoding: "base64" }],
    });
    expect(resp.status).toBe(201);
    expect(Buffer.compare(repo.headBytes("bin.dat")!, bytes)).toBe(0);
  });

  it(`G15 ${REQ} a path changed after last_commit_id is refused 400 «The file has changed…»; the branch stays`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const examined = repo.headSha()!;
    const theirs = repo.commitDirect({ "a.md": "theirs" });
    const resp = await commit(repo, {
      actions: [{ action: "update", file_path: "a.md", content: "mine", last_commit_id: examined }],
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: `${FILE_CHANGED_TEXT}: a.md` });
    expect(repo.headSha()).toBe(theirs);
  });

  it(`G16 ${REQ} the check is per PATH: another file changed since last_commit_id passes, parent_ids show it`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a", "b.md": "b" });
    const examined = repo.headSha()!;
    const theirs = repo.commitDirect({ "b.md": "theirs" });
    const resp = await commit(repo, {
      actions: [{ action: "update", file_path: "a.md", content: "mine", last_commit_id: examined }],
    });
    expect(resp.status).toBe(201);
    expect(((await resp.json()) as { parent_ids: string[] }).parent_ids).toEqual([theirs]);
    expect(repo.headText("b.md")).toBe("theirs");
  });

  it(`G17 ${REQ} an unknown last_commit_id switches the check off silently (issue 438657)`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    repo.commitDirect({ "a.md": "theirs" });
    const resp = await commit(repo, {
      actions: [{ action: "update", file_path: "a.md", content: "mine", last_commit_id: "1".repeat(40) }],
    });
    expect(resp.status).toBe(201);
    expect(repo.headText("a.md")).toBe("mine");
  });

  it(`G18 ${REQ} the move check uses previous_path`, async () => {
    const repo = new FakeGitLabRepo({ "m.md": "m" });
    const examined = repo.headSha()!;
    repo.commitDirect({ "m.md": "theirs" });
    const resp = await commit(repo, {
      actions: [{ action: "move", previous_path: "m.md", file_path: "x.md", last_commit_id: examined }],
    });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: `${FILE_CHANGED_TEXT}: m.md` });
  });

  it(`G19 ${REQ} create of an existing path is 400 «A file with this name already exists»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "a.md", content: "x" }] });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: FILE_EXISTS_TEXT });
  });

  it(`G20 ${REQ} update/delete of a missing path is 400 «A file with this name doesn't exist»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    for (const action of ["update", "delete"]) {
      const resp = await commit(repo, { actions: [{ action, file_path: "nope.md", content: "x" }] });
      expect(resp.status).toBe(400);
      expect(await resp.json()).toEqual({ message: FILE_NOT_FOUND_TEXT });
    }
    const head = repo.headSha();
    const resp = await commit(repo, { actions: [{ action: "move", previous_path: "nope.md", file_path: "b.md" }] });
    expect(await resp.json()).toEqual({ message: FILE_NOT_FOUND_TEXT });
    expect(repo.headSha()).toBe(head);
  });

  it(`G21 ${REQ} a foreign commit between the check and the commit lands under ours (not atomic)`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const examined = repo.headSha()!;
    let foreign = "";
    repo.onAfterValidate = () => {
      repo.onAfterValidate = undefined;
      foreign = repo.commitDirect({ "a.md": "theirs" });
    };
    const resp = await commit(repo, {
      actions: [{ action: "update", file_path: "a.md", content: "mine", last_commit_id: examined }],
    });
    expect(resp.status).toBe(201);
    expect(((await resp.json()) as { parent_ids: string[] }).parent_ids).toEqual([foreign]);
    expect(repo.headText("a.md")).toBe("mine");
  });

  it(`G22 ${REQ} a foreign create in the race window turns our create into «already exists»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    repo.onAfterValidate = () => {
      repo.onAfterValidate = undefined;
      repo.commitDirect({ "new.md": "theirs" });
    };
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "new.md", content: "mine" }] });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: FILE_EXISTS_TEXT });
    expect(repo.headText("new.md")).toBe("theirs");
  });

  it(`G23 ${REQ} a foreign commit before the ref update is 400 «Could not update refs/heads/main…»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    let foreign = "";
    repo.onBeforeRefUpdate = () => {
      repo.onBeforeRefUpdate = undefined;
      foreign = repo.commitDirect({ "b.md": "theirs" });
    };
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "c.md", content: "mine" }] });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: refUpdateText("refs/heads/main") });
    expect(repo.headSha()).toBe(foreign);
  });

  it(`G24 ${REQ} a read_api token reads but gets 403 insufficient_scope on POST commits`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" }, { tokenScopes: ["read_api"] });
    expect((await call(repo, "/repository/branches/main")).status).toBe(200);
    const head = repo.headSha();
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(resp.status).toBe(403);
    expect(await resp.json()).toEqual({
      error: "insufficient_scope",
      error_description: INSUFFICIENT_SCOPE_DESCRIPTION,
      scope: "api",
    });
    expect(resp.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(repo.headSha()).toBe(head);
  });

  it(`G25 ${REQ} a protected branch refuses the commit with 403`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" }, { protectedBranches: ["main"] });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(resp.status).toBe(403);
    expect(await resp.json()).toEqual({ message: PROTECTED_BRANCH_TEXT });
  });

  it(`G26 ${REQ} no token or a wrong one is 401; Bearer is accepted like PRIVATE-TOKEN`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    expect((await call(repo, "/repository/branches/main", { token: null })).status).toBe(401);
    expect((await call(repo, "/repository/branches/main", { token: "glpat-wrong" })).status).toBe(401);
    const bearer = await repo.fetch(`${repo.projectUrl}/repository/branches/main`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(bearer.status).toBe(200);
  });

  it(`G27 ${REQ} start_sha on an existing branch is refused (no CAS), a missing branch is «not on a branch»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const examined = repo.headSha()!;
    const cas = await commit(repo, { start_sha: examined, actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(cas.status).toBe(400);
    expect(await cas.json()).toEqual({ message: branchExistsText("main") });
    const missing = await commit(repo, { branch: "dev", actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(await missing.json()).toEqual({ message: NOT_ON_BRANCH_TEXT });
  });

  it(`G28 ${REQ} an empty project has no branch; its first commit has no parents`, async () => {
    const repo = new FakeGitLabRepo(null);
    expect((await call(repo, "/repository/branches/main")).status).toBe(404);
    expect(((await (await call(repo, "")).json()) as { empty_repo: boolean }).empty_repo).toBe(true);
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "a.md", content: "a" }] });
    expect(resp.status).toBe(201);
    expect(((await resp.json()) as { parent_ids: string[] }).parent_ids).toEqual([]);
  });

  it(`G29 ${REQ} stats are in the commit answer by default and absent with stats=false`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const withStats = (await (await commit(repo, { actions: [{ action: "create", file_path: "b.md", content: "1\n2" }] })).json()) as Record<string, unknown>;
    expect(withStats.stats).toEqual({ additions: 2, deletions: 0, total: 2 });
    const without = (await (await commit(repo, { stats: false, actions: [{ action: "create", file_path: "c.md", content: "c" }] })).json()) as Record<string, unknown>;
    expect("stats" in without).toBe(false);
  });

  it(`G30 ${REQ} a pre-receive rejection is 400 with the server's text and no commit`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    repo.preReceiveError = "GitLab: Commit message does not follow the pattern";
    const head = repo.headSha();
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: "GitLab: Commit message does not follow the pattern" });
    expect(repo.headSha()).toBe(head);
  });

  it(`G31 ${REQ} the stand refuses a request for another host`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    await expect(repo.fetch("https://api.github.com/repos/o/r", {})).rejects.toThrow(/refused a request for host api\.github\.com/);
  });

  it(`G32 ${REQ} every answered request is logged with method and path`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    await call(repo, "/repository/branches/main");
    await call(repo, "/repository/tree?ref=main&pagination=keyset", { method: "GET" });
    expect(repo.requests).toEqual([
      { method: "GET", path: "/api/v4/projects/4242/repository/branches/main" },
      { method: "GET", path: "/api/v4/projects/4242/repository/tree?ref=main&pagination=keyset" },
    ]);
  });
});
