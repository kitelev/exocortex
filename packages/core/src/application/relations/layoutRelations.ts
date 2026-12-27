/**
 * The rows of an asset's Layout blocks and the remainder of its default view,
 * computed in the core (RFC 40ac205a phase 1, req
 * 48009c63-78fa-402b-80f2-c7782b4994ee).
 *
 * - {@link selectBacklinksBlockRows} — the rows of a `backlinks-table` block
 *   (moved from the plugin's `ExoLayoutRenderer.filterBacklinks/sortBacklinks`):
 *   `rowClass` and `referencingProperty` compared after
 *   `WikiLinkHelpers.resolveSymbolic` on BOTH sides, the status rule, one row
 *   per asset, sort and limit.
 * - {@link selectQueryBlockRows} — the row contract of a `query-table` block:
 *   the first projected value is the row asset; one row per asset; the status
 *   rule with its defaults.
 * - {@link computeRelationsRemainder} and {@link layoutRemainderExclusions} —
 *   the default view below a `coexistsWithDefault` Layout without what its
 *   blocks show.
 * - {@link buildAssetRelationsView} — all of it for one asset, the shape a
 *   non-Obsidian surface (the CLI `card --json`) returns.
 *
 * @module application/relations
 */

import type { Layout } from "../../domain/layout/Layout";
import type {
  BacklinksTableBlock,
  LayoutBlock,
  QueryTableBlock,
} from "../../domain/layout/LayoutBlock";
import { IRI } from "../../domain/models/rdf/IRI";
import { iriToVaultPath } from "../../infrastructure/vault/iri";
import { SPARQLParser } from "../../infrastructure/sparql/SPARQLParser";
import type { ExoQLEvalResult } from "../../exoql/evaluateWithExoEval";
import { symbolicIriToPropertyKey } from "./reifiedRelations";
import {
  DEFAULT_RELATION_STATUS_POLICY,
  canonicalRelationRef,
  classifyRelationStatus,
  isHiddenInDefaultView,
  type RelationStatusPolicy,
  type RelationUidResolver,
} from "./relationStatus";

/** The fields of a relation the block and remainder rules read. */
export interface RelationRowLike {
  /** Vault path of the related asset. */
  readonly path: string;
  /** Its label, else file name — the default sort key. */
  readonly title?: string;
  readonly metadata: Record<string, unknown>;
  /** Frontmatter key pointing at the asset; absent ⇒ a body link. */
  readonly propertyName?: string;
  readonly isArchived?: boolean;
}

/** What the rules need to read about classes. */
export interface RelationRowContext {
  /** UUID → label of its asset; absent ⇒ a uid stays a uid. */
  readonly resolveUid?: RelationUidResolver;
  /**
   * The direct super classes — raw `exo__Class_superClass` values — of the
   * class a reference names, `[]` when unknown. Needed only by blocks with
   * `includeSubclasses`.
   */
  readonly superClassesOf?: (classRef: string) => readonly string[];
}

/** The longest `exo__Class_superClass` walk; a cycle ends it earlier. */
export const MAX_SUPERCLASS_DEPTH = 32;

/** The identity of a row asset: `uid:<exo__Asset_uid>`, else `path:<path>`. */
export function relationRowKey(row: {
  readonly path: string;
  readonly metadata: Record<string, unknown>;
}): string {
  const uid = row.metadata["exo__Asset_uid"];
  return typeof uid === "string" && uid.trim().length > 0
    ? `uid:${uid.trim()}`
    : `path:${row.path}`;
}

function uidOf(metadata: Record<string, unknown>): string | null {
  const uid = metadata["exo__Asset_uid"];
  return typeof uid === "string" && uid.trim().length > 0 ? uid.trim() : null;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string");
  }
  return typeof value === "string" ? [value] : [];
}

/** Raw `exo__Instance_class` entries of a row asset. */
export function rowClasses(metadata: Record<string, unknown>): string[] {
  return stringList(metadata["exo__Instance_class"]);
}

/**
 * Whether a row asset is of `rowClass` — an exact match in the canonical form
 * or, with `includeSubclasses`, through the `exo__Class_superClass` chain.
 */
