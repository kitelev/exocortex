/**
 * Display labels of an asset's frontmatter keys — req
 * ee3720e1-bb48-47d0-931c-5801d6ee9b6e (RFC 40ada8af, slice 1, AC3).
 *
 * The SAME rule as the plugin's Properties block (`PropertiesLabelPatch`, issue
 * #4568, RFC-030): a key with a property definition reads the definition's short
 * name; equal names within one asset are told apart by the domain class
 * (`<Class>.<short name>`); what still collides reads its raw key. The plugin
 * keeps its own copy (it does not change); a parity test in the plugin's jest
 * suite holds `disambiguatePropertyLabels` identical to its
 * `disambiguateBlockLabels` and `labelLocalPart` identical to its namesake.
 *
 *   1. A property definition is an asset whose `exo__Instance_class` is
 *      `exo__Property` or a subclass of it along `exo__Class_superClass`; a key
 *      corresponds to the definition whose `exo__Asset_label` (trimmed) equals it.
 *   2. Short name: the first non-empty (whitespace-only counts as empty) of
 *      `exo__Property_displayName`, `exo__Property_localName`, the label's local
 *      part (everything after the class segment).
 *   3. Class: the local name of the first resolvable class of
 *      `exo__Property_domain` (its `exo__Class_localName`, else the part of its
 *      label after `__`; a symbolic reference is read the same way); else the
 *      class segment of the property's own label; else none.
 *   4. Labels over ALL keys of one asset, independent of their order.
 *
 * Pure: no vault, no Obsidian. The definitions come in as frontmatter records
 * (`PropertyDefinitionIndex.fromFrontmatters`) — any surface that can enumerate
 * the vault's frontmatter builds the index.
 */

/** UID of the `exo__Property` class (TBox-stable). */
export const EXO_PROPERTY_CLASS_UID = "38277bfa-d7f9-4a75-b856-b23276ab0db3";

/** Symbolic name of the `exo__Property` class. */
const EXO_PROPERTY_CLASS_LABEL = "exo__Property";

const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Trimmed non-empty string, or null (whitespace-only counts as empty). */
function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Split a predicate label `<prefix>__<Class>_<local>` into its class segment and
 * local part. The class segment ends at the FIRST `_` after `__`, so a local part
 * that itself contains `_` stays whole (`planned_start_timestamp`). A label
 * without `__` has neither (`aliases`); a label without a class segment has only
 * a local part (`rdfs__seeAlso` → `seeAlso`).
 */
function splitPredicateLabel(label: string): {
  classSegment: string | null;
  local: string;
} {
  const trimmed = label.trim();
  const sep = trimmed.indexOf("__");
  if (sep < 0) return { classSegment: null, local: trimmed };
  const rest = trimmed.slice(sep + 2);
  const underscore = rest.indexOf("_");
  if (underscore <= 0) return { classSegment: null, local: rest || trimmed };
  const local = rest.slice(underscore + 1);
  return {
    classSegment: rest.slice(0, underscore),
    local: local.length > 0 ? local : rest,
  };
}

/**
 * Local part of a predicate label — the short name of a property without
 * `exo__Property_displayName` and `exo__Property_localName`:
 * `concept__Concept_genus` → `genus`, `ecorp__Task_planned_start_timestamp` →
 * `planned_start_timestamp`, `rdfs__seeAlso` → `seeAlso`, `aliases` → `aliases`.
 */
export function labelLocalPart(label: string): string {
  return splitPredicateLabel(label).local;
}

/** Class segment of a predicate label (`ems__Effort_status` → `Effort`), or null. */
export function labelClassSegment(label: string): string | null {
  return splitPredicateLabel(label).classSegment;
}

/**
 * Local name of a class from its label: the part after `__`
 * (`concept__Concept` → `Concept`); a label without `__` is taken whole.
 */
export function classNameFromLabel(label: string): string | null {
  const trimmed = label.trim();
  const sep = trimmed.indexOf("__");
  const name = sep >= 0 ? trimmed.slice(sep + 2) : trimmed;
  return name.length > 0 ? name : null;
}

/**
 * The target of a reference: `[[x]]` / `[[x|alias]]` / `[[path/x]]` / bare `x`
 * → `x` (the last path segment); anything else → null.
 */
