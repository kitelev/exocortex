/**
 * Relations by Layout — the plugin draws what the core computes (RFC 40ac205a
 * phase 1, req 48009c63-78fa-402b-80f2-c7782b4994ee).
 *
 *   P1  blocks: on one vault the set of (block, uid) the plugin draws equals the
 *       one `buildAssetRelationsView` returns — rowClass and referencingProperty
 *       written `[[uid]]` (block A) and `[[uid|label]]` (block B), row classes
 *       and parent links in both forms.
 *   P2  default view (no Layout): the rows the Relations table shows equal the
 *       core default view — Trashed, Cancelled and archived hidden — and the
 *       «show» toggle reveals all of them.
 *   P3  query-table block: the assets the plugin's provider shows equal the
 *       core block rows — one row per asset (a task reached by two paths is one
 *       row), Trashed out.
 *   P8  includeSubclasses: the plugin reads exo__Class_superClass from
 *       metadataCache (scalar and list) and draws the core's rows.
 *   P10 the Relations section below a Layout that covers every relation keeps
 *       «+ Add relation» and says there are no other related assets.
 *   P11 a block draws only the relations through its own property: the notes
 *       that link the goal by exo__Asset_relates are no row of an
 *       ems__Effort_parent block.
 *
 * The vault is synthetic; the plugin side runs the real RelationsRenderer,
 * ExoLayoutRenderer and AssetRelationsTable over a fake metadataCache.
 * Revert-verify: the mutant-driver specs `relationsByLayout.*.spec.json` next to
 * this file, `layoutRelations*.spec.json` / `relationStatus.spec.json` /
 * `layoutBlockStatusLists.spec.json` in packages/core/tests/application/relations,
 * `UniversalLayoutRenderer.relationsRemainder.spec.json` and
 * `IncrementalUpdateHandler.remainder.spec.json` — every harness runs this file.
 */

import React from "react";
import "@testing-library/jest-dom";
import { render } from "@testing-library/react";
import { TFile } from "obsidian";
import {
  IRI,
  InMemoryTripleStore,
  NamedQueryRunner,
  RELATION_STATUS_CANCELLED,
  RELATION_STATUS_TRASHED,
  Triple,
  buildAssetRelationsView,
  collectAssetRelations,
  vaultPathToIRI,
  type AssetRelationsPort,
  type IQueryBodyResolver,
  type Layout,
  type LayoutBlock,
  type QueryTableBlock,
  type RelationRowContext,
} from "@kitelev/exocortex-core";
import { RelationsRenderer } from "../../../../../src/presentation/renderers/layout/RelationsRenderer";
import { AssetMetadataService } from "../../../../../src/presentation/renderers/layout/helpers/AssetMetadataService";
import { ExoLayoutRenderer } from "../../../../../src/presentation/renderers/ExoLayoutRenderer";
import { createRelationRowContext } from "../../../../../src/presentation/renderers/layout/relationRowContext";
import { AssetRelationsTableWithToggle } from "../../../../../src/presentation/components/AssetRelationsTable";
import {
  RELATIONS_ALL_SHOWN_TEXT,
  RELATIONS_EMPTY_ADD_TEXT,
  RELATIONS_EMPTY_TEXT,
} from "../../../../../src/presentation/renderers/layout/RelationsRenderer";
import { createObsidianQueryTableProvider } from "../../../../../src/presentation/renderers/layout/obsidianQueryTable";
import type { AssetRelation } from "../../../../../src/presentation/renderers/layout/types";

const TASK_CLASS = "e5f6a7b8-0001-4e00-8e00-0000000c1a55";
const NOTE_CLASS = "e5f6a7b8-0002-4e00-8e00-0000000c1a55";
const SUB_CLASS = "e5f6a7b8-0004-4e00-8e00-0000000c1a55";
const SUB_SUB_CLASS = "e5f6a7b8-0005-4e00-8e00-0000000c1a55";
const PARENT_PROP = "e5f6a7b8-0003-4e00-8e00-00000000beef";
const GOAL = "f6a7b8c9-0000-4f00-8f00-0000000000a0";
const T1 = "f6a7b8c9-0001-4f00-8f00-0000000000a1";
const T2 = "f6a7b8c9-0002-4f00-8f00-0000000000a2";
const T3 = "f6a7b8c9-0003-4f00-8f00-0000000000a3";
const N1 = "f6a7b8c9-0004-4f00-8f00-0000000000a4";
const N2 = "f6a7b8c9-0005-4f00-8f00-0000000000a5";
const N3 = "f6a7b8c9-0006-4f00-8f00-0000000000a6";
const T4 = "f6a7b8c9-0007-4f00-8f00-0000000000a7";

