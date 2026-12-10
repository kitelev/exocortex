import * as yaml from "js-yaml";
import { classifySpaceDeclaration, type YamlCodec } from "@kitelev/exocortex-core";
import type { App } from "obsidian";
import {
  RegisterForSyncCommand,
  RegisterForSyncRefusal,
  collectPackOntologies,
  registrablePacks,
  type RegisterForSyncDeps,
} from "../../../../src/infrastructure/adapters/RegisterForSyncCommand";
import { collectSyncRepoSpecs } from "../../../../src/infrastructure/adapters/SyncDepsFactory";
import { InMemoryAdapter, makeApp } from "../../sync/syncTestHelpers";
import { GITHUB_DEFAULT_BINDING } from "../../../../src/infrastructure/adapters/SyncHostBinding";

const UID = "11111111-2222-4333-8444-555555555555";
const NOW = "2026-06-28T15:00:00+05:00";

/** Same CORE_SCHEMA codec the plugin wires in production (coreSchemaYamlCodec). */
const codec: YamlCodec = {
  parse: (t) => yaml.load(t, { schema: yaml.CORE_SCHEMA }),
  stringify: (v) => yaml.dump(v, { schema: yaml.CORE_SCHEMA, lineWidth: -1 }),
};

interface Written {
  mountPath: string;
  fileName: string;
  content: string;
}

interface Harness {
  cmd: RegisterForSyncCommand;
  written: Written[];
  notices: string[];
  reindexCalls: number;
  deps: RegisterForSyncDeps;
}

function makeCmd(opts: {
  packs?: string[];
  pick?: string | null;
  ownership?: boolean | null;
  hasDescriptor?: boolean;
  writeThrows?: boolean;
} = {}): Harness {
  const written: Written[] = [];
  const notices: string[] = [];
  let reindexCalls = 0;
  const deps: RegisterForSyncDeps = {
    collectMountedPacks: async () => ({
      binding: GITHUB_DEFAULT_BINDING,
      mountedNotDeclared: opts.packs ?? ["assetspaces/kitelev/exoas-foo"],
    }),
    pickPack: async () => opts.pick ?? null,
    probeOwnership: async () =>
      opts.ownership === undefined ? null : opts.ownership,
    ...(opts.hasDescriptor !== undefined
      ? { hasDescriptor: async () => opts.hasDescriptor! }
      : {}),
    newUid: () => UID,
    now: () => NOW,
    codec,
    writeDescriptor: async (mountPath, fileName, content) => {
      if (opts.writeThrows) throw new Error("EACCES: read-only folder");
      written.push({ mountPath, fileName, content });
    },
    notify: (m) => notices.push(m),
    onMaterialized: async () => {
      reindexCalls++;
    },
  };
  return { cmd: new RegisterForSyncCommand(deps), written, notices, reindexCalls: 0, deps };
}

/** Parse the frontmatter object out of a written descriptor file. */
function parseFrontmatter(content: string): Record<string, unknown> {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (m === null) throw new Error("no frontmatter block");
  return yaml.load(m[1], { schema: yaml.CORE_SCHEMA }) as Record<string, unknown>;
}

// RFC abf58840 Ф5 — the command writes a GitHub source and probes with the
// GitHub PAT, so a vault bound to another host is refused before any of it.
describe("Register for sync on a vault bound to another host (req de7e45bc)", () => {
  const GITLAB = { host: "gitlab.example.org", platform: "gitlab" as const, expectedHostSource: "device" as const };
  const PACKS = ["assetspaces/someone/pack"];

  it("RS1 @req:de7e45bc-12bf-40db-83b5-a47e429fa782 registrablePacks passes the github.com set through and refuses any other host", () => {
    expect(registrablePacks({ binding: GITHUB_DEFAULT_BINDING, mountedNotDeclared: PACKS })).toEqual(PACKS);
    expect(() => registrablePacks({ binding: GITLAB, mountedNotDeclared: PACKS })).toThrow(RegisterForSyncRefusal);
    expect(() => registrablePacks({ binding: GITLAB, mountedNotDeclared: PACKS })).toThrow(
      "this vault syncs with gitlab.example.org, and the plugin registers only github.com packs — connect a GitLab pack with the CLI (assetspace-add --platform gitlab)",
    );
  });

  it("RS2 @req:de7e45bc-12bf-40db-83b5-a47e429fa782 the refusal is shown as is — no probe, no write, not an inspection failure", async () => {
    const probe = jest.fn(async () => true);
    const h = makeCmd();
    h.deps.collectMountedPacks = async () => ({ binding: GITLAB, mountedNotDeclared: PACKS });
    h.deps.probeOwnership = probe;
    await new RegisterForSyncCommand(h.deps).invoke();
    expect(h.notices).toEqual([
      "Register for sync: this vault syncs with gitlab.example.org, and the plugin registers only github.com packs — connect a GitLab pack with the CLI (assetspace-add --platform gitlab)",
    ]);
    expect(probe).not.toHaveBeenCalled();
    expect(h.written).toEqual([]);
  });
});