function referenceTarget(value: unknown): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return null;
  const wlMatch = trimmed.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
  const inner = wlMatch ? wlMatch[1].trim() : trimmed;
  const lastSegment = inner.split("/").pop()?.trim() ?? "";
  return lastSegment.length > 0 ? lastSegment : null;
}

/** A frontmatter value as a list (scalar → one item, absent → none). */
function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined ? [] : [value];
}

/** One key of an asset, as the disambiguation sees it. */
export interface PropertyLabelKey {
  /** The raw frontmatter key. */
  readonly key: string;
  /** Short name when the key has a property definition; null — no definition. */
  readonly shortName: string | null;
  /** Local name of the property's class; null — no `<Class>.` form exists. */
  readonly className: string | null;
}

/**
 * Decide the label of EVERY key of one asset:
 *  - a key without a definition reads its raw key;
 *  - a short name no other key reads (neither another definition's short name
 *    nor the raw text of a key without a definition) → the short name;
 *  - otherwise → `<Class>.<short name>`;
 *  - still equal to another key's text, or no class → the raw key (frontmatter
 *    keys are unique within an asset).
 * Independent of the order of `keys`. Returns raw key → label.
 */
export function disambiguatePropertyLabels(
  keys: readonly PropertyLabelKey[],
): Map<string, string> {
  const countTexts = (texts: Array<string | null>): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const text of texts) {
      if (text === null) continue;
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    return counts;
  };

  const firstTexts = keys.map((k) => k.shortName ?? k.key);
  const firstCounts = countTexts(firstTexts);

  // null = the key needs its raw key (a class prefix is impossible).
  const secondTexts: Array<string | null> = keys.map((k) => {
    if (k.shortName === null) return k.key;
    if ((firstCounts.get(k.shortName) ?? 0) <= 1) return k.shortName;
    return k.className ? `${k.className}.${k.shortName}` : null;
  });
  const secondCounts = countTexts(secondTexts);

  const result = new Map<string, string>();
  keys.forEach((k, i) => {
    if (k.shortName === null) {
      result.set(k.key, k.key);
      return;
    }
    const text = secondTexts[i];
    const wasPrefixed = text !== k.shortName;
    if (text === null || (wasPrefixed && (secondCounts.get(text) ?? 0) > 1)) {
      result.set(k.key, k.key);
      return;
    }
    result.set(k.key, text);
  });
  return result;
}

/** What the label rule needs to know about a key's property definition. */
export interface PropertyDefinitionInfo {
  /** displayName → localName → label local part. */
  readonly shortName: string;
  /** Local name of the domain class (or the label's class segment), or null. */
  readonly className: string | null;
}

/** Something that maps a frontmatter key to its property definition. */
export interface PropertyDefinitionLookup {
  lookup(key: string): PropertyDefinitionInfo | null;
}

interface AssetRecord {
  /** null — the asset has no `exo__Asset_uid` (it can still be a definition). */
  readonly uid: string | null;
  readonly frontmatter: Record<string, unknown>;
  readonly label: string | null;
  readonly classLocalName: string | null;
}

/**
 * Property definitions of a vault, built from its frontmatter records.
 *
 * Class references (`exo__Instance_class`, `exo__Class_superClass`,
 * `exo__Property_domain`) may be written by UID (`[[uid]]`, `[[uid|alias]]`,
 * `[[path/uid]]`, bare uid) or symbolically (`[[exo__ObjectProperty]]`); a
 * symbolic one resolves to the asset carrying that label, and stays its own key
 * when no such asset is in the records (`exo__Property` itself may be absent).
 *
 * A definition needs no `exo__Asset_uid` (the plugin indexes one without it);
 * a CLASS does — classes are referenced by UID or found by label among the
 * uid-bearing records.
 *
 * Two definitions with the same label are a data defect. The winner is
 * determined by the set of definitions, never by the record order: a definition
 * with a uid beats one without, the smallest uid wins among uid-bearing ones,
 * and uid-less ones are ranked by their short name, then class.
 */
export class PropertyDefinitionIndex implements PropertyDefinitionLookup {
  private constructor(
    private readonly byLabel: ReadonlyMap<string, PropertyDefinitionInfo>,
  ) {}

