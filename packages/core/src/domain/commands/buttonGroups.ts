/**
 * Grouping of an asset's visible command buttons by category — req
 * e11cfb66-dfdb-44d5-b3c9-0ee042d58652 (RFC 40ada8af, slice 1, AC1).
 *
 * The SAME rule as the plugin's command panel
 * (`DynamicCommandButtonGroupBuilder.buildCategoryGroups` +
 * `resolveCategoryOrder` + `categoryDisplayDefaults.ts`) for an asset WITHOUT a
 * layout command panel (`exo__Layout_commandPanel`). The plugin keeps its own
 * copy (it does not change); a parity test in the plugin's jest suite holds the
 * two rules identical on a shared input.
 *
 *   - group key: the command's category, trimmed and lower-cased; an empty or
 *     absent category is `other`;
 *   - group order: `creation`, `status`, `planning`, `criticality`,
 *     `maintenance` (only those present), then every other key in the order of
 *     its first button; `other` has no special place;
 *   - within a group the buttons keep their input (resolver) order;
 *   - title: the known keys' titles, `Other` for `other`, otherwise the key with
 *     its first letter upper-cased;
 *   - no empty groups; every input button lands in exactly one group.
 *
 * Non-goal: the command-panel filter (`includeGroups`, `excludeCommands`,
 * `featuredBinding`, `collapsedGroups`) — on an asset whose class declares a
 * panel the plugin's grouping diverges from this one.
 */

/** Group key of a button without a category. */
export const OTHER_BUTTON_GROUP = "other";

/**
 * The plugin-built-in category order used without a command panel
 * (`FALLBACK_CATEGORY_ORDER` in the plugin).
 */
export const DEFAULT_BUTTON_GROUP_ORDER: readonly string[] = Object.freeze([
  "creation",
  "status",
  "planning",
  "criticality",
  "maintenance",
]);

const KNOWN_GROUP_TITLES: Readonly<Record<string, string>> = Object.freeze({
  creation: "Create",
  status: "Status",
  planning: "Planning",
  criticality: "Criticality",
  maintenance: "Maintenance",
});

/** One category group of visible buttons. */
export interface CommandButtonGroup<T> {
  /** Group key — the normalised category (`other` for none). */
  readonly category: string;
  /** Human-readable group title. */
  readonly title: string;
  /** The group's buttons, in their input order. */
  readonly buttons: T[];
}

/** Group key of a raw `exocmd__Command_category` value. */
export function buttonGroupKey(category: string | null | undefined): string {
  return (category ?? "").trim().toLowerCase() || OTHER_BUTTON_GROUP;
}

/** Title of a group key. */
export function buttonGroupTitle(key: string): string {
  const known = KNOWN_GROUP_TITLES[key];
  if (known !== undefined) return known;
  if (key.length === 0) return "Other";
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/**
 * Group visible buttons by category (see the module doc for the rule).
 * Generic over the button shape: any object carrying its raw `category`.
 */
export function groupCommandButtons<T extends { readonly category?: string | null }>(
  buttons: readonly T[],
): CommandButtonGroup<T>[] {
  const byKey = new Map<string, T[]>();
  for (const button of buttons) {
    const key = buttonGroupKey(button.category);
    const bucket = byKey.get(key);
    if (bucket) bucket.push(button);
    else byKey.set(key, [button]);
  }

  const order: string[] = [];
  for (const key of DEFAULT_BUTTON_GROUP_ORDER) {
    if (byKey.has(key)) order.push(key);
  }
  for (const key of byKey.keys()) {
    if (!order.includes(key)) order.push(key);
  }

  return order.map((key) => ({
    category: key,
    title: buttonGroupTitle(key),
    buttons: byKey.get(key) as T[],
  }));
}
