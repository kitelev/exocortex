/**
 * Axes G1-G73 of FakeGitLabRepo (RFC abf58840 Ф1t; G71-G73 — the commits list the
 * GitLab read provider of Ф3 walks, bound to its requirement). Mutants: fakeGitLab.spec.json.
 * Every axis talks to the stand through `fetch` — the HTTP level a provider uses.
 */

import {
  FakeGitLabRepo,
  FILE_CHANGED_TEXT,
  FILE_EXISTS_TEXT,
  FILE_NOT_FOUND_TEXT,
  INSUFFICIENT_SCOPE_DESCRIPTION,
  NOT_ON_BRANCH_TEXT,
  DIRECTORY_EXISTS_TEXT,
  DIRECTORY_TRAVERSAL_TEXT,
  badRequestText,
  cannotFindStartShaText,
  invalidPathText,
  invalidStartShaText,
  PROTECTED_BRANCH_TEXT,
  branchExistsText,
  readTarGz,
  refUpdateText,
} from "./fakeGitLab";

const REQ = "@req:80e1d531-a7c1-438a-9e53-59a600b0a090";
/** The GitLab read provider (RFC abf58840 Ф3) — the commits list exists for its history and ancestry walks. */
const REQ_READ = "@req:d72584ab-402a-4fa2-a509-61d04543cdd8";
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

