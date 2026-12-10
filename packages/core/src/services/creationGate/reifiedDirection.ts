/**
 * RFC f6aa0aec (req f5b79260, delta of 10.12.2026) — a link from an anchor to
 * its direction may be REIFIED: an `exo__Statement` lying next to the
 * direction asset, whose subject is the anchor, whose predicate is the rule's
 * direction property and whose object is the direction. It is the form the
 * "no broken links" directive (01.11.2026) prescribes for an association that
 * crosses an assetspace boundary: the anchor lives in an assetspace mounted in
 * more vaults than the direction's, so a direct link from the anchor would be
 * broken in some of them.
 *
 * ⛔ Homoiconicity: everything here is PLATFORM vocabulary — the shape of a
 * reified statement (EKA D5, the same keys `NoteToRDFConverter` materialises
 * an edge from) and the vault layout of a mounted assetspace — never a value
 * of a rule. Which property is the direction, which statuses allow: still the
 * rule asset's data (`directionProperty`, `allowedStatus`).
 */
import type { CreationGateDeps } from "./CreationGatePolicy";
import { refsOf, textOf, valuesOf, type ParsedRef } from "./refs";

/** `exo__Statement` — the class of a reified statement (exo TBox). */
export const STATEMENT_CLASS_UID = "7920028c-8613-4756-9761-95846155ce9c";
/** Its label, for a class reference written in label form. */
export const STATEMENT_CLASS_LABEL = "exo__Statement";

/** The three slots of a reified statement, as frontmatter keys. */
export const STATEMENT_SUBJECT_KEY = "exo__Statement_subject";
export const STATEMENT_PREDICATE_KEY = "exo__Statement_predicate";
export const STATEMENT_OBJECT_KEY = "exo__Statement_object";

/** A vault file: its vault-relative path and its frontmatter. */
export interface LocatedFrontmatter {
  readonly path: string;
  readonly frontmatter: Record<string, unknown>;
}

/** What the evaluator lends the reified-link check (its own reasoner and status test). */
export interface ReifiedDirectionContext {
  readonly deps: CreationGateDeps;
  /** Frontmatter key of the rule's direction property (its asset's label). */
  readonly directionKey: string;
  /** Identity keys (lower-cased UID / label) of the asset a reference names. */
  readonly keysOf: (ref: ParsedRef) => Promise<Set<string>>;
  /** Does this direction asset carry a status the rule allows? */
  readonly statusAllowed: (direction: Record<string, unknown>) => Promise<boolean>;
}

const PLAIN_STATEMENT = new Set([STATEMENT_CLASS_UID, STATEMENT_CLASS_LABEL.toLowerCase()]);

/**
 * A statement counts only when typed `exo__Statement` ITSELF — by the class's
 * UID or label as written; a subclass may mean something else, and a broken
 * reference does not borrow its display alias (`[[<missing>|…]]`). A dual type
 * `[subclass, exo__Statement]` counts: it IS declared a plain statement.
 */
function isPlainStatement(frontmatter: Record<string, unknown>): boolean {
  return refsOf(frontmatter.exo__Instance_class).some((ref) =>
    PLAIN_STATEMENT.has(ref.target.toLowerCase()),
  );
}

