/**
 * @req:5a88440e-012d-4b71-826a-95953b6f0aa0 — the `card <target>` command (RFC 40ada8af,
 * slice 1, AC4), axes A1, A2, A3 and A5 of the requirement. A4 (one graph load) lives in
 * `card-one-load-5a88440e.integration.test.ts`: it mocks the loader module for its whole file.
 *
 * ⛔ The expectations are WRITTEN BY HAND from the requirement text and the fixture vault
 * (`helpers/card-fixture-5a88440e.ts`) — never captured from the command's own output.
 *
 * Axis ids (the machine keys of the mutant spec `card-5a88440e.card.spec.json`):
 *   A1  the whole task document (`--json --show-hidden`) and the whole project document;
 *   A1s the service flag of every task key;
 *   A1d value kinds and texts of the non-link task values (dates, text, empty, nested);
 *   A1l link values (resolved, aliased, unresolvable, uid-shaped);
 *   A1k keys in file order with their display labels;
 *   A1b the body block (code points, surrogate pairs, `--body-chars`);
 *   A1g button groups with destructive / confirmMessage / needsInput;
 *   A1h hidden buttons (with and without `--show-hidden`);
 *   A2  the button set equals `resolve-buttons` on the same target;
 *   A3  `--use-cache` leaves stdout byte-identical, its notice goes to stderr;
 *   A5  target by uid equals target by path; refusals (non-zero exit, no card on stdout);
 *   A5u a uid in upper case names the same asset; A5d a folder target is refused;
 *   A0  the command writes no note of the vault.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { cardCommand } from "../../src/commands/card.js";
import { resolveButtonsCommand } from "../../src/commands/resolve-buttons.js";
import {
  AGENT,
  CLASS_PROJECT,
  CLASS_TASK,
  GHOST_UID,
  ONTOLOGY,
  PROJECT,
  PROJECT_PATH,
  STATUS_DOING,
  TASK,
  TASK_PATH,
  U,
  buildCardVault,
  runCli,
  snapshotNotes,
} from "./helpers/card-fixture-5a88440e.js";
import {
  ARCHIVE_FIELDS,
  LOG_TIME_FIELDS,
  type ExpectedInputField,
} from "./helpers/card-input-fields-fec5d5b6.js";

type Value = { kind: string; text: string; uid: string | null; path: string | null };
const text = (t: string): Value => ({ kind: "text", text: t, uid: null, path: null });
const date = (t: string): Value => ({ kind: "date", text: t, uid: null, path: null });
const link = (t: string, uid: string | null, p: string | null): Value => ({
  kind: "link",
  text: t,
  uid,
  path: p,
});
const linkTo = (t: string, uid: string): Value => link(t, uid, `${uid}.md`);

const button = (
  n: number,
  label: string,
  cliName: string | null,
  flags: {
    destructive?: boolean;
    confirmMessage?: string;
    needsInput?: boolean;
    inputFields?: ExpectedInputField[];
  } = {},
) => ({
  id: U(n),
  label,
  cliName,
  destructive: flags.destructive ?? false,
  confirmMessage: flags.confirmMessage ?? null,
  needsInput: flags.needsInput ?? false,
  // req fec5d5b6 — every button carries its input fields (`[]` without a schema).
  inputFields: flags.inputFields ?? [],
});

/** The first 500 code points of the task body: the 🎯 at index 499 is kept whole. */
const TASK_BODY_START = "😀".repeat(10) + "x".repeat(489) + "🎯";

