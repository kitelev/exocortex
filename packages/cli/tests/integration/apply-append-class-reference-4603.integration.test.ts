/**
 * Issue #4603 / ems__Bug 3abb3977 — the `append-instance-class` shape, through
 * the REAL `apply` pipeline against a temp vault.
 *
 * The unit axes (core, `GroundingExecutor.append-reference-4603.test.ts`) hand
 * the executor a declared-range map. What they cannot show is that `apply`
 * actually gives it one built from the vault, and that the `--dry-run`
 * pre-flight asks the same question as the real run. These axes do:
 *
 *   W1  a bare class uid is written as `[[uid]]` — the range comes from the
 *       property DEFINITION in the vault, read through the triple store;
 *   W2  the same vault without that definition keeps the uid bare — so W1 is
 *       the definition at work, not something keyed on the property name;
 *   W3  the real run refuses the wrong input key and leaves the file alone;
 *   W4  `--dry-run` refuses it too, with the same wording;
 *   W5  `--dry-run` with the right key still previews;
 *   W6  `replace-instance-class` with a bare `to` writes the link too (the
 *       same engine reading, through its second step type).
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const { applyCommand } = await import("../../src/commands/apply.js");

const COMMAND_UID = "46030000-0000-4000-8000-0000000000a1";
const GROUNDING_UID = "46030000-0000-4000-8000-0000000000a2";
const TARGET_UID = "46030000-0000-4000-8000-0000000000a3";
const ADDED_CLASS_UID = "46030000-0000-4000-8000-0000000000a4";

/** The shipped definitions this vault mirrors (exoas-exo). */
const INSTANCE_CLASS_PROPERTY_UID = "352c2642-ba62-4d99-b6c0-e9bbe81add59";
const EXO_CLASS_UID = "8619c4fc-64f1-4869-b17e-e34186cacca9";

/** property_append grounding-type UID (GroundingTypeUIDs.ts) */
const PROPERTY_APPEND_TYPE = "572f7e69-a8a1-42f6-8113-5aa65cc4b552";
/** property_replace grounding-type UID (GroundingTypeUIDs.ts) */
const PROPERTY_REPLACE_TYPE = "c8582746-6476-47f7-b0cc-e582c2754d84";

const REPLACE_COMMAND_UID = "46030000-0000-4000-8000-0000000000b1";
const REPLACE_GROUNDING_UID = "46030000-0000-4000-8000-0000000000b2";

const REPLACE_COMMAND_MD = [
  "---",
  `exo__Asset_uid: ${REPLACE_COMMAND_UID}`,
  `exo__Asset_label: "Replace instance class (#4603 test)"`,
  `exo__Asset_isDefinedBy: "[[!kitelev]]"`,
  `exo__Instance_class:`,
  `  - "[[exocmd__Command]]"`,
  `exocmd__Command_grounding: "[[${REPLACE_GROUNDING_UID}|grounding]]"`,
  "---",
  "",
].join("\n");

/** Mirrors the shipped grounding `60db3634`. */
const REPLACE_GROUNDING_MD = [
  "---",
  `exo__Asset_uid: ${REPLACE_GROUNDING_UID}`,
  `exo__Asset_label: "Replace one value of exo__Instance_class"`,
  `exo__Asset_isDefinedBy: "[[!kitelev]]"`,
  `exo__Instance_class:`,
  `  - "[[exocmd__Grounding]]"`,
  `exocmd__Grounding_type: "[[${PROPERTY_REPLACE_TYPE}]]"`,
  `exocmd__Grounding_targetProperty: exo__Instance_class`,
  `exocmd__Grounding_replaceFromExpression: $input.from`,
  `exocmd__Grounding_replaceToExpression: $input.to`,
  "---",
  "",
].join("\n");

const COMMAND_MD = [
  "---",
  `exo__Asset_uid: ${COMMAND_UID}`,
  `exo__Asset_label: "Append instance class (#4603 test)"`,
  `exo__Asset_isDefinedBy: "[[!kitelev]]"`,
  `exo__Instance_class:`,
  `  - "[[exocmd__Command]]"`,
  `exocmd__Command_grounding: "[[${GROUNDING_UID}|grounding]]"`,
  "---",
  "",
].join("\n");