type Fm = Record<string, unknown>;

/** path → frontmatter of the synthetic vault; every note is `<uid>.md`. */
const VAULT: Record<string, Fm> = {
  [`classes/${TASK_CLASS}.md`]: {
    exo__Asset_uid: TASK_CLASS,
    exo__Asset_label: "ems__Task",
  },
  [`classes/${NOTE_CLASS}.md`]: {
    exo__Asset_uid: NOTE_CLASS,
    exo__Asset_label: "demo__Note",
  },
  // demo__SubSubTask → demo__SubTask (list form) → ems__Task (scalar form).
  [`classes/${SUB_CLASS}.md`]: {
    exo__Asset_uid: SUB_CLASS,
    exo__Asset_label: "demo__SubTask",
    exo__Class_superClass: `[[${TASK_CLASS}]]`,
  },
  [`classes/${SUB_SUB_CLASS}.md`]: {
    exo__Asset_uid: SUB_SUB_CLASS,
    exo__Asset_label: "demo__SubSubTask",
    exo__Class_superClass: [`[[${SUB_CLASS}|demo__SubTask]]`],
  },
  [`properties/${PARENT_PROP}.md`]: {
    exo__Asset_uid: PARENT_PROP,
    exo__Asset_label: "ems__Effort_parent",
  },
  [`statuses/${RELATION_STATUS_TRASHED.uid}.md`]: {
    exo__Asset_uid: RELATION_STATUS_TRASHED.uid,
    exo__Asset_label: RELATION_STATUS_TRASHED.label,
  },
  [`statuses/${RELATION_STATUS_CANCELLED.uid}.md`]: {
    exo__Asset_uid: RELATION_STATUS_CANCELLED.uid,
    exo__Asset_label: RELATION_STATUS_CANCELLED.label,
  },
  [`goals/${GOAL}.md`]: {
    exo__Asset_uid: GOAL,
    exo__Asset_label: "Parity goal",
  },
  [`tasks/${T1}.md`]: {
    exo__Asset_uid: T1,
    exo__Asset_label: "Parity task one",
    exo__Instance_class: `[[${TASK_CLASS}]]`,
    ems__Effort_parent: `[[${GOAL}]]`,
  },
  [`tasks/${T2}.md`]: {
    exo__Asset_uid: T2,
    exo__Asset_label: "Parity task two",
    exo__Instance_class: [`[[${TASK_CLASS}|ems__Task]]`],
    ems__Effort_parent: `[[${GOAL}|Parity goal]]`,
  },
  [`tasks/${T3}.md`]: {
    exo__Asset_uid: T3,
    exo__Asset_label: "Parity task trashed",
    exo__Instance_class: `[[${TASK_CLASS}]]`,
    ems__Effort_parent: `[[${GOAL}]]`,
    ems__Effort_status: `[[${RELATION_STATUS_TRASHED.uid}]]`,
  },
  [`tasks/${T4}.md`]: {
    exo__Asset_uid: T4,
    exo__Asset_label: "Parity task of a subclass",
    exo__Instance_class: `[[${SUB_SUB_CLASS}]]`,
    ems__Effort_parent: `[[${GOAL}]]`,
  },
  [`notes/${N1}.md`]: {
    exo__Asset_uid: N1,
    exo__Asset_label: "Parity note open",
    exo__Instance_class: `[[${NOTE_CLASS}]]`,
    exo__Asset_relates: [`[[${GOAL}]]`],
  },
  [`notes/${N2}.md`]: {
    exo__Asset_uid: N2,
    exo__Asset_label: "Parity note cancelled",
    exo__Instance_class: `[[${NOTE_CLASS}]]`,
    exo__Asset_relates: [`[[${GOAL}]]`],
    ems__Effort_status: `[[${RELATION_STATUS_CANCELLED.uid}|${RELATION_STATUS_CANCELLED.label}]]`,
  },
  [`notes/${N3}.md`]: {
    exo__Asset_uid: N3,
    exo__Asset_label: "Parity note archived",
    exo__Instance_class: `[[${NOTE_CLASS}]]`,
    exo__Asset_relates: [`[[${GOAL}]]`],
    exo__Asset_isArchived: true,
  },
};
const GOAL_PATH = `goals/${GOAL}.md`;

