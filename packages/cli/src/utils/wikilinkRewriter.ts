import fs from "fs-extra";
import path from "path";
import * as glob from "glob";
import { rewriteWikilinksInContent } from "@kitelev/exocortex-core";

export interface RewriteOptions {
  /** Relative-to-root path of a file to skip during the scan. */
  excludeRelPath?: string;
}

export interface RewriteResult {
  filesScanned: number;
  filesModified: number;
  replacements: number;
  modifiedFiles: string[];
}

/**
 * Rewrites inbound wikilinks pointing to `oldBasename` so the link target
 * becomes `newBasename`. Display label (`|Alias`) is stripped — Obsidian
 * renders the target's `exo__Asset_label` at view time. Anchors (`#Heading`
 * and `^block`) are PRESERVED per RFC 1ce2a226 Phase 3c — they identify a
 * navigation point inside the target document, not its display name.
 *
 * Shapes handled:
 *   [[OldName]]                 -> [[NewBase]]
 *   [[OldName|Display]]         -> [[NewBase]]
 *   [[OldName#Heading]]         -> [[NewBase#Heading]]
 *   [[OldName#Heading|Display]] -> [[NewBase#Heading]]
 *   [[OldName^block]]           -> [[NewBase^block]]
 *   [[OldName^block|Display]]   -> [[NewBase^block]]
 *
 *   ![[OldName]]                -> ![[NewBase]]   (note embed; ems__Bug 7688ef23)
 *
 * Skips fenced code blocks (``` … ```) and inline code (` … `).
 * `excludeRelPath` skips one file; the rename path does NOT pass it — the
 * renamed file's own self-links must be rewritten too (ems__Bug 5b4de3bf).
 */
export async function rewriteInboundWikilinks(
  rootPath: string,
  oldBasename: string,
  newBasename: string,
  opts: RewriteOptions = {},
): Promise<RewriteResult> {
  const { excludeRelPath } = opts;
  const pattern = path.join(rootPath, "**/*.md");
  const files = await glob.glob(pattern, {
    nodir: true,
    ignore: [
      path.join(rootPath, ".obsidian/**"),
      path.join(rootPath, ".trash/**"),
      path.join(rootPath, "**/.obsidian/**"),
      path.join(rootPath, "**/.trash/**"),
    ],
  });

  const result: RewriteResult = {
    filesScanned: 0,
    filesModified: 0,
    replacements: 0,
    modifiedFiles: [],
  };

  for (const absPath of files) {
    const relPath = path.relative(rootPath, absPath);
    if (excludeRelPath && relPath === excludeRelPath) continue;
    result.filesScanned += 1;

    let content: string;
    try {
      content = await fs.readFile(absPath, "utf-8");
    } catch {
      continue;
    }

    const { updated, replacements } = rewriteContent(
      content,
      oldBasename,
      newBasename,
    );

    if (replacements > 0) {
      result.filesModified += 1;
      result.replacements += replacements;
      result.modifiedFiles.push(relPath);
      await fs.writeFile(absPath, updated, "utf-8");
    }
  }

  return result;
}

/**
 * Pure function: rewrite wikilinks (and note embeds) inside a single string,
 * skipping fenced code blocks and inline code spans.
 *
 * The logic lives in core (`rewriteWikilinksInContent`) — ONE carrier shared
 * with the plugin's `ObsidianVaultAdapter.updateLinks` (ems__Bug 7688ef23:
 * the plugin's own regex dropped anchors and rewrote links inside code).
 */
export const rewriteContent = rewriteWikilinksInContent;
