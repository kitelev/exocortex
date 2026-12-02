/**
 * Issue #4603 — `apply append-instance-class --input '{"class":"<uid>"}'` wrote
 * the class as a bare uid (`- "<uid>"`) instead of the link the neighbouring
 * items are (`- "[[<uid>]]"`), at rc 0. `replace-instance-class` did the same
 * with its `to`.
 *
 * ems__Bug 3abb3977, same two steps — called with the wrong input key
 * (`{"value":"<uid>"}`), they wrote the TEXT of their own expression
 * (`- "$input.class"`), again at rc 0.
 *
 * What the fix does, and what each group of axes locks:
 *   - C1 / C2 — `rangeDeclaresReferences`: a declared range that names a class
 *     means "values are references"; a datatype, a literal class, an
 *     unrecognised word, a mix or no range at all does not.
 *   - C3 – C10, C32 — `property_append`: a bare canonical uid for a
 *     class-ranged property is written as the link it stands for, and compared
 *     as that link.
 *   - C11 – C17, C30, C31a/b, C33, C35 — `property_replace`: the same for `to`; a bare
 *     `from` also names the stored link, but a stored BARE uid is still found
 *     first, so the damage this issue describes can be repaired.
 *   - C18 – C24 — an expression naming an input that was not supplied is
 *     refused before the file is read, in the wording `property_set` uses.
 *   - C25 – C29, C34 — the pre-flight (`findMissingInput` /
 *     `findMissingInputError`) reaches the same verdict, so `apply --dry-run`
 *     agrees with the real run.
 *
 * C30 – C34 come from the review of PR #4653: the idempotence branch with a
 * bare `to` (C30), the ems__Bug 530f895d refusal reached through a bare `from`
 * (C31a, C31b), an upper-case uid (C32), one range lookup per step (C33), and one
 * missing key named by both paths for a mixed-form replace (C34).
 *
 * C2f, C2g and C35 come from its second round: a literal datatype spelled as a
 * `<prefix>__<Name>` label is not a class (C2f, C2g), and the refusal of C31a
 * does not claim "only by link target" where the plain link is stored as well
 * (C35).
 *
 * ⛔ Boundaries kept on purpose (GREEN before and after):
 *   - C4: a value that already is a link is written exactly as passed;
 *   - C6: only a canonical uid is rewritten — a label stays a label;
 *   - C7 / C8 / C17: a datatype-ranged property, or one with no declared
 *     range, keeps a bare uid bare (it may be a plain string there);
 *   - C9 / C16: an executor built without the declared-range port writes and
 *     compares exactly as before (the K10 / K11 boundary of ems__Bug 530f895d
 *     is unchanged for it);
 *   - C24: a static expression needs no input and is not refused.
 */
import {
  GroundingExecutor,
  ServiceRegistry,
  findMissingInput,
  findMissingInputError,
  rangeDeclaresReferences,
} from "../../../src/services/GroundingExecutor";
import { GroundingType } from "../../../src/domain/constants/GroundingType";
import { GroundingDefinition } from "../../../src/domain/models/CommandDefinition";
import * as yaml from "js-yaml";

function createMockReader(content: string) {
  return {
    readFile: jest.fn().mockResolvedValue(content),
    fileExists: jest.fn().mockResolvedValue(true),
    getMarkdownFiles: jest.fn().mockResolvedValue([]),
  };
}

function createMockWriter() {
  return {
    createFile: jest.fn().mockResolvedValue(""),
    updateFile: jest.fn().mockResolvedValue(undefined),
    writeFile: jest.fn().mockResolvedValue(undefined),
    deleteFile: jest.fn().mockResolvedValue(undefined),
    renameFile: jest.fn().mockResolvedValue(undefined),
  };
}

const IRI = "https://exocortex.my/assets/test-asset-4603";
const PATH = "/vault/test-asset.md";
const TASK = "1b20a8f0-d745-4e93-91db-4531b3df120e";
const PROJECT = "7db5eeff-718a-49b0-8d2b-39b084a356e3";
const OTHER = "8619c4fc-64f1-4869-b17e-e34186cacca9";
const IC = "exo__Instance_class";

