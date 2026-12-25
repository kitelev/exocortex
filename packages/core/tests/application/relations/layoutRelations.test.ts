/**
 * Relations of an asset by its Layout, computed in the core (RFC 40ac205a
 * phase 1, req 48009c63-78fa-402b-80f2-c7782b4994ee).
 *
 * One axis per scenario of the requirement:
 *   R1  rowClass / referencingProperty match in either link form
 *   R2  subclasses match only with includeSubclasses
 *   R3  the status rule (defaults and a block's own lists)
 *   R4  one row per asset (backlinks and query blocks)
 *   R5  the row contract of a query-table block (a row without an asset is
 *       kept by the row rule with asset null)
 *   R6a/R6b  a task reached by either path of a query (engine-backed)
 *   R7  the default view hides archived, Trashed and Cancelled under one toggle
 *   R8a/R8b  the remainder leaves out the assets a backlinks block shows /
 *       hides (R8b: a row hidden BY the block does not come back below it)
 *   R9a/R9b  the properties a query binds to $currentAsset / the remainder
 *       leaves their groups out
 *   R10a–R10f  MINUS (a), FILTER NOT EXISTS (b), FILTER(!EXISTS) (e),
 *       ?currentAsset (c) are not bindings; `$currentAsset ^p ?x` is — next to
 *       a forward binding (d) and alone (f)
 *   R11 a query row without an asset is not a core row but counts in the
 *       block total, as in the plugin footer
 *   R12 rows with equal sort keys keep one order whatever order they arrive in
 *   R13a–R13d  the status lists of a backlinks block (absent / YAML null /
 *       a stray value → defaults, `[]` → none, a list → its own; an empty
 *       string and a list of empty items → defaults) / R13b includeSubclasses
 *   R14a–R14c  showArchived, sortOrder desc, the limit after closed rows go last
 *   R15 a [[uid]] status matches the built-in defaults without a resolver
 *   R16 a source referencing the asset only through exo__Statement_* is not a
 *       relation; R2b a superclass chain is followed MAX_SUPERCLASS_DEPTH deep;
 *       R3b a block hiding Done shows Trashed
 *
 * Fixtures are synthetic. Revert-verify: mutant-driver spec
 * `layoutRelations.spec.json` next to this file.
 */

import "reflect-metadata";
import {
  buildAssetRelationsView,
  computeRelationsRemainder,
  firstValueVaultPath,
  layoutRemainderExclusions,
  queryPropertiesBoundToCurrentAsset,
  selectBacklinksBlockRows,
  selectQueryBlockRows,
  type RelationRowAsset,
  type RelationRowContext,
  type RelationRowLike,
} from "../../../src/application/relations/layoutRelations";
import {
  RELATION_STATUS_CANCELLED,
  RELATION_STATUS_DONE,
  RELATION_STATUS_TRASHED,
  isHiddenInDefaultView,
} from "../../../src/application/relations/relationStatus";
import { collectAssetRelations } from "../../../src/application/relations/collectAssetRelations";
import type { Layout } from "../../../src/domain/layout/Layout";
import {
  BACKLINKS_TABLE_BLOCK_CLASS_UID,
  createLayoutBlockFromFrontmatter,
  type BacklinksTableBlock,
  type LayoutBlock,
  type QueryTableBlock,
} from "../../../src/domain/layout/LayoutBlock";
import { Literal } from "../../../src/domain/models/rdf/Literal";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { NamedQueryRunner } from "../../../src/services/NamedQueryRunner";
import { IRI } from "../../../src/domain/models/rdf/IRI";
import { Triple } from "../../../src/domain/models/rdf/Triple";
import { vaultPathToIRI } from "../../../src/infrastructure/vault/iri";
import type { IQueryBodyResolver } from "../../../src/interfaces/IQueryBodyResolver";

const TASK_CLASS = "a1b2c3d4-0001-4a00-8a00-0000000c1a55";
const ERRAND_CLASS = "a1b2c3d4-0002-4a00-8a00-0000000c1a55";
const LOOP_A_CLASS = "a1b2c3d4-0003-4a00-8a00-0000000c1a55";
const LOOP_B_CLASS = "a1b2c3d4-0004-4a00-8a00-0000000c1a55";
const PARENT_PROP = "b2c3d4e5-0001-4b00-8b00-00000000beef";

const LABELS: Record<string, string> = {
  [TASK_CLASS]: "ems__Task",
  [ERRAND_CLASS]: "demo__Errand",
  [LOOP_A_CLASS]: "demo__LoopA",
  [LOOP_B_CLASS]: "demo__LoopB",
  [PARENT_PROP]: "ems__Effort_parent",
  [RELATION_STATUS_TRASHED.uid]: RELATION_STATUS_TRASHED.label,
  [RELATION_STATUS_CANCELLED.uid]: RELATION_STATUS_CANCELLED.label,
  [RELATION_STATUS_DONE.uid]: RELATION_STATUS_DONE.label,
};
const SUPER: Record<string, string[]> = {
  [ERRAND_CLASS]: [`[[${TASK_CLASS}]]`],
  [LOOP_A_CLASS]: [`[[${LOOP_B_CLASS}]]`],
  [LOOP_B_CLASS]: [`[[${LOOP_A_CLASS}]]`],
};

