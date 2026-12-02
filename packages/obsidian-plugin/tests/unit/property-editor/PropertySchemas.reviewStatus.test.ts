import {
  FALLBACK_EFFORT_STATUS_VALUES,
  EFFORT_STATUS_VALUES,
  getStatusLabel,
} from "../../../src/domain/property-editor/PropertySchemas";

/**
 * req 0e871925-0942-4c14-84f8-a109b34d27f5 — Review («На проверке») is not a
 * status a person picks by hand in the property editor, but it is READ with a
 * label in both forms it reaches frontmatter in (RFC d30dbf54, phase 2).
 *
 * Axes are named V<N> as machine keys for the mutant driver.
 */
const REVIEW_UID = "23117822-229d-43ab-8702-4fd72697b446";
const REVIEW_SYMBOL = "ems__EffortStatusReview";

describe("@req:0e871925-0942-4c14-84f8-a109b34d27f5 Review in the property editor", () => {
  it("V1 the fallback status list offers Review in neither form", () => {
    const serialized = JSON.stringify(FALLBACK_EFFORT_STATUS_VALUES);
    expect(serialized).not.toContain(REVIEW_UID);
    expect(serialized).not.toContain(REVIEW_SYMBOL);
    expect(FALLBACK_EFFORT_STATUS_VALUES.map((v) => v.label)).not.toContain(
      "Review",
    );
    expect(JSON.stringify(EFFORT_STATUS_VALUES)).not.toContain(REVIEW_UID);
  });

  it.each([
    ["bare UID (what submit-review writes)", `[[${REVIEW_UID}]]`],
    ["quoted bare UID", `"[[${REVIEW_UID}]]"`],
    ["UID with an alias", `[[${REVIEW_UID}|Review]]`],
  ])("V2 getStatusLabel labels Review written by UID: %s", (_name, input) => {
    expect(getStatusLabel(input)).toBe("На проверке");
  });

  it.each([
    ["wikilink by name", `[[${REVIEW_SYMBOL}]]`],
    ["bare name", REVIEW_SYMBOL],
  ])("V3 getStatusLabel labels Review written by name: %s", (_name, input) => {
    expect(getStatusLabel(input)).toBe("На проверке");
  });

  it("V4 the other statuses keep their labels (UID path unchanged)", () => {
    expect(getStatusLabel("[[0610947c-6a62-41c8-9d44-7863d3ba3a8e]]")).toBe(
      "Waiting",
    );
    expect(getStatusLabel("[[7b9b3116-7c3c-438c-9618-94fe301320a6]]")).toBe(
      "Done",
    );
    expect(getStatusLabel("[[00000000-0000-4000-8000-000000000000]]")).toBe(
      "[[00000000-0000-4000-8000-000000000000]]",
    );
  });
});
