/**
 * @jest-environment node
 *
 * Unit tests for `exocortex exosync <sync|pull|push>` (EKA M3.7 PA-exosync,
 * RFC 4e4dc453 Phase B CLI parity).
 *
 * Two layers:
 *  1. The NEW node:fs ports the command introduces — writable
 *     `nodeLocalFilesPort`, writable `nodeWatermarkFileIO`,
 *     `nodeMaterializationCheck` — exercised directly against a real temp
 *     dir (this is the genuinely-new code; the engine itself is exhaustively
 *     tested in the exocortex package).
 *  2. `runExosyncSync` wiring end-to-end against the production-shape
 *     `FakeGitHubRepo` (real git blob SHAs, force:false 422 semantics) — a
 *     bootstrap `sync` then a `pull` that must materialise a remote-added
 *     file on disk THROUGH the real writable port, proving port → engine →
 *     disk composition + direction plumbing + exit codes.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, utimesSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { FakeGitHubRepo, mdAsset } from "../../../../core/tests/unit/services/sync/fakeGitHub";
import {
  nodeLocalFilesPort,
  nodeWatermarkFileIO,
  nodeMaterializationCheck,
  nodeLocalBaseShaProvider,
  runExosyncSync,
  uniqueTempPath,
  vaultFileTempPath,
  writeViaUniqueTemp,
  STALE_STORE_TEMP_MAX_AGE_MS,
  LIVE_WRITER_TEMP_MAX_AGE_MS,
  type ExosyncSyncOptions,
} from "../../../src/commands/exosync-sync";
import { isSyncablePath, isFileSpaceSyncablePath, type SyncRepoSpec } from "@kitelev/exocortex-core";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  REPO_LOCAL_GIT_ENV,
  repoIsolatedGitEnv,
} from "../../../src/utils/repoIsolatedGitEnv";

const ASSET_SPACE_CLASS_UID = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const OWNER = "test-owner";
const REPO = "test-repo";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const FILE_A = "assets/a.md";
const FILE_B = "assets/b.md";
const FAKE_PAT = "ghp_" + "C".repeat(36);

function mkTmp(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

describe("nodeLocalFilesPort (writable)", () => {
  let root: string;
  beforeEach(() => {
    root = mkTmp("exosync-port-");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("writes a file atomically, creating parent directories", async () => {
    const port = nodeLocalFilesPort(root);
    await port.write("nested/deep/x.md", "hello");
    expect(readFileSync(path.join(root, "nested/deep/x.md"), "utf-8")).toBe("hello");
    expect(await port.read("nested/deep/x.md")).toBe("hello");
    // No temp leftover — of any name (each write has its own temp, 0920c2a5).
    expect(readdirSync(path.join(root, "nested/deep")).sort()).toEqual(["x.md"]);
  });

  it("lists repo-relative forward-slash paths and skips .git", async () => {
    const port = nodeLocalFilesPort(root);
    await port.write("a/b.md", "1");
    await port.write("c.md", "2");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, ".git", "HEAD"), "ref: x");
    const listed = (await port.list()).sort();
    expect(listed).toEqual(["a/b.md", "c.md"]);
  });

  it("delete is a no-op when the path does not exist", async () => {
    const port = nodeLocalFilesPort(root);
    await expect(port.delete("ghost.md")).resolves.toBeUndefined();
    await port.write("real.md", "x");
    await port.delete("real.md");
    expect(existsSync(path.join(root, "real.md"))).toBe(false);
  });

  it("T6 two writers of one vault file both succeed and leave one complete file (0920c2a5)", async () => {
    const a = nodeLocalFilesPort(root);
    const b = nodeLocalFilesPort(root);
    const textA = "A".repeat(1 << 20);
    const bytesB = new Uint8Array(1 << 20).fill(66);
    const rejected: string[] = [];
    for (let round = 0; round < 5; round++) {
      const settled = await Promise.allSettled([a.write("n/x.md", textA), b.writeBinary!("n/x.md", bytesB)]);
      for (const r of settled) {
        if (r.status === "rejected") rejected.push(String((r.reason as Error).message));
      }
      const onDisk = readFileSync(path.join(root, "n/x.md"), "utf-8");
      expect(onDisk === textA || onDisk === "B".repeat(1 << 20)).toBe(true);
    }
    expect(rejected).toEqual([]);
    expect(readdirSync(path.join(root, "n"))).toEqual(["x.md"]);
  });

  it("T8 a vault file with a long name (240 and the 255-character limit) is written (0920c2a5, review of PR #4722)", async () => {
    const port = nodeLocalFilesPort(root);
    for (const len of [240, 255]) {
      const name = `${"n".repeat(len - 3)}.md`;
      expect(name.length).toBe(len);
      await port.write(`long/${name}`, `len ${len}`);
      expect(readFileSync(path.join(root, "long", name), "utf-8")).toBe(`len ${len}`);
    }
    expect(readdirSync(path.join(root, "long")).length).toBe(2);
  });

  it("round-trips binary content through writeBinary/readBinary", async () => {
    const port = nodeLocalFilesPort(root);
    const bytes = new Uint8Array([0, 1, 2, 255, 254]);
    await port.writeBinary!("blob.bin", bytes);
    expect([...(await port.readBinary!("blob.bin"))]).toEqual([...bytes]);
  });
});

describe("nodeWatermarkFileIO", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkTmp("exosync-wm-");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns null when the watermark file is absent", async () => {
    const io = nodeWatermarkFileIO(path.join(dir, "sub", "wm.json"));
    expect(await io.read()).toBeNull();
  });

  it("writes atomically (creating parents) and round-trips", async () => {
    const file = path.join(dir, "plugins", "exocortex", "wm.json");
    const io = nodeWatermarkFileIO(file);
    await io.writeAtomic('{"version":1}');
    expect(await io.read()).toBe('{"version":1}');
    // No temp leftover — of any name (each write has its own temp, 0920c2a5).
    expect(readdirSync(path.dirname(file))).toEqual(["wm.json"]);
  });

  // ── Bug 0920c2a5 — two writers of ONE store file ─────────────────────────
  // Two exosync processes on one vault save the same device-local stores.
  // With one fixed `<file>.local.tmp` they wrote into each other's temp: one
  // rename moved the other's half-written file into place, the other rename
  // failed ENOENT and that repo's sync ended `error` before its push.

  it("T1 two writers of one store file both succeed and leave one complete file (0920c2a5)", async () => {
    const file = path.join(dir, "plugins", "exocortex", "exosync-watermarks.local.json");
    const a = nodeWatermarkFileIO(file);
    const b = nodeWatermarkFileIO(file);
    const payloadA = JSON.stringify({ version: 1, by: "A", pad: "a".repeat(1 << 20) });
    const payloadB = JSON.stringify({ version: 1, by: "B", pad: "b".repeat(1 << 20) });
    const rejected: string[] = [];
    for (let round = 0; round < 5; round++) {
      const settled = await Promise.allSettled([a.writeAtomic(payloadA), b.writeAtomic(payloadB)]);
      for (const r of settled) {
        if (r.status === "rejected") rejected.push(String((r.reason as Error).message));
      }
      const onDisk = await a.read();
      expect(onDisk === payloadA || onDisk === payloadB).toBe(true);
    }
    expect(rejected).toEqual([]);
    expect(readdirSync(path.dirname(file))).toEqual(["exosync-watermarks.local.json"]);
  });

  it("T2 a write never touches another writer's in-flight temp (0920c2a5)", async () => {
    const file = path.join(dir, "exosync-localmanifest.local.json");
    // The plugin's (and the pre-fix CLI's) temp name, mid-write: fresh mtime.
    const foreign = `${file}.local.tmp`;
    writeFileSync(foreign, '{"half":');
    await nodeWatermarkFileIO(file).writeAtomic('{"version":1}');
    expect(readFileSync(file, "utf-8")).toBe('{"version":1}');
    expect(readFileSync(foreign, "utf-8")).toBe('{"half":');
  });

  it("T3 a failed rename removes its own temp and rejects (0920c2a5)", async () => {
    const file = path.join(dir, "store.local.json");
    // A non-empty directory at the target path: rename onto it fails.
    mkdirSync(path.join(file, "occupied"), { recursive: true });
    await expect(nodeWatermarkFileIO(file).writeAtomic("{}")).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(["store.local.json"]);
  });

  it("T3b a failed WRITE removes its partial temp and rejects (0920c2a5)", async () => {
    const target = path.join(dir, "store.local.json");
    await expect(
      writeViaUniqueTemp(target, async (tmp) => {
        writeFileSync(tmp, "partial");
        throw new Error("ENOSPC: no space left on device");
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("T4 orphaned temps of the store older than the cut-off are swept; fresh and foreign ones stay (0920c2a5)", async () => {
    const file = path.join(dir, "exosync-watermarks.local.json");
    const old = new Date(Date.now() - STALE_STORE_TEMP_MAX_AGE_MS - 60_000);
    const orphan = `${file}.111-dead.local.tmp`;
    const legacyOrphan = `${file}.local.tmp`;
    const fresh = `${file}.222-live.local.tmp`;
    const otherStore = path.join(dir, "exosync-outbox.local.json.333-dead.local.tmp");
    const notTemp = `${file}.bak`;
    for (const f of [orphan, legacyOrphan, fresh, otherStore, notTemp]) writeFileSync(f, "x");
    for (const f of [orphan, legacyOrphan, otherStore, notTemp]) utimesSync(f, old, old);
    await nodeWatermarkFileIO(file).writeAtomic("{}");
    expect(readdirSync(dir).sort()).toEqual(
      [
        "exosync-outbox.local.json.333-dead.local.tmp",
        "exosync-watermarks.local.json",
        "exosync-watermarks.local.json.222-live.local.tmp",
        "exosync-watermarks.local.json.bak",
      ].sort(),
    );
  });

  it("T4b an old store temp whose writer is alive stays; an old one of a dead writer is swept (0920c2a5)", async () => {
    const file = path.join(dir, "exosync-watermarks.local.json");
    const old = new Date(Date.now() - STALE_STORE_TEMP_MAX_AGE_MS - 60_000);
    // A machine that slept mid-write: the live writer's temp looks old.
    const live = `${file}.${process.pid}-0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9.local.tmp`;
    // A writer that is gone: a child that already exited.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(deadPid).toBeGreaterThan(0); // 0 = spawn failed, not "an exited writer"
    const dead = `${file}.${deadPid}-1c2d3e4f-5061-4728-93a4-b5c6d7e8f9a0.local.tmp`;
    // pid 1 exists and is not ours (EPERM for a non-root caller): alive.
    const foreignLive = `${file}.1-2d3e4f50-6172-4839-a4b5-c6d7e8f9a0b1.local.tmp`;
    // pid 0 is the process group (kill(0, 0) succeeds), never a writer.
    const groupPid = `${file}.0-3e4f5061-7283-49a4-b5c6-d7e8f9a0b1c2.local.tmp`;
    for (const f of [live, dead, foreignLive, groupPid]) {
      writeFileSync(f, "x");
      utimesSync(f, old, old);
    }
    await nodeWatermarkFileIO(file).writeAtomic("{}");
    expect(readdirSync(dir).sort()).toEqual(
      ["exosync-watermarks.local.json", path.basename(live), path.basename(foreignLive)].sort(),
    );
  });

  it("T4c a live writer's temp is kept up to the ceiling and swept past it (0920c2a5, review r2)", async () => {
    const file = path.join(dir, "exosync-watermarks.local.json");
    // pids get reused: a "live" pid must not keep a leftover forever.
    const hour = 60 * 60 * 1000;
    const under = `${file}.${process.pid}-4f506172-8394-4ab5-86d7-e8f9a0b1c2d3.local.tmp`;
    const over = `${file}.${process.pid}-50617283-94a5-4bc6-97e8-f9a0b1c2d3e4.local.tmp`;
    writeFileSync(under, "x");
    writeFileSync(over, "x");
    const underAt = new Date(Date.now() - LIVE_WRITER_TEMP_MAX_AGE_MS + hour);
    const overAt = new Date(Date.now() - LIVE_WRITER_TEMP_MAX_AGE_MS - hour);
    utimesSync(under, underAt, underAt);
    utimesSync(over, overAt, overAt);
    await nodeWatermarkFileIO(file).writeAtomic("{}");
    expect(readdirSync(dir).sort()).toEqual(
      ["exosync-watermarks.local.json", path.basename(under)].sort(),
    );
  });

  it("T5 the temp name keeps the `.local.` infix, so isSyncablePath refuses a leftover (0920c2a5)", () => {
    const a = uniqueTempPath("assets/x.md");
    const b = uniqueTempPath("assets/x.md");
    expect(a).not.toBe(b);
    expect(a.startsWith("assets/x.md.")).toBe(true);
    expect(a.endsWith(".local.tmp")).toBe(true);
    expect(isSyncablePath(a)).toBe(false);
    expect(isFileSpaceSyncablePath(a)).toBe(false);
    // Vault-file temps: next to the target, the same name length whatever
    // the target's name (review of PR #4722 — ENAMETOOLONG).
    const short = vaultFileTempPath("assets/x.md");
    const long = vaultFileTempPath(`assets/${"n".repeat(250)}.md`);
    expect(path.dirname(short)).toBe("assets");
    expect(path.basename(short).length).toBe(path.basename(long).length);
    expect(short).not.toBe(vaultFileTempPath("assets/x.md"));
    expect(isSyncablePath(short)).toBe(false);
    expect(isFileSpaceSyncablePath(short)).toBe(false);
  });
});

describe("nodeMaterializationCheck", () => {
  let vault: string;
  beforeEach(() => {
    vault = mkTmp("exosync-mat-");
  });
  afterEach(() => rmSync(vault, { recursive: true, force: true }));

  const spec = (localPath: string, kind?: "asset" | "file"): SyncRepoSpec => ({
    owner: OWNER,
    repo: REPO,
    branch: "main",
    repoKey: `${OWNER}/${REPO}#main`,
    localPath,
    ...(kind === "file" ? { spaceKind: kind } : {}),
  });

  it("flags a missing mount folder as not materialized", async () => {
    const check = nodeMaterializationCheck(vault);
    const r = await check.check(spec("assetspaces/x/y"));
    expect(r.fullyMaterialized).toBe(false);
    expect(r.reason).toMatch(/does not exist/);
  });

  it("flags an empty non-file mount folder as not materialized", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT));
    expect(r.fullyMaterialized).toBe(false);
    expect(r.reason).toMatch(/empty/);
  });

  it("accepts a non-empty mount folder", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    writeFileSync(path.join(vault, MOUNT, "a.md"), "x");
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT));
    expect(r.fullyMaterialized).toBe(true);
  });

  it("accepts an empty FileSpace folder (legitimate first-sync state)", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT, "file"));
    expect(r.fullyMaterialized).toBe(true);
  });

  // RFC daa1988f Ч2 (review r1 of the plugin PR-2, decision A) — an unchecked
  // copy of the repository under `.exocortex/removing/` refuses its sync: the
  // folder on the mount path may be a new one.
  it("PV1 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 refuses a repository with a pending copy under .exocortex/removing/", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    writeFileSync(path.join(vault, MOUNT, "new.md"), "x");
    mkdirSync(path.join(vault, ".exocortex/removing", OWNER, `${REPO}.pending-2147483647-5`), { recursive: true });
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT));
    expect(r.fullyMaterialized).toBe(false);
    expect(r.reason).toBe(
      `an interrupted removal left .exocortex/removing/${OWNER}/${REPO}.pending-2147483647-5 unchecked — move it back or delete it by hand first`,
    );
  });

  it("PV2 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 a checked copy or another repository's pending copy does not refuse it", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    writeFileSync(path.join(vault, MOUNT, "a.md"), "x");
    mkdirSync(path.join(vault, ".exocortex/removing", OWNER, `${REPO}.checked-2147483647-5`), { recursive: true });
    mkdirSync(path.join(vault, ".exocortex/removing", OWNER, `${REPO}x.pending-2147483647-5`), { recursive: true });
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT));
    expect(r.fullyMaterialized).toBe(true);
  });

  it("PV3 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 refuses a repository whose download by the Obsidian plugin has not finished", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    writeFileSync(path.join(vault, MOUNT, "half.md"), "x");
    mkdirSync(path.join(vault, ".exocortex/plugin-mounts", OWNER), { recursive: true });
    writeFileSync(path.join(vault, ".exocortex/plugin-mounts", OWNER, `${REPO}.json`), "");
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT));
    expect(r.fullyMaterialized).toBe(false);
    expect(r.reason).toBe(
      `a download of ${OWNER}/${REPO} by the Obsidian plugin has not finished (.exocortex/plugin-mounts/${OWNER}/${REPO}.json) — open the vault in Obsidian to settle it, or move ${MOUNT} away and delete the marker by hand`,
    );
  });

  it("PV4 @req:9000c1d8-9d32-47e3-848e-55f1c2cff8c1 another repository's plugin download marker does not refuse it", async () => {
    mkdirSync(path.join(vault, MOUNT), { recursive: true });
    writeFileSync(path.join(vault, MOUNT, "a.md"), "x");
    mkdirSync(path.join(vault, ".exocortex/plugin-mounts", OWNER), { recursive: true });
    writeFileSync(path.join(vault, ".exocortex/plugin-mounts", OWNER, `${REPO}x.json`), "{}");
    const r = await nodeMaterializationCheck(vault).check(spec(MOUNT));
    expect(r.fullyMaterialized).toBe(true);
  });
});

/** Build a temp vault with one materialized AssetSpace declaration + mount. */
function makeVault(mountFiles: Record<string, string>): {
  vault: string;
  cleanup: () => void;
} {
  const vault = mkTmp("exosync-sync-test-");
  writeFileSync(
    path.join(vault, "space-decl.md"),
    `---\nexo__Asset_uid: decl-uid\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${REPO}\n---\n\nDeclaration\n`,
  );
  for (const [rel, content] of Object.entries(mountFiles)) {
    const full = path.join(vault, MOUNT, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { vault, cleanup: () => rmSync(vault, { recursive: true, force: true }) };
}

describe("runExosyncSync — wiring", () => {
  it("K9 @req:e312155b-b14b-4a3b-9320-ccdc4dfe65fd --json on an empty vault: stdout empty, 'Nothing to sync' on stderr (ticket 0b24c5d1)", async () => {
    const vault = mkTmp("exosync-empty-json-");
    const lines: string[] = [];
    const errLines: string[] = [];
    try {
      const code = await runExosyncSync(
        "sync",
        { vault, token: FAKE_PAT, json: true },
        { out: (l) => lines.push(l), err: (l) => errLines.push(l), env: {} },
      );
      expect(code).toBe(2);
      expect(lines).toEqual([]);
      expect(errLines.join("\n")).toMatch(/Nothing to sync/);
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  });

  it("returns 2 (vacuous) when no materialized AssetSpaces are present", async () => {
    const vault = mkTmp("exosync-empty-");
    const lines: string[] = [];
    try {
      const code = await runExosyncSync(
        "sync",
        { vault, token: FAKE_PAT },
        { out: (l) => lines.push(l), env: {} },
      );
      expect(code).toBe(2);
      expect(lines.join("\n")).toMatch(/Nothing to sync/);
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  });

  it("throws when no token is available", async () => {
    const fx = makeVault({ [FILE_A]: mdAsset("u1") });
    try {
      await expect(
        runExosyncSync("sync", { vault: fx.vault }, { env: {} }),
      ).rejects.toThrow(/GitHub token is required/);
    } finally {
      fx.cleanup();
    }
  });

  // #4225 — a push-only run defers an incoming change under a pin; the Summary
  // line must say so, and a pull must clear it.
  it("W1 @req:c0b0e8bf-355d-4b03-9512-618c879f0940 push leaves a deferred incoming change pinned and the Summary line counts it; pull clears it", async () => {
    const gh = new FakeGitHubRepo({ [FILE_A]: mdAsset("u1") });
    const fx = makeVault({ [FILE_A]: mdAsset("u1") });
    const run = async (direction: "sync" | "push" | "pull"): Promise<string> => {
      const lines: string[] = [];
      const code = await runExosyncSync(
        direction,
        { vault: fx.vault, token: FAKE_PAT },
        { transportFactory: () => gh.transport(), out: (l: string) => lines.push(l), env: {} },
      );
      expect(code).toBe(0);
      return lines.find((l) => l.startsWith("Summary:")) ?? "";
    };
    try {
      expect(await run("sync")).not.toMatch(/pinned/);
      gh.commitDirect("main", { [FILE_B]: mdAsset("u2", "remote add") }, "device B");
      expect(await run("push")).toMatch(/, pinned 1 \(incl\. conflicts; see `exosync quarantine list`\)$/);
      expect(await run("pull")).not.toMatch(/pinned/);
    } finally {
      fx.cleanup();
    }
  });

  // Bug 0920c2a5 — the incident's shape: ONE vault, TWO repos, a
  // `push --repo A` and a `push --repo B` running at the same time (two
  // sessions, or a session and the quiescent deliverer). Both save the same
  // device-local stores; with a shared temp name one of them ended `error`
  // (rc 1) before its push — `pushed 0` with its changes still local.
  it("T7 two concurrent `push --repo` runs on one vault both push their changes (0920c2a5)", async () => {
    const repos = ["repo-a", "repo-b"] as const;
    const vault = mkTmp("exosync-two-pushes-");
    const gh: Record<string, FakeGitHubRepo> = {};
    // A store larger than a few KB widens the write window like the real
    // 16-18 MB stores do; the files themselves are ordinary assets.
    const pad = "p".repeat(1 << 18);
    try {
      for (const r of repos) {
        writeFileSync(
          path.join(vault, `decl-${r}.md`),
          `---\nexo__Asset_uid: decl-${r}\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${r}\n---\n\nDeclaration\n`,
        );
        const initial: Record<string, string> = {};
        for (let i = 0; i < 20; i++) initial[`assets/${r}-${i}.md`] = mdAsset(`${r}-u${i}`, pad);
        gh[r] = new FakeGitHubRepo(initial);
        for (const [rel, content] of Object.entries(initial)) {
          const full = path.join(vault, "assetspaces", OWNER, r, rel);
          mkdirSync(path.dirname(full), { recursive: true });
          writeFileSync(full, content);
        }
      }
      const run = (direction: "sync" | "push", r: string) => {
        const lines: string[] = [];
        return runExosyncSync(
          direction,
          { vault, token: FAKE_PAT, repo: [`${OWNER}/${r}`] },
          { transportFactory: () => gh[r].transport(), out: (l: string) => lines.push(l), err: () => {}, env: {} },
        ).then((code) => ({ code, lines }));
      };
      // Bootstrap each repo alone: local == remote → watermark + manifest.
      for (const r of repos) expect((await run("sync", r)).code).toBe(0);
      // Several rounds: whether two runs' store writes overlap depends on
      // timing, so one round catches the shared-temp collision only most of
      // the time (measured under the mutant driver: 1 of 3 runs). In every
      // round each repo gets local changes that only a push delivers.
      const rounds = 5;
      const perRound: string[] = [];
      for (let round = 0; round < rounds; round++) {
        for (const r of repos) {
          for (let i = 0; i < 2; i++) {
            writeFileSync(
              path.join(vault, "assetspaces", OWNER, r, `assets/${r}-new-${round}-${i}.md`),
              mdAsset(`${r}-n${round}-${i}`, "local add"),
            );
          }
        }
        const [a, b] = await Promise.all(repos.map((r) => run("push", r)));
        perRound.push(
          [a, b]
            .map((x) => `rc ${x.code} ${x.lines.find((l) => l.startsWith("Summary:")) ?? "no Summary"}`)
            .join(" | "),
        );
      }
      expect(perRound).toEqual(
        Array.from({ length: rounds }, () =>
          [0, 1]
            .map(() => "rc 0 Summary: 1 repo(s) — pulled 0, pushed 2, merged 0, quarantined 0")
            .join(" | "),
        ),
      );
      for (const r of repos) {
        for (let round = 0; round < rounds; round++) {
          for (let i = 0; i < 2; i++) {
            expect(gh[r].headFiles().has(`assets/${r}-new-${round}-${i}.md`)).toBe(true);
          }
        }
      }
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  });

  it("pull materialises a remote-added file on disk (port → engine → disk)", async () => {
    const gh = new FakeGitHubRepo({ [FILE_A]: mdAsset("u1") });
    const fx = makeVault({ [FILE_A]: mdAsset("u1") });
    const out = (over: Partial<ExosyncSyncOptions> = {}) => ({
      transportFactory: () => gh.transport(),
      out: () => {},
      env: {},
      ...over,
    });
    try {
      // Bootstrap: local == remote → clean adopt, watermark established.
      const bootstrap = await runExosyncSync(
        "sync",
        { vault: fx.vault, token: FAKE_PAT },
        out(),
      );
      expect(bootstrap).toBe(0);
      const wmPath = path.join(
        fx.vault,
        ".obsidian",
        "plugins",
        "exocortex",
        "exosync-watermarks.local.json",
      );
      expect(existsSync(wmPath)).toBe(true);

      // Device B adds FILE_B on the remote.
      gh.commitDirect("main", { [FILE_B]: mdAsset("u2", "remote add") }, "device B");
      expect(existsSync(path.join(fx.vault, MOUNT, FILE_B))).toBe(false);

      // Pull applies it to disk through the real node:fs writable port.
      const lines: string[] = [];
      const pull = await runExosyncSync(
        "pull",
        { vault: fx.vault, token: FAKE_PAT },
        out({ out: (l: string) => lines.push(l) }),
      );
      expect(pull).toBe(0);
      const pulledPath = path.join(fx.vault, MOUNT, FILE_B);
      expect(existsSync(pulledPath)).toBe(true);
      expect(readFileSync(pulledPath, "utf-8")).toBe(mdAsset("u2", "remote add"));
      expect(lines.join("\n")).toMatch(/pulled 1/);
      // Pull pushes nothing — the remote head did not move further.
      expect(gh.headFiles().has(FILE_B)).toBe(true);
    } finally {
      fx.cleanup();
    }
  });
});

// #3590 FULL fix — the CLI backfill source: the genuine 3-way base for a repo
// mounted before the mount layer recorded one is the submodule's checked-out
// HEAD. Real git fixture (test-fixture-realism — not a mock): a desktop vault
// with a real submodule must yield the checked-out commit; non-submodule / not-
// a-git-repo / hostile paths must degrade to null (engine then full-conflicts).
describe("nodeLocalBaseShaProvider (#3590 base backfill source)", () => {
  let workdir: string;
  beforeEach(() => {
    workdir = mkTmp("exosync-backfill-");
  });
  afterEach(() => rmSync(workdir, { recursive: true, force: true }));

  function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t.io",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t.io",
      },
    }).trim();
  }

  function spec(localPath: string): SyncRepoSpec {
    return {
      owner: OWNER,
      repo: REPO,
      branch: "main",
      repoKey: `${OWNER}/${REPO}#main`,
      localPath,
    };
  }

  it("returns the submodule's checked-out HEAD SHA (real git submodule)", async () => {
    // 'remote' repo with one commit — the genuine mount base.
    const remote = path.join(workdir, "remote");
    mkdirSync(remote);
    git(remote, ["init", "-q", "-b", "main"]);
    writeFileSync(path.join(remote, "a.md"), "x");
    git(remote, ["add", "-A"]);
    git(remote, ["commit", "-q", "-m", "init"]);
    const remoteHead = git(remote, ["rev-parse", "HEAD"]);

    // 'vault' superproject with the remote added as a submodule.
    const vault = path.join(workdir, "vault");
    mkdirSync(vault);
    git(vault, ["init", "-q", "-b", "main"]);
    git(vault, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      `file://${remote}`,
      "assetspaces/o/r",
    ]);

    const sha = await nodeLocalBaseShaProvider(vault)(spec("assetspaces/o/r"));
    expect(sha).toBe(remoteHead);
    // Seven top-level `git` runs (6 in the fixture + the provider's
    // `submodule status`), one of them a file:// clone via `submodule add`.
    // The 5 s default is a speed budget this test never
    // meant to assert; under a loaded pre-commit hook it timed out while the
    // provider itself was correct (2026-09-25, load average 40-99).
  }, 30_000);

  it("returns null for a path that is NOT a submodule", async () => {
    const vault = path.join(workdir, "plain");
    mkdirSync(vault);
    git(vault, ["init", "-q", "-b", "main"]);
    expect(
      await nodeLocalBaseShaProvider(vault)(spec("assetspaces/o/r")),
    ).toBeNull();
  }, 30_000); // real git subprocesses — see the budget note on the case above

  it("returns null when the vault is not a git repo (git unavailable analogue)", async () => {
    const notGit = path.join(workdir, "notgit");
    mkdirSync(notGit);
    expect(
      await nodeLocalBaseShaProvider(notGit)(spec("assetspaces/o/r")),
    ).toBeNull();
  }, 30_000); // real git subprocesses — see the budget note on the case above

  // Req 91b2c01a. Inside ANOTHER repository's git hook, git exports that
  // repository's GIT_DIR / GIT_INDEX_FILE. `-C <vault>` only moves the working
  // directory, so an inheriting `git submodule status` reads the decoy and the
  // provider returns null (full-conflict fallback for a space whose base is
  // known). The provider must answer from the vault and leave the decoy alone.
  // The variables go into THIS sandbox's process.env — the object the provider
  // reads — and only around the provider call (the fixture's own git runs need
  // a clean env).
  it("H1 @req:91b2c01a-0c61-4ee1-a41e-dc465c84eae1 reads the vault's submodule even under another repository's hook env (decoy untouched)", async () => {
    const remote = path.join(workdir, "remote");
    mkdirSync(remote);
    git(remote, ["init", "-q", "-b", "main"]);
    writeFileSync(path.join(remote, "a.md"), "x");
    git(remote, ["add", "-A"]);
    git(remote, ["commit", "-q", "-m", "init"]);
    const remoteHead = git(remote, ["rev-parse", "HEAD"]);

    const vault = path.join(workdir, "vault");
    mkdirSync(vault);
    git(vault, ["init", "-q", "-b", "main"]);
    git(vault, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      `file://${remote}`,
      "assetspaces/o/r",
    ]);

    const decoy = path.join(workdir, "decoy");
    mkdirSync(decoy);
    git(decoy, ["init", "-q", "-b", "main"]);
    writeFileSync(path.join(decoy, "d.md"), "d");
    git(decoy, ["add", "-A"]);
    git(decoy, ["commit", "-q", "-m", "decoy"]);
    const decoyHead = git(decoy, ["rev-parse", "HEAD"]);
    const decoyIndex = readFileSync(path.join(decoy, ".git", "index"));

    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = path.join(decoy, ".git");
    process.env.GIT_INDEX_FILE = path.join(decoy, ".git", "index");
    let sha: string | null;
    try {
      sha = await nodeLocalBaseShaProvider(vault)(spec("assetspaces/o/r"));
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.index === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved.index;
    }

    expect(sha).toBe(remoteHead);
    expect(git(decoy, ["rev-parse", "HEAD"])).toBe(decoyHead);
    expect(readFileSync(path.join(decoy, ".git", "index")).equals(decoyIndex)).toBe(true);
  }, 30_000); // real git subprocesses — see the budget note on the first case

  it("refuses a leading-dash localPath (never lets git misread it as an option)", async () => {
    expect(await nodeLocalBaseShaProvider(workdir)(spec("--upload-pack=x"))).toBeNull();
    expect(await nodeLocalBaseShaProvider(workdir)(spec(""))).toBeNull();
  });
});