/** What the store-backed resolver hands back for a class range (the common case). */
const CLASS_RANGE = "https://exocortex.my/ontology/exo#Class";

/** The TBox as the executor sees it: a class-ranged property and a string one. */
const RANGES: Record<string, readonly string[]> = {
  [IC]: [CLASS_RANGE],
  aliases: ["xsd:string"],
};

function makeExecutor(
  content: string,
  ranges?: Record<string, readonly string[]>,
) {
  const reader = createMockReader(content);
  const writer = createMockWriter();
  const declaredRanges =
    ranges === undefined
      ? undefined
      : jest.fn(
          async (): Promise<ReadonlyMap<string, readonly string[]>> =>
            new Map(Object.entries(ranges)),
        );
  const executor = new GroundingExecutor(
    reader,
    writer,
    new ServiceRegistry(),
    undefined,
    declaredRanges === undefined ? undefined : { declaredRanges },
  );
  return { executor, reader, writer, declaredRanges };
}

/** The file as it sits on disk after the step: what was written, else the input. */
function textOnDisk(
  writer: ReturnType<typeof createMockWriter>,
  input: string,
): string {
  return writer.updateFile.mock.calls.length > 0
    ? (writer.updateFile.mock.calls[0][1] as string)
    : input;
}

function listOnDisk(
  writer: ReturnType<typeof createMockWriter>,
  input: string,
  property: string,
): unknown {
  const fm = /^---\n([\s\S]*?)\n---/.exec(textOnDisk(writer, input));
  return (yaml.load(fm?.[1] ?? "") as Record<string, unknown>)[property];
}

const asset = (property: string, items: string[]): string =>
  `---\n${property}:\n${items.map((i) => `  - "${i}"`).join("\n")}\n---\nBody`;

/** The shipped `append-instance-class` grounding: the value is the NAMED input. */
const append = (
  property: string = IC,
  expression: string = "$input.class",
): GroundingDefinition =>
  ({
    id: "gnd-append",
    label: "Append",
    type: GroundingType.PROPERTY_APPEND,
    targetProperty: property,
    appendExpression: expression,
  }) as unknown as GroundingDefinition;

/** The shipped `replace-instance-class` grounding. */
const replace = (property: string = IC): GroundingDefinition =>
  ({
    id: "gnd-replace",
    label: "Replace",
    type: GroundingType.PROPERTY_REPLACE,
    targetProperty: property,
    replaceFromExpression: "$input.from",
    replaceToExpression: "$input.to",
  }) as unknown as GroundingDefinition;

