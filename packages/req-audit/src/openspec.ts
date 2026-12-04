import { existsSync, mkdirSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { scanMarkdownAssets, type MarkdownAsset, type MarkdownScan } from "./assets.js";
import { corpusFromScan, REQ_ENUM_LABEL_BY_UID, type OutputFormat } from "./audit.js";

/**
 * `requirements-audit openspec` — compile the ACTIVE requirements of the graph
 * into an OpenSpec folder (RFC `5e1cd48e` §«Этап 1», founder decision
 * 02.12.2026, fork 1: a mode of this repo-internal tool, not a verb of the
 * product CLI).
 *
 * Output: `<out>/openspec/specs/<section path>/spec.md` — one file per
 * specification section (`req__SpecSection`), `## Purpose` from the section's
 * purpose text, one `### Requirement: <short name>` block per active
 * requirement with `**ID**: <uid>` (OpenSpec 2.2.0 reads `**Name**:` lines as
 * metadata, not requirement text) and the requirement's label as its text,
 * then one `#### Scenario:` per scenario parsed out of the requirement body's
 * gherkin blocks.
 *
 * REFUSAL INSTEAD OF SILENT LOSS. OpenSpec itself drops a scenario header with
 * no steps and everything below an unclosed code fence WITHOUT an error
 * (measured 02.12.2026). So every condition under which a requirement or a
 * scenario would not reach the folder intact is a named refusal here: the
 * build exits 1, lists ALL problems of the corpus in one run, and writes
 * nothing (req `6bee44a9-ee72-4fa1-a91c-4de425911913`; the build itself is
 * req `b58b31fd-aef8-49b4-96cc-e39c4ee27995`).
 *
 * Determinism: sections are emitted by folder path, requirements by uid,
 * scenarios in source order; no timestamps — two builds of one state are
 * byte-identical.
 */

/** `req__SpecSection` class UID (exoas-req TBox, T2 of project ee13a9c5). */
export const SPEC_SECTION_CLASS_UID = "94144cd9-83fe-41a6-a32f-e7cbdeb948ff";

const UUID_RE_SRC =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
/** `[[uid]]`, `[[uid|alias]]` or a bare uid — the uid of a reference value. */
const REF_UID_RE = new RegExp(`^\\s*(?:\\[\\[\\s*)?(${UUID_RE_SRC})\\s*(?:[|\\]]|$)`);
/** A section folder: kebab-case, one path segment (also keeps writes inside `--out`). */
const FOLDER_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type RefusalKind =
  | "unparseable-file"
  | "empty-corpus"
  | "duplicate-uid"
  | "no-section"
  | "unknown-section"
  | "no-short-name"
  | "name-collision"
  | "markup-text"
  | "no-scenario-block"
  | "unclosed-block"
  | "fence-in-block"
  | "no-scenario"
  | "empty-scenario"
  | "outline-without-examples"
  | "examples-malformed"
  | "background-after-scenario"
  | "gherkin-outside-block"
  | "empty-code-block"
  | "status-mismatch"
  | "section-no-folder"
  | "section-bad-folder"
  | "section-no-purpose"
  | "section-parent-unknown"
  | "section-cycle"
  | "section-folder-collision";

/** One reason the build refuses. `subject` is a requirement/section uid or a file path. */
export interface Refusal {
  kind: RefusalKind;
  subject: string;
  /** Corpus-relative file(s) the refusal is about. */
  path: string;
  message: string;
}

export type StepKeyword = "GIVEN" | "WHEN" | "THEN" | "AND" | "BUT";

export interface Step {
  keyword: StepKeyword;
  text: string;
}

export interface Scenario {
  name: string;
  steps: Step[];
}

/** A problem found while reading a requirement's gherkin (no uid yet). */
export interface GherkinProblem {
  kind: RefusalKind;
  message: string;
}

export interface ParsedGherkin {
  scenarios: Scenario[];
  problems: GherkinProblem[];
}

interface SectionRecord {
  uid: string;
  label: string;
  path: string;
  folder: string | null;
  purpose: string | null;
  /** Raw parent reference value (undefined = root section). */
  parentRaw: unknown;
}

export interface CompiledRequirement {
  uid: string;
  name: string;
  text: string;
  scenarios: Scenario[];
}

export interface CompiledSpec {
  /** Section folder path, e.g. `core/sync`. */
  folder: string;
  title: string;
  purpose: string;
  requirements: CompiledRequirement[];
}

export interface OpenSpecBuild {
  /** Active requirements in the corpus, counted by the audit's own classifier. */
  activeRequirements: number;
  specs: CompiledSpec[];
  refusals: Refusal[];
}

/* ------------------------------------------------------------------ */
/* small value helpers                                                 */
/* ------------------------------------------------------------------ */

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function asStrings(value: unknown): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return typeof value === "string" ? [value] : [];
}

