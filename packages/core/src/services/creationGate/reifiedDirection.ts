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

const intersects = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  for (const key of a) if (b.has(key)) return true;
  return false;
};

/** A statement counts only when typed `exo__Statement` ITSELF — a subclass may mean something else. */
async function isPlainStatement(
  frontmatter: Record<string, unknown>,
  ctx: ReifiedDirectionContext,
): Promise<boolean> {
  for (const ref of refsOf(frontmatter.exo__Instance_class)) {
    const keys = await ctx.keysOf(ref);
    if (keys.has(STATEMENT_CLASS_UID) || keys.has(STATEMENT_CLASS_LABEL.toLowerCase())) {
      return true;
    }
  }
  return false;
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
 * f6aa0aec §А.) A statement counts when ALL of these hold:
 *
 * - it is typed `exo__Statement` itself (not a subclass) and carries no
 *   `exo__Asset_deprecatedBy`;
 * - its subject names `node` (by the node's UID, or its label when it has
 *   none);
 * - its predicate is the rule's direction property — by the identity of the
 *   property ASSET, not by the spelling of a frontmatter key;
 * - its object lies in the SAME assetspace as the statement — so a statement
 *   written into a shared assetspace, where other participants write, cannot
 *   open admission for a direction that lives elsewhere;
 * - its object carries an allowed status (the same test as a direct link).
 */
export async function hasReifiedDirection(
  node: Record<string, unknown>,
  ctx: ReifiedDirectionContext,
): Promise<boolean> {
  const { deps } = ctx;
  if (!deps.statementsAbout || !deps.pathByRef) return false;
  const identity = (textOf(node.exo__Asset_uid) ?? textOf(node.exo__Asset_label))?.toLowerCase();
  if (!identity) return false;
  const predicateKeys = await ctx.keysOf({ target: ctx.directionKey, alias: null });
  for (const statement of await deps.statementsAbout(namesOf(node))) {
    const fm = statement.frontmatter;
    if (refsOf(fm.exo__Asset_deprecatedBy).length > 0) continue;
    const subject = refsOf(fm[STATEMENT_SUBJECT_KEY])[0];
    if (!subject || !(await ctx.keysOf(subject)).has(identity)) continue;
    if (!(await isPlainStatement(fm, ctx))) continue;
    const predicate = refsOf(fm[STATEMENT_PREDICATE_KEY])[0];
    if (!predicate || !intersects(await ctx.keysOf(predicate), predicateKeys)) continue;
    const object = refsOf(fm[STATEMENT_OBJECT_KEY])[0];
    if (!object) continue;
    const objectPath = await deps.pathByRef(object.target);
    if (objectPath === null || assetSpaceOf(objectPath) !== assetSpaceOf(statement.path)) continue;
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
    .filter((part) => part.length > 0);
  if (parts.length < 4 || parts[0].toLowerCase() !== MOUNT_ROOT) return "";
  return parts.slice(0, 3).join("/").toLowerCase();
}