/** UUID → label; the uid of a `[[uid|…]]` reference → its super classes. */
const context: RelationRowContext = {
  resolveUid: (uuid) => LABELS[uuid] ?? null,
  superClassesOf: (ref) => {
    const target = ref.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0];
    return SUPER[target] ?? [];
  },
};

function relation(
  uid: string,
  title: string,
  fm: Record<string, unknown>,
  propertyName: string | undefined = "ems__Effort_parent",
  extra: Partial<RelationRowLike> = {},
): RelationRowLike {
  return {
    path: `tasks/${uid}.md`,
    title,
    metadata: { exo__Asset_uid: uid, exo__Asset_label: title, ...fm },
    propertyName,
    ...extra,
  };
}

function backlinksBlock(
  overrides: Partial<BacklinksTableBlock> = {},
): BacklinksTableBlock {
  return {
    kind: "backlinks-table",
    uid: overrides.uid ?? "block-tasks",
    title: "Tasks",
    collapsed: false,
    layoutRef: null,
    order: null,
    sourcePath: "block-tasks.md",
    rowClass: TASK_CLASS,
    referencingProperty: PARENT_PROP,
    columns: ["exo__Asset_label"],
    sortBy: null,
    sortOrder: "asc",
    limit: null,
    showArchived: false,
    ...overrides,
  };
}

const uidsOf = (
  rows: readonly { readonly uid: string | null }[],
): (string | null)[] => rows.map((r) => r.uid);

const T1 = "c3d4e5f6-0001-4c00-8c00-00000000aa51";
const T2 = "c3d4e5f6-0002-4c00-8c00-00000000aa52";
const T3 = "c3d4e5f6-0003-4c00-8c00-00000000aa53";
const T4 = "c3d4e5f6-0004-4c00-8c00-00000000aa54";
const T5 = "c3d4e5f6-0005-4c00-8c00-00000000aa55";