/** A scalar string property, whitespace-normalized; null when absent/empty/not a string. */
function scalarText(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = oneLine(String(raw));
  return text.length > 0 ? text : null;
}

/** The uid a reference value points at (`[[uid]]`, `[[uid|alias]]`, bare uid), lower-cased. */
export function referenceUid(value: unknown): string | null {
  const raw = asStrings(value)[0];
  if (raw === undefined) return null;
  const m = REF_UID_RE.exec(raw);
  return m ? m[1].toLowerCase() : null;
}

function isSpecSection(metadata: Record<string, unknown>): boolean {
  return asStrings(metadata["exo__Instance_class"]).some((v) => {
    const lower = v.toLowerCase();
    return lower.includes(SPEC_SECTION_CLASS_UID) || /\breq__specsection\b(?!_)/.test(lower);
  });
}

function assetUid(asset: MarkdownAsset): string {
  const declared = asset.metadata["exo__Asset_uid"];
  return (typeof declared === "string" ? declared : asset.path.replace(/^.*\//, "").replace(/\.md$/, "")).toLowerCase();
}

/**
 * True when a one-line text, written as its own line, would be read by
 * OpenSpec as markup rather than text: an ATX heading, a code-fence opener, or
 * a `**Name**:` metadata line (all three are what the 2.2.0 parser keys on).
 */
export function readsAsMarkup(text: string): boolean {
  return /^#{1,6}(\s|$)/.test(text) || /^(`{3,}|~{3,})/.test(text) || /^\*\*[^*]+\*\*:/.test(text);
}

/** OpenSpec's own normalization of a requirement name (closing `#` run stripped). */
function openSpecName(name: string): string {
  return name.replace(/[ \t]+#+[ \t]*$/, "").trim();
}

/** Case- and whitespace-insensitive fold — OpenSpec's own "two spellings, one name" rule. */
function foldName(name: string): string {
  return openSpecName(name).toLowerCase().replace(/\s+/g, " ");
}

/* ------------------------------------------------------------------ */
/* gherkin                                                             */
/* ------------------------------------------------------------------ */

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const STEP_RE = /^(Given|When|Then|And|But)\b(.*)$/;
const STAR_STEP_RE = /^\*\s+(.*)$/;
// Gherkin keywords are case-sensitive: a wrapped step line that starts with
// «background:» or «example:» is text, not structure.
const FEATURE_RE = /^Feature\s*:(.*)$/;
const BACKGROUND_RE = /^Background\s*:/;
const OUTLINE_RE = /^Scenario (?:Outline|Template)\s*:(.*)$/;
const SCENARIO_RE = /^(?:Scenario|Example)\s*:(.*)$/;
const EXAMPLES_RE = /^(?:Examples|Scenarios)\s*:/;
const RULE_RE = /^Rule\s*:/;
/** A line that is gherkin structure or a scenario step, `And`/`But`/`*` included (case-sensitive keywords). */
const GHERKIN_LINE_RE =
  /^(?:(?:Feature|Background|Rule|Scenario|Scenario Outline|Scenario Template|Example|Examples)\s*:|(?:Given|When|Then|And|But)\s|\*\s)/;

/** Leading indentation in COLUMNS (CommonMark: a tab advances to the next multiple of 4). */
function indentCols(line: string): number {
  let c = 0;
  for (const ch of line) {
    if (ch === " ") c += 1;
    else if (ch === "\t") c += 4 - (c % 4);
    else break;
  }
  return c;
}

interface FenceOpen {
  indent: number;
  char: string;
  length: number;
  info: string;
}

/** A line that opens a fenced block (CommonMark: a backtick fence's info has no backtick). */
function fenceOpener(line: string): FenceOpen | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  if (m[2][0] === "`" && m[3].includes("`")) return null;
  return { indent: indentCols(line), char: m[2][0], length: m[2].length, info: m[3].trim() };
}

/**
 * A line that closes `open`: the same fence char, at least as long, indented at
 * most 3 columns past the opener (CommonMark). A deeper-indented fence — a
 * Gherkin DocString delimited by backticks — does NOT close the block; it is
 * an opener inside it, and that is refused (`fence-in-block`).
 */
function closesFence(line: string, open: FenceOpen): boolean {
  const m = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(line);
  return m !== null && indentCols(line) <= open.indent + 3 && m[2][0] === open.char && m[2].length >= open.length;
}

/**
 * The gherkin blocks of a markdown body, as line arrays. Any other fenced block
 * is skipped whole, so a `gherkin` word inside, say, a `markdown` example is
 * not a block.
 */
function gherkinBlocks(body: string): { blocks: string[][]; problems: GherkinProblem[] } {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[][] = [];
  const problems: GherkinProblem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = fenceOpener(lines[i]);
    if (!open) continue;
    // CommonMark: the language is the first word of the info string.
    const isGherkin = (open.info.split(/\s+/)[0] ?? "").toLowerCase() === "gherkin";
    const block: string[] = [];
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (closesFence(lines[j], open)) {
        closed = true;
        // A gherkin block written at one indent and «closed» deeper was cut
        // short by a bare nested fence (a payload); its tail lies after it.
        if (isGherkin && indentCols(lines[j]) > open.indent) {
          problems.push({
            kind: "fence-in-block",
            message: `the gherkin block opened on line ${i + 1} of the body is closed by an indented fence on line ${j + 1} — a nested block cut it short`,
          });
        }
        break;
      }
      if (isGherkin && fenceOpener(lines[j])) {
        problems.push({
          kind: "fence-in-block",
          message: `a line inside a gherkin block opens a code block (line ${j + 1} of the body: "${oneLine(lines[j]).slice(0, 80)}") — OpenSpec would hide everything after it`,
        });
      }
      block.push(lines[j]);
    }
    const kind = isGherkin ? "gherkin block" : `${open.info.length > 0 ? JSON.stringify(open.info) : "plain"} code block`;
    if (closed && block.every((l) => l.trim().length === 0)) {
      // An EMPTY block is what is left when a gherkin block was cut by a bare
      // fence and its DocString text landed in prose between the stray fences
      // (the live corpus has none: 0 of 344 blocks).
      problems.push({
        kind: "empty-code-block",
        message: `the ${isGherkin ? "gherkin" : "code"} block opened on line ${i + 1} of the body is empty — the trace of a block cut short by a bare fence`,
      });
    }
    if (!closed) {
      // Any unclosed fence hides the rest of the body — a later gherkin block too.
      problems.push({
        kind: "unclosed-block",
        message: `the ${kind} opened on line ${i + 1} of the body is never closed — everything after it is hidden`,
      });
    } else if (isGherkin) {
      blocks.push(block);
    } else {
      // A gherkin block swallowed by another block shows as its opener line;
      // the tail of a gherkin block cut short by a bare nested fence lands in
      // the NEXT block, which then has no language — so in an unlabelled block
      // any gherkin line counts. A LABELLED block (```text, ```markdown) may
      // quote prose that starts with «When …»; only a swallowed opener counts.
      const unlabelled = open.info.length === 0;
      const stray = block.findIndex((l) => {
        const inner = fenceOpener(l);
        if (inner !== null && (inner.info.split(/\s+/)[0] ?? "").toLowerCase() === "gherkin") return true;
        return unlabelled && GHERKIN_LINE_RE.test(l.trim());
      });
      if (stray !== -1) {
        problems.push({
          kind: "gherkin-outside-block",
          message: `the ${kind} opened on line ${i + 1} of the body holds a gherkin line ("${oneLine(block[stray]).slice(0, 80)}") — it would not reach the folder`,
        });
      }
    }
    i = j;
  }
  return { blocks, problems };
}

