/**
 * @req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e — property display labels in core.
 *
 * Axis A2: the order of short-name sources and the domain-class resolution,
 * against expectations written by hand (not against the output of the same
 * function). Axis A3: permuting the keys does not change the labels. The parity
 * with the plugin (A1) lives in the plugin's jest suite.
 *
 * Mutants (spec propertyDisplayLabels-ee3720e1.spec.json): localName before
 * displayName · whitespace not treated as empty · class from the property label
 * before the domain · the first key wins a collision.
 */
import {
  PropertyDefinitionIndex,
  computePropertyDisplayLabels,
  disambiguatePropertyLabels,
  EXO_PROPERTY_CLASS_UID,
  type PropertyLabelKey,
} from "../../../../src/domain/properties/propertyDisplayLabels";

const OBJECT_PROPERTY = "9a1cf31c-0000-4000-8000-000000000001";
const SUB_OBJECT_PROPERTY = "9a1cf31c-0000-4000-8000-000000000002";
const CLASS_EFFORT = "c1a55000-0000-4000-8000-000000000001";
const CLASS_MEETING = "c1a55000-0000-4000-8000-000000000002";
const CLASS_CONCEPT = "c1a55000-0000-4000-8000-000000000003";
const CLASS_NO_NAME = "c1a55000-0000-4000-8000-000000000004";
const NOT_A_PROPERTY_CLASS = "c1a55000-0000-4000-8000-000000000005";

let n = 0;
const uid = (): string => `0e3720e1-0000-4000-8000-${String(++n).padStart(12, "0")}`;

