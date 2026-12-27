/**
 * @req:e157d3e5-03b7-4e40-822a-3c946b72f32a
 *
 * ExoSync post-sync targeted disk-read reindex (RFC 8f93ff95) — production-shape
 * integration test driving the REAL `SyncCommands` → REAL `VaultRDFIndexer`
 * (via `SPARQLQueryService`) → the SHARED triple store that backs auto-render
 * Layouts (`this.sparql.getTripleStore()` in production). NOT a standalone
 * `SPARQLQueryService.refresh()` test (F4): the reindex is driven through the
 * real command-layer gate + try/catch, exactly as the plugin wires it.
 *
 * Bug: ExoSync writes pulled assets via the low-level `vault.adapter.write`,
 * which fires NO Obsidian vault/metadataCache event, so nothing reindexes the
 * store and a pulled asset is invisible in Layouts until restart. The fix wires
 * a post-sync `reindex` dep into `SyncCommands` that re-reads the mutated paths
 * straight from disk into the shared store.
 *
 * Revert-verify (integration): neuter the `reindex.run(...)` call in
 * `SyncCommands.runSync` (or break `VaultRDFIndexer.updateFileFromDisk`'s
 * `addAll`) and the "visible after sync" case goes RED (the synced asset stays
 * absent — the user-reported bug); restore → GREEN. The `reindex: undefined`
 * test below is the same revert in injected-dep form (proves the dep is
 * load-bearing). The delete / gate / disk-read-over-stale-metadataCache cases
 * cover the rest of the AC.
 */

jest.mock("obsidian", () => ({
  ...jest.requireActual<Record<string, unknown>>("obsidian"),
  requestUrl: jest.fn(),
}));

import { TFile } from "obsidian";
import type { App } from "obsidian";
import { SPARQLQueryService } from "../../../src/application/services/SPARQLQueryService";
import { GITHUB_DEFAULT_BINDING } from "../../../src/infrastructure/adapters/SyncHostBinding";
import {
  SyncCommands,
  type PostSyncReindex,
} from "../../../src/infrastructure/adapters/SyncCommands";
import type {
  BuiltSyncEngine,
  SyncSpecCollection,
} from "../../../src/infrastructure/adapters/SyncDepsFactory";
import { DomainIRI, INFERRED_GRAPH, LazyAssetGraphLoader, NoteToRDFConverter } from "@kitelev/exocortex-core";
import { ObsidianVaultAdapter } from "../../../src/adapters/ObsidianVaultAdapter";
import type {
  RepoSyncResult,
  SyncEngine,
  SyncRepoSpec,
} from "@kitelev/exocortex-core";

const EXO = "https://exocortex.my/ontology/exo#";
const REPO_KEY = "o/r#main";
const LAYOUT_QUERY = `PREFIX exo: <${EXO}> SELECT ?label WHERE { ?s exo:Asset_label ?label }`;

interface SeedFile {
  path: string;
  frontmatter: Record<string, unknown>;
}

/** Block-style YAML the mock `parseYaml` parses (quoted scalars + block arrays). */
function renderYaml(fm: Record<string, unknown>): string {
  const lines: string[] = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (Array.isArray(v)) {
      lines.push(`${k}:`);
      for (const item of v) lines.push(`  - "${String(item)}"`);
    } else {
      lines.push(`${k}: "${String(v)}"`);
    }
  }
  lines.push("---", "");
  return lines.join("\n");
}

/**
 * Production-shape vault/metadataCache fake. `adapter.read(path)` is the
 * disk-read seam the reindex uses (mirrors `vault.adapter.read`); a path absent
 * from disk throws (a deletion). `syncWrite`/`syncDelete` mutate disk WITHOUT
 * firing any `vault.on()` event — exactly ExoSync's `adapter.write`/`rename`
 * behaviour. `metadataStale` lands a file on disk but hides it from
 * metadataCache (proves the reindex reads disk, not the cache).
 */