describe("relations by Layout in the core (req 48009c63)", () => {
  test("R1 @req:48009c63-78fa-402b-80f2-c7782b4994ee rowClass and referencingProperty match in [[uid]] and [[uid|label]] forms", () => {
    const relations = [
      relation(T1, "First", { exo__Instance_class: `[[${TASK_CLASS}]]` }),
      relation(T2, "Second", {
        exo__Instance_class: [`[[${TASK_CLASS}|ems__Task]]`],
      }),
    ];
    // normalizeRef of `[[uid]]` gives the uid, of `[[uid|label]]` the label.
    const forms: Array<[string, string]> = [
      [TASK_CLASS, PARENT_PROP],
      [TASK_CLASS, "ems__Effort_parent"],
      ["ems__Task", PARENT_PROP],
      ["ems__Task", "ems__Effort_parent"],
    ];
    for (const [rowClass, referencingProperty] of forms) {
      const selection = selectBacklinksBlockRows(
        relations,
        backlinksBlock({ rowClass, referencingProperty }),
        context,
      );
      expect({
        rowClass,
        referencingProperty,
        rows: uidsOf(selection.rows),
      }).toEqual({
        rowClass,
        referencingProperty,
        rows: [T1, T2],
      });
    }
  });

  test("R2 @req:48009c63-78fa-402b-80f2-c7782b4994ee a subclass matches through exo__Class_superClass only with includeSubclasses", () => {
    const relations = [
      relation(T1, "Task", { exo__Instance_class: `[[${TASK_CLASS}]]` }),
      relation(T2, "Errand", { exo__Instance_class: `[[${ERRAND_CLASS}]]` }),
      relation(T3, "Loop", { exo__Instance_class: `[[${LOOP_A_CLASS}]]` }),
    ];
    const without = selectBacklinksBlockRows(
      relations,
      backlinksBlock(),
      context,
    );
    expect(uidsOf(without.rows)).toEqual([T1]);
    const withSub = selectBacklinksBlockRows(
      relations,
      backlinksBlock({ includeSubclasses: true }),
      context,
    );
    // The errand's class is a subclass of the task class; the loop's chain is a
    // cycle that never reaches it and ends.
    expect(uidsOf(withSub.rows)).toEqual([T2, T1]);
  });

  test("R3 @req:48009c63-78fa-402b-80f2-c7782b4994ee the status rule: Trashed and Cancelled hidden, Done last and closed; a block's own lists win", () => {
    const relations = [
      relation(T1, "B open", { exo__Instance_class: `[[${TASK_CLASS}]]` }),
      relation(T2, "A done", {
        exo__Instance_class: `[[${TASK_CLASS}]]`,
        ems__Effort_status: `[[${RELATION_STATUS_DONE.uid}]]`,
      }),
      relation(T3, "C trashed", {
        exo__Instance_class: `[[${TASK_CLASS}]]`,
        ems__Effort_status: `[[${RELATION_STATUS_TRASHED.uid}]]`,
      }),
      relation(T4, "D cancelled", {
        exo__Instance_class: `[[${TASK_CLASS}]]`,
        ems__Effort_status: "[[ems__EffortStatusCancelled]]",
      }),
    ];
    const byDefault = selectBacklinksBlockRows(
      relations,
      backlinksBlock(),
      context,
    );
    expect(byDefault.rows.map((r) => [r.uid, r.closed])).toEqual([
      [T1, false],
      [T2, true],
    ]);
    expect(byDefault.total).toBe(2);

    const own = selectBacklinksBlockRows(
      relations,
      backlinksBlock({
        hiddenStatuses: [],
        closedStatuses: [
          `[[${RELATION_STATUS_TRASHED.uid}|${RELATION_STATUS_TRASHED.label}]]`,
        ],
      }),
      context,
    );
    expect(own.rows.map((r) => [r.uid, r.closed])).toEqual([
      [T2, false],
      [T1, false],
      [T4, false],
      [T3, true],
    ]);
  });

  test("R4 @req:48009c63-78fa-402b-80f2-c7782b4994ee one row per asset in a backlinks block and in a query block", () => {
    const relations = [
      relation(T1, "Twice", { exo__Instance_class: `[[${TASK_CLASS}]]` }),
      relation(T1, "Twice", {
        exo__Instance_class: [`[[${TASK_CLASS}]]`, "[[demo__Other]]"],
      }),
    ];
    const backlinks = selectBacklinksBlockRows(
      relations,
      backlinksBlock(),
      context,
    );
    expect(uidsOf(backlinks.rows)).toEqual([T1]);

    const describe = (path: string): RelationRowAsset | null =>
      path === `tasks/${T1}.md`
        ? { metadata: { exo__Asset_uid: T1 }, basename: T1 }
        : null;
    const query = selectQueryBlockRows(
      [`tasks/${T1}.md`, `tasks/${T1}.md`],
      (row) => row,
      describe,
      context,
    );
    expect(query.rows.map((r) => r.asset?.uid)).toEqual([T1]);
  });

  test("R5 @req:48009c63-78fa-402b-80f2-c7782b4994ee a query row is the asset of its first value: uid, name, classes, status, closed; a row without an asset is kept with asset null", () => {
    const assets: Record<string, RelationRowAsset> = {
      [`tasks/${T1}.md`]: {
        metadata: {
          exo__Asset_uid: T1,
          exo__Asset_label: "Labelled",
          exo__Instance_class: `[[${TASK_CLASS}]]`,
        },
        basename: T1,
      },
      [`tasks/${T2}.md`]: {
        metadata: {
          exo__Asset_uid: T2,
          ems__Effort_status: `[[${RELATION_STATUS_DONE.uid}]]`,
        },
        basename: "unlabelled-file",
      },
      [`tasks/${T3}.md`]: {
        metadata: {
          exo__Asset_uid: T3,
          ems__Effort_status: `[[${RELATION_STATUS_TRASHED.uid}]]`,
        },
        basename: T3,
      },
    };
    const rows = [
      `tasks/${T2}.md`,
      "https://example.org/x",
      `tasks/${T3}.md`,
      `tasks/${T1}.md`,
    ];
    const selection = selectQueryBlockRows(
      rows,
      (row) => (row.startsWith("https:") ? null : row),
      (path) => assets[path] ?? null,
      context,
    );
    expect(selection.rows.map((r) => [r.item, r.asset])).toEqual([
      ["https://example.org/x", null],
      [
        `tasks/${T1}.md`,
        {
          path: `tasks/${T1}.md`,
          uid: T1,
          name: "Labelled",
          classes: [`[[${TASK_CLASS}]]`],
          status: null,
          closed: false,
        },
      ],
      [
        `tasks/${T2}.md`,
        {
          path: `tasks/${T2}.md`,
          uid: T2,
          name: "unlabelled-file",
          classes: [],
          status: RELATION_STATUS_DONE.label,
          closed: true,
        },
      ],
    ]);
  });
});

// ---------------------------------------------------------------------------
// The «Tasks» block of an objective (RFC 40ac205a §Решения): tasks through the
// objective's contributions ∪ tasks whose ems__Effort_parent is the objective.
// ---------------------------------------------------------------------------

const DEMO = "https://exocortex.my/ontology/demo#";
const EMS = "https://exocortex.my/ontology/ems#";
const TASKS_OF_OBJECTIVE = `PREFIX demo: <${DEMO}>
PREFIX ems: <${EMS}>
SELECT DISTINCT ?task WHERE {
  {
    ?contribution demo:Contribution_objective $currentAsset .
    ?contribution demo:Contribution_effort ?task .
  }
  UNION
  {
    ?task ems:Effort_parent $currentAsset .
  }
}`;

const GOAL = `objectives/${T5}.md`;
const BY_CONTRIBUTION = `tasks/${T1}.md`;
const BY_PARENT = `tasks/${T2}.md`;
const CONTRIBUTION = `contributions/${T3}.md`;

