import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { RemoteRepository } from "@kitelev/exocortex-core";
import {
  parseStoreRepoArg,
  runStoreAudience,
  runStoreBind,
  runStoreFetch,
  runStoreGc,
  runStoreStats,
  runStoreUnbind,
  runStoreVerify,
} from "../../../src/commands/store.js";
import { resolveStoreRoot, storeContext } from "../../../src/services/store/cliStore.js";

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

const registryOf = (): Record<string, { audience: string }> =>
  JSON.parse(fs.readFileSync(path.join(storeRoot, "registry.json"), "utf8"))
    .vaults;

describe(`store fetch without a vault, bind, unbind, and the store under HOME (req ${REQ})`, () => {
  it(`F20 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 fetch --audience without --vault fills that audience's store and binds nothing`, async () => {
    const calls = zero();
    expect(
      await runStoreFetch("owner/repo", { audience: "work", storeRoot }, deps(calls)),
    ).toBe(0);
    expect(
      fs.existsSync(
        path.join(storeRoot, "work", "revs", "github.com", "owner", "repo", `${HEAD}.json`),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(storeRoot, "registry.json"))).toBe(false);
    await expect(
      runStoreFetch("owner/repo", { storeRoot }, deps(zero())),
    ).rejects.toThrow(/--vault or --audience is required/);
    await expect(
      runStoreFetch("owner/repo", { audience: "Bad", storeRoot }, deps(zero())),
    ).rejects.toThrow(/invalid audience/);
  });

  it(`F21 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 bind registers a vault under an audience without a request; another audience is refused`, async () => {
    expect(await runStoreBind({ vault, audience: "work", storeRoot }, deps(zero()))).toBe(0);
    expect(out.join("")).toContain(`registered with audience "work"`);
    expect(registryOf()[fs.realpathSync(vault)].audience).toBe("work");
    expect(await runStoreBind({ vault, audience: "work", storeRoot }, deps(zero()))).toBe(0);
    expect(out.join("")).toContain(`is already registered with audience "work"`);
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/already bound|registered/);
  });

  it(`F22 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 unbind of a vault that still exists needs --force; a vault that is gone is unbound by its path`, async () => {
    await runStoreBind({ vault, audience: "work", storeRoot }, deps(zero()));
    const real = fs.realpathSync(vault);
    await expect(
      runStoreUnbind({ vault, storeRoot }, deps(zero())),
    ).rejects.toThrow(/still exists .* pass --force/);
    expect(registryOf()[real]).toBeDefined();
    expect(await runStoreUnbind({ vault, storeRoot, force: true }, deps(zero()))).toBe(0);
    expect(registryOf()[real]).toBeUndefined();
  });

  it(`F22b @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 a vault that is gone is unbound by the path as typed, through the real path of its nearest ancestor`, async () => {
    // a copy that was removed: bound by its real path, unbound without --force
    const link = path.join(tmp, "via-link");
    fs.mkdirSync(path.join(tmp, "real"));
    fs.symlinkSync(path.join(tmp, "real"), link);
    const copy = path.join(link, "copy");
    fs.mkdirSync(copy);
    await runStoreBind({ vault: copy, audience: "work", storeRoot }, deps(zero()));
    const copyReal = fs.realpathSync(copy);
    fs.rmSync(copy, { recursive: true });
    // the path as typed (on macOS the temp dir is a link to /private/…)
    expect(await runStoreUnbind({ vault: copy, storeRoot }, deps(zero()))).toBe(0);
    expect(registryOf()[copyReal]).toBeUndefined();
  });

  it(`F22c @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 unbinding a vault that is not registered exits 1 and says so`, async () => {
    const gone = path.join(tmp, "never-bound");
    expect(await runStoreUnbind({ vault: gone, storeRoot }, deps(zero()))).toBe(1);
    expect(out.join("")).toContain("is not registered in the store — nothing unbound");
  });

  it(`F23 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 the store lives under the HOME of the environment the command runs in`, () => {
    expect(resolveStoreRoot(undefined, { HOME: "/srv/connector" } as NodeJS.ProcessEnv)).toBe(
      path.resolve("/srv/connector/.exocortex/store"),
    );
    expect(
      resolveStoreRoot(undefined, {
        HOME: "/srv/connector",
        EXOCORTEX_STORE_ROOT: "/elsewhere",
      } as NodeJS.ProcessEnv),
    ).toBe(path.resolve("/elsewhere"));
    expect(resolveStoreRoot("/flag", { HOME: "/srv/connector" } as NodeJS.ProcessEnv)).toBe(
      path.resolve("/flag"),
    );
    expect(resolveStoreRoot(undefined, {} as NodeJS.ProcessEnv)).toBe(
      path.join(os.homedir(), ".exocortex", "store"),
    );
  });
});

