/**
 * ems__Bug ffa387eb — `create --validate` over vault-exodev (≈76 600 subjects,
 * 1.35 M triples) ran out of the default 4 GB heap (rc=134 after ~100 s,
 * CLI 17.32.2). The vault load is not the culprit; the shapes run was: it
 * indexed EVERY vault triple into an `InMemoryTripleStore` (+1.69 GB) only so
 * `ShapeLoader` could read the TBox, and copied every triple again into the
 * algebra form to judge every subject — for the verdict of one candidate.
 *
 * These axes run the REAL `CandidateShaclValidator` (real FS adapter, real
 * converter, real shapes pipeline) against a GENERATED vault of two sizes and
 * pin what the fix guarantees:
 *
 *  - C1 the shapes graph the run indexes does not grow with the vault;
 *  - C2 the triples handed to the validator do not grow with the vault;
 *  - C3 (canary) the vault really did grow — else C1/C2 are vacuous;
 *  - C4 a datatype violation on the CANDIDATE is still refused;
 *  - C5 an `sh:class` check of a candidate's reference to a typed asset still
 *    distinguishes the wrong class (violation) from the right one (pass) —
 *    the class of a NON-focus asset must still be found;
 *  - C6 `focusedTriples` keeps the type triple of a value reached only through
 *    the uid twin of a directory-less synth IRI.
 *
 * Revert-verify: `create-validate-scope-ffa387eb.*.spec.json` (mutant-driver).
 * A mutant that judges / indexes the whole graph again reddens C1 or C2.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { DomainIRI, DomainLiteral, DomainTriple } from "@kitelev/exocortex-core";

const { CandidateShaclValidator } = await import(
  "../../src/services/CandidateShaclValidator.js"
);
const { focusedTriples } = await import("../../src/commands/validate-schema.js");

const TASK_CLASS_UID = "1b20a8f0-d745-4e93-91db-4531b3df120e";
const PERSON_CLASS_UID = "a1a1a1a1-0000-4000-8000-a1a1a1a1a1a1";
const COUNT_PROP_UID = "b2b2b2b2-0000-4000-8000-b2b2b2b2b2b2";
const OWNER_PROP_UID = "c3c3c3c3-0000-4000-8000-c3c3c3c3c3c3";
const PROPERTY_METACLASS_UID = "38277bfa-d7f9-4a75-b856-b23276ab0db3";
const OBJECT_PROPERTY_METACLASS_UID = "d4d4d4d4-0000-4000-8000-d4d4d4d4d4d4";
const CLASS_METACLASS_UID = "8619c4fc-64f1-4869-b17e-e34186cacca9";
const CANDIDATE_UID = "e5e5e5e5-0000-4000-8000-e5e5e5e5e5e5";
const CANDIDATE_REL = `assetspaces/kitelev/exoas-my/my/${CANDIDATE_UID}.md`;

const uidOf = (prefix: string, i: number): string =>
  `${prefix}${String(i).padStart(4, "0")}-0000-4000-8000-000000000000`;

function md(frontmatter: Record<string, string>): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(frontmatter)) lines.push(`${k}: ${v}`);
  lines.push("---", "", "Body text.", "");
  return lines.join("\n");
}

/**
 * The fixture generator: a fixed TBox (two classes, a datatype and an object
 * property with real domain/range) plus `n` ordinary tasks and `n` persons,
 * every one with a HUMAN label, a type and values — the shape of real ABox.
 * One pre-existing task already violates the datatype shape.
 */