describe("rangeDeclaresReferences — does a declared range mean 'values are references'? (issue #4603)", () => {
  it("C1a a range given as an IRI names a class — symbolic, W3C or file IRI", () => {
    expect(rangeDeclaresReferences([CLASS_RANGE])).toBe(true);
    expect(
      rangeDeclaresReferences(["http://www.w3.org/2004/02/skos/core#Concept"]),
    ).toBe(true);
    expect(
      rangeDeclaresReferences([`obsidian://vault/exoas-exo/exo/${OTHER}.md`]),
    ).toBe(true);
  });

  it("C1b a range given as one wikilink names a class", () => {
    expect(rangeDeclaresReferences([`[[${OTHER}]]`])).toBe(true);
  });

  it("C1c a range given as a `<prefix>__<Name>` label names a class", () => {
    expect(rangeDeclaresReferences(["exo__Class"])).toBe(true);
    // A class of a W3C namespace too — only its literal datatypes are not (C2g).
    expect(rangeDeclaresReferences(["rdfs__Class"])).toBe(true);
    expect(rangeDeclaresReferences(["owl__Thing"])).toBe(true);
  });

  it("C2a an XSD datatype is not a class, in either spelling", () => {
    expect(rangeDeclaresReferences(["xsd:string"])).toBe(false);
    expect(
      rangeDeclaresReferences(["http://www.w3.org/2001/XMLSchema#string"]),
    ).toBe(false);
  });

  it("C2b literal datatypes outside the XSD namespace are not classes of assets, in either spelling", () => {
    for (const literalClass of [
      "rdfs:Literal",
      "http://www.w3.org/2000/01/rdf-schema#Literal",
      "rdf:langString",
      "http://www.w3.org/1999/02/22-rdf-syntax-ns#langString",
      "http://www.w3.org/1999/02/22-rdf-syntax-ns#HTML",
      "http://www.w3.org/1999/02/22-rdf-syntax-ns#XMLLiteral",
      "http://www.w3.org/1999/02/22-rdf-syntax-ns#JSON",
      "http://www.w3.org/1999/02/22-rdf-syntax-ns#PlainLiteral",
      "http://www.w3.org/2002/07/owl#real",
      "http://www.w3.org/2002/07/owl#rational",
    ]) {
      expect(rangeDeclaresReferences([literalClass])).toBe(false);
    }
  });

  it("C2f an XSD datatype spelled as a label is not a class", () => {
    expect(rangeDeclaresReferences(["xsd__string"])).toBe(false);
    expect(rangeDeclaresReferences(["xsd__dateTime"])).toBe(false);
  });

  it("C2g a literal datatype outside the XSD namespace spelled as a label is not a class of assets", () => {
    for (const literalClass of [
      "rdfs__Literal",
      "rdf__langString",
      "rdf__HTML",
      "owl__real",
    ]) {
      expect(rangeDeclaresReferences([literalClass])).toBe(false);
    }
  });

  it("C2c a range in no recognised form (a plain word, blank) is not taken for a class", () => {
    expect(rangeDeclaresReferences(["URL"])).toBe(false);
    expect(rangeDeclaresReferences(["   "])).toBe(false);
  });

  it("C2d a mixed range is not a reference range; two classes are", () => {
    expect(rangeDeclaresReferences([CLASS_RANGE, "xsd:string"])).toBe(false);
    expect(rangeDeclaresReferences([CLASS_RANGE, "exo__Class"])).toBe(true);
  });

  it("C2e no range and an empty range decide nothing", () => {
    expect(rangeDeclaresReferences(undefined)).toBe(false);
    expect(rangeDeclaresReferences([])).toBe(false);
  });
});

describe("property_append — a bare uid for a class-ranged property is the link it stands for (issue #4603)", () => {
  it("C3 the issue's call: a bare class uid is written as `[[uid]]`, like its neighbours", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(append(), IRI, PATH, { class: OTHER });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([
      `[[${TASK}]]`,
      `[[${OTHER}]]`,
    ]);
    expect(textOnDisk(writer, input)).toContain(`  - "[[${OTHER}]]"\n`);
  });

  it("C4 a value that already is a link is written exactly as passed", async () => {
    for (const passed of [`[[${OTHER}]]`, `[[${OTHER}|exo__Class]]`]) {
      const input = asset(IC, [`[[${TASK}]]`]);
      const { executor, writer } = makeExecutor(input, RANGES);

      const r = await executor.execute(append(), IRI, PATH, { class: passed });

      expect(r).toEqual({ success: true });
      expect(listOnDisk(writer, input, IC)).toEqual([`[[${TASK}]]`, passed]);
    }
  });

  it("C5 a bare uid whose link is already on disk is not written a second time", async () => {
    for (const stored of [`[[${OTHER}]]`, `[[${OTHER}|exo__Class]]`]) {
      const input = asset(IC, [`[[${TASK}]]`, stored]);
      const { executor, writer } = makeExecutor(input, RANGES);

      const r = await executor.execute(append(), IRI, PATH, { class: OTHER });

      expect(r).toEqual({ success: true });
      expect(listOnDisk(writer, input, IC)).toEqual([`[[${TASK}]]`, stored]);
    }
  });

  it("C6 only a canonical uid is rewritten — a label for the same property stays a label", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(append(), IRI, PATH, {
      class: "ems__Project",
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([
      `[[${TASK}]]`,
      "ems__Project",
    ]);
  });

  it("C7 a datatype-ranged property keeps a bare uid bare", async () => {
    const input = asset("aliases", ["First"]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(append("aliases"), IRI, PATH, {
      class: OTHER,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, "aliases")).toEqual(["First", OTHER]);
  });

  it("C8 a property with no declared range keeps a bare uid bare", async () => {
    const input = asset("ems__Effort_tags", ["First"]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(append("ems__Effort_tags"), IRI, PATH, {
      class: OTHER,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, "ems__Effort_tags")).toEqual([
      "First",
      OTHER,
    ]);
  });

  it("C9 an executor built without the declared-range port writes a bare uid as before", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input);

    const r = await executor.execute(append(), IRI, PATH, { class: OTHER });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([`[[${TASK}]]`, OTHER]);
  });

  it("C10 the declared range is looked up only for a bare uid — an ordinary append costs no lookup", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, declaredRanges } = makeExecutor(input, RANGES);

    await executor.execute(append(), IRI, PATH, { class: `[[${OTHER}]]` });

    expect(declaredRanges).not.toHaveBeenCalled();
  });

  it("C32 an upper-case uid is the same asset — written as the lower-case link, and not twice", async () => {
    const fresh = asset(IC, [`[[${TASK}]]`]);
    const first = makeExecutor(fresh, RANGES);
    const written = await first.executor.execute(append(), IRI, PATH, {
      class: OTHER.toUpperCase(),
    });
    expect(written).toEqual({ success: true });
    expect(listOnDisk(first.writer, fresh, IC)).toEqual([
      `[[${TASK}]]`,
      `[[${OTHER}]]`,
    ]);

    const stored = asset(IC, [`[[${TASK}]]`, `[[${OTHER}]]`]);
    const second = makeExecutor(stored, RANGES);
    const again = await second.executor.execute(append(), IRI, PATH, {
      class: OTHER.toUpperCase(),
    });
    expect(again).toEqual({ success: true });
    expect(listOnDisk(second.writer, stored, IC)).toEqual([
      `[[${TASK}]]`,
      `[[${OTHER}]]`,
    ]);
  });
});

