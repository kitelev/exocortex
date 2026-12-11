/**
 * @req:5a88440e-012d-4b71-826a-95953b6f0aa0 — the test vault of the `card` command and an
 * in-process runner that captures exactly what a reader of the process sees.
 *
 * The vault is built in code (not committed as markdown) so no formatter can touch its bytes.
 * What it exercises (the requirement's Background):
 *   - a task with a status link (aliased), a date written unquoted (YAML 1.1 turns it into a
 *     Date) and one written quoted (a string), a YAML 1.1 timestamp that is NOT ISO text, a list
 *     of links, two unresolvable links (one aliased, one uid-shaped), an empty value, a number,
 *     a nested object and all seven service keys;
 *   - two keys with the same short label (`owner` of Task and of Project);
 *   - a body longer than 500 code points with an emoji at the cut boundary, after empty lines;
 *   - buttons: a destructive command with a confirmation text, a command with an input schema,
 *     a command whose input schema has no fields, a command without a category, and a command
 *     hidden by its precondition;
 *   - req fec5d5b6 (input fields): Log Time's schema has a property of every projected kind,
 *     Start's schema is not valid JSON, Ping's own grounding is a composite whose step alone
 *     declares a schema, and the hidden Archive declares a one-field schema;
 *   - a project (a second card) with an unresolvable class reference and no body.
 */
import * as fs from "fs";
import * as path from "path";
import { format } from "util";
import { jest } from "@jest/globals";
import type { Command } from "commander";
import { ErrorHandler } from "../../../src/utils/ErrorHandler.js";

export const CARD_REQ = "5a88440e-012d-4b71-826a-95953b6f0aa0";

// GroundingType catalog UID (packages/core/src/domain/constants/GroundingTypeUIDs.ts)
const GT_SERVICE_CALL = "9bf9fc99-ac37-4e51-b9f5-bd920099947c";
const GT_COMPOSITE = "8f9a57db-3865-4886-92fb-c5ab7f3c3fa3";

