import { Literal } from "../../../domain/models/rdf/Literal";
import { IRI } from "../../../domain/models/rdf/IRI";
import type { CustomAggregate, AggregateState, Term } from "./CustomAggregateRegistry";

const XSD_DECIMAL = new IRI("http://www.w3.org/2001/XMLSchema#decimal");
const XSD_DOUBLE = new IRI("http://www.w3.org/2001/XMLSchema#double");

/**
 * Standard namespace for Exocortex custom aggregates.
 */
export const EXO_AGGREGATE_NS = "https://exocortex.my/ontology/agg#";

/**
 * Helper function to extract numeric value from an RDF term.
 *
 * @param term - The term to extract value from
 * @returns Numeric value or NaN if not numeric
 */
/** parseFloat plus the xsd:double spellings of infinity ("INF", "+INF", "-INF"), which it reads as NaN. */
function parseNumber(text: string): number {
  const t = text.trim();
  if (t === "INF" || t === "+INF") return Infinity;
  if (t === "-INF") return -Infinity;
  return parseFloat(t);
}

export function getNumericValue(term: Term): number {
  if (term === null || term === undefined) {
    return NaN;
  }

  if (typeof term === "number") {
    return term;
  }

  if (typeof term === "string") {
    return parseNumber(term);
  }

  if (term instanceof Literal) {
    return parseNumber(term.value);
  }

  if (term instanceof IRI) {
    return NaN;
  }

  if (typeof term === "boolean") {
    return term ? 1 : 0;
  }

  return NaN;
}

/**
 * Result of a single-column aggregate whose group holds no finite value. A truly empty
 * group keeps the historical 0; a group whose every value was skipped as infinite is
 * NaN^^xsd:double — 0 would read as a measurement («variance 0 = all equal»), the
 * finding req 6609ac35 forbids for corr (bug 8bb5e8ac, review of PR #4784).
 */
function allSkipped(dropped: number | undefined): Literal {
  return dropped ? new Literal("NaN", XSD_DOUBLE) : createDecimalLiteral(0);
}

/**
 * (a + b) / 2 without overflow: with opposite signs the sum cannot overflow, with equal
 * signs a + (b − a)/2 cannot — and neither form loses subnormals the way a/2 + b/2 does.
 */
function midpoint(a: number, b: number): number {
  return Math.sign(a) !== Math.sign(b) ? (a + b) / 2 : a + (b - a) / 2;
}

/**
 * Helper to create a decimal literal from a number.
 *
 * @param value - The numeric value
 * @returns A Literal with xsd:decimal datatype
 */
export function createDecimalLiteral(value: number): Literal {
  return new Literal(String(value), XSD_DECIMAL);
}

/**
 * Helper to create a double literal from a number.
 *
 * @param value - The numeric value
 * @returns A Literal with xsd:double datatype
 */
export function createDoubleLiteral(value: number): Literal {
  return new Literal(String(value), XSD_DOUBLE);
}

/**
 * State for median calculation.
 */
interface MedianState extends AggregateState {
  values: number[];
  /** Values skipped as non-finite: an all-skipped group is NaN, not the empty-group 0. */
  dropped?: number;
}

/**
 * Median aggregate function.
 *
 * Calculates the median (middle value) of a set of numeric values.
 * For an even number of values, returns the average of the two middle values.
 *
 * IRI: https://exocortex.my/ontology/agg#median
 *
 * Example SPARQL:
 * ```sparql
 * PREFIX agg: <https://exocortex.my/ontology/agg#>
 *
 * SELECT ?category (agg:median(?price) AS ?medianPrice)
 * WHERE {
 *   ?product :category ?category ;
 *            :price ?price .
 * }
 * GROUP BY ?category
 * ```
 */
export const medianAggregate: CustomAggregate = {
  init(): MedianState {
    return { values: [] };
  },

  step(state: AggregateState, value: Term): void {
    const medianState = state as MedianState;
    const num = getNumericValue(value);
    if (Number.isFinite(num)) {
      medianState.values.push(num);
    } else if (!Number.isNaN(num)) {
      medianState.dropped = (medianState.dropped ?? 0) + 1;
    }
  },

  finalize(state: AggregateState): Literal {
    const medianState = state as MedianState;
    const { values } = medianState;

    if (values.length === 0) {
      return allSkipped(medianState.dropped);
    }

    // Sort values for median calculation
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);

    // For odd length: return middle value
    // For even length: return average of two middle values
    const median = sorted.length % 2 !== 0
      ? sorted[mid]
      : midpoint(sorted[mid - 1], sorted[mid]);

    return finiteDecimal(median);
  },
};

