/**
 * @jest-environment node
 *
 * req 76106713 (RFC daa1988f Ф1) — the plugin's desktop recovery copies of
 * asset spaces live in the device store as snapshots, verified before the
 * call returns, looked up by exact sha, restored newest-first; archives of an
 * earlier version still restore.
 *
 * Real Node fs over temp directories (store root, vault, legacy cache).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Platform } from "obsidian";

import { StoreSnapshotCacheLayer } from "../../src/infrastructure/adapters/StoreSnapshotCacheLayer";
import {
  CacheMissError,
  CacheWriteError,
  SwitchCacheLayer,
} from "../../src/infrastructure/adapters/SwitchCacheLayer";

const REQ = "76106713-4c09-4b45-b16f-1551f766dce2";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

let tmp: string;
let storeRoot: string;
let vault: string;
let folder: string;

function layer(
  opts: Partial<{ legacy: SwitchCacheLayer; platform: string }> = {},
): StoreSnapshotCacheLayer {
  return new StoreSnapshotCacheLayer({
    vaultRootPath: vault,
    storeRoot,
    ...(opts.legacy !== undefined ? { legacy: opts.legacy } : {}),
    ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
  });
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
}

function readTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else
        out[path.relative(root, p).split(path.sep).join("/")] = fs.readFileSync(
          p,
          "utf8",
        );
    }
  };
  walk(root);
  return out;
}

const FILES = {
  "ns/a.md": "# a\n",
  "ns/b.md": "# b — unpushed edit\n",
  ".github/x.yml": "on: push\n",
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exo-snap-"));
  storeRoot = path.join(tmp, "store");
  vault = path.join(tmp, "vault");
  folder = path.join(vault, "assetspaces", "owner", "repo");
  writeTree(folder, FILES);
  (Platform as { isMobile: boolean }).isMobile = false;
});
afterEach(() => {
  (Platform as { isMobile: boolean }).isMobile = false;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe(`StoreSnapshotCacheLayer (req ${REQ})`, () => {
  it(`C1 @req:76106713-4c09-4b45-b16f-1551f766dce2 a verified snapshot under <store>/snapshots/<vault id>/<uid>/<sha>/ precedes the sidecar`, async () => {
    const l = layer();
    const entry = await l.cache("as-1", folder, SHA_A);
    const dir = path.join(l.getCacheDir(), "as-1", SHA_A);
    expect(
      l.getCacheDir().startsWith(path.join(storeRoot, "snapshots") + path.sep),
    ).toBe(true);
    expect(readTree(dir)).toEqual(FILES);
    const sidecar = JSON.parse(fs.readFileSync(`${dir}.json`, "utf8"));
    expect(sidecar).toMatchObject({ version: 1, asUid: "as-1", sha: SHA_A });
    expect(sidecar.files.map((f: { path: string }) => f.path)).toEqual([
      ".github/x.yml",
      "ns/a.md",
      "ns/b.md",
    ]);
    expect(entry.sizeBytes).toBe(
      Object.values(FILES).reduce((s, c) => s + Buffer.byteLength(c), 0),
    );
    // the vault id keys the vault: another vault has its own snapshot dir
    const other = new StoreSnapshotCacheLayer({
      vaultRootPath: path.join(tmp, "other"),
      storeRoot,
    });
    expect(other.getCacheDir()).not.toBe(l.getCacheDir());
  });

  it(`C2 @req:76106713-4c09-4b45-b16f-1551f766dce2 a snapshot that does not match the folder fails the call and leaves no sidecar`, async () => {
    // a copy that silently drops a file (the clone tool misbehaves)
    const l = layer({ platform: "test" });
    const realCp = fs.promises.cp;
    const spy = jest
      .spyOn(fs.promises, "cp")
      .mockImplementation(async (src, dst, o) => {
        await realCp(src as string, dst as string, o);
        fs.rmSync(path.join(dst as string, "ns/b.md"));
      });
    try {
      await expect(l.cache("as-1", folder, SHA_A)).rejects.toBeInstanceOf(
        CacheWriteError,
      );
    } finally {
      spy.mockRestore();
    }
    expect(
      fs.existsSync(path.join(l.getCacheDir(), "as-1", `${SHA_A}.json`)),
    ).toBe(false);
    expect(fs.existsSync(path.join(l.getCacheDir(), "as-1", SHA_A))).toBe(
      false,
    );
    expect(await l.has("as-1")).toBe(false);
    // same length, other bytes: a size-only check would pass it
    const spy2 = jest
      .spyOn(fs.promises, "cp")
      .mockImplementation(async (src, dst, o) => {
        await realCp(src as string, dst as string, o);
        fs.writeFileSync(path.join(dst as string, "ns/a.md"), "# A\n");
      });
    try {
      await expect(l.cache("as-1", folder, SHA_A)).rejects.toThrow(
        /differs from the folder/,
      );
    } finally {
      spy2.mockRestore();
    }
    expect(await l.has("as-1")).toBe(false);
    // the source folder is untouched by a failed snapshot
    expect(readTree(folder)).toEqual(FILES);
  });

  it(`C3 @req:76106713-4c09-4b45-b16f-1551f766dce2 a lookup answers for one exact revision`, async () => {
    const l = layer();
    await l.cache("as-1", folder, SHA_A);
    expect(await l.has("as-1", SHA_A)).toBe(true);
    expect(await l.has("as-1", SHA_B)).toBe(false);
    expect(await l.has("as-1")).toBe(true);
    expect(await l.has("as-2")).toBe(false);
  });

  it(`C4 @req:76106713-4c09-4b45-b16f-1551f766dce2 restore places the newest snapshot: equal files, writable, no links, independent of the store`, async () => {
    const l = layer();
    // the newer snapshot carries the lexically SMALLER sha: "newest" is by time
    await l.cache("as-1", folder, SHA_B);
    await new Promise((r) => setTimeout(r, 5));
    fs.writeFileSync(path.join(folder, "ns/a.md"), "# a, newer\n");
    await l.cache("as-1", folder, SHA_A);
    fs.rmSync(folder, { recursive: true, force: true });
    expect(await l.restore("as-1", folder)).toEqual({ sha: SHA_A });
    expect(readTree(folder)).toEqual({ ...FILES, "ns/a.md": "# a, newer\n" });
    const f = path.join(folder, "ns/b.md");
    expect(fs.lstatSync(f).isSymbolicLink()).toBe(false);
    expect(fs.statSync(f).mode & 0o200).toBe(0o200);
    fs.appendFileSync(f, "edited after restore\n");
    expect(
      fs.readFileSync(
        path.join(l.getCacheDir(), "as-1", SHA_A, "ns/b.md"),
        "utf8",
      ),
    ).toBe(FILES["ns/b.md"]);
  });

  it(`C9 @req:76106713-4c09-4b45-b16f-1551f766dce2 an asset space uid or sha that would leave the snapshot folder is refused; a sidecar naming one is ignored`, async () => {
    const l = layer();
    for (const [uid, sha] of [
      ["../x", SHA_A],
      ["as-1", "a/b"],
      ["..", SHA_A],
      ["as-1", ".."],
    ]) {
      await expect(l.cache(uid, folder, sha)).rejects.toBeInstanceOf(
        CacheWriteError,
      );
    }
    expect(
      fs.existsSync(l.getCacheDir()) ? fs.readdirSync(l.getCacheDir()) : [],
    ).toEqual([]);
    expect(readTree(folder)).toEqual(FILES);
    // a planted sidecar whose sha points outside the asset space folder
    await l.cache("as-1", folder, SHA_A);
    fs.writeFileSync(
      path.join(l.getCacheDir(), "as-1", "...json"),
      JSON.stringify({
        version: 1,
        asUid: "as-1",
        sha: "..",
        cachedAt: "2999-01-01T00:00:00Z",
        sizeBytes: 0,
        files: [],
      }),
    );
    fs.rmSync(folder, { recursive: true, force: true });
    expect(await l.restore("as-1", folder)).toEqual({ sha: SHA_A });
    // the planted sidecar is not a snapshot at all
    expect(await l.has("as-1", "..")).toBe(false);
    expect((await l.listEntries()).map((e) => e.sha)).toEqual([SHA_A]);
  });

  it(`C10 @req:76106713-4c09-4b45-b16f-1551f766dce2 restore writes over a non-empty folder, and refuses a target that is a file or a link`, async () => {
    const l = layer();
    await l.cache("as-1", folder, SHA_A);
    // a rollback after a partial removal: some files are still there
    fs.rmSync(path.join(folder, "ns/a.md"));
    fs.writeFileSync(path.join(folder, "ns/b.md"), "half-written");
    expect(await l.restore("as-1", folder)).toEqual({ sha: SHA_A });
    expect(readTree(folder)).toEqual(FILES);
    const fileTarget = path.join(tmp, "a-file");
    fs.writeFileSync(fileTarget, "keep me");
    await expect(l.restore("as-1", fileTarget)).rejects.toBeInstanceOf(
      CacheWriteError,
    );
    expect(fs.readFileSync(fileTarget, "utf8")).toBe("keep me");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    const linkTarget = path.join(tmp, "a-link");
    fs.symlinkSync(outside, linkTarget);
    await expect(l.restore("as-1", linkTarget)).rejects.toBeInstanceOf(
      CacheWriteError,
    );
    expect(fs.readdirSync(outside)).toEqual([]);
    // a damaged snapshot written over a non-empty folder is caught file by file
    fs.writeFileSync(path.join(l.getCacheDir(), "as-1", SHA_A, "ns/a.md"), "x");
    fs.rmSync(path.join(folder, "ns/a.md"));
    await expect(l.restore("as-1", folder)).rejects.toBeInstanceOf(
      CacheMissError,
    );
  });

  it(`C11 @req:76106713-4c09-4b45-b16f-1551f766dce2 a damaged newest snapshot falls back to the older one, then to an archive of an earlier version`, async () => {
    const legacy = new SwitchCacheLayer({
      cacheDir: path.join(tmp, "legacy-cache"),
    });
    await legacy.cache("as-1", folder, "c".repeat(40));
    const l = layer({ legacy });
    await l.cache("as-1", folder, SHA_A);
    await new Promise((r) => setTimeout(r, 5));
    await l.cache("as-1", folder, SHA_B);
    // the newest snapshot lost a file
    fs.rmSync(path.join(l.getCacheDir(), "as-1", SHA_B, "ns/a.md"));
    fs.rmSync(folder, { recursive: true, force: true });
    expect(await l.restore("as-1", folder)).toEqual({ sha: SHA_A });
    expect(readTree(folder)).toEqual(FILES);
    // both snapshots damaged: the archive of the earlier version restores
    fs.rmSync(path.join(l.getCacheDir(), "as-1", SHA_A, "ns/b.md"));
    fs.rmSync(folder, { recursive: true, force: true });
    expect(await l.restore("as-1", folder)).toEqual({ sha: "c".repeat(40) });
    expect(readTree(folder)).toEqual(FILES);
  });

  it(`C12 @req:76106713-4c09-4b45-b16f-1551f766dce2 only the newest snapshots of an asset space are kept`, async () => {
    const l = layer();
    const shas = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
    for (const sha of shas) {
      await l.cache("as-1", folder, sha);
      await new Promise((r) => setTimeout(r, 5));
    }
    await l.cache("as-2", folder, SHA_A);
    expect(await l.has("as-1", shas[0])).toBe(false);
    expect(fs.existsSync(path.join(l.getCacheDir(), "as-1", shas[0]))).toBe(
      false,
    );
    expect(await l.has("as-1", shas[1])).toBe(true);
    expect(await l.has("as-1", shas[2])).toBe(true);
    expect(await l.has("as-2", SHA_A)).toBe(true);
  });

  it(`C5 @req:76106713-4c09-4b45-b16f-1551f766dce2 a copy taken before the upgrade still restores; nothing at all is a miss`, async () => {
    const legacyDir = path.join(tmp, "legacy-cache");
    const legacy = new SwitchCacheLayer({ cacheDir: legacyDir });
    await legacy.cache("as-1", folder, SHA_A);
    fs.rmSync(folder, { recursive: true, force: true });
    const l = layer({ legacy });
    expect(await l.restore("as-1", folder)).toEqual({ sha: SHA_A });
    expect(readTree(folder)).toEqual(FILES);
    await expect(
      layer().restore("as-9", path.join(tmp, "x")),
    ).rejects.toBeInstanceOf(CacheMissError);
  });

  it(`C6 @req:76106713-4c09-4b45-b16f-1551f766dce2 statistics count this vault's snapshots and clearing removes them`, async () => {
    const legacy = new SwitchCacheLayer({
      cacheDir: path.join(tmp, "legacy-cache"),
    });
    const l = layer({ legacy });
    await l.cache("as-1", folder, SHA_A);
    await l.cache("as-2", folder, SHA_B);
    const size = Object.values(FILES).reduce(
      (s, c) => s + Buffer.byteLength(c),
      0,
    );
    const stats = l.getCacheStats();
    expect(stats.count).toBe(2);
    expect(stats.totalSize).toBe(2 * size);
    expect(stats.oldestEntry).not.toBeNull();
    expect((await l.listEntries()).map((e) => e.asUid).sort()).toEqual([
      "as-1",
      "as-2",
    ]);
    expect(await l.clear()).toEqual({ entriesRemoved: 2 });
    expect(fs.existsSync(l.getCacheDir())).toBe(false);
    expect(l.getCacheStats()).toEqual({
      count: 0,
      totalSize: 0,
      oldestEntry: null,
    });
  });

  it(`C7 @req:76106713-4c09-4b45-b16f-1551f766dce2 the mobile app takes and reads no snapshot; statistics read zero`, async () => {
    const l = layer();
    await l.cache("as-1", folder, SHA_A);
    (Platform as { isMobile: boolean }).isMobile = true;
    expect(l.getCacheStats()).toEqual({
      count: 0,
      totalSize: 0,
      oldestEntry: null,
    });
    await expect(l.cache("as-1", folder, SHA_B)).rejects.toThrow(
      /desktop only/,
    );
    await expect(l.has("as-1")).rejects.toThrow(/desktop only/);
    await expect(l.restore("as-1", folder)).rejects.toThrow(/desktop only/);
  });

  it(`C8 @req:76106713-4c09-4b45-b16f-1551f766dce2 a folder holding a symbolic link is not snapshotted, nor is a linked folder`, async () => {
    const l = layer();
    fs.symlinkSync("/etc", path.join(folder, "ns", "link"));
    await expect(l.cache("as-1", folder, SHA_A)).rejects.toThrow(
      /not a regular file or directory/,
    );
    fs.rmSync(path.join(folder, "ns", "link"));
    const alias = path.join(tmp, "alias");
    fs.symlinkSync(folder, alias);
    await expect(l.cache("as-1", alias, SHA_A)).rejects.toThrow(
      /not a directory/,
    );
    expect(await l.has("as-1")).toBe(false);
  });
});
