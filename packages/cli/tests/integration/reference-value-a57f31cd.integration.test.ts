/**
 * Req a57f31cd-18e6-449d-9351-ae0d3736c7f0 (ticket 9d6cd367) — `create`,
 * `create-batch` and `set-property` refuse a value the graph would read as
 * PLAIN TEXT when the property holds references.
 *
 * The incident: `set-property <asset> --property req__Change_modifies --value foo`
 * exited 0 and wrote the literal `foo` into a property whose range is
 * `req__Requirement`.
 *
 * The fixture TBox carries every shape the live corpus does, because the
 * metaclass alone does not decide the scope (measured: a metaclass-only check
 * would refuse thousands of legitimate values):
 * - `test__Ref_target` — `exo__ObjectProperty`, range a class → IN scope;
 * - `test__Link_target` — `exo__ObjectProperty`, range a class, a LIST on disk → IN scope;
 * - `test__Sub_target` — a SUBCLASS of `exo__ObjectProperty`, range a class → IN scope;
 * - `test__Count_value` — `exo__ObjectProperty`, range CURIE `xsd:integer` → out;
 * - `test__Text_value` — `exo__ObjectProperty`, range `exo__StringProperty`
 *   (a subclass of `exo__DatatypeProperty`) → out;
 * - `test__Key_target` — `exo__ObjectProperty`, range `exo__Property` (values are
 *   property NAMES the command engine reads as keys, e.g. `aliases`) → out;
 * - `test__Xsd_value` — `exo__ObjectProperty`, range a class labelled `xsd__string` → out;
 * - `test__Plain_value` — `exo__DatatypeProperty`, range a class → out (metaclass gate);
 * - `test__Bare_value` — `exo__ObjectProperty`, no range → out;
 * - `test__Lost_value` — `exo__ObjectProperty`, range naming no mounted class → out;
 * - `test__Twin_value` — two defs: the first in path order has an `xsd:integer`
 *   range, the second a class range → out (the def that types the write decides).
 *
 * Axis names are the machine key of the mutant driver (red_re): K<n>.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const { createCommand } = await import("../../src/commands/create.js");
const { createBatchCommand } = await import("../../src/commands/create-batch.js");
const { setPropertyCommand } = await import("../../src/commands/set-property.js");

const CLASS_META = "8619c4fc-64f1-4869-b17e-e34186cacca9";
const PROPERTY_META = "38277bfa-d7f9-4a75-b856-b23276ab0db3";
const OBJECT_PROPERTY = "9a1cf31c-9d41-4ef3-9023-584a8d087d16";
const DATATYPE_PROPERTY = "ae56ca4c-b610-42a4-a25d-058c23673296";

const THING_CLASS = "a1a1a1a1-0000-4000-8000-000000000001";
const LINK_PROPERTY_CLASS = "a1a1a1a1-0000-4000-8000-000000000002";
const STRING_PROPERTY_CLASS = "a1a1a1a1-0000-4000-8000-000000000003";
const XSD_STRING_CLASS = "a1a1a1a1-0000-4000-8000-000000000004";
const NOTE_CLASS = "a1a1a1a1-0000-4000-8000-000000000005";
const RDFS_LITERAL_CLASS = "a1a1a1a1-0000-4000-8000-000000000006";
// Sorts BEFORE its parent (…0002): a single-pass closure would visit it too early and miss it.
const DEEP_PROPERTY_CLASS = "a1a1a1a1-0000-4000-8000-000000000000";
const REF_UID = "b2b2b2b2-0000-4000-8000-000000000001";
const OTHER_REF_UID = "b2b2b2b2-0000-4000-8000-000000000002";
const TARGET_UID = "c3c3c3c3-0000-4000-8000-000000000001";

const TBOX = "assetspaces/kitelev/exoas-test/test";
const DIR = "assetspaces/kitelev/exoas-test/data";

describe("req a57f31cd: a reference property refuses a value the graph reads as plain text", () => {
  let vault: string;
  let exitSpy: ReturnType<typeof jest.spyOn>;
  let stdoutSpy: ReturnType<typeof jest.spyOn>;
  let stderrSpy: ReturnType<typeof jest.spyOn>;
  let logSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let errChunks: string[];
  let exitCodes: number[];

  // Every axis drives the real CLI over a temp vault; under a loaded machine the
  // 5 s default timed axes out with no fault in the subject (create-batch.integration).
  jest.setTimeout(30_000);

  const targetRel = `${DIR}/${TARGET_UID}.md`;
  const targetAbs = (): string => path.join(vault, targetRel);

  function write(dir: string, name: string, front: string): void {
    fs.writeFileSync(path.join(vault, dir, `${name}.md`), `---\n${front}---\nbody\n`, "utf-8");
  }
  function classDef(uid: string, label: string, superClass?: string): void {
    write(
      TBOX,
      uid,
      `exo__Asset_uid: ${uid}\nexo__Asset_label: ${label}\nexo__Instance_class:\n  - "[[${CLASS_META}]]"\n` +
        (superClass ? `exo__Class_superClass:\n  - "[[${superClass}]]"\n` : ""),
    );
  }
  function propertyDef(file: string, label: string, metaclass: string, range?: string): void {
    write(
      TBOX,
      file,
      `exo__Asset_uid: ${file}\nexo__Asset_label: ${label}\nexo__Instance_class:\n  - "[[${metaclass}]]"\n` +
        (range ? `exo__Property_range: ${range}\n` : ""),
    );
  }

  beforeEach(() => {
    vault = fs.mkdtempSync(path.join(os.tmpdir(), "cli-a57f31cd-"));
    fs.mkdirSync(path.join(vault, TBOX), { recursive: true });
    fs.mkdirSync(path.join(vault, DIR), { recursive: true });
    fs.mkdirSync(path.join(vault, "01 Inbox"), { recursive: true });

    classDef(THING_CLASS, "test__Thing");
    classDef(LINK_PROPERTY_CLASS, "test__LinkProperty", OBJECT_PROPERTY);
    classDef(STRING_PROPERTY_CLASS, "exo__StringProperty", DATATYPE_PROPERTY);
    classDef(XSD_STRING_CLASS, "xsd__string");
    classDef(NOTE_CLASS, "test__Note");
    // exo__Property mounted as a class def, so the range below RESOLVES and only
    // the property-metaclass exclusion keeps test__Key_target out of scope.
    classDef(PROPERTY_META, "exo__Property");
    classDef(RDFS_LITERAL_CLASS, "rdfs__Literal");
    // Two levels below exo__ObjectProperty: the closure must iterate, not stop after one pass.
    classDef(DEEP_PROPERTY_CLASS, "test__DeepLinkProperty", LINK_PROPERTY_CLASS);

    propertyDef("d0000001-0000-4000-8000-000000000001", "test__Ref_target", OBJECT_PROPERTY, `"[[${THING_CLASS}]]"`);
    propertyDef("d0000002-0000-4000-8000-000000000001", "test__Link_target", OBJECT_PROPERTY, `"[[${THING_CLASS}]]"`);
    propertyDef("d000000a-0000-4000-8000-000000000001", "test__Key_target", OBJECT_PROPERTY, `"[[${PROPERTY_META}]]"`);
    propertyDef("d000000b-0000-4000-8000-000000000001", "test__Mixed_value", OBJECT_PROPERTY, `\n  - "[[${THING_CLASS}]]"\n  - xsd:integer`);
    propertyDef("d000000c-0000-4000-8000-000000000001", "test__Rdfs_value", OBJECT_PROPERTY, `"[[${RDFS_LITERAL_CLASS}]]"`);
    propertyDef("d000000d-0000-4000-8000-000000000001", "test__Upper_target", OBJECT_PROPERTY, `"[[${THING_CLASS.toUpperCase()}]]"`);
    propertyDef("d000000e-0000-4000-8000-000000000001", "test__Labelled_target", "exo__ObjectProperty", `"[[${THING_CLASS}]]"`);
    propertyDef("d000000f-0000-4000-8000-000000000001", "test__Deep_target", DEEP_PROPERTY_CLASS, `"[[${THING_CLASS}]]"`);
    // Twins in the OTHER order: the class-range def comes first in path order and wins.
    propertyDef("d00000c0-0000-4000-8000-000000000001", "test__Twin_ref", OBJECT_PROPERTY, `"[[${THING_CLASS}]]"`);
    propertyDef("d00000d0-0000-4000-8000-000000000001", "test__Twin_ref", OBJECT_PROPERTY, "xsd:integer");
    propertyDef("d0000009-0000-4000-8000-000000000001", "test__Sub_target", LINK_PROPERTY_CLASS, `"[[${THING_CLASS}]]"`);
    propertyDef("d0000003-0000-4000-8000-000000000001", "test__Count_value", OBJECT_PROPERTY, "xsd:integer");
    propertyDef("d0000004-0000-4000-8000-000000000001", "test__Text_value", OBJECT_PROPERTY, `"[[${STRING_PROPERTY_CLASS}]]"`);
    propertyDef("d0000005-0000-4000-8000-000000000001", "test__Xsd_value", OBJECT_PROPERTY, `"[[${XSD_STRING_CLASS}]]"`);
    propertyDef("d0000006-0000-4000-8000-000000000001", "test__Plain_value", DATATYPE_PROPERTY, `"[[${THING_CLASS}]]"`);
    propertyDef("d0000007-0000-4000-8000-000000000001", "test__Bare_value", OBJECT_PROPERTY);
    propertyDef("d0000008-0000-4000-8000-000000000001", "test__Lost_value", OBJECT_PROPERTY, `"[[e9e9e9e9-0000-4000-8000-000000000009]]"`);
    // Twins: path order decides — the `d00000a0` file sorts before `d00000b0`.
    propertyDef("d00000a0-0000-4000-8000-000000000001", "test__Twin_value", OBJECT_PROPERTY, "xsd:integer");
    propertyDef("d00000b0-0000-4000-8000-000000000001", "test__Twin_value", OBJECT_PROPERTY, `"[[${THING_CLASS}]]"`);
    // One def, range LIST with the datatype FIRST: every value must be a class, so out of scope.
    propertyDef("d00000e0-0000-4000-8000-000000000001", "test__Mixed_rev", OBJECT_PROPERTY, `\n  - xsd:integer\n  - "[[${THING_CLASS}]]"`);

    write(DIR, REF_UID, `exo__Asset_uid: ${REF_UID}\nexo__Asset_label: A thing\nexo__Instance_class:\n  - "[[${THING_CLASS}]]"\n`);
    write(DIR, OTHER_REF_UID, `exo__Asset_uid: ${OTHER_REF_UID}\nexo__Asset_label: Another thing\nexo__Instance_class:\n  - "[[${THING_CLASS}]]"\n`);
    fs.writeFileSync(
      targetAbs(),
      `---\nexo__Asset_uid: ${TARGET_UID}\nexo__Asset_label: "A note"\n` +
        `exo__Instance_class:\n  - "[[${NOTE_CLASS}]]"\n` +
        `test__Link_target:\n  - "[[${REF_UID}]]"\n  - foo\n---\nbody\n`,
      "utf-8",
    );

    stdoutChunks = [];
    stderrChunks = [];
    errChunks = [];
    exitCodes = [];
    exitSpy = jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);
    // create-batch finishes through write CALLBACKS — a mock that never calls
    // them leaves its action pending forever (same shape as create-batch.integration).
    const writeTo = (sink: string[]) =>
      ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
        sink.push(String(chunk));
        const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        if (typeof done === "function") (done as () => void)();
        return true;
      }) as never;
    stdoutSpy = jest.spyOn(process.stdout, "write").mockImplementation(writeTo(stdoutChunks));
    stderrSpy = jest.spyOn(process.stderr, "write").mockImplementation(writeTo(stderrChunks));
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(((...a: unknown[]) => {
      errChunks.push(a.map(String).join(" "));
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    fs.rmSync(vault, { recursive: true, force: true });
  });

  const GUARD_MSG = /it is a reference property/;

  async function setProp(args: string[]): Promise<void> {
    await setPropertyCommand().parseAsync([targetRel, "--vault", vault, ...args], { from: "user" });
  }
  async function setValue(property: string, value: string, extra: string[] = []): Promise<void> {
    await setProp(["--property", property, "--value", value, ...extra]);
  }
  function inboxCount(): number {
    return fs.readdirSync(path.join(vault, "01 Inbox")).length;
  }
  function refused(before: Buffer): void {
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(fs.readFileSync(targetAbs()).equals(before)).toBe(true);
  }
  function accepted(): void {
    expect(errChunks.join("\n")).not.toMatch(GUARD_MSG);
    expect(exitCodes.filter((c) => c !== 0)).toEqual([]);
  }

  it("K1: set-property --property/--value refuses plain text, names the property and its range, file byte-identical @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "foo");
    refused(before);
    const err = errChunks.join("\n");
    expect(err).toContain("test__Ref_target");
    expect(err).toContain(THING_CLASS);
  });

  it("K2: the --input door refuses plain text too @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setProp(["--input", JSON.stringify({ property: "test__Ref_target", value: "foo" })]);
    refused(before);
  });

  it("K3: an appended value is checked @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Link_target", "bar", ["--append"]);
    refused(before);
  });

  it("K4: every element of an --input array is checked, not only the first @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setProp([
      "--input",
      JSON.stringify({ property: "test__Ref_target", value: [`[[${REF_UID}]]`, "foo"] }),
    ]);
    refused(before);
  });

  it("K5: create refuses plain text and creates nothing @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = inboxCount();
    const dirBefore = fs.readdirSync(path.join(vault, DIR)).length;
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", "test__Ref_target=foo"],
      { from: "user" },
    );
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(inboxCount()).toBe(before);
    expect(fs.readdirSync(path.join(vault, DIR)).length).toBe(dirBefore);
  });

  it("K6: create --dry-run refuses BEFORE the preview @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", "test__Ref_target=foo", "--dry-run"],
      { from: "user" },
    );
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(stderrChunks.join("")).not.toContain("DRY RUN PREVIEW");
  });

  it("K7: two wikilinks joined by a comma are not one reference @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", `[[${REF_UID}]],[[${OTHER_REF_UID}]]`);
    refused(before);
  });

  it("K8a: a bare wikilink is a reference form and is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const form = `[[${REF_UID}]]`;
    await setValue("test__Ref_target", form);
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain(form);
  });

  it("K8b: an aliased wikilink is a reference form and is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const form = `[[${REF_UID}|A thing]]`;
    await setValue("test__Ref_target", form);
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain(form);
  });

  it("K8c: a prefix__Name is a reference form and is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const form = "test__Thing";
    await setValue("test__Ref_target", form);
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain(form);
  });

  it("K8d: a CURIE is a reference form and is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const form = "xsd:integer";
    await setValue("test__Ref_target", form);
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain(form);
  });

  it("K8e: an absolute IRI is a reference form and is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const form = "https://example.org/thing";
    await setValue("test__Ref_target", form);
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain(form);
  });

  it("K8f: a $ substitution token is a reference form and is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const form = "$input.thing";
    await setValue("test__Ref_target", form);
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain(form);
  });

  it("K9a: numbers pass — a number or flag under a class range is an ontology defect @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    for (const form of ["2021", "69.9"]) {
      await setValue("test__Ref_target", form);
      accepted();
      expect(fs.readFileSync(targetAbs(), "utf-8")).toMatch(new RegExp(`test__Ref_target: "?${form.replace(".", "\\.")}"?\\n`));
    }
  });

  it("K9b: booleans pass — a number or flag under a class range is an ontology defect @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    for (const form of ["true", "false"]) {
      await setValue("test__Ref_target", form);
      accepted();
      expect(fs.readFileSync(targetAbs(), "utf-8")).toMatch(new RegExp(`test__Ref_target: "?${form.replace(".", "\\.")}"?\\n`));
    }
  });

  it("K10a: out of scope — a CURIE range (xsd:integer) — plain text is written as before @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Count_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Count_value: plain words");
  });

  it("K10b: out of scope — a datatype-marker range (exo__StringProperty) — plain text is written as before @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Text_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Text_value: plain words");
  });

  it("K10c: out of scope — an xsd class range — plain text is written as before @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Xsd_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Xsd_value: plain words");
  });

  it("K10d: out of scope — a DatatypeProperty with a class range — plain text is written as before @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Plain_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Plain_value: plain words");
  });

  it("K10e: out of scope — no declared range — plain text is written as before @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Bare_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Bare_value: plain words");
  });

  it("K10f: out of scope — a range naming no mounted class — plain text is written as before @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Lost_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Lost_value: plain words");
  });

  it("K11: a property typed by a SUBCLASS of exo__ObjectProperty is in scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Sub_target", "bar");
    refused(before);
  });

  it("K12: --remove-value is not checked — removing a stray literal is cleaning @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Link_target", "foo", ["--remove-value"]);
    accepted();
    const after = fs.readFileSync(targetAbs(), "utf-8");
    expect(after).not.toMatch(/- foo\n/);
    expect(after).toContain(`[[${REF_UID}]]`);
  });

  it("K13: a quoted wikilink is one reference — quotes are stripped as the converter strips them @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Ref_target", `'[[${REF_UID}]]'`);
    accepted();
  });

  it("K14: a bare asset uid is refused with a hint to wrap it @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", REF_UID);
    refused(before);
    expect(errChunks.join("\n")).toContain(`[[${REF_UID}]]`);
  });

  it("K14b: the uid hint survives a space at the edge and wraps the uid without it @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", ` ${REF_UID}`);
    refused(before);
    expect(errChunks.join("\n")).toContain(`[[${REF_UID}]]`);
  });

  it("K44: the refusal names the accepted forms — an xsd: or sh: CURIE, an http(s) IRI, a $ token @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "foo");
    refused(before);
    const err = errChunks.join("\n");
    expect(err).toContain("an xsd: or sh: CURIE");
    expect(err).toContain("http(s) IRI");
    expect(err).toContain("$ token");
  });

  it("K15: create-batch refuses a plain-text item and writes nothing @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const batchFile = path.join(vault, "batch.json");
    fs.writeFileSync(
      batchFile,
      JSON.stringify([{ class: NOTE_CLASS, label: "N", properties: { test__Ref_target: "foo" } }]),
      "utf-8",
    );
    const before = inboxCount();
    const dirBefore = fs.readdirSync(path.join(vault, DIR)).length;
    await createBatchCommand().parseAsync([batchFile, "--vault", vault], { from: "user" });
    expect(errChunks.join("\n") + stderrChunks.join("")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(inboxCount()).toBe(before);
    expect(fs.readdirSync(path.join(vault, DIR)).length).toBe(dirBefore);
  });

  it("K17: an EMPTY create value stays legal — the older rules judge emptiness, not this guard @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", "test__Ref_target="],
      { from: "user" },
    );
    expect(errChunks.join("\n")).not.toMatch(GUARD_MSG);
    expect(stdoutChunks.join("")).toContain("uuid");
  });

  it("K18: a property whose range is exo__Property takes NAMES — a bare key such as aliases is written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Key_target", "aliases");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Key_target: aliases");
  });

  it("K4b: the FIRST bad element of an --input array is refused too @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setProp(["--input", JSON.stringify({ property: "test__Ref_target", value: ["foo", `[[${REF_UID}]]`] })]);
    refused(before);
  });

  it("K13b: a DOUBLE-quoted wikilink is one reference @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Ref_target", `"[[${REF_UID}]]"`);
    accepted();
  });

  it("K19: a CURIE with a non-W3C prefix is text (TODO:fix) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "TODO:fix");
    refused(before);
  });

  it("K20: a non-http IRI scheme is text (obsidian://) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "obsidian://vault/x.md");
    refused(before);
  });

  it("K21: a $ that does not start a token name is text ($5) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "$5");
    refused(before);
  });

  it("K22: a number with a tail is text (2021notes) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "2021notes");
    refused(before);
  });

  it("K23: a word starting with a boolean is text (trueish) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "trueish");
    refused(before);
  });

  it("K24: a prefix__Name whose local part has parentheses is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "test__Thing(1)");
    refused(before);
  });

  it("K25: a capitalised prefix is not a prefix__Name (Big__Thing) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "Big__Thing");
    refused(before);
  });

  it("K26: an empty wikilink is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "[[]]");
    refused(before);
  });

  it("K27: a wikilink with a tail is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", `[[${REF_UID}]]x`);
    refused(before);
  });

  it("K37: an edge space keeps a wikilink a literal — the converter does not trim @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", ` [[${REF_UID}]]`);
    refused(before);
  });

  it("K37b: an edge space keeps a prefix__Name a literal @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "test__Thing ");
    refused(before);
  });

  it("K10g: out of scope — a range list whose SECOND value is a CURIE (every range must be a class) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Mixed_value", "plain words");
    accepted();
  });

  it("K10h: out of scope — an rdfs class range @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Rdfs_value", "plain words");
    accepted();
  });

  it("K28: a range written with an UPPERCASE class uid still resolves — in scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Upper_target", "foo");
    refused(before);
  });

  it("K29: a def typed by the LABEL exo__ObjectProperty is in scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Labelled_target", "foo");
    refused(before);
  });

  it("K30: a def typed two levels below exo__ObjectProperty is in scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Deep_target", "foo");
    refused(before);
  });

  it("K16b: twins — a class-range def first in path order wins and the name is in scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Twin_ref", "foo");
    refused(before);
  });

  it("K31: set-property --dry-run refuses too (the guard precedes the preview) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "foo", ["--dry-run"]);
    refused(before);
  });

  it("K32: --skip-wikilink-validation does not switch the guard off (set-property) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "foo", ["--skip-wikilink-validation"]);
    refused(before);
  });

  it("K33: --skip-wikilink-validation does not switch the guard off (create) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = inboxCount();
    const dirBefore = fs.readdirSync(path.join(vault, DIR)).length;
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", "test__Ref_target=foo", "--skip-wikilink-validation"],
      { from: "user" },
    );
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(inboxCount()).toBe(before);
    expect(fs.readdirSync(path.join(vault, DIR)).length).toBe(dirBefore);
  });

  it("K34: create checks EVERY --property, not only the first @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = inboxCount();
    const dirBefore = fs.readdirSync(path.join(vault, DIR)).length;
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", `test__Link_target=[[${REF_UID}]]`, "--property", "test__Ref_target=foo"],
      { from: "user" },
    );
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(inboxCount()).toBe(before);
    expect(fs.readdirSync(path.join(vault, DIR)).length).toBe(dirBefore);
  });

  it("K35: a repeated --property key is checked element by element @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = inboxCount();
    const dirBefore = fs.readdirSync(path.join(vault, DIR)).length;
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", `test__Ref_target=[[${REF_UID}]]`, "--property", "test__Ref_target=foo"],
      { from: "user" },
    );
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(exitCodes).not.toContain(0);
    expect(inboxCount()).toBe(before);
    expect(fs.readdirSync(path.join(vault, DIR)).length).toBe(dirBefore);
  });

  it("K36: create writes a correct reference @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = inboxCount();
    const dirBefore = fs.readdirSync(path.join(vault, DIR)).length;
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", `test__Ref_target=[[${REF_UID}]]`],
      { from: "user" },
    );
    expect(errChunks.join("\n")).not.toMatch(GUARD_MSG);
    expect(stdoutChunks.join("")).toContain("uuid");
    void before;
    void dirBefore;
  });

  it("K38: a value of spaces only is not empty — it would be a literal, refused (set-property) @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "   ");
    refused(before);
  });

  it("K38b: a value of spaces only is refused by create too @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = inboxCount();
    await createCommand().parseAsync(
      ["--class", NOTE_CLASS, "--label", "N", "--vault", vault, "--property", "test__Ref_target=   "],
      { from: "user" },
    );
    expect(errChunks.join("\n")).toMatch(GUARD_MSG);
    expect(inboxCount()).toBe(before);
  });

  it("K39: a CURIE with a prefix no loader resolves (owl:, rdf:) is a literal — refused @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    for (const form of ["owl:Thing", "rdf:type"]) {
      const before = fs.readFileSync(targetAbs());
      errChunks = [];
      exitCodes = [];
      await setValue("test__Ref_target", form);
      refused(before);
    }
  });

  it("K39b: an sh: CURIE is read by the shape loader — written @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Ref_target", "sh:Violation");
    accepted();
  });

  it("K40a: a CURIE with a tail is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "xsd:integer extra");
    refused(before);
  });

  it("K40b: a CURIE after a word is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "see xsd:integer");
    refused(before);
  });

  it("K40c: an IRI with a space inside is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "https://a b");
    refused(before);
  });

  it("K40d: a $ token with a space inside is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "$x y");
    refused(before);
  });

  it("K41: one def whose range list puts the datatype FIRST is out of scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Mixed_rev", "plain words");
    accepted();
  });

  it("K42: quotes are checked after the edge spaces are cut — a quoted wikilink with a space outside is a link @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Ref_target", ` "[[${REF_UID}]]"`);
    accepted();
  });

  it("K43a: a boolean in mixed case (tRuE) is text — YAML 1.2 reads it as a string @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "tRuE");
    refused(before);
  });

  it("K43b: a YAML 1.1 word (yes) is text @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    const before = fs.readFileSync(targetAbs());
    await setValue("test__Ref_target", "yes");
    refused(before);
  });

  it("K16: twins — the def that types the write decides; a later class-range twin does not pull the name into scope @req:a57f31cd-18e6-449d-9351-ae0d3736c7f0", async () => {
    await setValue("test__Twin_value", "plain words");
    accepted();
    expect(fs.readFileSync(targetAbs(), "utf-8")).toContain("test__Twin_value: plain words");
  });
});