const TASK_PROPERTIES = [
  { key: "exo__Asset_uid", label: "exo__Asset_uid", service: true, values: [text(TASK)] },
  { key: "exo__Asset_label", label: "exo__Asset_label", service: false, values: [text("Card task")] },
  // A class is named by resolve-display-name's TBox projection (`tst__Task` → `tst#Task`).
  { key: "exo__Instance_class", label: "exo__Instance_class", service: true, values: [linkTo("tst#Task", CLASS_TASK)] },
  { key: "exo__Asset_isDefinedBy", label: "exo__Asset_isDefinedBy", service: true, values: [linkTo("Card test ontology", ONTOLOGY)] },
  // Unquoted: YAML 1.1 parses it to a Date — the text stays as written.
  { key: "exo__Asset_createdAt", label: "exo__Asset_createdAt", service: true, values: [date("2026-12-11T10:30:00")] },
  // Quoted: a string — still a date by its text.
  { key: "exo__Asset_updatedAt", label: "exo__Asset_updatedAt", service: true, values: [date("2026-12-11T11:45:30.250+05:00")] },
  { key: "exo__Asset_createdBy", label: "exo__Asset_createdBy", service: true, values: [linkTo("Test Agent", AGENT)] },
  { key: "aliases", label: "aliases", service: true, values: [text("Card task")] },
  // Resolved: the target's displayName, not the alias written in the link.
  { key: "tst__Task_status", label: "status", service: false, values: [linkTo("Doing", STATUS_DOING)] },
  { key: "tst__Task_due", label: "due", service: false, values: [date("2026-12-20")] },
  // A YAML 1.1 timestamp (a Date after parsing) but not ISO 8601 text: kind text.
  { key: "tst__Task_plannedAt", label: "tst__Task_plannedAt", service: false, values: [text("2026-12-20 09:00:00")] },
  {
    key: "tst__Task_related",
    label: "related",
    service: false,
    values: [linkTo("Doing", STATUS_DOING), linkTo("Card project", PROJECT)],
  },
  // Unresolvable with an alias: the alias.
  { key: "tst__Task_ghost", label: "tst__Task_ghost", service: false, values: [link("Ghost alias", null, null)] },
  // Unresolvable, uid-shaped: the link text; uid and path stay null.
  { key: "tst__Task_ghostUid", label: "tst__Task_ghostUid", service: false, values: [link(GHOST_UID, null, null)] },
  { key: "tst__Task_note", label: "tst__Task_note", service: false, values: [] },
  { key: "tst__Task_size", label: "Size", service: false, values: [text("3")] },
  // Two keys share the short name `owner`: told apart by the domain class.
  { key: "tst__Task_owner", label: "Task.owner", service: false, values: [linkTo("Test Agent", AGENT)] },
  { key: "tst__Project_owner", label: "Project.owner", service: false, values: [text("Someone")] },
  { key: "tst__Task_flags", label: "tst__Task_flags", service: false, values: [text('{"a":1,"b":["x","z"]}')] },
];

const TASK_GROUPS = [
  { category: "creation", title: "Create", buttons: [button(105, "Empty Form", "empty-form")] },
  { category: "status", title: "Status", buttons: [button(101, "Start", "start")] },
  { category: "planning", title: "Planning", buttons: [button(103, "Log Time", "log-time", { needsInput: true, inputFields: LOG_TIME_FIELDS })] },
  {
    category: "maintenance",
    title: "Maintenance",
    buttons: [button(102, "Delete Task", "delete-task", { destructive: true, confirmMessage: "Delete this task for good?" })],
  },
  { category: "other", title: "Other", buttons: [button(104, "Ping", null)] },
];

const TASK_HIDDEN = [
  {
    ...button(106, "Archive", "archive", {
      destructive: true,
      confirmMessage: "Archive?",
      needsInput: true,
      inputFields: ARCHIVE_FIELDS,
    }),
    category: "status",
    reason: "precondition-false",
  },
];

const TASK_CARD = {
  asset: { uid: TASK, path: TASK_PATH, displayName: "Card task", classes: ["tst__Task"] },
  properties: TASK_PROPERTIES,
  body: { text: TASK_BODY_START, truncated: true, length: 506 },
  buttons: { groups: TASK_GROUPS, hidden: TASK_HIDDEN },
  // req 66b5d674 — nothing refers to the task and no Layout targets its class.
  relations: { layoutUid: null, blocks: [], groups: [] },
};