const files = new Map<string, TFile>(
  // The jest mock of TFile takes the path (the Obsidian typings declare no argument).
  Object.keys(VAULT).map((path) => [
    path,
    new (TFile as unknown as new (p: string) => TFile)(path),
  ]),
);
const byBasename = new Map<string, TFile>(
  [...files.values()].map((f) => [f.basename, f]),
);

/** Notes whose frontmatter names the goal — what Obsidian's backlinks would list. */
function backlinksOf(targetPath: string): Set<string> {
  const target = files.get(targetPath);
  const out = new Set<string>();
  if (!target) return out;
  for (const [path, fm] of Object.entries(VAULT)) {
    if (JSON.stringify(fm).includes(`[[${target.basename}`)) out.add(path);
  }
  return out;
}

const app = {
  metadataCache: {
    getFirstLinkpathDest: (linkpath: string) =>
      files.get(linkpath) ??
      byBasename.get(linkpath.replace(/\.md$/, "")) ??
      null,
    getFileCache: (file: TFile) => {
      const fm = VAULT[file.path];
      return fm ? { frontmatter: fm } : null;
    },
  },
  vault: {
    getAbstractFileByPath: (path: string) => files.get(path) ?? null,
  },
};

const vaultAdapter = {
  getAbstractFileByPath: (path: string) => files.get(path) ?? null,
  getFrontmatter: (file: { path: string } | null) =>
    file ? (VAULT[file.path] ?? null) : null,
};

function pluginRenderer(): RelationsRenderer {
  return new RelationsRenderer(
    app as never,
    {} as never,
    {} as never,
    { getBacklinks: (path: string) => backlinksOf(path) } as never,
    new AssetMetadataService(app as never),
    {} as never,
    (() => {}) as never,
    vaultAdapter as never,
  );
}

/** The core's view of the same vault: the same port shape, no Obsidian. */
const corePort: AssetRelationsPort = {
  backlinks: (path) => backlinksOf(path),
  file: (path) => (files.has(path) ? {} : null),
  frontmatter: (path) => VAULT[path] ?? null,
};
const fmOfUid = (uuid: string): Fm | undefined =>
  VAULT[[...files.keys()].find((p) => p.endsWith(`/${uuid}.md`)) ?? ""];
const coreContext: RelationRowContext = {
  resolveUid: (uuid) => {
    const label = fmOfUid(uuid)?.["exo__Asset_label"];
    return typeof label === "string" ? label : null;
  },
  superClassesOf: (ref) => {
    const raw = fmOfUid(
      ref.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0],
    )?.["exo__Class_superClass"];
    return Array.isArray(raw)
      ? (raw as string[])
      : typeof raw === "string"
        ? [raw]
        : [];
  },
};

function backlinksBlock(
  uid: string,
  rowClass: string,
  referencingProperty: string,
): LayoutBlock {
  return {
    kind: "backlinks-table",
    uid,
    title: uid,
    collapsed: false,
    layoutRef: null,
    order: null,
    sourcePath: `${uid}.md`,
    rowClass,
    referencingProperty,
    columns: ["exo__Asset_label"],
    sortBy: null,
    sortOrder: "asc",
    limit: null,
    showArchived: false,
  };
}

