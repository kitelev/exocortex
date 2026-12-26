/**
 * The device store of asset-space revisions (RFC daa1988f Ф1, req 842520ce),
 * exercised over the REAL Node port on temp directories — the clone, the
 * read-only bits and the rename are the behaviour under test, so no fake fs.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { AssetSpaceStore } from "../../../../src/services/store/AssetSpaceStore";
import {
  StoreRegistry,
  AudienceMismatchError,
  StoreRegistryBusyError,
  STORE_REGISTRY_LOCK_MAX_WAIT_MS,
  STORE_REGISTRY_LOCK_STALE_MS,
} from "../../../../src/services/store/StoreRegistry";
import {
  RepositoryAudienceError,
  RepositoryAudiencesUnreadableError,
  checkRepositoryAudience,
  repositoryAudienceKey,
} from "../../../../src/services/store/repositoryAudience";
import {
  createNodeStoreFs,
  type NodeFsPromisesLike,
} from "../../../../src/services/store/nodeStoreFs";
import {
  StoreMissError,
  StoreWriteError,
  parseRevisionKey,
  formatRevisionKey,
  type RevisionKey,
  type StoreFsPort,
} from "../../../../src/services/store/storeTypes";

const REQ = "842520ce-5b80-4e2c-ac3f-fe4daa704020";

const sha1 = async (b: Uint8Array): Promise<string> =>
  createHash("sha1").update(b).digest("hex");
const blob = (text: string): string =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest("hex");

function nodeFs(): StoreFsPort {
  return createNodeStoreFs({
    fsp: fsp as unknown as NodeFsPromisesLike,
    path,
    execFile: (file, args) =>
      new Promise((ok, fail) =>
        execFile(file, args, (err) => (err ? fail(err) : ok())),
      ),
    platform: process.platform,
    randomHex: () => randomBytes(4).toString("hex"),
  });
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const key = (sha: string): RevisionKey => ({
  host: "github.com",
  owner: "owner",
  repo: "repo",
  sha,
});

let root: string;
let clock: number;
function makeStore(
  fsPort: StoreFsPort = nodeFs(),
  opts: Partial<{ pid: number; alive: (p: number) => boolean }> = {},
): AssetSpaceStore {
  return new AssetSpaceStore({
    root,
    audience: "personal",
    fs: fsPort,
    sha1,
    now: () => new Date(Date.UTC(2026, 11, 15, 10, 0, clock++)),
    pid: opts.pid ?? 4242,
    ...(opts.alive !== undefined ? { isProcessAlive: opts.alive } : {}),
  });
}

const FILES_A = [
  { path: "ns/a.md", content: enc("# a\n") },
  { path: "ns/b.md", content: enc("# b\n") },
  { path: ".github/workflows/ci.yml", content: enc("on: push\n") },
];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "exo-store-"));
  clock = 0;
});
afterEach(() => {
  // Stored files are read-only; rm -rf still removes them (dirs are writable).
  fs.rmSync(root, { recursive: true, force: true });
});

describe(`AssetSpaceStore (req ${REQ})`, () => {
  it(`S1 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 stores a revision tree under host/owner/repo/<full sha> with a manifest written last; files read-only`, async () => {
    const store = makeStore();
    const res = await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "t".repeat(40),
      complete: true,
      source: "archive",
    });
    expect(res.created).toBe(true);
    const tree = path.join(
      root,
      "personal",
      "revs",
      "github.com",
      "owner",
      "repo",
      SHA_A,
    );
    expect(fs.readFileSync(path.join(tree, "ns/a.md"), "utf8")).toBe("# a\n");
    expect(fs.statSync(path.join(tree, "ns/a.md")).mode & 0o222).toBe(0);
    const manifest = JSON.parse(fs.readFileSync(`${tree}.json`, "utf8"));
    expect(manifest.treeId).toBe("t".repeat(40));
    expect(manifest.files).toEqual([
      {
        path: ".github/workflows/ci.yml",
        blobSha: blob("on: push\n"),
        size: 9,
      },
      { path: "ns/a.md", blobSha: blob("# a\n"), size: 4 },
      { path: "ns/b.md", blobSha: blob("# b\n"), size: 4 },
    ]);
    expect(await store.has(key(SHA_A))).toBe(true);
    // idempotent: a held revision is not rebuilt — not a single byte is written
    const real = nodeFs();
    let writes = 0;
    const counting: StoreFsPort = {
      ...real,
      writeBytes: async (p, b) => {
        writes++;
        return real.writeBytes(p, b);
      },
      cloneTree: async (a, b) => {
        writes++;
        return real.cloneTree(a, b);
      },
    };
    const again = await makeStore(counting).putFiles(key(SHA_A), FILES_A, {
      treeId: "x",
      complete: true,
      source: "archive",
    });
    expect(again.created).toBe(false);
    expect(again.manifest.treeId).toBe("t".repeat(40));
    expect(writes).toBe(0);
  });

  it(`S2 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 refuses an abbreviated sha as a key`, async () => {
    const store = makeStore();
    await expect(
      store.putFiles(key("abcdef1"), FILES_A, {
        treeId: "",
        complete: true,
        source: "archive",
      }),
    ).rejects.toThrow(/not a full commit sha/);
    expect(fs.existsSync(path.join(root, "personal", "revs"))).toBe(false);
  });

  it(`S3 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 an interrupted build (no manifest) is invisible and the next put completes it`, async () => {
    const real = nodeFs();
    const failing: StoreFsPort = {
      ...real,
      writeTextAtomic: async (p, text) => {
        if (p.endsWith(".json")) throw new Error("killed before the manifest");
        return real.writeTextAtomic(p, text);
      },
    };
    await expect(
      makeStore(failing).putFiles(key(SHA_A), FILES_A, {
        treeId: "",
        complete: true,
        source: "archive",
      }),
    ).rejects.toThrow(/killed/);
    const store = makeStore();
    expect(await store.has(key(SHA_A))).toBe(false);
    expect(await store.listManifests()).toEqual([]);
    const res = await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    expect(res.created).toBe(true);
    expect(await store.has(key(SHA_A))).toBe(true);
  });

  it(`S3b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the manifest is written only after the tree is in place: a failed rename leaves no revision`, async () => {
    const real = nodeFs();
    const failing: StoreFsPort = {
      ...real,
      rename: async (from, to) => {
        if (from.includes(".tmp-")) throw new Error("killed during the rename");
        return real.rename(from, to);
      },
    };
    await expect(
      makeStore(failing).putFiles(key(SHA_A), FILES_A, {
        treeId: "",
        complete: true,
        source: "archive",
      }),
    ).rejects.toThrow(/killed/);
    const store = makeStore();
    expect(await store.has(key(SHA_A))).toBe(false);
    expect(fs.existsSync(store.manifestPath(key(SHA_A)))).toBe(false);
    // the temp tree of the failed build is removed
    expect(
      fs
        .readdirSync(path.dirname(store.treeDir(key(SHA_A))))
        .filter((n) => n.startsWith(".tmp-")),
    ).toEqual([]);
  });

  it(`S4 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a new revision is cloned from the newest stored one and writes only changed files`, async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    const filesB = [
      { path: "ns/a.md", content: enc("# a\n") },
      { path: "ns/b.md", content: enc("# b changed\n") },
      { path: "ns/c.md", content: enc("# c\n") },
    ];
    const res = await store.putFiles(key(SHA_B), filesB, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    expect(res.clonedFrom).toBe(SHA_A);
    expect(res.written).toBe(2);
    const tree = store.treeDir(key(SHA_B));
    expect(fs.readFileSync(path.join(tree, "ns/b.md"), "utf8")).toBe(
      "# b changed\n",
    );
    expect(fs.existsSync(path.join(tree, ".github"))).toBe(false);
    expect((await store.verify(key(SHA_B))).ok).toBe(true);
    expect((await store.verify(key(SHA_A))).ok).toBe(true);
  });

  it(`S5 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 verify names an altered file; a clean store verifies ok`, async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    expect((await store.verifyAll()).every((r) => r.ok)).toBe(true);
    const f = path.join(store.treeDir(key(SHA_A)), "ns/b.md");
    fs.chmodSync(f, 0o644);
    // Same length as "# b\n": a size-only check would call it intact.
    fs.writeFileSync(f, "# B\n");
    const [report] = await store.verifyAll();
    expect(report.ok).toBe(false);
    expect(report.mismatched).toEqual(["ns/b.md"]);
    expect(report.key).toBe(`github.com/owner/repo@${SHA_A}`);
  });

  it(`S6 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 gc keeps the newest --keep and every revision a vault records (also by an abbreviated sha)`, async () => {
    const store = makeStore();
    for (const sha of [SHA_A, SHA_B, SHA_C]) {
      await store.putFiles(key(sha), [{ path: "x.md", content: enc(sha) }], {
        treeId: "",
        complete: true,
        source: "archive",
      });
    }
    const dry = await store.gc({
      roots: [{ ...key(SHA_A), sha: SHA_A.slice(0, 7) }],
      keep: 1,
      dryRun: true,
    });
    expect(dry.removed).toEqual([formatRevisionKey(key(SHA_B))]);
    expect(await store.has(key(SHA_B))).toBe(true);
    const real = await store.gc({
      roots: [{ ...key(SHA_A), sha: SHA_A.slice(0, 7) }],
      keep: 1,
    });
    expect(real.removed).toEqual([formatRevisionKey(key(SHA_B))]);
    expect(real.kept.sort()).toEqual(
      [formatRevisionKey(key(SHA_A)), formatRevisionKey(key(SHA_C))].sort(),
    );
    expect(await store.has(key(SHA_B))).toBe(false);
    expect(fs.existsSync(store.treeDir(key(SHA_B)))).toBe(false);
  });

  it(`S6b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a gc root names its repository case-insensitively, and a root without a host protects every host`, async () => {
    const store = makeStore();
    const meta = { treeId: "", complete: true, source: "archive" as const };
    for (const sha of [SHA_A, SHA_B, SHA_C]) {
      await store.putFiles(
        { host: "gitlab.example.com", owner: "owner", repo: "repo", sha },
        [{ path: "x.md", content: enc(sha) }],
        meta,
      );
    }
    const report = await store.gc({
      roots: [
        { host: "", owner: "Owner", repo: "REPO", sha: SHA_A.slice(0, 7) },
      ],
      keep: 1,
    });
    expect(report.removed).toEqual([
      formatRevisionKey({
        host: "gitlab.example.com",
        owner: "owner",
        repo: "repo",
        sha: SHA_B,
      }),
    ]);
    // a root on another known host protects nothing here
    const other = await store.gc({
      roots: [{ host: "github.com", owner: "owner", repo: "repo", sha: SHA_A }],
      keep: 1,
      dryRun: true,
    });
    expect(other.removed).toEqual([
      formatRevisionKey({
        host: "gitlab.example.com",
        owner: "owner",
        repo: "repo",
        sha: SHA_A,
      }),
    ]);
  });

  it(`S7 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 stats count repositories, revisions, files and bytes`, async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    expect(await store.stats()).toEqual({
      audience: "personal",
      repositories: 1,
      revisions: 1,
      files: 3,
      bytes: 17,
      tempDirs: 0,
    });
  });

  it(`S9 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a revision whose paths changed form or letter case is stored from the newest one`, async () => {
    const meta = { treeId: "", complete: true, source: "archive" as const };
    const cases: Array<
      [string, Array<[string, string]>, Array<[string, string]>]
    > = [
      ["file becomes a directory", [["x", "f"]], [["x/y.md", "d"]]],
      ["directory becomes a file", [["x/y.md", "d"]], [["x", "f"]]],
      [
        "only the letter case changes",
        [["Foo.md", "same"]],
        [["foo.md", "same"]],
      ],
      [
        "letter case and content change",
        [["Foo.md", "old"]],
        [["foo.md", "new!"]],
      ],
    ];
    for (const [what, before, after] of cases) {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "store-s9-"));
      const store = makeStore();
      await store.putFiles(
        key(SHA_A),
        before.map(([p, c]) => ({ path: p, content: enc(c) })),
        meta,
      );
      const res = await store.putFiles(
        key(SHA_B),
        after.map(([p, c]) => ({ path: p, content: enc(c) })),
        meta,
      );
      // stored by the delta from the newest revision, not by the fallback
      expect([what, res.created, res.clonedFrom]).toEqual([what, true, SHA_A]);
      const report = await store.verify(key(SHA_B));
      expect([what, report.ok, report.missing, report.extra]).toEqual([
        what,
        true,
        [],
        [],
      ]);
      for (const [p, c] of after) {
        expect([
          what,
          fs.readFileSync(path.join(store.treeDir(key(SHA_B)), p), "utf8"),
        ]).toEqual([what, c]);
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it(`S9b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a damaged base revision does not wedge the repository: the revision is built from its own files`, async () => {
    const meta = { treeId: "", complete: true, source: "archive" as const };
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, meta);
    // the base tree lost a file the new revision keeps unchanged
    fs.rmSync(path.join(store.treeDir(key(SHA_A)), "ns/a.md"), { force: true });
    const res = await store.putFiles(key(SHA_B), FILES_A, meta);
    expect(res.created).toBe(true);
    expect(res.clonedFrom).toBeUndefined();
    expect((await store.verify(key(SHA_B))).ok).toBe(true);
  });

  it(`S10 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 when the manifest is written the whole tree is already in place`, async () => {
    const real = nodeFs();
    const seen: string[] = [];
    let store: AssetSpaceStore;
    const spy: StoreFsPort = {
      ...real,
      writeTextAtomic: async (p, text) => {
        if (p === store.manifestPath(key(SHA_A))) {
          const tree = store.treeDir(key(SHA_A));
          seen.push(
            fs.existsSync(path.join(tree, "ns/a.md")) &&
              fs.existsSync(path.join(tree, ".github/workflows/ci.yml"))
              ? "tree-in-place"
              : "tree-missing",
          );
        }
        return real.writeTextAtomic(p, text);
      },
    };
    store = makeStore(spy);
    await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    expect(seen).toEqual(["tree-in-place"]);
  });

  it(`S11 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a file path that would leave the revision tree is refused`, async () => {
    const store = makeStore();
    for (const bad of [
      "../escape.md",
      "/abs.md",
      "a/../../b.md",
      "a//b.md",
      "a\\b.md",
    ]) {
      await expect(
        store.putFiles(key(SHA_A), [{ path: bad, content: enc("x") }], {
          treeId: "",
          complete: true,
          source: "archive",
        }),
      ).rejects.toThrow(StoreWriteError);
    }
    expect(fs.existsSync(path.join(root, "escape.md"))).toBe(false);
    expect(await store.has(key(SHA_A))).toBe(false);
  });

  it(`S12 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a stored tree holds regular files only: a symbolic link refuses a build and fails verify`, async () => {
    const meta = { treeId: "", complete: false, source: "vault" as const };
    const store = makeStore();
    const dir = path.join(root, "vaultfolder");
    fs.mkdirSync(path.join(dir, "ns"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ns/a.md"), "# a\n");
    fs.symlinkSync("/etc", path.join(dir, "ns/link"));
    await expect(store.putDirectory(key(SHA_A), dir, meta)).rejects.toThrow(
      /not a regular file or directory/,
    );
    expect(await store.has(key(SHA_A))).toBe(false);
    // a source folder that is itself a link is refused before any copy
    fs.symlinkSync(path.join(dir, "ns"), path.join(root, "linked"));
    await expect(
      store.putDirectory(key(SHA_B), path.join(root, "linked"), meta),
    ).rejects.toThrow(/not a directory/);
    // a link planted in a stored tree fails verify
    await store.putFiles(
      key(SHA_C),
      [{ path: "ns/a.md", content: enc("# a\n") }],
      meta,
    );
    fs.symlinkSync("/etc", path.join(store.treeDir(key(SHA_C)), "planted"));
    const report = await store.verify(key(SHA_C));
    expect(report.ok).toBe(false);
    expect(report.extra).toEqual(["planted"]);
  });

  it(`S20 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a complete build replaces a revision held incomplete; an incomplete build never replaces`, async () => {
    const store = makeStore();
    const partial = FILES_A.filter((f) => f.path.endsWith(".md"));
    await store.putFiles(key(SHA_A), partial, { treeId: "", complete: false, source: "vault" });
    const again = await store.putFiles(key(SHA_A), FILES_A, { treeId: "", complete: false, source: "vault" });
    expect(again.created).toBe(false);
    expect((await store.readManifest(key(SHA_A)))?.files).toHaveLength(2);
    const full = await store.putFiles(key(SHA_A), FILES_A, { treeId: "t".repeat(40), complete: true, source: "archive" });
    expect(full.created).toBe(true);
    const m = await store.readManifest(key(SHA_A));
    expect([m?.complete, m?.files.length]).toEqual([true, 3]);
    expect((await store.verify(key(SHA_A))).ok).toBe(true);
    const held = await store.putFiles(key(SHA_A), partial, { treeId: "", complete: true, source: "archive" });
    expect(held.created).toBe(false);
  });

  it(`S21 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the replaced incomplete tree leaves nothing behind`, async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A.slice(0, 2), { treeId: "", complete: false, source: "vault" });
    await store.putFiles(key(SHA_A), FILES_A, { treeId: "", complete: true, source: "archive" });
    const repoDir = path.join(root, "personal", "revs", "github.com", "owner", "repo");
    expect(fs.readdirSync(repoDir).sort()).toEqual([SHA_A, `${SHA_A}.json`].sort());
  });

  it(`S22 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a revision held incomplete is not replaced while another live process reads it`, async () => {
    const store = makeStore(nodeFs(), { alive: (pid) => pid === 777 });
    await store.putFiles(key(SHA_A), FILES_A.slice(0, 2), { treeId: "", complete: false, source: "vault" });
    const repoDir = path.dirname(store.treeDir(key(SHA_A)));
    fs.writeFileSync(path.join(repoDir, `${SHA_A}.lease-777`), "live");
    await expect(
      store.putFiles(key(SHA_A), FILES_A, { treeId: "", complete: true, source: "archive" }),
    ).rejects.toThrow(/being read by another process/);
    expect((await store.readManifest(key(SHA_A)))?.complete).toBe(false);
    // The refused build leaves no temp tree behind.
    expect(fs.readdirSync(repoDir).filter((n) => n.startsWith(".tmp-"))).toEqual([]);
  });

  it(`S23 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a replacement that fails half-way puts the held incomplete tree back`, async () => {
    for (const failAt of ["rename", "manifest"] as const) {
      fs.rmSync(root, { recursive: true, force: true });
      const base = nodeFs();
      let armed = false;
      const failing: StoreFsPort = {
        ...base,
        rename: async (from, to) => {
          if (armed && failAt === "rename" && path.basename(from).includes(".tmp-")) {
            armed = false; // one failure: the rollback renames through the same port
            throw new Error("rename failed");
          }
          return base.rename(from, to);
        },
        writeTextAtomic: async (p, text) => {
          if (armed && failAt === "manifest" && p.endsWith(`${SHA_A}.json`)) {
            armed = false;
            throw new Error("manifest write failed");
          }
          return base.writeTextAtomic(p, text);
        },
      };
      const store = makeStore(failing);
      await store.putFiles(key(SHA_A), FILES_A.slice(0, 2), { treeId: "", complete: false, source: "vault" });
      armed = true;
      await expect(
        store.putFiles(key(SHA_A), FILES_A, { treeId: "", complete: true, source: "archive" }),
      ).rejects.toThrow(/failed/);
      armed = false;
      expect((await store.readManifest(key(SHA_A)))?.complete).toBe(false);
      const report = await store.verify(key(SHA_A));
      expect([failAt, report.ok, report.missing, report.extra]).toEqual([failAt, true, [], []]);
      const repoDir = path.dirname(store.treeDir(key(SHA_A)));
      expect(fs.readdirSync(repoDir).filter((n) => n !== SHA_A && !n.endsWith(".json"))).toEqual([]);
    }
  });

  it(`S13 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 host, owner and repository are case-insensitive; a dot-named repository is listed`, async () => {
    const meta = { treeId: "", complete: true, source: "archive" as const };
    const store = makeStore();
    await store.putFiles(
      { host: "GitHub.com", owner: "Owner", repo: "Repo", sha: SHA_A },
      FILES_A,
      meta,
    );
    expect(await store.has(key(SHA_A))).toBe(true);
    const m = await store.readManifest({
      host: "github.com",
      owner: "OWNER",
      repo: "repo",
      sha: SHA_A,
    });
    expect([m?.host, m?.owner, m?.repo]).toEqual([
      "github.com",
      "owner",
      "repo",
    ]);
    await store.putFiles(
      { host: "github.com", owner: "owner", repo: ".github", sha: SHA_B },
      FILES_A,
      meta,
    );
    expect((await store.listManifests()).map((x) => x.repo).sort()).toEqual([
      ".github",
      "repo",
    ]);
    expect((await store.stats()).repositories).toBe(2);
  });

  it("M1 materialize clones writable, independent files and refuses an occupied target or a missing revision", async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    const dst = path.join(root, "vault", "staging", "owner", "repo");
    const res = await store.materialize(key(SHA_A), dst);
    expect(res.fileCount).toBe(3);
    const f = path.join(dst, "ns/a.md");
    expect(fs.lstatSync(f).isSymbolicLink()).toBe(false);
    expect(fs.statSync(f).mode & 0o200).toBe(0o200);
    fs.writeFileSync(f, "# edited\n");
    expect(
      fs.readFileSync(path.join(store.treeDir(key(SHA_A)), "ns/a.md"), "utf8"),
    ).toBe("# a\n");
    await expect(store.materialize(key(SHA_A), dst)).rejects.toThrow(
      /already exists/,
    );
    await expect(
      store.materialize(key(SHA_B), path.join(root, "other")),
    ).rejects.toBeInstanceOf(StoreMissError);
    // the lease is released after the clone
    expect(
      fs
        .readdirSync(path.dirname(store.treeDir(key(SHA_A))))
        .some((n) => n.includes(".lease-")),
    ).toBe(false);
  });

  it("L1 gc keeps a revision under a live lease and removes temp dirs of dead builders", async () => {
    const store = makeStore(nodeFs(), { alive: (pid) => pid === 777 });
    for (const sha of [SHA_A, SHA_B]) {
      await store.putFiles(key(sha), [{ path: "x.md", content: enc(sha) }], {
        treeId: "",
        complete: true,
        source: "archive",
      });
    }
    const repoDir = path.dirname(store.treeDir(key(SHA_A)));
    fs.writeFileSync(path.join(repoDir, `${SHA_A}.lease-777`), "now");
    fs.mkdirSync(path.join(repoDir, `.tmp-${SHA_C}-999-dead`));
    fs.mkdirSync(path.join(repoDir, `.tmp-${SHA_C}-777-live`));
    // a dry run has no re-check after a removal: the first lease check alone
    // must keep the leased revision off the list
    const dry = await store.gc({ roots: [], keep: 1, dryRun: true });
    expect(dry.removed).toEqual([]);
    expect(dry.leased).toEqual([formatRevisionKey(key(SHA_A))]);
    const report = await store.gc({ roots: [], keep: 1 });
    expect(report.leased).toEqual([formatRevisionKey(key(SHA_A))]);
    expect(await store.has(key(SHA_A))).toBe(true);
    expect(report.tempRemoved.map((p) => path.basename(p))).toEqual([
      `.tmp-${SHA_C}-999-dead`,
    ]);
    expect(fs.existsSync(path.join(repoDir, `.tmp-${SHA_C}-777-live`))).toBe(
      true,
    );
  });

  it("L2 a materialisation that leases a revision while gc removes it keeps the revision", async () => {
    const real = nodeFs();
    let store: AssetSpaceStore;
    const racing: StoreFsPort = {
      ...real,
      remove: async (p) => {
        await real.remove(p);
        // a materialisation takes its lease right after gc dropped the manifest
        if (p === store.manifestPath(key(SHA_A))) {
          fs.writeFileSync(
            path.join(path.dirname(p), `${SHA_A}.lease-777`),
            "now",
          );
        }
      },
    };
    store = makeStore(racing, { alive: (pid) => pid === 777 });
    for (const sha of [SHA_A, SHA_B]) {
      await store.putFiles(key(sha), [{ path: "x.md", content: enc(sha) }], {
        treeId: "",
        complete: true,
        source: "archive",
      });
    }
    const report = await store.gc({ roots: [], keep: 1 });
    expect(report.removed).toEqual([]);
    expect(report.leased).toEqual([formatRevisionKey(key(SHA_A))]);
    expect(await store.has(key(SHA_A))).toBe(true);
    expect((await store.verify(key(SHA_A))).ok).toBe(true);
  });

  it("L3 a failed materialisation leaves no target and no lease", async () => {
    const real = nodeFs();
    const store0 = makeStore();
    await store0.putFiles(key(SHA_A), FILES_A, {
      treeId: "",
      complete: true,
      source: "archive",
    });
    const failing: StoreFsPort = {
      ...real,
      setFilesWritable: async (d, w) => {
        if (w) throw new Error("chmod failed");
        return real.setFilesWritable(d, w);
      },
    };
    const store = makeStore(failing);
    const dst = path.join(root, "vault", "assetspaces", "owner", "repo");
    await expect(store.materialize(key(SHA_A), dst)).rejects.toThrow(
      /chmod failed/,
    );
    expect(fs.existsSync(dst)).toBe(false);
    expect(
      fs
        .readdirSync(path.dirname(store.treeDir(key(SHA_A))))
        .filter((n) => n.includes(".lease-")),
    ).toEqual([]);
  });

  it("L4 gc removes leases of gone processes and trees without a manifest, unless a live lease holds them", async () => {
    const store = makeStore(nodeFs(), { alive: (pid) => pid === 777 });
    await store.putFiles(key(SHA_A), [{ path: "x.md", content: enc("a") }], {
      treeId: "",
      complete: true,
      source: "archive",
    });
    const repoDir = path.dirname(store.treeDir(key(SHA_A)));
    fs.writeFileSync(path.join(repoDir, `${SHA_A}.lease-999`), "dead");
    fs.mkdirSync(path.join(repoDir, SHA_B));
    fs.mkdirSync(path.join(repoDir, SHA_C));
    fs.writeFileSync(path.join(repoDir, `${SHA_C}.lease-777`), "live");
    const report = await store.gc({ roots: [], keep: 5 });
    expect(report.leasesRemoved.map((p) => path.basename(p))).toEqual([
      `${SHA_A}.lease-999`,
    ]);
    expect(report.orphansRemoved.map((p) => path.basename(p))).toEqual([SHA_B]);
    expect(fs.existsSync(path.join(repoDir, SHA_C))).toBe(true);
    expect(await store.has(key(SHA_A))).toBe(true);
  });

  it("L5 a build does not replace a manifest-less tree another live process is committing", async () => {
    const store = makeStore(nodeFs(), { alive: (pid) => pid === 777 });
    const repoDir = path.dirname(store.treeDir(key(SHA_A)));
    fs.mkdirSync(path.join(repoDir, SHA_A), { recursive: true });
    fs.writeFileSync(path.join(repoDir, SHA_A, "x.md"), "theirs");
    fs.writeFileSync(path.join(repoDir, `${SHA_A}.lease-777`), "live");
    await expect(
      store.putFiles(key(SHA_A), [{ path: "x.md", content: enc("mine") }], {
        treeId: "",
        complete: true,
        source: "archive",
      }),
    ).rejects.toThrow(/being stored by another process/);
    expect(fs.readFileSync(path.join(repoDir, SHA_A, "x.md"), "utf8")).toBe(
      "theirs",
    );
  });

  it(`L6 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 two materialisations of one revision in one process hold separate leases: the end of one keeps the other's`, async () => {
    const real = nodeFs();
    const store0 = makeStore();
    for (const sha of [SHA_A, SHA_B]) {
      await store0.putFiles(key(sha), [{ path: "x.md", content: enc(sha) }], {
        treeId: "",
        complete: true,
        source: "archive",
      });
    }
    const dst1 = path.join(root, "vault1", "owner", "repo");
    const dst2 = path.join(root, "vault2", "owner", "repo");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let cloning!: () => void;
    const started = new Promise<void>((r) => (cloning = r));
    const holding: StoreFsPort = {
      ...real,
      cloneTree: async (a, b) => {
        if (b.startsWith(path.join(root, "vault1"))) {
          cloning();
          await held;
        }
        return real.cloneTree(a, b);
      },
    };
    const store = makeStore(holding, { alive: (pid) => pid === 4242 });
    const first = store.materialize(key(SHA_A), dst1);
    await started;
    await store.materialize(key(SHA_A), dst2);
    const repoDir = path.dirname(store.treeDir(key(SHA_A)));
    const leases = (): string[] =>
      fs.readdirSync(repoDir).filter((n) => n.startsWith(`${SHA_A}.lease-`));
    // the first materialisation is still cloning — its lease must still be down
    expect(leases()).toHaveLength(1);
    expect(leases()[0]).toMatch(new RegExp(`^${SHA_A}\\.lease-4242-[0-9a-f]+$`));
    const report = await store.gc({ roots: [], keep: 1 });
    expect(report.leased).toEqual([formatRevisionKey(key(SHA_A))]);
    expect(await store.has(key(SHA_A))).toBe(true);
    release();
    await first;
    expect(leases()).toEqual([]);
  });

  it(`L7 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 gc reads the holder of a lease in the unique form and in the earlier one`, async () => {
    const store = makeStore(nodeFs(), { alive: (pid) => pid === 777 });
    for (const sha of [SHA_A, SHA_B, SHA_C]) {
      await store.putFiles(key(sha), [{ path: "x.md", content: enc(sha) }], {
        treeId: "",
        complete: true,
        source: "archive",
      });
    }
    const repoDir = path.dirname(store.treeDir(key(SHA_A)));
    fs.writeFileSync(path.join(repoDir, `${SHA_A}.lease-777-0A_b-c3D`), "live");
    fs.writeFileSync(path.join(repoDir, `${SHA_B}.lease-777`), "live");
    fs.writeFileSync(path.join(repoDir, `${SHA_B}.lease-999-ffff0000`), "dead");
    const report = await store.gc({ roots: [], keep: 1 });
    expect(report.leased.sort()).toEqual(
      [formatRevisionKey(key(SHA_A)), formatRevisionKey(key(SHA_B))].sort(),
    );
    expect(report.leasesRemoved.map((p) => path.basename(p))).toEqual([
      `${SHA_B}.lease-999-ffff0000`,
    ]);
    expect(await store.has(key(SHA_A))).toBe(true);
    expect(await store.has(key(SHA_B))).toBe(true);
  });

  it("D1 putDirectory stores a folder as a revision unless the acceptor refuses it", async () => {
    const store = makeStore();
    const dir = path.join(root, "folder");
    fs.mkdirSync(path.join(dir, "ns"), { recursive: true });
    fs.writeFileSync(path.join(dir, "ns/a.md"), "# a\n");
    expect(
      await store.putDirectory(
        key(SHA_A),
        dir,
        { treeId: "", complete: false, source: "vault" },
        () => false,
      ),
    ).toBeNull();
    expect(await store.has(key(SHA_A))).toBe(false);
    const res = await store.putDirectory(
      key(SHA_A),
      dir,
      { treeId: "", complete: false, source: "vault" },
      (files) =>
        files.some((f) => f.path === "ns/a.md" && f.blobSha === blob("# a\n")),
    );
    expect(res?.created).toBe(true);
    expect(res?.manifest.complete).toBe(false);
    expect(fs.readFileSync(path.join(dir, "ns/a.md"), "utf8")).toBe("# a\n");
  });

  it("K2 a store needs a real process id", () => {
    expect(
      () =>
        new AssetSpaceStore({
          root,
          audience: "personal",
          fs: nodeFs(),
          sha1,
          pid: 0,
        }),
    ).toThrow(/invalid pid/);
  });

  it("K3 the plugin's snapshot folder name cannot be an audience @req:76106713-4c09-4b45-b16f-1551f766dce2", async () => {
    expect(
      () =>
        new AssetSpaceStore({
          root,
          audience: "snapshots",
          fs: nodeFs(),
          sha1,
          pid: 4242,
        }),
    ).toThrow(/reserved/);
    await expect(
      new StoreRegistry(root, nodeFs()).bind(path.join(root, "v"), "snapshots"),
    ).rejects.toThrow(/reserved/);
    expect(
      () =>
        new AssetSpaceStore({
          root,
          audience: "snapshots-old",
          fs: nodeFs(),
          sha1,
          pid: 4242,
        }),
    ).not.toThrow();
  });

  it("K1 parseRevisionKey round-trips and rejects a short sha or a traversal segment", () => {
    expect(parseRevisionKey(formatRevisionKey(key(SHA_A)))).toEqual(key(SHA_A));
    expect(parseRevisionKey("github.com/owner/repo@abc1234")).toBeNull();
    expect(parseRevisionKey(`github.com/../repo@${SHA_A}`)).toBeNull();
  });
});

describe(`StoreRegistry (req ${REQ})`, () => {
  it(`S8 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 binds a vault to one audience and refuses another`, async () => {
    const reg = new StoreRegistry(
      root,
      nodeFs(),
      () => new Date(Date.UTC(2026, 11, 15)),
      { pid: process.pid },
    );
    expect(await reg.audienceOf("/v1")).toBeNull();
    expect(await reg.bind("/v1", "work")).toBe("registered");
    expect(await reg.bind("/v1", "work")).toBe("already");
    await expect(reg.bind("/v1", "personal")).rejects.toBeInstanceOf(
      AudienceMismatchError,
    );
    await expect(reg.bind("/v2", "Bad Name")).rejects.toThrow(
      /invalid audience/,
    );
    expect(await reg.list()).toEqual([
      {
        vault: "/v1",
        audience: "work",
        registeredAt: "2026-12-15T00:00:00.000Z",
      },
    ]);
  });
});

/** Repository root of this worktree (tsx lives in its `node_modules`). */
const REPO_ROOT = path.resolve(__dirname, "../../../../../..");
const SRC = path.resolve(__dirname, "../../../../src/services/store");

