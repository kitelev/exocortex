/**
 * @req:ab30f4c5-b384-4648-abcf-83cbe3ed5820 — the test vault of `card --query`.
 *
 * Built in code so no formatter can touch its bytes. What it exercises: a zone link (a target with
 * a plain label), a status link (a target labelled `prefix__Name`, which the graph names by a
 * symbolic IRI), a planned start without a zone, a quoted date-time that `new Date` would read in
 * the local zone (and a key that writes that very moment), a plain date, a list of dates, a moment
 * written in two ways, assets that share a `prefix__Name` label, an asset known by its file name, a link to an asset that is not in the vault, a value inherited from a prototype
 * (the inferred layer of a cache built by `index`), and named queries that cannot give rows.
 */
import * as fs from "fs";
import * as path from "path";

export const U = (n: number): string => `ab300000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const TASK = U(1);
/** Not named by its uid, with a space and Cyrillic letters: `$currentAsset` is a percent-encoded IRI. */
export const TASK_PATH = "tasks/Дело 1.md";
export const ZONE = U(2);
export const STATUS = U(3);
export const PARENT = U(4);
const PROTO = U(5);
const CLASS_TASK = U(6);
const CLASS_PROTO = U(7);
/** Two assets labelled `tst__Kind`: the task links to the later one in path order. */
const KIND_FIRST = U(8);
const KIND_LINKED = U(10);
/** Two assets labelled `tst__Phase`: only the parent links to one, the graph cannot say which. */
const PHASE_FIRST = U(11);
const PHASE_TWIN = U(12);
const NAMED = U(13);
/** Labelled `tst__Label`, while another file is NAMED `tst__Label.md`: the label wins. */
const LABELLED = U(14);
/** Next to the task; a broken `[[./Gone]]` of the parent (another folder) must not name it. */
const GONE_NEIGHBOUR = U(15);
/** The loader skips a note without a class: every other note is an instance of this one. */
const CLASS_ANY = U(9);
export const GHOST = "00000000-dead-4000-8000-000000000000";

export const Q_FIELDS = U(20);
export const Q_ASK = U(21);
export const Q_UNSET = U(22);
export const Q_BROKEN = U(23);
export const Q_STAR = U(24);
export const Q_INHERITED = U(25);
export const Q_EMPTY = U(26);
export const Q_CONSTRUCT = U(27);
export const Q_SUM = U(28);
export const Q_FORMS = U(29);
/** A uid no asset declares. */
export const Q_UNKNOWN = U(99);

const QUOTED = "2026-12-26T07:45:00";

const PREFIXES = [
  "PREFIX exo: <https://exocortex.my/ontology/exo#>",
  "PREFIX tst: <https://exocortex.my/ontology/tst#>",
].join("\n");

const FIELDS = `SELECT ?order ?label ?value ?target ?missing WHERE {
  { $currentAsset tst:Task_zone ?target . ?target exo:Asset_label ?value . BIND(1 AS ?order) BIND("Zone" AS ?label) }
  UNION { $currentAsset tst:Task_status ?target . BIND(2 AS ?order) BIND("Status" AS ?label) }
  UNION { $currentAsset tst:Task_plannedStart ?value . BIND(3 AS ?order) BIND("Plan" AS ?label) }
  UNION { $currentAsset tst:Task_quotedStart ?value . BIND(4 AS ?order) BIND("Quoted" AS ?label) }
  UNION { $currentAsset tst:Task_ghost ?target . BIND(5 AS ?order) BIND("Ghost" AS ?label) }
  UNION { $currentAsset tst:Task_parent ?target . ?target tst:Task_plannedStart ?value . BIND(6 AS ?order) BIND("Parent plan" AS ?label) }
} ORDER BY ?order`;

const FORMS = `SELECT ?form ?value WHERE {
  { $currentAsset tst:Task_absent ?value . BIND("absent" AS ?form) }
  UNION { $currentAsset tst:Task_parent ?p . ?p tst:Task_broken ?value . BIND("broken" AS ?form) }
  UNION { $currentAsset tst:Task_parent ?p . ?p tst:Task_labelled ?value . BIND("labelled" AS ?form) }
  UNION { $currentAsset tst:Task_day ?value . BIND("day" AS ?form) }
  UNION { $currentAsset tst:Task_days ?value . BIND("days" AS ?form) }
  UNION { $currentAsset tst:Task_kind ?value . BIND("kind" AS ?form) }
  UNION { $currentAsset tst:Task_missing ?value . BIND("missing" AS ?form) }
  UNION { $currentAsset tst:Task_parent ?p . ?p tst:Task_named ?value . BIND("named" AS ?form) }
  UNION { $currentAsset tst:Task_parent ?p . ?p tst:Task_phase ?value . BIND("phase" AS ?form) }
  UNION { ?self exo:Asset_uid "${TASK}" . BIND(?self AS ?value) BIND("self" AS ?form) }
  UNION { $currentAsset tst:Task_spaced ?value . BIND("spaced" AS ?form) }
  UNION { $currentAsset tst:Task_twiceA ?value . BIND("twice" AS ?form) }
  UNION { BIND("x-day" AS ?form) $currentAsset tst:Task_quotedStart ?q . BIND(SUBSTR(STR(?q), 1, 10) AS ?value) }
  UNION { BIND("x-false" AS ?form) BIND(false AS ?value) }
  UNION { BIND("x-iri" AS ?form) BIND(<https://example.com/a> AS ?value) }
  UNION { BIND("x-zero" AS ?form) BIND(0 AS ?value) }
} ORDER BY ?form STR(?value)`;

export function buildQueriesVault(root: string): void {
  const write = (rel: string, lines: string[], body = ""): void => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, ["---", ...lines, "---", body, ""].join("\n"));
  };
  const head = (uid: string, label: string, cls: string = CLASS_ANY): string[] => [
    `exo__Asset_uid: ${uid}`,
    `exo__Asset_label: "${label}"`,
    `exo__Instance_class: ["[[${cls}]]"]`,
  ];
  write(`${CLASS_ANY}.md`, head(CLASS_ANY, "exo__Class"));
  write(`${CLASS_TASK}.md`, head(CLASS_TASK, "tst__Task"));
  write(`${CLASS_PROTO}.md`, head(CLASS_PROTO, "exo__Prototype"));
  write(`${ZONE}.md`, head(ZONE, "Today zone"));
  write(`${STATUS}.md`, head(STATUS, "tst__StatusDoing"));
  write(`a/${KIND_FIRST}.md`, head(KIND_FIRST, "tst__Kind"));
  write(`zz/${KIND_LINKED}.md`, head(KIND_LINKED, "tst__Kind"));
  // By name the folder `p` comes before `p-first.md`; in path order `p-` comes before `p/`.
  write("p-first.md", head(PHASE_FIRST, "tst__Phase"));
  write(`p/${PHASE_TWIN}.md`, head(PHASE_TWIN, "tst__Phase"));
  write("tst__Named.md", head(NAMED, "A human label"));
  write(`zz/${LABELLED}.md`, head(LABELLED, "tst__Label"));
  write("a/tst__Label.md", head(U(16), "Named like a label"));
  write("tasks/Gone.md", head(GONE_NEIGHBOUR, "A neighbour"));
  write(`${PARENT}.md`, [...head(PARENT, "Parent task", CLASS_TASK), "tst__Task_plannedStart: 2026-11-02T08:30:00",
    `tst__Task_phase: "[[${PHASE_TWIN}]]"`, 'tst__Task_named: "[[tst__Named]]"',
    `tst__Task_labelled: "[[${LABELLED}]]"`, 'tst__Task_broken: "[[./Gone]]"']);
  write(`${PROTO}.md`, [...head(PROTO, "Task prototype", CLASS_PROTO), 'tst__Task_effort: "inherited effort"']);
  write(
    TASK_PATH,
    [
      ...head(TASK, "Card task", CLASS_TASK),
      `exo__Asset_prototype: "[[${PROTO}]]"`,
      `tst__Task_zone: "[[${ZONE}]]"`,
      `tst__Task_status: "[[${STATUS}]]"`,
      "tst__Task_plannedStart: 2026-12-26T00:00:00",
      `tst__Task_quotedStart: "${QUOTED}"`,
      // The moment `new Date(QUOTED)` is in the zone of this run, whatever the zone, in other words.
      `tst__Task_sameMoment: ${new Date(QUOTED).toISOString().slice(0, 19)}+00:00`,
      "tst__Task_day: 2026-03-04",
      "tst__Task_days: [2026-04-01, 2026-04-02T10:00:00]",
      "tst__Task_twiceA: 2026-05-05",
      "tst__Task_twiceB: 2026-05-05T00:00:00",
      "tst__Task_spaced: 2026-06-01 10:00:00",
      'tst__Task_missing: "[[Some missing note]]"',
      'tst__Task_absent: "[[tst__Absent]]"',
      `tst__Task_kind: ["[[${KIND_LINKED}]]"]`,
      `tst__Task_ghost: "[[${GHOST}]]"`,
      `tst__Task_parent: "[[${PARENT}]]"`,
      "tst__Task_cost: [3, oops]",
    ],
    "Body of the task.",
  );
  const query = (uid: string, name: string, sparql: string): void =>
    write(`queries/${uid}.md`, head(uid, name), `\n\`\`\`sparql\n${PREFIXES}\n${sparql}\n\`\`\``);
  query(Q_FIELDS, "Fields", FIELDS);
  query(Q_FORMS, "Forms", FORMS);
  query(Q_ASK, "Ask", "ASK { $currentAsset exo:Asset_label ?l }");
  query(Q_UNSET, "Unset", "SELECT ?s WHERE { ?s exo:Asset_label ?l . FILTER(?l != $topic) }");
  query(Q_BROKEN, "Broken", "SELECT ?s WHERE { ?s exo:Asset_label");
  query(Q_STAR, "Star", "SELECT * WHERE { $currentAsset exo:Asset_label ?name . OPTIONAL { $currentAsset tst:Task_zone ?zone } }");
  query(Q_INHERITED, "Inherited", "SELECT ?effort WHERE { $currentAsset tst:Task_effort ?effort }");
  query(Q_EMPTY, "Empty", "SELECT ?none WHERE { $currentAsset tst:Task_nothing ?none }");
  query(Q_CONSTRUCT, "Construct", "CONSTRUCT { $currentAsset tst:Task_copy ?l } WHERE { $currentAsset exo:Asset_label ?l }");
  query(Q_SUM, "Sum", "SELECT (SUM(?c) AS ?total) WHERE { $currentAsset tst:Task_cost ?c }");
}