/**
 * State for variance calculation.
 */
interface VarianceState extends AggregateState {
  values: number[];
  /** Values skipped as non-finite: an all-skipped group is NaN, not the empty-group 0. */
  dropped?: number;
}

/**
 * Variance aggregate function.
 *
 * Calculates the population variance of a set of numeric values.
 * Formula: Σ(x - μ)² / N
 *
 * IRI: https://exocortex.my/ontology/agg#variance
 *
 * Example SPARQL:
 * ```sparql
 * PREFIX agg: <https://exocortex.my/ontology/agg#>
 *
 * SELECT ?group (agg:variance(?score) AS ?scoreVariance)
 * WHERE {
 *   ?item :group ?group ;
 *         :score ?score .
 * }
 * GROUP BY ?group
 * ```
 */
export const varianceAggregate: CustomAggregate = {
  init(): VarianceState {
    return { values: [] };
  },

  step(state: AggregateState, value: Term): void {
    const varState = state as VarianceState;
    const num = getNumericValue(value);
    if (Number.isFinite(num)) {
      varState.values.push(num);
    } else if (!Number.isNaN(num)) {
      varState.dropped = (varState.dropped ?? 0) + 1;
    }
  },

  finalize(state: AggregateState): Literal {
    const varState = state as VarianceState;
    const { values } = varState;

    if (values.length === 0) {
      return allSkipped(varState.dropped);
    }

    // Calculate mean
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;

    // Calculate variance: sum of squared differences from mean / count
    const variance =
      values.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / values.length;

    // Squared deviations overflow beyond ~1e154 even for finite input (bug 8bb5e8ac).
    return finiteDecimal(variance);
  },
};

/**
 * Standard deviation aggregate function.
 *
 * Calculates the population standard deviation of a set of numeric values.
 * Formula: √(Σ(x - μ)² / N)
 *
 * IRI: https://exocortex.my/ontology/agg#stddev
 *
 * Example SPARQL:
 * ```sparql
 * PREFIX agg: <https://exocortex.my/ontology/agg#>
 *
 * SELECT ?group (agg:stddev(?score) AS ?scoreStdDev)
 * WHERE {
 *   ?item :group ?group ;
 *         :score ?score .
 * }
 * GROUP BY ?group
 * ```
 */
export const stddevAggregate: CustomAggregate = {
  init(): VarianceState {
    return { values: [] };
  },

  step(state: AggregateState, value: Term): void {
    varianceAggregate.step(state, value);
  },

  finalize(state: AggregateState): Literal {
    const varState = state as VarianceState;
    const { values } = varState;

    if (values.length === 0) {
      return allSkipped(varState.dropped);
    }

    // Calculate mean
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;

    // Calculate variance
    const variance =
      values.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / values.length;

    // Standard deviation is square root of variance
    return finiteDecimal(Math.sqrt(variance));
  },
};

/**
 * State for mode calculation.
 */
interface ModeState extends AggregateState {
  counts: Map<string, number>;
  values: Map<string, Term>;
}

/**
 * Mode aggregate function.
 *
 * Returns the most frequently occurring value in a group.
 * If multiple values have the same highest frequency, returns one of them.
 *
 * IRI: https://exocortex.my/ontology/agg#mode
 *
 * Example SPARQL:
 * ```sparql
 * PREFIX agg: <https://exocortex.my/ontology/agg#>
 *
 * SELECT ?category (agg:mode(?status) AS ?mostCommonStatus)
 * WHERE {
 *   ?item :category ?category ;
 *         :status ?status .
 * }
 * GROUP BY ?category
 * ```
 */
