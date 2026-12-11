/**
 * @req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 — the grouping rule of visible
 * command buttons in core. The parity with the plugin's `buildCategoryGroups`
 * (axis A1) lives in the plugin's jest suite; here — the rule's edges written by
 * hand.
 */
import {
  buttonGroupKey,
  buttonGroupTitle,
  groupCommandButtons,
  DEFAULT_BUTTON_GROUP_ORDER,
  OTHER_BUTTON_GROUP,
} from "../../../../src/domain/commands/buttonGroups";

describe("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 command-button grouping in core", () => {
  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 B1 the group key is the category trimmed and lower-cased; empty or absent is other", () => {
    expect(buttonGroupKey(" Planning ")).toBe("planning");
    expect(buttonGroupKey("MAINTENANCE")).toBe("maintenance");
    expect(buttonGroupKey("")).toBe(OTHER_BUTTON_GROUP);
    expect(buttonGroupKey("   ")).toBe(OTHER_BUTTON_GROUP);
    expect(buttonGroupKey(null)).toBe(OTHER_BUTTON_GROUP);
    expect(buttonGroupKey(undefined)).toBe(OTHER_BUTTON_GROUP);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 B2 titles: the known keys, Other, otherwise the key with its first letter upper-cased", () => {
    expect(DEFAULT_BUTTON_GROUP_ORDER.map(buttonGroupTitle)).toEqual([
      "Create",
      "Status",
      "Planning",
      "Criticality",
      "Maintenance",
    ]);
    expect(buttonGroupTitle("other")).toBe("Other");
    expect(buttonGroupTitle("review")).toBe("Review");
    expect(buttonGroupTitle("")).toBe("Other");
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 B3 no input — no groups; only non-default keys — first-button order", () => {
    expect(groupCommandButtons([])).toEqual([]);
    const groups = groupCommandButtons([
      { id: "z", category: "zeta" },
      { id: "o", category: null },
      { id: "a", category: "alpha" },
      { id: "z2", category: "Zeta" },
    ]);
    expect(groups.map((g) => [g.category, g.title, g.buttons.map((b) => b.id)])).toEqual([
      ["zeta", "Zeta", ["z", "z2"]],
      ["other", "Other", ["o"]],
      ["alpha", "Alpha", ["a"]],
    ]);
  });

  it("@req:e11cfb66-dfdb-44d5-b3c9-0ee042d58652 B4 the buttons are the caller's own objects, untouched", () => {
    const b = { id: "x", category: "status", extra: 1 };
    const [group] = groupCommandButtons([b]);
    expect(group.buttons[0]).toBe(b);
  });
});
