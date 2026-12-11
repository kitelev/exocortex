import type { App, EventRef, MetadataCache } from "obsidian";

/**
 * Resolves once Obsidian's metadata cache has finished its initial parse — at
 * once when it already has (`initialized`, undocumented-but-stable, the same
 * flag ExocortexPlugin's eager index warm-up reads), otherwise on the first
 * `resolved` event — and in any case after `timeoutMs`, so a cache that never
 * reports keeps the caller's base behaviour instead of hanging it.
 *
 * bug 195a42b2 (review round 2): the onload REST resume runs at
 * `onLayoutReady`, when the cache is typically NOT resolved yet. Judged on a
 * cold cache, the target profile reads as empty and the resume is refused
 * (TS-floor) — a refusal that would close the recovery window for good although
 * the next reload would have resumed. The resume waits for this first.
 */
export function waitForMetadataCacheReady(app: App, timeoutMs: number): Promise<void> {
  const cache = app.metadataCache as MetadataCache & { initialized?: boolean };
  if (cache.initialized === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    // `done` only ever runs later (a timer or an event), after both consts
    // below are initialised.
    const done = (): void => {
      clearTimeout(timer);
      cache.offref(ref);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const ref: EventRef = cache.on("resolved", done);
  });
}
