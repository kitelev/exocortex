/**
 * ExoSync outbox flush × R5 secret scan (ems__Bug 87faf4ff).
 *
 * A keep-local / merged resolution waits in the device-local outbox and goes to
 * the remote on the next sync (`SyncEngine.flushOutbox`). The main push loop
 * never ships a file that carries a credential (R5, req 526fc6a8; GitLab token
 * families — req 90220a12); before this fix the outbox flush committed the
 * chosen content without the scan, so a resolution that carried a token went
 * to the remote.
 *
 * Production shape: the REAL SyncEngine + REAL QuarantineResolver + REAL
 * device-local conflict cache and outbox, over both stands — FakeGitHubRepo
 * (GitHub REST, real blob SHAs) and FakeGitLabRepo (GitLab REST v4 through the
 * production `gitLabRemoteFor` provider). The resolutions are produced by the
 * resolver, never hand-built.
 */

import { describe, expect, it } from "@jest/globals";
import * as yaml from "js-yaml";
import {
  GatedStructuredMerger,
  LocalConflictCacheStore,
  LocalOutboxStore,
  QuarantineResolver,
  StructuredMerger,
  SyncEngine,
  gitLabRemoteFor,
  type MergeLayerPort,
  type YamlCodec,
  type SyncRepoSpec,
  type WatermarkFileIO,
} from "../../../../src";
import {
  FakeGitHubRepo,
  FakeLocalFiles,
  FakeWatermarkStore,
  alwaysMaterialized,
  mdAsset,
  sha1Hex,
} from "./fakeGitHub";
import { FakeGitLabRepo } from "./fakeGitLab";
import { standTransport } from "./remote/gitlabStandTransport";

const REQ = "@req:90220a12-6e9a-43d6-b391-ee53edbc63b2";

function memIO(): WatermarkFileIO {
  let content: string | null = null;
  return {
    async read(): Promise<string | null> {
      return content;
    },
    async writeAtomic(c: string): Promise<void> {
      content = c;
    },
  };
}

/** Built at run time — no credential-shaped literal sits in the source. */
const GITHUB_PAT = `ghp_${"a1B2".repeat(10)}`;
const GITLAB_PAT = `glpat-${"x9Y8".repeat(6)}`;
/** A second shape per stand: a fine-grained GitHub token, a non-glpat GitLab family. */
const GITHUB_FINE_GRAINED = `github_pat_${"A1b2".repeat(6)}_${"C3d4".repeat(15)}`;
const GITLAB_DEPLOY_TOKEN = `gldt-${"k7L6".repeat(6)}`;

const PRIVATE_KEY_HEADER = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");

const SECRET_FILE = "assets/secret.md";
const SECRET2_FILE = "assets/secret2.md";
const CLEAN_FILE = "assets/clean.md";

/** Always-quarantine merge layer → a deterministic asset-mode conflict. */
const forceQuarantine: MergeLayerPort = {
  resolve: async () => ({ action: "quarantine", reason: "unmergeable (test)" }),
};