const PROJECT_CARD = {
  asset: {
    uid: PROJECT,
    path: PROJECT_PATH,
    displayName: "Card project",
    // Resolved → the class label; unresolvable → the reference text as written.
    classes: ["tst__Project", "[[tst__Missing]]"],
  },
  properties: [
    { key: "exo__Asset_uid", label: "exo__Asset_uid", service: true, values: [text(PROJECT)] },
    { key: "exo__Asset_label", label: "exo__Asset_label", service: false, values: [text("Card project")] },
    {
      key: "exo__Instance_class",
      label: "exo__Instance_class",
      service: true,
      values: [linkTo("tst#Project", CLASS_PROJECT), link("tst__Missing", null, null)],
    },
    // Alone on this asset, `owner` needs no class prefix.
    { key: "tst__Project_owner", label: "owner", service: false, values: [linkTo("Test Agent", AGENT)] },
  ],
  body: { text: "", truncated: false, length: 0 },
  buttons: {
    groups: [{ category: "review", title: "Review", buttons: [button(107, "Close Project", "close-project")] }],
    hidden: [],
  },
  // req 66b5d674 — the task refers to the project through tst__Task_related; no Layout.
  relations: {
    layoutUid: null,
    blocks: [],
    groups: [
      {
        property: "tst__Task_related",
        rows: [
          { uid: TASK, path: TASK_PATH, name: "Card task", classes: [`[[${CLASS_TASK}]]`], status: null, closed: false },
        ],
      },
    ],
  },
};

/** Strip Node's own process warnings (pid-bearing) — not the command's output. */
const cleanStderr = (s: string): string =>
  s
    .split("\n")
    .filter((l) => !/^\(node:\d+\) /.test(l) && !l.startsWith("(Use `node --trace-warnings"))
    .join("\n");

