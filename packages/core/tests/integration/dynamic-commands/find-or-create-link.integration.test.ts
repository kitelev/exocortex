/**
 * Integration: markdown assets → NoteToRDFConverter → CommandResolver →
 * GroundingExecutor with a real NamedQueryRunner (req 67f4d6b7-c7a3-4491-8f9c-30251070c018).
 *
 * Find-or-create link: a property_set whose targetValueQuery finds no asset runs the
 * create_instance grounding named by exocmd__Grounding_createWhenEmpty against the same
 * click-target and links the created asset; a create_instance PropertyDefault takes its
 * value from a named query (SubstitutionToken resolver `namedQuery`).
 *
 * Production shape: every command asset is authored as MARKDOWN and goes through the real
 * converter and resolver — the path the CLI `apply` and the plugin button both take. The
 * fixture mirrors the first consumer (a daily note linked to the record of its day): the
 * day is found by its date property, the date of the note is computed from its file name.
 *
 * Axes FC1–FC11; mutants — find-or-create-link.spec.json (mutant-driver).
 */

import "reflect-metadata";
import {
  GroundingExecutor,
  ServiceRegistry,
} from "../../../src/services/GroundingExecutor";
import { NoteToRDFConverter } from "../../../src/services/NoteToRDFConverter";
import { CommandResolver } from "../../../src/services/CommandResolver";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { installDefaultResolvers } from "../../../src/services/SubstitutionResolverRegistry";
import { NamedQueryRunner } from "../../../src/services/NamedQueryRunner";
import { parseGroundingDefinitionFromFrontmatter } from "../../../src/domain/models/GroundingFrontmatterParser";
import type { GroundingDefinition } from "../../../src/domain/models/CommandDefinition";
import type { IQueryBodyResolver } from "../../../src/interfaces/IQueryBodyResolver";
import {
  IFileSystemReader,
  IFileSystemWriter,
} from "../../../src/interfaces/IFileSystemAdapter";
import {
  IVaultAdapter,
  IFile,
  IFolder,
  IFrontmatter,
} from "../../../src/interfaces/IVaultAdapter";

// ---------------------------------------------------------------------------
// In-memory file system + vault adapter (mirrors create-instance-grounding.test)
// ---------------------------------------------------------------------------

class InMemoryFileSystem implements IFileSystemReader, IFileSystemWriter {
  private files = new Map<string, string>();

  async readFile(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`File not found: ${path}`);
    return content;
  }
  async fileExists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async getMarkdownFiles(): Promise<string[]> {
    return Array.from(this.files.keys()).filter((p) => p.endsWith(".md"));
  }
  async createFile(path: string, content: string): Promise<string> {
    this.files.set(path, content);
    return path;
  }
  async updateFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
  async deleteFile(path: string): Promise<void> {
    this.files.delete(path);
  }
  async renameFile(oldPath: string, newPath: string): Promise<void> {
    const content = this.files.get(oldPath);
    if (content !== undefined) {
      this.files.set(newPath, content);
      this.files.delete(oldPath);
    }
  }
  getContent(path: string): string | undefined {
    return this.files.get(path);
  }
  getAllPaths(): string[] {
    return Array.from(this.files.keys());
  }
}

function parseFrontmatter(content: string): Record<string, unknown> | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const frontmatter: Record<string, unknown> = {};
  const lines = match[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    const key = line.substring(0, colonIndex).trim();
    const rawValue = line.substring(colonIndex + 1).trim();
    if (rawValue === "") {
      const arrayValues: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (nextLine.startsWith("  - ")) {
          arrayValues.push(nextLine.substring(4).trim());
        } else {
          break;
        }
      }
      frontmatter[key] = arrayValues.length > 0 ? arrayValues : "";
    } else {
      frontmatter[key] = rawValue;
    }
  }
  return frontmatter;
}