export const modeAggregate: CustomAggregate = {
  init(): ModeState {
    return {
      counts: new Map(),
      values: new Map(),
    };
  },

  step(state: AggregateState, value: Term): void {
    if (value === null || value === undefined) {
      return;
    }

    const modeState = state as ModeState;
    const key = String(value instanceof Literal || value instanceof IRI ? value.value : value);

    const currentCount = modeState.counts.get(key) || 0;
    modeState.counts.set(key, currentCount + 1);
    modeState.values.set(key, value);
  },

  finalize(state: AggregateState): Literal {
    const modeState = state as ModeState;

    if (modeState.counts.size === 0) {
      // An empty group gives the empty string; it was a lone space, the stand-in for a
      // Literal that could not be empty (ems__Bug 91bed780).
      return Literal.emptyString(new IRI("http://www.w3.org/2001/XMLSchema#string"));
    }

    // Find the key with highest count
    let maxKey = "";
    let maxCount = 0;

    for (const [key, count] of modeState.counts) {
      if (count > maxCount) {
        maxCount = count;
        maxKey = key;
      }
    }

    // Return the most frequent value
    const originalValue = modeState.values.get(maxKey);
    if (originalValue instanceof Literal) {
      return originalValue;
    }

    // For numeric mode, return as decimal
    const num = parseFloat(maxKey);
    if (!isNaN(num)) {
      return createDecimalLiteral(num);
    }

    return new Literal(maxKey, new IRI("http://www.w3.org/2001/XMLSchema#string"));
  },
};

/**
 * State for percentile calculation.
 */
interface PercentileState extends AggregateState {
  values: number[];
  /** Values skipped as non-finite: an all-skipped group is NaN, not the empty-group 0. */
  dropped?: number;
  percentile: number;
}

/**
 * Create a percentile aggregate for a specific percentile value.
 *
 * @param percentile - The percentile to calculate (0-100)
 * @returns A CustomAggregate for that percentile
 */
export function createPercentileAggregate(percentile: number): CustomAggregate {
  const p = Math.max(0, Math.min(100, percentile)) / 100;

  return {
    init(): PercentileState {
      return { values: [], percentile: p };
    },

    step(state: AggregateState, value: Term): void {
      const percState = state as PercentileState;
      const num = getNumericValue(value);
      if (Number.isFinite(num)) {
        percState.values.push(num);
      } else if (!Number.isNaN(num)) {
        percState.dropped = (percState.dropped ?? 0) + 1;
      }
    },

    finalize(state: AggregateState): Literal {
      const percState = state as PercentileState;
      const { values } = percState;

      if (values.length === 0) {
        return allSkipped(percState.dropped);
      }

      const sorted = [...values].sort((a, b) => a - b);
      const index = percState.percentile * (sorted.length - 1);
      const lower = Math.floor(index);
      const upper = Math.ceil(index);

      if (lower === upper) {
        return finiteDecimal(sorted[lower]);
      }

      // Linear interpolation between values
      const fraction = index - lower;
      const result = sorted[lower] * (1 - fraction) + sorted[upper] * fraction;
      return finiteDecimal(result);
    },
  };
}

/**
 * Accumulator shared by the three two-column statistics.
 *
 * One pass over centred moments (Welford: n, x̄, ȳ, Σ(x−x̄)², Σ(y−ȳ)², Σ(x−x̄)(y−ȳ))
 * plus each column's extremes — no pair is retained, so memory is O(1) in the group
 * size (unlike `median`, which must keep every value). A pair is counted ONLY when
 * both columns are numeric: an unbound or non-numeric ?y must not silently shift the
 * ?x-only statistics, which is precisely how a partially-bound join would corrupt a
 * correlation without ever raising.
 */
