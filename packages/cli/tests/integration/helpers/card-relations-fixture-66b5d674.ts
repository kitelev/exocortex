/**
 * @req:66b5d674-f338-44de-a435-1ff3ddfa9198 — the test vault of the `card` relations (RFC 40ac205a
 * phase 2): a goal class with a Layout that coexists with the default view, three relation blocks
 * and the notes that refer to a goal through each of them. Built in code, synthetic data only.
 *
 * What it exercises (the requirement's Background):
 *   - the goal's class is written as a bare uid link, the Layout's targetClass by label — the
 *     Layout is selected only through the uid resolver;
 *   - block "Tasks" (order 1, backlinks-table): an open, a done and a trashed task through
 *     `tst__Task_goal`; the block's rowClass is written by label, the tasks' classes by bare uid;
 *   - block "Contributed" (order 2, query-table): the task linked to the goal only through a
 *     contribution asset, by a named query bound to `$currentAsset`;
 *   - block "Notes about" (order 3, backlinks-table, includeSubclasses): a memo — its class is a
 *     subclass of the note class through `exo__Class_superClass` — refers through `tst__Note_about`;
 *   - block "Nothing" (order 4, backlinks-table): nobody refers through its property — empty;
 *   - the block files are written so that uid order differs from block order;
 *   - a note referring through `exo__Asset_relates`, a note linking to the goal in its body (and to
 *     the contributed task), the contribution itself (left out of the remainder by the query);
 *   - a prototype whose body links the goal and an instance of it: a cache built by `index`
 *     gives the instance an INFERRED body link to the goal — not a source of the goal's relations;
 *     the prototype lies in the folder `66b50000/`, so the vault walk (per directory: the folder
 *     before `66b50000-….md`) visits it before the root notes while path order puts it after;
 *   - the goal has an alias; a task names it by that alias (`[[Main goal]]`), its label has a
 *     trailing space, and the Tasks block sorts by `exo__Asset_createdAt` written unquoted (YAML
 *     dates) whose weekday order differs from their date order;
 *   - a memo names the note class only by the bare value `tst__Note` and links the file
 *     `tst__Topic.md` (a label-named file) as `[[tst__Topic]]`.
 */
import * as fs from "fs";
import * as path from "path";

export const RELATIONS_REQ = "66b5d674-f338-44de-a435-1ff3ddfa9198";

