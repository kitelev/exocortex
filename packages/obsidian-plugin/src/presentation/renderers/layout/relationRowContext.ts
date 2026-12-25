/**
 * The plugin side of the core relation rules (RFC 40ac205a phase 1, req
 * 48009c63-78fa-402b-80f2-c7782b4994ee): how the core reads classes in a vault
 * opened by Obsidian.
 *
 * - `resolveUid` — UUID → `exo__Asset_label` of its asset, the same resolver
 *   the Layout selector uses (`createMetadataClassResolver`), so a block and
 *   the selector canonicalise a class reference the same way.
 * - `superClassesOf` — the raw `exo__Class_superClass` values of the class a
 *   reference names, read from `metadataCache`. A reference resolves by the
 *   link target (`[[uid]]`, `[[uid|label]]`) or a bare file name; a bare label
 *   that is not a file name resolves to nothing (no parents).
 *
 * @module presentation/renderers/layout
 */

import type { App } from "obsidian";
import type { RelationRowContext } from "@kitelev/exocortex-core";
import { createMetadataClassResolver } from "@plugin/infrastructure/services/ServiceRegistryPopulator";

/** The link target of a reference: `[[a|b]]` → `a`, `[[a#h]]` → `a`, `a` → `a`. */
function linkTarget(ref: string): string {
  const trimmed = ref.trim();
  const inner =
    trimmed.startsWith("[[") && trimmed.endsWith("]]")
      ? trimmed.slice(2, -2)
      : trimmed;
  const pipe = inner.indexOf("|");
  const target = pipe >= 0 ? inner.slice(0, pipe) : inner;
  const hash = target.indexOf("#");
  return (hash >= 0 ? target.slice(0, hash) : target).trim();
}

export function createRelationRowContext(app: App): RelationRowContext {
  return {
    resolveUid: createMetadataClassResolver(app),
    superClassesOf: (classRef: string): readonly string[] => {
      const target = linkTarget(classRef);
      if (!target) return [];
      const file = app.metadataCache.getFirstLinkpathDest(target, "");
      if (!file) return [];
      const raw = app.metadataCache.getFileCache(file)?.frontmatter?.[
        "exo__Class_superClass"
      ] as unknown;
      if (Array.isArray(raw)) {
        return raw.filter((v): v is string => typeof v === "string");
      }
      return typeof raw === "string" ? [raw] : [];
    },
  };
}