function generateVault(n: number): string {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), `cli-ffa387eb-${n}-`));
  const tbox = path.join(vault, "assetspaces/kitelev/exoas-exo/exo");
  const data = path.join(vault, "assetspaces/kitelev/exoas-my/my");
  fs.mkdirSync(tbox, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const w = (dir: string, uid: string, fm: Record<string, string>) =>
    fs.writeFileSync(path.join(dir, `${uid}.md`), md({ exo__Asset_uid: uid, ...fm }));

  w(tbox, TASK_CLASS_UID, {
    exo__Instance_class: `"[[${CLASS_METACLASS_UID}|exo__Class]]"`,
    exo__Asset_label: "ems__Task",
  });
  w(tbox, PERSON_CLASS_UID, {
    exo__Instance_class: `"[[${CLASS_METACLASS_UID}|exo__Class]]"`,
    exo__Asset_label: "ems__Person",
  });
  w(tbox, COUNT_PROP_UID, {
    exo__Instance_class: `"[[${PROPERTY_METACLASS_UID}|exo__Property]]"`,
    exo__Asset_label: "ems__Task_count",
    exo__Property_domain: `"[[${TASK_CLASS_UID}]]"`,
    exo__Property_range: "http://www.w3.org/2001/XMLSchema#integer",
    exo__Property_severity: "sh:Violation",
  });
  w(tbox, OWNER_PROP_UID, {
    exo__Instance_class: `"[[${OBJECT_PROPERTY_METACLASS_UID}|exo__ObjectProperty]]"`,
    exo__Asset_label: "ems__Task_owner",
    exo__Property_domain: `"[[${TASK_CLASS_UID}]]"`,
    exo__Property_range: `"[[${PERSON_CLASS_UID}]]"`,
    exo__Property_severity: "sh:Violation",
  });
  w(tbox, OBJECT_PROPERTY_METACLASS_UID, {
    exo__Instance_class: `"[[${CLASS_METACLASS_UID}|exo__Class]]"`,
    exo__Asset_label: "exo__ObjectProperty",
  });

  for (let i = 0; i < n; i++) {
    w(data, uidOf("9a", i), {
      exo__Instance_class: `"[[${PERSON_CLASS_UID}]]"`,
      exo__Asset_label: `"Человек номер ${i}"`,
    });
    w(data, uidOf("9b", i), {
      exo__Instance_class: `"[[${TASK_CLASS_UID}]]"`,
      exo__Asset_label: `"Купить молоко ${i}"`,
      ems__Task_count: i === 0 ? '"already-bad"' : String(i),
      ems__Task_owner: `"[[${uidOf("9a", i)}]]"`,
    });
  }
  return vault;
}

function candidate(extra: Record<string, string>): string {
  return md({
    exo__Asset_uid: CANDIDATE_UID,
    exo__Instance_class: `"[[${TASK_CLASS_UID}]]"`,
    exo__Asset_label: '"Новая задача"',
    ...extra,
  });
}