describe("property_replace — the same reading of a bare uid, for `to` and for `from` (issue #4603)", () => {
  it("C11 `to` given as a bare uid is written as `[[uid]]`", async () => {
    const input = asset(IC, [`[[${TASK}]]`, `[[${OTHER}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: `[[${TASK}]]`,
      to: PROJECT,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([
      `[[${PROJECT}]]`,
      `[[${OTHER}]]`,
    ]);
  });

  it("C12 `from` given as a bare uid names the stored link, with or without an alias", async () => {
    for (const stored of [`[[${TASK}]]`, `[[${TASK}|ems__Task]]`]) {
      const input = asset(IC, [stored, `[[${OTHER}]]`]);
      const { executor, writer } = makeExecutor(input, RANGES);

      const r = await executor.execute(replace(), IRI, PATH, {
        from: TASK,
        to: PROJECT,
      });

      expect(r).toEqual({ success: true });
      expect(listOnDisk(writer, input, IC)).toEqual([
        `[[${PROJECT}]]`,
        `[[${OTHER}]]`,
      ]);
    }
  });

  it("C13 repair: a stored bare uid becomes the link when `from` and `to` are that same uid", async () => {
    const input = asset(IC, [`[[${OTHER}]]`, TASK]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: TASK,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([
      `[[${OTHER}]]`,
      `[[${TASK}]]`,
    ]);
  });

  it("C14 with a bare uid AND its link both stored, a bare `from` replaces the BARE item", async () => {
    const input = asset(IC, [TASK, `[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: `[[${OTHER}]]`,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([
      `[[${OTHER}]]`,
      `[[${TASK}]]`,
    ]);
  });

  it("C15 the link is already stored and both inputs are its bare uid — refused as nothing to replace", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: TASK,
    });

    expect(r.success).toBe(false);
    expect(r.error).toContain("already equals replaceToExpression");
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C16 an executor built without the declared-range port replaces exactly as before", async () => {
    const written = asset(IC, [`[[${TASK}]]`]);
    const first = makeExecutor(written);
    const ok = await first.executor.execute(replace(), IRI, PATH, {
      from: `[[${TASK}]]`,
      to: PROJECT,
    });
    expect(ok).toEqual({ success: true });
    expect(listOnDisk(first.writer, written, IC)).toEqual([PROJECT]);

    const second = makeExecutor(written);
    const refused = await second.executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: PROJECT,
    });
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("is not a value of");
    expect(second.writer.updateFile).not.toHaveBeenCalled();
  });

  it("C17 a datatype-ranged property keeps a bare uid `to` bare", async () => {
    const input = asset("aliases", ["First", "Second"]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace("aliases"), IRI, PATH, {
      from: "First",
      to: OTHER,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, "aliases")).toEqual([OTHER, "Second"]);
  });

  it("C30 a bare `to` whose link already stands in another item drops `from` instead of writing a duplicate", async () => {
    const input = asset(IC, [`[[${TASK}]]`, `[[${OTHER}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: `[[${TASK}]]`,
      to: OTHER,
    });

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([`[[${OTHER}]]`]);
  });

  it("C31a a bare `from` and the same bare `to`, the link stored in another form — refused, the stored form has to be named", async () => {
    const input = asset(IC, [`[[${TASK}|ems__Task]]`, `[[${OTHER}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: TASK,
    });

    expect(r.success).toBe(false);
    expect(r.error).toContain("is another form of that link");
    expect(r.error).toContain("pass it as replaceFromExpression");
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C31b the same with `to` given as the plain link", async () => {
    const input = asset(IC, [`[[${TASK}|ems__Task]]`, `[[${OTHER}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: `[[${TASK}]]`,
    });

    expect(r.success).toBe(false);
    expect(r.error).toContain("is another form of that link");
    expect(r.error).toContain("pass it as replaceFromExpression");
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C35 the same with BOTH forms of the link stored — refused, and the wording does not claim the plain link is absent", async () => {
    const input = asset(IC, [`[[${TASK}|ems__Task]]`, `[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: TASK,
    });

    expect(r.success).toBe(false);
    expect(r.error).toContain(`"[[${TASK}|ems__Task]]"`);
    expect(r.error).toContain("is another form of that link");
    expect(r.error).not.toContain("only by link target");
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C33 the declared range is looked up once per step, though `from` and `to` both ask", async () => {
    // The stored item is the BARE uid, found by the exact lookup: the step
    // succeeds whether or not a bare uid is read as a link, so this axis turns
    // on the number of lookups alone.
    const input = asset(IC, [TASK, `[[${OTHER}]]`]);
    const { executor, declaredRanges } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: TASK,
      to: PROJECT,
    });

    expect(r).toEqual({ success: true });
    expect(declaredRanges).toHaveBeenCalledTimes(1);
  });
});