interface BivariateState extends AggregateState {
  n: number;
  /** Running means and centred co-moments (Welford): m2x = Σ(x−x̄)², cxy = Σ(x−x̄)(y−ȳ). */
  meanX: number;
  meanY: number;
  m2x: number;
  m2y: number;
  cxy: number;
  /** Extremes of each column: a column is constant iff its min equals its max. */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function bivariateInit(): BivariateState {
  return { n: 0, meanX: 0, meanY: 0, m2x: 0, m2y: 0, cxy: 0, minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
}

/**
 * A constant column, judged by its extremes rather than by a computed variance: a
 * variance from raw sums leaves a rounding residue for values not exactly representable
 * in binary (bug fa99d5b4). Defensive since the state became centred — see corr.
 */
/**
 * Every running moment is finite. Values beyond ~1e154 overflow the squared deviations to
 * Infinity even though each input is finite: r then comes out 0 (Inf in the denominator)
 * or NaN — both reported as a decimal, and 0 is the specific wrong finding req 6609ac35
 * forbids (bug 38793ea7, review of PR #4781).
 */
function momentsFinite(st: BivariateState): boolean {
  return [st.meanX, st.meanY, st.m2x, st.m2y, st.cxy].every((v) => Number.isFinite(v));
}

/**
 * A statistic as a decimal, or NaN^^xsd:double when it is not finite: finite moments can
 * still overflow in the quotient (slope = cxy/m2x with m2x ≈ 1e-320), and "Infinity" is no
 * valid xsd:decimal (bug 38793ea7, review round 2 of PR #4781).
 */
function finiteDecimal(v: number): Literal {
  return Number.isFinite(v) ? new Literal(String(v), XSD_DECIMAL) : new Literal("NaN", XSD_DOUBLE);
}

function isConstant(min: number, max: number): boolean {
  return min === max;
}

function bivariateStep(state: AggregateState, value: Term, value2?: Term): void {
  const st = state as BivariateState;
  const x = getNumericValue(value);
  const y = getNumericValue(value2 as Term);
  // ⛔ isFinite, not isNaN: parseFloat("Infinity") — and of "1e309", which overflows —
  // passes isNaN and turns the moments into NaN, which the m2 <= 0 guard lets through as
  // "NaN"^^xsd:decimal (bug 38793ea7).
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  // ⛔ Centred updates, not raw sums: n·Σx² − (Σx)² cancels catastrophically when the
  // values sit far from zero (hours ≈ 24, epoch seconds ≈ 1.7e9) — a column varying by
  // 1e-6 around 24.2 gave r = 0.70 instead of 1 (found by axis 10, bug fa99d5b4).
  st.n += 1;
  const dx = x - st.meanX;
  st.meanX += dx / st.n;
  const dy = y - st.meanY;
  st.meanY += dy / st.n;
  st.m2x += dx * (x - st.meanX);
  st.m2y += dy * (y - st.meanY);
  st.cxy += dx * (y - st.meanY);
  if (x < st.minX) st.minX = x;
  if (x > st.maxX) st.maxX = x;
  if (y < st.minY) st.minY = y;
  if (y > st.maxY) st.maxY = y;
}

/**
 * Pearson correlation r = Σ(x-x̄)(y-ȳ) / √(Σ(x-x̄)² · Σ(y-ȳ)²), computed from the
 * centred co-moments of the state.
 *
 * ⛔ Returns `NaN`^^xsd:double rather than 0 when r is undefined — n < 2, or either
 * column is constant (zero variance ⇒ division by zero). `0` would read as "measured,
 * no correlation", which is a different and false claim: a constant column means the
 * question cannot be answered, not that the answer is zero.
 *
 * ⚠ This deliberately DIVERGES from the convention of the single-column aggregates in
 * this file, which return 0 on empty input (`medianAggregate`, `varianceAggregate`).
 * For a median 0 is merely arbitrary; for a correlation it is a specific, WRONG
 * finding a reader would act on. A truly unbound result is not expressible here —
 * `finalize` must return a Literal and an empty one throws ("Literal value cannot be
 * empty") — so `NaN` is the honest encoding available: standard for xsd:double, and
 * distinguishable from every real value of r.
 *
 * ⛤ What makes a constant column yield NaN is the centred (Welford) state: every
 * deviation from the running mean is exactly 0, so m2 = cxy = 0 and r = 0/0. With the
 * earlier raw sums this was FALSE for values not exactly representable in binary (bug
 * fa99d5b4: r ≈ −2.5e-9 at n = 24). The extremes guard and the `m2 <= 0` checks below
 * are defensive — removing both keeps axes 8–10 green; reverting the state to raw sums
 * AND dropping the extremes guard turns all three red (raw sums with the guard kept
 * leave axes 8–9 held by the guard and only axis 10 red).
 */
export const corrAggregate: CustomAggregate = {
  arity: 2,
  init: bivariateInit,
  step: bivariateStep,
  finalize(state: AggregateState): Literal {
    const { n, m2x, m2y, cxy, minX, maxX, minY, maxY } = state as BivariateState;
    if (n < 2) return new Literal("NaN", XSD_DOUBLE);
    if (isConstant(minX, maxX) || isConstant(minY, maxY)) return new Literal("NaN", XSD_DOUBLE);
    if (!momentsFinite(state as BivariateState)) return new Literal("NaN", XSD_DOUBLE);
    if (m2x <= 0 || m2y <= 0) return new Literal("NaN", XSD_DOUBLE);
    // Rounding can put |r| a hair above 1 (1.0000000003 on axis 10); a reader taking
    // acos(r) or √(1−r²) would get NaN, so clamp to the mathematical range.
    // √m2x·√m2y, not √(m2x·m2y): the product under- or overflows on tiny or huge spreads.
    const r = cxy / (Math.sqrt(m2x) * Math.sqrt(m2y));
    return finiteDecimal(Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : r);
  },
};

/**
 * Least-squares slope b in y = a + b·x. Undefined (unbound) when n < 2 or ?x is
 * constant — a vertical line has no finite slope, and reporting 0 would invert the
 * meaning (0 = horizontal).
 */
export const slopeAggregate: CustomAggregate = {
  arity: 2,
  init: bivariateInit,
  step: bivariateStep,
  finalize(state: AggregateState): Literal {
    const { n, m2x, cxy, minX, maxX } = state as BivariateState;
    if (n < 2) return new Literal("NaN", XSD_DOUBLE);
    if (isConstant(minX, maxX)) return new Literal("NaN", XSD_DOUBLE);
    if (!momentsFinite(state as BivariateState)) return new Literal("NaN", XSD_DOUBLE);
    if (m2x <= 0) return new Literal("NaN", XSD_DOUBLE);
    return finiteDecimal(cxy / m2x);
  },
};

/**
 * Least-squares intercept a in y = a + b·x. Shares slope's guards, since a is
 * derived from b.
 */
export const interceptAggregate: CustomAggregate = {
  arity: 2,
  init: bivariateInit,
  step: bivariateStep,
  finalize(state: AggregateState): Literal {
    const { n, meanX, meanY, m2x, cxy, minX, maxX } = state as BivariateState;
    if (n < 2) return new Literal("NaN", XSD_DOUBLE);
    if (isConstant(minX, maxX)) return new Literal("NaN", XSD_DOUBLE);
    if (!momentsFinite(state as BivariateState)) return new Literal("NaN", XSD_DOUBLE);
    if (m2x <= 0) return new Literal("NaN", XSD_DOUBLE);
    const b = cxy / m2x;
    return finiteDecimal(meanY - b * meanX);
  },
};

// ─── Significance and rank correlation (req 49391b6e, RFC ee363d41 Ф2) ──────────

/** ln Γ(z) for z > 0 — Lanczos approximation (g = 7, 9 terms), |error| < 1e-13. */
function lnGamma(z: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
  const x = z - 1;
  let a = c[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the incomplete beta (modified Lentz). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const TINY = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return h;
}

/** Regularised incomplete beta I_x(a, b), 0 ≤ x ≤ 1. */
export function regularizedIncompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnFront = lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const front = Math.exp(lnFront);
  // The continued fraction converges fast for x < (a+1)/(a+b+2); use symmetry otherwise.
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a;
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b;
}

/**
 * Two-sided p-value of a correlation coefficient r over n pairs under H0 ρ = 0, by
 * Student's t with df = n − 2: t² = r²·df/(1−r²), p = I_{df/(df+t²)}(df/2, 1/2).
 * This is what `scipy.stats.pearsonr` and `spearmanr` report. |r| = 1 ⇒ p = 0.
 *
 * ⚠ Limits (measured against mpmath, review of PR #4780): the perfect-line cut-off
 * 1 − r² ≤ 1e-12 also zeroes a genuine p below ≈ 6e-7 when df = 1 (n = 3); with data
 * near epoch seconds (~1.7e9) and n = 3, r carries ~1e-9 rounding and p is accurate to
 * ~1e-5 absolute. For n ≥ 5 both effects are below 1e-12. n = 2 ⇒ NaN (df = 0).
 */
function correlationPValue(r: number, n: number): Literal {
  if (n < 3 || Number.isNaN(r)) return new Literal("NaN", XSD_DOUBLE);
  const df = n - 2;
  const r2 = r * r;
  // A perfect line is p = 0. Rounding leaves r = 0.9999999999999998 on y = 2x + 1, which
  // would give p ≈ 4e-24; 1 − r² below a few ulps is treated as the perfect case (axis C3).
  if (1 - r2 <= 1e-12) return new Literal("0", XSD_DECIMAL);
  const t2 = (r2 * df) / (1 - r2);
  const p = regularizedIncompleteBeta(df / 2, 0.5, df / (df + t2));
  return new Literal(String(Math.max(0, Math.min(1, p))), XSD_DECIMAL);
}

/** r from the centred state, or NaN when it is undefined (shared by corr and corrP). */
function pearsonFromState(st: BivariateState): number {
  if (st.n < 2) return NaN;
  if (isConstant(st.minX, st.maxX) || isConstant(st.minY, st.maxY)) return NaN;
  if (!momentsFinite(st)) return NaN;
  if (st.m2x <= 0 || st.m2y <= 0) return NaN;
  return Math.max(-1, Math.min(1, st.cxy / (Math.sqrt(st.m2x) * Math.sqrt(st.m2y))));
}

/**
 * Two-sided p-value of Pearson's r (H0 ρ = 0). Same single-pass O(1) state as
 * `agg:corr`. NaN when n < 3 or r is undefined (a constant column).
 */
export const corrPAggregate: CustomAggregate = {
  arity: 2,
  init: bivariateInit,
  step: bivariateStep,
  finalize(state: AggregateState): Literal {
    const st = state as BivariateState;
    return correlationPValue(pearsonFromState(st), st.n);
  },
};

interface PairsState extends AggregateState {
  xs: number[];
  ys: number[];
}

function pairsInit(): PairsState {
  return { xs: [], ys: [] };
}

function pairsStep(state: AggregateState, value: Term, value2?: Term): void {
  const st = state as PairsState;
  const x = getNumericValue(value);
  const y = getNumericValue(value2 as Term);
  // ⛔ isFinite, not isNaN: parseFloat("Infinity") — and of "1e309", which overflows —
  // passes isNaN and turns the moments into NaN, which the m2 <= 0 guard lets through as
  // "NaN"^^xsd:decimal (bug 38793ea7).
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  st.xs.push(x);
  st.ys.push(y);
}

/** 1-based ranks; tied values get the AVERAGE of the ranks they span. */
function averageRanks(values: number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && values[order[j + 1]] === values[order[i]]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[order[k]] = avg;
    i = j + 1;
  }
  return ranks;
}

/**
 * Spearman's ρ = Pearson's r over average ranks. ⛔ NOT 1 − 6Σd²/(n(n²−1)): that
 * shortcut assumes no ties and drifts (≈0.014 on self-observation data) once values
 * repeat, which they do for scores and rounded times. NaN when n < 2 or a column is
 * all ties.
 */
function spearmanRho(st: PairsState): number {
  const n = st.xs.length;
  if (n < 2) return NaN;
  const rx = averageRanks(st.xs);
  const ry = averageRanks(st.ys);
  const ranked = bivariateInit();
  for (let i = 0; i < n; i++) {
    bivariateStep(ranked, new Literal(String(rx[i]), XSD_DECIMAL), new Literal(String(ry[i]), XSD_DECIMAL));
  }
  return pearsonFromState(ranked);
}

/** Spearman rank correlation. Keeps every pair: O(n) memory, like `agg:median`. */
export const spearmanAggregate: CustomAggregate = {
  arity: 2,
  init: pairsInit,
  step: pairsStep,
  finalize(state: AggregateState): Literal {
    const rho = spearmanRho(state as PairsState);
    if (Number.isNaN(rho)) return new Literal("NaN", XSD_DOUBLE);
    return new Literal(String(rho), XSD_DECIMAL);
  },
};

/** Two-sided p-value of Spearman's ρ by the same t-approximation as `scipy.stats.spearmanr`. */
export const spearmanPAggregate: CustomAggregate = {
  arity: 2,
  init: pairsInit,
  step: pairsStep,
  finalize(state: AggregateState): Literal {
    const st = state as PairsState;
    return correlationPValue(spearmanRho(st), st.xs.length);
  },
};

// ─── Two-group comparison (req f4b3a126, RFC ee363d41 Ф3) ──────────────────────

/** Regularised upper incomplete gamma Q(a, x) — series below a + 1, continued fraction above. */
function upperIncompleteGamma(a: number, x: number): number {
  if (x <= 0) return 1;
  const lnFront = -x + a * Math.log(x) - lnGamma(a);
  if (x < a + 1) {
    let sum = 1 / a;
    let term = sum;
    for (let n = 1; n <= 500; n++) {
      term *= x / (a + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-16) break;
    }
    return 1 - sum * Math.exp(lnFront);
  }
  const TINY = 1e-300;
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-16) break;
  }
  return Math.exp(lnFront) * h;
}