export const U = (n: number): string =>
  `5a880000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const CLASS_TASK = U(1);
export const CLASS_PROJECT = U(2);
export const CLASS_STATUS = U(3);
export const ONTOLOGY = U(4);
export const AGENT = U(5);
export const STATUS_DOING = U(6);
export const TASK = U(10);
export const PROJECT = U(11);
/** A uid-shaped link target that does not exist in the vault. */
export const GHOST_UID = "00000000-dead-4000-8000-000000000000";

export const TASK_PATH = `${TASK}.md`;
export const PROJECT_PATH = `${PROJECT}.md`;

const fm = (lines: string[]): string => ["---", ...lines, "---", ""].join("\n");

/** The task body: 10 emoji + 489 `x` + 🎯 = 500 code points, then 5 more. */
export const TASK_BODY = "😀".repeat(10) + "x".repeat(489) + "🎯" + "after";

interface CommandSpec {
  n: number;
  label: string;
  cliName: string | null;
  category: string | null;
  targetClass: string;
  order: number;
  destructive?: boolean;
  confirmMessage?: string;
  inputSchema?: string;
  hiddenByAsk?: boolean;
  /**
   * req fec5d5b6: the command's own grounding is a composite with no schema; its one step
   * declares this input schema (the step is NOT read for the card's input fields).
   */
  compositeStepSchema?: string;
}

/**
 * req fec5d5b6 — the Log Time schema: one property of every projected kind (string → text,
 * asset-reference → assetRef with a class, integer with a `format` that must not turn it into
 * assetRef plus a numeric `default` and an `enum` that must not leak, date with `defaultValue`
 * and no title, no `type` at all, `assetRef` declared directly with a non-string title and a
 * non-string targetClassUid, a JSON-Schema union `type` (an array), an empty title with an
 * empty `default`), three of them required.
 */
export const LOG_TIME_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    minutes: { type: "string", title: "Minutes" },
    parent: { type: "string", format: "asset-reference", title: "Parent", targetClassUid: CLASS_PROJECT },
    count: { type: "integer", format: "asset-reference", title: "Count", default: 2, enum: [1, 2, 3] },
    when: { type: "date", defaultValue: "2026-12-24", description: "the day" },
    note: { title: "Note" },
    owner: { type: "assetRef", title: 7, targetClassUid: 5 },
    kind: { type: ["string", "null"], title: "Kind" },
    memo: { type: "string", title: "", default: "" },
  },
  required: ["minutes", "parent", "note"],
});

export const COMMANDS: CommandSpec[] = [
  // req fec5d5b6: a schema that is not valid JSON — no fields, needsInput false.
  { n: 101, label: "Start", cliName: "start", category: "status", targetClass: "tst__Task", order: 10, inputSchema: '{"type":"object","properties":' },
  {
    n: 102,
    label: "Delete Task",
    cliName: "delete-task",
    category: "maintenance",
    targetClass: "tst__Task",
    order: 20,
    destructive: true,
    confirmMessage: "Delete this task for good?",
  },
  {
    n: 103,
    label: "Log Time",
    cliName: "log-time",
    category: "planning",
    targetClass: "tst__Task",
    order: 30,
    inputSchema: LOG_TIME_SCHEMA,
  },
  {
    n: 104,
    label: "Ping",
    cliName: null,
    category: null,
    targetClass: "tst__Task",
    order: 40,
    compositeStepSchema:
      '{"type":"object","properties":{"stepOnly":{"type":"string","title":"Step only"}},"required":["stepOnly"]}',
  },
  {
    n: 105,
    label: "Empty Form",
    cliName: "empty-form",
    category: "creation",
    targetClass: "tst__Task",
    order: 50,
    inputSchema: '{"type":"object","properties":{}}',
  },
  {
    n: 106,
    label: "Archive",
    cliName: "archive",
    category: "status",
    targetClass: "tst__Task",
    order: 15,
    destructive: true,
    confirmMessage: "Archive?",
    hiddenByAsk: true,
    inputSchema: '{"type":"object","properties":{"reason":{"type":"string","title":"Reason"}}}',
  },
  { n: 107, label: "Close Project", cliName: "close-project", category: "review", targetClass: "tst__Project", order: 10 },
];

/** Write the card test vault into `root` (an existing, empty directory). */
export function buildCardVault(root: string): void {
  const write = (name: string, body: string): void =>
    fs.writeFileSync(path.join(root, name), body, "utf-8");

  write(`${ONTOLOGY}.md`, fm([
    `exo__Asset_uid: ${ONTOLOGY}`,
    `exo__Asset_label: "Card test ontology"`,
    `exo__Instance_class: ["[[exo__Ontology]]"]`,
  ]));
  for (const [uid, label] of [
    [CLASS_TASK, "tst__Task"],
    [CLASS_PROJECT, "tst__Project"],
    [CLASS_STATUS, "tst__Status"],
  ] as const) {
    write(`${uid}.md`, fm([
      `exo__Asset_uid: ${uid}`,
      `exo__Asset_label: ${label}`,
      `exo__Instance_class: ["[[exo__Class]]"]`,
    ]));
  }
  write(`${AGENT}.md`, fm([
    `exo__Asset_uid: ${AGENT}`,
    `exo__Asset_label: "Test Agent"`,
    `exo__Instance_class: ["[[exo__Asset]]"]`,
  ]));
  write(`${STATUS_DOING}.md`, fm([
    `exo__Asset_uid: ${STATUS_DOING}`,
    `exo__Asset_label: "Doing"`,
    `exo__Instance_class: ["[[${CLASS_STATUS}]]"]`,
  ]));

  // Property definitions (req ee3720e1): label → short name, domain → class.
  const props: Array<[number, string, string, string | null]> = [
    [201, "tst__Task_status", CLASS_TASK, null],
    [202, "tst__Task_due", CLASS_TASK, null],
    [203, "tst__Task_size", CLASS_TASK, "Size"],
    [204, "tst__Task_owner", CLASS_TASK, null],
    [205, "tst__Project_owner", CLASS_PROJECT, null],
    [206, "tst__Task_related", CLASS_TASK, null],
  ];
  for (const [n, label, domain, displayName] of props) {
    const lines = [
      `exo__Asset_uid: ${U(n)}`,
      `exo__Asset_label: ${label}`,
      `exo__Instance_class: ["[[exo__Property]]"]`,
      `exo__Property_domain: "[[${domain}]]"`,
    ];
    if (displayName !== null) lines.push(`exo__Property_displayName: "${displayName}"`);
    write(`${U(n)}.md`, fm(lines));
  }

  for (const c of COMMANDS) {
    const cmd = U(c.n);
    const grounding = U(c.n + 1000);
    const binding = U(c.n + 2000);
    const pre = U(c.n + 3000);
    const gLines = [
      `exo__Asset_uid: ${grounding}`,
      `exo__Asset_label: "${c.label} grounding"`,
      `exo__Instance_class: ["[[exocmd__Grounding]]"]`,
    ];
    if (c.compositeStepSchema !== undefined) {
      const step = U(c.n + 4000);
      gLines.push(`exocmd__Grounding_type: "[[${GT_COMPOSITE}]]"`, `exocmd__Grounding_steps:`, `  - "[[${step}]]"`);
      write(`${step}.md`, fm([
        `exo__Asset_uid: ${step}`,
        `exo__Asset_label: "${c.label} step"`,
        `exo__Instance_class: ["[[exocmd__Grounding]]"]`,
        `exocmd__Grounding_type: "[[${GT_SERVICE_CALL}]]"`,
        `exocmd__Grounding_serviceId: "noop"`,
        `exocmd__Grounding_inputSchema: '${c.compositeStepSchema}'`,
      ]));
    } else {
      gLines.push(`exocmd__Grounding_type: "[[${GT_SERVICE_CALL}]]"`, `exocmd__Grounding_serviceId: "noop"`);
    }
    if (c.inputSchema !== undefined) gLines.push(`exocmd__Grounding_inputSchema: '${c.inputSchema}'`);
    write(`${grounding}.md`, fm(gLines));

    const cLines = [
      `exo__Asset_uid: ${cmd}`,
      `exo__Asset_label: "${c.label}"`,
      `exo__Instance_class: ["[[exocmd__Command]]"]`,
      `exocmd__Command_grounding: "[[${grounding}]]"`,
    ];
    if (c.cliName !== null) cLines.push(`exocmd__Command_cliName: ${c.cliName}`);
    if (c.category !== null) cLines.push(`exocmd__Command_category: "${c.category}"`);
    if (c.destructive) cLines.push(`exocmd__Command_destructive: true`);
    if (c.confirmMessage !== undefined) cLines.push(`exocmd__Command_confirmMessage: "${c.confirmMessage}"`);
    if (c.hiddenByAsk) {
      write(`${pre}.md`, fm([
        `exo__Asset_uid: ${pre}`,
        `exo__Asset_label: "${c.label} precondition"`,
        `exo__Instance_class: ["[[exocmd__Precondition]]"]`,
        `exocmd__Precondition_sparqlAsk: 'PREFIX exo: <https://exocortex.my/ontology/exo#> ASK { $target exo:Asset_label "never this label" }'`,
      ]));
      cLines.push(`exocmd__Command_precondition: "[[${pre}]]"`);
    }
    write(`${cmd}.md`, fm(cLines));

    write(`${binding}.md`, fm([
      `exo__Asset_uid: ${binding}`,
      `exo__Asset_label: "binding ${c.label}"`,
      `exo__Instance_class: ["[[exocmd__CommandBinding]]"]`,
      `exocmd__CommandBinding_command: "[[${cmd}]]"`,
      `exocmd__CommandBinding_targetClass: ${c.targetClass}`,
      `exocmd__CommandBinding_position: inline`,
      `exocmd__CommandBinding_order: ${c.order}`,
    ]));
  }

  write(
    TASK_PATH,
    fm([
      `exo__Asset_uid: ${TASK}`,
      `exo__Asset_label: "Card task"`,
      `exo__Instance_class:`,
      `  - "[[${CLASS_TASK}]]"`,
      `exo__Asset_isDefinedBy: "[[${ONTOLOGY}]]"`,
      `exo__Asset_createdAt: 2026-12-11T10:30:00`,
      `exo__Asset_updatedAt: "2026-12-11T11:45:30.250+05:00"`,
      `exo__Asset_createdBy: "[[${AGENT}]]"`,
      `aliases:`,
      `  - "Card task"`,
      `tst__Task_status: "[[${STATUS_DOING}|Doing alias]]"`,
      `tst__Task_due: 2026-12-20`,
      `tst__Task_plannedAt: 2026-12-20 09:00:00`,
      `tst__Task_related:`,
      `  - "[[${STATUS_DOING}]]"`,
      `  - "[[${PROJECT}]]"`,
      `tst__Task_ghost: "[[no-such-note|Ghost alias]]"`,
      `tst__Task_ghostUid: "[[${GHOST_UID}]]"`,
      `tst__Task_note:`,
      `tst__Task_size: 3`,
      `tst__Task_owner: "[[${AGENT}]]"`,
      `tst__Project_owner: "Someone"`,
      `tst__Task_flags: {a: 1, b: [x, z]}`,
    ]) + "\n\n" + TASK_BODY + "\n",
  );

  write(
    PROJECT_PATH,
    fm([
      `exo__Asset_uid: ${PROJECT}`,
      `exo__Asset_label: "Card project"`,
      `exo__Instance_class: ["[[${CLASS_PROJECT}]]", "[[tst__Missing]]"]`,
      `tst__Project_owner: "[[${AGENT}]]"`,
    ]),
  );
}

/** What one CLI run produced. */
export interface CliRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`__exit__:${code}`);
  }
}

/**
 * Run a real CLI command in-process: every `console.log` / `process.stdout.write` is stdout,
 * every `console.error|warn|info|debug` / `process.stderr.write` is stderr, and the first exit
 * code is kept (0 when the action returns without exiting).
 */
export async function runCli(factory: () => Command, argv: string[]): Promise<CliRun> {
  let stdout = "";
  let stderr = "";
  const toOut = (...a: unknown[]): void => {
    stdout += `${format(...a)}\n`;
  };
  const toErr = (...a: unknown[]): void => {
    stderr += `${format(...a)}\n`;
  };
  const spies = [
    jest.spyOn(console, "log").mockImplementation(toOut),
    jest.spyOn(console, "error").mockImplementation(toErr),
    jest.spyOn(console, "warn").mockImplementation(toErr),
    jest.spyOn(console, "info").mockImplementation(toErr),
    jest.spyOn(console, "debug").mockImplementation(toErr),
    jest.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    }) as never),
    jest.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    }) as never),
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never),
  ];
  let exitCode = 0;
  try {
    await factory().parseAsync(argv, { from: "user" });
  } catch (e) {
    if (e instanceof ExitSignal) exitCode = e.code;
    else throw e;
  } finally {
    for (const s of spies) s.mockRestore();
    ErrorHandler.setFormat("text");
  }
  return { stdout, stderr, exitCode };
}

/** Every `.md` file of the vault with its bytes — to prove the command writes nothing. */
export function snapshotNotes(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) walk(p);
      } else if (e.name.endsWith(".md")) {
        out.set(path.relative(root, p), fs.readFileSync(p, "utf-8"));
      }
    }
  };
  walk(root);
  return out;
}
