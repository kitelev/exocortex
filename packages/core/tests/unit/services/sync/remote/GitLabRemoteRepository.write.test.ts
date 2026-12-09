/**
 * GitLab provider of the remote-repository port — the WRITE half (req
 * 8df8c12c-d514-4ece-bf48-91fc2720f811, RFC abf58840 §Ч2 «Запись», «Две ветки
 * гонки», «Большая пачка»; AC3, AC9).
 *
 * Every axis drives the production `commitBatch` through its real request
 * building against the HTTP-level `FakeGitLabRepo` stand (Ф1t) — the stand's
 * refusal texts are copied from the GitLab sources (`fakeGitLab.ts`) — over a
 * transport with the production error contract. Mutants:
 * GitLabRemoteRepository.write.spec.json.
 */

import {
  GITHUB_CAPS,
  GITLAB_CAPS,
  GITLAB_COMMIT_BODY_LIMIT_BYTES,
  GITLAB_PATH_PROBE_LIMIT,
  GitLabRemoteError,
  GitLabRemoteRepository,
  classifyGitLabError,
  type RestCommitRequest,
  type RestCommitTransport,
} from "../../../../../src";
import {
  FILE_CHANGED_TEXT,
  FILE_EXISTS_TEXT,
  FILE_NOT_FOUND_TEXT,
  FakeGitLabRepo,
  badRequestText,
  invalidPathText,
  refUpdateText,
} from "../fakeGitLab";
import { standTransport, type FetchLike } from "./gitlabStandTransport";

const REQ = "@req:8df8c12c-d514-4ece-bf48-91fc2720f811";

const fetchOf = (stand: FakeGitLabRepo): FetchLike => (url, init) => stand.fetch(url, init);

function provider(stand: FakeGitLabRepo, log?: RestCommitRequest[]): GitLabRemoteRepository {
  return new GitLabRemoteRepository({
    transport: standTransport(fetchOf(stand), { log }),
    host: stand.host,
    projectPath: stand.projectPath,
  });
}

const posts = (stand: FakeGitLabRepo): string[] =>
  stand.requests.filter((r) => r.method === "POST").map((r) => r.path);

/** The JSON body of the single commit request in `log`. */
function commitBody(log: RestCommitRequest[]): {
  branch: string;
  commit_message: string;
  stats?: boolean;
  start_branch?: unknown;
  start_sha?: unknown;
  actions: Array<Record<string, string>>;
} {
  const reqs = log.filter((r) => r.method === "POST");
  expect(reqs).toHaveLength(1);
  expect(reqs[0].url).toMatch(/\/projects\/\d+\/repository\/commits$/);
  return JSON.parse(reqs[0].body!);
}

const BINARY = new Uint8Array([0, 1, 2, 255, 254, 0x0d, 0x0a, 0x00, 0x80, 0xc3, 0x28]);
const CYRILLIC = "заметки/Новая заметка.md";
const CYRILLIC_TEXT = "﻿Текст — «кириллица».\n";