describe("property_append / property_replace — an input the expression names but the caller did not supply (ems__Bug 3abb3977)", () => {
  it("C18 append called with the wrong key is refused, names the key, and touches nothing", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, reader, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(append(), IRI, PATH, { value: OTHER });

    expect(r.success).toBe(false);
    expect(r.error).toContain(`--input '{"class":...}' required`);
    expect(reader.readFile).not.toHaveBeenCalled();
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C19 the append refusal is worded for its own step type", async () => {
    const { executor } = makeExecutor(asset(IC, [`[[${TASK}]]`]), RANGES);

    const r = await executor.execute(append(), IRI, PATH, { value: OTHER });

    expect(r.error).toMatch(
      /^property_append: value template references an input that was not provided/,
    );
  });

  it("C20 append with the anonymous `$value` and no value at all is refused the same way", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(append(IC, "$value"), IRI, PATH, {});

    expect(r.success).toBe(false);
    expect(r.error).toContain(`--input '{"value":...}' required`);
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C21 replace without its `from` input is refused, names the key, and touches nothing", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, reader, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, { to: PROJECT });

    expect(r.success).toBe(false);
    expect(r.error).toContain(`--input '{"from":...}' required`);
    expect(reader.readFile).not.toHaveBeenCalled();
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C22 replace without its `to` input is refused, names the key, and touches nothing", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, reader, writer } = makeExecutor(input, RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: `[[${TASK}]]`,
    });

    expect(r.success).toBe(false);
    expect(r.error).toContain(`--input '{"to":...}' required`);
    expect(reader.readFile).not.toHaveBeenCalled();
    expect(writer.updateFile).not.toHaveBeenCalled();
  });

  it("C23 the replace refusal is worded for its own step type", async () => {
    const { executor } = makeExecutor(asset(IC, [`[[${TASK}]]`]), RANGES);

    const r = await executor.execute(replace(), IRI, PATH, {
      from: `[[${TASK}]]`,
    });

    expect(r.error).toMatch(
      /^property_replace: value template references an input that was not provided/,
    );
  });

  it("C24 a static expression needs no input and is not refused", async () => {
    const input = asset(IC, [`[[${TASK}]]`]);
    const { executor, writer } = makeExecutor(input);

    const r = await executor.execute(
      append(IC, `"[[${OTHER}]]"`),
      IRI,
      PATH,
      undefined,
    );

    expect(r).toEqual({ success: true });
    expect(listOnDisk(writer, input, IC)).toEqual([
      `[[${TASK}]]`,
      `[[${OTHER}]]`,
    ]);
  });
});