const text = (value: string): unknown => ({ kind: "text", text: value, uid: null, path: null });
const date = (value: string): unknown => ({ kind: "date", text: value, uid: null, path: null });
const link = (name: string, uid: string | null, at: string | null): unknown => ({ kind: "link", text: name, uid, path: at });

/** The hand-written answer of {@link Q_FIELDS} for {@link TASK}. */
export const FIELDS_ANSWER = {
  uid: Q_FIELDS,
  columns: ["order", "label", "value", "target", "missing"],
  rows: [
    { order: text("1"), label: text("Zone"), value: text("Today zone"), target: link("Today zone", ZONE, `${ZONE}.md`), missing: null },
    { order: text("2"), label: text("Status"), value: null, target: link("tst__StatusDoing", STATUS, `${STATUS}.md`), missing: null },
    { order: text("3"), label: text("Plan"), value: date("2026-12-26T00:00:00"), target: null, missing: null },
    { order: text("4"), label: text("Quoted"), value: date("2026-12-26T07:45:00"), target: null, missing: null },
    { order: text("5"), label: text("Ghost"), value: null, target: link(GHOST, null, null), missing: null },
    { order: text("6"), label: text("Parent plan"), value: date("2026-11-02T08:30:00.000Z"), target: link("Parent task", PARENT, `${PARENT}.md`), missing: null },
  ],
};

/** The hand-written answer of {@link Q_FORMS}: one line per form a term can take. */
export const FORMS_ANSWER = [
  ["absent", link("tst__Absent", null, null)],
  ["broken", link("./Gone", null, null)],
  ["day", date("2026-03-04")],
  ["days", date("2026-04-01")],
  ["days", date("2026-04-02T10:00:00")],
  ["kind", link("tst__Kind", KIND_LINKED, `zz/${KIND_LINKED}.md`)],
  ["labelled", link("tst__Label", LABELLED, `zz/${LABELLED}.md`)],
  ["missing", link("Some missing note", null, null)],
  ["named", link("A human label", NAMED, "tst__Named.md")],
  // Two assets with one label, neither linked by the task: the first path in path order.
  ["phase", link("tst__Phase", PHASE_FIRST, "p-first.md")],
  ["self", link("Card task", TASK, TASK_PATH)],
  ["spaced", text("2026-06-01 10:00:00")],
  // Written in two ways by the task: the graph's form.
  ["twice", date("2026-05-05T00:00:00.000Z")],
  ["x-day", date("2026-12-26")],
  ["x-false", text("false")],
  ["x-iri", text("https://example.com/a")],
  ["x-zero", text("0")],
];