async function listAll(repo: FakeGitLabRepo, ref: string, perPage = 100): Promise<{ pages: number; entries: Array<Record<string, unknown>> }> {
  let next: string | undefined =
    `${repo.projectUrl}/repository/tree?ref=${ref}&recursive=true&per_page=${perPage}&pagination=keyset`;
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
  it(`G33 ${REQ} delete of a path changed after last_commit_id is refused too`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const examined = repo.headSha()!;
    repo.commitDirect({ "a.md": "theirs" });
    const resp = await commit(repo, { actions: [{ action: "delete", file_path: "a.md", last_commit_id: examined }] });
    expect(resp.status).toBe(400);
    expect(await resp.json()).toEqual({ message: `${FILE_CHANGED_TEXT}: a.md` });
  });

  it(`G34 ${REQ} move onto an existing path is 400 «already exists» and changes nothing`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a", "b.md": "b" });
    const head = repo.headSha();
    const resp = await commit(repo, { actions: [{ action: "move", previous_path: "a.md", file_path: "b.md" }] });
    expect(await resp.json()).toEqual({ message: FILE_EXISTS_TEXT });
    expect(repo.headSha()).toBe(head);
  });

  it(`G35 ${REQ} last_commit_id for a path absent on the branch passes the check; the update then fails «doesn't exist»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const examined = repo.headSha()!;
    const resp = await commit(repo, {
      actions: [{ action: "update", file_path: "gone.md", content: "x", last_commit_id: examined }],
    });
    expect(await resp.json()).toEqual({ message: FILE_NOT_FOUND_TEXT });
  });

  it(`G36 ${REQ} exactly 200 entries at per_page=100 are two pages, the second without next`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i++) files[`f${String(i).padStart(3, "0")}.md`] = `n${i}`;
    const { pages, entries } = await listAll(new FakeGitLabRepo(files), "main");
    expect(pages).toBe(2);
    expect(entries).toHaveLength(200);
  });

  it(`G37 ${REQ} the next link keeps recursive=true: a nested tree is listed whole across pages`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 150; i++) files[`d/f${String(i).padStart(3, "0")}.md`] = `n${i}`;
    const { entries } = await listAll(new FakeGitLabRepo(files), "main");
    expect(entries.map((e) => e.path)).toEqual(["d", ...Object.keys(files)]);
  });

  it(`G38 ${REQ} the next link keeps the ref: an older revision is listed whole across pages`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 150; i++) files[`f${String(i).padStart(3, "0")}.md`] = `n${i}`;
    const repo = new FakeGitLabRepo(files);
    const old = repo.headSha()!;
    repo.commitDirect({}, "drop", Object.keys(files).slice(100));
    const { entries } = await listAll(repo, old);
    expect(entries.map((e) => e.path)).toEqual(Object.keys(files));
  });

  it(`G39 ${REQ} the default page size is 20`, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`f${String(i).padStart(2, "0")}.md`] = `n${i}`;
    const resp = await call(new FakeGitLabRepo(files), "/repository/tree?ref=main&pagination=keyset");
    expect(((await resp.json()) as unknown[]).length).toBe(20);
  });

  it(`G40 ${REQ} without recursive=true only the top level is listed`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a", "d/x.md": "x" });
    const body = (await (await call(repo, "/repository/tree?ref=main&per_page=100&pagination=keyset")).json()) as Array<{ path: string }>;
    expect(body.map((e) => e.path)).toEqual(["a.md", "d"]);
  });

  it(`G41 ${REQ} HEAD files X-Gitlab-Last-Commit-Id is the last commit of the path, not the ref's commit`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const changed = repo.headSha()!;
    repo.commitDirect({ "b.md": "b" });
    const resp = await call(repo, "/repository/files/a.md?ref=main", { method: "HEAD" });
    expect(resp.headers.get("x-gitlab-last-commit-id")).toBe(changed);
    expect(resp.headers.get("x-gitlab-commit-id")).toBe(repo.headSha());
  });

  it(`G42 ${REQ} HEAD files without ref is 400 «ref is missing»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await call(repo, "/repository/files/a.md", { method: "HEAD" });
    expect(resp.status).toBe(400);
  });

  it(`G43 ${REQ} the archive of an older sha holds that revision's files`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const old = repo.headSha()!;
    repo.commitDirect({ "b.md": "b" });
    const tar = readTarGz(new Uint8Array(await (await call(repo, `/repository/archive.tar.gz?sha=${old}`)).arrayBuffer()));
    expect(tar.entries.filter((e) => e.type === "file").map((e) => e.path)).toEqual([`repo-${old}-${old}/a.md`]);
  });

  it(`G44 ${REQ} move with content null keeps the contents, with content replaces them`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "A", "b.md": "B" });
    const resp = await commit(repo, {
      actions: [
        { action: "move", previous_path: "a.md", file_path: "a2.md", content: null },
        { action: "move", previous_path: "b.md", file_path: "b2.md", content: "B2" },
      ],
    });
    expect(resp.status).toBe(201);
    expect([repo.headText("a2.md"), repo.headText("b2.md")]).toEqual(["A", "B2"]);
  });

  it(`G45 ${REQ} headers given as a Headers object or as pairs are read`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const url = `${repo.projectUrl}/repository/branches/main`;
    expect((await repo.fetch(url, { headers: new Headers({ "PRIVATE-TOKEN": TOKEN }) })).status).toBe(200);
    expect((await repo.fetch(url, { headers: [["PRIVATE-TOKEN", TOKEN]] })).status).toBe(200);
  });

  it(`G46 ${REQ} a Request object carries its own method, headers and body`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const req = new Request(`${repo.projectUrl}/repository/commits`, {
      method: "POST",
      headers: { "PRIVATE-TOKEN": TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "main", commit_message: "m", actions: [{ action: "create", file_path: "r.md", content: "r" }] }),
    });
    const resp = await repo.fetch(req);
    expect(resp.status).toBe(201);
    expect(repo.requests.at(-1)?.method).toBe("POST");
  });

  it(`G47 ${REQ} force with start_sha rewrites the branch onto start_sha`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const base = repo.headSha()!;
    repo.commitDirect({ "b.md": "b" });
    const resp = await commit(repo, { start_sha: base, force: true, actions: [{ action: "create", file_path: "c.md", content: "c" }] });
    expect(resp.status).toBe(201);
    expect(((await resp.json()) as { parent_ids: string[] }).parent_ids).toEqual([base]);
    expect(repo.headText("b.md")).toBeUndefined();
  });

  it(`G48 ${REQ} a new branch from start_branch is created on that branch's head`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const main = repo.headSha()!;
    const resp = await commit(repo, { branch: "dev", start_branch: "main", actions: [{ action: "create", file_path: "d.md", content: "d" }] });
    expect(resp.status).toBe(201);
    const body = (await resp.json()) as { id: string; parent_ids: string[] };
    expect(body.parent_ids).toEqual([main]);
    expect(repo.store.refs.get("dev")).toBe(body.id);
    expect(repo.headSha()).toBe(main);
  });

  it(`G49 ${REQ} no actions is 400 «Provide at least one action…»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [] });
    expect(await resp.json()).toEqual({ message: badRequestText("Provide at least one action, or set allow_empty to true") });
  });

  it(`G50 ${REQ} no commit message is 400 «commit_message is required»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { commit_message: "", actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(await resp.json()).toEqual({ message: badRequestText("commit_message is required") });
  });

  it(`G51 ${REQ} update without content is 400, not an emptied file`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "update", file_path: "a.md" }] });
    expect(await resp.json()).toEqual({ message: badRequestText("actions[0][content] is required for update action") });
    expect(repo.headText("a.md")).toBe("a");
  });

  it(`G52 ${REQ} an unknown encoding is 400`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "b.md", content: "b", encoding: "hex" }] });
    expect(await resp.json()).toEqual({ message: badRequestText("actions[0][encoding] must be text or base64") });
  });

  it(`G53 ${REQ} an unknown action is 400 «must be one of…»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "rename", file_path: "b.md" }] });
    expect(await resp.json()).toEqual({
      message: badRequestText("actions[0][action] must be one of: create, update, move, delete, chmod"),
    });
  });

  it(`G54 ${REQ} move without previous_path is 400 «previous_path is required»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "move", file_path: "b.md" }] });
    expect(await resp.json()).toEqual({ message: badRequestText("actions[0][previous_path] is required for move action") });
  });

  it(`G55 ${REQ} start_sha together with start_branch is 400 «mutually exclusive»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, {
      start_sha: repo.headSha(),
      start_branch: "main",
      actions: [{ action: "create", file_path: "b.md", content: "b" }],
    });
    expect(await resp.json()).toEqual({ message: badRequestText("start_branch, start_sha are mutually exclusive") });
  });

  it(`G56 ${REQ} a malformed start_sha is «Invalid start_sha»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { start_sha: "zz", actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(await resp.json()).toEqual({ message: invalidStartShaText("zz") });
  });

  it(`G57 ${REQ} an unknown start_sha is «Cannot find start_sha»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const sha = "1".repeat(40);
    const resp = await commit(repo, { start_sha: sha, actions: [{ action: "create", file_path: "b.md", content: "b" }] });
    expect(await resp.json()).toEqual({ message: cannotFindStartShaText(sha) });
  });

  it(`G58 ${REQ} a path with .. is «Path cannot include directory traversal»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "d/../up.md", content: "x" }] });
    expect(await resp.json()).toEqual({ message: DIRECTORY_TRAVERSAL_TEXT });
  });

  it(`G59 ${REQ} a path with an empty segment is «invalid path»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    for (const path of ["/lead.md", "d//e.md"]) {
      const resp = await commit(repo, { actions: [{ action: "create", file_path: path, content: "x" }] });
      expect(await resp.json()).toEqual({ message: invalidPathText(path) });
    }
  });

  it(`G60 ${REQ} creating a file where a directory exists is «A directory with this name already exists»`, async () => {
    const repo = new FakeGitLabRepo({ "a/b.md": "b" });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "a", content: "x" }] });
    expect(await resp.json()).toEqual({ message: DIRECTORY_EXISTS_TEXT });
  });

  it(`G61 ${REQ} creating a file under an existing file is refused (never a broken tree)`, async () => {
    const repo = new FakeGitLabRepo({ a: "file" });
    const head = repo.headSha();
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "a/x.md", content: "x" }] });
    expect(resp.status).toBe(400);
    expect(repo.headSha()).toBe(head);
  });

  it(`G62 ${REQ} stats count changed lines like git: one line replaced is 1 addition and 1 deletion`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a\nb\n" });
    const body = (await (await commit(repo, { actions: [{ action: "update", file_path: "a.md", content: "a\nc\n" }] })).json()) as Record<string, unknown>;
    expect(body.stats).toEqual({ additions: 1, deletions: 1, total: 2 });
  });
  it(`G63 ${REQ} a path with a "." segment is «invalid path»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: "./x.md", content: "x" }] });
    expect(await resp.json()).toEqual({ message: invalidPathText("./x.md") });
  });

  it(`G64 ${REQ} moving a file onto a directory name is «A directory with this name already exists»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a", "d/x.md": "x" });
    const resp = await commit(repo, { actions: [{ action: "move", previous_path: "a.md", file_path: "d" }] });
    expect(await resp.json()).toEqual({ message: DIRECTORY_EXISTS_TEXT });
  });

  it(`G65 ${REQ} stats see a missing final newline: "a" → "a\\n" is 1 addition and 1 deletion`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const body = (await (await commit(repo, { actions: [{ action: "update", file_path: "a.md", content: "a\n" }] })).json()) as Record<string, unknown>;
    expect(body.stats).toEqual({ additions: 1, deletions: 1, total: 2 });
  });

  it(`G66 ${REQ} headers in init REPLACE the headers of a Request (as fetch does)`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const req = new Request(`${repo.projectUrl}/repository/branches/main`, { headers: { "PRIVATE-TOKEN": TOKEN } });
    expect((await repo.fetch(req)).status).toBe(200);
    expect((await repo.fetch(req, { headers: { Accept: "application/json" } })).status).toBe(401);
  });

  it(`G67 ${REQ} whitespace-only branch, commit message or file path count as missing (Ruby blank?)`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const create = [{ action: "create", file_path: "b.md", content: "b" }];
    expect(await (await commit(repo, { branch: "  ", actions: create })).json()).toEqual({ message: badRequestText("branch is required") });
    expect(await (await commit(repo, { commit_message: "   ", actions: create })).json()).toEqual({ message: badRequestText("commit_message is required") });
    expect(await (await commit(repo, { actions: [{ action: "create", file_path: "  ", content: "x" }] })).json()).toEqual({
      message: badRequestText("actions[0][file_path] is required"),
    });
  });

  it(`G68 ${REQ} actions that are not an array are «actions must be an array»`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: { action: "create" } });
    expect(await resp.json()).toEqual({ message: badRequestText("actions must be an array") });
  });

  it(`G69 ${REQ} allow_empty is refused loudly as not modelled`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { allow_empty: true, actions: [] });
    expect(((await resp.json()) as { message: string }).message).toMatch(/^FakeGitLabRepo: allow_empty/);
  });

  it(`G70 ${REQ} a non-string file_path is a 400 of the stand, not a crash`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" });
    const resp = await commit(repo, { actions: [{ action: "create", file_path: 5, content: "x" }] });
    expect(resp.status).toBe(400);
    expect(((await resp.json()) as { message: string }).message).toMatch(/^FakeGitLabRepo: actions\[0\]\[file_path\] must be a string/);
  });

  it(`G71 ${REQ_READ} commits list: newest first, offset pages, x-next-page empty on the last page`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "1" });
    const shas = [repo.headSha()!];
    for (let i = 2; i <= 5; i++) shas.push(repo.commitDirect({ "a.md": String(i) }));
    const seen: string[] = [];
    const nexts: string[] = [];
    let url: string | undefined = `${repo.projectUrl}/repository/commits?ref_name=main&first_parent=true&per_page=2`;
    while (url !== undefined) {
      const resp = await repo.fetch(url, { headers: { "PRIVATE-TOKEN": TOKEN } });
      expect(resp.status).toBe(200);
      seen.push(...((await resp.json()) as Array<{ id: string }>).map((c) => c.id));
      nexts.push(resp.headers.get("x-next-page") ?? "<absent>");
      url = /<([^>]+)>; rel="next"/.exec(resp.headers.get("link") ?? "")?.[1];
    }
    expect(seen).toEqual([...shas].reverse());
    expect(nexts).toEqual(["2", "3", ""]);
  });

  it(`G72 ${REQ_READ} commits list with path keeps only the commits that changed the path`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "1", "b.md": "1" });
    const init = repo.headSha()!;
    const touchA = repo.commitDirect({ "a.md": "2" });
    repo.commitDirect({ "b.md": "2" });
    const deleteA = repo.commitDirect({}, "drop a", ["a.md"]);
    const resp = await call(repo, "/repository/commits?ref_name=main&path=a.md&per_page=100");
    expect(((await resp.json()) as Array<{ id: string }>).map((c) => c.id)).toEqual([deleteA, touchA, init]);
  });

  it(`G73 ${REQ_READ} commits list refuses a parameter it does not model and answers 404 for an unknown ref`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "1" });
    const odd = await call(repo, "/repository/commits?ref_name=main&all=true");
    expect(odd.status).toBe(400);
    expect(((await odd.json()) as { message: string }).message).toMatch(/^FakeGitLabRepo: commits list parameter all/);
    const missing = await call(repo, "/repository/commits?ref_name=nope");
    expect(missing.status).toBe(404);
  });

  // ems__Bug 68b1c4a1: measured on gitlab.com 2026-12-05.
  it(`G74 ${REQ} the archive is refused with 406 to sec-fetch-mode: cors; without it, and on any other endpoint, the answer is normal`, async () => {
    const repo = new FakeGitLabRepo({ "a.md": "a" }, { token: TOKEN });
    const sha = repo.headSha()!;
    const ask = (path: string, extra: Record<string, string> = {}) =>
      repo.handle({ method: "GET", url: `${repo.projectUrl}${path}`, headers: { "PRIVATE-TOKEN": TOKEN, ...extra } });
    const refused = await ask(`/repository/archive.tar.gz?sha=${sha}`, { "Sec-Fetch-Mode": "cors" });
    expect(refused.status).toBe(406);
    expect(JSON.parse(Buffer.from(refused.body).toString())).toEqual({ message: "406 Not Acceptable" });
    expect((await ask(`/repository/archive.tar.gz?sha=${sha}`)).status).toBe(200);
    expect((await ask(`/repository/archive.tar.gz?sha=${sha}`, { "Sec-Fetch-Mode": "no-cors" })).status).toBe(200);
    expect((await ask(`/repository/branches/main`, { "Sec-Fetch-Mode": "cors" })).status).toBe(200);
  });
});