/**
 * A worker process binding `n` vaults one after another through the real
 * registry; it starts when `<root>/go` appears, so two workers overlap.
 */
function writeBindWorker(dir: string): string {
  const file = path.join(dir, "bind-worker.ts");
  fs.writeFileSync(
    file,
    `const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const { randomBytes } = require("node:crypto");
const { StoreRegistry } = require(${JSON.stringify(path.join(SRC, "StoreRegistry"))});
const { createNodeStoreFs } = require(${JSON.stringify(path.join(SRC, "nodeStoreFs"))});
const [root, tag, n] = process.argv.slice(2);
const port = createNodeStoreFs({ fsp, path, execFile: () => Promise.resolve(), platform: process.platform, randomHex: () => randomBytes(4).toString("hex") });
const alive = (p: number): boolean => { try { process.kill(p, 0); return true; } catch { return false; } };
const reg = new StoreRegistry(root, port, undefined, { pid: process.pid, isProcessAlive: alive, pollMs: 2, lockWaitMs: 60000 });
(async () => {
  fs.writeFileSync(path.join(root, "ready-" + tag), "");
  while (!fs.existsSync(path.join(root, "go"))) await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < Number(n); i++) await reg.bind("/" + tag + "/" + i, "work");
})().catch((e) => { console.error(e); process.exit(1); });
`,
  );
  return file;
}

