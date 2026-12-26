import type { AggregateSkip } from "./AggregateExecutor";

/**
 * The one stderr line that names the values SUM / AVG skipped (req a38c0b2f):
 *
 *   ⚠️ SUM/AVG skipped 3 value(s) that are not numbers or failed to evaluate; the answers
 *   are computed over the remaining values: SUM(?v) AS ?s — 1, AVG(?v) AS ?a — 2
 *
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
  const total = counted.reduce((acc, skip) => acc + skip.skipped, 0);
  const parts = counted.map((skip) => {
    const call = `${skip.aggregation.toUpperCase()}(${skip.argument})`;
    const as = skip.variable.startsWith("__agg") ? "" : ` AS ?${skip.variable}`;
    return `${call}${as} — ${skip.skipped}`;
  });
  const who = entryName === undefined ? "" : `${JSON.stringify(entryName)}: `;
  return (
    `⚠️ ${who}SUM/AVG skipped ${total} value(s) that are not numbers or failed to evaluate; ` +
    `the answers are computed over the remaining values: ${parts.join(", ")}`
  );
}