// normalizeRef: `[[uid]]` → uid, `[[uid|label]]` → label.
const BLOCKS: LayoutBlock[] = [
  backlinksBlock("block-by-uid", TASK_CLASS, PARENT_PROP),
  backlinksBlock("block-by-label", "ems__Task", "ems__Effort_parent"),
];
const LAYOUT: Layout = {
  uid: "layout-goal",
  label: "Goal",
  targetClass: "demo__Goal",
  blocks: BLOCKS.map((b) => b.uid),
  priority: 0,
  coexistsWithDefault: true,
  sourcePath: "layout-goal.md",
};
const snapshot = {
  layouts: [LAYOUT],
  blocks: BLOCKS,
  blocksByUid: new Map(BLOCKS.map((b) => [b.uid, b])),
  blocksByLabel: new Map<string, LayoutBlock>(),
};

function enhance(el: HTMLElement): HTMLElement {
  const anyEl = el as unknown as {
    setAttr: (k: string, v: string) => void;
    createDiv: (o?: {
      cls?: string | string[];
      attr?: Record<string, string>;
      text?: string;
    }) => HTMLElement;
  };
  anyEl.setAttr = (k, v) => el.setAttribute(k, v);
  anyEl.createDiv = (o) => {
    const child = document.createElement("div");
    if (o?.text) child.textContent = o.text;
    if (o?.cls)
      child.className = Array.isArray(o.cls) ? o.cls.join(" ") : o.cls;
    for (const [k, v] of Object.entries(o?.attr ?? {}))
      child.setAttribute(k, v);
    (el as unknown as { appendChild(c: unknown): void }).appendChild(child);
    return enhance(child);
  };
  (
    el as unknown as {
      createEl: (
        tag: string,
        o?: { cls?: string; text?: string },
      ) => HTMLElement;
    }
  ).createEl = (tag, o) => {
    const child = document.createElement(tag);
    if (o?.text) child.textContent = o.text;
    if (o?.cls) child.className = o.cls;
    (el as unknown as { appendChild(c: unknown): void }).appendChild(child);
    return enhance(child);
  };
  return el;
}

async function pluginBlockRows(
  layout: Layout = LAYOUT,
  snap = snapshot,
): Promise<string[]> {
  const relations = await pluginRenderer().getAssetRelations(
    files.get(GOAL_PATH) as never,
    {},
  );
  const drawn: string[] = [];
  const reactRenderer = {
    render: jest.fn((_container: HTMLElement, element: React.ReactElement) => {
      const props = element.props as { title?: string; rows?: AssetRelation[] };
      for (const row of props.rows ?? []) {
        drawn.push(`${props.title}|${String(row.metadata["exo__Asset_uid"])}`);
      }
    }),
    cleanup: jest.fn(),
  };
  const renderer = new ExoLayoutRenderer({
    app: app as never,
    reactRenderer: reactRenderer as never,
    logger: {
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    } as never,
    snapshotProvider: () => snap,
    relationContext: createRelationRowContext(app as never),
  });
  await renderer.render(
    enhance(document.createElement("div")),
    files.get(GOAL_PATH) as never,
    layout,
    relations,
  );
  return drawn.sort();
}

async function coreView(layout: Layout | null, snap = snapshot) {
  const relations = await collectAssetRelations(
    { path: GOAL_PATH, basename: GOAL },
    corePort,
  );
  return buildAssetRelationsView({
    relations,
    layout,
    resolveBlock: (ref) => snap.blocksByUid.get(ref) ?? null,
    context: coreContext,
    describeAsset: () => null,
  });
}

/** The titles the Relations table shows for a relation list. */
function tableTitles(
  relations: AssetRelation[],
  showArchived: boolean,
): string[] {
  const { container } = render(
    React.createElement(AssetRelationsTableWithToggle, {
      relations,
      groupByProperty: false,
      showProperties: [],
      showEffortVotes: false,
      onToggleEffortVotes: () => {},
      showArchived,
      onToggleArchived: () => {},
    }),
  );
  const text = container.textContent ?? "";
  return Object.values(VAULT)
    .map((fm) => String(fm["exo__Asset_label"]))
    .filter((label) => label.startsWith("Parity ") && text.includes(label))
    .sort();
}