const REQ_AUD = "f4d7a278-f087-47d7-9267-495698d19991";

describe(`store audience and fetch under the rule (req ${REQ_AUD})`, () => {
  it(`FA1 @req:f4d7a278-f087-47d7-9267-495698d19991 a repository declared for other audiences is not fetched into a store, before any request`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    const calls = zero();
    await expect(
      runStoreFetch("owner/repo", { vault, audience: "personal", storeRoot }, deps(calls)),
    ).rejects.toThrow(/declared for audience "work" — refused for the "personal" store/);
    await expect(
      runStoreFetch("owner/repo", { audience: "personal", storeRoot }, deps(calls)),
    ).rejects.toThrow(/refused for the "personal" store/);
    expect(calls).toEqual(zero());
    expect(fs.existsSync(path.join(storeRoot, "personal"))).toBe(false);
    expect(
      await runStoreFetch("owner/repo", { audience: "work", storeRoot }, deps(calls)),
    ).toBe(0);
    expect(calls.archive).toBe(1);
  });

  it(`FA1b @req:f4d7a278-f087-47d7-9267-495698d19991 a refused fetch into an unregistered vault binds nothing`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    await expect(
      runStoreFetch("owner/repo", { vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/refused for the "personal" store/);
    expect(fs.existsSync(path.join(storeRoot, "registry.json"))).toBe(false);
    expect(await runStoreBind({ vault, audience: "work", storeRoot }, deps(zero()))).toBe(0);
  });

  it(`FA2 @req:f4d7a278-f087-47d7-9267-495698d19991 store audience declares, lists and clears a repository's audiences`, async () => {
    expect(
      await runStoreAudience("https://github.com/Owner/Repo", { allow: "work, personal", storeRoot }, deps(zero())),
    ).toBe(0);
    expect(out.join("")).toContain(`github.com/owner/repo declared for "personal", "work"`);
    out.length = 0;
    expect(await runStoreAudience(undefined, { storeRoot, json: true }, deps(zero()))).toBe(0);
    expect(JSON.parse(out.join("")).repositories).toEqual([
      expect.objectContaining({ repository: "github.com/owner/repo", audiences: ["personal", "work"] }),
    ]);
    await expect(
      runStoreAudience("owner/repo", { storeRoot }, deps(zero())),
    ).rejects.toThrow(/exactly one of --allow/);
    await expect(
      runStoreAudience("owner/repo", { allow: "work", clear: true, storeRoot }, deps(zero())),
    ).rejects.toThrow(/exactly one of --allow/);
    await expect(
      runStoreAudience(undefined, { allow: "work", storeRoot }, deps(zero())),
    ).rejects.toThrow(/need a repository/);
    out.length = 0;
    expect(await runStoreAudience("owner/repo", { clear: true, storeRoot }, deps(zero()))).toBe(0);
    expect(out.join("")).toContain("github.com/owner/repo is no longer declared");
    out.length = 0;
    expect(await runStoreAudience(undefined, { storeRoot }, deps(zero()))).toBe(0);
    expect(out.join("")).toContain(`Store ${storeRoot}`);
    expect(out.join("")).toContain("No repository is declared for an audience");
  });
});