interface DraftScenario {
  name: string | null;
  outline: boolean;
  /** The Background in force when the scenario started (Gherkin: Background precedes scenarios). */
  background: Step[];
  steps: Step[];
  tables: { header: string[] | null; rows: string[][] }[];
}

interface BlockState {
  feature: string | null;
  /** The Feature's own Background — what a Rule starts from. */
  featureBackground: Step[];
  /** The Background in force: the Feature's, plus the current Rule's own. */
  background: Step[];
  inRule: boolean;
  /** Scenarios started since the last Feature or Rule line. */
  scenariosInScope: number;
  drafts: DraftScenario[];
  mode: "none" | "bg" | "sc" | "examples";
  current: DraftScenario | null;
  lastStep: Step | null;
}

function pushStep(st: BlockState, step: Step): void {
  if (st.mode === "bg") {
    st.background.push(step);
    if (!st.inRule) st.featureBackground.push(step);
  } else {
    const cur = st.current;
    // A block without scenario headers holds several scenarios in a row: a
    // GIVEN after a THEN starts the next one (RFC 5e1cd48e, «дано — когда — тогда»).
    const startsNewCycle =
      cur !== null && cur.name === null && step.keyword === "GIVEN" && cur.steps.some((x) => x.keyword === "THEN");
    if (cur === null || startsNewCycle) {
      const draft: DraftScenario = { name: null, outline: false, background: [...st.background], steps: [step], tables: [] };
      st.drafts.push(draft);
      st.scenariosInScope += 1;
      st.current = draft;
      st.mode = "sc";
    } else {
      cur.steps.push(step);
    }
  }
  st.lastStep = step;
}