/** Standard normal upper tail P(Z > z) = erfc(z/√2)/2, with erfc(u) = Q(1/2, u²). */
function normalSf(z: number): number {
  if (z < 0) return 1 - normalSf(-z);
  return 0.5 * upperIncompleteGamma(0.5, (z * z) / 2);
}

interface GroupsState extends AggregateState {
  groups: Map<string, number[]>;
}

function groupsInit(): GroupsState {
  return { groups: new Map() };
}

/** First argument is the group key (its string value), second the measured value. */
function groupsStep(state: AggregateState, value: Term, value2?: Term): void {
  const st = state as GroupsState;
  if (value === null || value === undefined) return;
  const key = String(value instanceof Literal || value instanceof IRI ? value.value : value);
  const v = getNumericValue(value2 as Term);
  if (!Number.isFinite(v)) return;
  const list = st.groups.get(key);
  if (list) list.push(v);
  else st.groups.set(key, [v]);
}

/**
 * The two groups ordered by key in code-point order, or null when there are not exactly
 * two. For "no"/"yes" the second is "yes", so meanDiff reads yes − no.
 */
function twoGroups(st: GroupsState): [number[], number[]] | null {
  if (st.groups.size !== 2) return null;
  const [k1, k2] = [...st.groups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return [st.groups.get(k1) as number[], st.groups.get(k2) as number[]];
}

function mean(xs: number[]): number {
  let m = 0;
  for (let i = 0; i < xs.length; i++) m += (xs[i] - m) / (i + 1);
  return m;
}

/** Sample variance (n − 1), two-pass. */
function sampleVariance(xs: number[], m: number): number {
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return s / (xs.length - 1);
}

/** Mean of the second group minus the mean of the first (groups ordered by key). */
export const meanDiffAggregate: CustomAggregate = {
  arity: 2,
  init: groupsInit,
  step: groupsStep,
  finalize(state: AggregateState): Literal {
    const g = twoGroups(state as GroupsState);
    if (!g) return new Literal("NaN", XSD_DOUBLE);
    return finiteDecimal(mean(g[1]) - mean(g[0]));
  },
};

/**
 * P(U ≥ u) for the exact null distribution of U with group sizes n1, n2 (no ties).
 *
 * The counts of U are the coefficients of the Gaussian binomial [n1+n2 choose m]_q,
 * m = min(n1, n2), built in place as Π_{i=1..m} (1 − q^{n+i}) / (1 − q^i): multiply by
 * (1 − q^{n+i}) descending, divide by (1 − q^i) with ascending prefix sums. Both steps
 * read only LOWER indices, so the array is truncated at K = m·n − u and the upper tail
 * is taken by symmetry, P(U ≥ u) = P(U ≤ K): the large middle coefficients never enter,
 * and the far tail keeps its relative accuracy (scipy 2.05e-25 at the maximum U of
 * 8 vs 5000). Time O(m·K), memory O(K).
 * ⛔ Two earlier forms failed review of PR #4782: the 2-D recurrence kept every table
 * (8 vs 5000: 3.3 s, 2.8 GB); the full-degree in-place product cancelled ±C(n+m, m)
 * and returned p = 0 in the far tail.
 */
function exactUpperTail(u: number, n1: number, n2: number): number {
  const m = Math.min(n1, n2);
  const n = Math.max(n1, n2);
  const K = m * n - u;
  if (K < 0) return 0;
  const poly = new Float64Array(K + 1);
  poly[0] = 1;
  for (let i = 1; i <= m; i++) {
    const shift = n + i;
    for (let k = K; k >= shift; k--) poly[k] -= poly[k - shift];
    for (let k = i; k <= K; k++) poly[k] += poly[k - i];
  }
  let lower = 0;
  for (let k = 0; k <= K; k++) lower += poly[k];
  let total = 1; // C(n + m, m) as a product: relative error ~ m·ε
  for (let i = 1; i <= m; i++) total = (total * (n + i)) / i;
  return Math.min(1, lower / total);
}

/**
 * Two-sided Mann–Whitney p-value as scipy.stats.mannwhitneyu(method='auto'): exact when a
 * group has at most 8 values and there are no ties, otherwise the normal approximation
 * with tie and continuity corrections. NaN unless exactly two groups; every value tied ⇒ 1.
 */
export const mannWhitneyPAggregate: CustomAggregate = {
  arity: 2,
  init: groupsInit,
  step: groupsStep,
  finalize(state: AggregateState): Literal {
    const g = twoGroups(state as GroupsState);
    if (!g) return new Literal("NaN", XSD_DOUBLE);
    const [a, b] = g;
    const n1 = a.length;
    const n2 = b.length;
    const all = [...a, ...b];
    const ranks = averageRanks(all);
    let r1 = 0;
    for (let i = 0; i < n1; i++) r1 += ranks[i];
    const u1 = r1 - (n1 * (n1 + 1)) / 2;
    const u = Math.max(u1, n1 * n2 - u1);
    const counts = new Map<number, number>();
    for (const v of all) counts.set(v, (counts.get(v) ?? 0) + 1);
    const ties = [...counts.values()].some((c) => c > 1);
    let p: number;
    if ((n1 <= 8 || n2 <= 8) && !ties) {
      p = 2 * exactUpperTail(Math.round(u), n1, n2);
    } else {
      const n = n1 + n2;
      let tieTerm = 0;
      for (const t of counts.values()) tieTerm += t * t * t - t;
      const s = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1))));
      // Every value tied ⇒ no spread: U equals its mean and scipy reports p = 1.
      if (!(s > 0)) return finiteDecimal(1);
      p = 2 * normalSf((u - (n1 * n2) / 2 - 0.5) / s);
    }
    return finiteDecimal(Math.max(0, Math.min(1, p)));
  },
};

