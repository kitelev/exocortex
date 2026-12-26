import type { AggregateSkip } from "./AggregateExecutor";

/**
 * The one stderr line that names the values SUM / AVG skipped (req a38c0b2f):
 *
 *   ⚠️ SUM/AVG skipped values that are not numbers or failed to evaluate; the answers are
 *   computed over the remaining values: SUM(?v) AS ?s — 1, AVG(?v) AS ?a — 2
 *
 * No total: one bad value under both SUM and AVG is skipped twice, and a sum of the
 * per-aggregate counts would read as two bad values (independent review).
 * In a batch the line starts with the entry's name in quotes (`⚠️ "costs": SUM/AVG …`).
 * ` AS ?<var>` is left out for an aggregate inside an expression (an internal `__aggN`).
 * `null` when nothing was skipped — the caller prints nothing then.
 */
export function formatAggregateSkipNotice(
  skips: readonly AggregateSkip[] | undefined,
  entryName?: string,
): string | null {
  const counted = (skips ?? []).filter((skip) => skip.skipped > 0);
  if (counted.length === 0) return null;
  const parts = counted.map((skip) => {
    const call = `${skip.aggregation.toUpperCase()}(${skip.argument})`;
    const as = skip.variable.startsWith("__agg") ? "" : ` AS ?${skip.variable}`;
    return `${call}${as} — ${skip.skipped}`;
  });
  const who = entryName === undefined ? "" : `${JSON.stringify(entryName)}: `;
  return (
    `⚠️ ${who}SUM/AVG skipped values that are not numbers or failed to evaluate; ` +
    `the answers are computed over the remaining values: ${parts.join(", ")}`
  );
}

/**
 * The batch form of a notice stored without an entry name (the result cache is keyed by the
 * query text alone, so `query` and every batch entry with that text share the entry): the
 * name is added when the line is printed, never stored (independent review).
 */
export function aggregateSkipNoticeForEntry(notice: string, entryName: string): string {
  const prefix = "⚠️ SUM/AVG skipped ";
  return notice.startsWith(prefix) ? `⚠️ ${JSON.stringify(entryName)}: ${notice.slice("⚠️ ".length)}` : notice;
}
