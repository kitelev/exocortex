import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { RemoteRepository } from "@kitelev/exocortex-core";
import {
  parseStoreRepoArg,
  runStoreFetch,
  runStoreGc,
  runStoreStats,
  runStoreVerify,
} from "../../../src/commands/store.js";

/**
 * `exocortex-cli store` (RFC daa1988f Ф1, req 842520ce) over a temp store
 * root and a fake remote that counts its requests.
 */
const REQ = "842520ce-5b80-4e2c-ac3f-fe4daa704020";
const HEAD = "1234567890abcdef1234567890abcdef12345678";
const TREE = "feedfacefeedfacefeedfacefeedfacefeedface";
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

interface Calls {
  headSha: number;
  commit: number;
  archive: number;
  blob: number;
}

function fakeRemote(
  calls: Calls,
  files: Record<string, string>,
  wrapperSha?: string,
): RemoteRepository {
  const refuse = (): never => {
    throw new Error("unexpected call");
  };
  return {
    caps: {
      realTreeId: true,
      treeEntrySize: true,
      emptyTreeRejected: true,
      etag: true,
      branchCompareAndSwap: true,
    },
    headSha: async () => {
      calls.headSha++;
      return HEAD;
    },
    commit: async (sha: string) => {
      calls.commit++;
      return { sha, parents: [], treeId: TREE };
    },
    archive: async (ref: string) => {
      calls.archive++;
      return {
        // An anonymous GitHub tarball names only an abbreviated sha.
        commitSha: wrapperSha ?? ref.slice(0, 7),
        files: Object.entries(files).map(([relPath, text]) => ({
          relPath,
          content: enc(text),
        })),
      };
    },
    blobText: async () => {
      calls.blob++;
      return refuse();
    },
    blobBytes: async () => {
      calls.blob++;
      return refuse();
    },
    listTree: refuse,
    blobIdAt: refuse,
    pathHistory: refuse,
    firstParentAncestor: refuse,
    commitBatch: refuse,
    classify: () => "fatal",
  } as RemoteRepository;
}

let tmp: string;
let storeRoot: string;
let vault: string;
let out: string[];
const deps = (
  calls: Calls,
  files: Record<string, string> = { "ns/a.md": "# a\n", "ns/b.md": "# b\n" },
) => ({
  env: {} as NodeJS.ProcessEnv,
  stdout: (t: string) => void out.push(t),
  stderr: () => undefined,
  remoteFor: () => fakeRemote(calls, files),
});
const zero = (): Calls => ({ headSha: 0, commit: 0, archive: 0, blob: 0 });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exo-store-cli-"));
  storeRoot = path.join(tmp, "store");
  vault = path.join(tmp, "vault");
  fs.mkdirSync(vault);
  out = [];
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe(`store fetch (req ${REQ})`, () => {
  it(`F1 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 resolves the branch head to its full sha and stores the archive under it`, async () => {
    const calls = zero();
    const rc = await runStoreFetch(
      "owner/repo",
      { vault, audience: "personal", storeRoot, json: true },
      deps(calls),
    );
    expect(rc).toBe(0);
    const summary = JSON.parse(out.join(""));
    expect(summary).toMatchObject({
      audience: "personal",
      revision: `github.com/owner/repo@${HEAD}`,
      stored: true,
      downloaded: true,
      files: 2,
    });
    const tree = path.join(
      storeRoot,
      "personal",
      "revs",
      "github.com",
      "owner",
      "repo",
      HEAD,
    );
    expect(fs.readFileSync(path.join(tree, "ns/a.md"), "utf8")).toBe("# a\n");
    const manifest = JSON.parse(fs.readFileSync(`${tree}.json`, "utf8"));
    expect(manifest.treeId).toBe(TREE);
    expect(manifest.sha).toBe(HEAD);
    expect(calls).toEqual({ headSha: 1, commit: 1, archive: 1, blob: 0 });
  });

  it(`F2 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a revision already stored costs no archive request`, async () => {
    await runStoreFetch(
      "owner/repo",
      { vault, audience: "personal", storeRoot },
      deps(zero()),
    );
    const calls = zero();
    out = [];
    await runStoreFetch("owner/repo", { vault, storeRoot }, deps(calls));
    expect(out.join("")).toMatch(/already stored/);
    expect(calls.archive).toBe(0);
    expect(calls.blob).toBe(0);
  });

  it(`F3 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 binds an unregistered vault on its first --audience and refuses another audience or none`, async () => {
    await expect(
      runStoreFetch("owner/repo", { vault, storeRoot }, deps(zero())),
    ).rejects.toThrow(/not registered/);
    await runStoreFetch(
      "owner/repo",
      { vault, audience: "work", storeRoot },
      deps(zero()),
    );
    const calls = zero();
    await expect(
      runStoreFetch(
        "owner/repo",
        { vault, audience: "personal", storeRoot },
        deps(calls),
      ),
    ).rejects.toThrow(/registered with audience "work", not "personal"/);
    expect(calls).toEqual(zero());
    expect(fs.existsSync(path.join(storeRoot, "personal"))).toBe(false);
    const registry = JSON.parse(
      fs.readFileSync(path.join(storeRoot, "registry.json"), "utf8"),
    );
    expect(registry.vaults[fs.realpathSync(vault)].audience).toBe("work");
  });

  it(`F4 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 refuses an archive whose wrapper names another commit`, async () => {
    const calls = zero();
    const d = {
      ...deps(calls),
      remoteFor: () => fakeRemote(calls, { "a.md": "x" }, "0000000"),
    };
    await expect(
      runStoreFetch(
        "owner/repo",
        { vault, audience: "personal", storeRoot },
        d,
      ),
    ).rejects.toThrow(/names commit 0000000/);
  });
});

