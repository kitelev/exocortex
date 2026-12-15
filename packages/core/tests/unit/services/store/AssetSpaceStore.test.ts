/**
 * The device store of asset-space revisions (RFC daa1988f Ф1, req 842520ce),
 * exercised over the REAL Node port on temp directories — the clone, the
 * read-only bits and the rename are the behaviour under test, so no fake fs.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { AssetSpaceStore } from "../../../../src/services/store/AssetSpaceStore";
import {
  StoreRegistry,
  AudienceMismatchError,
} from "../../../../src/services/store/StoreRegistry";
import {
  createNodeStoreFs,
  type NodeFsPromisesLike,
} from "../../../../src/services/store/nodeStoreFs";
import {
  StoreMissError,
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
    fs.writeFileSync(f, "# tampered\n");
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
