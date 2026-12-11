/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — an asset's command-button set
 * computed in core (`resolveCommandButtonSet`): Layer A (binding via the class
 * hierarchy) ∩ Layer B (precondition), with the vault and the precondition host
 * functions coming in through ports.
 *
 * Production shape: markdown → NoteToRDFConverter → InMemoryTripleStore →
 * CommandResolver / PreconditionEvaluator, no mocks of the resolution itself.
 * The byte-identity of the CLI output after the move is axis A3 (CLI suite).
 */
import "reflect-metadata";
import * as yaml from "js-yaml";
import { NoteToRDFConverter } from "../../../src/services/NoteToRDFConverter";
import { InMemoryTripleStore } from "../../../src/infrastructure/rdf/InMemoryTripleStore";
import { installDefaultResolvers } from "../../../src/services/SubstitutionResolverRegistry";
import { PreconditionEvaluator, type EvalContext } from "../../../src/services/PreconditionEvaluator";
import { frozenClock } from "../../../src/services/IClock";
import {
  resolveCommandButtonSet,
  cleanRef,
  extractClasses,
} from "../../../src/services/commandButtonSet";
import { groupCommandButtons } from "../../../src/domain/commands/buttonGroups";
import type {
  IFile,
  IFolder,
  IFrontmatter,
  IVaultAdapter,
} from "../../../src/interfaces/IVaultAdapter";
import type { ILogger } from "../../../src/interfaces/ILogger";

const GT_SERVICE_CALL = "9bf9fc99-ac37-4e51-b9f5-bd920099947c";
const U = (n: number): string => `e11c1111-0000-4000-8000-${String(n).padStart(12, "0")}`;

const CLASS_GADGET = U(1);
const PROTO = U(2);
const PD_MISSING = U(3);
const PROP_LABEL = U(4);
const VALUE_ABSENT = U(5);