/**
 * Cells of one Gherkin table row. A `|` preceded by a backslash belongs to the cell.
 * Exported for its tests only.
 *
 * The split used to be `inner.split(/(?<!\\)\|/)`. eslint-plugin-obsidianmd 0.6
 * (regex-lookbehind) refuses lookbehinds repo-wide and forbids disabling its rules
 * inline, so the same split is written as a scan: a `|` splits unless the character
 * right before it is `\` — exactly the lookbehind's condition.
 */
export function tableCells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "|" && inner[i - 1] !== "\\") {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts.map((c) => c.trim().replace(/\\\|/g, "|"));
}

function substitute(text: string, header: string[], row: string[]): string {
  let out = text;
  header.forEach((name, k) => {
    out = out.split(`<${name}>`).join(row[k] ?? "");
  });
  return out;
}

/** A scenario as one block yields it; `unnamed` ones are numbered per requirement. */
interface BlockScenario extends Scenario {
  unnamed: boolean;
}

/** Read one gherkin block into scenarios (Background applied, outlines expanded). */
function parseBlock(lines: string[]): { scenarios: BlockScenario[]; problems: GherkinProblem[] } {
  const problems: GherkinProblem[] = [];
  const st: BlockState = {
    feature: null,
    featureBackground: [],
    background: [],
    inRule: false,
    scenariosInScope: 0,
    drafts: [],
    mode: "none",
    current: null,
    lastStep: null,
  };
  const reset = (mode: BlockState["mode"]): void => {
    st.mode = mode;
    st.current = null;
    st.lastStep = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("@")) continue;
    let m: RegExpExecArray | null;
    if ((m = FEATURE_RE.exec(line))) {
      st.feature = oneLine(m[1]) || null;
      st.featureBackground = [];
      st.background = [];
      st.inRule = false;
      st.scenariosInScope = 0;
      reset("none");
      continue;
    }
    if (BACKGROUND_RE.test(line)) {
      if (st.scenariosInScope > 0) {
        // Its steps would reach no scenario of the scope — lost.
        problems.push({
          kind: "background-after-scenario",
          message: `a Background stands after a scenario of its ${st.inRule ? "Rule" : "Feature"} — its steps would reach no scenario`,
        });
      }
      reset("bg");
      continue;
    }
    if (RULE_RE.test(line)) {
      // A Rule starts from the Feature's Background; its own Background adds to it.
      st.inRule = true;
      st.background = [...st.featureBackground];
      st.scenariosInScope = 0;
      reset("none");
      continue;
    }
    const outline = OUTLINE_RE.exec(line);
    const plain = outline ? null : SCENARIO_RE.exec(line);
    if (outline || plain) {
      const draft: DraftScenario = {
        name: oneLine(((outline ?? plain) as RegExpExecArray)[1]),
        outline: outline !== null,
        background: [...st.background],
        steps: [],
        tables: [],
      };
      st.drafts.push(draft);
      st.scenariosInScope += 1;
      st.current = draft;
      st.mode = "sc";
      st.lastStep = null;
      continue;
    }
    if (EXAMPLES_RE.test(line)) {
      const cur = st.current;
      if (cur === null || !cur.outline) {
        problems.push({
          kind: "examples-malformed",
          message: `an Examples table stands outside a Scenario Outline ("${line.slice(0, 80)}")`,
        });
        reset("none");
      } else {
        cur.tables.push({ header: null, rows: [] });
        st.mode = "examples";
        st.lastStep = null;
      }
      continue;
    }
    if (st.mode === "examples" && st.current !== null) {
      const cur = st.current;
      if (!line.startsWith("|")) {
        problems.push({
          kind: "examples-malformed",
          message: `a line inside the Examples table of "${cur.name}" is not a table row ("${line.slice(0, 80)}")`,
        });
        continue;
      }
      const table = cur.tables[cur.tables.length - 1];
      const cells = tableCells(line);
      if (table.header === null) table.header = cells;
      else if (cells.length !== table.header.length)
        problems.push({
          kind: "examples-malformed",
          message: `an Examples row of "${cur.name}" has ${cells.length} cell(s), its header has ${table.header.length}`,
        });
      else table.rows.push(cells);
      continue;
    }
    if ((m = STEP_RE.exec(line))) {
      pushStep(st, { keyword: m[1].toUpperCase() as StepKeyword, text: oneLine(m[2].replace(/^[\s,:]+/, "")) });
      continue;
    }
    if ((m = STAR_STEP_RE.exec(line))) {
      pushStep(st, { keyword: "AND", text: oneLine(m[1]) });
      continue;
    }
    // A continuation of the last step (wrapped text, a data table, a doc
    // string). Before any step it is a description, which OpenSpec has no
    // place for — dropped by design (req b58b31fd, Non-goals).
    if (st.lastStep !== null) st.lastStep.text = oneLine(`${st.lastStep.text} ${line}`);
  }

  const scenarios: BlockScenario[] = [];
  for (const draft of st.drafts) {
    // An unnamed scenario is named after its Feature line; the number is set
    // per REQUIREMENT (parseRequirementBody), not per block.
    const unnamed = draft.name === null;
    const base = draft.name !== null && draft.name.length > 0 ? draft.name : (st.feature ?? "Scenario");
    if (draft.steps.length === 0) {
      problems.push({ kind: "empty-scenario", message: `scenario "${base}" has no steps — OpenSpec would drop it silently` });
      continue;
    }
    // Background steps go first, and only to a scenario with steps of its own.
    const steps = [...draft.background, ...draft.steps];
    if (!draft.outline) {
      scenarios.push({ name: base, steps, unnamed });
      continue;
    }
    const rows = draft.tables.flatMap((t) =>
      t.header === null ? [] : t.rows.map((row) => ({ header: t.header as string[], row })),
    );
    if (rows.length === 0) {
      problems.push({
        kind: "outline-without-examples",
        message: `scenario outline "${base}" has no Examples rows — it would expand into no scenario`,
      });
      continue;
    }
    rows.forEach(({ header, row }, k) => {
      scenarios.push({
        name: `${substitute(base, header, row)} — example ${k + 1}`,
        steps: steps.map((x) => ({ keyword: x.keyword, text: oneLine(substitute(x.text, header, row)) })),
        unnamed: false,
      });
    });
  }
  return { scenarios, problems };
}