/** A property definition typed by the exo__Property UID. */
function prop(label: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    exo__Asset_uid: uid(),
    exo__Asset_label: label,
    exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`],
    ...extra,
  };
}

const CLASSES: Record<string, unknown>[] = [
  { exo__Asset_uid: CLASS_EFFORT, exo__Asset_label: "ems__Effort", exo__Class_localName: "Effort" },
  { exo__Asset_uid: CLASS_MEETING, exo__Asset_label: "ems__Meeting" },
  { exo__Asset_uid: CLASS_CONCEPT, exo__Asset_label: "concept__Concept", exo__Class_localName: "  " },
  { exo__Asset_uid: CLASS_NO_NAME },
  {
    exo__Asset_uid: OBJECT_PROPERTY,
    exo__Asset_label: "exo__ObjectProperty",
    exo__Class_superClass: [`[[${EXO_PROPERTY_CLASS_UID}]]`],
  },
  {
    exo__Asset_uid: SUB_OBJECT_PROPERTY,
    exo__Asset_label: "test__SubObjectProperty",
    exo__Class_superClass: "[[exo__ObjectProperty]]",
  },
  { exo__Asset_uid: NOT_A_PROPERTY_CLASS, exo__Asset_label: "test__Widget" },
];

function index(defs: Array<Record<string, unknown> | null>): PropertyDefinitionIndex {
  return PropertyDefinitionIndex.fromFrontmatters([...CLASSES, ...defs]);
}

describe("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e property display labels in core", () => {
  describe("A2 short name: displayName → localName → label local part", () => {
    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e N1 the first scenario: «Статус», «plannedStart», «planned_start_timestamp»", () => {
      const idx = index([
        prop("test__Thing_a", { exo__Property_displayName: "Статус", exo__Property_localName: "aLocal" }),
        prop("test__Thing_b", { exo__Property_displayName: "   ", exo__Property_localName: "plannedStart" }),
        prop("ecorp__Task_planned_start_timestamp"),
      ]);
      const labels = computePropertyDisplayLabels(
        ["test__Thing_a", "test__Thing_b", "ecorp__Task_planned_start_timestamp"],
        idx,
      );
      expect([...labels.values()]).toEqual(["Статус", "plannedStart", "planned_start_timestamp"]);
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e N2 a whitespace-only localName counts as empty too; a non-string value is no short name", () => {
      const idx = index([
        prop("test__Thing_c", { exo__Property_localName: " \t " }),
        prop("test__Thing_d", { exo__Property_displayName: 42, exo__Property_localName: "fromLocal" }),
      ]);
      expect(idx.lookup("test__Thing_c")?.shortName).toBe("c");
      expect(idx.lookup("test__Thing_d")?.shortName).toBe("fromLocal");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e N3 the label's local part: rdfs__seeAlso → seeAlso, a label without __ is taken whole", () => {
      const idx = index([prop("rdfs__seeAlso"), prop("plainkey")]);
      expect(idx.lookup("rdfs__seeAlso")?.shortName).toBe("seeAlso");
      expect(idx.lookup("plainkey")?.shortName).toBe("plainkey");
    });
  });

  describe("A2 class: the domain's first resolvable class, then the label's class segment", () => {
    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e C1 the domain class's exo__Class_localName wins over the property label's segment", () => {
      const idx = index([prop("test__Other_status", { exo__Property_domain: `[[${CLASS_EFFORT}]]` })]);
      expect(idx.lookup("test__Other_status")?.className).toBe("Effort");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e C2 without localName (or whitespace-only) — the domain label after __", () => {
      const idx = index([
        prop("test__Other_a", { exo__Property_domain: `[[${CLASS_MEETING}|Meeting]]` }),
        prop("test__Other_b", { exo__Property_domain: CLASS_CONCEPT }),
      ]);
      expect(idx.lookup("test__Other_a")?.className).toBe("Meeting");
      expect(idx.lookup("test__Other_b")?.className).toBe("Concept");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e C3 an unresolvable or nameless domain entry is skipped for the next one", () => {
      const idx = index([
        prop("test__Other_c", {
          exo__Property_domain: [
            "[[ffffffff-0000-4000-8000-000000000000]]",
            `[[${CLASS_NO_NAME}]]`,
            "",
            `[[${CLASS_MEETING}]]`,
          ],
        }),
      ]);
      expect(idx.lookup("test__Other_c")?.className).toBe("Meeting");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e C4 a symbolic domain reference is read the same way", () => {
      const idx = index([
        prop("test__Other_d", { exo__Property_domain: "[[person__Person|P]]" }),
        prop("test__Other_e", { exo__Property_domain: "folder/ims__Concept" }),
      ]);
      expect(idx.lookup("test__Other_d")?.className).toBe("Person");
      expect(idx.lookup("test__Other_e")?.className).toBe("Concept");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e C5 no resolvable domain — the class segment of the property label; none — no class", () => {
      const idx = index([
        prop("ems__Effort_status", { exo__Property_domain: "[[ffffffff-0000-4000-8000-000000000000]]" }),
        prop("rdfs__label"),
        prop("aliasesLike"),
      ]);
      expect(idx.lookup("ems__Effort_status")?.className).toBe("Effort");
      expect(idx.lookup("rdfs__label")?.className).toBeNull();
      expect(idx.lookup("aliasesLike")?.className).toBeNull();
    });
  });

  describe("what a property definition is", () => {
    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e D1 exo__Property by UID or symbol, and its subclasses along superClass (UID or symbol)", () => {
      const idx = index([
        prop("test__Thing_byUid"),
        { exo__Asset_uid: uid(), exo__Asset_label: "test__Thing_bySymbol", exo__Instance_class: "[[exo__Property]]" },
        { exo__Asset_uid: uid(), exo__Asset_label: "test__Thing_object", exo__Instance_class: [`[[${OBJECT_PROPERTY}]]`] },
        { exo__Asset_uid: uid(), exo__Asset_label: "test__Thing_sub", exo__Instance_class: ["[[test__SubObjectProperty]]"] },
        { exo__Asset_uid: uid(), exo__Asset_label: "test__Thing_widget", exo__Instance_class: [`[[${NOT_A_PROPERTY_CLASS}]]`] },
        { exo__Asset_uid: uid(), exo__Asset_label: "test__Thing_noClass" },
        { exo__Asset_label: "test__Thing_noUid", exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`] },
        null,
      ]);
      expect(idx.lookup("test__Thing_byUid")?.shortName).toBe("byUid");
      expect(idx.lookup("test__Thing_bySymbol")?.shortName).toBe("bySymbol");
      expect(idx.lookup("test__Thing_object")?.shortName).toBe("object");
      expect(idx.lookup("test__Thing_sub")?.shortName).toBe("sub");
      expect(idx.lookup("test__Thing_widget")).toBeNull();
      expect(idx.lookup("test__Thing_noClass")).toBeNull();
      // A definition needs no exo__Asset_uid — the plugin indexes one without it.
      expect(idx.lookup("test__Thing_noUid")?.shortName).toBe("noUid");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e D2 the key matches the trimmed label exactly; a vault whose exo__Property asset has another uid still resolves it by symbol", () => {
      const ownRoot = "0e3720e1-ffff-4000-8000-000000000001";
      const idx = PropertyDefinitionIndex.fromFrontmatters([
        { exo__Asset_uid: ownRoot, exo__Asset_label: "exo__Property" },
        { exo__Asset_uid: uid(), exo__Asset_label: "  test__Thing_padded  ", exo__Instance_class: [`[[${ownRoot}]]`] },
      ]);
      expect(idx.lookup("test__Thing_padded")?.shortName).toBe("padded");
      expect(idx.lookup("  test__Thing_padded  ")).toBeNull();
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e D3 two definitions with one label — the smallest uid wins, whatever the record order", () => {
      const a = { exo__Asset_uid: "0e3720e1-0000-4000-8000-00000000aaaa", exo__Asset_label: "test__Dup_x", exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`], exo__Property_displayName: "A" };
      const b = { exo__Asset_uid: "0e3720e1-0000-4000-8000-00000000bbbb", exo__Asset_label: "test__Dup_x", exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`], exo__Property_displayName: "B" };
      expect(PropertyDefinitionIndex.fromFrontmatters([a, b]).lookup("test__Dup_x")?.shortName).toBe("A");
      expect(PropertyDefinitionIndex.fromFrontmatters([b, a]).lookup("test__Dup_x")?.shortName).toBe("A");
    });
  });

  describe("definitions without exo__Asset_uid", () => {
    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e D4 a uid-less definition is recognised by a UID or a symbolic class ref, with its domain class", () => {
      const idx = index([
        {
          exo__Asset_label: "test__Thing_lessA",
          exo__Instance_class: [`[[${OBJECT_PROPERTY}]]`],
          exo__Property_displayName: "Без uid",
          exo__Property_domain: `[[${CLASS_EFFORT}]]`,
        },
        { exo__Asset_label: "test__Thing_lessB", exo__Instance_class: "[[exo__Property]]" },
        { exo__Asset_label: "test__Thing_lessWidget", exo__Instance_class: [`[[${NOT_A_PROPERTY_CLASS}]]`] },
      ]);
      expect(idx.lookup("test__Thing_lessA")).toEqual({ shortName: "Без uid", className: "Effort" });
      expect(idx.lookup("test__Thing_lessB")).toEqual({ shortName: "lessB", className: "Thing" });
      expect(idx.lookup("test__Thing_lessWidget")).toBeNull();
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e D5 one label, with and without uid — the uid-bearing one wins; two uid-less — the same winner in both orders", () => {
      const withUid = { exo__Asset_uid: "0e3720e1-0000-4000-8000-00000000cccc", exo__Asset_label: "test__Dup_y", exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`], exo__Property_displayName: "WithUid" };
      const lessA = { exo__Asset_label: "test__Dup_y", exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`], exo__Property_displayName: "Aaa" };
      const lessZ = { exo__Asset_label: "test__Dup_y", exo__Instance_class: [`[[${EXO_PROPERTY_CLASS_UID}]]`], exo__Property_displayName: "Zzz" };
      expect(PropertyDefinitionIndex.fromFrontmatters([lessA, withUid]).lookup("test__Dup_y")?.shortName).toBe("WithUid");
      expect(PropertyDefinitionIndex.fromFrontmatters([withUid, lessA]).lookup("test__Dup_y")?.shortName).toBe("WithUid");
      expect(PropertyDefinitionIndex.fromFrontmatters([lessZ, lessA]).lookup("test__Dup_y")?.shortName).toBe("Aaa");
      expect(PropertyDefinitionIndex.fromFrontmatters([lessA, lessZ]).lookup("test__Dup_y")?.shortName).toBe("Aaa");
    });
  });

  describe("labels over all keys of one asset", () => {
    const idx = index([
      prop("ems__Effort_status", { exo__Property_domain: `[[${CLASS_EFFORT}]]` }),
      prop("ems__Meeting_status", { exo__Property_domain: `[[${CLASS_MEETING}]]` }),
      prop("concept__Concept_genus", { exo__Property_domain: `[[${CLASS_CONCEPT}]]` }),
      prop("ems__Effort_state", { exo__Property_displayName: "status", exo__Property_domain: `[[${CLASS_EFFORT}]]` }),
      prop("test__NoClass_x", { exo__Property_displayName: "lonely" }),
      prop("test2__NoClass", { exo__Property_displayName: "lonely" }),
    ]);

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e S1 a key without a definition reads its raw key", () => {
      expect(computePropertyDisplayLabels(["aliases"], idx).get("aliases")).toBe("aliases");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e S2 equal short names are disambiguated by class", () => {
      const labels = computePropertyDisplayLabels(["ems__Effort_status", "ems__Meeting_status"], idx);
      expect(labels.get("ems__Effort_status")).toBe("Effort.status");
      expect(labels.get("ems__Meeting_status")).toBe("Meeting.status");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e S3 a short name equal to a raw key without a definition", () => {
      const labels = computePropertyDisplayLabels(["genus", "concept__Concept_genus"], idx);
      expect(labels.get("concept__Concept_genus")).toBe("Concept.genus");
      expect(labels.get("genus")).toBe("genus");
    });

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e S4 disambiguation by class does not help, or there is no class — raw key", () => {
      const labels = computePropertyDisplayLabels(
        ["ems__Effort_status", "ems__Effort_state", "test2__NoClass", "test__NoClass_x"],
        idx,
      );
      expect(labels.get("ems__Effort_status")).toBe("ems__Effort_status");
      expect(labels.get("ems__Effort_state")).toBe("ems__Effort_state");
      expect(labels.get("test2__NoClass")).toBe("test2__NoClass");
      expect(labels.get("test__NoClass_x")).toBe("NoClass.lonely");
    });
  });

  describe("A3 the order of keys does not change the labels", () => {
    const KEYS: PropertyLabelKey[] = [
      { key: "ems__Effort_status", shortName: "status", className: "Effort" },
      { key: "ems__Meeting_status", shortName: "status", className: "Meeting" },
      { key: "genus", shortName: null, className: null },
      { key: "concept__Concept_genus", shortName: "genus", className: "Concept" },
      { key: "ems__Effort_state", shortName: "state", className: "Effort" },
      { key: "ems__Effort_stateAlt", shortName: "state", className: "Effort" },
      { key: "x__unique", shortName: "unique", className: null },
    ];
    const EXPECTED: Record<string, string> = {
      ems__Effort_status: "Effort.status",
      ems__Meeting_status: "Meeting.status",
      genus: "genus",
      concept__Concept_genus: "Concept.genus",
      ems__Effort_state: "ems__Effort_state",
      ems__Effort_stateAlt: "ems__Effort_stateAlt",
      x__unique: "unique",
    };

    it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e P1 every rotation and the reversal give the same labels", () => {
      const orders = [
        ...KEYS.map((_, s) => [...KEYS.slice(s), ...KEYS.slice(0, s)]),
        [...KEYS].reverse(),
      ];
      for (const order of orders) {
        expect(Object.fromEntries(disambiguatePropertyLabels(order))).toEqual(EXPECTED);
      }
    });
  });
});
