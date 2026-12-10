/**
 * «Register for sync» descriptor builder (Issue #3707).
 *
 * A knowledge pack added via «Add a knowledge pack» (tarball mount, RFC 0005
 * Phase 1) materialises its files at `assetspaces/<owner>/<repo>` but carries NO
 * `exo__AssetSpace` descriptor of its own. ExoSync's discovery is class-based,
 * vault-wide ({@link classifySpaceDeclaration} over `exo__AssetSpace` + a
 * `_source` URL), so a pack with no such descriptor is NEVER enumerated into the
 * materialised sync set — the user's edits in it silently do not sync
 * (`collectSyncRepoSpecs` surfaces it only as a `mountedNotDeclared` notice,
 * FINDING-3).
 *
 * This pure builder produces the descriptor the «Register for sync» affordance
 * writes INTO the pack folder to close that gap. It is platform-free (no I/O, no
 * YAML, no Obsidian / Node API) so the same descriptor shape is shared by the
 * plugin command and any unit/integration test — the caller serialises the
 * `frontmatter` with whichever `YamlCodec` it already owns and writes
 * `<uid>.md` via its own filesystem port (`vault.adapter` in the plugin → free
 * Desktop↔Mobile parity).
 *
 * Descriptor shape (mirrors a proven registry descriptor, e.g.
 * `colleaguej/exoas-ecorp`):
 *   - `exo__Instance_class` — `[[<ASSET_SPACE_CLASS_UID>]]` (the discriminator
 *     `isAssetSpaceFrontmatter` matches).
 *   - `exo__AssetSpace_source` — the plain `https://github.com/<owner>/<repo>`
 *     URL (`readSpaceSource` reads it; the SAME allowlist
 *     `parseStrictGitHubRepoURL` the sync layer enforces).
 *   - `exo__AssetSpace_namespace` — the repo basename minus the `exoas-` prefix.
 *   - `exo__Asset_isDefinedBy` — the pack's own namespace ontology
 *     (`anchorOntologyUid`, chosen by {@link selectPackAnchorOntology}); the
 *     caller writes the descriptor into that ontology's folder, so the
 *     co-location invariant holds and the schema check (`isDefinedBy` →
 *     `exo__Ontology`) passes. Without an anchor the builder falls back to a
 *     SELF-anchor (`[[<own-uid>]]`) — the descriptor then stays at the pack root,
 *     and the schema check flags it until the pack has an ontology (ems__Bug
 *     fef098dc, req f3465725).
 */

import {
  ASSET_SPACE_CLASS_UID,
  parseStrictGitHubRepoURL,
} from "./spaceSpecCore";

/** `exo__Ontology` class UID — the class an `exo__Asset_isDefinedBy` target must carry. */
export const ONTOLOGY_CLASS_UID = "829b9b3b-6fc3-4276-be6a-27d3398c012e";

/** Inputs to {@link buildAssetSpaceDescriptor}. */
export interface AssetSpaceDescriptorInput {
  /** Fresh UUID for the descriptor asset (caller supplies — platform RNG). */
  uid: string;
  /** The pack's `https://github.com/<owner>/<repo>` source URL. */
  sourceUrl: string;
  /**
   * Namespace override. When omitted, derived from the repo basename
   * ({@link deriveAssetSpaceNamespace}).
   */
  namespace?: string;
  /** ISO-8601 timestamp for createdAt/updatedAt (caller supplies — no clock here). */
  createdAt: string;
  /**
   * UID of the pack's own ontology to anchor the descriptor to
   * ({@link selectPackAnchorOntology}). Blank / omitted ⇒ SELF-anchor fallback.
   */
  anchorOntologyUid?: string;
}

/** A built `exo__AssetSpace` descriptor, ready for the caller to serialise + write. */
export interface AssetSpaceDescriptor {
  /** `<uid>.md` — the file to write into the pack folder. */
  fileName: string;
  /** The frontmatter object (caller serialises with its own `YamlCodec`). */
  frontmatter: Record<string, unknown>;
  /** Markdown body (everything after the frontmatter block). */
  body: string;
}

/**
 * Derive an AssetSpace namespace from its GitHub source URL: the repo basename
 * with a leading `exoas-` stripped (`…/kitelev/exoas-pmbok` → `pmbok`). Returns
 * `null` when the URL is not a plain `https://github.com/<owner>/<repo>` (the
 * sync allowlist) or the stripped repo is empty.
 */
export function deriveAssetSpaceNamespace(sourceUrl: string): string | null {
  if (typeof sourceUrl !== "string") return null;
  const parsed = parseStrictGitHubRepoURL(sourceUrl.replace(/\.git$/i, ""));
  if (parsed === null) return null;
  const repo = parsed.repo;
  const ns = repo.startsWith("exoas-") ? repo.slice("exoas-".length) : repo;
  return ns.length > 0 ? ns : null;
}

/**
 * Build the `exo__AssetSpace` descriptor for a mounted-but-undeclared pack.
 * Pure — returns `null` (no throw) when the source URL is not a plain
 * `https://github.com/<owner>/<repo>` URL, the uid is blank, or no namespace can
 * be derived (and none was supplied). The caller warns-and-skips on `null`.
 */