/** Parse a requirement body: every gherkin block, in order, into scenarios. */
export function parseRequirementBody(body: string): ParsedGherkin {
  const { blocks, problems } = gherkinBlocks(body);
  if (blocks.length === 0 && problems.length === 0) {
    return { scenarios: [], problems: [{ kind: "no-scenario-block", message: "the body has no gherkin block" }] };
  }
  const raw: BlockScenario[] = [];
  for (const block of blocks) {
    const parsed = parseBlock(block);
    raw.push(...parsed.scenarios);
    problems.push(...parsed.problems);
  }
  if (raw.length === 0 && problems.length === 0) {
    problems.push({ kind: "no-scenario", message: "the gherkin blocks hold no scenario with steps" });
  }
  // Unnamed scenarios that share a name across the requirement's blocks are
  // numbered «— 1», «— 2», … in source order; a lone one keeps the bare name.
  const share = new Map<string, number>();
  for (const s of raw) if (s.unnamed) share.set(s.name, (share.get(s.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  const scenarios: Scenario[] = raw.map((s) => {
    if (!s.unnamed || (share.get(s.name) ?? 0) < 2) return { name: s.name, steps: s.steps };
    const k = (seen.get(s.name) ?? 0) + 1;
    seen.set(s.name, k);
    return { name: `${s.name} — ${k}`, steps: s.steps };
  });
  return { scenarios, problems };
}

/* ------------------------------------------------------------------ */
/* the build                                                           */
/* ------------------------------------------------------------------ */

function sectionFrom(asset: MarkdownAsset): SectionRecord {
  const md = asset.metadata;
  const folderRaw = md["req__SpecSection_folder"];
  return {
    uid: assetUid(asset),
    label: scalarText(md["exo__Asset_label"]) ?? assetUid(asset),
    path: asset.path,
    folder: typeof folderRaw === "string" ? folderRaw.trim() || null : null,
    purpose: scalarText(md["req__SpecSection_purpose"]),
    parentRaw: md["req__SpecSection_parent"],
  };
}

/**
 * Build the OpenSpec model from a scan (no IO). The requirement records come
 * from the audit's own classifier ({@link corpusFromScan}), so "active" means
 * exactly what `activeTotal` means in the audit report.
 */
export function buildOpenSpec(reqsPath: string, scan: MarkdownScan): OpenSpecBuild {
  const refusals: Refusal[] = [];
  const refuse = (r: Refusal): void => {
    refusals.push(r);
  };
  const corpus = corpusFromScan(reqsPath, scan);
  const assetByPath = new Map(scan.assets.map((a) => [a.path, a]));

  for (const d of corpus.dropped) {
    refuse({ kind: "unparseable-file", subject: d.path, path: d.path, message: `the file ${d.reason}` });
  }

  const sections = new Map<string, SectionRecord>();
  for (const asset of scan.assets) {
    if (asset.path.split("/").some((seg) => seg === "node_modules" || seg === ".git")) continue;
    // A frontmatter fence the scanner does not see (a BOM, or CRLF line ends):
    // the file would be no asset at all — not counted, not refused.
    if (Object.keys(asset.metadata).length === 0 && /^(\uFEFF---|---\r\n)/.test(asset.body ?? "")) {
      refuse({ kind: "unparseable-file", subject: asset.path, path: asset.path, message: "the frontmatter fence is not recognised (a byte order mark or CRLF line ends) — the file would vanish from the corpus" });
      continue;
    }
    if (!isSpecSection(asset.metadata)) continue;
    const section = sectionFrom(asset);
    const twin = sections.get(section.uid);
    if (twin !== undefined) {
      refuse({ kind: "duplicate-uid", subject: section.uid, path: `${twin.path}, ${section.path}`, message: "two specification sections share the uid" });
      continue;
    }
    sections.set(section.uid, section);
  }

  // The status is the link's TARGET (RFC 5e1cd48e). The audit's classifier reads
  // a status label in the alias first; when the label and the target disagree on
  // «active», the build would include or drop the requirement on the label's
  // word — so the disagreement is refused instead.
  for (const r of corpus.requirements) {
    const raw = asStrings(assetByPath.get(r.path)?.metadata["req__Requirement_status"])[0] ?? "";
    const target = referenceUid(raw);
    const targetStatus = /RequirementStatus([A-Za-z]+)/.exec(target === null ? "" : (REQ_ENUM_LABEL_BY_UID[target] ?? ""))?.[1];
    const aliasStatus = /RequirementStatus([A-Za-z]+)/.exec(/\|([^\]]*)\]\]/.exec(raw)?.[1] ?? "")?.[1];
    if (targetStatus === undefined || aliasStatus === undefined) continue;
    if ((targetStatus.toLowerCase() === "active") !== (aliasStatus.toLowerCase() === "active")) {
      refuse({ kind: "status-mismatch", subject: r.uid.toLowerCase(), path: r.path, message: `the status link points at ${targetStatus} but its label says ${aliasStatus}` });
    }
  }

  const active = corpus.requirements.filter((r) => r.status?.toLowerCase() === "active");
  if (active.length === 0) {
    refuse({
      kind: "empty-corpus",
      subject: reqsPath,
      path: ".",
      message: "the corpus holds no active requirement — an empty OpenSpec folder would pass the validator vacuously",
    });
  }

  const pathsByUid = new Map<string, string[]>();
  for (const r of active) {
    const key = r.uid.toLowerCase();
    pathsByUid.set(key, [...(pathsByUid.get(key) ?? []), r.path]);
  }
  for (const [uid, paths] of pathsByUid) {
    if (paths.length > 1)
      refuse({ kind: "duplicate-uid", subject: uid, path: paths.join(", "), message: `${paths.length} active requirements share the uid` });
  }

  /**
   * The folder path of a section (`core/sync`), or null when it or any
   * ancestor cannot be built — each such problem is refused once, on the
   * section that carries it.
   */
  const folderOf = new Map<string, string | null>();
  const sectionFolder = (uid: string): string | null => {
    const known = folderOf.get(uid);
    if (known !== undefined) return known;
    const chain: SectionRecord[] = [];
    /** Per chain member: its OWN fields and its parent link are buildable. */
    const ownOk: boolean[] = [];
    const seen = new Set<string>();
    let cursor: string | null = uid;
    while (cursor !== null) {
      if (folderOf.has(cursor)) break; // an ancestor already resolved (or refused)
      const section: SectionRecord = sections.get(cursor) as SectionRecord;
      if (seen.has(cursor)) {
        refuse({ kind: "section-cycle", subject: section.uid, path: section.path, message: `section "${section.label}" is its own ancestor through req__SpecSection_parent` });
        break;
      }
      seen.add(cursor);
      chain.push(section);
      let ok = true;
      if (section.folder === null) {
        refuse({ kind: "section-no-folder", subject: section.uid, path: section.path, message: `section "${section.label}" has no req__SpecSection_folder` });
        ok = false;
      } else if (!FOLDER_RE.test(section.folder)) {
        refuse({ kind: "section-bad-folder", subject: section.uid, path: section.path, message: `section "${section.label}" has folder ${JSON.stringify(section.folder)} — expected one kebab-case segment` });
        ok = false;
      }
      if (section.purpose === null) {
        refuse({ kind: "section-no-purpose", subject: section.uid, path: section.path, message: `section "${section.label}" has no req__SpecSection_purpose — OpenSpec requires a Purpose` });
        ok = false;
      } else if (readsAsMarkup(section.purpose)) {
        refuse({ kind: "markup-text", subject: section.uid, path: section.path, message: `the purpose of section "${section.label}" starts with markup OpenSpec would parse` });
        ok = false;
      }
      const parentRaw = section.parentRaw;
      if (parentRaw === undefined || parentRaw === null || parentRaw === "") {
        cursor = null;
      } else {
        const parent = referenceUid(parentRaw);
        if (parent === null || !sections.has(parent)) {
          refuse({ kind: "section-parent-unknown", subject: section.uid, path: section.path, message: `the parent of section "${section.label}" (${JSON.stringify(parentRaw)}) is not a specification section of the corpus` });
          ok = false;
          cursor = null;
        } else {
          cursor = parent;
        }
      }
      ownOk.push(ok);
    }
    // chain[0] is the section asked for. The walk stopped at the root
    // (cursor null → ""), at an already-resolved ancestor (its path, or null
    // when it was refused), or at a cycle — there `cursor` is the revisited
    // section, not resolved yet, so the base is null and no member of the
    // walk is buildable: every one of them leads into the cycle.
    let base: string | null = cursor === null ? "" : (folderOf.get(cursor) ?? null);
    for (let k = chain.length - 1; k >= 0; k--) {
      const path = base === null || !ownOk[k] ? null : base === "" ? (chain[k].folder as string) : `${base}/${chain[k].folder}`;
      folderOf.set(chain[k].uid, path);
      base = path;
    }
    return folderOf.get(uid) ?? null;
  };

  const specs = new Map<string, CompiledSpec>();
  const sectionsAtFolder = new Map<string, Set<string>>();
  const namesBySection = new Map<string, { fold: string; uid: string; path: string }[]>();
  const byUid = (a: { uid: string }, b: { uid: string }): number => {
    const x = a.uid.toLowerCase();
    const y = b.uid.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  };

  for (const r of [...active].sort(byUid)) {
    const uid = r.uid.toLowerCase();
    const asset = assetByPath.get(r.path);
    const md = asset?.metadata ?? {};
    const refuseReq = (kind: RefusalKind, message: string): void => {
      refuse({ kind, subject: uid, path: r.path, message });
    };

    let ok = true;
    const sectionRaw = md["req__Requirement_section"];
    let section: SectionRecord | undefined;
    if (sectionRaw === undefined || sectionRaw === null || sectionRaw === "") {
      refuseReq("no-section", "the requirement has no req__Requirement_section");
      ok = false;
    } else {
      const sectionUid = referenceUid(sectionRaw);
      section = sectionUid === null ? undefined : sections.get(sectionUid);
      if (section === undefined) {
        refuseReq("unknown-section", `req__Requirement_section ${JSON.stringify(sectionRaw)} is not a specification section of the corpus`);
        ok = false;
      }
    }

    const name = scalarText(md["req__Requirement_shortName"]);
    if (name === null) {
      refuseReq("no-short-name", "the requirement has no req__Requirement_shortName");
      ok = false;
    } else if (openSpecName(name) !== name) {
      refuseReq("no-short-name", `the short name ${JSON.stringify(name)} ends in a run of "#" that OpenSpec strips from the name`);
      ok = false;
    }

    const text = oneLine(r.label);
    if (readsAsMarkup(text)) {
      refuseReq("markup-text", "the requirement label starts with markup OpenSpec would parse");
      ok = false;
    }

    const parsed = parseRequirementBody(asset?.body ?? "");
    for (const p of parsed.problems) refuseReq(p.kind, p.message);
    if (parsed.problems.length > 0) ok = false;

    if (section === undefined) continue;
    const folder = sectionFolder(section.uid);
    if (folder === null) ok = false;
    if (name !== null) {
      const list = namesBySection.get(section.uid) ?? [];
      const fold = foldName(name);
      const twin = list.find((e) => e.fold === fold);
      if (twin !== undefined) {
        refuse({
          kind: "name-collision",
          subject: `${twin.uid}, ${uid}`,
          path: `${twin.path}, ${r.path}`,
          message: `two requirements of section "${section.label}" share the short name ${JSON.stringify(name)}`,
        });
        ok = false;
      }
      list.push({ fold, uid, path: r.path });
      namesBySection.set(section.uid, list);
    }
    if (folder !== null) {
      const at = sectionsAtFolder.get(folder) ?? new Set<string>();
      at.add(section.uid);
      sectionsAtFolder.set(folder, at);
    }
    if (ok && folder !== null && name !== null) {
      const spec = specs.get(folder) ?? {
        folder,
        title: `${section.label} (${folder})`,
        purpose: section.purpose ?? "",
        requirements: [],
      };
      spec.requirements.push({ uid, name, text, scenarios: parsed.scenarios });
      specs.set(folder, spec);
    }
  }

  // Two sections that resolve to one folder would be written into one file.
  for (const [folder, uids] of sectionsAtFolder) {
    if (uids.size < 2) continue;
    const list = [...uids].sort().map((u) => sections.get(u) as SectionRecord);
    refuse({
      kind: "section-folder-collision",
      subject: list.map((x) => x.uid).join(", "),
      path: list.map((x) => x.path).join(", "),
      message: `${list.length} sections resolve to the same folder "${folder}"`,
    });
  }

  return {
    activeRequirements: active.length,
    specs: [...specs.values()].sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0)),
    refusals,
  };
}