export const R = (n: number): string =>
  `66b50000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Engine constants (not fixture choices): the Layout and block classes, the effort statuses.
const LAYOUT_CLASS = "08d00289-a5c8-4df1-8885-40a00a014004";
const BACKLINKS_BLOCK_CLASS = "2e868956-d81e-43fd-9817-1addde9cb311";
const QUERY_BLOCK_CLASS = "0e865363-da38-480c-824f-e59aabec3514";
export const STATUS_DOING = "027e78f4-6e16-4b36-b8fb-5510507d5745";
export const STATUS_DONE = "7b9b3116-7c3c-438c-9618-94fe301320a6";
export const STATUS_TRASHED = "5d14f18d-db2b-4847-9ac1-144cb93b2541";

export const CLASS_GOAL = R(1);
export const CLASS_TASK = R(2);
export const CLASS_NOTE = R(3);
export const CLASS_CONTRIB = R(4);
export const CLASS_MEMO = R(5);
export const LAYOUT = R(20);
export const BLOCK_NOTHING = R(30); // order 4
export const BLOCK_NOTES = R(31); // order 3
export const BLOCK_QUERY = R(32); // order 2
export const BLOCK_TASKS = R(33); // order 1
export const GOAL = R(40);
export const TASK_OPEN = R(41);
export const TASK_DONE = R(42);
export const TASK_TRASHED = R(43);
export const TASK_CONTRIB = R(44);
export const CONTRIB = R(45);
export const NOTE_RELATES = R(46);
export const NOTE_BODY = R(47);
export const MEMO = R(48);
export const QUERY = R(50);
export const TASK_ALIAS = R(49);
export const PROTO = R(60);
export const PROTO_INSTANCE = R(61);
export const NOTE_KIND = R(62);
export const PROTO_CONTRIB = R(64);
export const PROTO_CONTRIB_INSTANCE = R(65);
export const TOPIC = R(63);
export const PROTO_PATH = `66b50000/${PROTO}.md`;
export const TOPIC_PATH = "tst__Topic.md";
export const CLASS_TASK_PATH = `${CLASS_TASK}.md`;

export const GOAL_PATH = `${GOAL}.md`;
export const TASK_CONTRIB_PATH = `${TASK_CONTRIB}.md`;

const fm = (lines: string[]): string => ["---", ...lines, "---", ""].join("\n");

function asset(uid: string, label: string, extra: string[], body = ""): string {
  return fm([`exo__Asset_uid: ${uid}`, `exo__Asset_label: "${label}"`, ...extra]) + body;
}

/** Write the vault under `root`. */
export function buildRelationsVault(root: string): void {
  const files: Record<string, string> = {
    [`${CLASS_GOAL}.md`]: asset(CLASS_GOAL, "tst__Goal", []),
    [`${CLASS_TASK}.md`]: asset(CLASS_TASK, "tst__Task", []),
    [`${CLASS_NOTE}.md`]: asset(CLASS_NOTE, "tst__Note", []),
    [`${CLASS_CONTRIB}.md`]: asset(CLASS_CONTRIB, "tst__Contribution", []),
    [`${CLASS_MEMO}.md`]: asset(CLASS_MEMO, "tst__Memo", [
      // A class: the loader indexes it, so its superClass link is a relation of the note class.
      `exo__Instance_class: "[[exo__Class]]"`,
      `exo__Class_superClass: "[[${CLASS_NOTE}]]"`,
    ]),
    [`${STATUS_DOING}.md`]: asset(STATUS_DOING, "ems__EffortStatusDoing", []),
    [`${STATUS_DONE}.md`]: asset(STATUS_DONE, "ems__EffortStatusDone", []),
    [`${STATUS_TRASHED}.md`]: asset(STATUS_TRASHED, "ems__EffortStatusTrashed", []),
    [`${LAYOUT}.md`]: asset(LAYOUT, "Goal layout", [
      `exo__Instance_class: "[[${LAYOUT_CLASS}]]"`,
      `exo__Layout_targetClass: "[[tst__Goal]]"`,
      `exo__Layout_coexistsWithDefault: true`,
    ]),
    [`${BLOCK_TASKS}.md`]: asset(BLOCK_TASKS, "Tasks block", [
      `exo__Instance_class: "[[${BACKLINKS_BLOCK_CLASS}]]"`,
      `exo__LayoutBlock_layout: "[[${LAYOUT}]]"`,
      `exo__LayoutBlock_order: 1`,
      `exo__LayoutBlock_title: "Tasks"`,
      `exo__BacklinksTableBlock_rowClass: "[[tst__Task]]"`,
      `exo__BacklinksTableBlock_referencingProperty: "tst__Task_goal"`,
      `exo__BacklinksTableBlock_sortBy: "exo__Asset_createdAt"`,
    ]),
    [`${BLOCK_QUERY}.md`]: asset(BLOCK_QUERY, "Contributed block", [
      `exo__Instance_class: "[[${QUERY_BLOCK_CLASS}]]"`,
      `exo__LayoutBlock_layout: "[[${LAYOUT}]]"`,
      `exo__LayoutBlock_order: 2`,
      `exo__LayoutBlock_title: "Contributed"`,
      `query__TableBlock_query: "[[${QUERY}]]"`,
    ]),
    [`${BLOCK_NOTES}.md`]: asset(BLOCK_NOTES, "Notes block", [
      `exo__Instance_class: "[[${BACKLINKS_BLOCK_CLASS}]]"`,
      `exo__LayoutBlock_layout: "[[${LAYOUT}]]"`,
      `exo__LayoutBlock_order: 3`,
      `exo__LayoutBlock_title: "Notes about"`,
      // By bare uid (the Tasks block names its row class by label): both forms are compared.
      `exo__BacklinksTableBlock_rowClass: "[[${CLASS_NOTE}]]"`,
      `exo__BacklinksTableBlock_referencingProperty: "tst__Note_about"`,
      `exo__BacklinksTableBlock_includeSubclasses: true`,
    ]),
    [`${BLOCK_NOTHING}.md`]: asset(BLOCK_NOTHING, "Nothing block", [
      `exo__Instance_class: "[[${BACKLINKS_BLOCK_CLASS}]]"`,
      `exo__LayoutBlock_layout: "[[${LAYOUT}]]"`,
      `exo__LayoutBlock_order: 4`,
      `exo__LayoutBlock_title: "Nothing"`,
      `exo__BacklinksTableBlock_rowClass: "[[${CLASS_NOTE}]]"`,
      `exo__BacklinksTableBlock_referencingProperty: "tst__Note_nothing"`,
    ]),
    [`${QUERY}.md`]: asset(
      QUERY,
      "Tasks through contributions",
      // The loader indexes only assets with a class: an unclassed query is not found.
      [`exo__Instance_class: "[[query__NamedQuery]]"`],
      [
        "",
        "```sparql",
        "PREFIX tst: <https://exocortex.my/ontology/tst#>",
        "SELECT DISTINCT ?task WHERE {",
        "  ?c tst:Contribution_objective $currentAsset .",
        "  ?c tst:Contribution_effort ?task .",
        "}",
        "```",
        "",
      ].join("\n"),
    ),
    [GOAL_PATH]: asset(GOAL, "Main goal", [
      `exo__Instance_class: "[[${CLASS_GOAL}]]"`,
      `aliases:`,
      `  - "Main goal"`,
    ]),
    [`${TASK_OPEN}.md`]: asset(TASK_OPEN, "Alpha task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `exo__Asset_createdAt: 2026-12-21T10:00:00`, // a Monday
      `ems__Effort_status: "[[${STATUS_DOING}]]"`,
      `tst__Task_goal: "[[${GOAL}]]"`,
    ]),
    [`${TASK_DONE}.md`]: asset(TASK_DONE, "Beta task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `exo__Asset_createdAt: 2026-12-20T10:00:00`,
      `ems__Effort_status: "[[${STATUS_DONE}]]"`,
      `tst__Task_goal: "[[${GOAL}]]"`,
    ]),
    [`${TASK_TRASHED}.md`]: asset(TASK_TRASHED, "Gamma task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `ems__Effort_status: "[[${STATUS_TRASHED}]]"`,
      `tst__Task_goal: "[[${GOAL}]]"`,
    ]),
    [`${TASK_ALIAS}.md`]: asset(TASK_ALIAS, "Epsilon task ", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `exo__Asset_createdAt: 2026-12-19T10:00:00`, // a Saturday: weekday order puts it after Monday
      `ems__Effort_status: "[[${STATUS_DOING}]]"`,
      `tst__Task_goal: "[[Main goal]]"`,
    ]),
    [TASK_CONTRIB_PATH]: asset(TASK_CONTRIB, "Delta task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `ems__Effort_status: "[[${STATUS_DOING}]]"`,
    ]),
    [`${CONTRIB}.md`]: asset(CONTRIB, "Delta contributes", [
      `exo__Instance_class: "[[${CLASS_CONTRIB}]]"`,
      `tst__Contribution_effort: "[[${TASK_CONTRIB}]]"`,
      `tst__Contribution_objective: "[[${GOAL}]]"`,
    ]),
    [`${NOTE_RELATES}.md`]: asset(NOTE_RELATES, "Related note", [
      `exo__Instance_class: "[[${CLASS_NOTE}]]"`,
      `exo__Asset_relates: "[[${GOAL}]]"`,
    ]),
    [`${NOTE_BODY}.md`]: asset(
      NOTE_BODY,
      "Body note",
      [`exo__Instance_class: "[[${CLASS_NOTE}]]"`],
      `\nMentions [[${GOAL}]] and [[${TASK_CONTRIB}]] in its text.\n`,
    ),
    [`${MEMO}.md`]: asset(MEMO, "A memo", [
      `exo__Instance_class: "[[${CLASS_MEMO}]]"`,
      `tst__Note_about: "[[${GOAL}]]"`,
    ]),
    [PROTO_PATH]: asset(
      PROTO,
      "Note prototype",
      [`exo__Instance_class: "[[exo__Prototype]]"`],
      `\nEvery note of this kind serves [[${GOAL}]].\n`,
    ),
    [`${PROTO_INSTANCE}.md`]: asset(PROTO_INSTANCE, "Prototype instance", [
      `exo__Instance_class: "[[${CLASS_NOTE}]]"`,
      `exo__Asset_prototype: "[[${PROTO}]]"`,
    ]),
    // The instance names the goal; its effort comes ONLY from the prototype — an inferred triple:
    // the query block must not see it (relations read the explicit graph, with or without cache).
    [`${PROTO_CONTRIB}.md`]: asset(PROTO_CONTRIB, "Contribution prototype", [
      `exo__Instance_class: "[[exo__Prototype]]"`,
      `tst__Contribution_effort: "[[${TASK_OPEN}]]"`,
    ]),
    [`${PROTO_CONTRIB_INSTANCE}.md`]: asset(PROTO_CONTRIB_INSTANCE, "Inherited contribution", [
      `exo__Instance_class: "[[${CLASS_CONTRIB}]]"`,
      `exo__Asset_prototype: "[[${PROTO_CONTRIB}]]"`,
      `tst__Contribution_objective: "[[${GOAL}]]"`,
    ]),
    [`${NOTE_KIND}.md`]: asset(NOTE_KIND, "Kind note", [
      `exo__Instance_class: "[[${CLASS_MEMO}]]"`,
      `tst__Note_kind: tst__Note`,
      `tst__Note_topic: "[[tst__Topic]]"`,
    ]),
    [TOPIC_PATH]: asset(TOPIC, "Topic", [`exo__Instance_class: "[[${CLASS_NOTE}]]"`]),
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