describe("RegisterForSyncCommand (#3707)", () => {
  it("@req:f3465725-b02d-4d20-b05a-69881a783552 writes a descriptor that the REAL ExoSync discriminator enumerates into the sync set", async () => {
    // Revert-verify binding: the command writes the descriptor; we feed exactly
    // that descriptor through the genuine sync-set discriminator
    // (classifySpaceDeclaration). With the descriptor builder in place this is a
    // sync candidate (pack ENTERS the materialized set, GREEN); reverting the
    // builder (omit instance_class / _source) makes it a non-sync-unit (pack
    // stays OUT, RED). al-3707-register-sync, 2026-06-28.
    const h = makeCmd({ packs: ["assetspaces/kitelev/exoas-foo"] });
    await h.cmd.invoke();

    expect(h.written).toHaveLength(1);
    const w = h.written[0];
    expect(w.mountPath).toBe("assetspaces/kitelev/exoas-foo");
    expect(w.fileName).toBe(`${UID}.md`);

    const fm = parseFrontmatter(w.content);
    const verdict = classifySpaceDeclaration(
      fm,
      `${w.mountPath}/${w.fileName}`,
    );
    expect(verdict.kind).toBe("candidate");
    if (verdict.kind === "candidate") {
      // The pack is now in the materialized sync set under its derived repoKey.
      expect(verdict.candidate.spec.repoKey).toBe("kitelev/exoas-foo#main");
      expect(verdict.candidate.spec.localPath).toBe(
        "assetspaces/kitelev/exoas-foo",
      );
    }
  });

  it("auto-fills the source URL from the canonical Maven mount path", async () => {
    const h = makeCmd({ packs: ["assetspaces/kitelev/exoas-bar"] });
    await h.cmd.invoke();
    const fm = parseFrontmatter(h.written[0].content);
    expect(fm["exo__AssetSpace_source"]).toBe(
      "https://github.com/kitelev/exoas-bar",
    );
  });

  it("HONESTLY refuses a non-canonical (un-derivable) mount path — no write, no false success", async () => {
    // A flat / non-`assetspaces/<owner>/<repo>` folder has no determinable GitHub
    // source; registering it would write a descriptor whose derived localPath
    // could not match the folder, so it would never sync — refuse instead.
    let reindexed = 0;
    const h = makeCmd({ packs: ["assetspaces/legacyflat"] });
    h.deps.onMaterialized = async () => {
      reindexed++;
    };
    await h.cmd.invoke();
    expect(h.written).toHaveLength(0);
    expect(reindexed).toBe(0);
    expect(h.notices.join("\n")).toMatch(/cannot be determined|cannot register/);
  });

  it("reindexes after a successful write", async () => {
    let reindexed = 0;
    const h = makeCmd();
    h.deps.onMaterialized = async () => {
      reindexed++;
    };
    await h.cmd.invoke();
    expect(reindexed).toBe(1);
  });

  it("OWNED pack → claims pull AND push", async () => {
    const h = makeCmd({ ownership: true });
    await h.cmd.invoke();
    expect(h.notices.join("\n")).toMatch(/pull AND push/);
  });

  it("READ-ONLY pack → pull-only warning, never a push claim", async () => {
    const h = makeCmd({ ownership: false });
    await h.cmd.invoke();
    const joined = h.notices.join("\n");
    expect(joined).toMatch(/pull-only/);
    expect(joined).not.toMatch(/pull AND push/);
  });

  it("UNKNOWN ownership (no token) → set-a-token nudge", async () => {
    const h = makeCmd({ ownership: null });
    await h.cmd.invoke();
    expect(h.notices.join("\n")).toMatch(/Set a GitHub token/);
  });

  it("nothing to register → notice, no write, no reindex", async () => {
    let reindexed = 0;
    const h = makeCmd({ packs: [] });
    h.deps.onMaterialized = async () => {
      reindexed++;
    };
    await h.cmd.invoke();
    expect(h.written).toHaveLength(0);
    expect(reindexed).toBe(0);
    expect(h.notices.join("\n")).toMatch(/nothing to do/);
  });

  it("multiple packs → uses the picker; cancel writes nothing", async () => {
    const h = makeCmd({
      packs: ["assetspaces/kitelev/exoas-a", "assetspaces/kitelev/exoas-b"],
      pick: null, // user cancels
    });
    await h.cmd.invoke();
    expect(h.written).toHaveLength(0);
  });

  it("multiple packs → registers the picked one", async () => {
    const h = makeCmd({
      packs: ["assetspaces/kitelev/exoas-a", "assetspaces/kitelev/exoas-b"],
      pick: "assetspaces/kitelev/exoas-b",
    });
    await h.cmd.invoke();
    expect(h.written).toHaveLength(1);
    expect(h.written[0].mountPath).toBe("assetspaces/kitelev/exoas-b");
    const fm = parseFrontmatter(h.written[0].content);
    expect(fm["exo__AssetSpace_namespace"]).toBe("b");
  });

  it("read-only FOLDER (write throws) → warns and does NOT reindex", async () => {
    let reindexed = 0;
    const h = makeCmd({ writeThrows: true });
    h.deps.onMaterialized = async () => {
      reindexed++;
    };
    await h.cmd.invoke();
    expect(h.written).toHaveLength(0);
    expect(reindexed).toBe(0);
    expect(h.notices.join("\n")).toMatch(/could not write the descriptor/);
  });

  it("already-registered pack (hasDescriptor) → skips the write", async () => {
    const h = makeCmd({ hasDescriptor: true });
    await h.cmd.invoke();
    expect(h.written).toHaveLength(0);
    expect(h.notices.join("\n")).toMatch(/already has a descriptor/);
  });
});