/** `exo__Asset_deprecatedBy` carries anything at all — a link, text or `true` (`false` / empty do not). */
function isDeprecated(frontmatter: Record<string, unknown>): boolean {
  return valuesOf(frontmatter.exo__Asset_deprecatedBy).some((value) => {
    if (value === null || value === undefined || value === false) return false;
    if (typeof value === "string") {
      return !["", "false", "null", "~"].includes(value.trim().replace(/^["']|["']$/g, "").trim().toLowerCase());
    }
    return true;
  });
}

/** The names a statement's subject may use for `node`: UID, label, aliases (lower-cased). */
function namesOf(node: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const value of [
    node.exo__Asset_uid,
    node.exo__Asset_label,
    ...valuesOf(node.aliases),
  ]) {
    const text = textOf(value);
    if (text) names.add(text.toLowerCase());
  }
  return [...names];
}

/**
 * Is `node` linked to an allowed direction by a reified statement? (RFC
 * f6aa0aec §А.) A statement counts when ALL of these hold — every statement
 * about the node is tried, one failing clause skips only that statement:
 *
 * - it is typed `exo__Statement` itself (not a subclass) and carries no
 *   `exo__Asset_deprecatedBy`;
 * - its subject is written as one of the node's names — UID, label or alias,
 *   any case — so every surface judges alike, whatever its own label lookup;
 * - its predicate is the rule's direction property — written as the UID or
 *   the label of the property ASSET (its identity), not matched by the
 *   spelling of the rule's frontmatter key;
 * - its object lies in the SAME mounted assetspace as the statement (a path
 *   outside `assetspaces/` is in none);
 * - its object carries an allowed status (the same test as a direct link).
 *
 * ⛔ What the assetspace clause guarantees — and what it does not: a statement
 * vouches only for a direction in its OWN assetspace, so a statement in a
 * shared assetspace cannot open admission with a direction that lives
 * elsewhere (an Approved RFC of the development space). It does not stop a
 * participant who writes into the shared assetspace from placing there both a
 * look-alike direction and a statement about it: the rule does not check the
 * direction's CLASS, only its status — exactly as for a direct link written on
 * a project of that space.
 *
 * A reference is judged by its TARGET; a display alias never stands in for it
 * (a missing target aliased as the property is not the property).
 */
export async function hasReifiedDirection(
  node: Record<string, unknown>,
  ctx: ReifiedDirectionContext,
): Promise<boolean> {
  const { deps } = ctx;
  if (!deps.statementsAbout || !deps.pathByRef) return false;
  const names = namesOf(node);
  if (names.length === 0) return false;
  const nameSet = new Set(names);
  let directionKeys: Set<string> | undefined;
  for (const statement of await deps.statementsAbout(names)) {
    const fm = statement.frontmatter;
    if (isDeprecated(fm)) continue;
    const subject = refsOf(fm[STATEMENT_SUBJECT_KEY])[0];
    if (!subject || !nameSet.has(subject.target.toLowerCase())) continue;
    if (!isPlainStatement(fm)) continue;
    const predicate = refsOf(fm[STATEMENT_PREDICATE_KEY])[0];
    if (!predicate) continue;
    // the property asset's identity keys (UID, label) — resolved once, and only when needed
    directionKeys ??= await ctx.keysOf({ target: ctx.directionKey, alias: null });
    if (!directionKeys.has(predicate.target.toLowerCase())) continue;
    const object = refsOf(fm[STATEMENT_OBJECT_KEY])[0];
    if (!object) continue;
    const objectPath = await deps.pathByRef(object.target);
    const space = objectPath === null ? "" : assetSpaceOf(objectPath);
    if (space === "" || space !== assetSpaceOf(statement.path)) continue;
    const direction = await deps.frontmatterByRef(object.target);
    if (direction && (await ctx.statusAllowed(direction))) return true;
  }
  return false;
}

const MOUNT_ROOT = "assetspaces";

/**
 * The assetspace a vault-relative path lies in: `assetspaces/<owner>/<repo>`
 * (the canonical mount layout, `AssetSpacePathDeriver`), lower-cased; `""` for
 * a path outside any mounted assetspace (the vault's own folders).
 *
 * A file directly under `assetspaces/<owner>/` (no repo segment below it) is
 * not inside an assetspace either.
 */
export function assetSpaceOf(path: string): string {
  const parts = path
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part.length > 0 && part !== ".");
  if (parts.length < 4 || parts[0].toLowerCase() !== MOUNT_ROOT) return "";
  return parts.slice(0, 3).join("/").toLowerCase();
}