describe("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 card <target>", () => {
  let root: string;
  let vault: string;
  let before: Map<string, string>;
  let task: Record<string, unknown>;
  let project: Record<string, unknown>;

  const card = (...args: string[]) => runCli(cardCommand, args);

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "card-5a88-"));
    vault = path.join(root, "vault");
    fs.mkdirSync(vault);
    buildCardVault(vault);
    fs.writeFileSync(path.join(root, "outside.md"), "---\nexo__Asset_label: x\n---\n");
    before = snapshotNotes(vault);
    const t = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden");
    expect(t.exitCode).toBe(0);
    task = JSON.parse(t.stdout);
    const p = await card(PROJECT_PATH, "--vault", vault, "--json");
    expect(p.exitCode).toBe(0);
    project = JSON.parse(p.stdout);
  }, 120_000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1 the task and project documents equal the hand-written cards", () => {
    expect(task).toEqual(TASK_CARD);
    expect(project).toEqual(PROJECT_CARD);
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1s exactly the seven service keys carry service true", () => {
    const props = task.properties as Array<{ key: string; service: boolean }>;
    expect(props.filter((p) => p.service).map((p) => p.key)).toEqual([
      "exo__Asset_uid",
      "exo__Instance_class",
      "exo__Asset_isDefinedBy",
      "exo__Asset_createdAt",
      "exo__Asset_updatedAt",
      "exo__Asset_createdBy",
      "aliases",
    ]);
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1d dates by their text as written, other scalars as text, empty values empty", () => {
    const byKey = new Map(
      (task.properties as Array<{ key: string; values: Value[] }>).map((p) => [p.key, p.values]),
    );
    expect(byKey.get("exo__Asset_createdAt")).toEqual([date("2026-12-11T10:30:00")]);
    expect(byKey.get("exo__Asset_updatedAt")).toEqual([date("2026-12-11T11:45:30.250+05:00")]);
    expect(byKey.get("tst__Task_due")).toEqual([date("2026-12-20")]);
    expect(byKey.get("tst__Task_plannedAt")).toEqual([text("2026-12-20 09:00:00")]);
    expect(byKey.get("tst__Task_size")).toEqual([text("3")]);
    expect(byKey.get("tst__Task_note")).toEqual([]);
    expect(byKey.get("tst__Task_flags")).toEqual([text('{"a":1,"b":["x","z"]}')]);
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1l links resolve to the target's name, uid and path; unresolvable ones carry no uid", () => {
    const byKey = new Map(
      (task.properties as Array<{ key: string; values: Value[] }>).map((p) => [p.key, p.values]),
    );
    expect(byKey.get("tst__Task_status")).toEqual([linkTo("Doing", STATUS_DOING)]);
    expect(byKey.get("tst__Task_related")).toEqual([
      linkTo("Doing", STATUS_DOING),
      linkTo("Card project", PROJECT),
    ]);
    expect(byKey.get("tst__Task_ghost")).toEqual([link("Ghost alias", null, null)]);
    expect(byKey.get("tst__Task_ghostUid")).toEqual([link(GHOST_UID, null, null)]);
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1k every key in file order with its display label", () => {
    expect(
      (task.properties as Array<{ key: string; label: string }>).map((p) => [p.key, p.label]),
    ).toEqual(TASK_PROPERTIES.map((p) => [p.key, p.label]));
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1b the body start is cut by code points, never inside a surrogate pair", async () => {
    expect(task.body).toEqual({ text: TASK_BODY_START, truncated: true, length: 506 });

    const three = JSON.parse((await card(TASK_PATH, "--vault", vault, "--json", "--body-chars", "3")).stdout);
    expect(three.body).toEqual({ text: "😀😀😀", truncated: true, length: 506 });
    const zero = JSON.parse((await card(TASK_PATH, "--vault", vault, "--json", "--body-chars", "0")).stdout);
    expect(zero.body).toEqual({ text: "", truncated: true, length: 506 });
    const all = JSON.parse((await card(TASK_PATH, "--vault", vault, "--json", "--body-chars", "506")).stdout);
    expect(all.body).toEqual({ text: `${"😀".repeat(10)}${"x".repeat(489)}🎯after\n`, truncated: false, length: 506 });
  }, 60_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1g visible buttons grouped by category with destructive, confirmMessage and needsInput", () => {
    expect((task.buttons as { groups: unknown }).groups).toEqual(TASK_GROUPS);
  });

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A1h hidden buttons only with --show-hidden, with category and reason", async () => {
    expect((task.buttons as { hidden: unknown }).hidden).toEqual(TASK_HIDDEN);
    const plain = JSON.parse((await card(TASK_PATH, "--vault", vault, "--json")).stdout);
    expect(plain.buttons.hidden).toEqual([]);
  }, 60_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A2 the button set equals resolve-buttons on the same target", async () => {
    for (const target of [TASK_PATH, PROJECT_PATH]) {
      const rb = JSON.parse(
        (await runCli(resolveButtonsCommand, [target, "--vault", vault, "--json", "--show-hidden"])).stdout,
      ) as { visible: Array<{ id: string; label: string; cliName: string | null }>; hidden: Array<{ id: string }> };
      const c = JSON.parse((await card(target, "--vault", vault, "--json", "--show-hidden")).stdout);
      const groups = c.buttons.groups as Array<{ buttons: Array<{ id: string; label: string; cliName: string | null }> }>;
      const union = groups.flatMap((g) => g.buttons);
      expect(union.map((b) => b.id).sort()).toEqual(rb.visible.map((b) => b.id).sort());
      expect(union).toHaveLength(rb.visible.length);
      // id, label, cliName are resolve-buttons' values; within a group the order is its order.
      for (const b of union) {
        const r = rb.visible.find((v) => v.id === b.id)!;
        expect([b.label, b.cliName]).toEqual([r.label, r.cliName]);
      }
      const rank = new Map(rb.visible.map((b, i) => [b.id, i]));
      for (const g of groups) {
        const ranks = g.buttons.map((b) => rank.get(b.id)!);
        expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
      }
      expect(c.buttons.hidden.map((b: { id: string }) => b.id)).toEqual(rb.hidden.map((b) => b.id));
    }
  }, 120_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A3 --use-cache leaves stdout byte-identical; the cache notice goes to stderr", async () => {
    const plain = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden");
    const cold = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden", "--use-cache");
    const warm = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden", "--use-cache");
    expect([cold.exitCode, warm.exitCode]).toEqual([0, 0]);
    expect(cold.stdout).toBe(plain.stdout);
    expect(warm.stdout).toBe(plain.stdout);
    expect(cleanStderr(plain.stderr)).not.toMatch(/triple cache/);
    expect(cleanStderr(warm.stderr)).toMatch(/triple cache/);
  }, 120_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A5 a target by uid gives the document a target by path gives", async () => {
    const byPath = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden");
    const byUid = await card(TASK, "--vault", vault, "--json", "--show-hidden");
    expect(byUid.exitCode).toBe(0);
    expect(byUid.stdout).toBe(byPath.stdout);
  }, 60_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A5 refusals: missing target, outside the vault, unknown uid, a uid on two files, invalid --body-chars", async () => {
    const dupVault = path.join(root, "dup");
    fs.mkdirSync(dupVault);
    buildCardVault(dupVault);
    fs.copyFileSync(path.join(dupVault, TASK_PATH), path.join(dupVault, "copy-of-task.md"));

    const cases: Array<[string, string[], RegExp]> = [
      ["missing", ["no-such-note.md", "--vault", vault], /Target file not found/],
      ["outside", ["../outside.md", "--vault", vault], /outside the vault/],
      ["unknown uid", [U(999), "--vault", vault], /No asset with exo__Asset_uid/],
      ["uid on two files", [TASK, "--vault", dupVault], /declared by 2 files/],
      ["body-chars negative", [TASK_PATH, "--vault", vault, "--body-chars", "-1"], /Invalid --body-chars/],
      ["body-chars fraction", [TASK_PATH, "--vault", vault, "--body-chars", "1.5"], /Invalid --body-chars/],
      ["body-chars word", [TASK_PATH, "--vault", vault, "--body-chars", "abc"], /Invalid --body-chars/],
    ];
    for (const [name, args, message] of cases) {
      const json = await card(...args, "--json");
      expect([name, json.exitCode === 0]).toEqual([name, false]);
      const doc = JSON.parse(json.stdout) as Record<string, unknown>;
      expect([name, "asset" in doc, "buttons" in doc]).toEqual([name, false, false]);
      expect([name, JSON.stringify(doc)]).toEqual([name, expect.stringMatching(message)]);

      const human = await card(...args);
      expect([name, human.exitCode === 0, human.stdout]).toEqual([name, false, ""]);
    }
  }, 120_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A5u a uid written in upper case names the same asset", async () => {
    // Not vacuous only while the fixture uid carries letters a-f.
    expect(TASK.toUpperCase()).not.toBe(TASK);
    const byPath = await card(TASK_PATH, "--vault", vault, "--json", "--show-hidden");
    const byUpper = await card(TASK.toUpperCase(), "--vault", vault, "--json", "--show-hidden");
    expect(byUpper.exitCode).toBe(0);
    expect(byUpper.stdout).toBe(byPath.stdout);
  }, 60_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A5d a folder target is refused as a missing target, no card", async () => {
    fs.mkdirSync(path.join(vault, "a-folder"), { recursive: true });
    const json = await card("a-folder", "--vault", vault, "--json");
    expect(json.exitCode).not.toBe(0);
    const doc = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(["asset" in doc, JSON.stringify(doc)]).toEqual([false, // bug 8898e792 — the FOLDER refusal itself, not a later refusal of the same path:
    // since the non-asset check follows it, any refusal would no longer tell them apart.
    expect.stringMatching(/Target file not found: a-folder \(not a file\)/)]);
    const human = await card("a-folder", "--vault", vault);
    expect([human.exitCode === 0, human.stdout]).toEqual([false, ""]);
  }, 60_000);

  it("@req:5a88440e-012d-4b71-826a-95953b6f0aa0 A0 no note of the vault changes", () => {
    expect(snapshotNotes(vault)).toEqual(before);
  });
});
