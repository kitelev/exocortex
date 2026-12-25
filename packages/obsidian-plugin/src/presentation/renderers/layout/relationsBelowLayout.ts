/**
 * The default Relations table below a `coexistsWithDefault` Layout (RFC
 * 40ac205a phase 1, req 48009c63-78fa-402b-80f2-c7782b4994ee) — ONE rule for the
 * full page render and the incremental re-render of the Relations section, so
 * both draw the same remainder.
 *
 * The remainder is the core's (`layoutRemainderExclusions` +
 * `computeRelationsRemainder`): the relations without the assets the Layout's
 * backlinks blocks matched and the groups its query blocks bind to
 * `$currentAsset`. When the blocks took EVERY relation `allShown` is set: the
 * section stays (its «+ Add relation» is the page's way to add a relation) but
 * says the relations are shown above instead of «No related assets yet», which
 * would contradict the rows right above it. An asset with no relations at all
 * keeps the plain empty state.
 *
 * @module presentation/renderers/layout
 */

import {
  computeRelationsRemainder,
  layoutRemainderExclusions,
  type Layout,
  type LayoutBlock,
  type RelationRowContext,
  type RelationRowLike,
} from "@kitelev/exocortex-core";

export interface RelationsBelowLayout<R> {
  /** The remainder the Relations table shows. */
  readonly rows: R[];
  /** The Layout's blocks show every relation (and there is at least one). */
  readonly allShown: boolean;
}

export async function relationsBelowLayout<R extends RelationRowLike>(
  layout: Layout,
  relations: R[],
  resolveBlock: (ref: string) => LayoutBlock | null,
  context: RelationRowContext,
  queryBody?: (queryUid: string) => Promise<string | null>,
): Promise<RelationsBelowLayout<R>> {
  const exclusions = await layoutRemainderExclusions(
    layout,
    resolveBlock,
    relations,
    context,
    queryBody,
  );
  const remainder = computeRelationsRemainder(relations, exclusions, context);
  return {
    rows: remainder,
    allShown: remainder.length === 0 && relations.length > 0,
  };
}
