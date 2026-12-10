import {
  buildAssetSpaceDescriptor,
  deriveAssetSpaceNamespace,
  classifySpaceDeclaration,
  readPackOntologyCandidate,
  selectPackAnchorOntology,
  type PackOntologyCandidate,
} from "../../../../src/index";

describe("registerForSync — buildAssetSpaceDescriptor (#3707)", () => {
  const UID = "f3465725-b02d-4d20-b05a-69881a783552";
  const CREATED = "2026-06-28T14:30:00+05:00";

  it("builds a uid-named exo__AssetSpace descriptor with self-anchor, source, namespace", () => {
    const d = buildAssetSpaceDescriptor({
      uid: UID,
      sourceUrl: "https://github.com/kitelev/exoas-pmbok",
      createdAt: CREATED,
    });
    expect(d).not.toBeNull();
    expect(d!.fileName).toBe(`${UID}.md`);
    const fm = d!.frontmatter;
    expect(fm["exo__Asset_uid"]).toBe(UID);
    // SELF-anchor isDefinedBy → descriptor stays co-located in the pack folder.
    expect(fm["exo__Asset_isDefinedBy"]).toBe(`[[${UID}]]`);
    expect(fm["exo__Instance_class"]).toEqual([
      "[[73bd00e4-ccc0-4f3f-b20d-c4388c4588fb]]",
    ]);
    expect(fm["exo__AssetSpace_source"]).toBe(
      "https://github.com/kitelev/exoas-pmbok",
    );
    expect(fm["exo__AssetSpace_namespace"]).toBe("pmbok");
    expect(fm["exo__Asset_label"]).toBe("kitelev/exoas-pmbok");
    expect(fm["exo__Asset_createdAt"]).toBe(CREATED);
    expect(fm["aliases"]).toEqual(["$pmbok AssetSpace"]);
    expect(d!.body).toContain("registered for ExoSync");
  });

  it("is recognised by the REAL ExoSync discriminator as a sync candidate", () => {
    // The genuine end-to-end claim: a descriptor this builder produces makes the
    // pack sync-eligible per classifySpaceDeclaration (the sync-set discriminator).
    const d = buildAssetSpaceDescriptor({
      uid: UID,
      sourceUrl: "https://github.com/kitelev/exoas-pmbok",
      createdAt: CREATED,
    })!;
    const verdict = classifySpaceDeclaration(
      d.frontmatter,
      `assetspaces/kitelev/exoas-pmbok/${d.fileName}`,
    );
    expect(verdict.kind).toBe("candidate");
    if (verdict.kind === "candidate") {
      expect(verdict.candidate.spec.repoKey).toBe("kitelev/exoas-pmbok#main");
      expect(verdict.candidate.spec.localPath).toBe(
        "assetspaces/kitelev/exoas-pmbok",
      );
    }
  });

  it("strips the .git suffix from the source URL and derives the namespace", () => {
    const d = buildAssetSpaceDescriptor({
      uid: UID,
      sourceUrl: "https://github.com/colleaguej/exoas-ecorp.git",
      createdAt: CREATED,
    })!;
    expect(d.frontmatter["exo__AssetSpace_source"]).toBe(
      "https://github.com/colleaguej/exoas-ecorp",
    );
    expect(d.frontmatter["exo__AssetSpace_namespace"]).toBe("ecorp");
  });

  it("honours an explicit namespace override", () => {
    const d = buildAssetSpaceDescriptor({
      uid: UID,
      sourceUrl: "https://github.com/acme/widgets",
      namespace: "custom-ns",
      createdAt: CREATED,
    })!;
    expect(d.frontmatter["exo__AssetSpace_namespace"]).toBe("custom-ns");
    // No `exoas-` prefix on `widgets` → label is owner/repo verbatim.
    expect(d.frontmatter["exo__Asset_label"]).toBe("acme/widgets");
  });

  it("returns null for a non-GitHub / malformed source URL", () => {
    expect(
      buildAssetSpaceDescriptor({
        uid: UID,
        sourceUrl: "https://gitlab.com/owner/repo",
        createdAt: CREATED,
      }),
    ).toBeNull();
    expect(
      buildAssetSpaceDescriptor({
        uid: UID,
        sourceUrl: "not-a-url",
        createdAt: CREATED,
      }),
    ).toBeNull();
  });

  it("returns null for a blank uid", () => {
    expect(
      buildAssetSpaceDescriptor({
        uid: "   ",
        sourceUrl: "https://github.com/kitelev/exoas-pmbok",
        createdAt: CREATED,
      }),
    ).toBeNull();
  });
});

describe("registerForSync — deriveAssetSpaceNamespace", () => {
  it("strips the exoas- prefix", () => {
    expect(
      deriveAssetSpaceNamespace("https://github.com/kitelev/exoas-pmbok"),
    ).toBe("pmbok");
  });
  it("keeps a repo without the exoas- prefix verbatim", () => {
    expect(deriveAssetSpaceNamespace("https://github.com/acme/widgets")).toBe(
      "widgets",
    );
  });
  it("returns null for a non-GitHub URL", () => {
    expect(deriveAssetSpaceNamespace("https://example.com/x/y")).toBeNull();
  });
});