export function matchesRowClass(
  metadata: Record<string, unknown>,
  rowClass: string,
  includeSubclasses: boolean,
  context: RelationRowContext = {},
): boolean {
  const resolveUid = context.resolveUid;
  const wanted = canonicalRelationRef(rowClass, resolveUid);
  if (!wanted) return false;
  const start = rowClasses(metadata);
  for (const entry of start) {
    if (canonicalRelationRef(entry, resolveUid) === wanted) return true;
  }
  if (!includeSubclasses || context.superClassesOf === undefined) return false;
  const seen = new Set<string>(start.map((c) => canonicalRelationRef(c, resolveUid)));
  let frontier = start;
  for (let depth = 0; depth < MAX_SUPERCLASS_DEPTH && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const classRef of frontier) {
      for (const parent of context.superClassesOf(classRef)) {
        const canonical = canonicalRelationRef(parent, resolveUid);
        if (!canonical || seen.has(canonical)) continue;
        if (canonical === wanted) return true;
        seen.add(canonical);
        next.push(parent);
      }
    }
    frontier = next;
  }
  return false;
}

/** A row a block keeps, with what the status rule made of it. */
export interface SelectedRelationRow<R> {
  readonly item: R;
  readonly key: string;
  readonly uid: string | null;
  readonly status: string | null;
  readonly closed: boolean;
}

export interface BacklinksBlockSelection<R> {
  /** Rows to show: sorted, closed ones last, cut to the block limit. */
  readonly rows: readonly SelectedRelationRow<R>[];
  /** Rows shown without the limit. */
  readonly total: number;
  /** Every asset the block matched — hidden ones included (the remainder leaves them out). */
  readonly matchedKeys: ReadonlySet<string>;
}

/** The status policy of a backlinks-table block: its own lists, else the defaults. */
export function backlinksBlockStatusPolicy(
  block: BacklinksTableBlock,
): RelationStatusPolicy {
  return {
    hidden: block.hiddenStatuses ?? DEFAULT_RELATION_STATUS_POLICY.hidden,
    closed: block.closedStatuses ?? DEFAULT_RELATION_STATUS_POLICY.closed,
  };
}

/**
 * The text a value sorts by. A YAML 1.1 timestamp written unquoted reaches the
 * core as a `Date` (the CLI's frontmatter reader): it sorts by its ISO form —
 * `String(date)` would order by weekday name and the process time zone
 * (req 66b5d674).
 */
function sortText(value: unknown): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  return value == null ? "" : String(value);
}

function sortValue(row: RelationRowLike, column: string): string | number {
  if (column === "exo__Asset_label") return row.title ?? "";
  const value = row.metadata[column];
  if (typeof value === "number") return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return sortText(value[0]);
  return sortText(value);
}

function openFirst<T extends { readonly closed: boolean }>(rows: readonly T[]): T[] {
  return [...rows.filter((r) => !r.closed), ...rows.filter((r) => r.closed)];
}

/** The rows of a `backlinks-table` block among an asset's relations. */
export function selectBacklinksBlockRows<R extends RelationRowLike>(
  relations: readonly R[],
  block: BacklinksTableBlock,
  context: RelationRowContext = {},
): BacklinksBlockSelection<R> {
  const resolveUid = context.resolveUid;
  const property = canonicalRelationRef(block.referencingProperty, resolveUid);
  const policy = backlinksBlockStatusPolicy(block);
  const matchedKeys = new Set<string>();
  const kept: SelectedRelationRow<R>[] = [];
  for (const r of relations) {
    // A body link carries no property; the block always names one.
    if (!r.propertyName) continue;
    if (canonicalRelationRef(r.propertyName, resolveUid) !== property) continue;
    if (!matchesRowClass(r.metadata, block.rowClass, block.includeSubclasses === true, context)) {
      continue;
    }
    const key = relationRowKey(r);
    if (matchedKeys.has(key)) continue; // one row per asset — the first stays
    matchedKeys.add(key);
    if (!block.showArchived && r.isArchived) continue;
    const verdict = classifyRelationStatus(r.metadata, policy, resolveUid);
    if (verdict.hidden) continue;
    kept.push({
      item: r,
      key,
      uid: uidOf(r.metadata),
      status: verdict.status,
      closed: verdict.closed,
    });
  }
  const sortBy = block.sortBy ?? "exo__Asset_label";
  const dir = block.sortOrder === "desc" ? -1 : 1;
  const sorted = [...kept].sort((a, b) => {
    const aVal = sortValue(a.item, sortBy);
    const bVal = sortValue(b.item, sortBy);
    if (aVal < bVal) return -1 * dir;
    if (aVal > bVal) return 1 * dir;
    // Equal keys: by path, so the order — and the rows a limit keeps — do not
    // depend on the order the relations arrived in.
    return a.item.path < b.item.path ? -1 : a.item.path > b.item.path ? 1 : 0;
  });
  const ordered = openFirst(sorted);
  const rows =
    block.limit !== null && block.limit >= 0 ? ordered.slice(0, block.limit) : ordered;
  return { rows, total: ordered.length, matchedKeys };
}