/** Mirrors the shipped grounding `ac0cf4ce` line for line. */
const GROUNDING_MD = [
  "---",
  `exo__Asset_uid: ${GROUNDING_UID}`,
  `exo__Asset_label: "Append value to exo__Instance_class (additive)"`,
  `exo__Asset_isDefinedBy: "[[!kitelev]]"`,
  `exo__Instance_class:`,
  `  - "[[exocmd__Grounding]]"`,
  `exocmd__Grounding_type: "[[${PROPERTY_APPEND_TYPE}]]"`,
  `exocmd__Grounding_targetProperty: exo__Instance_class`,
  `exocmd__Grounding_appendExpression: $input.class`,
  "---",
  "",
].join("\n");

/** The definition of `exo__Instance_class`: its range is the class `exo__Class`. */
const PROPERTY_DEFINITION_MD = [
  "---",
  `exo__Asset_uid: ${INSTANCE_CLASS_PROPERTY_UID}`,
  `exo__Asset_label: exo__Instance_class`,
  `aliases:`,
  `  - exo__Instance_class`,
  `exo__Instance_class:`,
  `  - "[[exo__ObjectProperty]]"`,
  `exo__Property_range: "[[${EXO_CLASS_UID}]]"`,
  "---",
  "",
].join("\n");

const EXO_CLASS_MD = [
  "---",
  `exo__Asset_uid: ${EXO_CLASS_UID}`,
  `exo__Asset_label: exo__Class`,
  `aliases:`,
  `  - exo__Class`,
  `exo__Instance_class:`,
  `  - "[[${EXO_CLASS_UID}]]"`,
  "---",
  "",
].join("\n");

const ADDED_CLASS_MD = [
  "---",
  `exo__Asset_uid: ${ADDED_CLASS_UID}`,
  `exo__Asset_label: ems__Project`,
  `aliases:`,
  `  - ems__Project`,
  `exo__Instance_class:`,
  `  - "[[${EXO_CLASS_UID}]]"`,
  "---",
  "",
].join("\n");

const TARGET_MD = [
  "---",
  `exo__Asset_uid: ${TARGET_UID}`,
  `exo__Asset_label: "Target"`,
  `exo__Asset_isDefinedBy: "[[!kitelev]]"`,
  `exo__Instance_class:`,
  `  - "[[ems__Task]]"`,
  "---",
  "",
  "# Body",
  "",
].join("\n");

function buildVault(withPropertyDefinition: boolean): {
  root: string;
  targetRel: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "exo-4603-append-"));
  const write = (uid: string, md: string) =>
    fs.writeFileSync(path.join(root, `${uid}.md`), md, "utf-8");
  write(COMMAND_UID, COMMAND_MD);
  write(GROUNDING_UID, GROUNDING_MD);
  write(REPLACE_COMMAND_UID, REPLACE_COMMAND_MD);
  write(REPLACE_GROUNDING_UID, REPLACE_GROUNDING_MD);
  write(EXO_CLASS_UID, EXO_CLASS_MD);
  write(ADDED_CLASS_UID, ADDED_CLASS_MD);
  write(TARGET_UID, TARGET_MD);
  if (withPropertyDefinition) {
    write(INSTANCE_CLASS_PROPERTY_UID, PROPERTY_DEFINITION_MD);
  }
  return { root, targetRel: `${TARGET_UID}.md` };
}

