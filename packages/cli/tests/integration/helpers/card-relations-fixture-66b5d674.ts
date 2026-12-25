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
 *   - block "Notes about" (order 3, backlinks-table): nobody refers through its property — empty;
 *   - the block files are written so that uid order differs from block order;
 *   - a note referring through `exo__Asset_relates`, a note linking to the goal in its body (and to
 *     the contributed task), the contribution itself (left out of the remainder by the query).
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
export const LAYOUT = R(20);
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
export const QUERY = R(50);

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
      `exo__BacklinksTableBlock_rowClass: "[[tst__Note]]"`,
      `exo__BacklinksTableBlock_referencingProperty: "tst__Note_about"`,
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
    [GOAL_PATH]: asset(GOAL, "Main goal", [`exo__Instance_class: "[[${CLASS_GOAL}]]"`]),
    [`${TASK_OPEN}.md`]: asset(TASK_OPEN, "Alpha task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `ems__Effort_status: "[[${STATUS_DOING}]]"`,
      `tst__Task_goal: "[[${GOAL}]]"`,
    ]),
    [`${TASK_DONE}.md`]: asset(TASK_DONE, "Beta task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `ems__Effort_status: "[[${STATUS_DONE}]]"`,
      `tst__Task_goal: "[[${GOAL}]]"`,
    ]),
    [`${TASK_TRASHED}.md`]: asset(TASK_TRASHED, "Gamma task", [
      `exo__Instance_class: "[[${CLASS_TASK}]]"`,
      `ems__Effort_status: "[[${STATUS_TRASHED}]]"`,
      `tst__Task_goal: "[[${GOAL}]]"`,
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
  };
  for (const [name, content] of Object.entries(files)) {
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
): Record<string, unknown> => ({ uid, path: `${uid}.md`, name, classes, status, closed });

/** The goal's `relations`, written by hand from the Background (not from the code). */
export const GOAL_RELATIONS = {
  layoutUid: LAYOUT,
  blocks: [
    {
      uid: BLOCK_TASKS,
      title: "Tasks",
      kind: "backlinks-table",
      rows: [
        row(TASK_OPEN, "Alpha task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing"),
        row(TASK_DONE, "Beta task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDone", true),
      ],
      total: 2,
    },
    {
      uid: BLOCK_QUERY,
      title: "Contributed",
      kind: "query-table",
      rows: [row(TASK_CONTRIB, "Delta task", [`[[${CLASS_TASK}]]`], "ems__EffortStatusDoing")],
      total: 1,
    },
    { uid: BLOCK_NOTES, title: "Notes about", kind: "backlinks-table", rows: [], total: 0 },
  ],
  groups: [
    {
      property: "exo__Asset_relates",
      rows: [row(NOTE_RELATES, "Related note", [`[[${CLASS_NOTE}]]`], null)],
    },
    { property: null, rows: [row(NOTE_BODY, "Body note", [`[[${CLASS_NOTE}]]`], null)] },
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