describe(`binding a vault that holds a declared repository (req ${REQ_AUD})`, () => {
  it(`FA3 @req:f4d7a278-f087-47d7-9267-495698d19991 a vault holding a repository declared for other audiences is not bound to another one — by bind, by fetch, after unbind --force`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "owner", "repo"), { recursive: true });
    // a work vault holds it legitimately
    expect(await runStoreBind({ vault, audience: "work", storeRoot }, deps(zero()))).toBe(0);
    expect(await runStoreUnbind({ vault, storeRoot, force: true }, deps(zero()))).toBe(0);
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/holds a repository declared for other audiences, so it cannot be bound to "personal": github\.com\/owner\/repo \(declared for "work"; found at /);
    const calls = zero();
    await expect(
      runStoreFetch("owner/other", { vault, audience: "personal", storeRoot }, deps(calls)),
    ).rejects.toThrow(/cannot be bound to "personal"/);
    expect(calls).toEqual(zero());
    expect(registryOf()[fs.realpathSync(vault)]).toBeUndefined();
  });

  it(`FA3b @req:f4d7a278-f087-47d7-9267-495698d19991 a parked copy counts as held; an undeclared folder does not`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.mkdirSync(path.join(vault, ".exocortex", "parked", "owner", "repo"), { recursive: true });
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/github\.com\/owner\/repo/);
    fs.rmSync(path.join(vault, ".exocortex"), { recursive: true });
    fs.mkdirSync(path.join(vault, "assetspaces", "owner", "other"), { recursive: true });
    expect(await runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero()))).toBe(0);
  });

  it(`FA4 @req:f4d7a278-f087-47d7-9267-495698d19991 a repository held through its watermark is checked on the host the watermark names`, async () => {
    await runStoreAudience("https://gitlab.corp/g/r", { allow: "work", storeRoot, platform: "gitlab" }, deps(zero()));
    const wm = path.join(vault, ".obsidian", "plugins", "exocortex");
    fs.mkdirSync(wm, { recursive: true });
    fs.mkdirSync(path.join(vault, "assetspaces", "g", "r"), { recursive: true });
    fs.writeFileSync(
      path.join(wm, "exosync-watermarks.local.json"),
      JSON.stringify({
        version: 1,
        repos: { "g/r#main": { lastSyncedSha: HEAD, rootTreeSha: TREE, files: [], host: "gitlab.corp" } },
      }),
    );
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/gitlab\.corp\/g\/r \(declared for "work"; found at /);
  });
});