class InMemoryVaultAdapter implements IVaultAdapter {
  constructor(private readonly fs: InMemoryFileSystem) {}
  async read(file: IFile): Promise<string> {
    return this.fs.readFile(file.path);
  }
  async exists(path: string): Promise<boolean> {
    return this.fs.fileExists(path);
  }
  getAllFiles(): IFile[] {
    return this.fs
      .getAllPaths()
      .filter((p) => p.endsWith(".md"))
      .map((p) => this.makeFile(p));
  }
  getAbstractFileByPath(path: string): IFile | IFolder | null {
    return this.fs.getContent(path) !== undefined ? this.makeFile(path) : null;
  }
  async create(path: string, content: string): Promise<IFile> {
    await this.fs.createFile(path, content);
    return this.makeFile(path);
  }
  async modify(file: IFile, newContent: string): Promise<void> {
    await this.fs.updateFile(file.path, newContent);
  }
  async delete(file: IFile): Promise<void> {
    await this.fs.deleteFile(file.path);
  }
  async process(file: IFile, fn: (content: string) => string): Promise<string> {
    const content = await this.fs.readFile(file.path);
    const updated = fn(content);
    await this.fs.updateFile(file.path, updated);
    return updated;
  }
  async rename(file: IFile, newPath: string): Promise<void> {
    await this.fs.renameFile(file.path, newPath);
  }
  async updateLinks(): Promise<void> {}
  async createFolder(): Promise<void> {}
  getDefaultNewFileParent(): IFolder | null {
    return null;
  }
  getFrontmatter(file: IFile): IFrontmatter | null {
    const content = this.fs.getContent(file.path);
    if (!content) return null;
    return parseFrontmatter(content);
  }
  async updateFrontmatter(): Promise<void> {}
  getFirstLinkpathDest(linkpath: string, _sourcePath: string): IFile | null {
    const bare = linkpath.includes("|") ? linkpath.split("|")[0] : linkpath;
    const withMd = bare.endsWith(".md") ? bare : `${bare}.md`;
    for (const path of this.fs.getAllPaths()) {
      const basename = path.split("/").pop()?.replace(".md", "") ?? "";
      if (basename === bare || path === withMd || path.endsWith(`/${withMd}`)) {
        return this.makeFile(path);
      }
    }
    return null;
  }
  private makeFile(path: string): IFile {
    const name = path.split("/").pop() || path;
    const basename = name.replace(".md", "");
    const parentPath = path.split("/").slice(0, -1).join("/");
    return {
      path,
      name,
      basename,
      parent: parentPath
        ? { path: parentPath, name: parentPath.split("/").pop() || "" }
        : null,
    };
  }
}

// ---------------------------------------------------------------------------
// Fixture — req 67f4d6b7 find-or-create link + namedQuery PropertyDefault value
// ---------------------------------------------------------------------------

const REQ = "67f4d6b7-c7a3-4491-8f9c-30251070c018";
void REQ;

// Real catalog class / type UIDs (must match production for resolution).
const TI_CLASS = "3f28af98-c031-4718-8ba2-44ad0b012c52"; // exocmd__TokenInvocation
const TOKEN_CLASS = "08cec529-90eb-4d43-88de-ceecccea12b0"; // exocmd__SubstitutionToken
const CREATE_INSTANCE_TYPE = "4367e2d6-6c92-450a-becb-abce1fb07682";
const PROPERTY_SET_TYPE = "cf3bb923-f1f1-40be-b728-782844402426";
const COMPOSITE_TYPE = "8f9a57db-3865-4886-92fb-c5ab7f3c3fa3";