function runWorker(file: string, args: string[]): Promise<{ code: number | null; err: string }> {
  return new Promise((resolve) => {
    // Asynchronous: the test process keeps its event loop for the barrier.
    const child = spawn(
      process.execPath,
      [path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs"), file, ...args],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let err = "";
    child.stderr.on("data", (b: Buffer) => (err += b.toString()));
    child.on("close", (code) => resolve({ code, err }));
  });
}

const REQ_AUD = "f4d7a278-f087-47d7-9267-495698d19991";

describe(`StoreRegistry lock (req ${REQ})`, () => {
  jest.setTimeout(90_000);

  it(`SL1 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 two processes binding vaults at the same time keep every entry`, async () => {
    const reg = path.join(root, "store");
    fs.mkdirSync(reg, { recursive: true });
    const worker = writeBindWorker(root);
    const N = 25;
    const runs = [runWorker(worker, [reg, "a", String(N)]), runWorker(worker, [reg, "b", String(N)])];
    const t0 = Date.now();
    while (!(fs.existsSync(path.join(reg, "ready-a")) && fs.existsSync(path.join(reg, "ready-b")))) {
      if (Date.now() - t0 > 60_000) throw new Error("workers did not start");
      await new Promise((r) => setTimeout(r, 10));
    }
    fs.writeFileSync(path.join(reg, "go"), "");
    const done = await Promise.all(runs);
    expect(done.map((d) => [d.code, d.err])).toEqual([
      [0, ""],
      [0, ""],
    ]);
    const vaults = Object.keys(
      JSON.parse(fs.readFileSync(path.join(reg, "registry.json"), "utf8")).vaults,
    );
    expect(vaults).toHaveLength(2 * N);
    expect(fs.existsSync(path.join(reg, "registry.lock"))).toBe(false);
  });

  it(`SL2 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a lock left by a process that is gone is taken over; one held by a live process is waited for, then refused`, async () => {
    const lock = path.join(root, "registry.lock");
    const holder = (pid: number): string =>
      JSON.stringify({ pid, purpose: "bind /x", since: new Date().toISOString(), nonce: `${pid}-zz` });
    fs.writeFileSync(lock, holder(999));
    let now = 0;
    const reg = new StoreRegistry(root, nodeFs(), undefined, {
      pid: 4242,
      isProcessAlive: (p) => p === 777,
      lockWaitMs: 1000,
      pollMs: 1,
      clock: () => (now += 400),
    });
    expect(await reg.bind("/v1", "work")).toBe("registered");
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readdirSync(root).filter((n) => n.startsWith("registry.lock"))).toEqual([]);

    const live = holder(777);
    fs.writeFileSync(lock, live);
    await expect(reg.bind("/v2", "work")).rejects.toBeInstanceOf(
      StoreRegistryBusyError,
    );
    await expect(reg.bind("/v2", "work")).rejects.toThrow(/pid 777 \(bind \/x/);
    expect(fs.readFileSync(lock, "utf8")).toBe(live);
    expect(await reg.audienceOf("/v2")).toBeNull();
  });

  it(`SL3 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the lock is released only by its holder`, async () => {
    const lock = path.join(root, "registry.lock");
    const real = nodeFs();
    // while the change runs, another process takes the lock over
    const stealing: StoreFsPort = {
      ...real,
      writeTextAtomic: async (p, t) => {
        await real.writeTextAtomic(p, t);
        if (p.endsWith("registry.json")) fs.writeFileSync(lock, "someone else");
      },
    };
    const reg = new StoreRegistry(root, stealing, undefined, { pid: 4242 });
    expect(await reg.bind("/v1", "work")).toBe("registered");
    expect(fs.readFileSync(lock, "utf8")).toBe("someone else");
  });

  it(`SL3b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a registry without a process id takes no lock and changes nothing`, async () => {
    await new StoreRegistry(root, nodeFs(), undefined, { pid: 4242 }).bind("/v1", "work");
    const bare = new StoreRegistry(root, nodeFs());
    await expect(bare.bind("/v2", "work")).rejects.toThrow(/real process id/);
    expect(await bare.audienceOf("/v1")).toBe("work");
  });

  it(`SL4 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 unbind removes a vault's entry and keeps the others`, async () => {
    const reg = new StoreRegistry(root, nodeFs(), undefined, { pid: 4242 });
    await reg.bind("/v1", "work");
    await reg.bind("/v2", "personal");
    expect(await reg.unbind("/v1")).toBe("removed");
    expect(await reg.unbind("/v1")).toBe("absent");
    expect((await reg.list()).map((v) => v.vault)).toEqual(["/v2"]);
    expect(await reg.bind("/v1", "personal")).toBe("registered");
    expect(fs.existsSync(path.join(root, "registry.lock"))).toBe(false);
  });

  it(`SL5 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 createExclusive publishes a file whole and refuses one that exists`, async () => {
    const port = nodeFs();
    const p = path.join(root, "a", "b.lock");
    expect(await port.createExclusive(p, "one")).toBe(true);
    expect(await port.createExclusive(p, "two")).toBe(false);
    expect(fs.readFileSync(p, "utf8")).toBe("one");
    expect(fs.readdirSync(path.dirname(p))).toEqual(["b.lock"]);
  });
});

describe(`repository audiences (req ${REQ_AUD})`, () => {
  it(`RA1 @req:f4d7a278-f087-47d7-9267-495698d19991 a repository is declared for audiences, changed, listed and cleared`, async () => {
    const reg = new StoreRegistry(
      root,
      nodeFs(),
      () => new Date(Date.UTC(2026, 11, 24)),
      { pid: 4242 },
    );
    expect(await reg.repositoryAudiences("github.com", "acme", "exoas-work")).toBeNull();
    expect(await reg.declareRepository("github.com", "Acme", "exoas-work", ["work"])).toBe("declared");
    expect(await reg.declareRepository("github.com", "acme", "exoas-work", ["work"])).toBe("already");
    expect(await reg.repositoryAudiences("GitHub.com", "ACME", "exoas-work")).toEqual(["work"]);
    expect(
      await reg.declareRepository("github.com", "acme", "exoas-shared", ["work", "personal", "work"]),
    ).toBe("declared");
    expect(await reg.declareRepository("github.com", "acme", "exoas-shared", ["work"])).toBe("changed");
    await expect(reg.declareRepository("github.com", "acme", "x", [])).rejects.toThrow(/at least one/);
    await expect(reg.declareRepository("github.com", "acme", "x", ["Bad"])).rejects.toThrow(/invalid audience/);
    expect(await reg.listRepositories()).toEqual([
      { repository: "github.com/acme/exoas-shared", audiences: ["work"], declaredAt: "2026-12-24T00:00:00.000Z" },
      { repository: "github.com/acme/exoas-work", audiences: ["work"], declaredAt: "2026-12-24T00:00:00.000Z" },
    ]);
    expect(await reg.clearRepository("github.com", "acme", "exoas-shared")).toBe("cleared");
    expect(await reg.clearRepository("github.com", "acme", "exoas-shared")).toBe("absent");
    // the vault registry is a separate file and stays untouched
    expect(fs.existsSync(path.join(root, "registry.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "repository-audiences.json"))).toBe(true);
  });

  const unreadable = async (files: string[]): Promise<void> => {
    const reg = new StoreRegistry(root, nodeFs(), undefined, { pid: 4242 });
    const file = path.join(root, "repository-audiences.json");
    for (const bad of files) {
      fs.writeFileSync(file, bad);
      await expect(reg.repositoryAudiences("github.com", "a", "other")).rejects.toBeInstanceOf(
        RepositoryAudiencesUnreadableError,
      );
    }
  };
  const one = (k: string, audiences: unknown = ["work"]): string =>
    JSON.stringify({ version: 1, repositories: { [k]: { audiences, declaredAt: "x" } } });

  it(`RA2 @req:f4d7a278-f087-47d7-9267-495698d19991 a declarations file of an unknown shape refuses every lookup`, async () => {
    await unreadable([
      "{ not json",
      JSON.stringify({ version: 2, repositories: {} }),
      one("github.com/a/b", "work"),
      one("github.com/a/b", []),
    ]);
  });

  it(`RA2b @req:f4d7a278-f087-47d7-9267-495698d19991 a key no mount could match refuses the file`, async () => {
    await unreadable(
      [
        "acme/exoas-work",
        "github.com/acme/exoas-work.git",
        "github.com/acme/exoas-work/",
        "github.com/acme/exoas work",
        "gitlab.corp:443/g/r",
      ].map((k) => one(k)),
    );
  });

  it(`RA2c @req:f4d7a278-f087-47d7-9267-495698d19991 two entries of one repository refuse the file`, async () => {
    await unreadable([
      JSON.stringify({
        version: 1,
        repositories: {
          "github.com/a/b": { audiences: ["work"], declaredAt: "x" },
          "GitHub.com/A/b": { audiences: ["personal"], declaredAt: "x" },
        },
      }),
    ]);
  });

  it(`RA2d @req:f4d7a278-f087-47d7-9267-495698d19991 an audience in the file that is not an audience name refuses the file`, async () => {
    await unreadable([one("github.com/a/b", ["Work"]), one("github.com/a/b", ["work", "bad name"])]);
  });

  it(`RA3 @req:f4d7a278-f087-47d7-9267-495698d19991 the rule: an undeclared repository goes anywhere, a declared one only to one of its audiences`, () => {
    const repository = repositoryAudienceKey("github.com", "acme", "exoas-work");
    expect(repository).toBe("github.com/acme/exoas-work");
    expect(repositoryAudienceKey("GitLab.Corp:443", "g", "r")).toBe("gitlab.corp/g/r");
    expect(repositoryAudienceKey("gitlab.corp.", "g", "r")).toBe("gitlab.corp/g/r");
    expect(repositoryAudienceKey("gitlab.corp:8443", "g", "r")).toBe("gitlab.corp:8443/g/r");
    expect(() => checkRepositoryAudience({ repository, allowed: null, audience: "personal", vault: "/v" })).not.toThrow();
    expect(() => checkRepositoryAudience({ repository, allowed: null, audience: null, vault: "/v" })).not.toThrow();
    expect(() => checkRepositoryAudience({ repository, allowed: ["work"], audience: "work", vault: "/v" })).not.toThrow();
    expect(() => checkRepositoryAudience({ repository, allowed: ["work", "personal"], audience: "family", vault: "/v" })).toThrow(
      RepositoryAudienceError,
    );
    expect(() => checkRepositoryAudience({ repository, allowed: ["work"], audience: "personal", vault: "/v" })).toThrow(
      /registered with audience "personal" — refused/,
    );
    expect(() => checkRepositoryAudience({ repository, allowed: ["work"], audience: "personal" })).toThrow(
      /refused for the "personal" store/,
    );
    expect(() => repositoryAudienceKey("github.com", "..", "x")).toThrow();
  });

  it(`RA3b @req:f4d7a278-f087-47d7-9267-495698d19991 a vault outside the store has no audience for a declared repository and is told how to register`, () => {
    const repository = repositoryAudienceKey("github.com", "acme", "exoas-work");
    expect(() => checkRepositoryAudience({ repository, allowed: null, audience: null, vault: "/v" })).not.toThrow();
    expect(() => checkRepositoryAudience({ repository, allowed: ["work"], audience: null, vault: "/v" })).toThrow(
      /not registered in the device store.*store bind --vault \/v/,
    );
  });
});

describe(`StoreRegistry lock — stale, unreadable and contested locks (req ${REQ})`, () => {
  const lockPath = (): string => path.join(root, "registry.lock");
  const write = (text: string): void => fs.writeFileSync(lockPath(), text);
  const fast = (pid = 4242, alive: (p: number) => boolean = (p) => p === 777) => {
    let now = 0;
    return new StoreRegistry(root, nodeFs(), undefined, {
      pid,
      isProcessAlive: alive,
      lockWaitMs: 1000,
      pollMs: 1,
      clock: () => (now += 400),
    });
  };

  it(`SL6 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a lock that cannot be read — a dangling link, a foreign file — is waited for up to the bound, then refused with what to do`, async () => {
    fs.symlinkSync(path.join(root, "nowhere"), lockPath());
    await expect(fast().bind("/v1", "work")).rejects.toThrow(
      /registry lock .* cannot be read .* waited 1 s; if no exocortex-cli process is running, remove it by hand/,
    );
    fs.rmSync(lockPath());
    write("not a lock");
    await expect(fast().bind("/v1", "work")).rejects.toBeInstanceOf(StoreRegistryBusyError);
    expect(fs.readFileSync(lockPath(), "utf8")).toBe("not a lock");
    expect(fs.existsSync(path.join(root, "registry.json"))).toBe(false);
  });

  it(`SL7 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a lock older than ten minutes is taken over whatever its pid says`, async () => {
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    write(JSON.stringify({ pid: 777, purpose: "bind /x", since: old, nonce: "777-aa" }));
    expect(await fast().bind("/v1", "work")).toBe("registered");
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it(`SL7b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a lock naming this pid with a nonce this process does not hold is an earlier holder's and is taken over`, async () => {
    write(JSON.stringify({ pid: 4242, purpose: "bind /x", since: new Date().toISOString(), nonce: "4242-old" }));
    expect(await fast().bind("/v2", "work")).toBe("registered");
    expect(fs.existsSync(lockPath())).toBe(false);
    expect((await fast().list()).map((v) => v.vault)).toEqual(["/v2"]);
  });

  it(`SL8 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a takeover removes only the lock it judged — a lock another taker already put back stays`, async () => {
    const reg = fast() as unknown as {
      takeOver(lock: string, seen: string): Promise<boolean>;
    };
    const stale = JSON.stringify({ pid: 999, purpose: "bind /x", since: new Date().toISOString(), nonce: "999-a" });
    const fresh = JSON.stringify({ pid: 777, purpose: "bind /y", since: new Date().toISOString(), nonce: "777-b" });
    // another taker already replaced the stale lock: the new one stays
    write(fresh);
    expect(await reg.takeOver(lockPath(), stale)).toBe(false);
    expect(fs.readFileSync(lockPath(), "utf8")).toBe(fresh);
  });

  it(`SL8b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a takeover waits for a live taker's guard; the guard of a taker that is gone is cleared`, async () => {
    const reg = fast() as unknown as {
      takeOver(lock: string, seen: string): Promise<boolean>;
    };
    const stale = JSON.stringify({ pid: 999, purpose: "bind /x", since: new Date().toISOString(), nonce: "999-a" });
    // a live taker holds the guard: nothing is removed
    write(stale);
    const guard = `${lockPath()}.takeover`;
    fs.writeFileSync(guard, JSON.stringify({ pid: 777, purpose: "takeover", since: new Date().toISOString(), nonce: "777-g" }));
    expect(await reg.takeOver(lockPath(), stale)).toBe(false);
    expect(fs.readFileSync(lockPath(), "utf8")).toBe(stale);
    expect(fs.existsSync(guard)).toBe(true);
    // the guard of a taker that is gone is cleared; the next round removes the lock
    fs.writeFileSync(guard, JSON.stringify({ pid: 999, purpose: "takeover", since: new Date().toISOString(), nonce: "999-g" }));
    expect(await reg.takeOver(lockPath(), stale)).toBe(false);
    expect(fs.existsSync(guard)).toBe(false);
    expect(await reg.takeOver(lockPath(), stale)).toBe(true);
    expect(fs.existsSync(lockPath())).toBe(false);
    expect(fs.existsSync(guard)).toBe(false);
  });

  it(`SL9 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 three contenders over a stale lock keep every change`, async () => {
    for (let round = 0; round < 5; round++) {
      fs.rmSync(path.join(root, "registry.json"), { force: true });
      fs.rmSync(path.join(root, "repository-audiences.json"), { force: true });
      write(JSON.stringify({ pid: 999, purpose: "bind /x", since: new Date().toISOString(), nonce: "999-a" }));
      const alive = (p: number): boolean => p >= 1001 && p <= 1003;
      const regs = [1001, 1002, 1003].map(
        (pid) => new StoreRegistry(root, nodeFs(), undefined, { pid, isProcessAlive: alive, pollMs: 1, lockWaitMs: 30_000 }),
      );
      await Promise.all([
        regs[0].bind("/v1", "work"),
        regs[1].bind("/v2", "work"),
        regs[2].declareRepository("github.com", "o", "r", ["work"]),
      ]);
      expect((await regs[0].list()).map((v) => v.vault)).toEqual(["/v1", "/v2"]);
      expect(await regs[0].repositoryAudiences("github.com", "o", "r")).toEqual(["work"]);
      expect(fs.readdirSync(root).filter((n) => n.startsWith("registry.lock"))).toEqual([]);
    }
  });

  it(`SL10 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 declarations made at the same time by several registries keep every one`, async () => {
    // one registry (one holder) per change: the axis is the lock between
    // holders, not two changes of one holder (SL11)
    const pids = Array.from({ length: 24 }, (_, i) => 2001 + i);
    const alive = (p: number): boolean => p >= 2001 && p <= 2024;
    const regs = pids.map(
      (pid) => new StoreRegistry(root, nodeFs(), undefined, { pid, isProcessAlive: alive, pollMs: 1, lockWaitMs: 30_000 }),
    );
    await Promise.all(regs.map((reg, i) => reg.declareRepository("github.com", "acme", `r${i}`, ["work"])));
    expect((await regs[0].listRepositories()).map((r) => r.repository)).toHaveLength(24);
    await Promise.all(regs.slice(0, 3).map((reg, i) => reg.clearRepository("github.com", "acme", `r${i}`)));
    expect((await regs[0].listRepositories()).map((r) => r.repository)).toHaveLength(21);
  });

  it(`SL11 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a lock this process has just published is its own — a second change of the same process waits for it, never takes it over`, async () => {
    const base = nodeFs();
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    let held = false;
    const slow: StoreFsPort = {
      ...base,
      createExclusive: async (p, text) => {
        const ok = await base.createExclusive(p, text);
        if (ok && p.endsWith("registry.lock") && !held) {
          held = true;
          await barrier; // published, not yet returned
        }
        return ok;
      },
    };
    const reg = new StoreRegistry(root, slow, undefined, {
      pid: 5151,
      isProcessAlive: () => true,
      pollMs: 1,
      lockWaitMs: 30_000,
    });
    const first = reg.bind("/v1", "work");
    while (!held) await new Promise((r) => setTimeout(r, 1));
    let secondDone = false;
    const second = reg.bind("/v2", "work").then((r) => ((secondDone = true), r));
    await new Promise((r) => setTimeout(r, 300));
    // the second change is still waiting for the first one's lock
    expect(secondDone).toBe(false);
    release();
    expect(await first).toBe("registered");
    expect(await second).toBe("registered");
    expect(await reg.audienceOf("/v1")).toBe("work");
    expect(await reg.audienceOf("/v2")).toBe("work");
  });

  it(`SL12 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the wait for the lock is capped below the staleness limit`, async () => {
    expect(STORE_REGISTRY_LOCK_MAX_WAIT_MS).toBeLessThan(STORE_REGISTRY_LOCK_STALE_MS);
    let now = 0;
    const reg = new StoreRegistry(root, nodeFs(), undefined, {
      pid: 4242,
      isProcessAlive: (p) => p === 777,
      lockWaitMs: 60 * 60_000,
      pollMs: 1,
      clock: () => (now += 60_000),
    });
    write(JSON.stringify({ pid: 777, purpose: "bind /x", since: new Date().toISOString(), nonce: "777-a" }));
    const err = await reg.bind("/v1", "work").then(
      () => null,
      (e: unknown) => e as StoreRegistryBusyError,
    );
    expect(err).toBeInstanceOf(StoreRegistryBusyError);
    // refused at the cap, not after the hour asked for
    expect(now).toBeLessThanOrEqual(STORE_REGISTRY_LOCK_MAX_WAIT_MS + 120_000);
  });

  it(`SL12b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the lock is stamped when it is taken, not when its wait began`, async () => {
    write(JSON.stringify({ pid: 777, purpose: "bind /x", since: new Date().toISOString(), nonce: "777-a" }));
    let clockNow = 0;
    let shift = 0;
    const seen: string[] = [];
    const base = nodeFs();
    const lockFile = path.join(root, "registry.lock");
    const watching: StoreFsPort = {
      ...base,
      createExclusive: async (p, text) => {
        if (!p.endsWith("registry.lock")) return base.createExclusive(p, text);
        seen.push(text);
        const ok = await base.createExclusive(p, text);
        if (seen.length === 2) {
          // four minutes into the wait the holder goes away
          shift = 240_000;
          fs.rmSync(lockFile);
        }
        return ok;
      },
    };
    const later = new StoreRegistry(root, watching, () => new Date(Date.parse("2026-01-01T00:00:00Z") + shift), {
      pid: 4242,
      isProcessAlive: (p) => p === 777,
      pollMs: 1,
      lockWaitMs: 30_000,
      clock: () => (clockNow += 1),
    });
    expect(await later.bind("/v2", "work")).toBe("registered");
    const stamps = seen.map((t) => (JSON.parse(t) as { since: string }).since);
    expect(stamps[0]).toBe("2026-01-01T00:00:00.000Z");
    expect(stamps[stamps.length - 1]).toBe("2026-01-01T00:04:00.000Z");
  });

  it(`SL13 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a takeover guard that cannot be read — one still being written — is waited for, never removed`, async () => {
    write(JSON.stringify({ pid: 999, purpose: "bind /x", since: new Date().toISOString(), nonce: "999-a" }));
    const guard = `${lockPath()}.takeover`;
    fs.writeFileSync(guard, "");
    await expect(fast().bind("/v1", "work")).rejects.toBeInstanceOf(StoreRegistryBusyError);
    expect(fs.readFileSync(guard, "utf8")).toBe("");
    fs.rmSync(guard);
    expect(await fast().bind("/v1", "work")).toBe("registered");
  });

  it(`SL13b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the refusal names a takeover guard that stays, and what to do with it`, async () => {
    write(JSON.stringify({ pid: 999, purpose: "bind /x", since: new Date().toISOString(), nonce: "999-a" }));
    fs.writeFileSync(`${lockPath()}.takeover`, "");
    await expect(fast().bind("/v1", "work")).rejects.toThrow(
      /a takeover guard .*registry\.lock\.takeover stays — if no exocortex-cli process is running, remove it by hand too/,
    );
    // without a guard the refusal says nothing of it
    fs.rmSync(`${lockPath()}.takeover`);
    write(JSON.stringify({ pid: 777, purpose: "bind /x", since: new Date().toISOString(), nonce: "777-a" }));
    const err = await fast().bind("/v1", "work").then(() => null, (e: unknown) => e as Error);
    expect(err?.message).not.toContain("takeover guard");
  });

  it(`RA4 @req:f4d7a278-f087-47d7-9267-495698d19991 a declaration is cleared under the same key it is declared under — a .git suffix is refused on both sides`, async () => {
    const reg = fast();
    await expect(reg.declareRepository("github.com", "acme", "exoas-work.GIT", ["work"])).rejects.toThrow(/\.git suffix/);
    await expect(reg.clearRepository("github.com", "acme", "exoas-work.GIT")).rejects.toThrow(/\.git suffix/);
  });
});

// RFC daa1988f Ч2 AC7 (requirement 41822a31) — the files of a stored revision
// for a writer that is not this file system (the plugin's offline switch).
describe("AssetSpaceStore.readRevision / checkRevisionTree (req 41822a31)", () => {
  const META = { treeId: "t".repeat(40), complete: true, source: "archive" as const };
  const treeOf = (sha: string): string => path.join(root, "personal", "revs", "github.com", "owner", "repo", sha);
  const writable = (sha: string, rel: string): string => {
    const f = path.join(treeOf(sha), rel);
    fs.chmodSync(path.dirname(f), 0o755);
    fs.chmodSync(f, 0o644);
    return f;
  };

  it("SR1 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 reads every file of the manifest with its bytes and leaves no lease", async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, META);
    await store.checkRevisionTree(key(SHA_A));
    const read = await store.readRevision(key(SHA_A));
    expect(read.manifest.sha).toBe(SHA_A);
    expect(read.files.map((f) => [f.path, new TextDecoder().decode(f.content)])).toEqual([
      [".github/workflows/ci.yml", "on: push\n"],
      ["ns/a.md", "# a\n"],
      ["ns/b.md", "# b\n"],
    ]);
    const leftovers = fs.readdirSync(path.dirname(treeOf(SHA_A))).filter((n) => n.includes(".lease-"));
    expect(leftovers).toEqual([]);
  });

  it("SR2 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a file with the same size and other bytes refuses the read, not the shape check", async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, META);
    fs.writeFileSync(writable(SHA_A, "ns/a.md"), "# A\n");
    await store.checkRevisionTree(key(SHA_A));
    await expect(store.readRevision(key(SHA_A))).rejects.toThrow(/does not match its manifest \(file "ns\/a\.md" differs\)/);
  });

  it("SR3 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a link, an extra, a missing or a resized file refuses both", async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, META);
    const dir = treeOf(SHA_A);
    fs.chmodSync(dir, 0o755);
    fs.symlinkSync("/etc/hosts", path.join(dir, "link.md"));
    await expect(store.checkRevisionTree(key(SHA_A))).rejects.toThrow(/"link\.md" is not a regular file/);
    await expect(store.readRevision(key(SHA_A))).rejects.toThrow(/"link\.md" is not a regular file/);
    fs.unlinkSync(path.join(dir, "link.md"));
    fs.writeFileSync(path.join(dir, "extra.md"), "x");
    await expect(store.checkRevisionTree(key(SHA_A))).rejects.toThrow(/extra file "extra\.md"/);
    fs.unlinkSync(path.join(dir, "extra.md"));
    fs.writeFileSync(writable(SHA_A, "ns/b.md"), "# bb\n");
    await expect(store.checkRevisionTree(key(SHA_A))).rejects.toThrow(/file "ns\/b\.md" differs/);
    fs.unlinkSync(path.join(dir, "ns/b.md"));
    await expect(store.checkRevisionTree(key(SHA_A))).rejects.toThrow(/missing file "ns\/b\.md"/);
    await expect(store.readRevision(key(SHA_A))).rejects.toThrow(/missing file "ns\/b\.md"/);
  });

  it("SR5 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a name a removal ignores (.DS_Store) is not an extra file", async () => {
    const store = makeStore();
    await store.putFiles(key(SHA_A), FILES_A, META);
    const dir = treeOf(SHA_A);
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(path.join(dir, ".DS_Store"), "x");
    await expect(store.checkRevisionTree(key(SHA_A))).resolves.toBeUndefined();
    expect((await store.readRevision(key(SHA_A))).files.map((f) => f.path)).not.toContain(".DS_Store");
  });

  it("SR4 @req:41822a31-4539-461f-a1ae-7d4cd21c85f1 a revision the store does not hold is a miss", async () => {
    const store = makeStore();
    await expect(store.readRevision(key(SHA_B))).rejects.toThrow(/is not in the "personal" store/);
    await expect(store.checkRevisionTree(key(SHA_B))).rejects.toThrow(/is not in the "personal" store/);
  });
});
