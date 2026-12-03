/**
 * Wikilink extraction for the broken-links check (RFC dc99ef69, step 2).
 *
 * Pure text functions shared by every reader (CLI fs-walk, plugin
 * `vault.cachedRead` — desktop and mobile): the same bytes give the same links
 * on every surface, because the extraction runs here, in core, not in the
 * reader.
 *
 * What counts as a link (the rule the census of the link-repair direction uses,
 * RFC dc99ef69 «Починка ссылок: план», Фаза 0):
 * - body: every `[[…]]` / `![[…]]` OUTSIDE a fenced code block (``` / ~~~,
 *   also inside a quote), an inline code span, an HTML comment `<!-- -->` and an
 *   Obsidian comment `%% %%`;
 * - frontmatter: a value that is a wikilink AS A WHOLE — a top-level string
 *   `"[[x]]"`, a list item `"[[x]]"`, or the unquoted YAML form `[[x]]` (which
 *   YAML parses as a one-element list inside a one-element list). A wikilink
 *   inside prose of a property is not a link (the graph converter reads only a
 *   whole value, `NoteToRDFConverter.extractWikilink`).
 */

const LINK_RE = /!?\[\[([^[\]\n]+?)\]\]/g;
const FENCE_RE = /^(`{3,}|~{3,})/;
const INLINE_CODE_RE = /(`+)(.+?)\1/g;
const WHOLE_LINK_RE = /^\[\[([^\]]+)\]\]$/;
const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/;

/** Strip the leading `---…---` frontmatter block; the rest is the body. */
export function markdownBody(text: string): string {
  if (!text.startsWith("---")) return text;
  const m = FRONTMATTER_RE.exec(text);
  return m === null ? text : text.slice(m[0].length);
}

/** Count non-overlapping occurrences of `needle` in `hay`. */
function countOf(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

/** Strip any of the characters `chars` from the start of `s` (Python `lstrip`). */
function lstripChars(s: string, chars: string): string {
  let i = 0;
  while (i < s.length && chars.includes(s[i])) i += 1;
  return s.slice(i);
}

/** True when `<!--` opens in `s` and its last opening is not closed by `-->`. */
function opensHtmlComment(s: string): boolean {
  const at = s.lastIndexOf("<!--");
  return at !== -1 && !s.slice(at).includes("-->");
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
    const fence = FENCE_RE.exec(lstripChars(line, " \t>"));
    if (inFence !== null) {
      if (
        fence !== null &&
        fence[1][0] === inFence[0] &&
        fence[1].length >= inFence.length
      ) {
        inFence = null;
      }
      continue; // the whole fenced block, both fence lines included, is code
    }
    if (fence !== null) {
      inFence = fence[1];
      continue;
    }
    const spans: Array<[number, number]> = [];
    INLINE_CODE_RE.lastIndex = 0;
    for (let cm = INLINE_CODE_RE.exec(line); cm !== null; cm = INLINE_CODE_RE.exec(line)) {
      spans.push([cm.index, cm.index + cm[0].length]);
    }
    LINK_RE.lastIndex = 0;
    for (let mm = LINK_RE.exec(line); mm !== null; mm = LINK_RE.exec(line)) {
      const pos = mm.index;
      if (spans.some(([a, b]) => a <= pos && pos < b)) continue; // inline code
      const pre = line.slice(0, pos);
      if (inHtml || opensHtmlComment(pre)) continue; // <!-- … -->
      if (inPct || countOf(pre, "%%") % 2 === 1) continue; // %% … %%
      out.push(mm[1]);
    }
    if (opensHtmlComment(line)) inHtml = true;
    else if (inHtml && line.includes("-->")) inHtml = false;
    if (countOf(line, "%%") % 2 === 1) inPct = !inPct;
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
