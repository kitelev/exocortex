import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * Fixtures of the OpenSpec build in the SHAPE of the live corpus
 * (`exoas-exo-reqs` on 02–03.12.2026): the frontmatter keys, the wikilink
 * forms and the class/status UIDs are copied from real assets — a requirement
 * such as `00390739-…` and the T2 section `e2ca754d-…` («Запросы SPARQL») —
 * and the gherkin samples below are real blocks (or trimmed real blocks) of
 * active requirements, cited by uid.
 */

export const REQ_CLASS = "8c5af681-3413-4219-8636-0ac229d1b253";
export const SECTION_CLASS = "94144cd9-83fe-41a6-a32f-e7cbdeb948ff";
export const ANCHOR = "a64ca05b-ed45-4fbc-a8a9-54f9cfcf895c";
export const STATUS_ACTIVE = "fccf8fa4-8004-41ee-9102-595a588e9be7";
export const STATUS_APPROVED = "4bd932c2-2507-4a2d-b3f2-163e096bfa81";

export type StatusForm = "active-alias" | "active-bare" | "approved";

export interface ReqSpec {
  uid: string;
  label: string;
  status?: StatusForm;
  /** A raw `req__Requirement_status` value, written as is (overrides `status`). */
  statusRaw?: string;
  /** Section uid (written `"[[uid]]"`), a raw value, or null for none. */
  section?: string | null;
  sectionRaw?: string;
  shortName?: string | null;
  body: string;
}

