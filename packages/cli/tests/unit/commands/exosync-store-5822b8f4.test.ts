/**
 * @jest-environment node
 *
 * req 5822b8f4 (RFC daa1988f Ф1) — the `exosync sync|pull|push` half of
 * mounting through staging: the run holds the vault lock a mount takes, an
 * interrupted mount found under that lock is completed or rolled back BEFORE
 * the engine judges the materialized set, and a pull that leaves a repository
 * clean stores its revision when the vault is registered in the device store.
 *
 * Driven through the real `runExosyncSync` over the production-shape
 * `FakeGitHubRepo`; the vault and the store root are temp directories.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  FakeGitHubRepo,
  mdAsset,
} from "../../../../core/tests/unit/services/sync/fakeGitHub";
import { runExosyncSync } from "../../../src/commands/exosync-sync";
import {
  StoreRegistry,
  mountMarkerPath,
  mountStagingPath,
} from "@kitelev/exocortex-core";
import {
  nodeStoreFs,
  storeContext,
} from "../../../src/services/store/cliStore";
import { VAULT_LOCK_REL } from "../../../src/services/store/vaultLock";

const ASSET_SPACE_CLASS_UID = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const OWNER = "test-owner";
const REPO = "alpha";
const REPO_KEY = `${OWNER}/${REPO}#main`;
const FAKE_PAT = "ghp_" + "E".repeat(36);

let tmp: string;
let vault: string;
let storeRoot: string;
const mountDir = (): string => path.join(vault, "assetspaces", OWNER, REPO);

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "exosync-store-"));
  vault = path.join(tmp, "vault");
  storeRoot = path.join(tmp, "store");
  mkdirSync(vault);
  writeFileSync(
    path.join(vault, `decl-${REPO}.md`),
    `---\nexo__Asset_uid: decl-${REPO}\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${REPO}\n---\n\nDeclaration\n`,
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function materialize(files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    const full = path.join(mountDir(), p);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, c);
  }
}

async function run(
  direction: "sync" | "pull" | "push",
  gh: FakeGitHubRepo,
  env: Record<string, string> = {},
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runExosyncSync(
    direction,
    { vault, token: FAKE_PAT },
    {
      transportFactory: () => gh.transport(),
      out: (l: string) => lines.push(l),
      err: (l: string) => lines.push(l),
      env: { EXOCORTEX_STORE_ROOT: storeRoot, ...env } as NodeJS.ProcessEnv,
    },
  );
  return { code, lines };
}

function writeMarker(): void {
  const marker = path.join(vault, mountMarkerPath(OWNER, REPO));
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(
    marker,
    JSON.stringify({
      version: 1,
      host: "github.com",
      owner: OWNER,
      repo: REPO,
      sha: "a".repeat(40),
      treeId: "b".repeat(40),
      target: `assetspaces/${OWNER}/${REPO}`,
      repoKey: REPO_KEY,
      startedAt: "2026-12-15T00:00:00.000Z",
      pid: 1,
    }),
  );
}

describe("exosync and the mount pipeline (req 5822b8f4)", () => {
  it("X1 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a run refuses while a live process holds the vault lock, naming it", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    const lock = path.join(vault, VAULT_LOCK_REL);
    mkdirSync(path.dirname(lock), { recursive: true });
    // the parent of this test process is alive for the whole run
    writeFileSync(
      lock,
      JSON.stringify({
        pid: process.ppid,
        purpose: "mount acme/x",
        since: "now",
      }),
    );
    await expect(
      run("pull", gh, { EXOCORTEX_VAULT_LOCK_WAIT_MS: "200" }),
    ).rejects.toThrow(
      new RegExp(`locked by pid ${process.ppid} \\(mount acme/x`),
    );
    expect(readFileSync(lock, "utf8")).toContain(`"pid":${process.ppid}`);
  });

  it("X2 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 an interrupted mount whose folder is in place is completed before the engine runs; the repository syncs", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    writeMarker();
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    const r = await run("pull", gh);
    const text = r.lines.join("\n");
    expect(text).toContain(
      `[mount] interrupted mount of ${OWNER}/${REPO}: completed`,
    );
    expect(text).not.toMatch(/in progress or was interrupted/);
    expect(existsSync(path.join(vault, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(r.code).toBe(0);
  });

  it("X3 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 an interrupted mount whose folder never landed is rolled back; nothing is synced for it", async () => {
    writeMarker();
    mkdirSync(path.join(vault, mountStagingPath(OWNER, REPO), "assets"), {
      recursive: true,
    });
    writeFileSync(
      path.join(vault, mountStagingPath(OWNER, REPO), "assets", "a.md"),
      "partial",
    );
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    const r = await run("pull", gh);
    expect(r.lines.join("\n")).toContain(
      `[mount] interrupted mount of ${OWNER}/${REPO}: rolled-back`,
    );
    expect(existsSync(path.join(vault, mountStagingPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(existsSync(path.join(vault, mountMarkerPath(OWNER, REPO)))).toBe(
      false,
    );
    expect(existsSync(mountDir())).toBe(false);
    expect(existsSync(path.join(vault, VAULT_LOCK_REL))).toBe(false);
  });

  it("X4 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a pull that leaves a registered vault's repository clean stores its revision", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    await new StoreRegistry(storeRoot, nodeStoreFs(), undefined, { pid: process.pid }).bind(realpathSync(vault), "personal");
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    await run("pull", gh);
    const r = await run("pull", gh);
    const head = gh.headSha();
    expect(r.code).toBe(0);
    const store = storeContext(storeRoot).open("personal");
    const manifests = await store.listManifests();
    expect(manifests.map((m) => `${m.owner}/${m.repo}@${m.sha}`)).toEqual([
      `${OWNER}/${REPO}@${head}`,
    ]);
    expect(manifests[0].complete).toBe(false);
    expect(manifests[0].files.map((f) => f.path)).toEqual(["assets/a.md"]);
  });

  it("X5 @req:5822b8f4-9779-4f28-a6d9-5f2783ea0be4 a vault outside the store gets nothing stored", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    await run("pull", gh);
    await run("pull", gh);
    expect(existsSync(path.join(storeRoot, "personal"))).toBe(false);
  });

  it("X6 @req:f4d7a278-f087-47d7-9267-495698d19991 a pull stores no revision of a repository declared for other audiences, and names it", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    const ctx = storeContext(storeRoot);
    await ctx.registry.bind(realpathSync(vault), "personal");
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    await run("pull", gh); // synced before the declaration (a first sync is judged by the rule)
    await ctx.registry.declareRepository("github.com", OWNER, REPO, ["work"]);
    rmSync(path.join(storeRoot, "personal"), { recursive: true, force: true });
    const r = await run("pull", gh);
    expect(r.code).toBe(0);
    expect(await ctx.open("personal").listManifests()).toEqual([]);
    expect(r.lines.join("\n")).toContain(
      `[store] not stored in the "personal" store — declared for other audiences: ${REPO_KEY}`,
    );
    // declared for this audience too ⇒ stored as before
    await ctx.registry.declareRepository("github.com", OWNER, REPO, ["work", "personal"]);
    await run("pull", gh);
    expect((await ctx.open("personal").listManifests()).length).toBe(1);
  });

  it("X7 @req:f4d7a278-f087-47d7-9267-495698d19991 declarations that cannot be read store nothing after a pull, and say why", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    await storeContext(storeRoot).registry.bind(realpathSync(vault), "personal");
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    await run("pull", gh); // synced while the declarations were readable
    rmSync(path.join(storeRoot, "personal"), { recursive: true, force: true });
    writeFileSync(path.join(storeRoot, "repository-audiences.json"), "{ broken");
    const r = await run("pull", gh);
    expect(r.code).toBe(0);
    expect(existsSync(path.join(storeRoot, "personal"))).toBe(false);
    expect(r.lines.join("\n")).toMatch(/\[store\] nothing stored: store: repository audiences .* cannot be read/);
  });

  it("X8 @req:f4d7a278-f087-47d7-9267-495698d19991 a first sync into a folder of a repository declared for another audience is refused before any request; one synced before is left alone", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    const ctx = storeContext(storeRoot);
    await ctx.registry.bind(realpathSync(vault), "personal");
    await ctx.registry.declareRepository("github.com", OWNER, REPO, ["work"]);
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1"), "assets/secret.md": mdAsset("u2") });
    const r = await run("pull", gh);
    expect(r.code).not.toBe(0);
    expect(r.lines.join("\n")).toContain(`[store] ${REPO_KEY}: first sync refused — store: github.com/${OWNER}/${REPO} is declared for audience "work"`);
    expect(existsSync(path.join(mountDir(), "assets", "secret.md"))).toBe(false);
    // synced before the declaration: an already mounted folder, left alone
    await ctx.registry.clearRepository("github.com", OWNER, REPO);
    expect((await run("pull", gh)).code).toBe(0);
    await ctx.registry.declareRepository("github.com", OWNER, REPO, ["work"]);
    expect((await run("pull", gh)).code).toBe(0);
  });

  it("X8b @req:f4d7a278-f087-47d7-9267-495698d19991 a first `sync` is judged like a first pull", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    const ctx = storeContext(storeRoot);
    await ctx.registry.bind(realpathSync(vault), "personal");
    await ctx.registry.declareRepository("github.com", OWNER, REPO, ["work"]);
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1"), "assets/secret.md": mdAsset("u2") });
    const r = await run("sync", gh);
    expect(r.code).not.toBe(0);
    expect(r.lines.join("\n")).toContain(`[store] ${REPO_KEY}: first sync refused`);
    expect(existsSync(path.join(mountDir(), "assets", "secret.md"))).toBe(false);
  });

  it("X8c @req:f4d7a278-f087-47d7-9267-495698d19991 a push is not judged by the rule (it brings nothing into the vault)", async () => {
    materialize({ "assets/a.md": mdAsset("u1") });
    const ctx = storeContext(storeRoot);
    await ctx.registry.bind(realpathSync(vault), "personal");
    await ctx.registry.declareRepository("github.com", OWNER, REPO, ["work"]);
    const gh = new FakeGitHubRepo({ "assets/a.md": mdAsset("u1") });
    const r = await run("push", gh);
    expect(r.lines.join("\n")).not.toContain("first sync refused");
  });
});
