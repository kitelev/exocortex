/**
 * @jest-environment node
 *
 * Golden recording of the ExoSync GitHub request sequence — CLI layer
 * (req f54823ff-90d2-43be-9a8a-c6c8878509a0, RFC abf58840 AC2).
 *
 * The bytes the CLI puts on the wire are recorded at the `fetch` boundary:
 * method, URL, every request header (the token value replaced by a label) and
 * body. The commands run through their production composition — the real
 * `RestPushService` fetch transport, the conditional-request and object-cache
 * decorators, the node:fs ports — against the production-shape
 * `FakeGitHubRepo`, adapted to `fetch` here (the fake itself is unchanged).
 * The adapter answers `ETag` for the conditional Git Data reads and `304` on a
 * matching `If-None-Match`, so the conditional path is part of the record.
 *
 * ⛔ Both caches run as in production: the test setup turns the object cache
 * OFF by default (`tests/setup.ts`), so every scenario ASSIGNS
 * `EXOCORTEX_EXOSYNC_CACHE=1` / `EXOCORTEX_EXOSYNC_CONDITIONAL=1` and a cache
 * directory of its own (one shared cache would make a scenario's record depend
 * on which scenarios ran before it), and restores the environment after.
 *
 * Regenerate only on purpose:
 *   EXOSYNC_GOLDEN_UPDATE=1 node --experimental-vm-modules … jest <this file>
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createTar } from "nanotar";

import {
  FakeGitHubRepo,
  mdAsset,
  sha1Hex,
} from "../../../../core/tests/unit/services/sync/fakeGitHub";
import {
  GOLDEN_REQUIREMENT,
  describeScenarioDiff,
  finishGolden,
  goldenUpdateRequested,
  readGolden,
  toRecorded,
  type GoldenFile,
  type GoldenScenario,
  type RecordedRequest,
} from "../../../../core/tests/unit/services/sync/goldenRequestLog";
import { gitBlobSha, type WatermarkRecord } from "@kitelev/exocortex-core";
import {
  nodeMountBaseStore,
  runExosyncSync,
} from "../../../src/commands/exosync-sync";
import { runExosyncParity } from "../../../src/commands/exosync-parity";
import {
  runQuarantineList,
  runQuarantineResolve,
} from "../../../src/commands/exosync-quarantine";
import { RestPushService } from "../../../src/services/RestPushService";
import { BootstrapAssetSpaceService } from "../../../src/services/BootstrapAssetSpaceService";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(
  HERE,
  "../../fixtures/exosync-golden/cli-request-sequence.json",
);

const ASSET_SPACE_CLASS_UID = "73bd00e4-ccc0-4f3f-b20d-c4388c4588fb";
const OWNER = "test-owner";
const REPO = "test-repo";
const REPO_KEY = `${OWNER}/${REPO}#main`;
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const A = "assets/a.md";
const B = "assets/b.md";
const FAKE_PAT = "ghp_" + "C".repeat(36);

function headerGet(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === wanted) return v;
  }
  return undefined;
}

/** gzip tarball of the fake's head tree under the GitHub wrapper directory. */
function headTarball(gh: FakeGitHubRepo): ArrayBuffer {
  const wrapper = `${gh.owner}-${gh.repo}-${gh.headSha()}`;
  const entries = [...gh.headFiles()].map(([p, content]) => ({
    name: `${wrapper}/${p}`,
    data: new TextEncoder().encode(content),
  }));
  const gz = gzipSync(Buffer.from(createTar(entries)));
  return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer;
}

/**
 * `fetch` over the fake: records the request as it left the CLI, then routes
 * it through the fake's transport (or serves the head tarball).
 */
