/**
 * collectAssetRelations — the incoming relations of an asset, computed in the
 * core (RFC 40ac205a phase 1, req 48009c63-78fa-402b-80f2-c7782b4994ee).
 *
 * Moved from the plugin's `RelationsRenderer.getAssetRelations` so that every
 * surface — the Obsidian plugin, the CLI, the mini-app — reads the SAME list:
 *
 *  - inline relations: each source note that links to the asset, matched by the
 *    asset's file name and, failing that, by its `exo__Asset_uid`; one relation
 *    per referencing frontmatter property, or one body-link relation when the
 *    source references the asset only in its body;
 *  - reification plumbing suppressed: a source referencing the asset ONLY through
 *    `exo__Statement_*` slots is an `exo__Statement` asset, its logical edge comes
 *    through the reified path below (RFC `93a0b2ee` Task 1.3);
 *  - reified relations merged from the asset's `exo__Statement` instances, gated
 *    on store readiness and filtered to genuine relation predicates, deduplicated
 *    against the inline set (inline-wins).
 *
 * Everything Obsidian-specific stays behind {@link AssetRelationsPort}: the
 * backlinks index, frontmatter reads, labels and file stats. Display names and
 * the blocked flag are presentation and stay with the caller.
 *
 * @module application/relations
 */

import type { ITripleStore } from "../../interfaces/ITripleStore";
import { IRI } from "../../domain/models/rdf/IRI";
import { Namespace } from "../../domain/models/rdf/Namespace";
import { iriToVaultPath } from "../../infrastructure/vault/iri";
import { iriToObsidianName } from "../../utilities/iriToObsidianName";
import { MetadataHelpers } from "../../utilities/MetadataHelpers";
import {
  getReifiedRelations,
  labelToSymbolicIRI,
  symbolicIriToPropertyKey,
  type ReifiedRelation,
} from "./reifiedRelations";

/**
 * RFC `93a0b2ee` Task 1.3 — convert a symbolic predicate IRI to its frontmatter
 * property-key form (`<prefix>__<localName>`) for dedup + grouping. It handles
 * dash-bearing prefixes (`exo-ims#relatesToConcept` → `exo-ims__relatesToConcept`)
 * — as `Namespace.fromTermIRI` also does since issue #4350 — since the
 * dedup key must canonicalise the inline frontmatter key and the reified
 * predicate IRI to the SAME token. Non-ontology IRIs pass through unchanged.
 *
 * ⛔ req e750782f-907b-4573-99ce-f9a5e3150418: delegates to the SHARED inverse
 * ({@link symbolicIriToPropertyKey} → `Namespace.fromTermIRI`) instead of a
 * hand-rolled `https://exocortex.my/ontology/` anchor. The anchor read only the
 * ad-hoc base, so a REGISTERED W3C predicate — `skos__exactMatch`, emitted as
 * `http://www.w3.org/2004/02/skos/core#exactMatch` once skos is registered —
 * reached the group heading AND the dedup key as a raw IRI: a desk mapping
 * written both inline and as an `exo__Statement` rendered twice. The same held
 * for the registered `rdfs__`/`owl__` predicates before this change.
 */
export function predicateIriToKey(iri: string): string {
  return symbolicIriToPropertyKey(iri) ?? iri;
}

/**
 * RFC `93a0b2ee` Task 1.3 — frontmatter keys that are reification PLUMBING: a
 * backlink referencing the open asset via one of these is an `exo__Statement`
 * asset surfacing as a raw backlink, NOT a logical relation. Its logical edge is
 * rendered via the reified path, so the plumbing backlink is suppressed to avoid
 * double-representing the same edge.
 */
export const REIFICATION_PLUMBING_KEYS: ReadonlySet<string> = new Set([
  "exo__Statement_subject",
  "exo__Statement_predicate",
  "exo__Statement_object",
]);

const RDF_TYPE_IRI: string = Namespace.RDF.term("type").value;
const EXO_BASE: string = Namespace.EXO.iri.value;
const RDFS_BASE: string = Namespace.RDFS.iri.value;
const OWL_BASE: string = Namespace.OWL.iri.value;
/**
 * `exo#` local-name prefixes dropped WHOLESALE from the reified path:
 * `Instance_` on volume grounds (every instance backlinks its class, and those
 * edges already come through the inline path), `Statement_` as reification
 * plumbing. ⛔ `Class_` is NOT a wholesale prefix (ems__Bug `2c7b99a3`):
 * `Class_superClass` is a genuine class-to-class relation.
 */
