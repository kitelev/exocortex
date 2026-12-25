/**
 * The status rule of relation rows (RFC 40ac205a phase 1, req
 * 48009c63-78fa-402b-80f2-c7782b4994ee) — common to the default view, the
 * `backlinks-table` and the `query-table` blocks.
 *
 * A row asset's `ems__Effort_status` is compared — in any link form — with the
 * HIDDEN statuses (its row is not shown) and the CLOSED statuses (its row goes
 * after the open ones and is marked closed). Without a block setting the hidden
 * statuses are Trashed and Cancelled, the closed one is Done.
 *
 * @module application/relations
 */

import { WikiLinkHelpers } from "../../utilities/WikiLinkHelpers";
import { EffortStatus } from "../../domain/constants/EffortStatus";
import { EFFORT_STATUS_UID } from "../../domain/constants/EffortStatusCanon";

/** UUID → label of its asset (`exo__Asset_label`), or nothing when unknown. */
export type RelationUidResolver = (uuid: string) => string | null | undefined;

/** A built-in status: its `exo__Asset_label` and its `exo__Asset_uid`. */
export interface RelationStatusRef {
  readonly label: string;
  readonly uid: string;
}

export const RELATION_STATUS_TRASHED: RelationStatusRef = Object.freeze({
  label: EffortStatus.TRASHED,
  uid: EFFORT_STATUS_UID[EffortStatus.TRASHED],
});
/**
 * Cancelled is a status of the vault's `ems` vocabulary that the effort
 * status canon (`EffortStatus` / `EFFORT_STATUS_UID`) does not carry — no
 * transition of the engine sets it — so its identity lives here.
 */
export const RELATION_STATUS_CANCELLED: RelationStatusRef = Object.freeze({
  label: "ems__EffortStatusCancelled",
  uid: "cf6269e4-6c5e-418e-b9f2-115aea5fcfb6",
});
export const RELATION_STATUS_DONE: RelationStatusRef = Object.freeze({
  label: EffortStatus.DONE,
  uid: EFFORT_STATUS_UID[EffortStatus.DONE],
});

/** Statuses hidden when a block does not name its own. */
export const DEFAULT_HIDDEN_RELATION_STATUSES: readonly string[] = Object.freeze([
  `[[${RELATION_STATUS_TRASHED.uid}|${RELATION_STATUS_TRASHED.label}]]`,
  `[[${RELATION_STATUS_CANCELLED.uid}|${RELATION_STATUS_CANCELLED.label}]]`,
]);
/** Statuses that count as closed when a block does not name its own. */
export const DEFAULT_CLOSED_RELATION_STATUSES: readonly string[] = Object.freeze([
  `[[${RELATION_STATUS_DONE.uid}|${RELATION_STATUS_DONE.label}]]`,
]);

/** Which statuses hide a row and which close it (raw link values). */
export interface RelationStatusPolicy {
  readonly hidden: readonly string[];
  readonly closed: readonly string[];
}

export const DEFAULT_RELATION_STATUS_POLICY: RelationStatusPolicy = Object.freeze({
  hidden: DEFAULT_HIDDEN_RELATION_STATUSES,
  closed: DEFAULT_CLOSED_RELATION_STATUSES,
});

const NO_RESOLVER: RelationUidResolver = () => null;

/**
 * The canonical form of a reference — `WikiLinkHelpers.resolveSymbolic`, the
 * SAME form `LayoutSelector` compares classes in (RFC 9821a379 decision 4):
 * `[[uid]]`, `[[uid|label]]` and `[[label]]` of one asset give its label when
 * the resolver knows the uid.
 */
export function canonicalRelationRef(
  value: unknown,
  resolveUid: RelationUidResolver = NO_RESOLVER,
): string {
  if (typeof value !== "string") return "";
  return WikiLinkHelpers.resolveSymbolic(value, resolveUid);
}

/**
 * The identities a reference stands for: its canonical form plus, for a
 * `[[<uid>|…]]` / `[[<uid>]]` link, the uid itself. Two references name the
 * same asset when these sets meet — so a built-in status written as
 * `[[<uid>|<label>]]` matches a row written `[[<uid>]]` even without a resolver.
 */
function referenceKeys(value: string, resolveUid: RelationUidResolver): string[] {
  const keys = new Set<string>();
  const canonical = canonicalRelationRef(value, resolveUid);
  if (canonical) keys.add(canonical);
  const target = value
    .trim()
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .split("|")[0]
    .split("#")[0]
    .trim();
  if (target) keys.add(target);
  return [...keys];
}

/** Whether `value` names one of `refs`. */
export function referencesAny(
  value: string,
  refs: readonly string[],
  resolveUid: RelationUidResolver = NO_RESOLVER,
): boolean {
  if (refs.length === 0) return false;
  const own = referenceKeys(value, resolveUid);
  if (own.length === 0) return false;
  for (const ref of refs) {
    const theirs = referenceKeys(ref, resolveUid);
    if (theirs.some((k) => own.includes(k))) return true;
  }
  return false;
}

/** The status of a row asset and what the rule makes of it. */
export interface RelationStatusVerdict {
  /** Canonical form of `ems__Effort_status`, or `null` when the asset has none. */
  readonly status: string | null;
  readonly hidden: boolean;
  readonly closed: boolean;
}

function statusValue(metadata: Record<string, unknown>): string | null {
  const raw = metadata["ems__Effort_status"];
  const value = Array.isArray(raw) ? raw.find((v) => typeof v === "string") : raw;
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Apply the status rule to a row asset's frontmatter. */
export function classifyRelationStatus(
  metadata: Record<string, unknown>,
  policy: RelationStatusPolicy = DEFAULT_RELATION_STATUS_POLICY,
  resolveUid: RelationUidResolver = NO_RESOLVER,
): RelationStatusVerdict {
  const raw = statusValue(metadata);
  if (raw === null) return { status: null, hidden: false, closed: false };
  return {
    status: canonicalRelationRef(raw, resolveUid) || null,
    hidden: referencesAny(raw, policy.hidden, resolveUid),
    closed: referencesAny(raw, policy.closed, resolveUid),
  };
}

/**
 * Whether the DEFAULT view hides a relation: archived by flag, or its status is
 * one of the default hidden statuses (Trashed, Cancelled). The «show» toggle of
 * the view shows all of them at once.
 */
export function isHiddenInDefaultView(
  relation: { readonly isArchived?: boolean; readonly metadata: Record<string, unknown> },
  resolveUid: RelationUidResolver = NO_RESOLVER,
): boolean {
  if (relation.isArchived === true) return true;
  return classifyRelationStatus(
    relation.metadata,
    DEFAULT_RELATION_STATUS_POLICY,
    resolveUid,
  ).hidden;
}