async function objectiveStore(): Promise<InMemoryTripleStore> {
  const store = new InMemoryTripleStore();
  const iri = (path: string): IRI => new IRI(vaultPathToIRI(path));
  await store.add(
    new Triple(
      iri(CONTRIBUTION),
      new IRI(`${DEMO}Contribution_objective`),
      iri(GOAL),
    ),
  );
  await store.add(
    new Triple(
      iri(CONTRIBUTION),
      new IRI(`${DEMO}Contribution_effort`),
      iri(BY_CONTRIBUTION),
    ),
  );
  await store.add(
    new Triple(iri(BY_PARENT), new IRI(`${EMS}Effort_parent`), iri(GOAL)),
  );
  return store;
}

async function tasksOfObjective(): Promise<string[]> {
  const resolver = {
    resolveSparql: async () => TASKS_OF_OBJECTIVE,
  } as unknown as IQueryBodyResolver;
  const runner = new NamedQueryRunner(resolver, await objectiveStore());
  const result = await runner.run("d4e5f6a7-0001-4d00-8d00-00000000a0e1", {
    currentAsset: vaultPathToIRI(GOAL),
  });
  if (result === null || result.kind !== "select")
    throw new Error("no SELECT result");
  const selection = selectQueryBlockRows(
    result.rows,
    (row) => firstValueVaultPath(row, result.variables),
    (path) => ({ metadata: { exo__Asset_uid: path }, basename: path }),
    context,
  );
  return selection.rows.map((r) => r.asset?.path ?? "");
}

describe("the Tasks block of an objective (req 48009c63)", () => {
  test("R6a @req:48009c63-78fa-402b-80f2-c7782b4994ee a task linked only by a contribution is a row", async () => {
    expect(await tasksOfObjective()).toContain(BY_CONTRIBUTION);
  });

  test("R6b @req:48009c63-78fa-402b-80f2-c7782b4994ee a task linked only by ems__Effort_parent is a row", async () => {
    expect(await tasksOfObjective()).toContain(BY_PARENT);
  });
});

// ---------------------------------------------------------------------------
// The default view and the remainder below a coexisting Layout.
// ---------------------------------------------------------------------------

function layoutOf(
  blocks: LayoutBlock[],
  coexistsWithDefault = true,
): {
  layout: Layout;
  resolveBlock: (ref: string) => LayoutBlock | null;
} {
  const byUid = new Map(blocks.map((b) => [b.uid, b]));
  return {
    layout: {
      uid: "layout-objective",
      label: "Objective",
      targetClass: "demo__Objective",
      blocks: blocks.map((b) => `[[${b.uid}]]`),
      priority: 0,
      coexistsWithDefault,
      sourcePath: "layout-objective.md",
    },
    resolveBlock: (ref) =>
      byUid.get(ref.replace(/^\[\[/, "").replace(/\]\]$/, "")) ?? null,
  };
}

const queryBlock: QueryTableBlock = {
  kind: "query-table",
  uid: "block-query",
  title: "Tasks",
  collapsed: false,
  layoutRef: null,
  order: null,
  sourcePath: "block-query.md",
  query: "d4e5f6a7-0001-4d00-8d00-00000000a0e1",
  limit: 50,
  emptyText: "",
};