const EXO_NON_RELATION_LOCALNAME_PREFIXES = ["Instance_", "Statement_"];
/**
 * The LITERAL / definition-metadata `exo#Class_*` properties — dropped
 * explicitly; the OBJECT relation `Class_superClass` passes (ems__Bug
 * `2c7b99a3`). `Class_ontology` is denied as a TBD-semantics stub.
 */
const EXO_NON_RELATION_CLASS_LOCALNAMES: ReadonlySet<string> = new Set([
  "Class_name",
  "Class_description",
  "Class_ontology",
]);
/**
 * The LITERAL `exo#Asset_*` metadata properties — dropped explicitly. The OBJECT
 * `exo:Asset_*` relations (`Asset_relates`, `Asset_prototype`, …) pass, matching
 * what the inline path surfaces.
 */
const EXO_NON_RELATION_ASSET_LOCALNAMES: ReadonlySet<string> = new Set([
  "Asset_label",
  "Asset_uid",
  "Asset_createdAt",
  "Asset_updatedAt",
  "Asset_archived", // req 960d7a3f — canonical archive flag (literal, not a relation)
  "Asset_isArchived",
  "Asset_description",
]);

/**
 * True when `predicateIri` is a SYSTEM / metadata / plumbing predicate that must
 * NOT be surfaced as a relation (RFC `93a0b2ee` Task 1.2). A denylist, not an
 * allowlist: relation predicates are open-ended (user-defined).
 */
export function isNonRelationPredicate(predicateIri: string): boolean {
  if (predicateIri === RDF_TYPE_IRI) return true;
  if (predicateIri.startsWith(RDFS_BASE) || predicateIri.startsWith(OWL_BASE)) {
    return true;
  }
  if (predicateIri.startsWith(EXO_BASE)) {
    const localName = predicateIri.slice(EXO_BASE.length);
    if (EXO_NON_RELATION_ASSET_LOCALNAMES.has(localName)) return true;
    if (EXO_NON_RELATION_CLASS_LOCALNAMES.has(localName)) return true;
    return EXO_NON_RELATION_LOCALNAME_PREFIXES.some((p) =>
      localName.startsWith(p),
    );
  }
  return false;
}

/** File facts of a vault note, or `null` when there is no such note. */
export interface RelationsPortFile {
  readonly ctime?: number;
  readonly mtime?: number;
  /** The note's own file name without extension; absent ⇒ derived from its path. */
  readonly basename?: string;
}

/**
 * What {@link collectAssetRelations} reads from the vault. The plugin backs it
 * with Obsidian's backlinks cache and metadataCache; the CLI with its own index.
 */
export interface AssetRelationsPort {
  /** Vault paths of the notes that link to `targetPath` (frontmatter or body). */
  backlinks(targetPath: string): Iterable<string> | null | undefined;
  /** The note at `path`, or `null` when no such note exists. */
  file(path: string): RelationsPortFile | null;
  /** Frontmatter of the note at `path`, or `null`. */
  frontmatter(path: string): Record<string, unknown> | null;
  /**
   * The display label of the note at `path` (the plugin's
   * `AssetMetadataService.getAssetLabel`), or `null`. Absent ⇒ the note's own
   * `exo__Asset_label`.
   */
  label?(path: string): string | null;
  /**
   * Whether the effort with this (raw) frontmatter is blocked — the plugin's
   * `BlockerHelpers.isEffortBlocked`. Absent ⇒ the relation carries no flag.
   */
  isBlocked?(metadata: Record<string, unknown>): boolean;
}

/**
 * The reified-relation source: the live triple store, its readiness probe and
 * the indexer's path → IRI function (R5 dual-IRI). Absent ⇒ no reified
 * relations (back-compat).
 */
export interface ReifiedRelationsSource {
  readonly store: ITripleStore;
  readonly notePathToIRI: (path: string) => IRI;
  /** Cold-start gate: while it returns false no reified relation is read. */
  readonly isReady?: () => boolean;
}

/**
 * One incoming relation of an asset. `propertyName` is the frontmatter key (or
 * the reified predicate's key) that points at the asset; absent ⇒ a body link.
 */
