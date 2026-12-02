/**
 * req 0e871925-0942-4c14-84f8-a109b34d27f5 — the Review status in the code
 * canon, and out of the manual status pickers (RFC d30dbf54, phase 2).
 *
 * `ems__EffortStatusReview` (`23117822-…`, «На проверке») came back on
 * 2026-12-02 together with three commands: `submit-review` enters it,
 * `accept-review` / `return-to-work` leave it. Its July removal (#3801) was
 * about a status anyone could pick and nothing could leave, so the code KNOWS
 * it (canon, normaliser) but does not OFFER it in a picker.
 *
 * Axes are named R<N> as machine keys for the mutant driver; each one is
 * revert-verified (see the PR body).
 */
import { EffortStatus } from "../../../../src/domain/constants/EffortStatus";
import {
  EFFORT_STATUS_UID,
  EFFORT_STATUS_BY_UID,
  MANUAL_SELECTION_EXCLUDED_STATUSES,
  normalizeEffortStatus,
} from "../../../../src/domain/constants/EffortStatusCanon";
import { EFFORT_STATUS_OPTIONS } from "../../../../src/domain/constants";

const REVIEW_UID = "23117822-229d-43ab-8702-4fd72697b446";
const REVIEW_SYMBOL = "ems__EffortStatusReview";

describe("@req:0e871925-0942-4c14-84f8-a109b34d27f5 Review status in the code canon", () => {
  it("R1 the canon binds REVIEW to the TBox UID 23117822", () => {
    expect(EFFORT_STATUS_UID[EffortStatus.REVIEW]).toBe(REVIEW_UID);
    expect(EFFORT_STATUS_BY_UID[REVIEW_UID]).toBe(REVIEW_SYMBOL);
  });

  it.each([
    ["bare UID (what submit-review writes)", `[[${REVIEW_UID}]]`],
    ["quoted UID", `"[[${REVIEW_UID}]]"`],
    ["UID with an arbitrary alias", `[[${REVIEW_UID}|На проверке]]`],
    ["one-element list", [`[[${REVIEW_UID}]]`]],
  ])(
    "R2 normalizeEffortStatus reads Review in UID form: %s",
    (_name, input) => {
      expect(normalizeEffortStatus(input)).toBe(EffortStatus.REVIEW);
    },
  );

  it("R3 normalizeEffortStatus reads Review in name form (the plugin create window writes it)", () => {
    expect(normalizeEffortStatus(`[[${REVIEW_SYMBOL}]]`)).toBe(
      EffortStatus.REVIEW,
    );
    expect(normalizeEffortStatus(`[[${REVIEW_SYMBOL} ${REVIEW_UID}]]`)).toBe(
      EffortStatus.REVIEW,
    );
  });

  it("R4 EFFORT_STATUS_OPTIONS offers Review in neither form", () => {
    const serialized = JSON.stringify(EFFORT_STATUS_OPTIONS);
    expect(serialized).not.toContain(REVIEW_SYMBOL);
    expect(serialized).not.toContain(REVIEW_UID);
    expect(EFFORT_STATUS_OPTIONS.map((o) => o.label)).not.toContain("Review");
  });

  it("R5 EFFORT_STATUS_OPTIONS still offers every other canon status", () => {
    // Guards the opposite mutation: an exclusion that drops more than Review.
    const offered = EFFORT_STATUS_OPTIONS.map((o) => o.value);
    for (const symbol of Object.keys(EFFORT_STATUS_UID)) {
      if (symbol === REVIEW_SYMBOL) continue;
      expect(offered).toContain(`[[${symbol}]]`);
    }
    expect(offered).toHaveLength(Object.keys(EFFORT_STATUS_UID).length - 1);
  });

  it("R6 the exclusion set names Review and nothing else", () => {
    expect([...MANUAL_SELECTION_EXCLUDED_STATUSES]).toEqual([
      EffortStatus.REVIEW,
    ]);
  });
});