function recordingFetch(gh: FakeGitHubRepo, log: RecordedRequest[]): typeof fetch {
  const inner = gh.transport();
  const etagOf = (text: string): string =>
    `W/"${createHash("sha1").update(text).digest("hex")}"`;
  const impl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
    const body = typeof init?.body === "string" ? init.body : undefined;
    log.push(
      toRecorded({
        method,
        url,
        ...(init?.headers !== undefined ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
      }),
    );
    if (/\/repos\/[^/]+\/[^/]+\/tarball\//.test(url)) {
      return new Response(headTarball(gh), { status: 200 });
    }
    try {
      const contentType = headerGet(headers, "Content-Type");
      const resp = await inner({
        method: method as "GET" | "POST" | "PATCH",
        url,
        ...(contentType !== undefined ? { contentType } : {}),
        ...(body !== undefined ? { body } : {}),
      });
      const text = resp.json === undefined ? "" : JSON.stringify(resp.json);
      const conditional =
        method === "GET" && /\/git\/(refs|commits|trees)\//.test(url);
      if (conditional) {
        const etag = etagOf(text);
        if (headerGet(headers, "If-None-Match") === etag) {
          return new Response(null, { status: 304, headers: { ETag: etag } });
        }
        return new Response(text, {
          status: resp.status ?? 200,
          headers: { ETag: etag, "Content-Type": "application/json" },
        });
      }
      return new Response(text, {
        status: resp.status ?? 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const m = /→ HTTP (\d+): ([\s\S]*)$/.exec(
        err instanceof Error ? err.message : String(err),
      );
      if (m === null) throw err;
      return new Response(m[2], { status: Number(m[1]) });
    }
  };
  return impl as typeof fetch;
}

interface Bench {
  gh: FakeGitHubRepo;
  vault: string;
  log: RecordedRequest[];
  fetchImpl: typeof fetch;
  deps: {
    transportFactory: (token: string, apiBase?: string) => ReturnType<RestPushService["transport"]>;
    out: (l: string) => void;
    err: (l: string) => void;
    env: Record<string, string>;
  };
}

function declareSpace(vault: string): void {
  writeFileSync(
    path.join(vault, "space-decl.md"),
    `---\nexo__Asset_uid: decl-uid\nexo__Instance_class:\n  - "[[${ASSET_SPACE_CLASS_UID}]]"\nexo__AssetSpace_source: https://github.com/${OWNER}/${REPO}\n---\n\nDeclaration\n`,
  );
}

function writeMount(vault: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(vault, MOUNT, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

const cleanups: string[] = [];

function bench(remote: Record<string, string>, local: Record<string, string> | null): Bench {
  const gh = new FakeGitHubRepo(remote);
  const vault = mkdtempSync(path.join(tmpdir(), "exosync-golden-"));
  cleanups.push(vault);
  declareSpace(vault);
  if (local !== null) writeMount(vault, local);
  const log: RecordedRequest[] = [];
  const fetchImpl = recordingFetch(gh, log);
  return {
    gh,
    vault,
    log,
    fetchImpl,
    deps: {
      transportFactory: (token: string, apiBase?: string) =>
        new RestPushService({
          token,
          fetchImpl,
          ...(apiBase !== undefined ? { apiBase } : {}),
        }).transport(),
      out: () => {},
      err: () => {},
      env: {},
    },
  };
}

function watermarkFilePath(vault: string): string {
  return path.join(vault, ".obsidian", "plugins", "exocortex", "exosync-watermarks.local.json");
}

function watermarks(vault: string): Record<string, WatermarkRecord> {
  const file = watermarkFilePath(vault);
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, "utf-8")) as {
    repos?: Record<string, WatermarkRecord>;
  };
  const out: Record<string, WatermarkRecord> = {};
  for (const key of Object.keys(parsed.repos ?? {}).sort()) {
    out[key] = parsed.repos![key];
  }
  return out;
}

function finish(b: Bench): GoldenScenario {
  const file = watermarkFilePath(b.vault);
  return {
    requests: [...b.log],
    watermarks: watermarks(b.vault),
    ...(existsSync(file) ? { watermarkFile: readFileSync(file, "utf-8") } : {}),
  };
}

const CACHE_ENV = [
  "EXOCORTEX_EXOSYNC_CACHE",
  "EXOCORTEX_EXOSYNC_CONDITIONAL",
  "EXOCORTEX_EXOSYNC_CACHE_DIR",
  "EXOCORTEX_EXOSYNC_CACHE_MAX_BYTES",
] as const;

/** Production cache settings, a fresh object-cache directory, then restore. */
async function withProductionCaches<T>(run: () => Promise<T>): Promise<T> {
  const saved = CACHE_ENV.map((k) => [k, process.env[k]] as const);
  const dir = mkdtempSync(path.join(tmpdir(), "exosync-golden-objcache-"));
  cleanups.push(dir);
  process.env.EXOCORTEX_EXOSYNC_CACHE = "1";
  process.env.EXOCORTEX_EXOSYNC_CONDITIONAL = "1";
  process.env.EXOCORTEX_EXOSYNC_CACHE_DIR = dir;
  delete process.env.EXOCORTEX_EXOSYNC_CACHE_MAX_BYTES;
  try {
    return await run();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function run(
  b: Bench,
  direction: "sync" | "pull" | "push",
): Promise<void> {
  const code = await runExosyncSync(
    direction,
    { vault: b.vault, token: FAKE_PAT },
    b.deps,
  );
  expect(code).toBe(0);
}

function editMount(b: Bench, rel: string, content: string): void {
  writeFileSync(path.join(b.vault, MOUNT, rel), content);
}

const scenarios: Record<string, () => Promise<GoldenScenario>> = {
  /** First sync of a vault equal to the remote head. */
  "cli-sync-first": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await run(b, "sync");
    return finish(b);
  },

  /** Second sync with changes on both sides: conditional reads + push. */
  "cli-sync-bidirectional": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await run(b, "sync");
    b.log.length = 0;
    editMount(b, A, mdAsset("u1", "local edit"));
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "remote edit") }, "device B");
    await run(b, "sync");
    return finish(b);
  },

  /** An idle second sync: every Git Data read is answered 304. */
  "cli-sync-idle": async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await run(b, "sync");
    b.log.length = 0;
    await run(b, "sync");
    return finish(b);
  },

  "cli-pull": async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await run(b, "sync");
    b.log.length = 0;
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "remote add") }, "device B");
    await run(b, "pull");
    return finish(b);
  },

  "cli-push": async () => {
    const files = { [A]: mdAsset("u1") };
    const b = bench(files, files);
    await run(b, "sync");
    b.log.length = 0;
    editMount(b, A, mdAsset("u1", "local edit"));
    await run(b, "push");
    return finish(b);
  },

  /** `exosync-parity` after a sync, with a pending local edit. */
  "cli-parity": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, files);
    await run(b, "sync");
    b.log.length = 0;
    editMount(b, A, mdAsset("u1", "pending local"));
    await runExosyncParity({ vault: b.vault, token: FAKE_PAT }, b.deps);
    return finish(b);
  },

  /** `exosync quarantine list`, `resolve --take local`, then the sync that flushes it. */
  "cli-quarantine": async () => {
    const base = mdAsset("uid-1", "base");
    const b = bench({ [A]: base }, { [A]: mdAsset("uid-1", "LOCAL edit") });
    const baseSha = b.gh.headSha();
    const baseTreeSha = b.gh.commits.get(baseSha)!.treeSha;
    b.gh.commitDirect("main", { [A]: mdAsset("uid-1", "REMOTE edit") }, "remote edit");
    const wmDir = path.join(b.vault, ".obsidian", "plugins", "exocortex");
    mkdirSync(wmDir, { recursive: true });
    const record: WatermarkRecord = {
      lastSyncedSha: baseSha,
      rootTreeSha: baseTreeSha,
      files: [{ path: A, blobSha: await gitBlobSha(base, sha1Hex), uid: "uid-1" }],
      pinnedPaths: [A],
    };
    writeFileSync(
      path.join(wmDir, "exosync-watermarks.local.json"),
      JSON.stringify({ version: 1, repos: { [REPO_KEY]: record } }, null, 2),
    );
    expect(await runQuarantineList({ vault: b.vault, token: FAKE_PAT }, b.deps)).toBe(0);
    expect(
      await runQuarantineResolve(A, { vault: b.vault, token: FAKE_PAT, take: "local" }, b.deps),
    ).toBe(0);
    await run(b, "sync");
    return finish(b);
  },

  /**
   * A sync quarantines a same-region conflict, `resolve --take local` queues
   * it, the remote then moves on ANOTHER file, and the flush sync pushes the
   * resolution over the moved head.
   */
  "cli-quarantine-flush-head-moved": async () => {
    const base = "---\nexo__Asset_uid: u1\nexo__Asset_label: L\n---\n\nbase body\n";
    const files = { [A]: base, [B]: mdAsset("u2") };
    const b = bench(files, files);
    await run(b, "sync");
    b.log.length = 0;
    editMount(b, A, base.replace("base body", "local body"));
    b.gh.commitDirect("main", { [A]: base.replace("base body", "remote body") }, "device B");
    await run(b, "sync");
    expect(
      await runQuarantineResolve(A, { vault: b.vault, token: FAKE_PAT, take: "local" }, b.deps),
    ).toBe(0);
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "moved") }, "device B again");
    await run(b, "sync");
    return finish(b);
  },

  /** `bootstrap` tarball pull with a token, then the first sync off the mount base. */
  "cli-bootstrap-then-sync": async () => {
    const files = { [A]: mdAsset("u1"), [B]: mdAsset("u2") };
    const b = bench(files, null);
    const svc = new BootstrapAssetSpaceService({
      token: FAKE_PAT,
      fetchImpl: b.fetchImpl,
      mountBaseStore: nodeMountBaseStore(b.vault, ".obsidian"),
    });
    await svc.pullAssetSpace(
      `https://github.com/${OWNER}/${REPO}`,
      "main",
      path.join(b.vault, MOUNT),
    );
    editMount(b, A, mdAsset("u1", "edited after mount"));
    b.gh.commitDirect("main", { [B]: mdAsset("u2", "remote after mount") }, "device B");
    await run(b, "sync");
    return finish(b);
  },
};

describe("ExoSync GitHub request sequence — golden recording, CLI layer", () => {
  const golden: GoldenFile | null = readGolden(FIXTURE);
  const recorded: GoldenFile = {
    requirement: GOLDEN_REQUIREMENT,
    layer: "cli",
    scenarios: {},
  };

  afterAll(() => {
    for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
  });

  Object.entries(scenarios).forEach(([name, runScenario], i) => {
    it(`C${i + 1} ${name} @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 the request sequence (headers included) and watermarks equal the golden recording`, async () => {
      const scenario = await withProductionCaches(runScenario);
      expect(scenario.requests.length).toBeGreaterThan(0);
      expect(JSON.stringify(scenario)).not.toContain(FAKE_PAT);
      recorded.scenarios[name] = scenario;
      if (goldenUpdateRequested()) return;
      const diff = describeScenarioDiff(name, scenario, golden?.scenarios[name]);
      if (diff !== null) throw new Error(diff);
    });
  });

  it("C0 fixture @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 holds exactly the recorded scenarios, byte for byte", () => {
    expect(Object.keys(recorded.scenarios).sort()).toEqual(Object.keys(scenarios).sort());
    finishGolden(FIXTURE, recorded);
  });
});
