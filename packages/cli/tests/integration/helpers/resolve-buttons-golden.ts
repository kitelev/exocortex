/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — axis A3: the `resolve-buttons`
 * reference outputs.
 *
 * ONE generator for BOTH halves of the axis, so the reference and the comparison
 * cannot drift apart:
 *   - `resolve-buttons-golden.capture.ts` runs it against the code BEFORE the
 *     button computation moved into core and writes
 *     `tests/fixtures/resolve-buttons-golden-e11cfb66/goldens.json`;
 *   - `resolve-buttons-golden-e11cfb66.integration.test.ts` runs it against the
 *     current code and compares byte for byte. It never writes the reference.
 *
 * The goldens header carries the sha256 of THIS file: change the vault, a case or
 * the capture mechanics and the comparison test refuses to run until the
 * reference is captured again by pre-move code. The fixture vault is built in
 * code (not committed as markdown) so no formatter can touch its bytes.
 *
 * What the vault exercises (every line of the command's output contract):
 *   - visible commands in six categories (creation, status, " Planning " with
 *     padding and capitals, maintenance, review, none) and with/without cliName;
 *   - four hidden commands in a fixed resolver order — one per precondition
 *     source: a SPARQL ASK, and the three host-function ports
 *     (`hasObsoleteProperties`, `isInWrongFolder`, the built-in
 *     `hasNonUidFilename`). An UNREGISTERED host function evaluates to true
 *     (fail-open), so a dropped port turns a hidden command visible here;
 *   - a prototype-scoped binding (the `prototype` field and depth ordering);
 *   - a never-bound command (Layer A filter);
 *   - a PropertyDefault with an absent value (the StderrLogger `[warn]` line);
 *   - a file the loader skips (the skipped-files notice on stderr).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { format } from "util";
import { fileURLToPath } from "url";
import { jest } from "@jest/globals";
import { resolveButtonsCommand } from "../../../src/commands/resolve-buttons.js";
import { ErrorHandler } from "../../../src/utils/ErrorHandler.js";

/** What one CLI run produced — exactly what a reader of the process sees. */
export interface GoldenRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GoldenCase {
  /** Stable key in goldens.json. */
  name: string;
  /** Arguments after the target (the target itself is chosen by `target`). */
  args: string[];
  /** Which target the run names. */
  target: "asset" | "missing" | "outside";
  /** Run against a vault path that does not exist. */
  missingVault?: boolean;
  /** Run once first on the same vault copy (a warm cache), record the second run. */
  warmFirst?: boolean;
}

// GroundingType catalog UID (packages/core/src/domain/constants/GroundingTypeUIDs.ts)
const GT_SERVICE_CALL = "9bf9fc99-ac37-4e51-b9f5-bd920099947c";

const U = (n: number): string =>
  `e11c0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const CLASS_GADGET = U(1);
const CLASS_OTHER = U(2);
const PROTO_ASSET = U(3);
const TARGET = U(4);
const PROP_LABEL = U(5);
const PD_MISSING = U(6);
/** Deliberately never written: the PropertyDefault resolution warns about it. */
const VALUE_ABSENT = U(7);

const fm = (lines: string[]): string =>
  ["---", ...lines, "---", ""].join("\n");

interface CommandSpec {
  n: number;
  label: string;
  cliName: string | null;
  category: string | null;
  precondition?: { sparqlAsk?: string; hostFunction?: string };
  bindTo: { targetClass: string } | { targetPrototype: string };
  order: number;
  propertyDefault?: boolean;
}

const COMMANDS: CommandSpec[] = [
  // ── visible ──
  { n: 101, label: "Fix Folder", cliName: "fix-folder", category: "maintenance", bindTo: { targetClass: "test__Gadget" }, order: 10 },
  { n: 102, label: "Note", cliName: "note", category: null, bindTo: { targetClass: "test__Gadget" }, order: 20 },
  { n: 103, label: "Start", cliName: "start", category: "status", bindTo: { targetClass: "test__Gadget" }, order: 30, propertyDefault: true },
  { n: 104, label: "Plan Today", cliName: null, category: " Planning ", bindTo: { targetClass: "test__Gadget" }, order: 40 },
  { n: 105, label: "Review Now", cliName: "review-now", category: "review", bindTo: { targetClass: "test__Gadget" }, order: 50 },
  { n: 106, label: "Create Child", cliName: "create-child", category: "creation", precondition: { hostFunction: "hasUidFilename" }, bindTo: { targetClass: "test__Gadget" }, order: 60 },
  { n: 107, label: "Proto Action", cliName: "proto-action", category: "creation", bindTo: { targetPrototype: PROTO_ASSET }, order: 70 },
  // ── hidden (bound, precondition false) ──
  { n: 111, label: "Archive", cliName: "archive", category: "status", precondition: { sparqlAsk: 'PREFIX exo: <https://exocortex.my/ontology/exo#> ASK { $target exo:Asset_label "never this label" }' }, bindTo: { targetClass: "test__Gadget" }, order: 15 },
  { n: 112, label: "Clean Props", cliName: "clean-props", category: "maintenance", precondition: { hostFunction: "hasObsoleteProperties" }, bindTo: { targetClass: "test__Gadget" }, order: 25 },
  { n: 113, label: "Repair Folder", cliName: null, category: "maintenance", precondition: { hostFunction: "isInWrongFolder" }, bindTo: { targetClass: "test__Gadget" }, order: 35 },
  { n: 114, label: "Rename To UID", cliName: "rename-to-uid", category: "maintenance", precondition: { hostFunction: "hasNonUidFilename" }, bindTo: { targetClass: "test__Gadget" }, order: 45 },
  // ── never bound to the target's class ──
  { n: 121, label: "Unbound", cliName: "unbound", category: "creation", bindTo: { targetClass: "test__Other" }, order: 5 },
];

/** Write the fixture vault into `root` (an existing, empty directory). */
export function buildGoldenVault(root: string): void {
  const write = (name: string, body: string): void =>
    fs.writeFileSync(path.join(root, name), body, "utf-8");

  write(
    `${CLASS_GADGET}.md`,
    fm([
      `exo__Asset_uid: ${CLASS_GADGET}`,
      `exo__Asset_label: test__Gadget`,
      `exo__Instance_class: ["[[exo__Class]]"]`,
    ]),
  );
  write(
    `${CLASS_OTHER}.md`,
    fm([
      `exo__Asset_uid: ${CLASS_OTHER}`,
      `exo__Asset_label: test__Other`,
      `exo__Instance_class: ["[[exo__Class]]"]`,
    ]),
  );
  write(
    `${PROTO_ASSET}.md`,
    fm([
      `exo__Asset_uid: ${PROTO_ASSET}`,
      `exo__Asset_label: "Gadget prototype"`,
      `exo__Instance_class: ["[[${CLASS_GADGET}]]"]`,
    ]),
  );
  write(
    `${PROP_LABEL}.md`,
    fm([
      `exo__Asset_uid: ${PROP_LABEL}`,
      `exo__Asset_label: exo__Asset_label`,
      `exo__Instance_class: ["[[exo__Property]]"]`,
    ]),
  );
  write(
    `${PD_MISSING}.md`,
    fm([
      `exo__Asset_uid: ${PD_MISSING}`,
      `exo__Asset_label: "PD with an absent value"`,
      `exo__Instance_class: ["[[exocmd__PropertyDefault]]"]`,
      `exocmd__PropertyDefault_property: "[[${PROP_LABEL}]]"`,
      `exocmd__PropertyDefault_value: "[[${VALUE_ABSENT}]]"`,
    ]),
  );

  for (const c of COMMANDS) {
    const cmd = U(c.n);
    const grounding = U(c.n + 1000);
    const binding = U(c.n + 2000);
    const pre = U(c.n + 3000);

    const groundingLines = [
      `exo__Asset_uid: ${grounding}`,
      `exo__Asset_label: "${c.label} grounding"`,
      `exo__Instance_class: ["[[exocmd__Grounding]]"]`,
      `exocmd__Grounding_type: "[[${GT_SERVICE_CALL}]]"`,
      `exocmd__Grounding_serviceId: "noop"`,
    ];
    if (c.propertyDefault) {
      groundingLines.push(`exocmd__Grounding_propertyDefault: "[[${PD_MISSING}]]"`);
    }
    write(`${grounding}.md`, fm(groundingLines));

    const commandLines = [
      `exo__Asset_uid: ${cmd}`,
      `exo__Asset_label: "${c.label}"`,
      `exo__Instance_class: ["[[exocmd__Command]]"]`,
      `exocmd__Command_grounding: "[[${grounding}|g]]"`,
    ];
    if (c.cliName !== null) commandLines.push(`exocmd__Command_cliName: ${c.cliName}`);
    if (c.category !== null) commandLines.push(`exocmd__Command_category: "${c.category}"`);
    if (c.precondition) {
      const preLines = [
        `exo__Asset_uid: ${pre}`,
        `exo__Asset_label: "${c.label} precondition"`,
        `exo__Instance_class: ["[[exocmd__Precondition]]"]`,
      ];
      if (c.precondition.sparqlAsk !== undefined) {
        // Single-quoted YAML keeps the inner SPARQL double quotes literal.
        preLines.push(`exocmd__Precondition_sparqlAsk: '${c.precondition.sparqlAsk}'`);
      }
      if (c.precondition.hostFunction !== undefined) {
        preLines.push(`exocmd__Precondition_hostFunction: "${c.precondition.hostFunction}"`);
      }
      write(`${pre}.md`, fm(preLines));
      commandLines.push(`exocmd__Command_precondition: "[[${pre}|p]]"`);
    }
    write(`${cmd}.md`, fm(commandLines));

    const bindingLines = [
      `exo__Asset_uid: ${binding}`,
      `exo__Asset_label: "binding ${c.label}"`,
      `exo__Instance_class: ["[[exocmd__CommandBinding]]"]`,
      `exocmd__CommandBinding_command: "[[${cmd}]]"`,
    ];
    if ("targetClass" in c.bindTo) {
      bindingLines.push(`exocmd__CommandBinding_targetClass: ${c.bindTo.targetClass}`);
    } else {
      bindingLines.push(`exocmd__CommandBinding_targetPrototype: "[[${c.bindTo.targetPrototype}]]"`);
    }
    bindingLines.push(`exocmd__CommandBinding_position: inline`);
    bindingLines.push(`exocmd__CommandBinding_order: ${c.order}`);
    write(`${binding}.md`, fm(bindingLines));
  }

  // The target: UID-named (so hasUidFilename is true, hasNonUidFilename false),
  // no empty property (hasObsoleteProperties false), no isDefinedBy (no expected
  // folder, so isInWrongFolder false).
  write(
    `${TARGET}.md`,
    fm([
      `exo__Asset_uid: ${TARGET}`,
      `exo__Asset_label: "Golden gadget"`,
      `exo__Instance_class: ["[[${CLASS_GADGET}]]"]`,
      `exo__Asset_prototype: "[[${PROTO_ASSET}]]"`,
    ]) + "Body of the golden gadget.\n",
  );

  // A file the loader skips (no exo__Instance_class): the skipped-files notice.
  write(
    "broken-note.md",
    fm([`exo__Asset_uid: ${U(9)}`, `exo__Asset_label: "No class"`]),
  );
}

const FORMS: Array<{ name: string; args: string[] }> = [
  { name: "json", args: ["--json"] },
  { name: "json-show-hidden", args: ["--json", "--show-hidden"] },
  { name: "text", args: [] },
  { name: "text-show-hidden", args: ["--show-hidden"] },
];

/** Every run the reference holds, in a fixed order. */
export const GOLDEN_CASES: GoldenCase[] = [
  ...FORMS.map((f) => ({ name: `${f.name}`, args: f.args, target: "asset" as const })),
  ...FORMS.map((f) => ({
    name: `${f.name}--use-cache`,
    args: [...f.args, "--use-cache"],
    target: "asset" as const,
  })),
  {
    name: "json-show-hidden--use-cache-warm",
    args: ["--json", "--show-hidden", "--use-cache"],
    target: "asset",
    warmFirst: true,
  },
  { name: "refusal-target-missing--json", args: ["--json"], target: "missing" },
  { name: "refusal-target-missing--text", args: [], target: "missing" },
  { name: "refusal-target-outside--json", args: ["--json"], target: "outside" },
  { name: "refusal-target-outside--text", args: [], target: "outside" },
  { name: "refusal-vault-missing--json", args: ["--json"], target: "asset", missingVault: true },
];

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`__exit__:${code}`);
  }
}

/**
 * Run the real `resolve-buttons` command in-process and capture what the
 * process would print: every `console.log` / `process.stdout.write` as stdout,
 * every `console.error|warn|info|debug` / `process.stderr.write` as stderr, and
 * the first exit code (0 when the action returns without exiting).
 */
async function runCommand(argv: string[]): Promise<GoldenRun> {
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
  const savedDebug = process.env.EXOCORTEX_DEBUG;
  delete process.env.EXOCORTEX_DEBUG;
  let exitCode = 0;
  try {
    await resolveButtonsCommand().parseAsync(argv, { from: "user" });
  } catch (e) {
    if (e instanceof ExitSignal) exitCode = e.code;
    else throw e;
  } finally {
    for (const s of spies) s.mockRestore();
    if (savedDebug !== undefined) process.env.EXOCORTEX_DEBUG = savedDebug;
    ErrorHandler.setFormat("text");
  }
  return { stdout, stderr, exitCode };
}

/**
 * Run one case on a fresh copy of the fixture vault. Absolute temp paths are
 * replaced by `<VAULT>` / `<TMP>` so the reference does not depend on where the
 * run happened; nothing else is touched.
 */
export async function runGoldenCase(c: GoldenCase): Promise<GoldenRun> {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "rb-golden-"));
  const vault = path.join(parent, "vault");
  fs.mkdirSync(vault);
  try {
    buildGoldenVault(vault);
    fs.writeFileSync(
      path.join(parent, "escape.md"),
      fm([`exo__Asset_uid: ${U(8)}`, `exo__Asset_label: "Outside"`]),
      "utf-8",
    );
    const target =
      c.target === "asset"
        ? `${TARGET}.md`
        : c.target === "missing"
          ? "no-such-asset.md"
          : "../escape.md";
    const vaultArg = c.missingVault ? path.join(parent, "missing-vault") : vault;
    const argv = [target, "--vault", vaultArg, ...c.args];
    if (c.warmFirst) await runCommand(argv);
    const run = await runCommand(argv);
    const normalize = (s: string): string => {
      let out = s;
      for (const [abs, token] of [
        [fs.realpathSync(vault), "<VAULT>"],
        [vault, "<VAULT>"],
        [fs.realpathSync(parent), "<TMP>"],
        [parent, "<TMP>"],
      ] as const) {
        out = out.split(abs).join(token);
      }
      // Node's own process warnings (`(node:<pid>) ExperimentalWarning: VM
      // Modules…` + its `(Use \`node --trace-warnings …\`)` hint) are written by
      // the jest runtime on the first ESM load — whichever case runs first gets
      // them, with a pid. They are not the command's output.
      return out
        .split("\n")
        .filter(
          (line) =>
            !/^\(node:\d+\) /.test(line) &&
            !line.startsWith("(Use `node --trace-warnings"),
        )
        .join("\n");
    };
    return {
      stdout: normalize(run.stdout),
      stderr: normalize(run.stderr),
      exitCode: run.exitCode,
    };
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

/** Where the reference lives (prettier-ignored: `**\/tests/fixtures/`). */
export const GOLDENS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/resolve-buttons-golden-e11cfb66/goldens.json",
);
