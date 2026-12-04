/**
 * The ONE carrier of the rename-to-uid wikilink rewrite, shared by the CLI
 * (`FileSystemVaultAdapter.updateLinks` → `rewriteInboundWikilinks`) and the
 * plugin (`ObsidianVaultAdapter.updateLinks`) — ems__Bug 7688ef23: the plugin
 * kept its own regex, which dropped the `#Heading` / `^block` anchor and
 * rewrote links inside code and embeds, while the CLI preserved/skipped them.
 *
 * Pure string logic, no Node API: the plugin runs it on mobile too.
 *
 * Rewrites wikilinks whose target is `oldBasename` so the target becomes
 * `newBasename`. The display label (`|Alias`) is stripped — Obsidian renders
 * the target's `exo__Asset_label` at view time. Anchors (`#Heading`, `^block`)
 * are PRESERVED (RFC 1ce2a226 Phase 3c, req 8dc90308) — they point inside the
 * target document, not at its name.
 *
 *   [[OldName]]                 -> [[NewBase]]
 *   [[OldName|Display]]         -> [[NewBase]]
 *   [[OldName#Heading]]         -> [[NewBase#Heading]]
 *   [[OldName#Heading|Display]] -> [[NewBase#Heading]]
 *   [[OldName^block]]           -> [[NewBase^block]]
 *   [[OldName^block|Display]]   -> [[NewBase^block]]
 *
 * Skips fenced code blocks (``` … ```), inline code (` … `), and embeds
 * (`![[…]]`).
 */
export function rewriteWikilinksInContent(
  content: string,
  oldBasename: string,
  newBasename: string,
): { updated: string; replacements: number } {
  // Split content by fenced code blocks (```...```), preserving fences.
  // Even-indexed segments are prose; odd-indexed are code.
  const fenceParts = content.split(/(^```[\s\S]*?^```)/m);
  let replacements = 0;

  for (let i = 0; i < fenceParts.length; i++) {
    if (i % 2 === 1) continue; // code block — keep as-is
    const segment = fenceParts[i];
    const out = rewriteProseSegment(segment, oldBasename, newBasename);
    replacements += out.replacements;
    fenceParts[i] = out.updated;
  }

  return { updated: fenceParts.join(""), replacements };
}

function rewriteProseSegment(
  segment: string,
  oldBasename: string,
  newBasename: string,
): { updated: string; replacements: number } {
  // Split by inline code spans (`...`). Preserve them.
  const inlineParts = segment.split(/(`[^`\n]*`)/);
  let replacements = 0;

  for (let i = 0; i < inlineParts.length; i++) {
    if (i % 2 === 1) continue; // inline code — keep as-is
    const out = replaceWikilinks(inlineParts[i], oldBasename, newBasename);
    replacements += out.replacements;
    inlineParts[i] = out.updated;
  }

  return { updated: inlineParts.join(""), replacements };
}

function replaceWikilinks(
  text: string,
  oldBasename: string,
  newBasename: string,
): { updated: string; replacements: number } {
  // Group 1: an optional `!` — an embed `![[...]]`, returned unchanged. A
  //          lookbehind `(?<!!)` would say the same, but the plugin runs this
  //          on mobile too and iOS < 16.4 rejects lookbehinds at parse time
  //          (eslint obsidianmd/regex-lookbehind).
  // Group 2: link target (no |, #, ^, ], [, newline)
  // Group 3: optional anchor (#heading or ^block) including the leading
  //          sigil; PRESERVED in the output per RFC 1ce2a226 Phase 3c.
  // Optional non-capturing |alias — dropped (strip-canon policy).
  const regex =
    /(!?)\[\[([^[\]\n|#^]+)((?:[#^][^[\]\n|]*)?)(?:\|[^[\]\n]*)?\]\]/g;
  let replacements = 0;

  // Function replacer: `newBasename` may hold `$&` / `$1`, which a string
  // replacement would read as a pattern.
  const updated = text.replace(regex, (_match, bang, target, anchor) => {
    if (bang) return _match; // embed — keep as-is
    const trimmedTarget = target.trim();
    if (trimmedTarget !== oldBasename) return _match;
    replacements += 1;
    return `[[${newBasename}${anchor}]]`;
  });

  return { updated, replacements };
}
