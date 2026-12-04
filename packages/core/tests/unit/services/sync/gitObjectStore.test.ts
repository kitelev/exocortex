/**
 * Axes S1-S12 of the shared in-memory git store (RFC abf58840 Ф1t).
 * Mutants: gitObjectStore.spec.json. Expected ids are produced by REAL git
 * (`git hash-object`, `git write-tree`, `git commit-tree` with the stand's
 * author and times) — the store must match git byte for byte.
 */

import { EMPTY_TREE_SHA, GitObjectStore } from "./gitObjectStore";

const REQ = "@req:80e1d531-a7c1-438a-9e53-59a600b0a090";

// Real git, 2026-12-04: a.md="hello\n", a-b="b", a0="z", d/x.md="x".
const HELLO_BLOB = "ce013625030ba8dba906f756967f9e9ca394464a";
const GIT_TREE = "87c31c1ecdd53b4357855c10f10c7a7d89344e35";
const GIT_SUBTREE_D = "0fd139a960a00c7468343e1532d703a9b77c5334";
// `git commit-tree <GIT_TREE> -m init`, author = committer = "Stand Author <author@stand.test> 1767225600 +0000".
const GIT_COMMIT = "16c1e3f081f300a93b426cda6a4f8baec517c583";
// Its child `-p GIT_COMMIT -m second` at 1767225601.
const GIT_COMMIT2 = "aadac9194f448dd0cffdb9f17b2cea35dbc8a2da";

function sample(store: GitObjectStore): Map<string, string> {
  return new Map([
    ["a.md", store.putBlob("hello\n")],
    ["a-b", store.putBlob("b")],
    ["a0", store.putBlob("z")],
    ["d/x.md", store.putBlob("x")],
  ]);
}

describe("GitObjectStore", () => {
  it(`S1 ${REQ} blob id is the real git blob sha`, () => {
    expect(new GitObjectStore().putBlob("hello\n")).toBe(HELLO_BLOB);
  });

  it(`S2 ${REQ} tree ids are real git tree shas, nested directories included`, () => {
    const store = new GitObjectStore();
    expect(store.writeTree(sample(store))).toBe(GIT_TREE);
    expect(store.writeTree(new Map())).toBe(EMPTY_TREE_SHA);
  });

  it(`S3 ${REQ} commit ids are real git commit shas (tree, parent, author, committer, message)`, () => {
    const store = new GitObjectStore();
    const tree = store.writeTree(sample(store));
    const c1 = store.writeCommit({ treeSha: tree, parents: [], message: "init\n", time: 1767225600 });
    const c2 = store.writeCommit({ treeSha: tree, parents: [c1], message: "second\n", time: 1767225601 });
    expect([c1, c2]).toEqual([GIT_COMMIT, GIT_COMMIT2]);
  });

  it(`S4 ${REQ} a tree reads back as the same flat path map`, () => {
    const store = new GitObjectStore();
    const flat = sample(store);
    expect(store.readTreeFlat(store.writeTree(flat))).toEqual(flat);
  });

  it(`S5 ${REQ} recursive listing is ls-tree -r -t order with directory entries`, () => {
    const store = new GitObjectStore();
    const listed = store.listTree(store.writeTree(sample(store)));
    expect(listed.map((e) => `${e.type} ${e.path}`)).toEqual([
      "blob a-b",
      "blob a.md",
      "blob a0",
      "tree d",
      "blob d/x.md",
    ]);
    // A directory sorts as "name/": "a.md" (0x2e) comes BEFORE the directory "a" ("a/", 0x2f).
    const clash = store.listTree(store.writeTree(new Map([["a/x", store.putBlob("x")], ["a.md", store.putBlob("m")]])));
    expect(clash.map((e) => `${e.type} ${e.path}`)).toEqual(["blob a.md", "tree a", "blob a/x"]);
  });

  it(`S11 ${REQ} directory entries are listed with their real subtree sha`, () => {
    const store = new GitObjectStore();
    const listed = store.listTree(store.writeTree(sample(store)));
    expect(listed.filter((e) => e.type === "tree").map((e) => [e.path, e.sha])).toEqual([["d", GIT_SUBTREE_D]]);
  });

  it(`S6 ${REQ} last commit of a path walks first parents to the commit that changed it`, () => {
    const store = new GitObjectStore();
    const c1 = store.commitFiles("main", { "a.md": "1", "b.md": "1" }, "c1");
    const c2 = store.commitFiles("main", { "b.md": "2" }, "c2");
    const c3 = store.commitFiles("main", {}, "c3", ["b.md"]);
    expect(store.lastCommitForPath("main", "a.md")).toBe(c1);
    expect(store.lastCommitForPath(c2, "b.md")).toBe(c2);
    expect(store.lastCommitForPath("main", "b.md")).toBe(c3);
    expect(store.lastCommitForPath("main", "never.md")).toBeUndefined();
    expect(store.lastCommitForPath("0".repeat(40), "a.md")).toBeUndefined();
  });

  it(`S7 ${REQ} compare-and-set moves a branch only from the expected value`, () => {
    const store = new GitObjectStore();
    const c1 = store.commitFiles("main", { "a.md": "1" }, "c1");
    expect(store.compareAndSetRef("main", "f".repeat(40), "e".repeat(40))).toBe(false);
    expect(store.refs.get("main")).toBe(c1);
    expect(store.compareAndSetRef("main", c1, "e".repeat(40))).toBe(true);
    expect(store.refs.get("main")).toBe("e".repeat(40));
  });

  it(`S8 ${REQ} a direct commit sits on the head, applies writes and deletes, moves the branch`, () => {
    const store = new GitObjectStore();
    const c1 = store.commitFiles("main", { "a.md": "1", "b.md": "1" }, "c1");
    const c2 = store.commitFiles("main", { "c.md": "3" }, "c2", ["a.md"]);
    expect(store.commit(c2)?.parents).toEqual([c1]);
    expect(store.refs.get("main")).toBe(c2);
    expect([...store.filesAt(c2).keys()].sort()).toEqual(["b.md", "c.md"]);
  });

  it(`S9 ${REQ} binary content round-trips byte for byte`, () => {
    const store = new GitObjectStore();
    const bytes = new Uint8Array([0, 255, 0xc3, 0x28, 10, 13, 0x80]);
    const sha = store.putBlob(bytes);
    expect(Buffer.compare(store.blob(sha)!, Buffer.from(bytes))).toBe(0);
  });

  it(`S10 ${REQ} a ref resolves by branch name or full sha, anything else is unknown`, () => {
    const store = new GitObjectStore();
    const c1 = store.commitFiles("main", { "a.md": "1" }, "c1");
    expect(store.resolve("main")).toBe(c1);
    expect(store.resolve(c1)).toBe(c1);
    expect(store.resolve("nope")).toBeUndefined();
  });
  it(`S12 ${REQ} non-ASCII text is hashed over its UTF-8 bytes (real git sha)`, () => {
    // `printf 'Привет\n' | git hash-object --stdin`
    expect(new GitObjectStore().putBlob("Привет\n")).toBe("d84c480d1d14d0edc0467b13eceb8dd1fac8121b");
  });
});