function buildApp(seed: SeedFile[]) {
  const files: TFile[] = [];
  const fmByPath = new Map<string, Record<string, unknown>>();
  const diskByPath = new Map<string, string>();
  const unreadable = new Set<string>();

  const add = (
    f: SeedFile,
    opts: { metadataStale?: boolean; registryStale?: boolean; bomCrlf?: boolean } = {},
  ): void => {
    if (!opts.registryStale && !files.some((t) => t.path === f.path)) files.push(new TFile(f.path));
    if (!opts.metadataStale) fmByPath.set(f.path, f.frontmatter);
    let disk = renderYaml(f.frontmatter);
    // Simulate a foreign-tool edit: leading BOM + CRLF line endings. The
    // disk-read frontmatter parser must normalise these, else the file fails to
    // parse and (since removeFileTriples runs first) the asset VANISHES.
    if (opts.bomCrlf) disk = "\uFEFF" + disk.replace(/\n/g, "\r\n");
    diskByPath.set(f.path, disk);
  };
  const del = (path: string): void => {
    const i = files.findIndex((t) => t.path === path);
    if (i >= 0) files.splice(i, 1);
    fmByPath.delete(path);
    diskByPath.delete(path);
  };
  seed.forEach((f) => add(f));

  const vault = {
    getMarkdownFiles: () => files.filter((f) => f.extension === "md"),
    getAbstractFileByPath: (p: string) =>
      files.find((f) => f.path === p) ?? null,
    read: async (f: TFile) => diskByPath.get(f.path) ?? "",
    // The disk-read seam used by VaultRDFIndexer.readFromDisk — DataAdapter.
    adapter: {
      exists: async (p: string) => diskByPath.has(p),
      read: async (p: string): Promise<string> => {
        if (unreadable.has(p)) throw new Error(`EIO: ${p}`);
        const c = diskByPath.get(p);
        if (c === undefined) throw new Error(`ENOENT: ${p}`);
        return c;
      },
    },
    // Realism: registering a handler is a no-op; an adapter write/delete fires
    // NOTHING (mirrors Obsidian's behaviour for vault.adapter.*).
    on: () => ({}) as unknown,
    off: () => {},
    offref: () => {},
  };

  const metadataCache = {
    getFileCache: (f: TFile) => {
      const fm = fmByPath.get(f.path);
      return fm ? { frontmatter: fm } : null;
    },
    getFirstLinkpathDest: (linkpath: string) => {
      const base = linkpath.replace(/\.md$/, "");
      return files.find((f) => f.basename === base) ?? null;
    },
    resolvedLinks: {},
  };

  const app = { vault, metadataCache } as unknown as App;
  return {
    app,
    /** ExoSync pull of a new/changed asset: on disk, NO event. */
    syncWrite: (
      f: SeedFile,
      opts?: { metadataStale?: boolean; registryStale?: boolean; bomCrlf?: boolean },
    ) => add(f, opts),
    /** ExoSync pull of a deletion: off disk, NO event. */
    failRead: (path: string) => unreadable.add(path),
    syncDelete: (path: string, metadataStale = false) => {
      if (metadataStale) diskByPath.delete(path);
      else del(path);
    },
  };
}

function lex(term: unknown): string {
  if (term && typeof term === "object" && "value" in term) {
    return String((term as { value: unknown }).value);
  }
  return String(term);
}

const spec = (): SyncRepoSpec => ({
  owner: "o",
  repo: "r",
  branch: "main",
  repoKey: REPO_KEY,
  localPath: "assetspaces/o/r",
});

const result = (
  status: RepoSyncResult["status"],
  extra: Partial<RepoSyncResult> = {},
): RepoSyncResult => ({
  repoKey: REPO_KEY,
  status,
  pulledCount: 0,
  pushedCount: 0,
  mergedCount: 0,
  quarantinedCount: 0,
  warnings: [],
  deferredDeletes: [],
  ...extra,
});

/** Build the REAL SyncCommands over a fake engine returning canned results. */
function makeSyncCommands(opts: {
  results: RepoSyncResult[];
  reindex?: PostSyncReindex;
}): { cmds: SyncCommands; notices: string[] } {
  const notices: string[] = [];
  const syncAll = jest.fn(async (): Promise<RepoSyncResult[]> => opts.results);
  const built: BuiltSyncEngine = {
    engine: { syncAll } as unknown as SyncEngine,
    pat: "ghp_x",
    redact: (m: string) => m,
    quarantineConfigured: true,
  };
  const collection: SyncSpecCollection = {
    specs: [spec()],
    asUidByRepoKey: new Map(),
    warnings: [],
    mountedNotDeclared: [],
    binding: GITHUB_DEFAULT_BINDING,
  };
  const cmds = new SyncCommands({
    collectSpecs: async () => collection,
    buildEngine: async () => built,
    isSwitchInProgress: () => false,
    notify: (m) => notices.push(m),
    reindex: opts.reindex,
  });
  return { cmds, notices };
}

const EXISTING_TASK: SeedFile = {
  path: "assetspaces/o/r/existing-task.md",
  frontmatter: {
    exo__Asset_uid: "existing-uid",
    exo__Asset_label: "Existing Task",
    exo__Instance_class: ["[[ems__Task]]"],
  },
};

const SYNCED_TASK: SeedFile = {
  path: "assetspaces/o/r/synced-task.md",
  frontmatter: {
    exo__Asset_uid: "synced-uid",
    exo__Asset_label: "Synced Task",
    exo__Instance_class: ["[[ems__Task]]"],
  },
};