describe("default view and remainder (req 48009c63)", () => {
  const open = relation(T1, "Open", {
    exo__Instance_class: `[[${TASK_CLASS}]]`,
  });
  const trashed = relation(T2, "Trashed", {
    exo__Instance_class: `[[${TASK_CLASS}]]`,
    ems__Effort_status: `[[${RELATION_STATUS_TRASHED.uid}]]`,
  });
  const archived = relation(
    T3,
    "Archived",
    { exo__Instance_class: "[[demo__Note]]" },
    "exo__Asset_relates",
    { isArchived: true },
  );
  const cancelled = relation(
    T4,
    "Cancelled",
    {
      exo__Instance_class: "[[demo__Note]]",
      ems__Effort_status: `[[${RELATION_STATUS_CANCELLED.uid}|${RELATION_STATUS_CANCELLED.label}]]`,
    },
    "exo__Asset_relates",
  );
  const contribution = relation(
    T5,
    "Contribution",
    { exo__Instance_class: "[[demo__Contribution]]" },
    "demo__Contribution_objective",
  );
  const all = [open, trashed, archived, cancelled, contribution];

  test("R7 @req:48009c63-78fa-402b-80f2-c7782b4994ee without a Layout the default view hides archived, Trashed and Cancelled; the toggle shows them all", async () => {
    const hidden = await buildAssetRelationsView({
      relations: all,
      layout: null,
      resolveBlock: () => null,
      context,
      describeAsset: () => null,
    });
    const shown = (view: typeof hidden): (string | null)[] =>
      view.groups.flatMap((g) => g.rows.map((r) => r.uid)).sort();
    expect(hidden.layoutUid).toBeNull();
    expect(hidden.blocks).toEqual([]);
    expect(shown(hidden)).toEqual([T1, T5].sort());
    const toggled = await buildAssetRelationsView({
      relations: all,
      layout: null,
      resolveBlock: () => null,
      context,
      describeAsset: () => null,
      showHidden: true,
    });
    expect(shown(toggled)).toEqual([T1, T2, T3, T4, T5].sort());
  });

  test("R8a @req:48009c63-78fa-402b-80f2-c7782b4994ee the remainder leaves out the assets a backlinks block shows", async () => {
    const { layout, resolveBlock } = layoutOf([backlinksBlock()]);
    const exclusions = await layoutRemainderExclusions(
      layout,
      resolveBlock,
      all,
      context,
    );
    const remainder = computeRelationsRemainder(all, exclusions, context);
    expect(remainder.map((r) => r.metadata.exo__Asset_uid)).not.toContain(T1);
    expect(remainder.map((r) => r.metadata.exo__Asset_uid)).toContain(T5);
  });

  test("R8b @req:48009c63-78fa-402b-80f2-c7782b4994ee a row the block hides (Trashed) does not come back through the remainder", async () => {
    const { layout, resolveBlock } = layoutOf([backlinksBlock()]);
    const exclusions = await layoutRemainderExclusions(
      layout,
      resolveBlock,
      all,
      context,
    );
    const remainder = computeRelationsRemainder(all, exclusions, context);
    expect(remainder.map((r) => r.metadata.exo__Asset_uid)).not.toContain(T2);
    expect(remainder.map((r) => r.metadata.exo__Asset_uid)).toEqual([
      T3,
      T4,
      T5,
    ]);
  });

  test("R9a @req:48009c63-78fa-402b-80f2-c7782b4994ee the properties a query binds to $currentAsset", () => {
    expect(
      queryPropertiesBoundToCurrentAsset(TASKS_OF_OBJECTIVE).sort(),
    ).toEqual(["demo__Contribution_objective", "ems__Effort_parent"]);
  });

  test("R9b @req:48009c63-78fa-402b-80f2-c7782b4994ee the remainder leaves out the groups a query block binds to $currentAsset", async () => {
    const note = relation(
      "c3d4e5f6-0006-4c00-8c00-00000000aa56",
      "Note",
      { exo__Instance_class: "[[demo__Note]]" },
      "exo__Asset_relates",
    );
    const { layout, resolveBlock } = layoutOf([queryBlock]);
    const view = await buildAssetRelationsView({
      relations: [...all, note],
      layout,
      resolveBlock,
      context,
      describeAsset: () => null,
      runQuery: async () => ({ kind: "select", rows: [], variables: ["task"] }),
      queryBody: async () => TASKS_OF_OBJECTIVE,
    });
    expect(view.groups.map((g) => g.property)).toEqual(["exo__Asset_relates"]);
    expect(
      view.groups.some((g) => g.property === "demo__Contribution_objective"),
    ).toBe(false);
  });
});

