/**
 * Moved to `@kitelev/exocortex-core` (`application/relations/reifiedRelations.ts`) by
 * RFC 40ac205a phase 1 — the core computes an asset's relations, the plugin
 * draws them. This module keeps the plugin's import path for its callers.
 */
export {
  getReifiedRelations,
  labelToSymbolicIRI,
  symbolicIriToPropertyKey,
  predicateKeyFromLabelObjects,
  reifiedPredicateFrontmatterKey,
  type ReifiedRelation,
  type ReifiedRelationsAsset,
  type GetReifiedRelationsParams,
} from "@kitelev/exocortex-core";