/** The production merge layer, as the CLI wires it (exosync-sync.ts). */
const codec: YamlCodec = {
  parse: (t) => yaml.load(t, { schema: yaml.CORE_SCHEMA }),
  stringify: (v) => yaml.dump(v, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};
const realMerger = (): MergeLayerPort => new GatedStructuredMerger(new StructuredMerger(codec));

/** A five-line asset in the form the merge layer prints (no quotes). */
function doc(uid: string, first = "line one", last = "line five"): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: Asset ${uid}\n---\n\n${first}\n\nline two\n\nline three\n\nline four\n\n${last}\n`;
}

interface Stand {
  spec: SyncRepoSpec;
  headText(path: string): string | undefined;
  headSha(): string | undefined;
  commitDirect(files: Record<string, string>): void;
  /** GitHub only: commit `files` right after the outbox flush read the head, so the batch CAS aborts. */
  raceNextFlush?(files: Record<string, string>): void;
  deps(): Pick<ConstructorParameters<typeof SyncEngine>[0], "transport" | "remoteFor">;
}

function githubStand(files: Record<string, string>): Stand {
  const gh = new FakeGitHubRepo(files);
  return {
    spec: gh.spec(),
    headText: (p) => gh.headFiles().get(p),
    headSha: () => gh.headSha(),
    commitDirect: (f) => {
      gh.commitDirect("main", f, "another device");
    },
    deps: () => ({ transport: gh.transport() }),
    raceNextFlush: (f) => {
      // Call #1 = the flush's head read, #2 = restCreateCommit's own ref read.
      let calls = 0;
      gh.onGetRef = (): void => {
        if (++calls === 2) {
          gh.onGetRef = undefined;
          gh.commitDirect("main", f, "device C in-window");
        }
      };
    },
  };
}

function gitlabStand(files: Record<string, string>): Stand {
  const stand = new FakeGitLabRepo(files);
  return {
    spec: {
      owner: "group",
      repo: "repo",
      branch: "main",
      repoKey: "group/repo#main",
      localPath: "assetspaces/group/repo",
    },
    headText: (p) => stand.headText(p),
    headSha: () => stand.headSha(),
    commitDirect: (f) => {
      stand.commitDirect(f, "another device");
    },
    deps: () => ({
      transport: standTransport((url, init) => stand.fetch(url, init)),
      remoteFor: gitLabRemoteFor({ host: stand.host }),
    }),
  };
}

/**
 * Bootstrap, quarantine `paths` (remote and local both edited), resolve each
 * to the given local content — the resolutions then wait in the outbox.
 */
async function resolvedInOutbox(
  make: (files: Record<string, string>) => Stand,
  locals: Record<string, string>,
  opts: {
    mergeLayer?: MergeLayerPort;
    base?: Record<string, string>;
    remote?: Record<string, string>;
    /** Content resolved as `merged` instead of `local`, per path. */
    merged?: Record<string, string>;
  } = {},
) {
  const base: Record<string, string> = {};
  let n = 0;
  for (const p of Object.keys(locals)) base[p] = opts.base?.[p] ?? mdAsset(`u${++n}`, "base body");
  const stand = make(base);
  const cache = new LocalConflictCacheStore({ io: memIO() });
  const outbox = new LocalOutboxStore({ io: memIO() });
  const watermarks = new FakeWatermarkStore();
  const disk = new FakeLocalFiles({ ...base });
  const engine = new SyncEngine({
    ...stand.deps(),
    watermarkStore: watermarks,
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => disk,
    sha1: sha1Hex,
    quarantine: cache,
    outbox,
    mergeLayer: opts.mergeLayer ?? forceQuarantine,
  });
  const resolver = new QuarantineResolver({
    ...stand.deps(),
    watermarkStore: watermarks,
    localFilesFor: () => disk,
    sha1: sha1Hex,
    conflictCache: cache,
    outbox,
  });
  expect((await engine.sync(stand.spec)).status).toBe("synced");
  const remoteEdits: Record<string, string> = {};
  n = 0;
  for (const p of Object.keys(locals)) remoteEdits[p] = opts.remote?.[p] ?? mdAsset(`u${++n}`, "REMOTE edit");
  stand.commitDirect(remoteEdits);
  for (const [p, c] of Object.entries(locals)) disk.files.set(p, c);
  expect((await engine.sync(stand.spec)).quarantinedCount).toBe(Object.keys(locals).length);
  for (const p of Object.keys(locals)) {
    const m = opts.merged?.[p];
    const r = await resolver.resolve(stand.spec, p, m !== undefined ? { take: "merged", content: m } : { take: "local" });
    expect(r.awaitingPush).toBe(true);
  }
  expect(await outbox.listForRepo(stand.spec.repoKey)).toHaveLength(Object.keys(locals).length);
  return { stand, engine, resolver, outbox, cache, disk, remoteEdits };
}

const PLATFORMS: Array<{
  id: string;
  name: string;
  make: (f: Record<string, string>) => Stand;
  secret: string;
  kind: string;
  secret2: string;
}> = [
  { id: "h", name: "GitHub", make: githubStand, secret: GITHUB_PAT, kind: "github-token", secret2: GITHUB_FINE_GRAINED },
  { id: "l", name: "GitLab", make: gitlabStand, secret: GITLAB_PAT, kind: "gitlab-token", secret2: GITLAB_DEPLOY_TOKEN },
];

describe("ExoSync outbox flush runs the R5 secret scan (ems__Bug 87faf4ff)", () => {
  // Axis ids carry the stand: O1h = GitHub, O1l = GitLab.
  for (const { id, name, make, secret, kind, secret2 } of PLATFORMS) {
    it(`O1${id} ${REQ} ${name}: a resolution that carries a ${kind} is NOT pushed, the clean one in the same batch is`, async () => {
      const secretLocal = mdAsset("u1", `keep mine — token: ${secret}`);
      const secret2Local = mdAsset("u3", `keep mine too — token: ${secret2}`);
      const cleanLocal = mdAsset("u2", "a clean local edit");
      const s = await resolvedInOutbox(make, {
        [SECRET_FILE]: secretLocal,
        [CLEAN_FILE]: cleanLocal,
        [SECRET2_FILE]: secret2Local,
      });

      const r = await s.engine.sync(s.stand.spec);

      // The clean resolution ships; neither secret one does (two token shapes).
      expect(r.outboxPushedCount).toBe(1);
      expect(s.stand.headText(CLEAN_FILE)).toBe(cleanLocal);
      expect(s.stand.headText(SECRET_FILE)).toBe(s.remoteEdits[SECRET_FILE]);
      expect(s.stand.headText(SECRET2_FILE)).toBe(s.remoteEdits[SECRET2_FILE]);
      // Security floor: no raw token is in any remote file.
      for (const p of [SECRET_FILE, CLEAN_FILE, SECRET2_FILE]) {
        expect(s.stand.headText(p) ?? "").not.toContain(secret);
        expect(s.stand.headText(p) ?? "").not.toContain(secret2);
      }
    });

    it(`O2${id} ${REQ} ${name}: the skip is named (path + ${kind}), never the token`, async () => {
      // Two kinds in one resolution — the line names every kind, not the first.
      const s = await resolvedInOutbox(make, {
        [SECRET_FILE]: mdAsset("u1", `keep mine — token: ${secret}\n\n${PRIVATE_KEY_HEADER}`),
      });

      const r = await s.engine.sync(s.stand.spec);
      const warned = r.warnings.join("\n");
      const line = r.warnings.find((w) => w.includes("secret-scan") && w.includes("outbox"));
      expect(line).toBeDefined();
      expect(line).toContain(SECRET_FILE);
      expect(line).toContain(kind);
      expect(line).toContain("private-key");
      expect(warned).not.toContain(secret);
    });

    it(`O3${id} ${REQ} ${name}: the secret resolution leaves the outbox and its conflict is open again (choice kept on disk)`, async () => {
      const secretLocal = mdAsset("u1", `keep mine — token: ${secret}`);
      const s = await resolvedInOutbox(make, { [SECRET_FILE]: secretLocal });
      const headBefore = s.stand.headSha();

      const r = await s.engine.sync(s.stand.spec);

      // Nothing pushed at all — no commit for the only (secret) resolution.
      expect(r.outboxPushedCount ?? 0).toBe(0);
      expect(s.stand.headSha()).toBe(headBefore);
      // Out of the outbox (it would never ship) — the conflict surfaces again.
      expect(await s.outbox.listForRepo(s.stand.spec.repoKey)).toHaveLength(0);
      const open = await s.resolver.listOpenConflicts([s.stand.spec]);
      expect(open.map((c) => c.path)).toEqual([SECRET_FILE]);
      // The user's choice stays on disk, untouched.
      expect(s.disk.files.get(SECRET_FILE)).toBe(secretLocal);
    });
  }

  it(`O4 ${REQ} once the token is removed and the conflict resolved again, the resolution ships`, async () => {
    const s = await resolvedInOutbox(githubStand, {
      [SECRET_FILE]: mdAsset("u1", `keep mine — token: ${GITHUB_PAT}`),
    });
    await s.engine.sync(s.stand.spec); // skipped, conflict re-surfaces

    const fixed = mdAsset("u1", "keep mine — token removed");
    s.disk.files.set(SECRET_FILE, fixed);
    const res = await s.resolver.resolve(s.stand.spec, SECRET_FILE, { take: "local" });
    expect(res.awaitingPush).toBe(true);

    const r = await s.engine.sync(s.stand.spec);
    expect(r.outboxPushedCount).toBe(1);
    expect(s.stand.headText(SECRET_FILE)).toBe(fixed);
  });
  it(`O5 ${REQ} a merged resolution with a token that then merges cleanly stays local: no conflict, the main push scan holds it`, async () => {
    // Production merge layer. The conflict (both sides edited line one) is
    // resolved as `merged`: the remote's line one plus a token in line five.
    // Out of the outbox, the path merges cleanly (line one agrees, line five
    // only changed locally) — no conflict to open; the main loop's own scan
    // keeps the file off the remote.
    const merged = doc("u1", "line one REMOTE", `line five — token: ${GITHUB_PAT}`);
    const s = await resolvedInOutbox(
      githubStand,
      { [SECRET_FILE]: doc("u1", "line one LOCAL") },
      {
        mergeLayer: realMerger(),
        base: { [SECRET_FILE]: doc("u1") },
        remote: { [SECRET_FILE]: doc("u1", "line one REMOTE") },
        merged: { [SECRET_FILE]: merged },
      },
    );

    const r = await s.engine.sync(s.stand.spec);

    expect(r.outboxPushedCount ?? 0).toBe(0);
    expect(s.stand.headText(SECRET_FILE)).toBe(doc("u1", "line one REMOTE"));
    expect(await s.outbox.listForRepo(s.stand.spec.repoKey)).toHaveLength(0);
    expect(s.disk.files.get(SECRET_FILE)).toBe(merged);
    // No conflict was re-derived — and none is claimed.
    expect(await s.resolver.listOpenConflicts([s.stand.spec])).toHaveLength(0);
    const outboxLine = r.warnings.find((w) => w.includes("secret-scan") && w.includes("outbox"));
    expect(outboxLine).toBeDefined();
    // The exact conditional wording — no unconditional «conflict opens again».
    expect(outboxLine).toContain("(a conflict opens again, a clean merge stays local, held by the push scan)");
    // The main loop's scan skipped the file from its push.
    expect(r.warnings.some((w) => /secret-scan \(R5\): skipped/.test(w) && w.includes(SECRET_FILE))).toBe(true);
  });

  it(`O6 ${REQ} the batch commit is refused: the clean resolution stays queued, only the secret one left the outbox`, async () => {
    const s = await resolvedInOutbox(githubStand, {
      [SECRET_FILE]: mdAsset("u1", `keep mine — token: ${GITHUB_PAT}`),
      [CLEAN_FILE]: mdAsset("u2", "a clean local edit"),
    });
    s.stand.raceNextFlush?.({ "assets/other.md": mdAsset("u9", "another device") });

    const r = await s.engine.sync(s.stand.spec);

    expect(r.outboxPushedCount ?? 0).toBe(0);
    const queued = (await s.outbox.listForRepo(s.stand.spec.repoKey)).map((e) => e.path);
    expect(queued).toEqual([CLEAN_FILE]);
  });

  it(`O7 ${REQ} a push-only run: the secret resolution is not marked resolved — the cached conflict versions stay`, async () => {
    const s = await resolvedInOutbox(githubStand, {
      [SECRET_FILE]: mdAsset("u1", `keep mine — token: ${GITHUB_PAT}`),
    });

    await s.engine.sync(s.stand.spec, "push");

    expect(await s.outbox.listForRepo(s.stand.spec.repoKey)).toHaveLength(0);
    const cached = await s.cache.get(s.stand.spec.repoKey, SECRET_FILE);
    expect(cached).not.toBeNull();
    expect(cached?.remoteContent).toBe(s.remoteEdits[SECRET_FILE]);
  });
});