/** Minimal in-memory vault: real YAML frontmatter, UID/basename link resolution. */
class MemoryVault implements IVaultAdapter {
  readonly files = new Map<string, string>();
  async read(file: IFile): Promise<string> {
    return this.files.get(file.path) ?? "";
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  getAllFiles(): IFile[] {
    return [...this.files.keys()].map((p) => this.file(p));
  }
  getAbstractFileByPath(path: string): IFile | IFolder | null {
    return this.files.has(path) ? this.file(path) : null;
  }
  async create(path: string, content: string): Promise<IFile> {
    this.files.set(path, content);
    return this.file(path);
  }
  async modify(file: IFile, content: string): Promise<void> {
    this.files.set(file.path, content);
  }
  async delete(file: IFile): Promise<void> {
    this.files.delete(file.path);
  }
  async process(file: IFile, fn: (c: string) => string): Promise<string> {
    const next = fn(this.files.get(file.path) ?? "");
    this.files.set(file.path, next);
    return next;
  }
  async rename(): Promise<void> {}
  async updateLinks(): Promise<void> {}
  async createFolder(): Promise<void> {}
  getDefaultNewFileParent(): IFolder | null {
    return null;
  }
  getFrontmatter(file: IFile): IFrontmatter | null {
    const m = (this.files.get(file.path) ?? "").match(/^---\n([\s\S]*?)\n---/);
    return m ? ((yaml.load(m[1]) as IFrontmatter) ?? null) : null;
  }
  async updateFrontmatter(): Promise<void> {}
  getFirstLinkpathDest(linkpath: string): IFile | null {
    const bare = linkpath.split("|")[0];
    for (const p of this.files.keys()) {
      const base = p.split("/").pop()!.replace(/\.md$/, "");
      if (base === bare || p === bare || p === `${bare}.md`) return this.file(p);
    }
    return null;
  }
  private file(path: string): IFile {
    const name = path.split("/").pop()!;
    const parent = path.split("/").slice(0, -1).join("/");
    return {
      path,
      name,
      basename: name.replace(/\.md$/, ""),
      extension: "md",
      parent: parent ? { path: parent, name: parent.split("/").pop()! } : null,
    } as IFile;
  }
}

const fm = (o: Record<string, unknown>, body = ""): string =>
  `---\n${yaml.dump(o, { lineWidth: -1 })}---\n${body}`;

interface Cmd {
  n: number;
  label: string;
  cliName?: string;
  category?: string;
  hostFunction?: string;
  sparqlAsk?: string;
  order: number;
  propertyDefault?: boolean;
}

const COMMANDS: Cmd[] = [
  { n: 101, label: "Plain", cliName: "plain", category: "status", order: 10 },
  { n: 102, label: "No Slug", category: "maintenance", order: 20 },
  { n: 103, label: "Port False", cliName: "port-false", hostFunction: "portFalse", order: 30 },
  { n: 104, label: "Unregistered", cliName: "unregistered", hostFunction: "notRegisteredAnywhere", order: 40 },
  { n: 105, label: "Override Builtin", cliName: "override", hostFunction: "hasUidFilename", order: 50 },
  { n: 106, label: "Builtin Default", cliName: "builtin", hostFunction: "hasNonUidFilename", order: 60 },
  { n: 107, label: "Ask False", cliName: "ask-false", category: "status", sparqlAsk: 'ASK { $target <https://exocortex.my/ontology/exo#Asset_label> "nope" }', order: 70 },
  { n: 108, label: "Recorder", cliName: "recorder", hostFunction: "recorder", order: 80, propertyDefault: true },
];

function seed(vault: MemoryVault, targetPath: string): void {
  const put = (path: string, o: Record<string, unknown>, body = ""): void => {
    vault.files.set(path, fm(o, body));
  };
  put(`${CLASS_GADGET}.md`, {
    exo__Asset_uid: CLASS_GADGET,
    exo__Asset_label: "test__Gadget",
    exo__Instance_class: ["[[exo__Class]]"],
  });
  put(`${PROTO}.md`, {
    exo__Asset_uid: PROTO,
    exo__Asset_label: "Gadget prototype",
    exo__Instance_class: [`[[${CLASS_GADGET}]]`],
  });
  put(`${PROP_LABEL}.md`, {
    exo__Asset_uid: PROP_LABEL,
    exo__Asset_label: "exo__Asset_label",
    exo__Instance_class: ["[[exo__Property]]"],
  });
  put(`${PD_MISSING}.md`, {
    exo__Asset_uid: PD_MISSING,
    exo__Asset_label: "PD with an absent value",
    exo__Instance_class: ["[[exocmd__PropertyDefault]]"],
    exocmd__PropertyDefault_property: `[[${PROP_LABEL}]]`,
    exocmd__PropertyDefault_value: `[[${VALUE_ABSENT}]]`,
  });
  for (const c of COMMANDS) {
    const g = U(c.n + 1000);
    const b = U(c.n + 2000);
    const p = U(c.n + 3000);
    put(`${g}.md`, {
      exo__Asset_uid: g,
      exo__Asset_label: `${c.label} grounding`,
      exo__Instance_class: ["[[exocmd__Grounding]]"],
      exocmd__Grounding_type: `[[${GT_SERVICE_CALL}]]`,
      exocmd__Grounding_serviceId: "noop",
      ...(c.propertyDefault ? { exocmd__Grounding_propertyDefault: `[[${PD_MISSING}]]` } : {}),
    });
    const cmd: Record<string, unknown> = {
      exo__Asset_uid: U(c.n),
      exo__Asset_label: c.label,
      exo__Instance_class: ["[[exocmd__Command]]"],
      exocmd__Command_grounding: `[[${g}|g]]`,
    };
    if (c.cliName) cmd.exocmd__Command_cliName = c.cliName;
    if (c.category) cmd.exocmd__Command_category = c.category;
    if (c.hostFunction || c.sparqlAsk) {
      put(`${p}.md`, {
        exo__Asset_uid: p,
        exo__Asset_label: `${c.label} precondition`,
        exo__Instance_class: ["[[exocmd__Precondition]]"],
        ...(c.hostFunction ? { exocmd__Precondition_hostFunction: c.hostFunction } : {}),
        ...(c.sparqlAsk ? { exocmd__Precondition_sparqlAsk: c.sparqlAsk } : {}),
      });
      cmd.exocmd__Command_precondition = `[[${p}|p]]`;
    }
    put(`${U(c.n)}.md`, cmd);
    put(`${b}.md`, {
      exo__Asset_uid: b,
      exo__Asset_label: `binding ${c.label}`,
      exo__Instance_class: ["[[exocmd__CommandBinding]]"],
      exocmd__CommandBinding_command: `[[${U(c.n)}]]`,
      exocmd__CommandBinding_targetClass: "test__Gadget",
      exocmd__CommandBinding_position: "inline",
      exocmd__CommandBinding_order: c.order,
    });
  }
  put(targetPath, {
    exo__Asset_uid: U(9),
    exo__Asset_label: "The gadget",
    exo__Instance_class: [`[[${CLASS_GADGET}]]`],
    exo__Asset_prototype: [`[[${PROTO}]]`],
  });
}

async function storeOf(vault: MemoryVault): Promise<InMemoryTripleStore> {
  installDefaultResolvers();
  const store = new InMemoryTripleStore();
  await store.addAll(await new NoteToRDFConverter(vault).convertVault());
  return store;
}

const silentLogger = (): ILogger & { warns: string[] } => {
  const warns: string[] = [];
  return {
    warns,
    debug: () => undefined,
    info: () => undefined,
    warn: (m: string) => {
      warns.push(m);
    },
    error: () => undefined,
  };
};

describe("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 resolveCommandButtonSet — the button set in core", () => {
  const TARGET = `a/b/${U(9)}.md`;
  let vault: MemoryVault;
  let store: InMemoryTripleStore;
  let seen: EvalContext[];

  beforeEach(async () => {
    vault = new MemoryVault();
    seed(vault, TARGET);
    store = await storeOf(vault);
    seen = [];
  });

  const run = (extra: Partial<Parameters<typeof resolveCommandButtonSet>[0]> = {}) =>
    resolveCommandButtonSet({
      tripleStore: store,
      vault,
      targetPath: TARGET,
      hostFunctions: {
        portFalse: () => false,
        hasUidFilename: () => false,
        recorder: (ctx) => {
          seen.push(ctx);
          return true;
        },
      },
      logger: silentLogger(),
      ...extra,
    });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K1 visible and hidden partition the bound commands, in resolver order, with cliName and category", async () => {
    const set = await run();
    expect(set.target).toBe(TARGET);
    expect(set.classes).toEqual([CLASS_GADGET, "test__Gadget"]);
    expect(set.prototype).toBe(PROTO);
    expect(set.visible.map((b) => b.label)).toEqual(["Plain", "No Slug", "Unregistered", "Recorder"]);
    expect(set.visible[0]).toEqual({ id: U(101), label: "Plain", cliName: "plain", category: "status" });
    expect(set.visible[1]).toEqual({ id: U(102), label: "No Slug", cliName: null, category: "maintenance" });
    expect(set.visible[2].category).toBeNull();
    expect(set.hidden.map((b) => [b.label, b.reason])).toEqual([
      ["Port False", "precondition-false"],
      ["Override Builtin", "precondition-false"],
      ["Builtin Default", "precondition-false"],
      ["Ask False", "precondition-false"],
    ]);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K2 host functions come through the port: registered after the built-in ones, an unregistered name is fail-open", async () => {
    // Without the port: portFalse / recorder unregistered → fail-open (visible);
    // the built-in hasUidFilename is true on a UID-named file.
    const bare = await resolveCommandButtonSet({ tripleStore: store, vault, targetPath: TARGET });
    expect(bare.visible.map((b) => b.label)).toEqual([
      "Plain", "No Slug", "Port False", "Unregistered", "Override Builtin", "Recorder",
    ]);
    expect(bare.hidden.map((b) => b.label)).toEqual(["Builtin Default", "Ask False"]);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K3 a host function sees the target's path, basename, folder and uid", async () => {
    await run();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      filePath: TARGET,
      fileBasename: U(9),
      currentFolder: "a/b",
      assetUid: U(9),
    });

