/**
 * GitLab provider — the files of a revision WITHOUT the repository archive
 * (req de7e45bc-12bf-40db-83b5-a47e429fa782 п. 8, RFC abf58840 Ф6): the read the
 * plugin mounts a GitLab knowledge pack through, since gitlab.com refuses the
 * archive to `requestUrl` and `fetch` (406, measured 2026-12-11).
 *
 * Every axis runs the provider through its real request building and response
 * parsing against the HTTP-level `FakeGitLabRepo` stand, whose GraphQL route
 * answers as gitlab.com did on 2026-12-11. Mutants:
 * GitLabRemoteRepository.revisionFiles.spec.json.
 */

import {
  GITLAB_GRAPHQL_BLOB_BATCH,
  GitLabRemoteRepository,
  classifyGitLabError,
  withRateLimitBackoff,
  type RestCommitRequest,
  type RestCommitTransport,
} from "../../../../../src";
import { FakeGitLabRepo, type StandResponse } from "../fakeGitLab";
import { mdAsset, sha1Hex } from "../fakeGitHub";
import { standTransport, type FetchLike } from "./gitlabStandTransport";

const REQ = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";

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

/** Stand requests as `METHOD path` (no host). */
const sent = (stand: FakeGitLabRepo): string[] => stand.requests.map((r) => `${r.method} ${r.path}`);
const graphqlCalls = (stand: FakeGitLabRepo): number => sent(stand).filter((r) => r === "POST /api/graphql").length;
const rawCalls = (stand: FakeGitLabRepo): string[] => sent(stand).filter((r) => /\/repository\/blobs\/[^/]+\/raw$/.test(r));
/** GraphQL requests of the transport log whose query reads `field` (`size` or `rawTextBlob`). */
const queriesOf = (log: RestCommitRequest[], field: "size" | "rawTextBlob"): number =>
  log.filter((r) => r.url.endsWith("/api/graphql") && new RegExp(`nodes \\{ path ${field} \\}`).test(r.body ?? "")).length;

const text = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
const byPath = (files: Array<{ relPath: string; content: Uint8Array }>): Map<string, Uint8Array> =>
  new Map(files.map((f) => [f.relPath, f.content]));

const BINARY = new Uint8Array([0, 1, 2, 255, 254, 0x0d, 0x0a, 0x00, 0x80, 0xc3, 0x28]);
const CYRILLIC = "заметки/Новая заметка.md";
const CYRILLIC_TEXT = "---\nexo__Asset_uid: u-cyr\n---\n\nТекст — «кириллица».\r\n";
const BOM_TEXT = "﻿bom first\n";

function manyFiles(n: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) out[`assets/a${String(i).padStart(3, "0")}.md`] = mdAsset(`u${i}`);
  return out;
}

const status = (code: number, body: unknown, headers: Record<string, string> = {}): StandResponse => ({
  status: code,
  headers: { "content-type": "application/json", ...headers },
  body: new Uint8Array(Buffer.from(JSON.stringify(body), "utf-8")),
});