// Test-owned UIDs.
const DAY_CLASS = "d0d0d0d0-0000-4000-8000-000000000001";
const DAY_UID = "d0d0d0d0-0000-4000-8000-0000000000aa"; // the day that exists (2026-12-03)
const NOTE_CLASS = "d0d0d0d0-0000-4000-8000-000000000002"; // a daily-note class
const N_FOUND = "a1a1a1a1-0000-4000-8000-000000000001"; // note 2026-12-03 — its day exists
const N_NEW = "a1a1a1a1-0000-4000-8000-000000000002"; //   note 2026-12-04 — no day yet
const N_NODATE = "a1a1a1a1-0000-4000-8000-000000000003"; // note whose name carries no date
const Q_DATE = "c4c4c4c4-0000-4000-8000-000000000001"; //  the note's date (literal)
const Q_DAY = "c4c4c4c4-0000-4000-8000-000000000002"; //   the day asset for that date
const CMD = "e5e5e5e5-0000-4000-8000-000000000001";
const G_LINK = "f6f6f6f6-0000-4000-8000-000000000001"; //     property_set + createWhenEmpty
const G_CREATE = "f6f6f6f6-0000-4000-8000-000000000002"; //   create_instance (the day)
const G_PLAIN = "f6f6f6f6-0000-4000-8000-000000000003"; //    property_set, no createWhenEmpty
const G_WRONG = "f6f6f6f6-0000-4000-8000-000000000004"; //    createWhenEmpty → a property_set
const G_LITERAL = "f6f6f6f6-0000-4000-8000-000000000005"; //  query returns a literal
const G_CREATE_REF = "f6f6f6f6-0000-4000-8000-000000000006"; // create_instance, PD ← asset query
const G_COMPOSITE = "f6f6f6f6-0000-4000-8000-000000000007"; // [G_LINK, G_FAIL]
const G_FAIL = "f6f6f6f6-0000-4000-8000-000000000008"; //     property_set without a value source
const G_NOQUERY = "f6f6f6f6-0000-4000-8000-000000000009"; //  createWhenEmpty without targetValueQuery
const G_MIXED = "f6f6f6f6-0000-4000-8000-00000000000a"; //    createWhenEmpty + a second value source
const PD_LABEL = "b7b7b7b7-0000-4000-8000-000000000001";
const PD_DATE = "b7b7b7b7-0000-4000-8000-000000000002";
const PD_REF = "b7b7b7b7-0000-4000-8000-000000000003";
const PROP_LABEL = "b8b8b8b8-0000-4000-8000-000000000001";
const PROP_DATE = "b8b8b8b8-0000-4000-8000-000000000002";
const PROP_REF = "b8b8b8b8-0000-4000-8000-000000000003";
const TI_DATE = "b9b9b9b9-0000-4000-8000-000000000001";
const TI_DAY = "b9b9b9b9-0000-4000-8000-000000000002";
const TOKEN_NQ = "babababa-0000-4000-8000-000000000001";

const CMD_DIR = "assetspaces/cmd";
const NOTES = "notes";
const DAYS = "days";
const P_FOUND = `${NOTES}/2026-12-03 Note.md`;
const P_NEW = `${NOTES}/2026-12-04 Note.md`;
const P_NODATE = `${NOTES}/inbox Note.md`;
const iri = (p: string): string => `obsidian://vault/${encodeURI(p)}`;

const Q_DATE_BODY = [
  "PREFIX exo: <https://exocortex.my/ontology/exo#>",
  "SELECT ?date WHERE {",
  "  $currentAsset exo:Asset_filename ?fn .",
  "  BIND(SUBSTR(STR(?fn), 1, 10) AS ?date)",
  '  FILTER(REGEX(?date, "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"))',
  "}",
].join("\n");
const Q_DAY_BODY = [
  "PREFIX exo: <https://exocortex.my/ontology/exo#>",
  "PREFIX sample: <https://exocortex.my/ontology/sample#>",
  "SELECT ?day WHERE {",
  "  $currentAsset exo:Asset_filename ?fn .",
  "  BIND(SUBSTR(STR(?fn), 1, 10) AS ?date)",
  "  ?day sample:Day_date ?dd .",
  "  FILTER(SUBSTR(STR(?dd), 1, 10) = ?date)",
  "}",
].join("\n");

class MapQueryBodyResolver implements IQueryBodyResolver {
  constructor(private readonly bodies: Record<string, string>) {}
  async resolveSparql(uid: string): Promise<string | null> {
    return this.bodies[uid] ?? null;
  }
}