/** What the core reads about the asset a query row names. */
export interface RelationRowAsset {
  readonly metadata: Record<string, unknown>;
  /** File name without extension. */
  readonly basename: string;
}

/** A query row's asset, as the row contract defines it. */
export interface QueryRowAssetView {
  readonly path: string;
  readonly uid: string | null;
  /** `exo__Asset_label`, else the file name. */
  readonly name: string;
  /** Raw `exo__Instance_class` entries. */
  readonly classes: readonly string[];
  readonly status: string | null;
  readonly closed: boolean;
}

export interface QuerySelectedRow<T> {
  readonly item: T;
  /** `null` when the row's first value is not a vault asset (no uid, no status rule). */
  readonly asset: QueryRowAssetView | null;
}

export interface QueryBlockSelection<T> {
  /** Rows in query order, closed ones last, hidden and repeated assets left out. */
  readonly rows: readonly QuerySelectedRow<T>[];
}

/**
 * The row contract of a `query-table` block. `rowAssetPath` gives the vault
 * path of the row's FIRST projected value (`null` when it is not a vault IRI);
 * `describe` reads that asset (`null` when there is no such note).
 */
export function selectQueryBlockRows<T>(
  rows: readonly T[],
  rowAssetPath: (row: T) => string | null,
  describe: (path: string) => RelationRowAsset | null,
  context: RelationRowContext = {},
  policy: RelationStatusPolicy = DEFAULT_RELATION_STATUS_POLICY,
): QueryBlockSelection<T> {
  const seen = new Set<string>();
  const kept: Array<QuerySelectedRow<T> & { readonly closed: boolean }> = [];
  for (const row of rows) {
    const path = rowAssetPath(row);
    const described = path === null ? null : describe(path);
    if (path === null || described === null) {
      kept.push({ item: row, asset: null, closed: false });
      continue;
    }
    const key = relationRowKey({ path, metadata: described.metadata });
    if (seen.has(key)) continue; // one row per asset — the first stays
    seen.add(key);
    const verdict = classifyRelationStatus(described.metadata, policy, context.resolveUid);
    if (verdict.hidden) continue;
    const label = described.metadata["exo__Asset_label"];
    kept.push({
      item: row,
      closed: verdict.closed,
      asset: {
        path,
        uid: uidOf(described.metadata),
        name:
          typeof label === "string" && label.trim().length > 0
            ? label.trim()
            : described.basename,
        classes: rowClasses(described.metadata),
        status: verdict.status,
        closed: verdict.closed,
      },
    });
  }
  return { rows: openFirst(kept).map(({ item, asset }) => ({ item, asset })) };
}

/** Vault path of a SELECT row's first projected value, or `null`. */
export function firstValueVaultPath(
  row: { get(name: string): unknown },
  variables: readonly string[],
): string | null {
  const first = variables[0];
  if (first === undefined) return null;
  const term = row.get(first);
  if (!(term instanceof IRI)) return null;
  return iriToVaultPath(term.value);
}

type SparqlNode = Record<string, unknown>;

function isObject(value: unknown): value is SparqlNode {
  return typeof value === "object" && value !== null;
}

/**
 * What `$currentAsset` is replaced with before the query is parsed — the same
 * textual substitution `NamedQueryRunner` makes, so `?currentAsset` (a plain
 * variable the runner leaves alone) does not count as the asset.
 */
const CURRENT_ASSET_MARK = "urn:exocortex:relations:current-asset";

function isCurrentAsset(term: unknown): boolean {
  return (
    isObject(term) && term.termType === "NamedNode" && term.value === CURRENT_ASSET_MARK
  );
}

