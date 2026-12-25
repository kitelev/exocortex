# ExoQL statistical aggregates (`agg:`)

ExoQL extends SPARQL 1.1's `COUNT/SUM/AVG/MIN/MAX/GROUP_CONCAT/SAMPLE` with a namespace
of statistical aggregates:

```sparql
PREFIX agg: <https://exocortex.my/ontology/agg#>
```

They compose with `GROUP BY`, `HAVING` and `ORDER BY` like any built-in aggregate, and
work from both the CLI (`exocortex-cli query`) and `sparql` / `exoql` code blocks.

> Every example below was executed against a real vault; the numbers are actual output,
> not illustrations.

## Single-column

| Aggregate                                   | Returns                                   |
| ------------------------------------------- | ----------------------------------------- |
| `agg:median(?x)`                            | median (same as `agg:percentile50`)       |
| `agg:variance(?x)`                          | population variance                       |
| `agg:stddev(?x)`                            | population standard deviation (√variance) |
| `agg:mode(?x)`                              | most frequent value                       |
| `agg:percentile25` `50` `75` `90` `95` `99` | that percentile                           |

```sparql
PREFIX exo: <https://exocortex.my/ontology/exo#>
PREFIX agg: <https://exocortex.my/ontology/agg#>
SELECT (agg:median(?n) AS ?med) (agg:stddev(?n) AS ?sd) (agg:percentile90(?n) AS ?p90)
WHERE { ?s exo:Asset_label ?l . BIND(STRLEN(?l) AS ?n) }
```

```
med = 33      sd = 40.359      p90 = 74
```

⚠ **The percentile set is fixed, not parametric.** `agg:percentile33` is not registered
and raises — it does not fall back to anything:

```
Unknown aggregate agg:percentile33. Registered: agg:corr, agg:intercept, agg:median, …
```

The error lists what IS registered, so a typo (`agg:medain`) is self-correcting.

## Two-column

| Aggregate               | Returns                                |
| ----------------------- | -------------------------------------- |
| `agg:corr(?x, ?y)`      | Pearson correlation r                  |
| `agg:slope(?x, ?y)`     | least-squares slope b in `y = a + b·x` |
| `agg:intercept(?x, ?y)` | least-squares intercept a              |
| `agg:corrP(?x, ?y)`     | two-sided p-value of Pearson's r (H0 ρ = 0; t with df = n − 2) |
| `agg:spearman(?x, ?y)`  | Spearman's ρ — Pearson over ranks, ties get the average rank |
| `agg:spearmanP(?x, ?y)` | two-sided p-value of Spearman's ρ (same t-approximation as `scipy.stats.spearmanr`) |

p-values need n ≥ 3 (n = 2 ⇒ `NaN`). At n = 3 a p below ≈ 6e-7 is reported as 0, and with
values near epoch seconds p is accurate to ~1e-5; from n = 5 both effects are below 1e-12.

Accumulation is single-pass and O(1) in group size — running means and centred
co-moments (Welford), so data far from zero (hours, epoch seconds) keeps full
precision and a constant column yields exactly zero variance. No pair is retained,
unlike `agg:median`. `agg:spearman` and `agg:spearmanP` are the exception: ranking needs
every pair, so they keep O(n) memory, like `agg:median`.

```sparql
SELECT (agg:corr(?x, ?y) AS ?r) (agg:slope(?x, ?y) AS ?b) (agg:intercept(?x, ?y) AS ?a)
WHERE { ?s ex:x ?x . ?s ex:y ?y }
```

## Two-group comparison

| Aggregate | Returns |
| --- | --- |
| `agg:meanDiff(?grp, ?v)` | mean of the second group minus the first, groups ordered by key (`"no"`/`"yes"` ⇒ yes − no) |
| `agg:mannWhitneyP(?grp, ?v)` | two-sided Mann–Whitney p-value (exact for a group ≤ 8 without ties, else normal with tie and continuity corrections — as `scipy.stats.mannwhitneyu`) |
| `agg:welchP(?grp, ?v)` | two-sided Welch t-test p-value (as `scipy.stats.ttest_ind(equal_var=False)`) |

The first argument is the group key, the second the measured value:
`BIND(IF(BOUND(?event), "yes", "no") AS ?grp)`. A row counts only when the key is bound
and the value is numeric and finite. Keys are compared by their string value in
code-point order — an integer `1` and a string `"1"` are one group, and numeric keys sort
as text (`"10"` before `"9"`), so prefer string labels. Not exactly two groups ⇒ `NaN`;
Welch needs two values per group and some spread; every value tied gives Mann–Whitney
p = 1 (as scipy). All three keep every value — O(n) memory, like `agg:median`; the exact
Mann–Whitney path costs O(m²·n) time for a small group of m against n values.

```sparql
SELECT (agg:meanDiff(?grp, ?mood) AS ?d) (agg:mannWhitneyP(?grp, ?mood) AS ?pmw) (agg:welchP(?grp, ?mood) AS ?pw)
WHERE { ?o k:SelfObservation_mood ?mood . OPTIONAL { ?o ex:afterWorkout ?w } BIND(IF(BOUND(?w), "yes", "no") AS ?grp) }
```

A pair is counted **only when both columns are numeric**: an unbound or non-numeric `?y`
skips that pair rather than shifting the `?x`-only sums.

### ⛔ Undefined answers are `NaN`, never `0`

When `n < 2`, or either column is constant (zero variance), the two-column aggregates
return `NaN`^^`xsd:double`.

This is deliberate and **differs from the single-column aggregates**, which return `0`
on empty input. For a median `0` is merely arbitrary; for a correlation it is a
specific, wrong finding a reader would act on — _"measured, no correlation"_ is a
different claim from _"the question has no answer"_. Check for `NaN` before treating a
correlation as a result.

## Arity is checked

Each aggregate declares how many columns it consumes, and a mismatched call raises
rather than silently dropping the extra argument:

```
agg:corr(?x)        →  agg:corr takes exactly 2 arguments, got 1
agg:median(?x, ?y)  →  agg:median takes exactly 1 argument, got 2
```

Before this check, `agg:median(?x, ?y)` answered with the median of `?x` alone — a
plausible one-column number in place of the two-column statistic that was asked for.

## With `GROUP BY`

```sparql
PREFIX exo: <https://exocortex.my/ontology/exo#>
PREFIX ems: <https://exocortex.my/ontology/ems#>
PREFIX agg: <https://exocortex.my/ontology/agg#>
SELECT ?st (COUNT(?t) AS ?n) (agg:median(?len) AS ?med)
WHERE { ?t ems:Effort_status ?st . ?t exo:Asset_label ?l . BIND(STRLEN(?l) AS ?len) }
GROUP BY ?st ORDER BY DESC(?n)
```

```
ems#EffortStatusDone      n = 724   med = 70
ems#EffortStatusBacklog   n = 231   med = 64
```

## Registering your own

`CustomAggregateRegistry.getInstance().register(iri, aggregate)` takes an object with
`init()` / `step(state, value, value2?)` / `finalize(state) → Literal`, plus an optional
`arity: 1 | 2` (omitted means 1). A registered IRI outside the `agg:` namespace is
resolved the same way; the namespace only governs which unknown names raise.

## Implementation

- `packages/core/src/infrastructure/sparql/aggregates/BuiltInAggregates.ts` — the registry
- `.../aggregates/CustomAggregateRegistry.ts` — the `CustomAggregate` contract
- `.../algebra/AggregateTranslator.ts` — name resolution and the arity check
- `.../executors/AggregateExecutor.ts` — accumulation over solutions