/** A writer that refuses to rewrite one path — drives FC6 (write failure after creation). */
class FailingWriter implements IFileSystemWriter {
  constructor(
    private readonly inner: InMemoryFileSystem,
    private readonly failPath: string,
  ) {}
  createFile(p: string, c: string): Promise<string> {
    return this.inner.createFile(p, c);
  }
  async updateFile(p: string, c: string): Promise<void> {
    if (p === this.failPath) throw new Error(`disk full: ${p}`);
    return this.inner.updateFile(p, c);
  }
  writeFile(p: string, c: string): Promise<void> {
    return this.inner.writeFile(p, c);
  }
  deleteFile(p: string): Promise<void> {
    return this.inner.deleteFile(p);
  }
  renameFile(a: string, b: string): Promise<void> {
    return this.inner.renameFile(a, b);
  }
}

function asset(uid: string, label: string, cls: string, extra: string[] = []): string {
  return [
    "---",
    `exo__Asset_uid: ${uid}`,
    `exo__Asset_label: "${label}"`,
    "exo__Instance_class:",
    `  - "[[${cls}]]"`,
    ...extra,
    "---",
  ].join("\n");
}

function grounding(uid: string, type: string, extra: string[]): string {
  return asset(uid, `grounding ${uid.slice(-2)}`, "exocmd__Grounding", [
    `exocmd__Grounding_type: "[[${type}]]"`,
    ...extra,
  ]);
}