describe("GitLabRemoteRepository — write half (req 8df8c12c)", () => {
  it(`G1 ${REQ} an edit, a new file and a deletion go as ONE commit: deletions first, update/delete carry last_commit_id = the examined head, create does not, content is base64`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "b.md": "b\n" });
    const head = stand.headSha()!;
    const log: RestCommitRequest[] = [];
    const p = provider(stand, log);
    const sha = await p.commitBatch({
      branch: "main",
      examinedHead: head,
      writes: new Map<string, string | { base64: string }>([
        ["a.md", "a edited\n"],
        [CYRILLIC, CYRILLIC_TEXT],
        ["bin/x.bin", { base64: Buffer.from(BINARY).toString("base64") }],
      ]),
      deletions: ["b.md"],
      message: "chore(exosync): sync",
    });
    const body = commitBody(log);
    expect(body.branch).toBe("main");
    expect(body.commit_message).toBe("chore(exosync): sync");
    expect(body.start_branch).toBeUndefined();
    expect(body.start_sha).toBeUndefined();
    expect(body.actions).toEqual([
      { action: "delete", file_path: "b.md", last_commit_id: head },
      { action: "update", file_path: "a.md", encoding: "base64", content: Buffer.from("a edited\n").toString("base64"), last_commit_id: head },
      { action: "create", file_path: CYRILLIC, encoding: "base64", content: Buffer.from(CYRILLIC_TEXT, "utf-8").toString("base64") },
      { action: "create", file_path: "bin/x.bin", encoding: "base64", content: Buffer.from(BINARY).toString("base64") },
    ]);
    // The result is the new head; its parent is the examined head.
    expect(sha).toBe(stand.headSha());
    expect(stand.store.commit(sha)!.parents).toEqual([head]);
    expect(stand.headText("a.md")).toBe("a edited\n");
    expect(stand.headText(CYRILLIC)).toBe(CYRILLIC_TEXT);
    expect(Buffer.compare(stand.headBytes("bin/x.bin")!, Buffer.from(BINARY))).toBe(0);
    expect(stand.headText("b.md")).toBeUndefined();
  });

  it(`G2 ${REQ} the caller's head tree decides create or update — nothing is read; without it a small batch probes each path at the examined head (HEAD files), no tree listing`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    const head = stand.headSha()!;
    // A tree the caller read: it says a.md is absent ⇒ create (the stand then
    // refuses — proof the provider believed the caller, not its own read).
    const told = provider(stand);
    const err = await told
      .commitBatch({ branch: "main", examinedHead: head, headTree: new Map(), writes: new Map([["a.md", "x"]]), message: "m" })
      .catch((e: unknown) => e);
    expect(String(err)).toContain(FILE_EXISTS_TEXT);
    expect(stand.requests.some((r) => r.path.includes("/repository/tree"))).toBe(false);

    const own = new FakeGitLabRepo({ "a.md": "a\n" });
    const ownHead = own.headSha()!;
    const log: RestCommitRequest[] = [];
    await provider(own, log).commitBatch({ branch: "main", examinedHead: ownHead, writes: new Map([["a.md", "y\n"]]), message: "m" });
    expect(own.requests.some((r) => r.method === "HEAD" && r.path.endsWith(`/repository/files/a.md?ref=${ownHead}`))).toBe(true);
    expect(own.requests.some((r) => r.path.includes("/repository/tree?"))).toBe(false);
    expect(commitBody(log).actions[0].action).toBe("update");
  });

  it(`G3 ${REQ} without an examined head the provider writes from the branch head it reads — and requireHead stands in for it`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    const head = stand.headSha()!;
    const log: RestCommitRequest[] = [];
    await provider(stand, log).commitBatch({ branch: "main", writes: new Map([["a.md", "z\n"]]), message: "m" });
    expect(stand.requests.some((r) => r.path.endsWith("/repository/branches/main"))).toBe(true);
    expect(commitBody(log).actions[0]).toMatchObject({ action: "update", last_commit_id: head });

    const outbox = new FakeGitLabRepo({ "a.md": "a\n" });
    const outHead = outbox.headSha()!;
    const outLog: RestCommitRequest[] = [];
    await provider(outbox, outLog).commitBatch({ branch: "main", requireHead: outHead, writes: new Map([["a.md", "q\n"]]), message: "m" });
    expect(outbox.requests.some((r) => r.path.endsWith("/repository/branches/main"))).toBe(false);
    expect(commitBody(outLog).actions[0]).toMatchObject({ last_commit_id: outHead });
  });

  it(`G4 ${REQ} an empty batch and a path both written and deleted are refused before any request`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    const p = provider(stand);
    const empty = await p.commitBatch({ branch: "main", writes: new Map(), message: "m" }).catch((e: unknown) => e);
    expect(empty).toBeInstanceOf(GitLabRemoteError);
    expect(p.classify(empty)).toBe("rejected");
    const both = await p
      .commitBatch({ branch: "main", writes: new Map([["a.md", "x"]]), deletions: ["a.md"], message: "m" })
      .catch((e: unknown) => e);
    expect(String(both)).toContain("a.md both written and deleted");
    expect(stand.requests).toHaveLength(0);
  });

  it(`G5 ${REQ} a body above 20 MiB is refused before the commit request, naming the size and the limit; a body of exactly the limit is sent`, async () => {
    expect(GITLAB_COMMIT_BODY_LIMIT_BYTES).toBe(20 * 1024 * 1024);
    const sent: RestCommitRequest[] = [];
    const recording: RestCommitTransport = async (req) => {
      sent.push(req);
      if (req.url.endsWith("/version")) return { status: 200, json: { version: "18.6.0" } };
      if (/\/projects\/[^/]+$/.test(req.url)) return { status: 200, json: { id: 7 } };
      return { status: 201, json: { id: "c".repeat(40) } };
    };
    const p = new GitLabRemoteRepository({ transport: recording, host: "gitlab.example.org", projectPath: "group/repo" });
    const batch = (n: number) => ({
      branch: "main",
      examinedHead: "e".repeat(40),
      headTree: new Map<string, string>(),
      writes: new Map([["big.bin", { base64: "A".repeat(n) }]]),
      message: "m",
    });
    // Measure the body overhead, then aim at the limit exactly.
    await p.commitBatch(batch(0));
    const overhead = new TextEncoder().encode(sent.filter((r) => r.method === "POST")[0].body!).byteLength;
    sent.length = 0;
    const atLimit = GITLAB_COMMIT_BODY_LIMIT_BYTES - overhead;
    await p.commitBatch(batch(atLimit));
    expect(sent.filter((r) => r.method === "POST")).toHaveLength(1);
    sent.length = 0;
    const err = await p.commitBatch(batch(atLimit + 1)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitLabRemoteError);
    expect(p.classify(err)).toBe("rejected");
    expect(String(err)).toContain(`is ${GITLAB_COMMIT_BODY_LIMIT_BYTES + 1} bytes`);
    expect(String(err)).toContain(`limit of ${GITLAB_COMMIT_BODY_LIMIT_BYTES} bytes`);
    expect(sent.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it(`G6 ${REQ} a path changed since the examined head is the stand's 400 "file has changed" — race`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "b.md": "b\n" });
    const head = stand.headSha()!;
    stand.commitDirect({ "a.md": "a by another client\n" });
    const p = provider(stand);
    const err = await p.commitBatch({ branch: "main", examinedHead: head, headTree: new Map([["a.md", "x"], ["b.md", "y"]]), writes: new Map([["a.md", "mine\n"]]), message: "m" }).catch((e: unknown) => e);
    expect(String(err)).toContain("HTTP 400");
    expect(String(err)).toContain(FILE_CHANGED_TEXT);
    expect(p.classify(err)).toBe("race");
    expect(stand.headText("a.md")).toBe("a by another client\n");
  });

  it(`G7 ${REQ} a created path that exists, an updated or deleted path that does not, a lost ref update — all race`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    const head = stand.headSha()!;
    const p = provider(stand);
    // create of an existing path (another client created it after our read)
    stand.commitDirect({ "n.md": "theirs\n" });
    const exists = await p.commitBatch({ branch: "main", examinedHead: head, headTree: new Map([["a.md", "x"]]), writes: new Map([["n.md", "mine\n"]]), message: "m" }).catch((e: unknown) => e);
    expect(String(exists)).toContain(FILE_EXISTS_TEXT);
    // delete of a path that is gone (another client deleted it)
    const head2 = stand.headSha()!;
    stand.commitDirect({}, "direct", ["a.md"]);
    const gone = await p.commitBatch({ branch: "main", examinedHead: head2, headTree: new Map([["a.md", "x"], ["n.md", "y"]]), writes: new Map(), deletions: ["a.md"], message: "m" }).catch((e: unknown) => e);
    expect(String(gone)).toMatch(new RegExp(`${FILE_CHANGED_TEXT}|${FILE_NOT_FOUND_TEXT}`));
    // the branch moves between the commit object and the ref update
    const head3 = stand.headSha()!;
    stand.onBeforeRefUpdate = () => {
      stand.onBeforeRefUpdate = undefined;
      stand.commitDirect({ "other.md": "o\n" });
    };
    const lost = await p.commitBatch({ branch: "main", examinedHead: head3, headTree: new Map([["n.md", "y"]]), writes: new Map([["n.md", "n2\n"]]), message: "m" }).catch((e: unknown) => e);
    expect(String(lost)).toContain(refUpdateText("refs/heads/main"));
    for (const err of [exists, gone, lost]) expect([String(err), p.classify(err)]).toEqual([String(err), "race"]);
  });

  it(`G8 ${REQ} the classifier reads the race texts of POST repository/commits (the four of the sources and Gitaly's raw ref-update error gitlab.com answers) — raw or JSON-escaped — and nothing else as race`, () => {
    const post = (status: number, body: string, path = "/repository/commits", method = "POST"): Error =>
      new Error(`GitLab request ${method} https://gitlab.example.org/api/v4/projects/7${path} → HTTP ${status}: ${body}`);
    const msg = (text: string): string => JSON.stringify({ message: text });
    const corpus: Array<[Error, string]> = [
      [post(400, msg(`${FILE_CHANGED_TEXT}: a.md`)), "race"],
      [post(400, msg(FILE_EXISTS_TEXT)), "race"],
      [post(400, msg(FILE_NOT_FOUND_TEXT)), "race"],
      [post(400, msg(refUpdateText("refs/heads/main"))), "race"],
      // gitlab.com's own answer to two concurrent writers (measured 2026-12-09):
      // Gitaly's raw ref-update error, not the detailed wording of the sources.
      [post(400, msg("9:reference update: reference does not point to expected object.")), "race"],
      // JSON may escape characters of the text; the decoded message is read.
      [post(400, '{"message":"A file with this name doesn\\u0027t exist"}'), "race"],
      [post(400, msg("GitLab: Commit message does not follow the pattern '^chore'")), "rejected"],
      [post(400, msg(invalidPathText("a//b.md"))), "rejected"],
      [post(400, msg(badRequestText("actions[0][file_path] is required"))), "rejected"],
      [post(400, "not json at all"), "rejected"],
      // A race text elsewhere is not a write race.
      [post(400, msg(FILE_CHANGED_TEXT), "/repository/files/a.md", "PUT"), "fatal"],
      [post(400, msg(FILE_EXISTS_TEXT), "/repository/files/a.md"), "fatal"],
      [post(400, msg(FILE_CHANGED_TEXT), "/repository/commits", "GET"), "fatal"],
      [post(409, msg(FILE_EXISTS_TEXT)), "fatal"],
    ];
    for (const [err, kind] of corpus) expect([err.message, classifyGitLabError(err)]).toEqual([err.message, kind]);
  });

  it(`G9 ${REQ} a pre-receive refusal of the server is rejected and its text reaches the error`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    stand.preReceiveError = "GitLab: Push rule rejected the commit";
    const p = provider(stand);
    const err = await p.commitBatch({ branch: "main", examinedHead: stand.headSha()!, headTree: new Map([["a.md", "x"]]), writes: new Map([["a.md", "b\n"]]), message: "m" }).catch((e: unknown) => e);
    expect(String(err)).toContain("GitLab: Push rule rejected the commit");
    expect(p.classify(err)).toBe("rejected");
    expect(posts(stand)).toHaveLength(1);
  });

  it(`G10 ${REQ} a commit answer without an id is refused — never a fabricated head`, async () => {
    const malformed: RestCommitTransport = async (req) => {
      if (req.url.endsWith("/version")) return { status: 200, json: { version: "18.6.0" } };
      if (/\/projects\/[^/]+$/.test(req.url)) return { status: 200, json: { id: 7 } };
      return { status: 201, json: { message: "ok" } };
    };
    const p = new GitLabRemoteRepository({ transport: malformed, host: "gitlab.example.org", projectPath: "group/repo" });
    const err = await p
      .commitBatch({ branch: "main", examinedHead: "e".repeat(40), headTree: new Map(), writes: new Map([["a.md", "x"]]), message: "m" })
      .catch((e: unknown) => e);
    expect(String(err)).toContain("malformed commit response");
    expect(p.classify(err)).toBe("fatal");
  });
  it(`G11 ${REQ} existence is judged AT THE EXAMINED HEAD: a path another client created after it goes as create and is refused (race) — never a silent update`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    const examined = stand.headSha()!;
    stand.commitDirect({ "n.md": "theirs\n" });
    const log: RestCommitRequest[] = [];
    const p = provider(stand, log);
    const err = await p
      .commitBatch({ branch: "main", examinedHead: examined, writes: new Map([["n.md", "mine\n"]]), message: "m" })
      .catch((e: unknown) => e);
    expect(commitBody(log).actions[0].action).toBe("create");
    expect(String(err)).toContain(FILE_EXISTS_TEXT);
    expect(p.classify(err)).toBe("race");
    expect(stand.headText("n.md")).toBe("theirs\n");
  });

  it(`G12 ${REQ} a batch of more than ${GITLAB_PATH_PROBE_LIMIT} paths lists the tree of the examined head once instead of probing each path`, async () => {
    expect(GITLAB_PATH_PROBE_LIMIT).toBe(32);
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) files[`f${i}.md`] = `v${i}\n`;
    const stand = new FakeGitLabRepo(files);
    const head = stand.headSha()!;
    const writes = (n: number): Map<string, string> => new Map(Array.from({ length: n }, (_, i) => [`f${i}.md`, `w${i}\n`] as [string, string]));

    const log: RestCommitRequest[] = [];
    await provider(stand, log).commitBatch({ branch: "main", examinedHead: head, writes: writes(33), message: "m" });
    expect(stand.requests.filter((r) => r.path.includes(`/repository/tree?ref=${head}`))).toHaveLength(1);
    expect(stand.requests.filter((r) => r.method === "HEAD")).toHaveLength(0);
    expect(commitBody(log).actions.every((a) => a.action === "update")).toBe(true);

    const small = new FakeGitLabRepo(files);
    await provider(small).commitBatch({ branch: "main", examinedHead: small.headSha()!, writes: writes(32), message: "m" });
    expect(small.requests.filter((r) => r.method === "HEAD")).toHaveLength(32);
    expect(small.requests.some((r) => r.path.includes("/repository/tree?"))).toBe(false);
  });

  it(`G13 ${REQ} GitLab has no branch compare-and-swap; GitHub has one`, () => {
    expect(GITLAB_CAPS.branchCompareAndSwap).toBe(false);
    expect(GITHUB_CAPS.branchCompareAndSwap).toBe(true);
  });
  it(`G14 ${REQ} a path probe that fails for another reason than 404 fails the write — no commit request is sent`, async () => {
    const sent: RestCommitRequest[] = [];
    const failing: RestCommitTransport = async (req) => {
      sent.push(req);
      if (req.url.endsWith("/version")) return { status: 200, json: { version: "18.6.0" } };
      if (/\/projects\/[^/]+$/.test(req.url)) return { status: 200, json: { id: 7 } };
      if (req.method === "HEAD") throw new Error(`GitLab request HEAD ${req.url} → HTTP 500: boom`);
      return { status: 201, json: { id: "c".repeat(40) } };
    };
    const p = new GitLabRemoteRepository({ transport: failing, host: "gitlab.example.org", projectPath: "group/repo" });
    const err = await p
      .commitBatch({ branch: "main", examinedHead: "e".repeat(40), writes: new Map([["a.md", "x"]]), message: "m" })
      .catch((e: unknown) => e);
    expect(String(err)).toContain("HTTP 500");
    expect(sent.filter((r) => r.method === "POST")).toHaveLength(0);
  });
  it(`G15 ${REQ} a file replaced by a folder of the same name, and the reverse, go in one commit — deletions are applied first`, async () => {
    const stand = new FakeGitLabRepo({ notes: "a file\n", "dir/a.md": "in a folder\n" });
    await provider(stand).commitBatch({
      branch: "main",
      examinedHead: stand.headSha()!,
      writes: new Map([["notes/a.md", "now a folder\n"], ["dir", "now a file\n"]]),
      deletions: ["notes", "dir/a.md"],
      message: "m",
    });
    expect(stand.headText("notes/a.md")).toBe("now a folder\n");
    expect(stand.headText("dir")).toBe("now a file\n");
    expect(stand.headText("notes")).toBeUndefined();
    expect(stand.headText("dir/a.md")).toBeUndefined();
  });
});