/**
 * Two-sided p-value of Welch's t-test (unequal variances, Welch–Satterthwaite df), as
 * scipy.stats.ttest_ind(equal_var=False). NaN unless exactly two groups of ≥ 2 values,
 * and when both groups are constant (the standard error is 0).
 *
 * ⛤ The two early guards are defensive: without them a 1-value group gives a NaN variance
 * and a zero standard error gives t = ∞, df = NaN — both reach `finiteDecimal`, which is
 * what axis G6 pins (it fails only when the guards AND `finiteDecimal` are removed).
 */
export const welchPAggregate: CustomAggregate = {
  arity: 2,
  init: groupsInit,
  step: groupsStep,
  finalize(state: AggregateState): Literal {
    const g = twoGroups(state as GroupsState);
    if (!g || g[0].length < 2 || g[1].length < 2) return new Literal("NaN", XSD_DOUBLE);
    const [a, b] = g;
    const ma = mean(a);
    const mb = mean(b);
    const qa = sampleVariance(a, ma) / a.length;
    const qb = sampleVariance(b, mb) / b.length;
    const se2 = qa + qb;
    if (!(se2 > 0) || !Number.isFinite(se2)) return new Literal("NaN", XSD_DOUBLE);
    const t = (mb - ma) / Math.sqrt(se2);
    const df = (se2 * se2) / ((qa * qa) / (a.length - 1) + (qb * qb) / (b.length - 1));
    const p = regularizedIncompleteBeta(df / 2, 0.5, df / (df + t * t));
    return finiteDecimal(Math.max(0, Math.min(1, p)));
  },
};

