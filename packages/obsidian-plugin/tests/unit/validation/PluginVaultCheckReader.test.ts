/**
 * PluginVaultCheckReader + listOntologyCandidates tests (RFC f402002b, M1.5
 * plugin half). The reader builds the warm asset array from the metadataCache
 * source (skipping paths with no cache entry) and omits the SHACL/DAG runner
 * thunks (M2-deferred → enabling them is fail-loud, not a silent skip).
 */
import {
  PluginVaultCheckReader,
  listOntologyCandidates,
  type WarmVaultSource,
} from "../../../src/infrastructure/adapters/PluginVaultCheckReader";
import {
  VaultCheckRunner,
  createDefaultCheckRegistry,
  CHECK_ID_FILENAME_UID,
  CHECK_ID_BROKEN_LINKS,
  type VaultAssetRecord,
} from "@kitelev/exocortex-core";

function source(
  fm: Record<string, Record<string, unknown> | undefined>,
): WarmVaultSource {
  return {
    listMarkdownPaths: () => Object.keys(fm),
    frontmatterOf: (p) => fm[p],
  };
}

describe("PluginVaultCheckReader", () => {
  it("builds the warm asset array from the metadataCache source, skipping no-cache paths, and omits SHACL/DAG runners — @req:807a8a6d-95d4-49a3-90b0-5e2b8d330d32", async () => {
    const reader = new PluginVaultCheckReader(
      source({
        "a/x.md": { exo__Asset_uid: "x" },
        "a/y.md": undefined, // no cache entry yet → skipped (warm-only)
        "a/z.md": { exo__Asset_uid: "z" },
      }),
    );
    const ctx = await reader.read();

    expect(ctx.assets.map((a) => a.path)).toEqual(["a/x.md", "a/z.md"]);
    // SHACL/DAG deferred to M2 → no thunks → the runner reports them fail-loud
    expect(ctx.runShacl).toBeUndefined();
    expect(ctx.runDag).toBeUndefined();
  });

  it("passes through an injected SHACL runner seam when provided (M2 wiring point)", async () => {
    const runShacl = jest.fn().mockResolvedValue([]);
    const reader = new PluginVaultCheckReader(source({}), runShacl);
    const ctx = await reader.read();
    expect(ctx.runShacl).toBe(runShacl);
  });
});

describe("filename-uid through the warm plugin reader (RFC dc99ef69 parity)", () => {
  it("P1 @req:f1d250e9-5fd5-49ff-97a1-708738ab5d3e through the default registry, the metadataCache-built context flags exactly the UUID-named file with another uid (the CLI V1/V2 cases; the case-only member sits at another path)", async () => {
    const NAME_UID = "2222abcd-3333-4444-8555-66666666cccc";
    const OTHER_UID = "7777dcba-6666-4555-8444-3333333ddddd";
    // The cases of the CLI axes V1 + V2, as the metadataCache would surface them.
    const reader = new PluginVaultCheckReader(
      source({
        [`notes/${NAME_UID}.md`]: { exo__Asset_uid: OTHER_UID },
        "pn/2026-12-02.md": { exo__Asset_uid: OTHER_UID },
        "period/2026-W49.md": { exo__Asset_uid: NAME_UID },
        "legacy/idx-rules.md": { exo__Asset_uid: OTHER_UID },
        [`other/${OTHER_UID}.md`]: { exo__Asset_uid: OTHER_UID.toUpperCase() },
      }),
    );
    const ctx = await reader.read();
    const report = await new VaultCheckRunner(createDefaultCheckRegistry()).runWithContext(ctx, [
      CHECK_ID_FILENAME_UID,
    ]);
    expect(report.results).toHaveLength(1);
    expect(report.results[0].label).toBe("filename-uid");
    expect(report.results[0].status).toBe("fail");
    expect(report.results[0].findings.map((f) => f.path)).toEqual([`notes/${NAME_UID}.md`]);
  });
});