/** Reindex dep wired to the REAL indexer/store (the production store seam). */
const realReindex = (service: SPARQLQueryService): PostSyncReindex => ({
  run: (paths) => service.reindexPathsFromDisk(paths),
});

async function labelsInStore(service: SPARQLQueryService): Promise<string[]> {
  return (await service.query(LAYOUT_QUERY)).map((b) => lex(b.get("label"))).sort();
}

// #4554: real UUID-canon class and predicate files, not mocked converter output.
const ROOT = "assetspaces/o/r";
const STMT_UID = "7920028c-8613-4756-9761-95846155ce9c";
const THESIS_UID = "22222222-0000-4000-8000-0000000000b0";
const S_UID = "a0000000-0000-4000-8000-000000000001";
const A_UID = "b0000000-0000-4000-8000-000000000002";
const P_UID = "c0000000-0000-4000-8000-000000000003";
const B_UID = "d0000000-0000-4000-8000-000000000004";
const T_UID = "90000000-0000-4000-8000-000000000001";
const T2_UID = "90000000-0000-4000-8000-000000000002";
const pathOf = (uid: string) => `${ROOT}/${uid}.md`;
const iriOf = (uid: string) => `obsidian://vault/${pathOf(uid)}`;
const note = (uid: string, fm: Record<string, unknown>): SeedFile => ({
  path: pathOf(uid),
  frontmatter: { exo__Asset_uid: uid, exo__Instance_class: ["[[exo__Asset]]"], ...fm },
});
const baseStatements = [
  note(STMT_UID, { exo__Asset_label: "exo__Statement", exo__Instance_class: ["[[exo__Class]]"] }),
  note(THESIS_UID, {
    exo__Asset_label: "test__Thesis",
    exo__Instance_class: ["[[exo__Class]]"],
    exo__Class_superClass: `[[${STMT_UID}]]`,
  }),
  note(S_UID, { exo__Asset_label: "Concept S" }),
  note(A_UID, { exo__Asset_label: "Concept A" }),
  note(B_UID, { exo__Asset_label: "Concept B" }),
  note(P_UID, { exo__Asset_label: "test__Concept_leadsTo" }),
];
const statement = (objectUid: string, uid = T_UID, classUid = THESIS_UID) => note(uid, {
  exo__Instance_class: [`[[${classUid}]]`],
  exo__Statement_subject: `[[${S_UID}]]`,
  exo__Statement_predicate: `[[${P_UID}]]`,
  exo__Statement_object: `[[${objectUid}]]`,
});
const statementObjects = async (service: SPARQLQueryService) =>
  (await service.query(`SELECT ?o WHERE { <${iriOf(S_UID)}> <https://exocortex.my/ontology/test#Concept_leadsTo> ?o }`))
    .map((b) => lex(b.get("o"))).sort();

async function syncPaths(service: SPARQLQueryService, paths: string[]) {
  const { cmds, notices } = makeSyncCommands({
    results: [result("synced", { pulledCount: paths.length, pulledPaths: paths })],
    reindex: realReindex(service),
  });
  await cmds.invokeSync();
  return notices;
}