describe(`held repositories — hosts, watermarks, declarations that cannot be read (req ${REQ_AUD})`, () => {
  const wmFile = (): string =>
    path.join(vault, ".obsidian", "plugins", "exocortex", "exosync-watermarks.local.json");
  const writeWm = (text: string): void => {
    fs.mkdirSync(path.dirname(wmFile()), { recursive: true });
    fs.writeFileSync(wmFile(), text);
  };

  it(`FA5 @req:f4d7a278-f087-47d7-9267-495698d19991 a watermark alone (an unmounted repository) is not held; a watermark that cannot be read refuses the bind`, async () => {
    await runStoreAudience("https://gitlab.corp/g/r", { allow: "work", storeRoot, platform: "gitlab" }, deps(zero()));
    writeWm(JSON.stringify({ version: 1, repos: { "g/r#main": { lastSyncedSha: HEAD, rootTreeSha: TREE, files: [], host: "gitlab.corp" } } }));
    expect(await runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero()))).toBe(0);
    expect(await runStoreUnbind({ vault, storeRoot, force: true }, deps(zero()))).toBe(0);
    fs.mkdirSync(path.join(vault, "assetspaces", "g", "r"), { recursive: true });
    writeWm("{ broken");
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/the watermark .* cannot be read .* fix it before binding the vault/);
  });

  it(`FA6 @req:f4d7a278-f087-47d7-9267-495698d19991 a folder's host comes from .gitmodules; a folder of unknown host matches the declarations of every host`, async () => {
    await runStoreAudience("https://gitlab.corp/g/r", { allow: "work", storeRoot, platform: "gitlab" }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "g", "r"), { recursive: true });
    fs.writeFileSync(
      path.join(vault, ".gitmodules"),
      '[submodule "assetspaces/g/r"]\n\tpath = assetspaces/g/r\n\turl = https://gitlab.corp/g/r\n',
    );
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/gitlab\.corp\/g\/r \(declared for "work"; found at /);
    fs.rmSync(path.join(vault, ".gitmodules"));
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/gitlab\.corp\/g\/r \(declared for "work"; found at /);
  });

  it(`FA7 @req:f4d7a278-f087-47d7-9267-495698d19991 store fetch refuses, before any request, while the declarations cannot be read`, async () => {
    fs.mkdirSync(storeRoot, { recursive: true });
    fs.writeFileSync(path.join(storeRoot, "repository-audiences.json"), "{ broken");
    const calls = zero();
    await expect(
      runStoreFetch("owner/repo", { audience: "work", storeRoot }, deps(calls)),
    ).rejects.toThrow(/repository audiences .* cannot be read/);
    expect(calls).toEqual(zero());
    expect(fs.existsSync(path.join(storeRoot, "work"))).toBe(false);
  });

  it(`FA8 @req:f4d7a278-f087-47d7-9267-495698d19991 a repository named with a .git suffix in any case is declared under its name, and the file stays readable`, async () => {
    expect(await runStoreAudience("owner/repo.GIT", { allow: "work", storeRoot }, deps(zero()))).toBe(0);
    out.length = 0;
    expect(await runStoreAudience(undefined, { storeRoot, json: true }, deps(zero()))).toBe(0);
    expect(JSON.parse(out.join("")).repositories.map((r: { repository: string }) => r.repository)).toEqual([
      "github.com/owner/repo",
    ]);
    await expect(
      storeContext(storeRoot).registry.declareRepository("github.com", "owner", "other.Git", ["work"]),
    ).rejects.toThrow(/\.git suffix/);
    expect(await runStoreAudience(undefined, { storeRoot }, deps(zero()))).toBe(0);
  });

  it(`F24 @req:842520ce-5b80-4e2c-ac3f-fe4daa704020 EXOCORTEX_STORE_LOCK_WAIT_MS bounds the wait for a live holder of the registry lock`, async () => {
    fs.mkdirSync(storeRoot, { recursive: true });
    fs.writeFileSync(
      path.join(storeRoot, "registry.lock"),
      JSON.stringify({ pid: process.ppid, purpose: "bind /x", since: new Date().toISOString(), nonce: "x-1" }),
    );
    const t0 = Date.now();
    await expect(
      runStoreBind(
        { vault, audience: "work", storeRoot },
        { ...deps(zero()), env: { EXOCORTEX_STORE_LOCK_WAIT_MS: "0" } as NodeJS.ProcessEnv },
      ),
    ).rejects.toThrow(/the registry is locked by pid/);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it(`FA4b @req:f4d7a278-f087-47d7-9267-495698d19991 a folder whose host is known is judged by that host alone`, async () => {
    await runStoreAudience("https://gitlab.corp/g/r", { allow: "work", storeRoot, platform: "gitlab" }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "g", "r"), { recursive: true });
    writeWm(JSON.stringify({ version: 1, repos: { "g/r#main": { lastSyncedSha: HEAD, rootTreeSha: TREE, files: [] } } }));
    // the vault holds github.com/g/r — not the declared gitlab.corp/g/r
    expect(await runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero()))).toBe(0);
  });

  it(`FA9 @req:f4d7a278-f087-47d7-9267-495698d19991 a repository mounted under another folder name (--folder) is held under the name its URL gives`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "tb", "ns"), { recursive: true });
    fs.writeFileSync(path.join(vault, "assetspaces", "tb", "ns", "a.md"), "x");
    fs.writeFileSync(
      path.join(vault, ".gitmodules"),
      '[submodule "assetspaces/tb"]\n\tpath = assetspaces/tb\n\turl = https://github.com/owner/repo\n',
    );
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/github\.com\/owner\/repo \(declared for "work"; found at assetspaces\/tb \(\.gitmodules\)\)/);
  });

  it(`FA9b @req:f4d7a278-f087-47d7-9267-495698d19991 a .gitmodules entry whose folder is gone (an unmounted repository) is not held`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.writeFileSync(
      path.join(vault, ".gitmodules"),
      '[submodule "assetspaces/tb"]\n\tpath = assetspaces/tb\n\turl = https://github.com/owner/repo\n',
    );
    expect(await runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero()))).toBe(0);
  });

  it(`FA10 @req:f4d7a278-f087-47d7-9267-495698d19991 a folder that is a link to a folder is held like a folder`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "fa10-"));
    fs.mkdirSync(path.join(vault, "assetspaces", "owner"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(vault, "assetspaces", "owner", "repo"));
    try {
      await expect(
        runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
      ).rejects.toThrow(/github\.com\/owner\/repo \(declared for "work"; found at assetspaces\/owner\/repo \(folder\)\)/);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it(`FA11 @req:f4d7a278-f087-47d7-9267-495698d19991 a .gitmodules URL of GitHub by another host name or port is the GitHub repository`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "tb", "ns"), { recursive: true });
    fs.writeFileSync(
      path.join(vault, ".gitmodules"),
      '[submodule "assetspaces/tb"]\n\tpath = assetspaces/tb\n\turl = ssh://git@ssh.github.com:443/owner/repo.git\n',
    );
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/github\.com\/owner\/repo \(declared for "work"; found at assetspaces\/tb \(\.gitmodules\)\)/);
  });

  it(`FA11d @req:f4d7a278-f087-47d7-9267-495698d19991 quoted .gitmodules values and a comment after them are read`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "tb", "ns"), { recursive: true });
    fs.writeFileSync(
      path.join(vault, ".gitmodules"),
      '[submodule "assetspaces/tb"]\n\tpath = "assetspaces/tb"\n\turl = "https://github.com/owner/repo" ; mounted by hand\n',
    );
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/github\.com\/owner\/repo \(declared for "work"; found at assetspaces\/tb \(\.gitmodules\)\)/);
  });

  it(`FA11b @req:f4d7a278-f087-47d7-9267-495698d19991 a folder is judged by its own name even when a stale .gitmodules entry names another repository`, async () => {
    await runStoreAudience("owner/repo", { allow: "work", storeRoot }, deps(zero()));
    fs.mkdirSync(path.join(vault, "assetspaces", "owner", "repo"), { recursive: true });
    fs.writeFileSync(
      path.join(vault, ".gitmodules"),
      '[submodule "assetspaces/owner/repo"]\n\tpath = assetspaces/owner/repo\n\turl = https://github.com/owner/other\n',
    );
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/github\.com\/owner\/repo \(declared for "work"; found at assetspaces\/owner\/repo \(folder\)\)/);
  });

  it(`FA11c @req:f4d7a278-f087-47d7-9267-495698d19991 a .gitmodules that cannot be read refuses the bind`, async () => {
    fs.mkdirSync(path.join(vault, ".gitmodules"));
    await expect(
      runStoreBind({ vault, audience: "personal", storeRoot }, deps(zero())),
    ).rejects.toThrow(/\.gitmodules cannot be read .* fix it before binding the vault/);
  });
});