/** The predicates whose LAST hop of `predicate` ends at the object. */
function lastHops(predicate: unknown): string[] {
  if (!isObject(predicate)) return [];
  if (predicate.termType === "NamedNode" && typeof predicate.value === "string") {
    return [predicate.value];
  }
  if (predicate.type !== "path" || !Array.isArray(predicate.items)) return [];
  const items = predicate.items as unknown[];
  switch (predicate.pathType) {
    case "|":
      return items.flatMap(lastHops);
    case "/":
      return items.length > 0 ? lastHops(items[items.length - 1]) : [];
    case "*":
    case "+":
    case "?":
      return items.flatMap(lastHops);
    default:
      // "^" ends at the subject, "!" names what it is not.
      return [];
  }
}

function collectBoundPredicates(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectBoundPredicates(item, out);
    return;
  }
  if (!isObject(node)) return;
  // A pattern under MINUS or FILTER NOT EXISTS names what the rows are NOT:
  // the block does not show that relation, so the remainder keeps its group.
  if (node.type === "minus") return;
  if (node.type === "operation" && node.operator === "notexists") return;
  // `FILTER(!EXISTS { … })` and any other negated expression.
  if (node.type === "operation" && node.operator === "!") return;
  if (node.type === "bgp" && Array.isArray(node.triples)) {
    for (const triple of node.triples as unknown[]) {
      if (!isObject(triple)) continue;
      if (isCurrentAsset(triple.object)) {
        for (const p of lastHops(triple.predicate)) out.add(p);
      }
      // `$currentAsset ^p ?x` is `?x p $currentAsset`.
      if (
        isCurrentAsset(triple.subject) &&
        isObject(triple.predicate) &&
        triple.predicate.type === "path" &&
        triple.predicate.pathType === "^" &&
        Array.isArray(triple.predicate.items)
      ) {
        for (const p of (triple.predicate.items as unknown[]).flatMap(lastHops)) {
          out.add(p);
        }
      }
    }
    return;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value) || isObject(value)) collectBoundPredicates(value, out);
  }
}

/**
 * The frontmatter keys of the properties a query binds to `$currentAsset` —
 * `?x <p> $currentAsset` in any group, UNION branch, OPTIONAL, FILTER EXISTS or
 * subquery, not under MINUS, FILTER NOT EXISTS or `FILTER(!…)` (for a property
 * path: its last hop; `$currentAsset ^p ?x` counts as `?x p $currentAsset`).
 * An absence written `OPTIONAL { ?x p $currentAsset } FILTER(!BOUND(?x))` still
 * counts — telling it apart needs the filter's variables, which this walk does
 * not track. Only the token
 * `$currentAsset` the runner substitutes names the asset — not `?currentAsset`,
 * nor a `FILTER(?o = $currentAsset)` / `VALUES` / `BIND` binding (such a group
 * stays in the remainder). These are the groups of the
 * default view a `query-table` block shows in its own way (a contribution shown
 * through its task), so the remainder leaves them out. `[]` when the query does
 * not parse.
 */
export function queryPropertiesBoundToCurrentAsset(sparql: string): string[] {
  let parsed: unknown;
  try {
    parsed = new SPARQLParser().parse(
      sparql.replace(/\$currentAsset\b/g, () => `<${CURRENT_ASSET_MARK}>`),
    );
  } catch {
    return [];
  }
  const iris = new Set<string>();
  collectBoundPredicates(isObject(parsed) ? parsed.where : undefined, iris);
  const keys = new Set<string>();
  for (const iri of iris) keys.add(symbolicIriToPropertyKey(iri) ?? iri);
  return [...keys];
}

/** What the remainder leaves out. */
export interface RemainderExclusions {
  /** Assets the `backlinks-table` blocks matched (see {@link relationRowKey}). */
  readonly claimedKeys: ReadonlySet<string>;
  /** Canonical property keys the `query-table` blocks bind to `$currentAsset`. */
  readonly excludedProperties: ReadonlySet<string>;
}

/** The blocks of a Layout in order, unresolved references skipped. */
export function resolveLayoutBlocks(
  layout: Layout,
  resolveBlock: (ref: string) => LayoutBlock | null,
): LayoutBlock[] {
  const blocks: LayoutBlock[] = [];
  for (const ref of layout.blocks) {
    const block = resolveBlock(ref);
    if (block !== null) blocks.push(block);
  }
  return blocks;
}

/**
 * What the remainder below `layout` leaves out: every asset a `backlinks-table`
 * block matches (hidden by its status rule or not) and every property a
 * `query-table` block's query binds to `$currentAsset`. A block that is not
 * visible shows nothing and claims nothing.
 */
