/**
 * The metadataCache class resolver, in a module of its own so that the
 * presentation layer can use it without loading the service factories of
 * `ServiceRegistryPopulator` (and `@kitelev/exocortex-services` with them).
 *
 * @module infrastructure/services
 */

import type { App } from "obsidian";
import type { ClassRefResolver } from "@kitelev/exocortex-core";

/**
 * Build a `ClassRefResolver` (UUID → symbolic class label) backed by
 * Obsidian's `metadataCache`. After RFC-004 UID-canon, parent class
 * refs in frontmatter are stored as `[[<uuid>]]`; resolving the UUID
 * to the target file's `exo__Asset_label` recovers the symbolic name
 * (`ems__Area`, `ems__Project`, ...) needed for parent-property
 * branching. Returns `null` when the linkpath does not resolve or the
 * target has no label.
 */
export function createMetadataClassResolver(app: App): ClassRefResolver {
  return (uuid: string): string | null => {
    const target = app.metadataCache.getFirstLinkpathDest(uuid, "");
    if (!target) return null;
    const cache = app.metadataCache.getFileCache(target);
    const label = cache?.frontmatter?.exo__Asset_label;
    return typeof label === "string" && label.length > 0 ? label : null;
  };
}