describe("query bindings, totals, order and status lists (req 48009c63)", () => {
  const bound = (where: string): string[] =>
    queryPropertiesBoundToCurrentAsset(
      `PREFIX demo: <https://exocortex.my/ontology/demo#>\nSELECT ?x WHERE {\n  ?x demo:kept $currentAsset .\n${where}\n}`,
    ).sort();

  test("R10a @req:48009c63-78fa-402b-80f2-c7782b4994ee a property under MINUS is not a binding", () => {
    expect(bound("  MINUS { ?x demo:subtracted $currentAsset . }")).toEqual([
      "demo__kept",
    ]);
  });

  test("R10b @req:48009c63-78fa-402b-80f2-c7782b4994ee a property under FILTER NOT EXISTS is not a binding", () => {
    expect(
      bound("  FILTER NOT EXISTS { ?x demo:negated $currentAsset . }"),
    ).toEqual(["demo__kept"]);
  });

  test("R10e @req:48009c63-78fa-402b-80f2-c7782b4994ee a property under FILTER(!EXISTS) is not a binding", () => {
    expect(
      bound("  FILTER(!EXISTS { ?x demo:negatedToo $currentAsset . })"),
    ).toEqual(["demo__kept"]);
  });

  test("R10c @req:48009c63-78fa-402b-80f2-c7782b4994ee ?currentAsset is a plain variable, not the asset", () => {
    expect(bound("  ?y demo:plainVariable ?currentAsset .")).toEqual([
      "demo__kept",
    ]);
  });

  test("R10d @req:48009c63-78fa-402b-80f2-c7782b4994ee `$currentAsset ^p ?x` binds p like `?x p $currentAsset`", () => {
    expect(bound("  $currentAsset ^demo:inverse ?z .")).toEqual([
      "demo__inverse",
      "demo__kept",
    ]);
  });

  test("R10f @req:48009c63-78fa-402b-80f2-c7782b4994ee a query that binds only through `$currentAsset ^p ?x` binds p", () => {
    expect(
      queryPropertiesBoundToCurrentAsset(
        "PREFIX demo: <https://exocortex.my/ontology/demo#>\nSELECT ?x WHERE { $currentAsset ^demo:inverse ?x . }",
      ),
    ).toEqual(["demo__inverse"]);
  });

  test("R11 @req:48009c63-78fa-402b-80f2-c7782b4994ee a query row whose first value is not an asset is not a core row but counts in the total", async () => {
    const { layout, resolveBlock } = layoutOf([queryBlock]);
    const assetIri = new IRI(vaultPathToIRI(`tasks/${T1}.md`));
    const rows = [
      {
        get: (name: string) =>
          name === "task" ? new Literal("plain text") : undefined,
      },
      { get: (name: string) => (name === "task" ? assetIri : undefined) },
    ];
    const view = await buildAssetRelationsView({
      relations: [],
      layout,
      resolveBlock,
      context,
      describeAsset: (path) =>
        path === `tasks/${T1}.md`
          ? { metadata: { exo__Asset_uid: T1 }, basename: T1 }
          : null,
      runQuery: async () =>
        ({ kind: "select", rows, variables: ["task"] }) as never,
    });
    expect(view.blocks).toHaveLength(1);
    expect(view.blocks[0].total).toBe(2);
    expect(view.blocks[0].rows.map((r) => [r.path, r.name])).toEqual([
      [`tasks/${T1}.md`, T1],
    ]);
  });

  test("R12 @req:48009c63-78fa-402b-80f2-c7782b4994ee equal sort keys: the order, and the row a limit keeps, do not depend on the input order", () => {
    const a = relation(T1, "Same", {
      exo__Instance_class: `[[${TASK_CLASS}]]`,
    });
    const b = relation(T2, "Same", {
      exo__Instance_class: `[[${TASK_CLASS}]]`,
    });
    const block = backlinksBlock({ limit: 1 });
    const forward = selectBacklinksBlockRows([a, b], block, context);
    const backward = selectBacklinksBlockRows([b, a], block, context);
    expect(uidsOf(forward.rows)).toEqual([T1]);
    expect(uidsOf(backward.rows)).toEqual([T1]);
  });

  const parse = (extra: Record<string, unknown>): BacklinksTableBlock => {
    const block = createLayoutBlockFromFrontmatter(
      {
        exo__Asset_uid: "block-parse",
        exo__Asset_label: "Parse",
        exo__Instance_class: [`[[${BACKLINKS_TABLE_BLOCK_CLASS_UID}]]`],
        exo__BacklinksTableBlock_rowClass: `[[${TASK_CLASS}]]`,
        exo__BacklinksTableBlock_referencingProperty: `[[${PARENT_PROP}]]`,
        ...extra,
      },
      { sourcePath: "block-parse.md" },
    );
    if (block === null || block.kind !== "backlinks-table")
      throw new Error("not a backlinks block");
    return block;
  };

  test("R13a @req:48009c63-78fa-402b-80f2-c7782b4994ee status lists: absent or empty-valued → defaults (null), a list → its own, another value → defaults", () => {
    expect(parse({}).hiddenStatuses).toBeNull();
    expect(
      parse({ exo__BacklinksTableBlock_hiddenStatuses: null }).hiddenStatuses,
    ).toBeNull();
    expect(
      parse({ exo__BacklinksTableBlock_hiddenStatuses: true }).hiddenStatuses,
    ).toBeNull();
    expect(
      parse({ exo__BacklinksTableBlock_hiddenStatuses: [] }).hiddenStatuses,
    ).toEqual([]);
    expect(
      parse({
        exo__BacklinksTableBlock_closedStatuses: `[[${RELATION_STATUS_TRASHED.uid}]]`,
      }).closedStatuses,
    ).toEqual([`[[${RELATION_STATUS_TRASHED.uid}]]`]);
  });

  test("R13c @req:48009c63-78fa-402b-80f2-c7782b4994ee an empty string is not «none»: defaults", () => {
    expect(
      parse({ exo__BacklinksTableBlock_hiddenStatuses: "" }).hiddenStatuses,
    ).toBeNull();
  });

  test("R13d @req:48009c63-78fa-402b-80f2-c7782b4994ee a list of empty items (Obsidian's empty `- `) is not «none»: defaults", () => {
    expect(
      parse({ exo__BacklinksTableBlock_hiddenStatuses: [null] }).hiddenStatuses,
    ).toBeNull();
    expect(
      parse({ exo__BacklinksTableBlock_hiddenStatuses: [""] }).hiddenStatuses,
    ).toBeNull();
  });

  test("R13b @req:48009c63-78fa-402b-80f2-c7782b4994ee includeSubclasses is read from the block, false when absent", () => {
    expect(parse({}).includeSubclasses).toBe(false);
    expect(
      parse({ exo__BacklinksTableBlock_includeSubclasses: true })
        .includeSubclasses,
    ).toBe(true);
  });
});

