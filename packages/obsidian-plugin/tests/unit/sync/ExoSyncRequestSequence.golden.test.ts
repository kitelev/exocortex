/**
 * Golden recording of the ExoSync GitHub request sequence — plugin layer
 * (req f54823ff-90d2-43be-9a8a-c6c8878509a0, RFC abf58840 AC2).
 *
 * The bytes the plugin puts on the wire are recorded at the Obsidian
 * `requestUrl` boundary: method, URL, content type, every request header (the
 * token value replaced by a label) and body. The sync runs through the
 * production composition — `collectSyncRepoSpecs` → `buildSyncEngine` (real
 * `GitHubRestClient` over a mocked `requestUrl`) → `SyncEngine.syncAll` —
 * against the production-shape `FakeGitHubRepo` (unchanged).
 *
 * Regenerate only on purpose: EXOSYNC_GOLDEN_UPDATE=1 npx jest <this file>
 */

jest.mock("obsidian", () => ({
  ...jest.requireActual<Record<string, unknown>>("obsidian"),
  requestUrl: jest.fn(),
}));

// jsdom lacks TextEncoder/TextDecoder — the engine's gitBlobSha needs them.
import { TextDecoder, TextEncoder } from "node:util";
if (typeof globalThis.TextEncoder === "undefined") {
  globalThis.TextEncoder = TextEncoder as typeof globalThis.TextEncoder;
}
if (typeof globalThis.TextDecoder === "undefined") {
  globalThis.TextDecoder = TextDecoder as unknown as typeof globalThis.TextDecoder;
}