export interface CollectedRelation {
  /** Vault path of the related asset, or its IRI when it is not a vault note. */
  readonly path: string;
  readonly basename: string;
  /** The related asset's label, else its file name. */
  readonly title: string;
  /** The related asset's frontmatter, `exo__Asset_label` set to the resolved label. */
  readonly metadata: Record<string, unknown>;
  readonly propertyName?: string;
  readonly isBodyLink: boolean;
  /** Archived by flag (`exo__Asset_archived` and its aliases). */
  readonly isArchived: boolean;
  /** {@link AssetRelationsPort.isBlocked} of the related asset; absent without that port. */
  readonly isBlocked?: boolean;
  readonly created: number;
  readonly modified: number;
  readonly provenance: "inline" | "reified";
  readonly statementPath?: string;
  readonly assetSpace?: string;
}

export interface CollectAssetRelationsTarget {
  readonly path: string;
  readonly basename: string;
}

/**
 * req 66b5d674 (RFC 40ac205a phase 2) — the properties of a source that name the
 * target by one of its NAMES: a wikilink to its `exo__Asset_label` or to one of
 * its `aliases` (`[[Main goal]]`, `[[tst__Task]]`), or — for a `prefix__Name`
 * label — the bare value `prefix__Name` the converter reads as the target's
 * symbolic IRI. Added to the properties found by file name and uid, so a link of
 * any of these forms is a property relation, not a body link.
 *
 * The match is EXACT: the link target (before `|` and `#`) equals the name. A
 * path-suffix match (`[[notes/Index]]` against the alias `Index`), which the
 * file-name lookup allows, would credit the target with a link to another file.
 */
export function referencingPropertiesByName(
  metadata: Record<string, unknown>,
  targetFrontmatter: Record<string, unknown> | null,
): string[] {
  if (!targetFrontmatter) return [];
  const names = new Set<string>();
  const rawLabel = targetFrontmatter.exo__Asset_label;
  const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
  if (label) names.add(label);
  const rawAliases = targetFrontmatter.aliases;
  const aliases = Array.isArray(rawAliases) ? rawAliases : [rawAliases];
  for (const alias of aliases) {
    if (typeof alias === "string" && alias.trim()) names.add(alias.trim());
  }
  if (names.size === 0) return [];
  const symbolicLabel = label && labelToSymbolicIRI(label) !== null ? label : null;
  const isBareSymbolic = (value: unknown): boolean =>
    symbolicLabel !== null &&
    (typeof value === "string"
      ? value.trim() === symbolicLabel
      : Array.isArray(value) && value.some((v) => typeof v === "string" && v.trim() === symbolicLabel));
  const properties: string[] = [];
  const add = (key: string): void => {
    if (!properties.includes(key)) properties.push(key);
  };
  const linksByName = (value: unknown): boolean => {
    if (typeof value === "string") {
      const wikiLink = /\[\[([^[\]]+)\]\]/g;
      let match: RegExpExecArray | null;
      while ((match = wikiLink.exec(value)) !== null) {
        const linkTarget = match[1].split("|")[0].split("#")[0].trim();
        if (names.has(linkTarget)) return true;
      }
      return false;
    }
    return Array.isArray(value) && value.some(linksByName);
  };
  for (const [key, value] of Object.entries(metadata)) {
    if (linksByName(value) || isBareSymbolic(value)) add(key);
  }
  return properties;
}

function labelOf(port: AssetRelationsPort, path: string): string | null {
  return port.label ? port.label(path) : null;
}

/**
 * Fetch the asset's reified relations from its `exo__Statement` instances —
 * GATED on store readiness and FILTERED to genuine relation predicates
 * (RFC `93a0b2ee` §C1, Task 1.2). Returns `[]` — never a partial set — when the
 * source is absent or not ready (cold start: the next render fills them in).
 */
export async function getReifiedRelationsGated(
  target: CollectAssetRelationsTarget,
  port: AssetRelationsPort,
  source: ReifiedRelationsSource | undefined,
): Promise<ReifiedRelation[]> {
  if (!source) return [];
  if (source.isReady && !source.isReady()) return [];
  const label =
    labelOf(port, target.path) ??
    (port.frontmatter(target.path)?.exo__Asset_label as string | undefined) ??
    null;
  const reified = await getReifiedRelations({
    file: { path: target.path, label },
    store: source.store,
    notePathToIRI: source.notePathToIRI,
  });
  return reified.filter((r) => !isNonRelationPredicate(r.predicate));
}

/**
 * The incoming relations of `target`: inline relations first (in backlink
 * order), then the reified ones that are not already represented inline.
 */
