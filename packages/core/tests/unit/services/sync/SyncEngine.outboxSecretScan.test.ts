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
import {
  LocalConflictCacheStore,
  LocalOutboxStore,
  QuarantineResolver,
  SyncEngine,
  gitLabRemoteFor,
  type MergeLayerPort,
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

const SECRET_FILE = "assets/secret.md";
const CLEAN_FILE = "assets/clean.md";

/** Always-quarantine merge layer → a deterministic asset-mode conflict. */
const forceQuarantine: MergeLayerPort = {
  resolve: async () => ({ action: "quarantine", reason: "unmergeable (test)" }),
};

interface Stand {
  spec: SyncRepoSpec;
  headText(path: string): string | undefined;
  headSha(): string | undefined;
  commitDirect(files: Record<string, string>): void;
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
) {
  const base: Record<string, string> = {};
  let n = 0;
  for (const p of Object.keys(locals)) base[p] = mdAsset(`u${++n}`, "base body");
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
    mergeLayer: forceQuarantine,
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
  for (const p of Object.keys(locals)) remoteEdits[p] = mdAsset(`u${++n}`, "REMOTE edit");
  stand.commitDirect(remoteEdits);
  for (const [p, c] of Object.entries(locals)) disk.files.set(p, c);
  expect((await engine.sync(stand.spec)).quarantinedCount).toBe(Object.keys(locals).length);
  for (const p of Object.keys(locals)) {
    const r = await resolver.resolve(stand.spec, p, { take: "local" });
    expect(r.awaitingPush).toBe(true);
  }
  expect(await outbox.listForRepo(stand.spec.repoKey)).toHaveLength(Object.keys(locals).length);
  return { stand, engine, resolver, outbox, disk, remoteEdits };
}

const PLATFORMS: Array<{ id: string; name: string; make: (f: Record<string, string>) => Stand; secret: string; kind: string }> = [
  { id: "h", name: "GitHub", make: githubStand, secret: GITHUB_PAT, kind: "github-token" },
  { id: "l", name: "GitLab", make: gitlabStand, secret: GITLAB_PAT, kind: "gitlab-token" },
];

describe("ExoSync outbox flush runs the R5 secret scan (ems__Bug 87faf4ff)", () => {
  // Axis ids carry the stand: O1h = GitHub, O1l = GitLab.
  for (const { id, name, make, secret, kind } of PLATFORMS) {
    it(`O1${id} ${REQ} ${name}: a resolution that carries a ${kind} is NOT pushed, the clean one in the same batch is`, async () => {
      const secretLocal = mdAsset("u1", `keep mine — token: ${secret}`);
      const cleanLocal = mdAsset("u2", "a clean local edit");
      const s = await resolvedInOutbox(make, { [SECRET_FILE]: secretLocal, [CLEAN_FILE]: cleanLocal });

      const r = await s.engine.sync(s.stand.spec);

      // The clean resolution ships; the secret one does not.
      expect(r.outboxPushedCount).toBe(1);
      expect(s.stand.headText(CLEAN_FILE)).toBe(cleanLocal);
      expect(s.stand.headText(SECRET_FILE)).toBe(s.remoteEdits[SECRET_FILE]);
      // Security floor: the raw token is in no remote file.
      for (const p of [SECRET_FILE, CLEAN_FILE]) {
        expect(s.stand.headText(p) ?? "").not.toContain(secret);
      }
    });

    it(`O2${id} ${REQ} ${name}: the skip is named (path + ${kind}), never the token`, async () => {
      const s = await resolvedInOutbox(make, {
        [SECRET_FILE]: mdAsset("u1", `keep mine — token: ${secret}`),
      });

      const r = await s.engine.sync(s.stand.spec);
      const warned = r.warnings.join("\n");
      const line = r.warnings.find((w) => w.includes("secret-scan") && w.includes("outbox"));
      expect(line).toBeDefined();
      expect(line).toContain(SECRET_FILE);
      expect(line).toContain(kind);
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
});
