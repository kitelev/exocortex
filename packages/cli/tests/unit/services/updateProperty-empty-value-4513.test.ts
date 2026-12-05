import { describe, it, expect } from "@jest/globals";
import { FrontmatterService } from "@kitelev/exocortex-core";
import {
  createUpdatePropertyService,
  type IPathResolver,
} from "@kitelev/exocortex-services";

/**
 * Issue #4513 — `createUpdatePropertyService` (the `service_call` grounding
 * `updateProperty`) is the THIRD writer of a frontmatter key, and until this
 * suite it was the only one that still accepted an empty string: its guard
 * tested `value === undefined`, which rejects an ABSENT value and says nothing
 * about one that IS `""`. The two siblings already refuse — `cli set-property`
 * (`assertNonEmptyValue`, req 501cdf2c) and the `property_set` /
 * `property_append` groundings (#4429, PR #4511).
 *
 * ⛔ WHY THESE AXES LIVE IN `packages/cli` AND NOT NEXT TO THE SUBJECT.
 * No workflow ever runs jest for `packages/services`: `test-ci-batched.sh`
 * drives exactly three configs (obsidian-plugin, cli, core), and CI touches the
 * package only through `npm run build -w @kitelev/exocortex-services`. Axes
 * placed beside the subject would therefore sit outside every gate — green or
 * red, nothing would read them (`hook-matcher-vs-declared-surface`: the input
 * never reaches them). The suite itself is HEALTHY (57/57 on `474e9dd5`); it is
 * UNREACHABLE, not broken.
 *
 * `packages/cli/jest.config.js` has no allow-list (`testMatch:
 * tests/**\/*.test.ts`), `test-coverage-cli` runs it whole, and `test-coverage`
 * — a required check — fails if that job fails. Its `moduleNameMapper` resolves
 * `@kitelev/exocortex-services` to the package SOURCE, so these axes exercise
 * the real factory, not a built artefact.
 *
 * ⛤ V3/V5/V6 restate the pre-existing contract on purpose: the gated copy of it
 * has to live inside the gate.
 *
 * Mutants: `updateProperty-empty-value-4513.spec.json`.
 */

interface FsStub {
  writes: Array<{ path: string; content: string }>;
  adapter: never;
}

function makeFsStub(initial: Record<string, string>): FsStub {
  const files = new Map(Object.entries(initial));
  const writes: Array<{ path: string; content: string }> = [];
  const adapter = {
    async readFile(path: string): Promise<string> {
      const content = files.get(path);
      if (content === undefined) throw new Error(`not found: ${path}`);
      return content;
    },
    async updateFile(path: string, content: string): Promise<void> {
      if (!files.has(path)) throw new Error(`not found: ${path}`);
      files.set(path, content);
      writes.push({ path, content });
    },
  } as never;
  return { writes, adapter };
}

function pathResolver(returns: string): IPathResolver {
  return {
    async resolveTargetPath(): Promise<string> {
      return returns;
    },
  };
}

const TARGET = "tasks/x.md";
const FM = `---\nexo__Asset_label: Existing\nems__Effort_result: done\n---\nbody\n`;

function makeService(fs: FsStub) {
  return createUpdatePropertyService(
    fs.adapter,
    new FrontmatterService(),
    pathResolver(TARGET),
  );
}