    const rootVault = new MemoryVault();
    seed(rootVault, `${U(9)}.md`);
    seen = [];
    await resolveCommandButtonSet({
      tripleStore: await storeOf(rootVault),
      vault: rootVault,
      targetPath: `${U(9)}.md`,
      hostFunctions: { recorder: (ctx) => (seen.push(ctx), true) },
      clock: frozenClock("2026-12-11T00:00:00Z"),
    });
    expect(seen[0].currentFolder).toBe("");
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K4 an evaluation that throws hides the command (fail-closed)", async () => {
    const original = PreconditionEvaluator.prototype.evaluate;
    const spy = jest
      .spyOn(PreconditionEvaluator.prototype, "evaluate")
      .mockImplementation(async function (this: PreconditionEvaluator, pre, target, ctx) {
        if (pre?.hostFunction === "notRegisteredAnywhere") throw new Error("boom");
        return original.call(this, pre, target, ctx);
      });
    try {
      const set = await run();
      expect(set.hidden.map((b) => b.label)).toContain("Unregistered");
      expect(set.visible.map((b) => b.label)).not.toContain("Unregistered");
    } finally {
      spy.mockRestore();
    }
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K5 the resolver's diagnostics reach the logger port", async () => {
    const logger = silentLogger();
    await run({ logger });
    expect(logger.warns.join("\n")).toContain(VALUE_ABSENT);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K6 a target the vault port does not know binds through the store only", async () => {
    const set = await resolveCommandButtonSet({ tripleStore: store, vault, targetPath: "no/such.md" });
    expect(set.classes).toEqual([]);
    expect(set.prototype).toBeNull();
    expect(set.visible).toEqual([]);
    expect(set.hidden).toEqual([]);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K7 A2: the union of the groups is the visible set; a hidden command is in no group", async () => {
    const set = await run();
    const grouped = groupCommandButtons(set.visible).flatMap((g) => g.buttons.map((b) => b.id));
    expect([...grouped].sort()).toEqual(set.visible.map((b) => b.id).sort());
    for (const h of set.hidden) expect(grouped).not.toContain(h.id);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 K8 frontmatter refs: scalar or single-item list, alias stripped, empty → null; classes deduplicated", () => {
    expect(cleanRef("[[abc|Alias]]")).toBe("abc");
    expect(cleanRef(["[[abc]]"])).toBe("abc");
    expect(cleanRef("  ")).toBeNull();
    expect(cleanRef(42)).toBeNull();
    expect(extractClasses(null)).toEqual([]);
    expect(extractClasses({ exo__Instance_class: "[[a]]" })).toEqual(["a"]);
    expect(extractClasses({ exo__Instance_class: ["[[a]]", "[[a|x]]", "[[b]]"] })).toEqual(["a", "b"]);
    expect(extractClasses({ exo__Instance_class: 7 })).toEqual([]);
  });
});
