/**
 * Wikilink extraction for the broken-links check (RFC dc99ef69, step 2).
 *
 * Pure text functions shared by every reader (CLI fs-walk, plugin
 * `vault.cachedRead` — desktop and mobile): the same bytes give the same links
 * on every surface, because the extraction — frontmatter included — runs here,
 * in core, over the note text, not in the reader.
 *
 * What counts as a link:
 * - body: every `[[…]]` / `![[…]]` OUTSIDE a fenced code block (``` / ~~~,
 *   also inside a quote; it closes only on a bare fence of the same character
 *   and at least the same length, as in CommonMark), an inline code span, an
 *   HTML comment `<!-- -->` and an Obsidian comment `%% %%`. Comment markers
 *   inside an inline code span are text, not comment markers; a link after
 *   `-->` / `%%` on the closing line counts.
 * - frontmatter: a value that is a wikilink AS A WHOLE — a top-level string
 *   `"[[x]]"`, a list item `"[[x]]"`, or the unquoted YAML form `[[x]]` (which
 *   YAML parses as a one-element list inside a one-element list). A wikilink
 *   inside prose of a property is not a link (the graph converter reads only a
 *   whole value, `NoteToRDFConverter.extractWikilink`).
 */
import * as yaml from "js-yaml";
import { matchFrontmatterBlock } from "../../utilities/frontmatterBlock";

const LINK_AT = /!?\[\[([^[\]\n]+?)\]\]/y;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})[ \t]*$/;
const INLINE_CODE_RE = /(`+)(.+?)\1/g;
const WHOLE_LINK_RE = /^\[\[([^\]]+)\]\]$/;

/** Strip any of the characters `chars` from the start of `s` (Python `lstrip`). */
function lstripChars(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i])) i += 1;
  return s.slice(i);
}

/** Start → end offsets of the inline code spans of a line. */
function codeSpans(line: string): Map<number, number> {
  const spans = new Map<number, number>();
  INLINE_CODE_RE.lastIndex = 0;
  for (let m = INLINE_CODE_RE.exec(line); m !== null; m = INLINE_CODE_RE.exec(line)) {
    spans.set(m.index, m.index + m[0].length);
  }
  return spans;
}

/**
 * Inner texts (`target#anchor|alias`, without the brackets and `!`) of the
 * wikilinks in a note body that Obsidian treats as links — code and comments
 * excluded. Order of appearance.
 */
export function bodyWikilinks(body: string): string[] {
  const out: string[] = [];
  let inFence: string | null = null;
  let inHtml = false;
  let inPct = false;
  for (const line of body.split("\n")) {
    if (!inHtml && !inPct) {
      const bare = lstripChars(line, " \t>");
      if (inFence !== null) {
        const close = FENCE_CLOSE_RE.exec(bare);
        if (close !== null && close[1][0] === inFence[0] && close[1].length >= inFence.length) {
          inFence = null;
        }
        continue; // the whole fenced block, both fence lines included, is code
      }
      const open = FENCE_OPEN_RE.exec(bare);
      if (open !== null) {
        inFence = open[1];
        continue;
      }
    }
    const spans = codeSpans(line);
    let i = 0;
    while (i < line.length) {
      if (inHtml) {
        if (line.startsWith("-->", i)) {
          inHtml = false;
          i += 3;
        } else i += 1;
        continue;
      }
      if (inPct) {
        if (line.startsWith("%%", i)) {
          inPct = false;
          i += 2;
        } else i += 1;
        continue;
      }
      const spanEnd = spans.get(i);
      if (spanEnd !== undefined) {
        i = spanEnd; // inline code: neither links nor comment markers
        continue;
      }
      if (line.startsWith("<!--", i)) {
        inHtml = true;
        i += 4;
        continue;
      }
      if (line.startsWith("%%", i)) {
        inPct = true;
        i += 2;
        continue;
      }
      LINK_AT.lastIndex = i;
      const link = LINK_AT.exec(line);
      if (link !== null) {
        out.push(link[1]);
        i += link[0].length;
        continue;
      }
      i += 1;
    }
  }
  return out;
}

/** The inner text of a frontmatter value that is a wikilink as a whole, or null. */
function wholeLink(value: unknown): string | null {
  if (typeof value === "string") {
    const m = WHOLE_LINK_RE.exec(value.trim());
    return m === null ? null : m[1];
  }
  // Unquoted `[[x]]` — YAML reads it as [["x"]].
  if (
    Array.isArray(value) &&
    value.length === 1 &&
    Array.isArray(value[0]) &&
    value[0].length === 1 &&
    typeof value[0][0] === "string"
  ) {
    const inner = value[0][0].trim();
    return inner.length > 0 && !/[[\]\n]/.test(inner) ? inner : null;
  }
  return null;
}

/**
 * `{key, link}` for every frontmatter value (top-level, or an item of a
 * top-level list) that is a wikilink as a whole. Key order of the object, then
 * list order.
 */
export function frontmatterWikilinks(
  fm: Readonly<Record<string, unknown>>,
): Array<{ key: string; link: string }> {
  const out: Array<{ key: string; link: string }> = [];
  for (const [key, value] of Object.entries(fm)) {
    const whole = wholeLink(value);
    if (whole !== null) {
      out.push({ key, link: whole });
      continue;
    }
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      const link = wholeLink(item);
      if (link !== null) out.push({ key, link });
    }
  }
  return out;
}

/** YAML mapping of a frontmatter block, or null — quietly (the reader already warned). */
function parseQuietly(block: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = yaml.load(block, { schema: yaml.YAML11_SCHEMA });
  } catch {
    try {
      parsed = yaml.load(block, { json: true, schema: yaml.YAML11_SCHEMA });
    } catch {
      return null;
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** A note split into its parsed frontmatter (`{}` when none or malformed) and its body. */
export function splitNote(text: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const block = matchFrontmatterBlock(text);
  if (block === null) return { frontmatter: {}, body: text };
  return {
    frontmatter: parseQuietly(block.body) ?? {},
    body: text.slice(block.blockEnd),
  };
}