/** Render one spec file (no trailing whitespace; LF; final newline). */
export function renderSpec(spec: CompiledSpec): string {
  const out: string[] = [`# ${spec.title}`, "", "## Purpose", "", spec.purpose, "", "## Requirements", ""];
  for (const r of spec.requirements) {
    out.push(`### Requirement: ${r.name}`, `**ID**: ${r.uid}`, "", r.text, "");
    for (const s of r.scenarios) {
      out.push(`#### Scenario: ${oneLine(s.name)}`);
      for (const step of s.steps) out.push(step.text.length > 0 ? `- **${step.keyword}** ${step.text}` : `- **${step.keyword}**`);
      out.push("");
    }
  }
  return `${out.join("\n").replace(/\n+$/, "")}\n`;
}

export interface OpenSpecRunOptions {
  reqs: string;
  out: string;
  output?: OutputFormat;
}

/**
 * One line to stdout. `process.stdout.write`, not `console.log`: the repo's
 * eslint config forbids console logging in package sources (the Obsidian
 * guideline), and this tool's stdout IS its product — the summary CI reads.
 */
function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

function scenarioCount(spec: CompiledSpec): number {
  return spec.requirements.reduce((n, r) => n + r.scenarios.length, 0);
}

/**
 * The `openspec` mode (IO + report + exit code): 0 built, 1 refused (nothing
 * written), 2 the output folder already holds an `openspec/` (a build never
 * mixes with a stale one).
 */