/** A row as `relations` carries it. */
export const row = (
  uid: string,
  name: string,
  classes: string[],
  status: string | null,
  closed = false,
  path = `${uid}.md`,
): Record<string, unknown> => ({ uid, path, name, classes, status, closed });

/** The goal's `relations`, written by hand from the Background (not from the code). */
export const GOAL_RELATIONS = {
  layoutUid: LAYOUT,
  blocks: [
    {
      uid: BLOCK_TASKS,
      title: "Tasks",
      kind: "backlinks-table",
      // Open rows by exo__Asset_createdAt (19th before 21st), the done one last; the task named
      // through the alias is a row; its label is trimmed.
      rows: [
        row(TASK_ALIAS, "Epsilon task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing"),
        row(TASK_OPEN, "Alpha task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing"),
        row(TASK_DONE, "Beta task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDone", true),
      ],
      total: 3,
    },
    {
      uid: BLOCK_QUERY,
      title: "Contributed",
      kind: "query-table",
      rows: [row(TASK_CONTRIB, "Delta task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing")],
      total: 1,
    },
    {
      uid: BLOCK_NOTES,
      title: "Notes about",
      kind: "backlinks-table",
      rows: [row(MEMO, "A memo", [`[[${CLASS_MEMO}]]`], null)],
      total: 1,
    },
    { uid: BLOCK_NOTHING, title: "Nothing", kind: "backlinks-table", rows: [], total: 0 },
  ],
  groups: [
    {
      property: "exo__Asset_relates",
      rows: [row(NOTE_RELATES, "Related note", [`[[${CLASS_NOTE}]]`], null)],
    },
    {
      property: null,
      rows: [
        row(NOTE_BODY, "Body note", [`[[${CLASS_NOTE}]]`], null),
        row(PROTO, "Note prototype", ["[[exo__Prototype]]"], null, false, PROTO_PATH),
      ],
    },
  ],
};

