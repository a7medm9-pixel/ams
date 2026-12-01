import Decimal from 'decimal.js';

// Money is NEVER handled as floating point. All arithmetic goes through Decimal with half-up rounding.
Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export type Dec = Decimal;
export type DecValue = Decimal.Value;

export const D = (v: DecValue | null | undefined): Decimal => new Decimal(v ?? 0);
export const ZERO = new Decimal(0);
export const sum = (vs: Iterable<DecValue>): Decimal => {
  let s = new Decimal(0);
  for (const v of vs) s = s.plus(v);
  return s;
};
export const round = (v: DecValue, dp = 2): Decimal => D(v).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP);

/** fx rate convention everywhere: currency units per 1 USD (AED 3.6725, SYP 13000, USD 1). */
export function toUsd(amount: DecValue, fxRate: DecValue, dp = 2): Decimal {
  const r = D(fxRate);
  if (r.lte(0)) throw new Error('fx rate must be > 0');
  return round(D(amount).div(r), dp);
}
export function fromUsd(usd: DecValue, fxRate: DecValue, dp = 2): Decimal {
  return round(D(usd).mul(D(fxRate)), dp);
}

/** Convert between two currencies through USD. `rates` = units per USD. */
export function convert(
  amount: DecValue,
  from: string,
  to: string,
  rates: Record<string, DecValue>,
  dp = 2,
): Decimal {
  if (from === to) return round(amount, dp);
  const rf = from === 'USD' ? D(1) : D(rates[from] ?? NaN);
  const rt = to === 'USD' ? D(1) : D(rates[to] ?? NaN);
  if (rf.isNaN() || rt.isNaN()) throw new Error(`Missing exchange rate for ${from}→${to}`);
  return round(D(amount).div(rf).mul(rt), dp);
}

/** Percentage with 2 decimals; null (shown as "غير متاح") when the base is zero. */
export function pct(numerator: DecValue | null, denominator: DecValue, dp = 2): Decimal | null {
  if (numerator === null) return null;
  const d = D(denominator);
  if (d.isZero()) return null;
  return round(D(numerator).div(d).mul(100), dp);
}

/**
 * Largest-remainder allocation: splits `total` proportionally to `weights` into amounts with `dp` decimals
 * whose sum is EXACTLY `total` (rounded to dp). Zero total weight → equal split. Ties resolve by index.
 */
export function allocate(total: DecValue, weights: DecValue[], dp = 2): Decimal[] {
  if (weights.length === 0) return [];
  const w = weights.map(D);
  if (w.some((x) => x.isNeg())) throw new Error('allocate(): weights must be non-negative');
  let W = sum(w);
  if (W.isZero()) {
    for (let i = 0; i < w.length; i++) w[i] = D(1);
    W = D(w.length);
  }
  const unit = new Decimal(10).pow(-dp);
  const T = D(total);
  const sign = T.isNeg() ? -1 : 1;
  const totalUnits = T.abs().div(unit).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const raw = w.map((x) => totalUnits.mul(x).div(W));
  const floors = raw.map((r) => r.floor());
  const remainder = totalUnits.minus(sum(floors)).toNumber();
  const order = raw
    .map((r, i) => ({ i, frac: r.minus(floors[i]) }))
    .sort((a, b) => b.frac.comparedTo(a.frac) || a.i - b.i);
  const out = floors.slice();
  for (let k = 0; k < remainder; k++) {
    const idx = order[k % order.length].i;
    out[idx] = out[idx].plus(1);
  }
  return out.map((u) => u.mul(unit).mul(sign));
}

/**
 * Splits `total` across ordered parts by quantity using cumulative rounding, so that
 * Σ parts == round(total) exactly and earlier parts stay stable when later parts are added.
 */
export function cumulativeSplit(total: DecValue, qtys: number[], dp = 2): Decimal[] {
  const T = round(total, dp);
  const Q = qtys.reduce((a, b) => a + b, 0);
  if (Q === 0) return qtys.map(() => D(0));
  let cum = 0;
  let prev = D(0);
  return qtys.map((q) => {
    cum += q;
    const cur = round(T.mul(cum).div(Q), dp);
    const part = cur.minus(prev);
    prev = cur;
    return part;
  });
}

/** Plain string with fixed decimals (for API / exports / DB params). */
export const fixed = (v: DecValue, dp = 2): string => D(v).toFixed(dp);