async function seedVault(fs: InMemoryFileSystem): Promise<void> {
  const put = (p: string, c: string) => fs.createFile(p, c);
  // ABox: one existing day, three notes.
  await put(`${DAYS}/${DAY_UID}.md`, asset(DAY_UID, "2026-12-03", DAY_CLASS, ["sample__Day_date: 2026-12-03"]));
  // Notes carry a class, as real daily notes do (a note without one is not indexed).
  await put(P_FOUND, asset(N_FOUND, "note 03", NOTE_CLASS));
  await put(P_NEW, asset(N_NEW, "note 04", NOTE_CLASS));
  await put(P_NODATE, asset(N_NODATE, "inbox note", NOTE_CLASS));

  // Command → find-or-create grounding.
  await put(`${CMD_DIR}/${CMD}.md`, asset(CMD, "Link day", "exocmd__Command", [
    `exocmd__Command_grounding: "[[${G_LINK}]]"`,
    "exocmd__Command_cliName: test-link-day",
  ]));
  await put(`${CMD_DIR}/${G_LINK}.md`, grounding(G_LINK, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Note_day",
    `exocmd__Grounding_targetValueQuery: "[[${Q_DAY}]]"`,
    `exocmd__Grounding_createWhenEmpty: "[[${G_CREATE}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_CREATE}.md`, grounding(G_CREATE, CREATE_INSTANCE_TYPE, [
    `exocmd__Grounding_targetFolder: "${DAYS}"`,
    `exocmd__Grounding_targetClass: "[[${DAY_CLASS}]]"`,
    "exocmd__Grounding_propertyDefault:",
    `  - "[[${PD_LABEL}]]"`,
    `  - "[[${PD_DATE}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_PLAIN}.md`, grounding(G_PLAIN, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Note_day",
    `exocmd__Grounding_targetValueQuery: "[[${Q_DAY}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_WRONG}.md`, grounding(G_WRONG, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Note_day",
    `exocmd__Grounding_targetValueQuery: "[[${Q_DAY}]]"`,
    `exocmd__Grounding_createWhenEmpty: "[[${G_PLAIN}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_LITERAL}.md`, grounding(G_LITERAL, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Note_day",
    `exocmd__Grounding_targetValueQuery: "[[${Q_DATE}]]"`,
    `exocmd__Grounding_createWhenEmpty: "[[${G_CREATE}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_CREATE_REF}.md`, grounding(G_CREATE_REF, CREATE_INSTANCE_TYPE, [
    `exocmd__Grounding_targetFolder: "${DAYS}"`,
    `exocmd__Grounding_targetClass: "[[${DAY_CLASS}]]"`,
    "exocmd__Grounding_propertyDefault:",
    `  - "[[${PD_REF}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_FAIL}.md`, grounding(G_FAIL, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Other",
  ]));
  await put(`${CMD_DIR}/${G_NOQUERY}.md`, grounding(G_NOQUERY, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Note_day",
    `exocmd__Grounding_createWhenEmpty: "[[${G_CREATE}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_MIXED}.md`, grounding(G_MIXED, PROPERTY_SET_TYPE, [
    "exocmd__Grounding_targetProperty: sample__Note_day",
    `exocmd__Grounding_targetValueQuery: "[[${Q_DAY}]]"`,
    "exocmd__Grounding_targetValueLiteral: fixed",
    `exocmd__Grounding_createWhenEmpty: "[[${G_CREATE}]]"`,
  ]));
  await put(`${CMD_DIR}/${G_COMPOSITE}.md`, grounding(G_COMPOSITE, COMPOSITE_TYPE, [
    "exocmd__Grounding_steps:",
    `  - "[[${G_LINK}]]"`,
    `  - "[[${G_FAIL}]]"`,
  ]));

  // PropertyDefaults: label and date ← namedQuery(Q_DATE); a ref ← namedQuery(Q_DAY).
  const pd = (uid: string, prop: string, value: string) =>
    put(`${CMD_DIR}/${uid}.md`, asset(uid, `PD ${uid.slice(-2)}`, "exocmd__PropertyDefault", [
      `exocmd__PropertyDefault_property: "[[${prop}]]"`,
      `exocmd__PropertyDefault_value: "[[${value}]]"`,
    ]));
  await pd(PD_LABEL, PROP_LABEL, TI_DATE);
  await pd(PD_DATE, PROP_DATE, TI_DATE);
  await pd(PD_REF, PROP_REF, TI_DAY);
  const prop = (uid: string, label: string) =>
    put(`${CMD_DIR}/${uid}.md`, ["---", `exo__Asset_uid: ${uid}`, `exo__Asset_label: ${label}`,
      "exo__Instance_class:", '  - "[[exo__Property]]"', "---"].join("\n"));
  await prop(PROP_LABEL, "exo__Asset_label");
  await prop(PROP_DATE, "sample__Day_date");
  await prop(PROP_REF, "sample__Thing_day");
  const ti = (uid: string, param: string) =>
    put(`${CMD_DIR}/${uid}.md`, asset(uid, `TokenInvocation namedQuery(${param.slice(0, 8)})`, TI_CLASS, [
      `exocmd__TokenInvocation_token: "[[${TOKEN_NQ}]]"`,
      `exocmd__TokenInvocation_parameter: ${param}`,
    ]));
  await ti(TI_DATE, Q_DATE);
  await ti(TI_DAY, Q_DAY);
  await put(`${CMD_DIR}/${TOKEN_NQ}.md`, asset(TOKEN_NQ, "$namedQuery", TOKEN_CLASS, [
    "exocmd__SubstitutionToken_resolver: namedQuery",
  ]));
}

const daysFiles = (fs: InMemoryFileSystem): string[] =>
  fs.getAllPaths().filter((p) => p.startsWith(`${DAYS}/`)).sort();

describe("req 67f4d6b7 — find-or-create link and namedQuery values (integration)", () => {
  let fs: InMemoryFileSystem;
  let resolver: CommandResolver;
  let executor: GroundingExecutor;
  let runner: NamedQueryRunner;

  beforeEach(async () => {
    installDefaultResolvers();
    fs = new InMemoryFileSystem();
    await seedVault(fs);
    const converter = new NoteToRDFConverter(new InMemoryVaultAdapter(fs));
    const store = new InMemoryTripleStore();
    await store.addAll(await converter.convertVault());
    resolver = new CommandResolver(store);
    runner = new NamedQueryRunner(
      new MapQueryBodyResolver({ [Q_DATE]: Q_DATE_BODY, [Q_DAY]: Q_DAY_BODY }),
      store,
    );
    executor = new GroundingExecutor(fs, fs, new ServiceRegistry(), undefined, {
      namedQueryRunner: runner,
    });
  });

  const load = async (uid: string) => {
    const g = await resolver.loadGroundingByUid(uid);
    expect(g).not.toBeNull();
    return g!;
  };

  it("FC1 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 the query finds the day: the link is written and nothing is created", async () => {
    const cmd = await resolver.loadCommand(CMD);
    const before = daysFiles(fs);
    const r = await executor.execute(cmd!.grounding, iri(P_FOUND), P_FOUND);
    expect(r.success).toBe(true);
    expect(fs.getContent(P_FOUND)).toContain(`sample__Note_day: "[[${DAY_UID}]]"`);
    expect(daysFiles(fs)).toEqual(before);
    expect(r.createdPaths ?? []).toEqual([]);
  });

  it("FC2 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 the query finds nothing: the day is created from named-query values and linked", async () => {
    const cmd = await resolver.loadCommand(CMD);
    const before = daysFiles(fs);
    const r = await executor.execute(cmd!.grounding, iri(P_NEW), P_NEW);
    expect(r.success).toBe(true);
    const created = daysFiles(fs).filter((p) => !before.includes(p));
    expect(created).toHaveLength(1);
    const uid = created[0].slice(`${DAYS}/`.length, -".md".length);
    const day = fs.getContent(created[0])!;
    expect(day).toMatch(/^exo__Asset_label: "?2026-12-04"?$/m);
    expect(day).toMatch(/^sample__Day_date: "?2026-12-04"?$/m);
    expect(fs.getContent(P_NEW)).toContain(`sample__Note_day: "[[${uid}]]"`);
    expect(r.createdPaths).toEqual([created[0]]);
  });

  it("FC3 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 without createWhenEmpty an empty query is refused as before", async () => {
    const g = await load(G_PLAIN);
    expect(g.createWhenEmpty).toBeUndefined();
    const before = fs.getContent(P_NEW);
    const r = await executor.execute(g, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(r.error).toContain(`NamedQuery '${Q_DAY}' returned no scalar value`);
    expect(fs.getContent(P_NEW)).toBe(before);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC4 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 createWhenEmpty naming a non-create_instance grounding is refused before anything is written", async () => {
    const g = await load(G_WRONG);
    const before = fs.getContent(P_NEW);
    const r = await executor.execute(g, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(r.error).toContain("must name a create_instance grounding");
    expect(fs.getContent(P_NEW)).toBe(before);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC5 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a named-query value that is missing stops the creation; the note is untouched", async () => {
    const cmd = await resolver.loadCommand(CMD);
    const before = fs.getContent(P_NODATE);
    const r = await executor.execute(cmd!.grounding, iri(P_NODATE), P_NODATE);
    expect(r.success).toBe(false);
    expect(r.error).toContain(`NamedQuery '${Q_DATE}' returned no value`);
    expect(fs.getContent(P_NODATE)).toBe(before);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC6 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a failed link write after creation removes the created day", async () => {
    const cmd = await resolver.loadCommand(CMD);
    const failing = new GroundingExecutor(fs, new FailingWriter(fs, P_NEW), new ServiceRegistry(), undefined, {
      namedQueryRunner: runner,
    });
    const r = await failing.execute(cmd!.grounding, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC7 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a literal query result is refused and nothing is created", async () => {
    const g = await load(G_LITERAL);
    const before = fs.getContent(P_NEW);
    const r = await executor.execute(g, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(r.error).toContain("not an asset reference");
    expect(fs.getContent(P_NEW)).toBe(before);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC8 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a namedQuery value that is an asset is written as its wikilink", async () => {
    const g = await load(G_CREATE_REF);
    const before = daysFiles(fs);
    const r = await executor.execute(g, iri(P_FOUND), P_FOUND);
    expect(r.success).toBe(true);
    const created = daysFiles(fs).filter((p) => !before.includes(p));
    expect(created).toHaveLength(1);
    expect(fs.getContent(created[0])).toContain(`sample__Thing_day: "[[${DAY_UID}]]"`);
  });

  it("FC9 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 the resolver loads createWhenEmpty and emits the namedQuery marker", async () => {
    const g = await load(G_LINK);
    expect(g.targetValueQuery).toBe(Q_DAY);
    expect(g.createWhenEmpty?.id).toBe(G_CREATE);
    expect(g.createWhenEmpty?.type).toBe("create_instance");
    const values = (g.createWhenEmpty?.propertyDefault ?? []).map((p) => String(p.value));
    expect(values.filter((v) => /^__SUBSTITUTE_P__namedQuery__/.test(v))).toHaveLength(2);
  });

  it("FC10 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a later failing composite step removes the day the find-or-create step created", async () => {
    const g = await load(G_COMPOSITE);
    const noteBefore = fs.getContent(P_NEW);
    const r = await executor.execute(g, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
    expect(fs.getContent(P_NEW)).toBe(noteBefore);
  });

  it("FC11 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 the same grounding without a NamedQueryRunner refuses and creates nothing", async () => {
    const cmd = await resolver.loadCommand(CMD);
    const bare = new GroundingExecutor(fs, fs, new ServiceRegistry());
    const before = fs.getContent(P_NEW);
    const r = await bare.execute(cmd!.grounding, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(r.error).toContain("NamedQueryRunner");
    expect(fs.getContent(P_NEW)).toBe(before);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC12 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a value the query computes (BIND) is a literal scalar, not a missing value", async () => {
    const v = await runner.runScalar(Q_DATE, { currentAsset: iri(P_NEW) });
    expect(v).toEqual({ value: "2026-12-04", kind: "literal" });
    // the same query on a note whose name carries no date: no row, not an empty string
    expect(await runner.runScalar(Q_DATE, { currentAsset: iri(P_NODATE) })).toBeNull();
  });

  it("FC13 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 the frontmatter parser (BDD loader) resolves createWhenEmpty like a composite step", () => {
    const seen: string[] = [];
    const resolveStep = (uid: string): GroundingDefinition => {
      seen.push(uid);
      return { id: uid, label: "", type: "create_instance" } as unknown as GroundingDefinition;
    };
    const g = parseGroundingDefinitionFromFrontmatter(
      G_LINK,
      {
        exocmd__Grounding_type: `[[${PROPERTY_SET_TYPE}]]`,
        exocmd__Grounding_targetProperty: "sample__Note_day",
        exocmd__Grounding_targetValueQuery: `[[${Q_DAY}]]`,
        exocmd__Grounding_createWhenEmpty: `[[${G_CREATE}]]`,
      },
      resolveStep,
    );
    expect(seen).toEqual([G_CREATE]);
    expect(g.createWhenEmpty?.id).toBe(G_CREATE);
  });

  it("FC14 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 createWhenEmpty without targetValueQuery is refused before anything is written", async () => {
    const g = await load(G_NOQUERY);
    const before = fs.getContent(P_NEW);
    const r = await executor.execute(g, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(r.error).toContain("createWhenEmpty requires targetValueQuery");
    expect(fs.getContent(P_NEW)).toBe(before);
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });

  it("FC15 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 createWhenEmpty with a second value source is refused before anything is written", async () => {
    const g = await load(G_MIXED);
    const before = fs.getContent(P_FOUND);
    const r = await executor.execute(g, iri(P_FOUND), P_FOUND);
    expect(r.success).toBe(false);
    expect(r.error).toContain("takes its value from targetValueQuery only");
    expect(fs.getContent(P_FOUND)).toBe(before);
  });

  it("FC17 @req:67f4d6b7-c7a3-4491-8f9c-30251070c018 a create_instance with a namedQuery value and no NamedQueryRunner refuses and creates nothing", async () => {
    const g = await load(G_CREATE);
    const bare = new GroundingExecutor(fs, fs, new ServiceRegistry());
    const r = await bare.execute(g, iri(P_NEW), P_NEW);
    expect(r.success).toBe(false);
    expect(r.error).toContain("namedQuery value requires NamedQueryRunner");
    expect(daysFiles(fs)).toEqual([`${DAYS}/${DAY_UID}.md`]);
  });
});
