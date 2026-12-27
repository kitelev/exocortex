/**
 * ems__Bug d14bb852 / ff2a15b7 — a recursive tree listing that breaks in
 * transit is re-read directory by directory; every other failure stays loud.
 */
import { getTree } from "../../../../src/services/sync/githubRepoReader";
import type { RestCommitTransport } from "../../../../src/infrastructure/github/restCommit";

type Item = { path: string; type: "blob" | "tree" | "commit"; sha: string; size?: number };

/** root → a.md · 08/{b.md, deep/c.md} · 09/{d.md} · a submodule pointer. */
const TREES: Record<string, Item[]> = {
  root: [
    { path: "08", type: "tree", sha: "t08" },
    { path: "09", type: "tree", sha: "t09" },
    { path: "a.md", type: "blob", sha: "ba", size: 1 },
    { path: "sub", type: "commit", sha: "cc" },
  ],
  t08: [
    { path: "b.md", type: "blob", sha: "bb", size: 2 },
    { path: "deep", type: "tree", sha: "tdeep" },
  ],
  tdeep: [{ path: "c.md", type: "blob", sha: "bc" }],
  t09: [{ path: "d.md", type: "blob", sha: "bd", size: 4 }],
};

function flatten(sha: string, prefix = ""): Item[] {
  return TREES[sha].flatMap((i) => [
    { ...i, path: prefix + i.path },
    ...(i.type === "tree" ? flatten(i.sha, `${prefix}${i.path}/`) : []),
  ]);
}

/** `answers` overrides one request, keyed `<sha>` (plain) or `<sha>?recursive=1`. */
function github(answers: Record<string, () => unknown> = {}) {
  const log: string[] = [];
  const transport: RestCommitTransport = async (req) => {
    const key = req.url.split("/git/trees/")[1];
    log.push(key);
    if (answers[key]) return { status: 200, json: answers[key]() };
    const [sha, query] = key.split("?");
    return {
      status: 200,
      json: { sha, truncated: false, tree: query ? flatten(sha) : TREES[sha] },
    };
  };
  return { transport, log };
}

const broken = (): never => {
  throw new Error("GitHub request failed: The operation was aborted due to timeout");
};
const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : 1);
const ALL = [
  { path: "08/b.md", blobSha: "bb", size: 2 },
  { path: "08/deep/c.md", blobSha: "bc" },
  { path: "09/d.md", blobSha: "bd", size: 4 },
  { path: "a.md", blobSha: "ba", size: 1 },
];

describe("getTree — a listing broken in transit (ems__Bug d14bb852)", () => {
  it("R1 (control) a healthy tree costs exactly one recursive request", async () => {
    const { transport, log } = github();
    expect((await getTree(transport, "o", "r", "root")).sort(byPath)).toEqual(ALL);
    expect(log).toEqual(["root?recursive=1"]);
  });

  it("R2 a broken recursive listing is re-read per directory and yields the same files", async () => {
    const { transport, log } = github({ "root?recursive=1": broken });
    expect((await getTree(transport, "o", "r", "root")).sort(byPath)).toEqual(ALL);
    expect(log).toEqual(["root?recursive=1", "root", "t08?recursive=1", "t09?recursive=1"]);
  });

  it("R3 a directory whose own listing breaks is split further", async () => {
    const { transport, log } = github({ "root?recursive=1": broken, "t08?recursive=1": broken });
    expect((await getTree(transport, "o", "r", "root")).sort(byPath)).toEqual(ALL);
    expect(log).toContain("tdeep?recursive=1");
  });

  it("R4 a break that repeats on the plain listing is reported with its cause, never as a partial tree", async () => {
    const { transport, log } = github({
      "root?recursive=1": broken,
      "t09?recursive=1": broken,
      t09: broken,
    });
    await expect(getTree(transport, "o", "r", "root")).rejects.toThrow(/aborted due to timeout/);
    expect(log[log.length - 1]).toBe("t09");
  });

  it.each([
    ["an HTTP status", () => { throw new Error("GitHub request GET https://x → HTTP 502: GitHub request failed: x"); }, /HTTP 502/],
    ["a corrupt cache entry", () => { throw new Error("ExoSync object cache: integrity check failed"); }, /integrity/],
    ["a truncated listing", () => ({ truncated: true, tree: [] }), /truncated by GitHub/],
    ["a malformed answer", () => ({}), /malformed tree response/],
  ])("R5 %s stays loud and is not re-read", async (_name, answer, message) => {
    const { transport, log } = github({ "root?recursive=1": answer });
    await expect(getTree(transport, "o", "r", "root")).rejects.toThrow(message);
    expect(log).toEqual(["root?recursive=1"]);
  });

  it("R6 a truncated directory inside the re-read refuses the whole tree", async () => {
    const { transport } = github({
      "root?recursive=1": broken,
      "t08?recursive=1": () => ({ truncated: true, tree: [] }),
    });
    await expect(getTree(transport, "o", "r", "root")).rejects.toThrow(/tree t08 is truncated/);
  });

  it("R8 four broken listings are survived, the fifth ends the read", async () => {
    const wide = (dirs: number) => {
      const log: string[] = [];
      const transport: RestCommitTransport = async (req) => {
        const key = req.url.split("/git/trees/")[1];
        log.push(key);
        if (key.endsWith("?recursive=1")) return broken();
        const tree =
          key === "root"
            ? Array.from({ length: dirs }, (_, i) => ({ path: `d${i}`, type: "tree", sha: `t${i}` }))
            : [{ path: "x.md", type: "blob", sha: `b-${key}` }];
        return { status: 200, json: { sha: key, truncated: false, tree } };
      };
      return { transport, log };
    };
    const three = wide(3);
    expect(await getTree(three.transport, "o", "r", "root")).toHaveLength(3);

    const many = wide(20);
    await expect(getTree(many.transport, "o", "r", "root")).rejects.toThrow(/aborted due to timeout/);
    expect(many.log.filter((k) => k.endsWith("?recursive=1"))).toHaveLength(5);
  });

  it("R7 a directory without a sha refuses the tree instead of dropping its files", async () => {
    const { transport } = github({
      "root?recursive=1": broken,
      root: () => ({ tree: [{ path: "08", type: "tree" }, TREES.root[2]] }),
    });
    await expect(getTree(transport, "o", "r", "root")).rejects.toThrow(
      /malformed tree response for root/,
    );
  });
});