describe("Issue #4603 — apply append-instance-class writes a class REFERENCE", () => {
  let root: string;
  let exitCode: number | undefined;
  let processExitSpy: jest.SpiedFunction<typeof process.exit>;
  let consoleLogSpy: jest.SpiedFunction<typeof console.log>;
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    exitCode = undefined;
    processExitSpy = jest.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      exitCode = code ?? 0;
      throw new Error(`__process_exit_${code ?? 0}__`);
    }) as never);
    consoleLogSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(
    vaultRoot: string,
    targetRel: string,
    extra: string[],
    commandUid: string = COMMAND_UID,
  ): Promise<void> {
    const cmd = applyCommand();
    try {
      await cmd.parseAsync([
        "node",
        "apply",
        commandUid,
        targetRel,
        "--vault",
        vaultRoot,
        ...extra,
      ]);
    } catch (err) {
      if (!/^__process_exit_/.test(String((err as Error)?.message))) throw err;
    }
  }

  const stderr = (): string =>
    consoleErrorSpy.mock.calls.map((c) => String(c[0])).join("\n");
  const stdout = (): string =>
    consoleLogSpy.mock.calls.map((c) => String(c[0])).join("\n");
  const target = (vault: { root: string; targetRel: string }): string =>
    fs.readFileSync(path.join(vault.root, vault.targetRel), "utf-8");

  const MISSING_CLASS_INPUT = `property_append: value template references an input that was not provided (--input '{"class":...}' required)`;

  it("W1 a bare class uid is written as `[[uid]]`, next to the class already there", async () => {
    const vault = buildVault(true);
    root = vault.root;

    await run(root, vault.targetRel, [
      "--input",
      JSON.stringify({ class: ADDED_CLASS_UID }),
      "--yes",
    ]);

    const written = target(vault);
    expect(written).toContain(`  - "[[ems__Task]]"\n`);
    expect(written).toContain(`  - "[[${ADDED_CLASS_UID}]]"\n`);
    expect(written).not.toContain(`  - "${ADDED_CLASS_UID}"`);
  });

  it("W2 without the property definition in the vault the uid stays as passed", async () => {
    const vault = buildVault(false);
    root = vault.root;

    await run(root, vault.targetRel, [
      "--input",
      JSON.stringify({ class: ADDED_CLASS_UID }),
      "--yes",
    ]);

    const written = target(vault);
    expect(written).toContain(`  - "${ADDED_CLASS_UID}"\n`);
    expect(written).not.toContain(`[[${ADDED_CLASS_UID}]]`);
  });

  it("W3 the real run refuses the wrong input key and leaves the file alone", async () => {
    const vault = buildVault(true);
    root = vault.root;
    const before = target(vault);

    await run(root, vault.targetRel, [
      "--input",
      JSON.stringify({ value: ADDED_CLASS_UID }),
      "--yes",
    ]);

    expect(exitCode).not.toBe(0);
    expect(exitCode).not.toBeUndefined();
    expect(stderr()).toContain(MISSING_CLASS_INPUT);
    expect(target(vault)).toBe(before);
  });

  it("W4 --dry-run refuses the wrong input key with the same wording", async () => {
    const vault = buildVault(true);
    root = vault.root;
    const before = target(vault);

    await run(root, vault.targetRel, [
      "--input",
      JSON.stringify({ value: ADDED_CLASS_UID }),
      "--dry-run",
    ]);

    expect(exitCode).not.toBe(0);
    expect(exitCode).not.toBeUndefined();
    expect(stderr()).toContain(MISSING_CLASS_INPUT);
    expect(stdout()).not.toContain("would apply");
    expect(target(vault)).toBe(before);
  });

  it("W5 --dry-run with the right key still previews and writes nothing", async () => {
    const vault = buildVault(true);
    root = vault.root;
    const before = target(vault);

    await run(root, vault.targetRel, [
      "--input",
      JSON.stringify({ class: ADDED_CLASS_UID }),
      "--dry-run",
    ]);

    expect(stdout()).toContain("would apply");
    expect(stderr()).not.toContain("was not provided");
    expect(target(vault)).toBe(before);
  });

  it("W6 replace-instance-class with a bare `to` writes the link", async () => {
    const vault = buildVault(true);
    root = vault.root;

    await run(
      root,
      vault.targetRel,
      [
        "--input",
        JSON.stringify({ from: "[[ems__Task]]", to: ADDED_CLASS_UID }),
        "--yes",
      ],
      REPLACE_COMMAND_UID,
    );

    const written = target(vault);
    expect(written).toContain(`  - "[[${ADDED_CLASS_UID}]]"\n`);
    expect(written).not.toContain(`  - "${ADDED_CLASS_UID}"`);
    expect(written).not.toContain("[[ems__Task]]");
  });
});
