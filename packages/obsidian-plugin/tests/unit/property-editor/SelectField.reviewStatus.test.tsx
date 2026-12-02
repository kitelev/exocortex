import React from "react";
import { render } from "@testing-library/react";
import { SelectField } from "../../../src/presentation/components/property-editor/fields/SelectField";
import type { PropertySchemaDefinition } from "../../../src/domain/property-editor/PropertySchemas";

/**
 * req 0e871925-0942-4c14-84f8-a109b34d27f5 — Review is not offered by the
 * status list, yet an effort IN Review must show «На проверке» as its current
 * value, not the first option the <select> falls back to (found by the
 * orchestrator's review of PR #4657 with a jsdom probe).
 *
 * Axes are named W<N> as machine keys for the mutant driver.
 */
const REVIEW_UID = "23117822-229d-43ab-8702-4fd72697b446";
const DOING_UID = "027e78f4-6e16-4b36-b8fb-5510507d5745";

const statusProperty = (
  overrides: Partial<PropertySchemaDefinition> = {},
): PropertySchemaDefinition => ({
  name: "ems__Effort_status",
  type: "status-select",
  required: true,
  label: "Status",
  ...overrides,
});

const selectOf = (container: HTMLElement): HTMLSelectElement => {
  const select = container.querySelector("select");
  if (!select) throw new Error("no <select> rendered");
  return select;
};

describe("@req:0e871925-0942-4c14-84f8-a109b34d27f5 SelectField shows a status the list does not offer", () => {
  it.each([
    ["required", true],
    ["optional", false],
  ])("W1 an effort in Review shows «На проверке» (%s field)", (_name, required) => {
    const { container } = render(
      <SelectField
        property={statusProperty({ required })}
        value={`"[[${REVIEW_UID}]]"`}
        onChange={() => {}}
      />,
    );
    const select = selectOf(container);
    const shown = select.options[select.selectedIndex];
    expect(shown.textContent).toBe("На проверке");
    expect(shown.value).toBe(`[[${REVIEW_UID}]]`);
  });

  it("W2 the Review option cannot be picked by hand (disabled)", () => {
    const { container } = render(
      <SelectField
        property={statusProperty()}
        value={`[[${REVIEW_UID}]]`}
        onChange={() => {}}
      />,
    );
    const review = Array.from(selectOf(container).options).find(
      (o) => o.value === `[[${REVIEW_UID}]]`,
    );
    expect(review?.disabled).toBe(true);
  });

  it("W3 an offered status adds no extra option", () => {
    const { container } = render(
      <SelectField
        property={statusProperty()}
        value={`[[${DOING_UID}]]`}
        onChange={() => {}}
      />,
    );
    const select = selectOf(container);
    expect(select.options[select.selectedIndex].textContent).toBe("Doing");
    expect(Array.from(select.options).some((o) => o.disabled)).toBe(false);
  });
});
