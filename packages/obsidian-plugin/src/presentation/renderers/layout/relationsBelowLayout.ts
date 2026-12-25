/**
 * The default Relations table below a `coexistsWithDefault` Layout (RFC
 * 40ac205a phase 1, req 48009c63-78fa-402b-80f2-c7782b4994ee) — ONE rule for the
 * full page render and the incremental re-render of the Relations section, so
 * both draw the same remainder.
 *
 * The remainder is the core's (`layoutRemainderExclusions` +
 * `computeRelationsRemainder`): the relations without the assets the Layout's
 * backlinks blocks matched and the groups its query blocks bind to
 * `$currentAsset`. When the blocks took EVERY relation the table is not drawn
 * at all (`null`): its empty state «No related assets yet» would contradict the
 * rows right above it. An asset with no relations at all keeps the empty state
 * and its «+ Add relation» affordance (`[]`).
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

export async function relationsBelowLayout<R extends RelationRowLike>(
  layout: Layout,
  relations: R[],
  resolveBlock: (ref: string) => LayoutBlock | null,
  context: RelationRowContext,
  queryBody?: (queryUid: string) => Promise<string | null>,
): Promise<R[] | null> {
  const exclusions = await layoutRemainderExclusions(
    layout,
    resolveBlock,
    relations,
    context,
    queryBody,
  );
  const remainder = computeRelationsRemainder(relations, exclusions, context);
  if (remainder.length === 0 && relations.length > 0) return null;
  return remainder;
}