  static fromFrontmatters(
    frontmatters: Iterable<Record<string, unknown> | null | undefined>,
  ): PropertyDefinitionIndex {
    const records: AssetRecord[] = [];
    const uidByLabel = new Map<string, string>();
    const recordByUid = new Map<string, AssetRecord>();
    for (const fm of frontmatters) {
      if (!fm) continue;
      const uid = nonEmptyString(fm["exo__Asset_uid"]);
      const record: AssetRecord = {
        uid,
        frontmatter: fm,
        label: nonEmptyString(fm["exo__Asset_label"]),
        classLocalName: nonEmptyString(fm["exo__Class_localName"]),
      };
      records.push(record);
      if (uid === null) continue;
      recordByUid.set(uid, record);
      if (record.label !== null) {
        // Same label twice is a data defect — the smallest uid wins, so the
        // resolution does not depend on the record order.
        const prev = uidByLabel.get(record.label);
        if (prev === undefined || uid < prev) uidByLabel.set(record.label, uid);
      }
    }

    /** Canonical key of a class reference: its uid, else its symbolic text. */
    const classKey = (ref: unknown): string | null => {
      const target = referenceTarget(ref);
      if (target === null) return null;
      if (UUID_REGEX.test(target)) return target;
      return uidByLabel.get(target) ?? target;
    };

    // The exo__Property closure along exo__Class_superClass (fixpoint).
    const closure = new Set<string>([EXO_PROPERTY_CLASS_UID, EXO_PROPERTY_CLASS_LABEL]);
    const rootByLabel = uidByLabel.get(EXO_PROPERTY_CLASS_LABEL);
    if (rootByLabel !== undefined) closure.add(rootByLabel);
    const parents = new Map<string, string[]>();
    for (const r of records) {
      if (r.uid === null) continue;
      const keys = asList(r.frontmatter["exo__Class_superClass"])
        .map(classKey)
        .filter((k): k is string => k !== null);
      parents.set(r.uid, keys);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [child, parentKeys] of parents) {
        if (closure.has(child)) continue;
        if (parentKeys.some((p) => closure.has(p))) {
          closure.add(child);
          changed = true;
        }
      }
    }

    const className = (domain: unknown, propertyLabel: string): string | null => {
      for (const entry of asList(domain)) {
        const target = referenceTarget(entry);
        if (target === null) continue;
        if (UUID_REGEX.test(target)) {
          const cls = recordByUid.get(target);
          if (!cls) continue;
          const name =
            cls.classLocalName ?? (cls.label ? classNameFromLabel(cls.label) : null);
          if (name) return name;
          continue;
        }
        const name = classNameFromLabel(target);
        if (name) return name;
      }
      return labelClassSegment(propertyLabel);
    };

    const byLabel = new Map<string, { rank: string; info: PropertyDefinitionInfo }>();
    for (const r of records) {
      if (r.label === null) continue;
      const classes = asList(r.frontmatter["exo__Instance_class"]).map(classKey);
      if (!classes.some((k) => k !== null && closure.has(k))) continue;
      const fm = r.frontmatter;
      const info: PropertyDefinitionInfo = {
        shortName:
          nonEmptyString(fm["exo__Property_displayName"]) ??
          nonEmptyString(fm["exo__Property_localName"]) ??
          labelLocalPart(r.label),
        className: className(fm["exo__Property_domain"], r.label),
      };
      // Rank of a duplicate-label candidate (smaller wins): uid-bearing first,
      // then the smallest uid, then — among uid-less ones — short name, class.
      const rank = [
        r.uid === null ? "1" : "0",
        r.uid ?? "",
        info.shortName,
        info.className ?? "",
      ].join("\u0000");
      const existing = byLabel.get(r.label);
      if (existing && existing.rank <= rank) continue;
      byLabel.set(r.label, { rank, info });
    }
    return new PropertyDefinitionIndex(
      new Map([...byLabel].map(([label, v]) => [label, v.info])),
    );
  }

  lookup(key: string): PropertyDefinitionInfo | null {
    return this.byLabel.get(key) ?? null;
  }
}

/**
 * Labels of all frontmatter keys of one asset: each key looked up in the
 * definitions, then {@link disambiguatePropertyLabels} over the whole set.
 * Returns raw key → label, for every key.
 */
export function computePropertyDisplayLabels(
  keys: readonly string[],
  definitions: PropertyDefinitionLookup,
): Map<string, string> {
  return disambiguatePropertyLabels(
    keys.map((key) => {
      const def = definitions.lookup(key);
      return {
        key,
        shortName: def ? def.shortName : null,
        className: def ? def.className : null,
      };
    }),
  );
}