export interface SectionSpec {
  uid: string;
  label: string;
  folder?: string | null;
  purpose?: string | null;
  parent?: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function statusLine(form: StatusForm): string {
  if (form === "active-bare") return `req__Requirement_status: "[[${STATUS_ACTIVE}]]"`;
  if (form === "approved")
    return `req__Requirement_status: "[[${STATUS_APPROVED}|req__RequirementStatusApproved]]"`;
  return `req__Requirement_status: "[[${STATUS_ACTIVE}|req__RequirementStatusActive]]"`;
}

/** A requirement file in the live shape (status alias form by default). */
export function writeReq(dir: string, r: ReqSpec): string {
  mkdirSync(dir, { recursive: true });
  const lines = [
    "---",
    `exo__Asset_uid: ${r.uid}`,
    "exo__Asset_createdAt: 2026-11-14T02:05:07",
    "exo__Asset_updatedAt: 2026-12-03T00:24:23",
    "exo__Instance_class:",
    `  - "[[${REQ_CLASS}]]"`,
    `exo__Asset_createdBy: "[[b06d1ad4-6327-465d-9d6d-379d06f214d4]]"`,
    `exo__Asset_label: ${quoted(r.label)}`,
    "aliases:",
    `  - ${quoted(r.label)}`,
    `exo__Asset_isDefinedBy: "[[${ANCHOR}]]"`,
    r.statusRaw !== undefined ? `req__Requirement_status: ${r.statusRaw}` : statusLine(r.status ?? "active-alias"),
    `req__Requirement_priority: "[[2c58b8ec-8a68-463b-a694-dfe6afeb861b|req__RequirementPriorityP1]]"`,
    `req__Requirement_bindingClass: "[[f8841786-64c2-42a9-8b45-2d33fd6be87c|req__RequirementBindingClassIntegration]]"`,
  ];
  if (r.sectionRaw !== undefined) lines.push(`req__Requirement_section: ${r.sectionRaw}`);
  else if (r.section) lines.push(`req__Requirement_section: "[[${r.section}]]"`);
  if (r.shortName !== undefined && r.shortName !== null) lines.push(`req__Requirement_shortName: ${quoted(r.shortName)}`);
  lines.push("---", "", "# Statement (Gherkin)", "", r.body, "");
  const file = join(dir, `${r.uid}.md`);
  writeFileSync(file, lines.join("\n"));
  return file;
}

/** A specification section in the shape T2 created them (`e2ca754d`, «Запросы SPARQL»). */
export function writeSection(dir: string, s: SectionSpec): string {
  mkdirSync(dir, { recursive: true });
  const lines = [
    "---",
    `exo__Asset_uid: ${s.uid}`,
    "exo__Asset_createdAt: 2026-12-02T23:54:33",
    "exo__Instance_class:",
    `  - "[[${SECTION_CLASS}]]"`,
    `exo__Asset_label: ${s.label}`,
    "aliases:",
    `  - ${s.label}`,
    `exo__Asset_isDefinedBy: "[[${ANCHOR}]]"`,
  ];
  if (s.folder !== undefined && s.folder !== null) lines.push(`req__SpecSection_folder: ${s.folder}`);
  if (s.purpose !== undefined && s.purpose !== null) lines.push(`req__SpecSection_purpose: ${quoted(s.purpose)}`);
  if (s.parent !== undefined) lines.push(`req__SpecSection_parent: "[[${s.parent}]]"`);
  lines.push("---", "");
  const file = join(dir, `${s.uid}.md`);
  writeFileSync(file, lines.join("\n"));
  return file;
}

export function tempRoot(tag: string): string {
  return mkdtempSync(join(tmpdir(), `req-audit-openspec-${tag}-`));
}

/** Real block with headers and Background (active req `aceaa2cc`, trimmed to two scenarios). */
export const BLOCK_WITH_BACKGROUND = [
  "```gherkin",
  "Feature: canonical IRIs for external W3C vocabulary prefixes",
  "",
  "  Background:",
  "    Given the engine already holds canonical Namespace constants for rdf, rdfs, owl and xsd",
  "    And RDFVocabularyMapper already emits predicates under those canonical IRIs",
  "",
  "  Scenario: an rdfs-prefixed label emits the canonical RDFS IRI",
  '    Given a vault asset whose exo__Asset_label is "rdfs__subClassOf"',
  "    When the converter derives the symbolic IRI for that label",
  '    Then the emitted IRI is "http://www.w3.org/2000/01/rdf-schema#subClassOf"',
  '    And it is NOT "https://exocortex.my/ontology/rdfs#subClassOf"',
  "",
  "  Scenario Outline: every registered W3C prefix resolves canonically",
  '    When Namespace.forPrefix is asked for "<prefix>"',
  '    Then it returns the canonical namespace whose IRI is "<iri>"',
  "",
  "    Examples:",
  "      | prefix | iri                                           |",
  "      | rdf    | http://www.w3.org/1999/02/22-rdf-syntax-ns#   |",
  "      | sh     | http://www.w3.org/ns/shacl#                   |",
  "```",
].join("\n");

/**
 * Real steps-only block (active req `6999f49b`), verbatim: its later cycles
 * start with WHEN, not GIVEN, so it stays ONE scenario — only a GIVEN after a
 * THEN starts the next one.
 */
export const BLOCK_STEPS_ONLY = [
  "```gherkin",
  "Given an asset in ontology A that links to an asset isDefinedBy ontology B",
  "And ontology A does NOT declare exo__Ontology_imports covering B",
  "When I run `audit ontology-imports` over the vault",
  "Then the audit is not clean and reports one violation A→B",
  "When ontology A declares exo__Ontology_imports including B",
  "And I re-run the audit",
  "Then the audit is clean (the cross-ontology link is counted valid)",
  "When the import declaration is removed again",
  "Then the violation A→B returns",
  "```",
].join("\n");

/**
 * Real steps-only block with wrapped steps, comments and TWO cycles (active req
 * `23f10730`, its first two cycles verbatim except trimmed wrapped lines).
 */
export const BLOCK_CONTINUATIONS = [
  "```gherkin",
  "Given a page whose Layout carries a query-table block naming the query Q (by uid)",
  "  and the index is stable",
  "When the page is rendered",
  "Then the block runs Q through NamedQueryRunner with $currentAsset = the IRI of the page",
  "  and its columns are Q's SELECT projection in the order Q declares it (result.variables), not the binding order",
  "",
  "Given no complete index exists yet (cold start: the eager walk ran over a still-parsing metadataCache)",
  "  or a full rebuild (refresh) is in flight",
  "When the page is rendered",
  "Then the block shows «Загрузка…» — never the empty text — and does not run Q",
  "# A complete index = the eager walk over an ALREADY resolved metadataCache (marked where the plugin reports",
  "# «indexing complete», #3472) OR ANY full rebuild that completed.",
  "```",
].join("\n");

/** A plain headed scenario block. */
export function simpleBlock(scenario = "the behavior holds"): string {
  return [
    "```gherkin",
    "Feature: a behavior",
    "",
    `  Scenario: ${scenario}`,
    "    Given a precondition",
    "    When the action happens",
    "    Then the outcome is observed",
    "```",
  ].join("\n");
}