export async function layoutRemainderExclusions(
  layout: Layout,
  resolveBlock: (ref: string) => LayoutBlock | null,
  relations: readonly RelationRowLike[],
  context: RelationRowContext = {},
  queryBody?: (queryUid: string) => Promise<string | null>,
): Promise<RemainderExclusions> {
  const claimedKeys = new Set<string>();
  const excludedProperties = new Set<string>();
  for (const block of resolveLayoutBlocks(layout, resolveBlock)) {
    if (block.visible === false) continue;
    if (block.kind === "backlinks-table") {
      for (const key of selectBacklinksBlockRows(relations, block, context).matchedKeys) {
        claimedKeys.add(key);
      }
    } else if (block.kind === "query-table" && queryBody !== undefined) {
      let body: string | null = null;
      try {
        body = await queryBody(block.query);
      } catch {
        body = null;
      }
      if (body === null) continue;
      for (const key of queryPropertiesBoundToCurrentAsset(body)) {
        excludedProperties.add(canonicalRelationRef(key, context.resolveUid));
      }
    }
  }
  return { claimedKeys, excludedProperties };
}

/**
 * The default view below a `coexistsWithDefault` Layout: the relations whose
 * asset no backlinks block matched and whose property no query block shows.
 * Hidden relations stay in it — the view's «show» toggle decides.
 */
export function computeRelationsRemainder<R extends RelationRowLike>(
  relations: readonly R[],
  exclusions: RemainderExclusions,
  context: RelationRowContext = {},
): R[] {
  return relations.filter((r) => {
    if (exclusions.claimedKeys.has(relationRowKey(r))) return false;
    if (
      r.propertyName &&
      exclusions.excludedProperties.has(
        canonicalRelationRef(r.propertyName, context.resolveUid),
      )
    ) {
      return false;
    }
    return true;
  });
}

/** One row of {@link AssetRelationsView}. */
export interface RelationsViewRow {
  readonly uid: string | null;
  readonly path: string;
  readonly name: string;
  readonly classes: readonly string[];
  readonly status: string | null;
  readonly closed: boolean;
}

export interface RelationsViewBlock {
  readonly uid: string;
  readonly title: string;
  readonly kind: "backlinks-table" | "query-table";
  readonly rows: readonly RelationsViewRow[];
  /** Rows shown without the block limit. */
  readonly total: number;
  /** Why the block has no rows to show (query not found, not a SELECT, failure). */
  readonly problem?: string;
}

export interface RelationsViewGroup {
  /** The referencing property, `null` for body links. */
  readonly property: string | null;
  readonly rows: readonly RelationsViewRow[];
}

/** An asset's relations by its Layout. */
export interface AssetRelationsView {
  /** The Layout drawn, `null` when none targets the asset's classes. */
  readonly layoutUid: string | null;
  /** The relation blocks of the Layout in order (other block kinds are not relations). */
  readonly blocks: readonly RelationsViewBlock[];
  /**
   * The default view grouped by property: all relations without a Layout, the
   * remainder with a `coexistsWithDefault` Layout, `[]` with a replacing one.
   */
  readonly groups: readonly RelationsViewGroup[];
}

export interface AssetRelationsViewInput<R extends RelationRowLike> {
  /** The asset's relations ({@link collectAssetRelations}). */
  readonly relations: readonly R[];
  /** The Layout of the asset (`LayoutSelector.resolve`), or `null`. */
  readonly layout: Layout | null;
  readonly resolveBlock: (ref: string) => LayoutBlock | null;
  readonly context?: RelationRowContext;
  /** Reads the asset a query row names; `null` when there is no such note. */
  readonly describeAsset: (path: string) => RelationRowAsset | null;
  /** Runs a query-table block's query for the asset (`NamedQueryRunner.run`). */
  readonly runQuery?: (block: QueryTableBlock) => Promise<ExoQLEvalResult | null>;
  /** The SPARQL text of a named query (`IQueryBodyResolver.resolveSparql`). */
  readonly queryBody?: (queryUid: string) => Promise<string | null>;
  /** The «show» toggle of the default view: archived, trashed and cancelled too. */
  readonly showHidden?: boolean;
}

function viewRowOfRelation(
  row: SelectedRelationRow<RelationRowLike>,
): RelationsViewRow {
  const r = row.item;
  return {
    uid: row.uid,
    path: r.path,
    name: r.title ?? r.path,
    classes: rowClasses(r.metadata),
    status: row.status,
    closed: row.closed,
  };
}