describe("ExoSync post-sync reindex (RFC 8f93ff95)", () => {
  let service: SPARQLQueryService | undefined;

  afterEach(async () => {
    await service?.dispose();
    service = undefined;
    jest.clearAllMocks();
  });

  it("S8c @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 replaces a Thesis edge after disk-only edit with stale nonempty metadataCache", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID), EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    const store = service.getTripleStore();
    const clear = jest.spyOn(store, "clear");
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    harness.syncWrite({ ...EXISTING_TASK, frontmatter: { ...EXISTING_TASK.frontmatter, exo__Asset_label: "Updated Task" } }, { metadataStale: true });
    harness.syncWrite(SYNCED_TASK, { metadataStale: true, registryStale: true });
    await syncPaths(service, [pathOf(T_UID), EXISTING_TASK.path, SYNCED_TASK.path]);
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
    expect(await labelsInStore(service)).toEqual(expect.arrayContaining(["Updated Task", "Synced Task"]));
    expect(await labelsInStore(service)).not.toContain("Existing Task");
    expect(service.getTripleStore()).toBe(store);
    expect(clear).not.toHaveBeenCalled();
  });

  it("S8d @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 removes a deleted Thesis even if registry and cache still contain it", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    harness.syncDelete(pathOf(T_UID), true);
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([]);
  });

  it("S8h @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 preserves an independently asserted edge until its last source is removed", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID), statement(A_UID, T2_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([iriOf(A_UID), iriOf(B_UID)]);
    harness.syncDelete(pathOf(T2_UID), true);
    await syncPaths(service, [pathOf(T2_UID)]);
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
  });

  it("S8j @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 retains a direct property after deleting an identical Statement", async () => {
    const direct = note(S_UID, { exo__Asset_label: "Concept S", test__Concept_leadsTo: `[[${A_UID}]]` });
    const harness = buildApp([...baseStatements.filter((f) => f.path !== direct.path), direct]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    harness.syncWrite(statement(A_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    harness.syncDelete(pathOf(T_UID), true);
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    // Remove the remaining direct assertion, too.
    harness.syncWrite(note(S_UID, { exo__Asset_label: "Concept S" }), { metadataStale: true });
    await syncPaths(service, [pathOf(S_UID)]);
    expect(await statementObjects(service)).toEqual([]);
  });

  it("S8e @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 also reindexes an exact Statement", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID, T_UID, STMT_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    harness.syncWrite(statement(B_UID, T_UID, STMT_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
  });

  it("S8f @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 removes an edge when a Thesis becomes an ordinary note", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    harness.syncWrite(note(T_UID, { exo__Asset_label: "No longer a Thesis" }), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([]);
    expect(await labelsInStore(service)).toContain("No longer a Thesis");
  });

  it("S8g @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 removes an obsolete edge when the Statement subject changes", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    const old = statement(A_UID);
    harness.syncWrite({ ...old, frontmatter: { ...old.frontmatter, exo__Statement_subject: `[[${B_UID}]]` } }, { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([]);
    const objects = await service.query(`SELECT ?o WHERE { <${iriOf(B_UID)}> <https://exocortex.my/ontology/test#Concept_leadsTo> ?o }`);
    expect(objects.map((row) => lex(row.get("o")))).toEqual([iriOf(A_UID)]);
  });

  it("S8m @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 does not overcount duplicate or repeated reindexes", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID), pathOf(T_UID)]);
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
    harness.syncDelete(pathOf(T_UID), true);
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await statementObjects(service)).toEqual([]);
  });

  it("S8n @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 lazy load cannot resurrect a replaced or deleted Statement", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const converter = new NoteToRDFConverter(adapter);
    const file = adapter.getAllFiles().find((f) => f.path === pathOf(T_UID))!;
    const currentService = service;
    const loader = new LazyAssetGraphLoader(converter, { resolveByIRI: () => null }, service.getTripleStore(), (f, isCurrent) => currentService.ensureFileContribution(f, isCurrent));
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    loader.clearAll();
    await loader.ensureFileLoaded(file);
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
    harness.syncDelete(pathOf(T_UID), true);
    await syncPaths(service, [pathOf(T_UID)]);
    loader.clearAll();
    await loader.ensureFileLoaded(file);
    expect(await statementObjects(service)).toEqual([]);
  });

  it("S8o @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 sync waits for refresh and later cache-backed refresh cannot undo it", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const refresh = service.getIndexer().refresh();
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await Promise.all([refresh, syncPaths(service, [pathOf(T_UID)])]);
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
    await service.getIndexer().refresh();
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
  });

  it("S8p @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 invalidates inherited edges in both default and named inference graphs", async () => {
    const child = note(T2_UID, { exo__Asset_prototype: `[[${S_UID}]]` });
    const harness = buildApp([...baseStatements, statement(A_UID), child]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const query = `SELECT ?o WHERE { <${iriOf(T2_UID)}> <https://exocortex.my/ontology/test#Concept_leadsTo> ?o }`;
    const values = async () => (await service!.query(query)).map((row) => lex(row.get("o")));
    expect(await values()).toEqual([iriOf(A_UID)]);
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    expect(await values()).toEqual([iriOf(B_UID)]);
    const store = service.getTripleStore();
    const subject = new DomainIRI(iriOf(T2_UID));
    const predicate = new DomainIRI("https://exocortex.my/ontology/test#Concept_leadsTo");
    const graphValues = async (graph: InstanceType<typeof DomainIRI>) => (await store.matchInGraph(subject, predicate, undefined, graph)).map((t) => t.object.toString());
    expect(await graphValues(INFERRED_GRAPH)).toEqual([new DomainIRI(iriOf(B_UID)).toString()]);
    expect(await graphValues(new DomainIRI(INFERRED_GRAPH.value + "/1"))).toEqual([new DomainIRI(iriOf(B_UID)).toString()]);
  });

  it("S8q @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 retains the previous fact when a present file cannot be read", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    harness.failRead(pathOf(T_UID));
    await expect(service.getIndexer().reindexPathsFromDisk([pathOf(T_UID)])).rejects.toThrow("EIO");
    expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
  });

  it("S8r @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 failed full refresh retains the last valid synced graph", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    harness.failRead(pathOf(T_UID));
    await expect(service.getIndexer().refresh()).rejects.toThrow("EIO");
    expect(await statementObjects(service)).toEqual([iriOf(B_UID)]);
  });

  it("S8s @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 ordinary lazy reload reflects fresh metadata", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const file = adapter.getAllFiles()[0];
    const currentService = service;
    const loader = new LazyAssetGraphLoader(new NoteToRDFConverter(adapter), { resolveByIRI: () => null }, service.getTripleStore(), (f, isCurrent) => currentService.ensureFileContribution(f, isCurrent));
    await loader.ensureFileLoaded(file);
    harness.syncWrite({ ...EXISTING_TASK, frontmatter: { ...EXISTING_TASK.frontmatter, exo__Asset_label: "Updated Task" } });
    loader.clearAll();
    await loader.ensureFileLoaded(file);
    expect(await labelsInStore(service)).toEqual(["Updated Task"]);
  });

  it("S8t @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 ordinary lazy loading preserves inherited edges", async () => {
    const child = note(T2_UID, { exo__Asset_prototype: `[[${S_UID}]]` });
    const harness = buildApp([...baseStatements, statement(A_UID), child]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const query = `SELECT ?o WHERE { <${iriOf(T2_UID)}> <https://exocortex.my/ontology/test#Concept_leadsTo> ?o }`;
    const values = async () => (await service!.query(query)).map((row) => lex(row.get("o")));
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const file = adapter.getAllFiles().find((f) => f.path === child.path)!;
    const currentService = service;
    const loader = new LazyAssetGraphLoader(new NoteToRDFConverter(adapter), { resolveByIRI: () => null }, service.getTripleStore(), (f, isCurrent) => currentService.ensureFileContribution(f, isCurrent));
    expect(await values()).toEqual([iriOf(A_UID)]);
    await loader.ensureFileLoaded(file);
    expect(await values()).toEqual([iriOf(A_UID)]);
  });

  it("S8u @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 cold lazy loading need not wait for the full walk", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const file = adapter.getAllFiles()[0];
    const originalWalk = NoteToRDFConverter.prototype.convertVaultWithValidation;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const walk = jest.spyOn(NoteToRDFConverter.prototype, "convertVaultWithValidation").mockImplementation(async function (this: NoteToRDFConverter, opts) {
      await gate;
      return originalWalk.call(this, opts);
    });
    const initialization = service.initialize();
    try {
      const lazy = service.ensureFileContribution(file);
      const completed = await Promise.race([lazy.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))]);
      expect(completed).toBe(true);
      const triples = await service.getTripleStore().match(undefined, new DomainIRI(EXO + "Asset_label"));
      expect(triples.map((t) => lex(t.object))).toContain("Existing Task");
    } finally {
      release();
      await initialization;
      walk.mockRestore();
    }
    expect(await labelsInStore(service)).toEqual(["Existing Task"]);
  });

  it("S8v @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 a live deletion of a previously synced statement removes inherited facts", async () => {
    const child = note(T2_UID, { exo__Asset_prototype: `[[${S_UID}]]` });
    const harness = buildApp([...baseStatements, statement(A_UID), child]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    const query = `SELECT ?o WHERE { <${iriOf(T2_UID)}> <https://exocortex.my/ontology/test#Concept_leadsTo> ?o }`;
    const values = async () => (await service!.query(query)).map((row) => lex(row.get("o")));
    expect(await values()).toEqual([iriOf(B_UID)]);
    const deleted = harness.app.vault.getAbstractFileByPath(pathOf(T_UID));
    if (!(deleted instanceof TFile)) throw new Error("Missing indexed statement");
    harness.syncDelete(pathOf(T_UID));
    await service.getIndexer().removeFile(deleted);
    expect(await values()).toEqual([]);
  });

  it("S8i @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 cold initial commit does not overwrite a newer early lazy contribution with its staged walk", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const file = adapter.getAllFiles()[0];
    const originalWalk = NoteToRDFConverter.prototype.convertVaultWithValidation;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const walk = jest.spyOn(NoteToRDFConverter.prototype, "convertVaultWithValidation").mockImplementation(async function (this: NoteToRDFConverter, opts) {
      const stale = await originalWalk.call(this, opts);
      entered(); await gate; return stale;
    });
    const initialization = service.initialize();
    try {
      await started;
      harness.syncWrite({ ...EXISTING_TASK, frontmatter: { ...EXISTING_TASK.frontmatter, exo__Asset_label: "Newer Lazy Task" } });
      const lazy = service.ensureFileContribution(file);
      const completed = await Promise.race([lazy.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100))]);
      expect(completed).toBe(true);
      const triples = await service.getTripleStore().match(undefined, new DomainIRI(EXO + "Asset_label"));
      expect(triples.map((t) => lex(t.object))).toContain("Newer Lazy Task");
      release();
      await initialization;
      expect(await labelsInStore(service)).toEqual(["Newer Lazy Task"]);
    } finally {
      release();
      await initialization;
      walk.mockRestore();
    }
  });

  it("S8l @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 cold early replay preserves the full-walk invalid-asset skip policy", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const file = adapter.getAllFiles()[0];
    await service.ensureFileContribution(file);
    const originalWalk = NoteToRDFConverter.prototype.convertVaultWithValidation;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const walk = jest.spyOn(NoteToRDFConverter.prototype, "convertVaultWithValidation").mockImplementationOnce(async function (this: NoteToRDFConverter, opts) {
      const staged = await originalWalk.call(this, opts);
      entered(); await gate; return staged;
    });
    const initialization = service.initialize();
    try {
      await started;
      // Raw conversion can emit a label from malformed asset frontmatter;
      // the normal full walk rejects the empty required class.
      harness.syncWrite({ ...EXISTING_TASK, frontmatter: { ...EXISTING_TASK.frontmatter, exo__Asset_label: "Invalid Task", exo__Instance_class: [] } });
      release();
      await initialization;
      expect(await labelsInStore(service)).toEqual([]);
    } finally {
      release();
      await initialization;
      walk.mockRestore();
    }
  });

  it("S8w @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 a queued invalidated lazy read cannot resurrect an ordinary deleted note", async () => {
    const harness = buildApp([EXISTING_TASK, SYNCED_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const converter = new NoteToRDFConverter(adapter);
    const file = adapter.getAllFiles().find((f) => f.path === EXISTING_TASK.path)!;
    const tfile = harness.app.vault.getAbstractFileByPath(file.path);
    if (!(tfile instanceof TFile)) throw new Error("Missing test note");
    const currentService = service;
    const loader = new LazyAssetGraphLoader(converter, { resolveByIRI: () => null }, service.getTripleStore(), (f, isCurrent) => currentService.ensureFileContribution(f, isCurrent));
    await loader.ensureFileLoaded(file);
    loader.forget(converter.notePathToIRI(file.path));

    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const originalRead = harness.app.vault.adapter.read.bind(harness.app.vault.adapter);
    const read = jest.spyOn(harness.app.vault.adapter, "read").mockImplementation(async (path) => {
      if (path === SYNCED_TASK.path) { entered(); await gate; }
      return originalRead(path);
    });
    const convert = jest.spyOn(NoteToRDFConverter.prototype, "convertNote");
    const blocker = service.getIndexer().reindexPathsFromDisk([SYNCED_TASK.path]);
    await started;
    // A deleted file can still be in the metadata cache and an old render's
    // TFile/IFile. The actual delete writer must win over that queued render.
    harness.syncDelete(file.path, true);
    const deletion = service.getIndexer().removeFile(tfile);
    const staleLazy = loader.ensureFileLoaded(file);
    loader.forget(converter.notePathToIRI(file.path));
    try {
      release();
      await Promise.all([blocker, deletion, staleLazy]);
      expect(await labelsInStore(service)).toEqual(["Synced Task"]);
      expect(loader.isLoaded(converter.notePathToIRI(file.path))).toBe(false);
      expect(convert.mock.calls.some(([f]) => f.path === file.path)).toBe(false);
    } finally {
      release();
      convert.mockRestore();
      read.mockRestore();
    }
  });

  it("S8k @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 an invalidated in-flight lazy conversion cannot write through a newer same-path load mark", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    const adapter = new ObsidianVaultAdapter(harness.app.vault, harness.app.metadataCache, harness.app);
    const converter = new NoteToRDFConverter(adapter);
    const file = adapter.getAllFiles()[0];
    const currentService = service;
    const loader = new LazyAssetGraphLoader(converter, { resolveByIRI: () => null }, service.getTripleStore(), (f, isCurrent) => currentService.ensureFileContribution(f, isCurrent));
    const originalConvert = NoteToRDFConverter.prototype.convertNote;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const convert = jest.spyOn(NoteToRDFConverter.prototype, "convertNote").mockImplementationOnce(async function (this: NoteToRDFConverter, f) {
      const stale = await originalConvert.call(this, f);
      entered(); await gate; return stale;
    });
    const additions = jest.spyOn(service.getTripleStore(), "addAll");
    harness.syncWrite({ ...EXISTING_TASK, frontmatter: { ...EXISTING_TASK.frontmatter, exo__Asset_label: "Obsolete Lazy Task" } });
    const first = loader.ensureFileLoaded(file);
    await started;
    loader.forget(converter.notePathToIRI(file.path));
    harness.syncWrite({ ...EXISTING_TASK, frontmatter: { ...EXISTING_TASK.frontmatter, exo__Asset_label: "Fresh Lazy Task" } });
    const second = loader.ensureFileLoaded(file);
    try {
      release();
      await Promise.all([first, second]);
      expect(await labelsInStore(service)).toEqual(["Fresh Lazy Task"]);
      expect(additions.mock.calls.some(([triples]) => triples.some((t) => lex(t.object) === "Obsolete Lazy Task"))).toBe(false);
      expect(loader.isLoaded(converter.notePathToIRI(file.path))).toBe(true);
    } finally {
      release();
      additions.mockRestore();
      convert.mockRestore();
    }
  });

  it("S8x @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 a live edit of a synced statement arriving after refresh replay is reapplied", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    const file = harness.app.vault.getAbstractFileByPath(pathOf(T_UID));
    if (!(file instanceof TFile)) throw new Error("Missing test statement");
    const store = service.getTripleStore();
    const originalClear = store.clear.bind(store);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const clear = jest.spyOn(store, "clear").mockImplementationOnce(async () => {
      entered(); await gate; await originalClear();
    });
    const refresh = service.getIndexer().refresh();
    await started;
    harness.syncWrite(statement(A_UID), { metadataStale: true });
    const edit = service.getIndexer().updateFile(file);
    try {
      release();
      await Promise.all([refresh, edit]);
      expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
    } finally {
      release();
      clear.mockRestore();
    }
  });

  it("S8y @req:adb40e58-ebe7-4c08-b38c-e26d4298c129 a live rename of a synced statement during refresh migrates disk authority", async () => {
    const harness = buildApp([...baseStatements, statement(A_UID)]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    harness.syncWrite(statement(B_UID), { metadataStale: true });
    await syncPaths(service, [pathOf(T_UID)]);
    const store = service.getTripleStore();
    const originalClear = store.clear.bind(store);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const clear = jest.spyOn(store, "clear").mockImplementationOnce(async () => {
      entered(); await gate; await originalClear();
    });
    const refresh = service.getIndexer().refresh();
    await started;
    const oldPath = pathOf(T_UID);
    const newPath = `${ROOT}/renamed-${T_UID}.md`;
    harness.syncDelete(oldPath);
    harness.syncWrite({ ...statement(A_UID), path: newPath }, { metadataStale: true });
    const renamed = harness.app.vault.getAbstractFileByPath(newPath);
    if (!(renamed instanceof TFile)) throw new Error("Missing renamed file");
    const rename = service.getIndexer().renameFile(renamed, oldPath);
    try {
      release();
      await Promise.all([refresh, rename]);
      expect(await statementObjects(service)).toEqual([iriOf(A_UID)]);
      const subjects = await service.query(`SELECT ?s WHERE { ?s <${EXO}Asset_uid> "${T_UID}" }`);
      expect(subjects.map((row) => lex(row.get("s")))).toEqual([`obsidian://vault/${newPath}`]);
    } finally {
      release();
      clear.mockRestore();
    }
  });

  it("makes a pulled asset visible in the shared store after a real SyncCommands sync (no restart)", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await labelsInStore(service)).toEqual(["Existing Task"]);

    // ExoSync pulls a new asset → adapter.write → on disk, NO event fired.
    harness.syncWrite(SYNCED_TASK);

    const { cmds } = makeSyncCommands({
      results: [
        result("synced", { pulledCount: 1, pulledPaths: [SYNCED_TASK.path] }),
      ],
      reindex: realReindex(service),
    });
    await cmds.invokeSync();

    // The synced asset is now visible WITHOUT a restart — this is the fix.
    expect(await labelsInStore(service)).toEqual([
      "Existing Task",
      "Synced Task",
    ]);
  });

  it("WITHOUT the reindex dep the synced asset stays invisible (the bug — dep is load-bearing)", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();

    harness.syncWrite(SYNCED_TASK);

    const { cmds } = makeSyncCommands({
      results: [
        result("synced", { pulledCount: 1, pulledPaths: [SYNCED_TASK.path] }),
      ],
      reindex: undefined, // no post-sync reindex wired → stale store
    });
    await cmds.invokeSync();

    expect(await labelsInStore(service)).toEqual(["Existing Task"]);
  });

  it("reads frontmatter from disk — a stale/empty metadataCache does not hide the synced asset", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();

    // On disk (adapter.read OK) but ABSENT from metadataCache (getFileCache →
    // null). A metadataCache-based reindex (getFrontmatter) would see nothing;
    // the disk-read path still indexes it.
    harness.syncWrite(SYNCED_TASK, { metadataStale: true });

    const { cmds } = makeSyncCommands({
      results: [
        result("synced", { pulledCount: 1, pulledPaths: [SYNCED_TASK.path] }),
      ],
      reindex: realReindex(service),
    });
    await cmds.invokeSync();

    expect(await labelsInStore(service)).toContain("Synced Task");
  });

  it("delete-case: a pulled deletion removes the asset from the store without restart", async () => {
    const harness = buildApp([EXISTING_TASK, SYNCED_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await labelsInStore(service)).toEqual([
      "Existing Task",
      "Synced Task",
    ]);

    // ExoSync pulls a remote deletion → removed from disk, NO event fired.
    harness.syncDelete(SYNCED_TASK.path);

    const { cmds } = makeSyncCommands({
      results: [
        result("synced", { pulledCount: 1, pulledPaths: [SYNCED_TASK.path] }),
      ],
      reindex: realReindex(service),
    });
    await cmds.invokeSync();

    expect(await labelsInStore(service)).toEqual(["Existing Task"]);
  });

  it("gate: a no-op sync (nothing pulled/merged) triggers NO reindex", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();

    const reindex: PostSyncReindex = { run: jest.fn(async () => {}) };
    const { cmds } = makeSyncCommands({
      results: [result("synced", { pulledCount: 0, mergedCount: 0 })],
      reindex,
    });
    await cmds.invokeSync();

    expect(reindex.run).not.toHaveBeenCalled();
  });

  it("gate: a push-only sync (pushedDeletes, nothing pulled/merged) triggers NO reindex", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();

    const reindex: PostSyncReindex = { run: jest.fn(async () => {}) };
    const { cmds } = makeSyncCommands({
      results: [
        result("synced", {
          pushedCount: 1,
          pushedDeletes: ["assetspaces/o/r/gone.md"],
          pulledCount: 0,
          mergedCount: 0,
        }),
      ],
      reindex,
    });
    await cmds.invokeSync();

    // pushedDeletes are NOT a reindex trigger (push side is already
    // event-indexed locally) — the gate is pulledCount/mergedCount only.
    expect(reindex.run).not.toHaveBeenCalled();
  });

  it("merged-only: a sync with mergedPaths but pulledCount 0 still reindexes (gate union covers merges)", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();

    // A 3-way merge resolved a change on disk (mergedCount/mergedPaths), with
    // pulledCount 0 — the reindex must still fire on the mergedPaths branch.
    harness.syncWrite(SYNCED_TASK);

    const reindexSpy = jest.fn((paths: string[]) =>
      service!.reindexPathsFromDisk(paths),
    );
    const { cmds } = makeSyncCommands({
      results: [
        result("synced", {
          pulledCount: 0,
          mergedCount: 1,
          mergedPaths: [SYNCED_TASK.path],
        }),
      ],
      reindex: { run: reindexSpy },
    });
    await cmds.invokeSync();

    expect(reindexSpy).toHaveBeenCalledWith([SYNCED_TASK.path]);
    expect(await labelsInStore(service)).toContain("Synced Task");
  });

  it("BOM/CRLF: a foreign-tool-edited synced asset is parsed from disk, not dropped (no vanish)", async () => {
    // The asset is already in the store (cold-start indexed). ExoSync then
    // pulls a foreign-tool edit of it with a leading BOM + CRLF endings.
    // updateFileFromDisk removes its triples FIRST, then re-parses from disk —
    // without BOM/CRLF normalisation the parse fails and the asset would VANISH.
    const harness = buildApp([EXISTING_TASK, SYNCED_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();
    expect(await labelsInStore(service)).toEqual([
      "Existing Task",
      "Synced Task",
    ]);

    harness.syncWrite(SYNCED_TASK, { bomCrlf: true });

    const { cmds } = makeSyncCommands({
      results: [
        result("synced", { pulledCount: 1, pulledPaths: [SYNCED_TASK.path] }),
      ],
      reindex: realReindex(service),
    });
    await cmds.invokeSync();

    // Still visible — normalisation let the disk-read parser succeed.
    expect(await labelsInStore(service)).toEqual([
      "Existing Task",
      "Synced Task",
    ]);
  });

  it("best-effort: a reindex throw NEVER mutates the sync outcome and surfaces a reload Notice", async () => {
    const harness = buildApp([EXISTING_TASK]);
    service = new SPARQLQueryService(harness.app);
    await service.initialize();

    harness.syncWrite(SYNCED_TASK);

    const { cmds, notices } = makeSyncCommands({
      results: [
        result("synced", { pulledCount: 1, pulledPaths: [SYNCED_TASK.path] }),
      ],
      reindex: {
        run: async () => {
          throw new Error("boom");
        },
      },
    });

    // invokeSync must not reject — the reindex has its own try/catch.
    await expect(cmds.invokeSync()).resolves.toBeUndefined();

    // The store is untouched (no blank-Layout) and a reload Notice is shown.
    expect(await labelsInStore(service)).toEqual(["Existing Task"]);
    expect(notices.some((n) => /reload Obsidian/i.test(n))).toBe(true);
  });
});
