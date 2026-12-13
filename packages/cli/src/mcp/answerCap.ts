/**
 * The size cap of a read-only MCP answer (req 91151e0c).
 *
 * The Claude connector accepts a tool answer of about 150 000 characters, so the
 * server answers one JSON document of at most {@link MAX_ANSWER_CHARS} characters.
 * When the CLI output is longer, whole result rows (or whole text lines) are
 * dropped from the end and the envelope says `truncated: true` — the answer is
 * never cut inside a value, so it always stays valid JSON.
 */

/** Upper bound of one serialised answer, in UTF-16 code units (`String.length`). */
export const MAX_ANSWER_CHARS = 140_000;

/** What a read tool answers: the CLI's JSON document (or its text) and the cut flag. */
export interface AnswerEnvelope {
  data: unknown;
  truncated: boolean;
}

/**
 * Parse the CLI output as one JSON document.
 *
 * Some commands print progress lines before the document (`describe-class`
 * prints «Loading vault …»), so parsing starts at the first line that opens an
 * object or an array. Text that is not JSON is returned as trimmed text.
 */
export function parseCliOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  const lines = stdout.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const head = lines[index].trimStart();
    if (head.startsWith("{") || head.startsWith("[")) {
      try {
        return JSON.parse(lines.slice(index).join("\n"));
      } catch {
        break;
      }
    }
  }
  return trimmed;
}

type Path = (string | number)[];

/** The longest array inside `value` (by serialised length), searched a few levels deep. */
function longestArrayPath(value: unknown, depth = 0, path: Path = []): { path: Path; size: number } | null {
  if (depth > 4 || value === null || typeof value !== "object") {
    return null;
  }
  let best: { path: Path; size: number } | null = null;
  if (Array.isArray(value)) {
    if (value.length > 0) {
      best = { path, size: JSON.stringify(value).length };
    }
    return best;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const found = longestArrayPath(child, depth + 1, [...path, key]);
    if (found !== null && (best === null || found.size > best.size)) {
      best = found;
    }
  }
  return best;
}

/** A copy of `value` whose array at `path` keeps only its first `keep` elements. */
function withArrayPrefix(value: unknown, path: Path, keep: number): unknown {
  if (path.length === 0) {
    return (value as unknown[]).slice(0, keep);
  }
  const [head, ...rest] = path;
  const copy = { ...(value as Record<string, unknown>) };
  copy[head as string] = withArrayPrefix(copy[head as string], rest, keep);
  return copy;
}

function serialise(envelope: AnswerEnvelope): string {
  return JSON.stringify(envelope);
}

/** The largest `n` in [0, upper] for which `fits(n)` holds; `fits` is monotone and `fits(0)` is checked by the caller. */
function largestFitting(upper: number, fits: (n: number) => boolean): number {
  let low = 0;
  let high = upper;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

/** Keep whole lines of `text` from the start while the envelope fits. */
function capLines(text: string, limit: number): AnswerEnvelope {
  const lines = text.split("\n");
  const build = (n: number): AnswerEnvelope => ({ data: lines.slice(0, n).join("\n"), truncated: true });
  const keep = largestFitting(lines.length, (n) => serialise(build(n)).length <= limit);
  if (keep > 0) {
    return build(keep);
  }
  // A single line longer than the limit: cut it at a code-point boundary.
  const first = Array.from(lines[0] ?? "");
  const cut = largestFitting(first.length, (n) => serialise({ data: first.slice(0, n).join(""), truncated: true }).length <= limit);
  return { data: first.slice(0, cut).join(""), truncated: true };
}

/**
 * Wrap the CLI output into an answer of at most `limit` characters.
 *
 * @returns the serialised envelope `{"data":…,"truncated":…}`.
 */
export function capAnswer(stdout: string, limit: number = MAX_ANSWER_CHARS): string {
  const data = parseCliOutput(stdout);
  const whole: AnswerEnvelope = { data, truncated: false };
  const wholeText = serialise(whole);
  if (wholeText.length <= limit) {
    return wholeText;
  }

  if (typeof data !== "string") {
    const target = longestArrayPath(data);
    if (target !== null) {
      const array = target.path.reduce<unknown>((node, key) => (node as Record<string, unknown>)[key as string], data) as unknown[];
      const build = (n: number): AnswerEnvelope => ({ data: withArrayPrefix(data, target.path, n), truncated: true });
      if (serialise(build(0)).length <= limit) {
        const keep = largestFitting(array.length, (n) => serialise(build(n)).length <= limit);
        return serialise(build(keep));
      }
    }
    // The document without its rows is still too long: fall back to its text.
    return serialise(capLines(JSON.stringify(data, null, 2), limit));
  }
  return serialise(capLines(data, limit));
}