export function buildAssetSpaceDescriptor(
  input: AssetSpaceDescriptorInput,
): AssetSpaceDescriptor | null {
  const uid = typeof input.uid === "string" ? input.uid.trim() : "";
  if (uid.length === 0) return null;

  const normalized =
    typeof input.sourceUrl === "string"
      ? input.sourceUrl.replace(/\.git$/i, "")
      : "";
  const parsed = parseStrictGitHubRepoURL(normalized);
  if (parsed === null) return null;

  const namespace =
    (typeof input.namespace === "string" && input.namespace.trim().length > 0
      ? input.namespace.trim()
      : deriveAssetSpaceNamespace(normalized)) ?? "";
  if (namespace.length === 0) return null;

  const label = `${parsed.owner}/${parsed.repo}`;
  const createdAt =
    typeof input.createdAt === "string" && input.createdAt.length > 0
      ? input.createdAt
      : new Date(0).toISOString();

  // Key order mirrors a proven registry descriptor (uid, isDefinedBy, ts,
  // class, label, source, namespace, aliases) for readable diffs.
  // Anchor: the pack's ontology when the caller found one; otherwise the
  // SELF-anchor fallback (the schema flags it until the pack has an ontology).
  const anchor =
    typeof input.anchorOntologyUid === "string"
      ? input.anchorOntologyUid.trim()
      : "";
  const frontmatter: Record<string, unknown> = {
    exo__Asset_uid: uid,
    exo__Asset_isDefinedBy: `[[${anchor.length > 0 ? anchor : uid}]]`,
    exo__Asset_createdAt: createdAt,
    exo__Asset_updatedAt: createdAt,
    exo__Instance_class: [`[[${ASSET_SPACE_CLASS_UID}]]`],
    exo__Asset_label: label,
    exo__AssetSpace_source: normalized,
    exo__AssetSpace_namespace: namespace,
    aliases: [`$${namespace} AssetSpace`],
  };

  const body =
    `exo__AssetSpace descriptor for \`${label}\` — registered for ExoSync ` +
    `(#3707). Mount path \`assetspaces/${parsed.owner}/${parsed.repo}/\`.`;

  return { fileName: `${uid}.md`, frontmatter, body };
}

// ── Anchor ontology of a pack (ems__Bug fef098dc, req f3465725) ──────────

/** An ontology found inside a mounted pack — a candidate anchor for its descriptor. */
export interface PackOntologyCandidate {
  /** The ontology's `exo__Asset_uid` (lower case). */
  uid: string;
  /** Vault-relative folder holding the ontology file (no trailing slash). */
  folder: string;
  /**
   * False when the ontology declares a NON-EMPTY `exo__Ontology_admits` that
   * does not list `exo__AssetSpace` — a descriptor anchored there would break
   * the ontology-membership audit, so it is not an eligible anchor.
   */
  admitsAssetSpace: boolean;
}

const WIKILINK_UID =
  /\[\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\|[^\]]*)?\]\]/gi;

function wikilinkUids(value: unknown): string[] {
  const items: unknown[] = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    WIKILINK_UID.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIKILINK_UID.exec(item)) !== null) out.push(m[1].toLowerCase());
  }
  return out;
}

/**
 * Read one file's frontmatter as a pack-ontology candidate: an asset whose
 * `exo__Instance_class` references `exo__Ontology` and whose
 * `exo__Asset_isDefinedBy` points at itself (the namespace-ontology pattern).
 * Anything else ⇒ `null`. Pure — the caller supplies the parsed frontmatter.
 */
export function readPackOntologyCandidate(
  fm: Record<string, unknown> | null | undefined,
  filePath: string,
): PackOntologyCandidate | null {
  if (fm === null || fm === undefined) return null;
  const rawUid = fm["exo__Asset_uid"];
  if (typeof rawUid !== "string" || rawUid.trim().length === 0) return null;
  const uid = rawUid.trim().toLowerCase();
  if (!wikilinkUids(fm["exo__Instance_class"]).includes(ONTOLOGY_CLASS_UID)) {
    return null;
  }
  if (!wikilinkUids(fm["exo__Asset_isDefinedBy"]).includes(uid)) return null;
  const admits = wikilinkUids(fm["exo__Ontology_admits"]);
  const slash = filePath.lastIndexOf("/");
  return {
    uid,
    folder: slash < 0 ? "" : filePath.slice(0, slash),
    admitsAssetSpace:
      admits.length === 0 || admits.includes(ASSET_SPACE_CLASS_UID),
  };
}

/**
 * Pick the ontology a pack's descriptor is anchored to: among the eligible
 * candidates inside `mountPath`, the single one in `<mountPath>/<namespace>`;
 * when that folder holds none, the pack's single eligible ontology. Several in
 * `<mountPath>/<namespace>`, several elsewhere with none there, or none at all
 * ⇒ `null` — the caller falls back to the SELF-anchor at the pack root.
 */
export function selectPackAnchorOntology(
  candidates: readonly PackOntologyCandidate[],
  mountPath: string,
  namespace: string,
): PackOntologyCandidate | null {
  const root = mountPath.replace(/\/+$/, "");
  const eligible = candidates.filter(
    (c) =>
      c.admitsAssetSpace &&
      (c.folder === root || c.folder.startsWith(`${root}/`)),
  );
  const inNamespace = eligible.filter((c) => c.folder === `${root}/${namespace}`);
  if (inNamespace.length === 1) return inNamespace[0];
  // Several in <namespace>/ also land here: they make `eligible` ≥ 2 ⇒ null.
  return inNamespace.length === 0 && eligible.length === 1 ? eligible[0] : null;
}