async function queryViewBlock(
  block: QueryTableBlock,
  input: AssetRelationsViewInput<RelationRowLike>,
): Promise<RelationsViewBlock> {
  const base = { uid: block.uid, title: block.title, kind: "query-table" as const };
  if (input.runQuery === undefined) {
    return { ...base, rows: [], total: 0, problem: "no query runner" };
  }
  let result: ExoQLEvalResult | null;
  try {
    result = await input.runQuery(block);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, rows: [], total: 0, problem: message };
  }
  if (result === null) return { ...base, rows: [], total: 0, problem: "query not found" };
  if (result.kind !== "select") {
    return { ...base, rows: [], total: 0, problem: `not a SELECT: ${result.kind}` };
  }
  const variables = result.variables;
  const selection = selectQueryBlockRows(
    result.rows,
    (row) => firstValueVaultPath(row, variables),
    input.describeAsset,
    input.context,
  );
  // The rows are assets only — a row whose first value is not a vault asset is
  // left out (req 48009c63). The plugin still draws such a row (as text) and
  // counts it in its footer, so the total counts every kept row, the limit
  // applies in the plugin's order, and both agree.
  const kept = selection.rows.slice(0, block.limit);
  const rows: RelationsViewRow[] = [];
  for (const row of kept) {
    if (row.asset === null) continue;
    const { path, uid, name, classes, status, closed } = row.asset;
    rows.push({ uid, path, name, classes, status, closed });
  }
  return { ...base, rows, total: selection.rows.length };
}

function groupRows(
  relations: readonly RelationRowLike[],
  context: RelationRowContext,
): RelationsViewGroup[] {
  const groups = new Map<string | null, RelationsViewRow[]>();
  const seen = new Set<string>();
  for (const r of relations) {
    const property = r.propertyName ?? null;
    const dedup = `${property ?? ""}\u0000${relationRowKey(r)}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    const verdict = classifyRelationStatus(
      r.metadata,
      DEFAULT_RELATION_STATUS_POLICY,
      context.resolveUid,
    );
    const list = groups.get(property) ?? [];
    list.push({
      uid: uidOf(r.metadata),
      path: r.path,
      name: r.title ?? r.path,
      classes: rowClasses(r.metadata),
      status: verdict.status,
      closed: verdict.closed,
    });
    groups.set(property, list);
  }
  return [...groups.entries()].map(([property, rows]) => ({ property, rows }));
}

/**
 * An asset's relations by its Layout: the relation blocks in order (backlinks
 * and query tables), then the default view — whole without a Layout, the
 * remainder with a `coexistsWithDefault` one, nothing with a replacing one.
 */
export async function buildAssetRelationsView<R extends RelationRowLike>(
  input: AssetRelationsViewInput<R>,
): Promise<AssetRelationsView> {
  const context = input.context ?? {};
  const visibleDefault = (rows: readonly RelationRowLike[]): RelationRowLike[] =>
    input.showHidden === true
      ? [...rows]
      : rows.filter((r) => !isHiddenInDefaultView(r, context.resolveUid));
  const layout = input.layout;
  if (layout === null) {
    return {
      layoutUid: null,
      blocks: [],
      groups: groupRows(visibleDefault(input.relations), context),
    };
  }
  const blocks: RelationsViewBlock[] = [];
  for (const block of resolveLayoutBlocks(layout, input.resolveBlock)) {
    if (block.visible === false) continue;
    if (block.kind === "backlinks-table") {
      const selection = selectBacklinksBlockRows(input.relations, block, context);
      blocks.push({
        uid: block.uid,
        title: block.title,
        kind: "backlinks-table",
        rows: selection.rows.map(viewRowOfRelation),
        total: selection.total,
      });
    } else if (block.kind === "query-table") {
      blocks.push(await queryViewBlock(block, input));
    }
  }
  if (!layout.coexistsWithDefault) {
    return { layoutUid: layout.uid, blocks, groups: [] };
  }
  const exclusions = await layoutRemainderExclusions(
    layout,
    input.resolveBlock,
    input.relations,
    context,
    input.queryBody,
  );
  const remainder = computeRelationsRemainder(input.relations, exclusions, context);
  return {
    layoutUid: layout.uid,
    blocks,
    groups: groupRows(visibleDefault(remainder), context),
  };
}
