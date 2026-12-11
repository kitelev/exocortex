/**
 * @req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e — axis A1 (RFC 40ada8af AC3): core's
 * property display labels (`disambiguatePropertyLabels`, `labelLocalPart`) equal
 * the plugin's Properties block (`disambiguateBlockLabels`, `labelLocalPart` of
 * `PropertiesLabelPatch`). The plugin does not change; this test is what holds
 * the two rules identical.
 *
 * Shared input — every case of the requirement's scenarios in one asset: unique
 * short names from each source, a key without a definition, equal short names
 * told apart by class, a short name equal to the raw text of a key without a
 * definition, equal short names with the same class, a collision without a
 * class.
 *
 * Mutants that must turn this suite red (spec
 * packages/obsidian-plugin/tests/unit/presentation/properties/corePropertyLabelsParity-ee3720e1.spec.json):
 * remove disambiguation · disambiguate without checking the second collision ·
 * count only keys with a definition.
 */
import {
  classNameFromLabel as coreClassNameFromLabel,
  disambiguatePropertyLabels,
  labelClassSegment as coreLabelClassSegment,
  labelLocalPart as coreLabelLocalPart,
  type PropertyLabelKey,
} from "@kitelev/exocortex-core";
import {
  classNameFromLabel,
  disambiguateBlockLabels,
  labelClassSegment,
  labelLocalPart,
} from "../../../../src/presentation/properties/PropertiesLabelPatch";

/** The shared input — the asset's keys with short name and class. */
const KEYS: PropertyLabelKey[] = [
  { key: "ems__Effort_label", shortName: "Статус", className: "Effort" },
  { key: "ecorp__Task_planned", shortName: "plannedStart", className: "Task" },
  { key: "ecorp__Task_planned_start_timestamp", shortName: "planned_start_timestamp", className: "Task" },
  { key: "aliases", shortName: null, className: null },
  { key: "ems__Effort_status", shortName: "status", className: "Effort" },
  { key: "ems__Meeting_status", shortName: "status", className: "Meeting" },
  { key: "genus", shortName: null, className: null },
  { key: "concept__Concept_genus", shortName: "genus", className: "Concept" },
  { key: "ems__Effort_state", shortName: "state", className: "Effort" },
  { key: "ems__Effort_stateAlt", shortName: "state", className: "Effort" },
  { key: "x__noClassA", shortName: "orphan", className: null },
  { key: "x__noClassB", shortName: "orphan", className: "Holder" },
];

/** Hand-written expectation for every key. */
const EXPECTED: Record<string, string> = {
  ems__Effort_label: "Статус",
  ecorp__Task_planned: "plannedStart",
  ecorp__Task_planned_start_timestamp: "planned_start_timestamp",
  aliases: "aliases",
  ems__Effort_status: "Effort.status",
  ems__Meeting_status: "Meeting.status",
  genus: "genus",
  concept__Concept_genus: "Concept.genus",
  ems__Effort_state: "ems__Effort_state",
  ems__Effort_stateAlt: "ems__Effort_stateAlt",
  x__noClassA: "x__noClassA",
  x__noClassB: "Holder.orphan",
};

const LABELS = [
  "concept__Concept_genus",
  "ecorp__Task_planned_start_timestamp",
  "rdfs__seeAlso",
  "aliases",
  "ems__Effort_status",
  "ems__Effort_",
  "x__",
  "__y",
  "a__B_c_d",
  "  spaced__X_y  ",
  "plain",
];

describe("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e core property labels equal the plugin's Properties block", () => {
  it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e L1 every key reads the hand-written label", () => {
    expect(Object.fromEntries(disambiguatePropertyLabels(KEYS))).toEqual(EXPECTED);
  });

  it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e L2 core's labels equal disambiguateBlockLabels; a key without a definition reads its raw key", () => {
    const core = disambiguatePropertyLabels(KEYS);
    const plugin = disambiguateBlockLabels(KEYS);
    expect(plugin.size).toBeGreaterThan(0);
    for (const k of KEYS) {
      if (k.shortName === null) expect(core.get(k.key)).toBe(k.key);
      else expect(core.get(k.key)).toBe(plugin.get(k.key));
    }
    expect(core.size).toBe(KEYS.length);
  });

  it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e L3 parity holds on every rotation of the keys", () => {
    for (let shift = 1; shift < KEYS.length; shift++) {
      const rotated = [...KEYS.slice(shift), ...KEYS.slice(0, shift)];
      const core = disambiguatePropertyLabels(rotated);
      const plugin = disambiguateBlockLabels(rotated);
      for (const k of rotated) {
        if (k.shortName !== null) expect(core.get(k.key)).toBe(plugin.get(k.key));
      }
    }
  });

  it("@req:ee3720e1-bb48-47d0-931c-5801d6ee9b6e L4 the label's local part, class segment and class name equal the plugin's", () => {
    for (const label of LABELS) {
      expect(coreLabelLocalPart(label)).toBe(labelLocalPart(label));
      expect(coreLabelClassSegment(label)).toBe(labelClassSegment(label));
      expect(coreClassNameFromLabel(label)).toBe(classNameFromLabel(label));
    }
    expect(coreLabelLocalPart("concept__Concept_genus")).toBe("genus");
    expect(coreLabelLocalPart("ecorp__Task_planned_start_timestamp")).toBe("planned_start_timestamp");
    expect(coreLabelLocalPart("rdfs__seeAlso")).toBe("seeAlso");
    expect(coreLabelLocalPart("aliases")).toBe("aliases");
  });
});