// ems__Bug fef098dc — the descriptor is anchored to the pack's own ontology and
// written into that ontology's folder; without one, the SELF-anchor fallback.
describe("Register for sync anchors the descriptor to the pack ontology (ems__Bug fef098dc)", () => {
  const ONTO = "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f";
  const MOUNT = "assetspaces/kitelev/exoas-foo";
  const ONTO_FOLDER = `${MOUNT}/foo`;
  const ontologyFm = (uid: string): Record<string, unknown> => ({
    exo__Asset_uid: uid,
    exo__Asset_isDefinedBy: `[[${uid}]]`,
    exo__Instance_class: ["[[829b9b3b-6fc3-4276-be6a-27d3398c012e]]"],
    exo__Asset_label: "$foo",
  });

  it("R1 @req:f3465725-b02d-4d20-b05a-69881a783552 one eligible ontology ⇒ anchored to it, written into its folder, no fallback warning", async () => {
    const h = makeCmd({ packs: [MOUNT], ownership: true });
    const app = makeApp({
      adapter: new InMemoryAdapter(),
      mdFiles: [{ path: `${ONTO_FOLDER}/${ONTO}.md` }, { path: "elsewhere/x.md" }],
      frontmatters: new Map([[`${ONTO_FOLDER}/${ONTO}.md`, ontologyFm(ONTO)]]),
    });
    h.deps.listPackOntologies = async (mountPath) =>
      collectPackOntologies(app, mountPath);
    await new RegisterForSyncCommand(h.deps).invoke();

    expect(h.written).toHaveLength(1);
    expect(h.written[0].mountPath).toBe(ONTO_FOLDER);
    const fm = parseFrontmatter(h.written[0].content);
    expect(fm["exo__Asset_isDefinedBy"]).toBe(`[[${ONTO}]]`);
    expect(h.notices.join("\n")).not.toMatch(/anchored to itself/);
    expect(h.notices.join("\n")).toMatch(/pull AND push/);
  });

  it("R2 @req:f3465725-b02d-4d20-b05a-69881a783552 no eligible ontology ⇒ SELF-anchor at the pack root, registered, and the notice names the cause", async () => {
    const excludedFm = { ...ontologyFm(ONTO), exo__Ontology_admits: ["[[1c2d3e4f-5061-4728-9930-4b5c6d7e8f90]]"] };
    const cases: Array<[string, RegisterForSyncDeps["listPackOntologies"], string]> = [
      ["unreadable (throws)", async () => {
        throw new Error("metadata cache unavailable");
      }, "The pack's ontologies could not be read, so the descriptor is anchored to itself at the pack root, and schema validation will flag it."],
      ["unreadable (no listing)", undefined, "The pack's ontologies could not be read, so the descriptor is anchored to itself at the pack root, and schema validation will flag it."],
      ["none", async () => [], "The pack has no ontology of its own, so the descriptor is anchored to itself at the pack root, and schema validation will flag it until the pack has one."],
      ["excluded", async (m) => collectPackOntologies(makeApp({
        adapter: new InMemoryAdapter(),
        mdFiles: [{ path: `${m}/foo/${ONTO}.md` }],
        frontmatters: new Map([[`${m}/foo/${ONTO}.md`, excludedFm]]),
      }), m), "Every ontology in the pack declares an exo__Ontology_admits list without exo__AssetSpace, so the descriptor is anchored to itself at the pack root, and schema validation will flag it."],
      ["ambiguous", async (m) => [
        { uid: ONTO, folder: `${m}/a`, admitsAssetSpace: true },
        { uid: "1c2d3e4f-5061-4728-9930-4b5c6d7e8f90", folder: `${m}/b`, admitsAssetSpace: true },
      ], `The pack has 2 ontologies the descriptor could be anchored to and no single one in ${MOUNT}/foo, so the descriptor is anchored to itself at the pack root, and schema validation will flag it.`],
    ];
    for (const [label, list, sentence] of cases) {
      const h = makeCmd({ packs: [MOUNT], ownership: true });
      h.deps.listPackOntologies = list;
      await new RegisterForSyncCommand(h.deps).invoke();
      expect([label, h.written.length, h.written[0]?.mountPath]).toEqual([label, 1, MOUNT]);
      const fm = parseFrontmatter(h.written[0].content);
      expect([label, fm["exo__Asset_isDefinedBy"]]).toEqual([label, `[[${UID}]]`]);
      expect([label, h.notices]).toEqual([
        label,
        [`Registered kitelev/exoas-foo for sync. ${sentence} Your edits in it will now pull AND push.`],
      ]);
    }
  });

  it("R3 @req:f3465725-b02d-4d20-b05a-69881a783552 a descriptor in the ontology subfolder enters the REAL sync set and leaves mountedNotDeclared", async () => {
    const adapter = new InMemoryAdapter();
    adapter.mkdirAll(ONTO_FOLDER);
    const mdFiles: Array<{ path: string }> = [{ path: `${ONTO_FOLDER}/${ONTO}.md` }];
    const frontmatters = new Map<string, Record<string, unknown>>([
      [`${ONTO_FOLDER}/${ONTO}.md`, ontologyFm(ONTO)],
    ]);
    const app = makeApp({ adapter, mdFiles, frontmatters });

    const before = await collectSyncRepoSpecs(app as unknown as App);
    expect(before.mountedNotDeclared).toEqual([MOUNT]);

    const h = makeCmd();
    h.deps.collectMountedPacks = () => collectSyncRepoSpecs(app as unknown as App);
    h.deps.listPackOntologies = async (mountPath) =>
      collectPackOntologies(app, mountPath);
    h.deps.writeDescriptor = async (folder, fileName, content) => {
      const path = `${folder}/${fileName}`;
      await adapter.write(path, content); // real adapter: fails if folder is absent
      mdFiles.push({ path });
      frontmatters.set(path, parseFrontmatter(content));
    };
    await new RegisterForSyncCommand(h.deps).invoke();

    expect(mdFiles.map((f) => f.path)).toContain(`${ONTO_FOLDER}/${UID}.md`);
    const after = await collectSyncRepoSpecs(app as unknown as App);
    expect(after.mountedNotDeclared).toEqual([]);
    expect(after.specs.map((s) => s.localPath)).toEqual([MOUNT]);
    expect(after.specs.map((s) => s.repoKey)).toEqual(["kitelev/exoas-foo#main"]);
  });
});