describe("ems__Bug ffa387eb — candidate-scoped shapes run on a generated vault", () => {
  const SMALL = 20;
  const LARGE = 400;
  let small: string;
  let large: string;

  beforeAll(() => {
    small = generateVault(SMALL);
    large = generateVault(LARGE);
  });
  afterAll(() => {
    fs.rmSync(small, { recursive: true, force: true });
    fs.rmSync(large, { recursive: true, force: true });
  });

  const conformant = candidate({
    ems__Task_count: "3",
    ems__Task_owner: `"[[${uidOf("9a", 1)}]]"`,
  });

  async function run(vault: string, content: string) {
    return new CandidateShaclValidator(vault).validateCandidate(CANDIDATE_REL, content);
  }

  it("C3 canary: the vault really grows between the two sizes", async () => {
    const [s, l] = [await run(small, conformant), await run(large, conformant)];
    expect(s.scope).toBeDefined();
    expect(l.scope!.inputTriples).toBeGreaterThan(s.scope!.inputTriples * 5);
  });

  it("C1 the shapes graph indexed by the run does not grow with the vault", async () => {
    const [s, l] = [await run(small, conformant), await run(large, conformant)];
    expect(s.scope!.shapeGraphTriples).toBeGreaterThan(0);
    expect(l.scope!.shapeGraphTriples).toBe(s.scope!.shapeGraphTriples);
  });

  it("C2 the triples handed to the validator do not grow with the vault", async () => {
    const [s, l] = [await run(small, conformant), await run(large, conformant)];
    expect(s.scope!.validatedTriples).toBeGreaterThan(0);
    expect(l.scope!.validatedTriples).toBe(s.scope!.validatedTriples);
  });

  it("C4 a datatype violation on the candidate is still refused (and the vault's own is not reported)", async () => {
    const res = await run(large, candidate({ ems__Task_count: "not-a-number" }));
    expect(res.violations.map((v) => `${v.propertyPath}:${v.constraint}`)).toEqual([
      "ems__Task_count:datatype",
    ]);
    // the conformant candidate passes although task 0 in the vault violates
    const ok = await run(large, conformant);
    expect(ok.violations).toEqual([]);
    expect(ok.warnings).toEqual([]);
  });

  it("C5 an sh:class check still resolves a NON-focus asset's class: wrong class refused, right class passes", async () => {
    const wrong = await run(
      large,
      candidate({ ems__Task_count: "3", ems__Task_owner: `"[[${uidOf("9b", 7)}]]"` }),
    );
    expect(wrong.violations.map((v) => `${v.propertyPath}:${v.constraint}`)).toEqual([
      "ems__Task_owner:class",
    ]);
    const right = await run(large, conformant);
    expect(right.violations).toEqual([]);
    expect(right.warnings).toEqual([]); // resolved, not an unresolvable-ref warning
  });

  it("C6 focusedTriples keeps a type triple reached only through the uid twin of a synth IRI", () => {
    const TYPE = "https://exocortex.my/ontology/exo#Instance_class";
    const focus = "obsidian://vault/new/f0f0f0f0-0000-4000-8000-f0f0f0f0f0f0.md";
    const target = "obsidian://vault/people/a0a0a0a0-0000-4000-8000-a0a0a0a0a0a0.md";
    const synth = "obsidian://vault/a0a0a0a0-0000-4000-8000-a0a0a0a0a0a0.md";
    const unrelated = "obsidian://vault/people/b0b0b0b0-0000-4000-8000-b0b0b0b0b0b0.md";
    const t = (s: string, p: string, o: string) =>
      new DomainTriple(new DomainIRI(s), new DomainIRI(p), new DomainIRI(o));
    const triples = [
      t(target, TYPE, "https://exocortex.my/ontology/ems#Person"),
      t(unrelated, TYPE, "https://exocortex.my/ontology/ems#Person"),
      t(focus, TYPE, "https://exocortex.my/ontology/ems#Task"),
      t(focus, "https://exocortex.my/ontology/ems#Task_owner", synth),
      new DomainTriple(
        new DomainIRI(unrelated),
        new DomainIRI("https://exocortex.my/ontology/exo#Asset_label"),
        new DomainLiteral("x"),
      ),
    ];
    const kept = focusedTriples(triples, new Set([focus]), TYPE).map(
      (x: DomainTriple) => `${(x.subject as DomainIRI).value} ${(x.predicate as DomainIRI).value}`,
    );
    expect(kept).toEqual([
      `${target} ${TYPE}`,
      `${focus} ${TYPE}`,
      `${focus} https://exocortex.my/ontology/ems#Task_owner`,
    ]);
  });

  it("C7 focusedTriples keeps rdf:type of a referenced value, not only exo:Instance_class (review #4683, X3)", () => {
    const TYPE = "https://exocortex.my/ontology/exo#Instance_class";
    const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
    const focus = "obsidian://vault/new/f1f1f1f1-0000-4000-8000-f1f1f1f1f1f1.md";
    const target = "obsidian://vault/people/a1a1a1a1-0000-4000-8000-a1a1a1a1a1a1.md";
    const t = (s: string, p: string, o: string) =>
      new DomainTriple(new DomainIRI(s), new DomainIRI(p), new DomainIRI(o));
    const triples = [
      t(target, RDF_TYPE, "https://exocortex.my/ontology/ems#Person"),
      t(focus, "https://exocortex.my/ontology/ems#Task_owner", target),
    ];
    const kept = focusedTriples(triples, new Set([focus]), TYPE).map(
      (x: DomainTriple) => `${(x.subject as DomainIRI).value} ${(x.predicate as DomainIRI).value}`,
    );
    expect(kept).toEqual([
      `${target} ${RDF_TYPE}`,
      `${focus} https://exocortex.my/ontology/ems#Task_owner`,
    ]);
  });
});