export async function collectAssetRelations(
  target: CollectAssetRelationsTarget,
  port: AssetRelationsPort,
  reifiedSource?: ReifiedRelationsSource,
): Promise<CollectedRelation[]> {
  const relations: CollectedRelation[] = [];
  const backlinks = port.backlinks(target.path);
  if (backlinks) {
    for (const sourcePath of backlinks) {
      const sourceFile = port.file(sourcePath);
      if (!sourceFile || !sourcePath.endsWith(".md")) continue;
      const metadata = port.frontmatter(sourcePath) || {};
      const isArchived = MetadataHelpers.isAssetArchived(metadata);
      const basename = sourceFile.basename ?? basenameOf(sourcePath);

      // Match by basename first; also match by UID for files where the
      // filename doesn't equal the UUID (e.g. human-readable names).
      let referencingProperties = MetadataHelpers.findAllReferencingProperties(
        metadata,
        target.basename,
      );
      if (referencingProperties.length === 0) {
        const uid = port.frontmatter(target.path)?.exo__Asset_uid;
        if (uid && typeof uid === "string") {
          referencingProperties = MetadataHelpers.findAllReferencingProperties(
            metadata,
            uid,
          );
        }
      }
      // req 66b5d674 — a property naming the target by its label, an alias or
      // its bare `prefix__Name` is a relation too, beside the ones found by file
      // name or uid (a source may use several forms in different properties).
      const byName = referencingPropertiesByName(
        metadata,
        port.frontmatter(target.path),
      ).filter((key) => !referencingProperties.includes(key));
      if (byName.length > 0) {
        referencingProperties = [...referencingProperties, ...byName];
      }

      // A source referencing the asset ONLY via exo__Statement_* slots is a
      // statement asset surfacing as plumbing; its logical edge comes through
      // the reified path. A source with a real relation property keeps that one.
      if (referencingProperties.length > 0) {
        const withoutPlumbing = referencingProperties.filter(
          (p) => !REIFICATION_PLUMBING_KEYS.has(p),
        );
        if (withoutPlumbing.length === 0) continue;
        referencingProperties = withoutPlumbing;
      }

      const enrichedMetadata: Record<string, unknown> = { ...metadata };
      const resolvedLabel = labelOf(port, sourcePath);
      if (resolvedLabel) enrichedMetadata.exo__Asset_label = resolvedLabel;
      const rawTitle = enrichedMetadata.exo__Asset_label;
      const title =
        typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : basename;
      const created = sourceFile.ctime || 0;
      const modified = sourceFile.mtime || 0;
      const blocked = port.isBlocked ? { isBlocked: port.isBlocked(metadata) } : {};

      if (referencingProperties.length > 0) {
        for (const propertyName of referencingProperties) {
          relations.push({
            path: sourcePath,
            basename,
            title,
            metadata: enrichedMetadata,
            propertyName,
            isBodyLink: false,
            isArchived,
            ...blocked,
            created,
            modified,
            provenance: "inline",
          });
        }
      } else {
        relations.push({
          path: sourcePath,
          basename,
          title,
          metadata: enrichedMetadata,
          propertyName: undefined,
          isBodyLink: true,
          isArchived,
          ...blocked,
          created,
          modified,
          provenance: "inline",
        });
      }
    }
  }

  await mergeReifiedRelations(target, port, reifiedSource, relations);
  return relations;
}

function basenameOf(path: string): string {
  return path.split("/").pop()?.replace(/\.md$/, "") ?? path;
}

/**
 * RFC `93a0b2ee` Task 1.3 — merge the reified relations into `relations`,
 * deduplicating against the inline ones (inline-wins).
 *
 * Each relation is canonicalised to `(subjectToken, predicateKey, objectToken)`
 * where an entity token is its `exo__Asset_uid` (`uid:…`), falling back to its
 * vault path (`path:…`) or the raw IRI (`iri:…`). A reified relation whose key
 * is already among the inline relations is dropped — the inline form is the
 * one that travels when the asset is shared. Literal-object statements are
 * property values, not relations (RFC R6), and are skipped. `relations` is
 * mutated in place: the reified relations are appended.
 */