/** The contributed task's `relations`: no Layout targets tasks — every incoming relation. */
export const TASK_RELATIONS = {
  layoutUid: null,
  blocks: [],
  groups: [
    {
      property: "tst__Contribution_effort",
      rows: [row(CONTRIB, "Delta contributes", [`[[${CLASS_CONTRIB}]]`], null)],
    },
    { property: null, rows: [row(NOTE_BODY, "Body note", [`[[${CLASS_NOTE}]]`], null)] },
  ],
};

/** The note class's `relations`: its instances refer to it through `exo__Instance_class`. */
export const NOTE_CLASS_PATH = `${CLASS_NOTE}.md`;
export const NOTE_CLASS_RELATIONS = {
  layoutUid: null,
  blocks: [],
  // Sources in path order: the memo class (R(5)) comes first, so its group does.
  groups: [
    {
      property: "exo__Class_superClass",
      rows: [row(CLASS_MEMO, "tst__Memo", ["[[exo__Class]]"], null)],
    },
    {
      property: "exo__BacklinksTableBlock_rowClass",
      rows: [
        row(BLOCK_NOTHING, "Nothing block", [`[[${BACKLINKS_BLOCK_CLASS}]]`], null),
        row(BLOCK_NOTES, "Notes block", [`[[${BACKLINKS_BLOCK_CLASS}]]`], null),
      ],
    },
    {
      property: "exo__Instance_class",
      rows: [
        row(NOTE_RELATES, "Related note", [`[[${CLASS_NOTE}]]`], null),
        row(NOTE_BODY, "Body note", [`[[${CLASS_NOTE}]]`], null),
        row(PROTO_INSTANCE, "Prototype instance", [`[[${CLASS_NOTE}]]`], null),
        row(TOPIC, "Topic", [`[[${CLASS_NOTE}]]`], null, false, TOPIC_PATH),
      ],
    },
    // The bare value `tst__Note` names the class by its symbolic label.
    { property: "tst__Note_kind", rows: [row(NOTE_KIND, "Kind note", [`[[${CLASS_MEMO}]]`], null)] },
  ],
};

/** The task class: the Tasks block names it by label (`[[tst__Task]]`), the tasks by uid. */
export const CLASS_TASK_RELATIONS = {
  layoutUid: null,
  blocks: [],
  groups: [
    {
      property: "exo__BacklinksTableBlock_rowClass",
      rows: [row(BLOCK_TASKS, "Tasks block", [`[[${BACKLINKS_BLOCK_CLASS}]]`], null)],
    },
    {
      property: "exo__Instance_class",
      rows: [
        row(TASK_OPEN, "Alpha task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing"),
        row(TASK_DONE, "Beta task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDone", true),
        row(TASK_CONTRIB, "Delta task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing"),
        row(TASK_ALIAS, "Epsilon task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing"),
      ],
    },
  ],
};

/** A label-named file linked as `[[tst__Topic]]`: the converter emits its symbolic IRI. */
export const TOPIC_RELATIONS = {
  layoutUid: null,
  blocks: [],
  groups: [{ property: "tst__Note_topic", rows: [row(NOTE_KIND, "Kind note", [`[[${CLASS_MEMO}]]`], null)] }],
};