describe(`store verify / stats / gc (req ${REQ})`, () => {
  it(`V1 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 verify exits 1 and names an altered stored file; 0 on a clean store`, async () => {
    await runStoreFetch(
      "owner/repo",
      { vault, audience: "personal", storeRoot },
      deps(zero()),
    );
    out = [];
    expect(await runStoreVerify({ storeRoot }, deps(zero()))).toBe(0);
    const f = path.join(
      storeRoot,
      "personal",
      "revs",
      "github.com",
      "owner",
      "repo",
      HEAD,
      "ns",
      "b.md",
    );
    fs.chmodSync(f, 0o644);
    // same length as "# b\n": a size-only check would call it intact
    fs.writeFileSync(f, "# B\n");
    out = [];
    expect(await runStoreVerify({ storeRoot }, deps(zero()))).toBe(1);
    expect(out.join("")).toContain("altered: ns/b.md");
    expect(out.join("")).toContain(`github.com/owner/repo@${HEAD}`);
  });

  it(`T1 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 stats print repositories, revisions, files and size per audience`, async () => {
    await runStoreFetch(
      "owner/repo",
      { vault, audience: "personal", storeRoot },
      deps(zero()),
    );
    out = [];
    await runStoreStats({ storeRoot }, deps(zero()));
    expect(out.join("")).toContain(
      "personal: 1 repositories, 1 revisions, 2 files, 8 B",
    );
  });

  it(`G1 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 gc keeps the revision a registered vault's watermark records and the newest --keep`, async () => {
    const shas = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
    for (const sha of shas) {
      await runStoreFetch(
        "owner/repo",
        { vault, audience: "personal", storeRoot, ref: sha },
        deps(zero(), { "x.md": sha }),
      );
    }
    const pluginDir = path.join(vault, ".obsidian", "plugins", "exocortex");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "exosync-watermarks.local.json"),
      JSON.stringify({
        version: 1,
        repos: {
          "owner/repo#main": {
            lastSyncedSha: shas[0],
            rootTreeSha: TREE,
            files: [],
          },
        },
      }),
    );
    out = [];
    await runStoreGc({ storeRoot, keep: "1", dryRun: true }, deps(zero()));
    expect(out.join("")).toContain(
      `would remove: personal github.com/owner/repo@${shas[1]}`,
    );
    const revs = path.join(
      storeRoot,
      "personal",
      "revs",
      "github.com",
      "owner",
      "repo",
    );
    expect(fs.existsSync(path.join(revs, `${shas[1]}.json`))).toBe(true);
    out = [];
    await runStoreGc({ storeRoot, keep: "1" }, deps(zero()));
    expect(fs.existsSync(path.join(revs, `${shas[0]}.json`))).toBe(true);
    expect(fs.existsSync(path.join(revs, `${shas[1]}.json`))).toBe(false);
    expect(fs.existsSync(path.join(revs, shas[1]))).toBe(false);
    expect(fs.existsSync(path.join(revs, `${shas[2]}.json`))).toBe(true);
  });

  it(`F5 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a vault reached through a symbolic link is the same vault: it cannot be bound to a second audience`, async () => {
    await runStoreFetch(
      "owner/repo",
      { vault, audience: "personal", storeRoot },
      deps(zero()),
    );
    const alias = path.join(tmp, "vault-alias");
    fs.symlinkSync(vault, alias);
    await expect(
      runStoreFetch(
        "owner/repo",
        { vault: alias, audience: "work", storeRoot },
        deps(zero()),
      ),
    ).rejects.toThrow(/personal/);
    const reg = JSON.parse(
      fs.readFileSync(path.join(storeRoot, "registry.json"), "utf8"),
    );
    expect(Object.keys(reg.vaults).length).toBe(1);
  });

  it(`G2 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 gc keeps the revision a vault's mount base records, whatever its host and letter case`, async () => {
    const shas = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
    for (const sha of shas) {
      await runStoreFetch(
        "owner/repo",
        { vault, audience: "personal", storeRoot, ref: sha },
        deps(zero(), { "x.md": sha }),
      );
    }
    const pluginDir = path.join(vault, ".obsidian", "plugins", "exocortex");
    fs.mkdirSync(pluginDir, { recursive: true });
    // a mount base with no watermark of its repository, abbreviated, other case
    fs.writeFileSync(
      path.join(pluginDir, "exosync-mountbase.local.json"),
      JSON.stringify({
        version: 1,
        repos: { "Owner/Repo#main": shas[0].slice(0, 7) },
      }),
    );
    await runStoreGc({ storeRoot, keep: "1" }, deps(zero()));
    const revs = path.join(
      storeRoot,
      "personal",
      "revs",
      "github.com",
      "owner",
      "repo",
    );
    expect(fs.existsSync(path.join(revs, `${shas[0]}.json`))).toBe(true);
    expect(fs.existsSync(path.join(revs, `${shas[1]}.json`))).toBe(false);
    expect(fs.existsSync(path.join(revs, `${shas[2]}.json`))).toBe(true);
  });

  it(`G3 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 gc refuses and removes nothing when a registered vault's record cannot be read`, async () => {
    const shas = ["a".repeat(40), "b".repeat(40)];
    for (const sha of shas) {
      await runStoreFetch(
        "owner/repo",
        { vault, audience: "personal", storeRoot, ref: sha },
        deps(zero(), { "x.md": sha }),
      );
    }
    const pluginDir = path.join(vault, ".obsidian", "plugins", "exocortex");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "exosync-watermarks.local.json"),
      "{ not json",
    );
    await expect(
      runStoreGc({ storeRoot, keep: "0" }, deps(zero())),
    ).rejects.toThrow(/is not valid JSON .* — nothing removed/);
    const revs = path.join(
      storeRoot,
      "personal",
      "revs",
      "github.com",
      "owner",
      "repo",
    );
    for (const sha of shas)
      expect(fs.existsSync(path.join(revs, `${sha}.json`))).toBe(true);
  });
});

describe("parseStoreRepoArg", () => {
  it("reads owner/repo and GitHub URLs, refuses anything else", () => {
    expect(parseStoreRepoArg("kitelev/exoas-exo", undefined)).toEqual({
      host: "github.com",
      owner: "kitelev",
      repo: "exoas-exo",
      gitlab: false,
    });
    expect(
      parseStoreRepoArg("https://github.com/a/b.git", undefined),
    ).toMatchObject({ owner: "a", repo: "b" });
    expect(() => parseStoreRepoArg("not a repo", undefined)).toThrow(
      /expected owner\/repo/,
    );
    expect(() => parseStoreRepoArg("a/b", "svn")).toThrow(/--platform/);
  });
});