describe("GitLabRemoteRepository.revisionFiles — files without the archive (req de7e45bc п. 8)", () => {
  it(`F1 ${REQ} texts arrive in ONE GraphQL request: no archive, no per-file REST read, the head SHA is the revision`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": mdAsset("ua"), [CYRILLIC]: CYRILLIC_TEXT, "bom.md": BOM_TEXT });
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });

    expect(result.commitSha).toBe(stand.headSha());
    const files = byPath(result.files);
    expect([...files.keys()].sort()).toEqual(["a.md", "bom.md", CYRILLIC].sort());
    expect(text(files.get("a.md")!)).toBe(mdAsset("ua"));
    expect(text(files.get(CYRILLIC)!)).toBe(CYRILLIC_TEXT);
    expect(Buffer.from(files.get("bom.md")!)).toEqual(Buffer.from(BOM_TEXT, "utf-8"));
    expect(graphqlCalls(stand)).toBe(1);
    expect(rawCalls(stand)).toEqual([]);
    expect(sent(stand).some((r) => r.includes("archive"))).toBe(false);
  });

  it(`F2 ${REQ} the GraphQL request names the project, the full SHA and the paths, on /api/graphql of the same host`, async () => {
    const stand = new FakeGitLabRepo({ "x/y.md": "y\n" });
    const log: RestCommitRequest[] = [];
    await provider(stand, { log }).revisionFiles("main", { sha1: sha1Hex });
    const gql = log.filter((r) => r.url.endsWith("/api/graphql"));
    expect(gql).toHaveLength(1);
    expect(gql[0].url).toBe(`https://${stand.host}/api/graphql`);
    expect(gql[0].method).toBe("POST");
    expect(gql[0].contentType).toBe("application/json");
    const body = JSON.parse(gql[0].body!) as { query: string; variables: Record<string, unknown> };
    expect(body.variables).toEqual({ fullPath: stand.projectPath, ref: stand.headSha(), paths: ["x/y.md"] });
    expect(body.query).toMatch(/rawTextBlob/);
  });

  it(`F3 ${REQ} batches hold at most ${GITLAB_GRAPHQL_BLOB_BATCH} paths — 230 files are three GraphQL requests and no REST read`, async () => {
    const stand = new FakeGitLabRepo(manyFiles(230));
    const log: RestCommitRequest[] = [];
    const result = await provider(stand, { log }).revisionFiles("main", { sha1: sha1Hex });
    expect(result.files).toHaveLength(230);
    const sizes = log
      .filter((r) => r.url.endsWith("/api/graphql"))
      .map((r) => (JSON.parse(r.body!) as { variables: { paths: string[] } }).variables.paths.length);
    expect(sizes).toEqual([100, 100, 30]);
    expect(rawCalls(stand)).toEqual([]);
  });

  it(`F4 ${REQ} fallback on null: a binary file (rawTextBlob null) is read through REST raw, byte for byte, and only it`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "img.bin": BINARY });
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });
    const files = byPath(result.files);
    expect(Buffer.from(files.get("img.bin")!)).toEqual(Buffer.from(BINARY));
    expect(text(files.get("a.md")!)).toBe("a\n");
    expect(rawCalls(stand)).toHaveLength(1);
    expect(rawCalls(stand)[0]).toContain(stand.store.blobAt(stand.headSha()!, "img.bin")!);
  });

  it(`F5 ${REQ} fallback on a GraphQL error: an HTTP 500 sends EVERY file of the batch through REST raw`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "b.md": "b\n" });
    stand.interceptor = (req) => (req.path === "/api/graphql" ? status(500, { message: "500 Internal Server Error" }) : undefined);
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });
    const files = byPath(result.files);
    expect(text(files.get("a.md")!)).toBe("a\n");
    expect(text(files.get("b.md")!)).toBe("b\n");
    expect(rawCalls(stand)).toHaveLength(2);
  });

  it(`F6 ${REQ} fallback on GraphQL «errors» without data (HTTP 200, the complexity refusal) — REST raw for every file`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    stand.interceptor = (req) =>
      req.path === "/api/graphql"
        ? status(200, { errors: [{ message: "Query has complexity of 524, which exceeds max complexity of 250" }] })
        : undefined;
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });
    expect(text(byPath(result.files).get("a.md")!)).toBe("a\n");
    expect(rawCalls(stand)).toHaveLength(1);
  });

  it(`F7 ${REQ} fallback on a blob-id mismatch: a GraphQL text with another git blob id is replaced by REST raw, only for that file`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "b.md": "b\n" });
    stand.graphqlTextOverride = (path, own) => (path === "b.md" ? `${own}tampered` : undefined);
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });
    const files = byPath(result.files);
    expect(text(files.get("b.md")!)).toBe("b\n");
    expect(text(files.get("a.md")!)).toBe("a\n");
    expect(rawCalls(stand)).toHaveLength(1);
    expect(rawCalls(stand)[0]).toContain(stand.store.blobAt(stand.headSha()!, "b.md")!);
  });

  it(`F8 ${REQ} a REST raw answer with another blob id refuses the whole read — nothing is returned`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "b.md": "b\n" });
    stand.graphqlTextOverride = (path) => (path === "b.md" ? null : undefined);
    stand.interceptor = (req) =>
      /\/repository\/blobs\/[^/]+\/raw$/.test(req.path)
        ? { status: 200, headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(Buffer.from("forged\n")) }
        : undefined;
    await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex })).rejects.toThrow(
      /content of b\.md .* does not match its blob id .* nothing was written/,
    );
  });

  it(`F9 ${REQ} a 429 on GraphQL is waited out by the backoff and only that request is repeated — no REST read, nothing re-read`, async () => {
    const stand = new FakeGitLabRepo(manyFiles(150));
    let graphqlSeen = 0;
    stand.interceptor = (req) => {
      if (req.path !== "/api/graphql") return undefined;
      graphqlSeen++;
      return graphqlSeen === 2 ? status(429, { message: "Retry later" }, { "retry-after": "7" }) : undefined;
    };
    const waits: number[] = [];
    const transport = withRateLimitBackoff(standTransport(fetchOf(stand)), {
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 0,
    });
    const result = await provider(stand, { transport }).revisionFiles("main", { sha1: sha1Hex });
    expect(result.files).toHaveLength(150);
    expect(waits).toHaveLength(1);
    expect(graphqlCalls(stand)).toBe(3); // batch 1, batch 2 refused, batch 2 again
    expect(rawCalls(stand)).toEqual([]);
    const treeReads = sent(stand).filter((r) => r.includes("/repository/tree"));
    expect(treeReads).toHaveLength(2); // 150 files are two pages; neither is read again
  });

  it(`F10 ${REQ} a 429 on a REST fallback read repeats only that read — files read before it are not requested again`, async () => {
    const stand = new FakeGitLabRepo({ "a.bin": BINARY, "b.bin": new Uint8Array([...BINARY, 7]), "c.md": "c\n" });
    let rawSeen = 0;
    stand.interceptor = (req) => {
      if (!/\/repository\/blobs\/[^/]+\/raw$/.test(req.path)) return undefined;
      rawSeen++;
      return rawSeen === 2 ? status(429, { message: "Retry later" }) : undefined;
    };
    const waits: number[] = [];
    const transport = withRateLimitBackoff(standTransport(fetchOf(stand)), {
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 0,
    });
    const result = await provider(stand, { transport }).revisionFiles("main", { sha1: sha1Hex });
    expect(result.files).toHaveLength(3);
    expect(waits).toHaveLength(1);
    const raws = rawCalls(stand);
    expect(raws).toHaveLength(3); // a, b refused, b again
    expect(raws[1]).toBe(raws[2]);
    expect(new Set(raws).size).toBe(2);
    expect(graphqlCalls(stand)).toBe(1);
  });

  it(`F11 ${REQ} a rate-limited GraphQL request is NOT a fallback: without a backoff it rejects, and no REST read is made`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    stand.interceptor = (req) => (req.path === "/api/graphql" ? status(429, { message: "Retry later" }) : undefined);
    const err = await provider(stand)
      .revisionFiles("main", { sha1: sha1Hex })
      .then(() => undefined, (e: unknown) => e);
    expect(classifyGitLabError(err)).toBe("rate-limit");
    expect(rawCalls(stand)).toEqual([]);
  });

  const UNSAFE_PATHS: Array<[string, string]> = [
    ["F12", "../escape.md"],
    ["F16", "a/../../b.md"],
    ["F17", "/abs.md"],
    ["F18", "a//b.md"],
    ["F19", "a\\..\\b.md"],
    ["F20", "./a.md"],
    ["F21", "a\u0000b.md"],
  ];
  for (const [axis, bad] of UNSAFE_PATHS) {
    it(`${axis} ${REQ} the unsafe tree path ${JSON.stringify(bad)} is refused before any content is read`, async () => {
      const stand = new FakeGitLabRepo({ "ok.md": "ok\n" });
      stand.interceptor = (req) =>
        req.path.includes("/repository/tree")
          ? status(200, [
              { id: stand.store.blobAt(stand.headSha()!, "ok.md")!, name: "ok.md", type: "blob", path: "ok.md", mode: "100644" },
              { id: "0".repeat(40), name: "x", type: "blob", path: bad, mode: "100644" },
            ])
          : undefined;
      await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex })).rejects.toThrow(/not a safe relative path/);
      expect(graphqlCalls(stand)).toBe(0);
      expect(rawCalls(stand)).toEqual([]);
    });
  }

  it(`F22 ${REQ} an unsafe path after the first ${GITLAB_GRAPHQL_BLOB_BATCH} entries is refused before any content is read`, async () => {
    const stand = new FakeGitLabRepo({ "ok.md": "ok\n" });
    const okId = stand.store.blobAt(stand.headSha()!, "ok.md")!;
    const tree = Array.from({ length: GITLAB_GRAPHQL_BLOB_BATCH }, (_, n) => ({
      id: okId,
      name: `f${n}.md`,
      type: "blob",
      path: `f${n}.md`,
      mode: "100644",
    }));
    tree.push({ id: "0".repeat(40), name: "x", type: "blob", path: "../escape.md", mode: "100644" });
    stand.interceptor = (req) => (req.path.includes("/repository/tree") ? status(200, tree) : undefined);
    await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex })).rejects.toThrow(/not a safe relative path/);
    expect(graphqlCalls(stand)).toBe(0);
    expect(rawCalls(stand)).toEqual([]);
  });

  it(`F13 ${REQ} files larger together than maxBytes are refused by their sizes, before any content is requested (bug 189b027f)`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "aaaaaaaaaa\n", "b.md": "bbbbbbbbbb\n" });
    const log: RestCommitRequest[] = [];
    await expect(provider(stand, { log }).revisionFiles("main", { sha1: sha1Hex, maxBytes: 15 })).rejects.toThrow(
      /exceed maxBytes by their sizes \(22 > 15\) — no content was read/,
    );
    expect(queriesOf(log, "size")).toBe(1);
    expect(queriesOf(log, "rawTextBlob")).toBe(0);
    expect(rawCalls(stand)).toEqual([]);
    await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex, maxBytes: 22 })).resolves.toBeDefined();
  });

  it(`F23 ${REQ} a symbolic link in the tree (mode 120000, listed as a blob) refuses the read before any content (bug 189b027f)`, async () => {
    const stand = new FakeGitLabRepo({ "ok.md": "ok\n" });
    const okId = stand.store.blobAt(stand.headSha()!, "ok.md")!;
    stand.interceptor = (req) =>
      req.path.includes("/repository/tree")
        ? status(200, [
            { id: okId, name: "ok.md", type: "blob", path: "ok.md", mode: "100644" },
            { id: okId, name: "link.md", type: "blob", path: "dir/link.md", mode: "120000" },
          ])
        : undefined;
    await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex, maxBytes: 1000 })).rejects.toThrow(
      /"dir\/link\.md", a symbolic link — a knowledge pack with links is not mounted; nothing was read or written/,
    );
    expect(graphqlCalls(stand)).toBe(0);
    expect(rawCalls(stand)).toEqual([]);
  });

  it(`F24 ${REQ} a mode other than 120000 (an executable file, 100755) is read as a file`, async () => {
    const stand = new FakeGitLabRepo({ "run.sh": "echo\n" });
    const id = stand.store.blobAt(stand.headSha()!, "run.sh")!;
    stand.interceptor = (req) =>
      req.path.includes("/repository/tree")
        ? status(200, [{ id, name: "run.sh", type: "blob", path: "run.sh", mode: "100755" }])
        : undefined;
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });
    expect(text(byPath(result.files).get("run.sh")!)).toBe("echo\n");
  });

  it(`F25 ${REQ} the sizes are read in batches of ${GITLAB_GRAPHQL_BLOB_BATCH} paths, all before the first text request`, async () => {
    const stand = new FakeGitLabRepo(manyFiles(230));
    const log: RestCommitRequest[] = [];
    const result = await provider(stand, { log }).revisionFiles("main", { sha1: sha1Hex, maxBytes: 10_000_000 });
    expect(result.files).toHaveLength(230);
    const kinds = log
      .filter((r) => r.url.endsWith("/api/graphql"))
      .map((r) => {
        const body = JSON.parse(r.body!) as { query: string; variables: { paths: string[] } };
        return `${/rawTextBlob/.test(body.query) ? "text" : "size"}:${body.variables.paths.length}`;
      });
    expect(kinds).toEqual(["size:100", "size:100", "size:30", "text:100", "text:100", "text:30"]);
  });

  it(`F26 ${REQ} a size the answer does not carry is checked as the file arrives — a failed sizes request still refuses an oversized read`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "aaaaaaaaaa\n", "b.md": "bbbbbbbbbb\n" });
    stand.interceptor = (req) => {
      if (req.path !== "/api/graphql") return undefined;
      const body = typeof req.body === "string" ? req.body : Buffer.from(req.body ?? new Uint8Array()).toString("utf-8");
      return /path size/.test(body) ? status(500, { message: "500 Internal Server Error" }) : undefined;
    };
    await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex, maxBytes: 15 })).rejects.toThrow(
      /exceed maxBytes \(22 > 15\) — nothing was written/,
    );
  });

  it(`F27 ${REQ} a size answered as a number, a negative or non-numeric size, and a node for another path — only the readable own sizes count`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "aaaaaaaaaa\n", "b.md": "bbbbbbbbbb\n" });
    stand.interceptor = (req) => {
      if (req.path !== "/api/graphql") return undefined;
      const body = typeof req.body === "string" ? req.body : Buffer.from(req.body ?? new Uint8Array()).toString("utf-8");
      if (!/path size/.test(body)) return undefined;
      return status(200, {
        data: {
          project: {
            repository: {
              blobs: {
                nodes: [
                  { path: "a.md", size: 20 },
                  { path: "b.md", size: "-5" },
                  { path: "zzz.md", size: "999999" },
                ],
              },
            },
          },
        },
      });
    };
    const log: RestCommitRequest[] = [];
    await expect(provider(stand, { log }).revisionFiles("main", { sha1: sha1Hex, maxBytes: 19 })).rejects.toThrow(
      /by their sizes \(20 > 19\)/,
    );
    expect(queriesOf(log, "rawTextBlob")).toBe(0);
    await expect(provider(stand).revisionFiles("main", { sha1: sha1Hex, maxBytes: 22 })).resolves.toBeDefined();
  });

  it(`F28 ${REQ} a 429 on the sizes request is waited out and repeated — not taken as «size unknown»`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "aaaaaaaaaa\n" });
    let sizeSeen = 0;
    stand.interceptor = (req) => {
      if (req.path !== "/api/graphql") return undefined;
      const body = typeof req.body === "string" ? req.body : Buffer.from(req.body ?? new Uint8Array()).toString("utf-8");
      if (!/path size/.test(body)) return undefined;
      sizeSeen++;
      return sizeSeen === 1 ? status(429, { message: "Retry later" }, { "retry-after": "3" }) : undefined;
    };
    const waits: number[] = [];
    const transport = withRateLimitBackoff(standTransport(fetchOf(stand)), {
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 0,
    });
    await expect(provider(stand, { transport }).revisionFiles("main", { sha1: sha1Hex, maxBytes: 5 })).rejects.toThrow(
      /by their sizes \(11 > 5\)/,
    );
    expect(waits).toHaveLength(1);
    expect(sizeSeen).toBe(2);

    // Without a backoff the refused SIZES request itself must surface as a
    // rate limit (the texts request is left alone: it would answer).
    const bare = new FakeGitLabRepo({ "a.md": "a\n" });
    bare.interceptor = (req) => {
      if (req.path !== "/api/graphql") return undefined;
      const body = typeof req.body === "string" ? req.body : Buffer.from(req.body ?? new Uint8Array()).toString("utf-8");
      return /path size/.test(body) ? status(429, { message: "Retry later" }) : undefined;
    };
    const err = await provider(bare)
      .revisionFiles("main", { sha1: sha1Hex, maxBytes: 100 })
      .then(() => undefined, (e: unknown) => e);
    expect(classifyGitLabError(err)).toBe("rate-limit");
    expect(rawCalls(bare)).toEqual([]);
  });

  it(`F14 ${REQ} a full SHA is read as given — no branch request; a branch name is resolved through its head first`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n" });
    const first = stand.headSha()!;
    stand.commitDirect({ "a.md": "a2\n" });
    const pinned = await provider(stand).revisionFiles(first, { sha1: sha1Hex });
    expect(pinned.commitSha).toBe(first);
    expect(text(byPath(pinned.files).get("a.md")!)).toBe("a\n");
    expect(sent(stand).some((r) => r.includes("/repository/branches/"))).toBe(false);

    const stand2 = new FakeGitLabRepo({ "a.md": "a\n" });
    stand2.commitDirect({ "a.md": "a2\n" });
    const head = await provider(stand2).revisionFiles("main", { sha1: sha1Hex });
    expect(head.commitSha).toBe(stand2.headSha());
    expect(text(byPath(head.files).get("a.md")!)).toBe("a2\n");
    const order = sent(stand2);
    expect(order.findIndex((r) => r.includes("/repository/branches/main"))).toBeLessThan(
      order.findIndex((r) => r.includes("/repository/tree")),
    );
  });

  it(`F15 ${REQ} a GraphQL node with a non-string text or for a path not in the tree is not used — REST reads the files`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": "a\n", "b.md": "b\n" });
    stand.interceptor = (req) =>
      req.path === "/api/graphql"
        ? status(200, {
            data: {
              project: {
                repository: {
                  blobs: {
                    nodes: [
                      { path: "zzz.md", rawTextBlob: "a\n" },
                      { path: "a.md", rawTextBlob: 42 },
                    ],
                  },
                },
              },
            },
          })
        : undefined;
    const result = await provider(stand).revisionFiles("main", { sha1: sha1Hex });
    expect([...byPath(result.files).keys()].sort()).toEqual(["a.md", "b.md"]);
    expect(rawCalls(stand)).toHaveLength(2);
  });
});