describe("block rules moved from the plugin, and the edges (req 48009c63)", () => {
  const task = (
    uid: string,
    title: string,
    fm: Record<string, unknown> = {},
    extra: Partial<RelationRowLike> = {},
  ) =>
    relation(
      uid,
      title,
      { exo__Instance_class: `[[${TASK_CLASS}]]`, ...fm },
      "ems__Effort_parent",
      extra,
    );

  test("R2b @req:48009c63-78fa-402b-80f2-c7782b4994ee a superclass chain longer than MAX_SUPERCLASS_DEPTH is not followed to its end", () => {
    const chain = Array.from({ length: 40 }, (_, i) => `chain-${i}`);
    const deep: RelationRowContext = {
      resolveUid: context.resolveUid,
      superClassesOf: (ref) => {
        const i = chain.indexOf(ref.replace(/^\[\[/, "").replace(/\]\]$/, ""));
        if (i < 0) return [];
        return [
          i + 1 < chain.length ? `[[${chain[i + 1]}]]` : `[[${TASK_CLASS}]]`,
        ];
      },
    };
    const near = relation(T1, "Near", {
      exo__Instance_class: `[[${chain[30]}]]`,
    });
    const far = relation(T2, "Far", { exo__Instance_class: `[[${chain[0]}]]` });
    const rows = selectBacklinksBlockRows(
      [near, far],
      backlinksBlock({ includeSubclasses: true }),
      deep,
    );
    expect(uidsOf(rows.rows)).toEqual([T1]);
  });

  test("R3b @req:48009c63-78fa-402b-80f2-c7782b4994ee hiddenStatuses naming Done hides Done and shows Trashed", () => {
    const rows = selectBacklinksBlockRows(
      [
        task(T1, "Done one", {
          ems__Effort_status: `[[${RELATION_STATUS_DONE.uid}]]`,
        }),
        task(T2, "Trashed one", {
          ems__Effort_status: `[[${RELATION_STATUS_TRASHED.uid}]]`,
        }),
      ],
      backlinksBlock({ hiddenStatuses: [`[[${RELATION_STATUS_DONE.uid}]]`] }),
      context,
    );
    expect(uidsOf(rows.rows)).toEqual([T2]);
  });

  test("R14a @req:48009c63-78fa-402b-80f2-c7782b4994ee an archived row is hidden unless the block shows archived", () => {
    const relations = [
      task(T1, "Open"),
      task(T2, "Archived", {}, { isArchived: true }),
    ];
    expect(
      uidsOf(
        selectBacklinksBlockRows(relations, backlinksBlock(), context).rows,
      ),
    ).toEqual([T1]);
    expect(
      uidsOf(
        selectBacklinksBlockRows(
          relations,
          backlinksBlock({ showArchived: true }),
          context,
        ).rows,
      ),
    ).toEqual([T2, T1]);
  });

  test("R14b @req:48009c63-78fa-402b-80f2-c7782b4994ee sortOrder desc reverses the order", () => {
    const relations = [task(T1, "Alpha"), task(T2, "Beta")];
    expect(
      uidsOf(
        selectBacklinksBlockRows(
          relations,
          backlinksBlock({ sortOrder: "desc" }),
          context,
        ).rows,
      ),
    ).toEqual([T2, T1]);
  });

  test("R14c @req:48009c63-78fa-402b-80f2-c7782b4994ee the limit applies after closed rows go last", () => {
    const relations = [
      task(T1, "A done", {
        ems__Effort_status: `[[${RELATION_STATUS_DONE.uid}]]`,
      }),
      task(T2, "B open"),
    ];
    const rows = selectBacklinksBlockRows(
      relations,
      backlinksBlock({ limit: 1 }),
      context,
    );
    expect(uidsOf(rows.rows)).toEqual([T2]);
    expect(rows.total).toBe(2);
  });

  test("R15 @req:48009c63-78fa-402b-80f2-c7782b4994ee without a resolver a [[uid]] status still matches the built-in [[uid|label]] defaults", () => {
    expect(
      isHiddenInDefaultView({
        metadata: { ems__Effort_status: `[[${RELATION_STATUS_TRASHED.uid}]]` },
      }),
    ).toBe(true);
    expect(
      isHiddenInDefaultView({
        metadata: { ems__Effort_status: "[[ems__EffortStatusDoing]]" },
      }),
    ).toBe(false);
  });

  test("R16 @req:48009c63-78fa-402b-80f2-c7782b4994ee a source that references the asset only through exo__Statement_* is not a relation", async () => {
    const fm: Record<string, Record<string, unknown>> = {
      [`goals/${T5}.md`]: { exo__Asset_uid: T5 },
      [`statements/${T3}.md`]: {
        exo__Asset_uid: T3,
        exo__Statement_object: `[[${T5}]]`,
      },
      [`tasks/${T1}.md`]: {
        exo__Asset_uid: T1,
        ems__Effort_parent: `[[${T5}]]`,
      },
    };
    const relations = await collectAssetRelations(
      { path: `goals/${T5}.md`, basename: T5 },
      {
        backlinks: () => [`statements/${T3}.md`, `tasks/${T1}.md`],
        file: (path) => (fm[path] ? {} : null),
        frontmatter: (path) => fm[path] ?? null,
      },
    );
    expect(relations.map((r) => [r.path, r.propertyName])).toEqual([
      [`tasks/${T1}.md`, "ems__Effort_parent"],
    ]);
  });
});