describe("broken-links through the warm plugin reader (RFC dc99ef69 step 2 parity)", () => {
  const ONTO_UID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const GONE_UID = "9999fedc-8888-4777-8666-4444444bbbbb";
  // The notes of the CLI axis L1 (validate-vault.integration.test.ts), as
  // vault.getFiles() + vault.cachedRead surface them (hidden folders are not
  // listed by Obsidian).
  const texts: Record<string, string> = {
    [`ontology/${ONTO_UID}.md`]: `---\nexo__Asset_uid: ${ONTO_UID}\n---\n`,
    "notes/src.md": [
      "---",
      `exo__Asset_relates: "[[${ONTO_UID}]]"`,
      "---",
      `[[${ONTO_UID}#Heading]] ![[img 1.png]] [[#local]]`,
      "```",
      `[[${GONE_UID}]]`,
      "```",
      `[[${GONE_UID}]] [[hidden-note]]`,
      "",
    ].join("\n"),
  };
  const frontmatter: Record<string, Record<string, unknown>> = {
    [`ontology/${ONTO_UID}.md`]: { exo__Asset_uid: ONTO_UID },
    "notes/src.md": { exo__Asset_relates: `[[${ONTO_UID}]]` },
  };

  it("P4 @req:58d05ded-cc00-4a2f-b32a-6869d0902b06 the plugin context (getFiles + cachedRead) names the same findings as the CLI axis L1", async () => {
    const reader = new PluginVaultCheckReader({
      listMarkdownPaths: () => Object.keys(texts),
      frontmatterOf: (p) => frontmatter[p],
      listAllPaths: () => [...Object.keys(texts), "files/img 1.png"],
      readMarkdown: async (p) => texts[p],
    });
    const report = await new VaultCheckRunner(createDefaultCheckRegistry()).runWithContext(
      await reader.read(),
      [CHECK_ID_BROKEN_LINKS],
    );
    expect(report.results[0].status).toBe("fail");
    expect(report.results[0].findings.map((f) => [f.path, f.link, f.kind])).toEqual([
      ["notes/src.md", GONE_UID, "uuid"],
      ["notes/src.md", "hidden-note", "text"],
    ]);
  });

  it("P5 @req:58d05ded-cc00-4a2f-b32a-6869d0902b06 a source without the file listing gives no link source — broken-links errors instead of passing", async () => {
    const ctx = await new PluginVaultCheckReader(source({ "a/x.md": {} })).read();
    expect(ctx.links).toBeUndefined();
    const report = await new VaultCheckRunner(createDefaultCheckRegistry()).runWithContext(ctx, [
      CHECK_ID_BROKEN_LINKS,
    ]);
    expect(report.results[0].status).toBe("error");
  });
});

describe("listOntologyCandidates", () => {
  const assets: VaultAssetRecord[] = [
    // the ontology anchor (self-referential isDefinedBy)
    {
      path: "assetspaces/exo/exo/onto.md",
      frontmatter: {
        exo__Asset_uid: "onto-1",
        exo__Asset_label: "$exo",
        exo__Asset_isDefinedBy: "[[onto-1]]",
      },
    },
    // an instance pointing at the anchor
    {
      path: "assetspaces/exo/exo/inst.md",
      frontmatter: {
        exo__Asset_uid: "inst-1",
        exo__Asset_label: "Some class",
        exo__Asset_isDefinedBy: "[[onto-1]]",
      },
    },
    // an instance pointing at an UNRESOLVABLE (cross-vault) anchor → not a candidate
    {
      path: "assetspaces/x/y/orphan.md",
      frontmatter: {
        exo__Asset_uid: "orphan-1",
        exo__Asset_label: "Orphan",
        exo__Asset_isDefinedBy: "[[missing-anchor]]",
      },
    },
  ];

  it("lists ontologies that anchor a co-location group (resolvable isDefinedBy targets) with label + folder — @req:0b7ce59c-0486-45b7-94a4-66f266484b1f", () => {
    const candidates = listOntologyCandidates(assets);
    expect(candidates).toEqual([
      { uid: "onto-1", label: "$exo", folder: "assetspaces/exo/exo" },
    ]);
  });

  it("returns no candidates when nothing resolves (e.g. all anchors cross-vault)", () => {
    const candidates = listOntologyCandidates([assets[2]]);
    expect(candidates).toEqual([]);
  });
});