export async function runOpenSpec(options: OpenSpecRunOptions): Promise<number> {
  const reqsPath = resolve(options.reqs);
  if (!existsSync(reqsPath) || !statSync(reqsPath).isDirectory()) {
    throw new Error(`Requirements corpus not found: ${reqsPath}`);
  }
  const outRoot = resolve(options.out);
  const scan = await scanMarkdownAssets(reqsPath, { withBody: true });
  const build = buildOpenSpec(reqsPath, scan);
  const compiled = build.specs.reduce((n, s) => n + s.requirements.length, 0);
  const scenarios = build.specs.reduce((n, s) => n + scenarioCount(s), 0);
  const target = join(outRoot, "openspec");

  let written = false;
  let usageError: string | null = null;
  const exists = `${target} already exists — a build never mixes with an earlier one; remove it or pass another --out`;
  if (build.refusals.length > 0) {
    // Nothing is written either way; a wrong --out is still a usage error (2),
    // whatever the corpus says — the caller must not mistake it for a refusal.
    if (existsSync(target)) usageError = exists;
  } else {
    mkdirSync(outRoot, { recursive: true });
    try {
      mkdirSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      usageError = exists;
    }
    if (usageError === null) {
      for (const spec of build.specs) {
        const file = join(target, "specs", ...spec.folder.split("/"), "spec.md");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, renderSpec(spec), "utf-8");
      }
      written = true;
    }
  }

  const summary = {
    out: target,
    written,
    activeRequirements: build.activeRequirements,
    requirements: compiled,
    scenarios,
    sections: build.specs.length,
    specs: build.specs.map((s) => ({ path: `specs/${s.folder}/spec.md`, requirements: s.requirements.length, scenarios: scenarioCount(s) })),
    refusals: build.refusals,
    error: usageError,
  };

  if (options.output === "json") {
    print(JSON.stringify(summary, null, 2));
  } else if (usageError !== null) {
    console.error(`❌ ${usageError}`);
  } else if (build.refusals.length > 0) {
    console.error(`❌ OpenSpec build refused — ${build.refusals.length} problem(s); nothing written.`);
    for (const r of build.refusals) console.error(`  [${r.kind}] ${r.subject} (${r.path}): ${r.message}`);
  } else {
    print(
      `✅ OpenSpec build: ${build.activeRequirements} active requirement(s) in the corpus, ${compiled} compiled into ${build.specs.length} spec file(s), ${scenarios} scenario(s) → ${target}`,
    );
    for (const s of summary.specs) print(`  ${s.path} — ${s.requirements} requirement(s), ${s.scenarios} scenario(s)`);
  }

  if (usageError !== null) return 2;
  return build.refusals.length > 0 ? 1 : 0;
}