describe("references by name and date sort keys (req 66b5d674)", () => {
  test("R17 @req:66b5d674-f338-44de-a435-1ff3ddfa9198 a property naming the target by its label, an alias or its bare prefix__Name is a relation, not a body link", async () => {
    const fm: Record<string, Record<string, unknown>> = {
      [`goals/${T5}.md`]: {
        exo__Asset_uid: T5,
        exo__Asset_label: "tst__Goal",
        aliases: ["Main goal"],
      },
      [`tasks/${T1}.md`]: {
        exo__Asset_uid: T1,
        exo__Asset_label: " Alpha ",
        ems__Effort_parent: "[[Main goal]]",
      },
      [`tasks/${T2}.md`]: {
        exo__Asset_uid: T2,
        tst__Task_goal: "[[tst__Goal|the goal]]",
      },
      [`tasks/${T3}.md`]: { exo__Asset_uid: T3, tst__Task_kind: ["tst__Goal"] },
      [`tasks/${T4}.md`]: {
        exo__Asset_uid: T4,
        tst__Task_note: "the Main goal in prose",
      },
    };
    const relations = await collectAssetRelations(
      { path: `goals/${T5}.md`, basename: T5 },
      {
        backlinks: () => [
          `tasks/${T1}.md`,
          `tasks/${T2}.md`,
          `tasks/${T3}.md`,
          `tasks/${T4}.md`,
        ],
        file: (path) => (fm[path] ? {} : null),
        frontmatter: (path) => fm[path] ?? null,
      },
    );
    expect(relations.map((r) => [r.path, r.propertyName ?? null])).toEqual([
      [`tasks/${T1}.md`, "ems__Effort_parent"],
      [`tasks/${T2}.md`, "tst__Task_goal"],
      [`tasks/${T3}.md`, "tst__Task_kind"],
      [`tasks/${T4}.md`, null],
    ]);
    // The row name is the trimmed label.
    expect(relations[0].title).toBe("Alpha");
  });

  test("R17b @req:66b5d674-f338-44de-a435-1ff3ddfa9198 the name lookup adds to the uid lookup, and matches the link target exactly", async () => {
    const fm: Record<string, Record<string, unknown>> = {
      [`goals/${T5}.md`]: {
        exo__Asset_uid: T5,
        exo__Asset_label: "Main goal",
        aliases: ["Index"],
      },
      // uid in one property, the alias in another: both are relations.
      [`tasks/${T1}.md`]: {
        exo__Asset_uid: T1,
        exo__Asset_relates: `[[${T5}]]`,
        tst__Task_goal: "[[Index]]",
      },
      // a link to ANOTHER file whose name ends like the alias is not the target's.
      [`tasks/${T2}.md`]: {
        exo__Asset_uid: T2,
        exo__Asset_relates: "[[notes/Index]]",
        tst__Task_goal: "[[Main goal#Plan|the plan]]",
      },
    };
    const relations = await collectAssetRelations(
      { path: `goals/${T5}.md`, basename: T5 },
      {
        backlinks: () => [`tasks/${T1}.md`, `tasks/${T2}.md`],
        file: (path) => (fm[path] ? {} : null),
        frontmatter: (path) => fm[path] ?? null,
      },
    );
    expect(relations.map((r) => [r.path, r.propertyName ?? null])).toEqual([
      [`tasks/${T1}.md`, "exo__Asset_relates"],
      [`tasks/${T1}.md`, "tst__Task_goal"],
      [`tasks/${T2}.md`, "tst__Task_goal"],
    ]);
  });

  test("R18 @req:66b5d674-f338-44de-a435-1ff3ddfa9198 a Date sort key (an unquoted YAML timestamp) sorts by its date, not by its text", () => {
    // 2026-12-19 is a Saturday, 2026-12-21 a Monday: by `String(date)` "Mon…" < "Sat…".
    const relations = [
      relation(
        T1,
        "Monday",
        {
          exo__Instance_class: `[[${TASK_CLASS}]]`,
          exo__Asset_createdAt: new Date("2026-12-21T10:00:00Z"),
        },
        "ems__Effort_parent",
      ),
      relation(
        T2,
        "Saturday",
        {
          exo__Instance_class: `[[${TASK_CLASS}]]`,
          exo__Asset_createdAt: new Date("2026-12-19T10:00:00Z"),
        },
        "ems__Effort_parent",
      ),
    ];
    const rows = selectBacklinksBlockRows(
      relations,
      backlinksBlock({ sortBy: "exo__Asset_createdAt" }),
      context,
    );
    expect(uidsOf(rows.rows)).toEqual([T2, T1]);
  });
});
