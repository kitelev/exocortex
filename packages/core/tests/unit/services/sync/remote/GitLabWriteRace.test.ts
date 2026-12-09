/**
 * Writer race on GitLab, through the sync engine (req
 * 8df8c12c-d514-4ece-bf48-91fc2720f811, RFC abf58840 §Ч2 «Две ветки гонки»;
 * AC3).
 *
 * Two clients — two production `SyncEngine`s over the production GitLab
 * provider — share one `FakeGitLabRepo` stand. Client A's whole sync runs
 * INSIDE client B's write, right before B's `POST repository/commits` reaches
 * the stand: the exact window between B reading the head and B committing.
 *
 *  - same file ⇒ the stand refuses B (`last_commit_id`), the provider says
 *    `race`, B re-reads, merges and commits again (D16);
 *  - different files ⇒ B's commit lands on top of A's — the race window
 *    after the commit: a warning, the watermark not advanced, the next sync
 *    pulls A's change;
 *  - create-create and update-against-delete ⇒ `race`; no version is lost.
 *
 * Mutants: GitLabWriteRace.engine.spec.json, GitLabWriteRace.provider.spec.json.
 */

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
  type SyncRepoSpec,
  type WatermarkFileIO,
  type YamlCodec,
} from "../../../../../src";
import { FakeGitLabRepo } from "../fakeGitLab";
import { FakeLocalFiles, FakeWatermarkStore, alwaysMaterialized, sha1Hex } from "../fakeGitHub";
import { standTransport, type FetchLike } from "./gitlabStandTransport";

const REQ = "@req:8df8c12c-d514-4ece-bf48-91fc2720f811";