/**
 * Map of built-in aggregate IRIs to their implementations.
 */
export const BUILT_IN_AGGREGATES: Record<string, CustomAggregate> = {
  [`${EXO_AGGREGATE_NS}median`]: medianAggregate,
  [`${EXO_AGGREGATE_NS}variance`]: varianceAggregate,
  [`${EXO_AGGREGATE_NS}stddev`]: stddevAggregate,
  [`${EXO_AGGREGATE_NS}mode`]: modeAggregate,
  [`${EXO_AGGREGATE_NS}percentile25`]: createPercentileAggregate(25),
  [`${EXO_AGGREGATE_NS}percentile50`]: createPercentileAggregate(50), // Same as median
  [`${EXO_AGGREGATE_NS}percentile75`]: createPercentileAggregate(75),
  [`${EXO_AGGREGATE_NS}percentile90`]: createPercentileAggregate(90),
  [`${EXO_AGGREGATE_NS}percentile95`]: createPercentileAggregate(95),
  [`${EXO_AGGREGATE_NS}percentile99`]: createPercentileAggregate(99),
  [`${EXO_AGGREGATE_NS}corr`]: corrAggregate,
  [`${EXO_AGGREGATE_NS}slope`]: slopeAggregate,
  [`${EXO_AGGREGATE_NS}intercept`]: interceptAggregate,
  [`${EXO_AGGREGATE_NS}corrP`]: corrPAggregate,
  [`${EXO_AGGREGATE_NS}spearman`]: spearmanAggregate,
  [`${EXO_AGGREGATE_NS}spearmanP`]: spearmanPAggregate,
  [`${EXO_AGGREGATE_NS}meanDiff`]: meanDiffAggregate,
  [`${EXO_AGGREGATE_NS}mannWhitneyP`]: mannWhitneyPAggregate,
  [`${EXO_AGGREGATE_NS}welchP`]: welchPAggregate,
};