import * as path from "node:path";
import { requestUrl } from "obsidian";
import type { App } from "obsidian";
import type { WatermarkRecord } from "@kitelev/exocortex-core";
import {
  FakeGitHubRepo,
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
import {
  buildQuarantineResolver,
  buildSyncEngine,
  collectSyncRepoSpecs,
} from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { buildParityCheck } from "../../../src/infrastructure/adapters/ExoSyncParityFactory";
import { PluginLocalDataStore } from "../../../src/infrastructure/adapters/PluginLocalDataStore";
import {
  InMemoryAdapter,
  assetSpaceFm,
  fakeRequestUrlRouter,
  makeApp,
} from "./syncTestHelpers";

const requestUrlMock = requestUrl as unknown as jest.Mock;

const FIXTURE = path.resolve(
  __dirname,
  "../../fixtures/exosync-golden/plugin-request-sequence.json",
);

const OWNER = "test-owner";
const REPO = "test-repo";
const MOUNT = `assetspaces/${OWNER}/${REPO}`;
const SOURCE = `https://github.com/${OWNER}/${REPO}`;
const PAT = `ghp_${"x".repeat(36)}`;
const WATERMARKS = ".obsidian/plugins/exocortex/exosync-watermarks.local.json";

const asset = (uid: string, label: string, body = "body"): string =>
  `---\nexo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\n---\n\n${body}\n`;

interface Bench {
  repo: FakeGitHubRepo;
  adapter: InMemoryAdapter;
  log: RecordedRequest[];
  sync: () => Promise<void>;
  /** One sync whatever its per-repo status (a conflict quarantines). */
  syncAny: () => Promise<void>;
  /** The production quarantine resolver (conflict cache + outbox). */
  resolveLocal: (path: string) => Promise<void>;
  /** The production standalone parity round. */
  parity: () => Promise<void>;
}

async function bench(files: Record<string, string>): Promise<Bench> {
  const repo = new FakeGitHubRepo(files);
  const route = fakeRequestUrlRouter({ [`${OWNER}/${REPO}`]: repo });
  const log: RecordedRequest[] = [];
  requestUrlMock.mockImplementation(
    async (param: {
      url: string;
      method?: string;
      contentType?: string;
      body?: string | ArrayBuffer;
      headers?: Record<string, string>;
    }) => {
      log.push(
        toRecorded({
          method: param.method ?? "GET",
          url: param.url,
          ...(param.contentType !== undefined ? { contentType: param.contentType } : {}),
          ...(param.headers !== undefined ? { headers: param.headers } : {}),
          ...(typeof param.body === "string" ? { body: param.body } : {}),
        }),
      );
      return route(param as Parameters<typeof route>[0]);
    },
  );

  const adapter = new InMemoryAdapter();
  adapter.mkdirAll(".obsidian/plugins/exocortex");
  adapter.seedFile(
    ".obsidian/plugins/exocortex/data.local.json",
    JSON.stringify({ pat: PAT }),
  );
  adapter.mkdirAll(MOUNT);
  for (const [p, content] of Object.entries(files)) {
    adapter.seedFile(`${MOUNT}/${p}`, content);
  }
  const app = makeApp({
    adapter,
    mdFiles: [{ path: "as1.md" }],
    frontmatters: new Map([["as1.md", assetSpaceFm("as-uid-1", SOURCE)]]),
  }) as unknown as App;
  const localDataStore = new PluginLocalDataStore({ app });
  await localDataStore.init();

  const syncAll = async () => {
    const collection = await collectSyncRepoSpecs(app);
    const { engine } = await buildSyncEngine({
      app,
      localDataStore,
      asUidByRepoKey: collection.asUidByRepoKey,
      binding: collection.binding,
      sha1: sha1Hex,
    });
    return engine.syncAll(collection.specs);
  };
  const sync = async (): Promise<void> => {
    const results = await syncAll();
    expect(results.map((r) => r.status)).toEqual(["synced"]);
  };
  const syncAny = async (): Promise<void> => {
    await syncAll();
  };
  const resolveLocal = async (p: string): Promise<void> => {
    const collection = await collectSyncRepoSpecs(app);
    const { resolver } = await buildQuarantineResolver({
      app,
      binding: collection.binding,
      sha1: sha1Hex,
    });
    const result = await resolver.resolve(collection.specs[0], p, { take: "local" });
    expect(result.awaitingPush).toBe(true);
  };
  const parity = async (): Promise<void> => {
    const collection = await collectSyncRepoSpecs(app);
    await buildParityCheck({
      app,
      sha1: sha1Hex,
      nowIso: () => "2026-12-05T00:00:00.000Z",
      log: () => {},
    }).runStandalone(collection.specs, collection.binding);
  };
  return { repo, adapter, log, sync, syncAny, resolveLocal, parity };
}

function finish(b: Bench): GoldenScenario {
  const raw = b.adapter.files.get(WATERMARKS);
  const watermarkFile = typeof raw === "string" ? { watermarkFile: raw } : {};
  const parsed =
    typeof raw === "string"
      ? (JSON.parse(raw) as { repos?: Record<string, WatermarkRecord> })
      : {};
  const watermarks: Record<string, WatermarkRecord> = {};
  for (const key of Object.keys(parsed.repos ?? {}).sort()) {
    watermarks[key] = parsed.repos![key];
  }
  return { requests: [...b.log], watermarks, ...watermarkFile };
}

const scenarios: Record<string, () => Promise<GoldenScenario>> = {
  "plugin-sync-first": async () => {
    const b = await bench({ "a.md": asset("u1", "one"), "b.md": asset("u2", "two") });
    await b.sync();
    return finish(b);
  },

  "plugin-sync-bidirectional": async () => {
    const b = await bench({ "a.md": asset("u1", "one"), "b.md": asset("u2", "two") });
    await b.sync();
    b.log.length = 0;
    b.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "one", "local edit"));
    b.repo.commitDirect("main", { "b.md": asset("u2", "two", "remote edit") }, "device B");
    await b.sync();
    return finish(b);
  },

  "plugin-sync-noop": async () => {
    const b = await bench({ "a.md": asset("u1", "one") });
    await b.sync();
    b.log.length = 0;
    await b.sync();
    return finish(b);
  },

  /** Parity round with one file edited on both sides (semantic blob fetch). */
  "plugin-parity": async () => {
    const b = await bench({ "a.md": asset("u1", "one") });
    await b.sync();
    b.log.length = 0;
    b.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "one", "local edit"));
    b.repo.commitDirect("main", { "a.md": asset("u1", "one", "remote edit") }, "device B");
    await b.parity();
    return finish(b);
  },

  /** A conflict quarantined by a sync, resolved keep-local, flushed by the next sync. */
  "plugin-quarantine-flush": async () => {
    const b = await bench({ "a.md": asset("u1", "one"), "b.md": asset("u2", "two") });
    await b.sync();
    b.log.length = 0;
    b.adapter.seedFile(`${MOUNT}/a.md`, asset("u1", "one", "local edit"));
    b.repo.commitDirect("main", { "a.md": asset("u1", "one", "remote edit") }, "device B");
    await b.syncAny();
    await b.resolveLocal("a.md");
    await b.sync();
    return finish(b);
  },

  "plugin-sync-remote-add": async () => {
    const b = await bench({ "a.md": asset("u1", "one") });
    await b.sync();
    b.log.length = 0;
    b.repo.commitDirect("main", { "c.md": asset("u3", "three") }, "device B");
    await b.sync();
    return finish(b);
  },
};

describe("ExoSync GitHub request sequence — golden recording, plugin layer", () => {
  const golden: GoldenFile | null = readGolden(FIXTURE);
  const recorded: GoldenFile = {
    requirement: GOLDEN_REQUIREMENT,
    layer: "plugin",
    scenarios: {},
  };

  beforeEach(() => {
    requestUrlMock.mockReset();
  });

  Object.entries(scenarios).forEach(([name, run], i) => {
    it(`P${i + 1} ${name} @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 the requestUrl sequence (headers included) and watermarks equal the golden recording`, async () => {
      const scenario = await run();
      expect(scenario.requests.length).toBeGreaterThan(0);
      expect(JSON.stringify(scenario)).not.toContain(PAT);
      recorded.scenarios[name] = scenario;
      if (goldenUpdateRequested()) return;
      const diff = describeScenarioDiff(name, scenario, golden?.scenarios[name]);
      if (diff !== null) throw new Error(diff);
    });
  });

  it("P0 fixture @req:f54823ff-90d2-43be-9a8a-c6c8878509a0 holds exactly the recorded scenarios, byte for byte", () => {
    expect(Object.keys(recorded.scenarios).sort()).toEqual(Object.keys(scenarios).sort());
    finishGolden(FIXTURE, recorded);
  });
});