const codec: YamlCodec = {
  parse: (t) => yaml.load(t, { schema: yaml.CORE_SCHEMA }),
  stringify: (v) => yaml.dump(v, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

const SPEC: SyncRepoSpec = {
  owner: "group",
  repo: "repo",
  branch: "main",
  repoKey: "group/repo#main",
  localPath: "assetspaces/group/repo",
};

/**
 * An asset whose body has five lines far enough apart to merge line edits; its
 * frontmatter is in the form the merge layer prints (no quotes), so a merged
 * file compares byte for byte.
 */
function doc(uid: string, first = "line one", last = "line five"): string {
  return `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: Asset ${uid}\n---\n\n${first}\n\nline two\n\nline three\n\nline four\n\n${last}\n`;
}

/** A local file's text ("" when absent or binary). */
const text = (v: unknown): string => (typeof v === "string" ? v : "");

interface Client {
  engine: SyncEngine;
  local: FakeLocalFiles;
  /** Run `hook` once, right before this client's next commit request reaches the stand. */
  beforeNextCommit(hook: () => Promise<void>): void;
  /** Commit requests this client sent. */
  posts: number;
}

function client(stand: FakeGitLabRepo, files: Record<string, string>): Client {
  const local = new FakeLocalFiles(files);
  let hook: (() => Promise<void>) | undefined;
  const c: Client = {
    engine: undefined as unknown as SyncEngine,
    local,
    beforeNextCommit(h) {
      hook = h;
    },
    posts: 0,
  };
  const fetchImpl: FetchLike = async (url, init) => {
    if (init.method === "POST" && url.endsWith("/repository/commits")) {
      c.posts++;
      const h = hook;
      hook = undefined;
      if (h !== undefined) await h();
    }
    return stand.fetch(url, init);
  };
  c.engine = new SyncEngine({
    transport: standTransport(fetchImpl),
    watermarkStore: new FakeWatermarkStore(),
    materializationCheck: alwaysMaterialized(),
    localFilesFor: () => local,
    sha1: sha1Hex,
    // The production merge layer, as the CLI wires it (exosync-sync.ts).
    mergeLayer: new GatedStructuredMerger(new StructuredMerger(codec)),
    // The production remote factory: one provider per repository per run.
    remoteFor: gitLabRemoteFor({ host: stand.host }),
  });
  return c;
}

async function twoClients(files: Record<string, string>): Promise<{ stand: FakeGitLabRepo; a: Client; b: Client }> {
  const stand = new FakeGitLabRepo(files);
  const a = client(stand, files);
  const b = client(stand, files);
  expect((await a.engine.sync(SPEC)).status).toBe("synced");
  expect((await b.engine.sync(SPEC)).status).toBe("synced");
  return { stand, a, b };
}

/**
 * A keep-local resolution waiting in the outbox of a GitLab-bound engine:
 * FILE quarantined (local vs remote edit), resolved to the local version.
 * `failHead` makes every later HEAD request answer HTTP 500.
 */
async function outboxReady(extra: Record<string, string> = {}) {
  const FILE = "assets/a.md";
  const stand = new FakeGitLabRepo({ [FILE]: doc("u1"), ...extra });
  const memIO = (): WatermarkFileIO => {
    let content: string | null = null;
    return { read: async () => content, writeAtomic: async (c: string) => { content = c; } };
  };
  const cache = new LocalConflictCacheStore({ io: memIO() });
  const outbox = new LocalOutboxStore({ io: memIO() });
  const watermarks = new FakeWatermarkStore();
  const disk = new FakeLocalFiles({ [FILE]: doc("u1"), ...extra });
  const remoteFor = gitLabRemoteFor({ host: stand.host });
  const quarantineAll: MergeLayerPort = { resolve: async () => ({ action: "quarantine", reason: "test" }) };
  const flags = { failHead: false };
  const transport = standTransport((url, init) =>
    flags.failHead && init.method === "HEAD" ? Promise.resolve(new Response(null, { status: 500 })) : stand.fetch(url, init),
  );
  const engine = new SyncEngine({
    transport, watermarkStore: watermarks, materializationCheck: alwaysMaterialized(), localFilesFor: () => disk,
    sha1: sha1Hex, quarantine: cache, outbox, mergeLayer: quarantineAll, remoteFor,
  });
  const resolver = new QuarantineResolver({
    transport, watermarkStore: watermarks, localFilesFor: () => disk, sha1: sha1Hex, conflictCache: cache, outbox, remoteFor,
  });
  expect((await engine.sync(SPEC)).status).toBe("synced");
  stand.commitDirect({ [FILE]: doc("u1", "remote edit") });
  disk.files.set(FILE, doc("u1", "local edit"));
  expect((await engine.sync(SPEC)).quarantinedCount).toBe(1);
  await resolver.resolve(SPEC, FILE, { take: "local" });
  expect(await outbox.listForRepo(SPEC.repoKey)).toHaveLength(1);
  return { FILE, stand, outbox, engine, flags };
}

describe("GitLab writer race through the sync engine (req 8df8c12c, AC3)", () => {
  it(`W1 ${REQ} one file, two clients: the second gets race, merges and commits again — both edits on the branch`, async () => {
    const { stand, a, b } = await twoClients({ "a.md": doc("u1") });
    a.local.files.set("a.md", doc("u1", "line one by A"));
    b.local.files.set("a.md", doc("u1", "line one", "line five by B"));
    b.beforeNextCommit(async () => {
      expect((await a.engine.sync(SPEC, "push")).status).toBe("synced");
    });

    const out = await b.engine.sync(SPEC);

    expect(out.status).toBe("synced");
    expect(out.warnings.join("\n")).toMatch(/non-fast-forward push \(attempt 1\//);
    expect(b.posts).toBe(2);
    const merged = doc("u1", "line one by A", "line five by B");
    expect(stand.headText("a.md")).toBe(merged);
    expect(b.local.files.get("a.md")).toBe(merged);
  });

  it(`W2 ${REQ} different files: the second commit lands on top of the first — race-window warning, watermark kept, the next sync pulls the other edit`, async () => {
    const { stand, a, b } = await twoClients({ "a.md": doc("u1"), "b.md": doc("u2") });
    const before = stand.headSha()!;
    a.local.files.set("b.md", doc("u2", "line one by A"));
    b.local.files.set("a.md", doc("u1", "line one by B"));
    let aCommit = "";
    b.beforeNextCommit(async () => {
      expect((await a.engine.sync(SPEC, "push")).status).toBe("synced");
      aCommit = stand.headSha()!;
    });

    const out = await b.engine.sync(SPEC, "push");

    expect(out.status).toBe("synced");
    expect(b.posts).toBe(1);
    expect(aCommit).not.toBe(before);
    expect(stand.store.commit(stand.headSha()!)!.parents).toEqual([aCommit]);
    expect(out.warnings.join("\n")).toMatch(/race-window/);
    expect(stand.headText("a.md")).toBe(doc("u1", "line one by B"));
    expect(stand.headText("b.md")).toBe(doc("u2", "line one by A"));

    const next = await b.engine.sync(SPEC);
    expect(next.status).toBe("synced");
    expect(b.local.files.get("b.md")).toBe(doc("u2", "line one by A"));
    expect(b.local.files.get("a.md")).toBe(doc("u1", "line one by B"));
  });

  it(`W3 ${REQ} create-create: the second client's create is refused as race — neither version of the file is lost`, async () => {
    const { stand, a, b } = await twoClients({ "a.md": doc("u1") });
    const theirs = doc("u-n", "created by A");
    const mine = doc("u-n", "line one", "created by B");
    a.local.files.set("n.md", theirs);
    b.local.files.set("n.md", mine);
    b.beforeNextCommit(async () => {
      expect((await a.engine.sync(SPEC, "push")).status).toBe("synced");
    });

    const out = await b.engine.sync(SPEC);

    expect(out.status).toBe("synced");
    expect(out.warnings.join("\n")).toMatch(/non-fast-forward push \(attempt 1\//);
    // Two versions with no common base overlap ⇒ the merge layer quarantines
    // the path: A's version stays on the branch, B's stays on B's disk.
    expect(out.quarantinedPaths).toEqual(["n.md"]);
    expect(stand.headText("n.md")).toBe(theirs);
    expect(text(b.local.files.get("n.md"))).toBe(mine);
  });

  it(`W4 ${REQ} update against delete: the edit of a file another client deleted is refused as race — the edit is not lost`, async () => {
    const { stand, a, b } = await twoClients({ "a.md": doc("u1"), "keep.md": doc("u2") });
    a.local.files.delete("a.md");
    b.local.files.set("a.md", doc("u1", "line one by B"));
    b.beforeNextCommit(async () => {
      expect((await a.engine.sync(SPEC, "push")).status).toBe("synced");
    });

    const out = await b.engine.sync(SPEC);

    expect(out.status).toBe("synced");
    expect(out.warnings.join("\n")).toMatch(/non-fast-forward push \(attempt 1\//);
    // delete-vs-modify ⇒ quarantine: the branch keeps A's deletion, B's edit
    // stays on B's disk for the user's decision.
    expect(out.quarantinedPaths).toEqual(["a.md"]);
    expect(stand.headText("a.md")).toBeUndefined();
    expect(text(b.local.files.get("a.md"))).toBe(doc("u1", "line one by B"));
  });
  it(`W5 ${REQ} the engine hands the tree it read to the provider — a push lists the head tree once, never twice, and probes no path`, async () => {
    const stand = new FakeGitLabRepo({ "a.md": doc("u1"), "b.md": doc("u2") });
    const c = client(stand, { "a.md": doc("u1"), "b.md": doc("u2") });
    expect((await c.engine.sync(SPEC)).status).toBe("synced");
    c.local.files.set("a.md", doc("u1", "edited"));
    const before = stand.requests.length;

    const out = await c.engine.sync(SPEC, "push");

    expect(out.status).toBe("synced");
    const run = stand.requests.slice(before);
    const post = run.findIndex((r) => r.method === "POST");
    expect(run.filter((r) => r.method === "POST")).toHaveLength(1);
    // Up to the commit: the one listing the engine made (fast path) — the
    // provider decided create/update from it instead of listing again.
    expect(run.slice(0, post).filter((r) => r.path.includes("/repository/tree?")).length).toBe(1);
    expect(run.slice(0, post).filter((r) => r.method === "HEAD")).toHaveLength(0);
    expect(stand.headText("a.md")).toBe(doc("u1", "edited"));
  });
  it(`W6 ${REQ} delete against an edit: the deletion of a file another client changed is refused as race — the edit is not lost`, async () => {
    const { stand, a, b } = await twoClients({ "a.md": doc("u1"), "keep.md": doc("u2") });
    a.local.files.set("a.md", doc("u1", "line one by A"));
    b.local.files.delete("a.md");
    b.beforeNextCommit(async () => {
      expect((await a.engine.sync(SPEC, "push")).status).toBe("synced");
    });

    const out = await b.engine.sync(SPEC);

    expect(out.warnings.join("\n")).toMatch(/non-fast-forward push \(attempt 1\//);
    expect(stand.headText("a.md")).toBe(doc("u1", "line one by A"));
  });

  it(`W7 ${REQ} the outbox on GitLab: a commit of the same path between the server's check and its commit is named per path (no branch compare-and-swap)`, async () => {
    const { FILE, stand, outbox, engine } = await outboxReady();
    // Another client commits the same path after GitLab's last_commit_id check.
    let concurrent = "";
    stand.onAfterValidate = () => {
      stand.onAfterValidate = undefined;
      concurrent = stand.commitDirect({ [FILE]: doc("u1", "in the window") });
    };
    const before = stand.requests.length;
    const flush = await engine.sync(SPEC);
    const run = stand.requests.slice(before);
    const post = run.findIndex((r) => r.method === "POST");

    expect(concurrent).not.toBe("");
    expect(stand.headText(FILE)).toBe(doc("u1", "local edit"));
    expect(flush.warnings.join("\n")).toContain(
      `race-window: concurrent commit ${concurrent} changed ${FILE} between the outbox check`,
    );
    // The flush hands the tree it read for its TOCTOU check to the provider: no
    // probe before the commit; after it, the parent is asked for the one path.
    expect(run.slice(0, post).filter((r) => r.method === "HEAD")).toHaveLength(0);
    expect(run.slice(post).some((r) => r.method === "HEAD" && r.path.endsWith(`?ref=${concurrent}`))).toBe(true);
    expect(await outbox.listForRepo(SPEC.repoKey)).toHaveLength(0);
  });

  it(`W9 ${REQ} the outbox on GitLab: a commit of ANOTHER path in the window is not named — no false race-window line, the resolution lands`, async () => {
    const OTHER = "assets/other.md";
    const { FILE, stand, outbox, engine } = await outboxReady({ [OTHER]: doc("u9") });
    let concurrent = "";
    stand.onAfterValidate = () => {
      stand.onAfterValidate = undefined;
      concurrent = stand.commitDirect({ [OTHER]: doc("u9", "their edit of another file") });
    };
    const flush = await engine.sync(SPEC);

    expect(concurrent).not.toBe("");
    expect(stand.store.commit(stand.headSha()!)!.parents).toEqual([concurrent]);
    expect(stand.headText(FILE)).toBe(doc("u1", "local edit"));
    expect(stand.headText(OTHER)).toBe(doc("u9", "their edit of another file"));
    expect(flush.warnings.filter((w) => w.startsWith("race-window"))).toEqual([]);
    expect(await outbox.listForRepo(SPEC.repoKey)).toHaveLength(0);
  });

  it(`W10 ${REQ} the outbox on GitLab: a failure of the window check is named as such — never read as an absent path, never as a quiet pass`, async () => {
    const { FILE, stand, outbox, engine, flags } = await outboxReady();
    stand.onAfterValidate = () => {
      stand.onAfterValidate = undefined;
      stand.commitDirect({ [FILE]: doc("u1", "in the window") });
      flags.failHead = true;
    };
    const flush = await engine.sync(SPEC);

    expect(flush.warnings.some((w) => w.startsWith("race-window check failed") && w.includes("HTTP 500"))).toBe(true);
    expect(flush.warnings.some((w) => w.startsWith("race-window: concurrent commit"))).toBe(false);
    expect(await outbox.listForRepo(SPEC.repoKey)).toHaveLength(0);
  });

  it(`W8 ${REQ} a quarantine resolution on GitLab is one commit: the path is probed at the head (no second tree listing), update with last_commit_id`, async () => {
    const FILE = "assets/a.md";
    const stand = new FakeGitLabRepo({ [FILE]: doc("u1"), "b.md": doc("u2") });
    const memIO = (): WatermarkFileIO => {
      let content: string | null = null;
      return { read: async () => content, writeAtomic: async (c: string) => { content = c; } };
    };
    const cache = new LocalConflictCacheStore({ io: memIO() });
    const watermarks = new FakeWatermarkStore();
    const disk = new FakeLocalFiles({ [FILE]: doc("u1"), "b.md": doc("u2") });
    const remoteFor = gitLabRemoteFor({ host: stand.host });
    const quarantineAll: MergeLayerPort = { resolve: async () => ({ action: "quarantine", reason: "test" }) };
    const transport = standTransport((url, init) => stand.fetch(url, init));
    const engine = new SyncEngine({
      transport, watermarkStore: watermarks, materializationCheck: alwaysMaterialized(), localFilesFor: () => disk,
      sha1: sha1Hex, quarantine: cache, mergeLayer: quarantineAll, remoteFor,
    });
    const resolver = new QuarantineResolver({
      transport, watermarkStore: watermarks, localFilesFor: () => disk, sha1: sha1Hex, conflictCache: cache, remoteFor,
    });
    expect((await engine.sync(SPEC)).status).toBe("synced");
    stand.commitDirect({ [FILE]: doc("u1", "remote edit") });
    disk.files.set(FILE, doc("u1", "local edit"));
    expect((await engine.sync(SPEC)).quarantinedCount).toBe(1);
    const head = stand.headSha()!;
    const before = stand.requests.length;

    await resolver.resolve(SPEC, FILE, { take: "local" });

    const run = stand.requests.slice(before);
    expect(run.filter((r) => r.method === "POST")).toHaveLength(1);
    // One listing: the resolver's own read of the remote version. The write
    // probes the one path instead of listing the tree again.
    expect(run.filter((r) => r.path.includes("/repository/tree?"))).toHaveLength(1);
    expect(run.some((r) => r.method === "HEAD" && r.path.includes(`/repository/files/${encodeURIComponent(FILE)}?ref=${head}`))).toBe(true);
    expect(stand.headText(FILE)).toBe(doc("u1", "local edit"));
    expect(stand.store.commit(stand.headSha()!)!.parents).toEqual([head]);
  });
});