// Req 91b2c01a, the population half. The population is every file in
// packages/cli/src that imports child_process (not every call the regex happens
// to recognise), and each one is classified: it strips git's repository-local
// variables, it inherits them on purpose for a NAMED call, or it spawns no git.
// A new spawner fails the scan until someone classifies it.
describe("CLI git calls are isolated from the enclosing repository's env (req 91b2c01a)", () => {
  const CLI_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src");

  type Rule =
    | { kind: "strips" }
    | { kind: "inherits"; call: string; reason: string }
    | { kind: "no-git"; spawns: string };
  const SPAWNERS: Record<string, Rule> = {
    "commands/exosync-sync.ts": { kind: "strips" },
    "commands/validate-schema.ts": {
      kind: "inherits",
      call: "git diff --cached",
      reason:
        "getStagedMdFiles: `git diff --cached` from the vault's own pre-commit must read the index being committed (a partial commit's temporary GIT_INDEX_FILE)",
    },
    "mcp/cliRunner.ts": { kind: "no-git", spawns: "the exocortex CLI itself" },
    "mcp/profiles/profilePool.ts": { kind: "no-git", spawns: "chflags, chmod and rm, removing the tree of a profile copy (req d8949e7d)" },
    "mcp/profiles/profileSandbox.ts": {
      kind: "no-git",
      spawns: "sandbox-exec with node running the exocortex CLI as a profile process (req d8949e7d)",
    },
    "services/RestPushService.ts": { kind: "no-git", spawns: "gh auth token" },
    "services/SpawnService.ts": { kind: "no-git", spawns: "tmux" },
    "services/store/cliStore.ts": {
      kind: "no-git",
      spawns: "cp -Rc (the device store's copy-on-write tree clone, RFC daa1988f)",
    },
  };

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return sourceFiles(full);
      return /\.(ts|js|mjs|cjs)$/.test(e.name) ? [full] : [];
    });
  }

  // Comments blanked to spaces (offsets kept), strings left intact, so a helper
  // name that survives only in a comment does not count.
  function withoutComments(src: string): string {
    let out = "";
    let quote: string | null = null;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (quote) {
        out += c;
        if (c === "\\") { out += src[i + 1] ?? ""; i++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") { quote = c; out += c; continue; }
      if (c === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") { out += " "; i++; }
        out += src[i] ?? "";
        continue;
      }
      if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        const stop = end === -1 ? src.length : end + 2;
        for (; i < stop; i++) out += src[i] === "\n" ? "\n" : " ";
        i--;
        continue;
      }
      out += c;
    }
    return out;
  }

  // The text of a call from its opening parenthesis to the matching close.
  function callText(src: string, openParen: number): string {
    let depth = 0;
    for (let i = openParen; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")" && --depth === 0) return src.slice(openParen, i + 1);
    }
    return src.slice(openParen);
  }

  const IMPORTS_CHILD_PROCESS = /(?:\bfrom|\brequire\(|\bimport\()\s*["'`](?:node:)?child_process["'`]/;
  // A string that IS "git" or starts with "git " — as a call's first argument or anywhere.
  const GIT_LITERAL = /["'`]git(?=["'`\s])/g;

  function scan(): { file: string; problems: string[] }[] {
    return sourceFiles(CLI_SRC)
      .filter((f) => IMPORTS_CHILD_PROCESS.test(readFileSync(f, "utf-8")))
      .map((f) => {
        const file = path.relative(CLI_SRC, f);
        const src = withoutComments(readFileSync(f, "utf-8"));
        const rule = SPAWNERS[file];
        const problems: string[] = [];
        if (!rule) problems.push("imports child_process but is not classified in SPAWNERS");
        const literals = [...src.matchAll(GIT_LITERAL)].map((m) => m.index ?? 0);
        if (rule?.kind === "strips" && literals.length === 0) {
          problems.push("classified `strips` but runs no git (stale entry?)");
        }
        for (const at of literals) {
          const open = src.lastIndexOf("(", at);
          const isFirstArg = open !== -1 && /^\(\s*$/.test(src.slice(open, at));
          const call = isFirstArg ? callText(src, open) : "";
          const where = `${file}: ${src.slice(at, at + 40).replace(/\s+/g, " ")}`;
          if (!isFirstArg) {
            problems.push(`git literal outside a call's first argument (constant or alias?) — ${where}`);
          } else if (rule?.kind === "no-git") {
            problems.push(`classified no-git (spawns ${rule.spawns}) but calls git — ${where}`);
          } else if (rule?.kind === "inherits" && call.includes(rule.call)) {
            // the one named call that inherits on purpose
          } else if (!/\benv\s*:\s*repoIsolatedGitEnv\(/.test(call)) {
            problems.push(`git call without env: repoIsolatedGitEnv(...) — ${where}`);
          }
        }
        if (rule?.kind === "inherits" && !literals.some((at) => src.slice(at + 1).startsWith(rule.call))) {
          problems.push(`allow-listed call «${rule.call}» no longer exists (stale entry)`);
        }
        return { file, problems };
      });
  }

  it("H2 every child_process importer in packages/cli/src is classified, and every git call strips repository-local env or is the one named inheritor", () => {
    const result = scan();
    // Canary: the population is what the table says, no more, no less.
    expect(result.map((r) => r.file).sort()).toEqual(Object.keys(SPAWNERS).sort());
    expect(result.flatMap((r) => r.problems)).toEqual([]);
  });

  it("H3 the stripped list is git's own --local-env-vars minus the two config channels, and a subset of the jest globalSetup twin", () => {
    const CONFIG_CHANNELS = ["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"];
    const own = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf-8" })
      .split("\n")
      .map((v) => v.trim())
      .filter(Boolean);
    expect(own.length).toBeGreaterThan(0);
    expect([...REPO_LOCAL_GIT_ENV]).toEqual(
      expect.arrayContaining(own.filter((v) => !CONFIG_CHANNELS.includes(v))),
    );
    expect(REPO_LOCAL_GIT_ENV.filter((v) => CONFIG_CHANNELS.includes(v))).toEqual([]);

    const twin = createRequire(import.meta.url)(
      path.resolve(CLI_SRC, "../../test-utils/src/jest/stripRepoGitEnv.cjs"),
    ) as { REPO_LOCAL_GIT_ENV: string[] };
    expect(twin.REPO_LOCAL_GIT_ENV).toEqual(expect.arrayContaining([...REPO_LOCAL_GIT_ENV]));
  });

  // The reviewer's regression on #4388: env-provided config (safe.directory in a
  // container) must still reach git. Real git reads it back.
  it("H4 config given through the environment survives the helper and reaches git", () => {
    const dir = mkTmp("gitenv-config-");
    try {
      const env = repoIsolatedGitEnv({
        ...process.env,
        GIT_DIR: path.join(dir, "no-such-repo"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "probe.fromenv",
        GIT_CONFIG_VALUE_0: "kept",
        GIT_CONFIG_PARAMETERS: "'probe.fromc'='kept-too'",
      });
      expect(env.GIT_DIR).toBeUndefined();
      const get = (key: string) =>
        execFileSync("git", ["config", "--get", key], { cwd: dir, env, encoding: "utf-8" }).trim();
      expect(get("probe.fromenv")).toBe("kept");
      expect(get("probe.fromc")).toBe("kept-too");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