describe("createUpdatePropertyService — empty-value refusal (#4513)", () => {
  it("V1 refuses an empty-string value and writes NOTHING", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "ems__Effort_result",
        value: "",
      }),
    ).rejects.toThrow();
    // Load-bearing half: the refusal must be TOTAL. A guard placed after the
    // write would still "throw" and pass a rejects-only assertion.
    expect(fs.writes).toHaveLength(0);
  });

  it("V2 names the property and the clearing path in the refusal", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "ems__Effort_result",
        value: "",
      }),
    ).rejects.toThrow(/ems__Effort_result[\s\S]*remove-property/);
  });

  it("V3 control — a non-empty value is still written", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await makeService(fs).execute("any-iri", {
      property: "ems__Effort_result",
      value: "shipped",
    });
    expect(fs.writes).toHaveLength(1);
    expect(fs.writes[0].content).toMatch(/ems__Effort_result: shipped/);
  });

  it("V4 control — a non-empty string is not refused even when it is only whitespace: the predicate does not trim", async () => {
    // ⛔ This axis pins the PREDICATE, not a use case. The 5 live
    // exo__DisplayNameSpec_separator carriers are QUOTED (`" "`, `" · "`), so
    // the usual "a trimming guard
    // would make them unwritable" argument does NOT apply here. Strict is still
    // right for a narrower reason: it refuses strictly less than a trimming
    // predicate and matches both sibling writers byte for byte.
    //
    // ⛤ AMENDED by #4520 (req 61e3441e), in the same change rather than left to
    // drift (retracted-claim-outranks-its-correction): this comment used to say
    // a raw `" "` is written with `quoteScalars=false` so js-yaml reads it back
    // as NULL, i.e. that "still written" was true byte-wise only. That was a
    // measurement of the PRE-#4520 factory. It now serialises a string value
    // first, so `" "` lands QUOTED and round-trips as one space — axis W4 of
    // `updateProperty-serialise-4520.test.ts` pins exactly that. The assertion
    // below is unchanged and still passes: it matches the KEY and the separator,
    // which both forms carry.
    const fs = makeFsStub({ [TARGET]: FM });
    await makeService(fs).execute("any-iri", {
      property: "exo__DisplayNameSpec_separator",
      value: " ",
    });
    expect(fs.writes).toHaveLength(1);
    expect(fs.writes[0].content).toMatch(/exo__DisplayNameSpec_separator: /);
  });

  it("V5 control — an ABSENT value is still refused by the pre-existing guard", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", { property: "ems__Effort_result" }),
    ).rejects.toThrow(/requires userInput\.value/);
    expect(fs.writes).toHaveLength(0);
  });

  it("V6 control — an absent property is still refused by the pre-existing guard", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", { value: "shipped" }),
    ).rejects.toThrow(/requires userInput\.property/);
    expect(fs.writes).toHaveLength(0);
  });

  // ems__Bug 230bd5d6 — the second writer of the shared predicate takes the same
  // second door: `serializeYamlScalar` passes a complete double-quoted scalar
  // through verbatim, so the value `""` would land as `prop: ""`.
  it('V7 refuses a pair of quotes (`""`) and writes NOTHING', async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "ems__Effort_result",
        value: '""',
      }),
    ).rejects.toThrow(/ems__Effort_result[\s\S]*quoted scalar that decodes to an empty string[\s\S]*remove-property/);
    expect(fs.writes).toHaveLength(0);
  });

  it('V8 control — a QUOTED space (`" "`) decodes to a space and is still written', async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await makeService(fs).execute("any-iri", {
      property: "exo__DisplayNameSpec_separator",
      value: '" "',
    });
    expect(fs.writes).toHaveLength(1);
    expect(fs.writes[0].content).toContain('exo__DisplayNameSpec_separator: " "');
  });

  // Review LOW-3: the boundary is the DECODED value, not the raw text. An
  // escaped line break inside double quotes folds to nothing, so `"\⏎"` decodes
  // to the empty string too (base wrote it, and the frontmatter then failed to
  // parse as a whole). A raw `=== '""'` predicate would let it through.
  it("V9 refuses a quoted scalar whose ESCAPED line break decodes to empty", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "ems__Effort_result",
        value: '"\\\n"',
      }),
    ).rejects.toThrow(/quoted scalar that decodes to an empty string/);
    expect(fs.writes).toHaveLength(0);
  });

  // ems__Bug 9519c786 — the shared predicate now judges every ITEM of a list.
  it("V10 @req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da refuses a list with an EMPTY item and writes NOTHING", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "concept__Movie_tags",
        value: ["a", ""],
      }),
    ).rejects.toThrow(/concept__Movie_tags[\s\S]*item 2 is empty/);
    expect(fs.writes).toHaveLength(0);
  });

  it("V11 @req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da control — a list of real items is still written", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await makeService(fs).execute("any-iri", {
      property: "concept__Movie_tags",
      value: ["a", "b"],
    });
    expect(fs.writes).toHaveLength(1);
  });

  // Review MEDIUM-2 (rounds 1–2): a list with a `null` or nested-array item is
  // a NON-SCALAR list and keeps the req 394389b1 (#4527) corruption wording,
  // which must not turn into "clearing". Numbers and booleans ARE scalars (V15).
  it("V12 @req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da control — a NULL item keeps the non-scalar (#4527) refusal", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "concept__Movie_tags",
        value: [null, "a"],
      }),
    ).rejects.toThrow(/non-scalar element/);
    expect(fs.writes).toHaveLength(0);
  });

  it("V13 @req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da control — a NESTED-ARRAY item keeps the non-scalar (#4527) refusal", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "concept__Movie_tags",
        value: [[""], "a"],
      }),
    ).rejects.toThrow(/non-scalar element/);
    expect(fs.writes).toHaveLength(0);
  });

  // Review round 2, LOW: a MIXED list (a non-scalar item AND an empty string)
  // keeps the #4527 non-scalar refusal, as in base — not the clearing wording.
  it("V14 @req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da control — a list with a NULL item and an EMPTY string keeps the non-scalar refusal", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "concept__Movie_tags",
        value: [null, ""],
      }),
    ).rejects.toThrow(/non-scalar element/);
    expect(fs.writes).toHaveLength(0);
  });

  // Review round 3, MEDIUM: numbers and booleans are SCALAR items, so a list
  // like `[1, ""]` is judged item by item and its empty string refused — the
  // `number` / `boolean` conjuncts of the scalar guard hold this (mutant Y9).
  it("V15 @req:5d2c7ede-b053-4dac-a667-7c4f5e4b22da refuses a list of a NUMBER and an EMPTY string and writes NOTHING", async () => {
    const fs = makeFsStub({ [TARGET]: FM });
    await expect(
      makeService(fs).execute("any-iri", {
        property: "concept__Movie_tags",
        value: [1, ""],
      }),
    ).rejects.toThrow(/concept__Movie_tags[\s\S]*item 2 is empty/);
    expect(fs.writes).toHaveLength(0);
  });
});