const labelOf = (uid: string | null): string =>
  String(
    Object.values(VAULT).find((fm) => fm["exo__Asset_uid"] === uid)?.[
      "exo__Asset_label"
    ],
  );

describe("relations by Layout: the plugin draws what the core computes (req 48009c63)", () => {
  test("P1 @req:48009c63-78fa-402b-80f2-c7782b4994ee blocks: the (block, uid) rows of the plugin equal the core's in both link forms", async () => {
    const view = await coreView(LAYOUT);
    const core = view.blocks
      .flatMap((b) => b.rows.map((r) => `${b.title}|${String(r.uid)}`))
      .sort();
    const expected = ["block-by-label", "block-by-uid"]
      .flatMap((b) => [`${b}|${T1}`, `${b}|${T2}`])
      .sort();
    expect(core).toEqual(expected);
    expect(await pluginBlockRows()).toEqual(core);
  });

  test("P2 @req:48009c63-78fa-402b-80f2-c7782b4994ee default view: the Relations table shows the core's rows, hidden ones only under the toggle", async () => {
    const view = await coreView(null);
    const coreShown = view.groups
      .flatMap((g) => g.rows.map((r) => labelOf(r.uid)))
      .sort();
    expect(coreShown).toEqual(
      [
        "Parity note open",
        "Parity task of a subclass",
        "Parity task one",
        "Parity task two",
      ].sort(),
    );
    const relations = await pluginRenderer().getAssetRelations(
      files.get(GOAL_PATH) as never,
      {},
    );
    expect(tableTitles(relations, false)).toEqual(coreShown);
    expect(tableTitles(relations, true)).toEqual(
      [
        "Parity note archived",
        "Parity note cancelled",
        "Parity note open",
        "Parity task of a subclass",
        "Parity task one",
        "Parity task trashed",
        "Parity task two",
      ].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// P3 — a query-table block over the same vault: tasks whose ems__Effort_parent
// is the goal ∪ tasks a contribution links to the goal. T1 is reached by both
// paths (two rows of the query, `?via` differs), T3 is Trashed.
// ---------------------------------------------------------------------------

const EMS = "https://exocortex.my/ontology/ems#";
const DEMO = "https://exocortex.my/ontology/demo#";
const QUERY_UID = "a7b8c9d0-0001-4a00-8a00-00000000a0e1";
const CONTRIBUTION_PATH =
  "contributions/a7b8c9d0-0002-4a00-8a00-00000000a0e2.md";
const TASKS_QUERY = `PREFIX ems: <${EMS}>
PREFIX demo: <${DEMO}>
SELECT ?task ?via WHERE {
  { ?task ems:Effort_parent $currentAsset . BIND("parent" AS ?via) }
  UNION
  {
    ?c demo:Contribution_objective $currentAsset .
    ?c demo:Contribution_effort ?task .
    BIND("contribution" AS ?via)
  }
}`;

async function tasksRunner(): Promise<NamedQueryRunner> {
  const store = new InMemoryTripleStore();
  const iri = (path: string): IRI => new IRI(vaultPathToIRI(path));
  for (const t of [T1, T2, T3]) {
    await store.add(
      new Triple(
        iri(`tasks/${t}.md`),
        new IRI(`${EMS}Effort_parent`),
        iri(GOAL_PATH),
      ),
    );
  }
  await store.add(
    new Triple(
      iri(CONTRIBUTION_PATH),
      new IRI(`${DEMO}Contribution_objective`),
      iri(GOAL_PATH),
    ),
  );
  await store.add(
    new Triple(
      iri(CONTRIBUTION_PATH),
      new IRI(`${DEMO}Contribution_effort`),
      iri(`tasks/${T1}.md`),
    ),
  );
  const bodies = {
    resolveSparql: async () => TASKS_QUERY,
  } as unknown as IQueryBodyResolver;
  return new NamedQueryRunner(bodies, store);
}

const QUERY_BLOCK: QueryTableBlock = {
  kind: "query-table",
  uid: "block-query",
  title: "block-query",
  collapsed: false,
  layoutRef: null,
  order: null,
  sourcePath: "block-query.md",
  query: QUERY_UID,
  limit: 50,
  emptyText: "",
};

describe("relations by Layout: query-table rows (req 48009c63)", () => {
  test("P3 @req:48009c63-78fa-402b-80f2-c7782b4994ee the plugin's query-table provider shows the core's rows: one per asset, Trashed out", async () => {
    const runner = await tasksRunner();
    const layout: Layout = { ...LAYOUT, blocks: [QUERY_BLOCK.uid] };
    const view = await buildAssetRelationsView({
      relations: [],
      layout,
      resolveBlock: (ref) => (ref === QUERY_BLOCK.uid ? QUERY_BLOCK : null),
      context: coreContext,
      describeAsset: (path) =>
        VAULT[path]
          ? {
              metadata: VAULT[path],
              basename: path.split("/").pop()!.replace(/\.md$/, ""),
            }
          : null,
      runQuery: (block) =>
        runner.run(block.query, { currentAsset: vaultPathToIRI(GOAL_PATH) }),
    });
    const core = view.blocks.flatMap((b) => b.rows.map((r) => r.path)).sort();
    expect(core).toEqual([`tasks/${T1}.md`, `tasks/${T2}.md`]);

    const provider = createObsidianQueryTableProvider({
      app: app as never,
      plugin: {} as never,
      runner,
      queryLabels: { resolveLabel: () => "Tasks of the goal" },
    });
    const outcome = await provider({ path: GOAL_PATH }, QUERY_BLOCK);
    expect(outcome.kind).toBe("rows");
    if (outcome.kind !== "rows") return;
    const plugin = outcome.rows
      .map((cells) => cells[0])
      .map((cell) => (cell.kind === "link" ? cell.path : `text:${cell.text}`))
      .sort();
    expect(plugin).toEqual(core);
    expect(outcome.total).toBe(core.length);
  });
});

describe("relations by Layout: subclasses and the all-shown section (req 48009c63)", () => {
  test("P8 @req:48009c63-78fa-402b-80f2-c7782b4994ee includeSubclasses: the plugin follows exo__Class_superClass (scalar and list) like the core", async () => {
    const block = {
      ...backlinksBlock("block-with-subclasses", TASK_CLASS, PARENT_PROP),
      includeSubclasses: true,
    } as LayoutBlock;
    const layout: Layout = { ...LAYOUT, blocks: [block.uid] };
    const snap = {
      ...snapshot,
      blocks: [block],
      blocksByUid: new Map([[block.uid, block]]),
    };
    const view = await coreView(layout, snap);
    const core = view.blocks
      .flatMap((b) => b.rows.map((r) => `${b.title}|${String(r.uid)}`))
      .sort();
    expect(core).toEqual(
      [T1, T2, T4].map((t) => `block-with-subclasses|${t}`).sort(),
    );
    expect(await pluginBlockRows(layout, snap)).toEqual(core);
  });

  test("P10 @req:48009c63-78fa-402b-80f2-c7782b4994ee the section stays when the blocks cover every relation: «+ Add relation», no «No related assets yet»", async () => {
    const el = enhance(document.createElement("div"));
    await pluginRenderer().render(
      el,
      [],
      {},
      undefined,
      false,
      files.get(GOAL_PATH) as never,
      RELATIONS_ALL_SHOWN_TEXT,
    );
    const text = el.textContent ?? "";
    expect(text).toContain(RELATIONS_ALL_SHOWN_TEXT);
    expect(text).toContain(RELATIONS_EMPTY_ADD_TEXT);
    expect(text).not.toContain(RELATIONS_EMPTY_TEXT);
  });

  test("P11 @req:48009c63-78fa-402b-80f2-c7782b4994ee a block draws only the relations through its own property: no note linked by exo__Asset_relates is a row", async () => {
    const rows = await pluginBlockRows();
    expect(rows.filter((r) => r.startsWith("block-by-label|")).length).toBeGreaterThan(0);
    for (const note of [N1, N2, N3]) {
      expect(rows.filter((r) => r.endsWith(`|${note}`))).toEqual([]);
    }
  });
});