// ems__Bug fef098dc — the descriptor is anchored to the pack's own ontology.
describe("registerForSync — anchor ontology (ems__Bug fef098dc)", () => {
  const DESC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const ONTO = "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f";
  const OTHER = "1c2d3e4f-5061-4728-9930-4b5c6d7e8f90";
  const THIRD = "2d3e4f50-6172-4839-8a41-5c6d7e8f9001";
  const MOUNT = "assetspaces/kitelev/exoas-pmbok";
  const ONTOLOGY_CLASS = "[[829b9b3b-6fc3-4276-be6a-27d3398c012e]]";
  const ASSET_SPACE = "[[73bd00e4-ccc0-4f3f-b20d-c4388c4588fb]]";
  const cand = (
    uid: string,
    folder: string,
    admitsAssetSpace = true,
  ): PackOntologyCandidate => ({ uid, folder, admitsAssetSpace });

  it("A1 @req:f3465725-b02d-4d20-b05a-69881a783552 anchors isDefinedBy to the given ontology, not to itself", () => {
    const d = buildAssetSpaceDescriptor({
      uid: DESC,
      sourceUrl: `https://github.com/kitelev/exoas-pmbok`,
      createdAt: "2026-12-10T07:00:00+05:00",
      anchorOntologyUid: ONTO,
    })!;
    expect(d.frontmatter["exo__Asset_isDefinedBy"]).toBe(`[[${ONTO}]]`);
  });

  it("A2 a blank anchor falls back to the SELF-anchor", () => {
    const d = buildAssetSpaceDescriptor({
      uid: DESC,
      sourceUrl: "https://github.com/kitelev/exoas-pmbok",
      createdAt: "2026-12-10T07:00:00+05:00",
      anchorOntologyUid: "   ",
    })!;
    expect(d.frontmatter["exo__Asset_isDefinedBy"]).toBe(`[[${DESC}]]`);
  });

  const anchorOf = (c: PackOntologyCandidate) => ({ kind: "anchor", ontology: c });

  it("A3 picks the single ontology in <mount>/<namespace>, even when another sits elsewhere", () => {
    const picked = selectPackAnchorOntology(
      [cand(OTHER, `${MOUNT}/extra`), cand(ONTO, `${MOUNT}/pmbok`)],
      MOUNT,
      "pmbok",
    );
    expect(picked).toEqual(anchorOf(cand(ONTO, `${MOUNT}/pmbok`)));
  });

  it("A4 with none in <mount>/<namespace>, picks the pack's only ontology", () => {
    expect(
      selectPackAnchorOntology([cand(OTHER, `${MOUNT}/extra`)], MOUNT, "pmbok"),
    ).toEqual(anchorOf(cand(OTHER, `${MOUNT}/extra`)));
  });

  it("A5 names the fallback cause: none · two in <mount>/<namespace> · two elsewhere", () => {
    expect(selectPackAnchorOntology([], MOUNT, "pmbok")).toEqual({ kind: "none" });
    expect(
      selectPackAnchorOntology(
        [cand(ONTO, `${MOUNT}/pmbok`), cand(OTHER, `${MOUNT}/pmbok`)],
        MOUNT,
        "pmbok",
      ),
    ).toEqual({ kind: "ambiguous", eligible: 2 });
    expect(
      selectPackAnchorOntology(
        [cand(ONTO, `${MOUNT}/a`), cand(OTHER, `${MOUNT}/b`), cand(THIRD, `${MOUNT}/c`)],
        MOUNT,
        "pmbok",
      ),
    ).toEqual({ kind: "ambiguous", eligible: 3 });
  });

  it("A6 skips an ontology whose admits list excludes exo__AssetSpace; all excluded ⇒ excluded", () => {
    expect(
      selectPackAnchorOntology(
        [cand(ONTO, `${MOUNT}/pmbok`, false), cand(OTHER, `${MOUNT}/extra`)],
        MOUNT,
        "pmbok",
      ),
    ).toEqual(anchorOf(cand(OTHER, `${MOUNT}/extra`)));
    expect(
      selectPackAnchorOntology([cand(ONTO, `${MOUNT}/pmbok`, false)], MOUNT, "pmbok"),
    ).toEqual({ kind: "excluded" });
  });

  it("A7 ignores ontologies outside the pack, including a sibling repo with the same prefix", () => {
    // One candidate each: a lone eligible ontology outside the pack must not win.
    expect(
      selectPackAnchorOntology(
        [cand(ONTO, "assetspaces/kitelev/exoas-pmbok-extra/pmbok")],
        MOUNT,
        "pmbok",
      ),
    ).toEqual({ kind: "none" });
    expect(
      selectPackAnchorOntology(
        [cand(OTHER, "assetspaces/kitelev/exoas-other/pmbok")],
        MOUNT,
        "pmbok",
      ),
    ).toEqual({ kind: "none" });
    // An ontology at the pack root itself is inside the pack.
    expect(selectPackAnchorOntology([cand(ONTO, MOUNT)], MOUNT, "pmbok")).toEqual(
      anchorOf(cand(ONTO, MOUNT)),
    );
  });

  it("A8 reads a self-anchored exo__Ontology as a candidate, with its folder and admits verdict", () => {
    expect(
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO.toUpperCase(),
          exo__Instance_class: [`[[829b9b3b-6fc3-4276-be6a-27d3398c012e|exo__Ontology]]`],
          exo__Asset_isDefinedBy: `[[${ONTO}]]`,
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toEqual(cand(ONTO, `${MOUNT}/pmbok`, true));
    expect(
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO,
          exo__Instance_class: ONTOLOGY_CLASS,
          exo__Asset_isDefinedBy: `[[${ONTO}]]`,
          exo__Ontology_admits: [`[[${OTHER}|ems__Task]]`],
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toEqual(cand(ONTO, `${MOUNT}/pmbok`, false));
    expect(
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO,
          exo__Instance_class: [ONTOLOGY_CLASS],
          exo__Asset_isDefinedBy: `[[${ONTO}]]`,
          exo__Ontology_admits: [`[[${OTHER}]]`, ASSET_SPACE],
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toEqual(cand(ONTO, `${MOUNT}/pmbok`, true));
  });

  it("A10 reads admits fail-closed: forms without the AssetSpace class exclude it, forms naming it admit it", () => {
    const admitsOf = (admits: unknown) =>
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO,
          exo__Instance_class: [ONTOLOGY_CLASS],
          exo__Asset_isDefinedBy: `[[${ONTO}]]`,
          exo__Ontology_admits: admits,
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      )!.admitsAssetSpace;
    // Restrictive forms the wikilink regex alone would miss.
    expect(admitsOf([[OTHER]])).toBe(false); // unquoted YAML [[uid]]
    expect(admitsOf(["[[ems__Task]]"])).toBe(false); // label wikilink
    expect(admitsOf(OTHER)).toBe(false); // bare uid
    expect(admitsOf([OTHER, THIRD])).toBe(false); // list of bare uids
    // The link target decides, not the alias text; a longer class name is not exo__AssetSpace.
    expect(admitsOf([`[[${OTHER}|exo__AssetSpace]]`])).toBe(false);
    expect(admitsOf([`[[${OTHER}|73bd00e4-ccc0-4f3f-b20d-c4388c4588fb]]`])).toBe(false);
    expect(admitsOf(["[[exo__AssetSpaceKind]]"])).toBe(false);
    // Forms that name exo__AssetSpace admit it.
    expect(admitsOf(["[[ exo__AssetSpace ]]"])).toBe(true);
    expect(admitsOf(["[[exo__AssetSpace|asset spaces]]"])).toBe(true);
    expect(admitsOf(["[[73bd00e4-ccc0-4f3f-b20d-c4388c4588fb|exo__AssetSpace]]"])).toBe(true);
    expect(admitsOf([["73bd00e4-ccc0-4f3f-b20d-c4388c4588fb"]])).toBe(true);
    expect(admitsOf(["[[exo__AssetSpace]]"])).toBe(true);
    expect(admitsOf("73BD00E4-CCC0-4F3F-B20D-C4388C4588FB")).toBe(true);
    // Empty forms admit everything.
    expect(admitsOf([])).toBe(true);
    expect(admitsOf("")).toBe(true);
    expect(admitsOf(null)).toBe(true);
  });

  it("A11 matches the ontology class and the self-anchor case-insensitively inside wikilinks", () => {
    expect(
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO,
          exo__Instance_class: ["[[829B9B3B-6FC3-4276-BE6A-27D3398C012E]]"],
          exo__Asset_isDefinedBy: `[[${ONTO.toUpperCase()}]]`,
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toEqual(cand(ONTO, `${MOUNT}/pmbok`, true));
  });

  it("A9 rejects a non-ontology, an ontology anchored elsewhere, and a file without uid", () => {
    expect(
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO,
          exo__Instance_class: [ASSET_SPACE],
          exo__Asset_isDefinedBy: `[[${ONTO}]]`,
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toBeNull();
    expect(
      readPackOntologyCandidate(
        {
          exo__Asset_uid: ONTO,
          exo__Instance_class: [ONTOLOGY_CLASS],
          exo__Asset_isDefinedBy: `[[${OTHER}]]`,
        },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toBeNull();
    expect(
      readPackOntologyCandidate(
        { exo__Instance_class: [ONTOLOGY_CLASS], exo__Asset_isDefinedBy: `[[${ONTO}]]` },
        `${MOUNT}/pmbok/${ONTO}.md`,
      ),
    ).toBeNull();
    expect(readPackOntologyCandidate(undefined, "x.md")).toBeNull();
  });
});