export async function mergeReifiedRelations(
  target: CollectAssetRelationsTarget,
  port: AssetRelationsPort,
  source: ReifiedRelationsSource | undefined,
  relations: CollectedRelation[],
): Promise<void> {
  const reified = await getReifiedRelationsGated(target, port, source);
  if (reified.length === 0 || !source) return;
  const store = source.store;

  const aFm = port.frontmatter(target.path);
  const aUid = aFm?.exo__Asset_uid;
  const aToken =
    typeof aUid === "string" && aUid ? `uid:${aUid}` : `path:${target.path}`;
  const aLabel =
    labelOf(port, target.path) ??
    (aFm?.exo__Asset_label as string | undefined) ??
    null;
  const aSymbolic = labelToSymbolicIRI(aLabel)?.value;
  const exoAssetLabel = Namespace.EXO.term("Asset_label");

  // A path-form IRI → the referenced asset's dedup token via its frontmatter
  // uid — the SAME source the inline seed reads. `null` for a non-vault IRI.
  const pathIriToToken = (iri: string): string | null => {
    const path = iriToVaultPath(iri);
    if (!path) return null;
    if (path === target.path) return aToken;
    const uid = port.file(path) ? port.frontmatter(path)?.exo__Asset_uid : undefined;
    return typeof uid === "string" && uid ? `uid:${uid}` : `path:${path}`;
  };

  // The frontmatter KEY a reified predicate stands for. A PATH-form predicate
  // IRI (its definition's label is not `prefix__Local`) resolves through the
  // definition's own label (issue #4011). Fail-open: the raw IRI.
  const predicateKey = (iri: string): string => {
    const canonical = predicateIriToKey(iri);
    if (canonical !== iri) return canonical;
    const path = iriToVaultPath(iri);
    if (!path) return iri;
    const label = port.file(path) ? port.frontmatter(path)?.exo__Asset_label : undefined;
    return typeof label === "string" && label.trim() ? label.trim() : iri;
  };

  // A symbolic ontology IRI of the OTHER end resolves back to its vault asset
  // (the inverse of `labelToSymbolicIRI`), so both forms canonicalise to the
  // SAME `uid:` token and inline-wins fires (ems__Bug `2c7b99a3` sibling #3924).
  const tokenFor = async (iri: string): Promise<string> => {
    if (iri === aSymbolic) return aToken;
    const pathToken = pathIriToToken(iri);
    if (pathToken !== null) return pathToken;
    if (symbolicIriToPropertyKey(iri)) {
      const labelHits = await store.match(undefined, exoAssetLabel, new IRI(iri));
      for (const t of labelHits) {
        if (t.subject instanceof IRI) {
          const token = pathIriToToken(t.subject.value);
          if (token !== null) return token;
        }
      }
    }
    return `iri:${iri}`;
  };

  const seenKeys = new Set<string>();
  for (const rel of relations) {
    if (rel.provenance !== "inline" || !rel.propertyName) continue;
    const srcUid = rel.metadata?.exo__Asset_uid;
    const srcToken =
      typeof srcUid === "string" && srcUid ? `uid:${srcUid}` : `path:${rel.path}`;
    seenKeys.add(`${srcToken}|${rel.propertyName}|${aToken}`);
  }

  for (const r of reified) {
    if (r.objectIsLiteral) continue;

    const subjToken = await tokenFor(r.subject);
    const objToken = await tokenFor(r.object);
    const key = `${subjToken}|${predicateKey(r.predicate)}|${objToken}`;
    if (seenKeys.has(key)) continue; // inline-wins + reified-vs-reified dedup
    seenKeys.add(key);

    // The displayed "related asset" is the OTHER end of the edge.
    const otherIri = r.direction === "outgoing" ? r.object : r.subject;
    const otherPath = iriToVaultPath(otherIri);
    let basename: string;
    let title: string;
    let metadata: Record<string, unknown>;
    let created = 0;
    let modified = 0;
    if (otherPath) {
      const f = port.file(otherPath);
      basename = basenameOf(otherPath);
      const fm = f ? port.frontmatter(otherPath) : null;
      metadata = fm ? { ...fm } : {};
      const lbl = labelOf(port, otherPath);
      title = lbl ?? (metadata.exo__Asset_label as string | undefined) ?? basename;
      created = f?.ctime ?? 0;
      modified = f?.mtime ?? 0;
    } else {
      // Symbolic / non-vault other end (e.g. a class IRI) — best-effort name.
      const name = iriToObsidianName(otherIri) ?? otherIri;
      basename = name;
      title = name;
      metadata = {};
    }

    relations.push({
      path: otherPath ?? otherIri,
      basename,
      title,
      metadata,
      propertyName: predicateKey(r.predicate),
      isBodyLink: false,
      isArchived: MetadataHelpers.isAssetArchived(metadata),
      ...(port.isBlocked ? { isBlocked: port.isBlocked(metadata) } : {}),
      created,
      modified,
      provenance: "reified",
      statementPath: r.statementPath ?? undefined,
      assetSpace: r.assetSpace ?? undefined,
    });
  }
}