describe("findMissingInput / findMissingInputError — the pre-flight reaches the executor's verdict (ems__Bug 3abb3977)", () => {
  it("C25 an append grounding called with the wrong key is reported, naming the key", () => {
    expect(findMissingInput(append(), { value: OTHER })).toBe(
      `--input '{"class":...}'`,
    );
    expect(findMissingInput(append(), { class: OTHER })).toBeNull();
  });

  it("C26 a replace grounding is reported for either of its two inputs", () => {
    expect(findMissingInput(replace(), { to: PROJECT })).toBe(
      `--input '{"from":...}'`,
    );
    expect(findMissingInput(replace(), { from: TASK })).toBe(
      `--input '{"to":...}'`,
    );
    expect(findMissingInput(replace(), { from: TASK, to: PROJECT })).toBeNull();
  });

  it("C27 the worded verdict names the step type that is missing its input", () => {
    expect(findMissingInputError(append(), { value: OTHER })).toMatch(
      /^property_append: value template references an input that was not provided \(--input '\{"class":\.\.\.\}' required\)$/,
    );
    expect(findMissingInputError(replace(), { from: TASK })).toMatch(
      /^property_replace: value template references an input that was not provided \(--input '\{"to":\.\.\.\}' required\)$/,
    );
    expect(findMissingInputError(append(), { class: OTHER })).toBeNull();
  });

  it("C28 a composite is reported for an append step inside it", () => {
    const composite = {
      id: "gnd-composite",
      label: "Composite",
      type: GroundingType.COMPOSITE,
      steps: [
        {
          id: "gnd-set",
          label: "Set",
          type: GroundingType.PROPERTY_SET,
          targetProperty: "exo__Asset_label",
          targetValueLiteral: "Static",
        },
        append(),
      ],
    } as unknown as GroundingDefinition;

    expect(findMissingInput(composite, { value: OTHER })).toBe(
      `--input '{"class":...}'`,
    );
  });

  it("C29 an `appendExpression` merely CARRIED by another step type is not a reason to refuse", () => {
    const serviceCall = {
      id: "gnd-service",
      label: "Service",
      type: GroundingType.SERVICE_CALL,
      appendExpression: "$input.class",
    } as unknown as GroundingDefinition;

    expect(findMissingInput(serviceCall, {})).toBeNull();
  });

  it("C34 a replace mixing the anonymous and a named input is refused for the SAME key by the pre-flight and by the step", async () => {
    const mixed = {
      id: "gnd-replace-mixed",
      label: "Replace",
      type: GroundingType.PROPERTY_REPLACE,
      targetProperty: IC,
      replaceFromExpression: "$value",
      replaceToExpression: "$input.to",
    } as unknown as GroundingDefinition;
    const { executor } = makeExecutor(asset(IC, [`[[${TASK}]]`]), RANGES);

    const stepRefusal = await executor.execute(mixed, IRI, PATH, {});
    const preflightRefusal = findMissingInputError(mixed, {});

    expect(stepRefusal.success).toBe(false);
    expect(preflightRefusal).not.toBeNull();
    expect(preflightRefusal).toBe(stepRefusal.error);
  });
});
