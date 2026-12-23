import { D, ZERO, allocate, round, sum, type Dec, type DecValue } from '@/lib/money';

/** `above` is EXCLUSIVE: a tier applies only when profit is strictly greater than `above` (spec §9: "أكثر من"). */
export interface Tier {
  above: number;
  rate: number;
}
export type CommissionMethod = 'whole' | 'marginal';

/** One rate for every profit level — what a new installation starts with (editable from the settings). */
export const DEFAULT_TIERS: Tier[] = [{ above: 0, rate: 0.2 }];

/** The tiered example of the original specification (§9); still supported, no longer the default. */
export const REFERENCE_TIERS: Tier[] = [
  { above: 0, rate: 0.15 },
  { above: 500, rate: 0.18 },
  { above: 700, rate: 0.21 },
  { above: 1000, rate: 0.24 },
];

const sortTiers = (tiers: Tier[]) => [...tiers].sort((a, b) => a.above - b.above);

export function validateTiers(tiers: Tier[]): string | null {
  if (!tiers.length) return 'يجب تحديد شريحة واحدة على الأقل';
  const s = sortTiers(tiers);
  if (s[0].above !== 0) return 'الشريحة الأولى يجب أن تبدأ من 0';
  for (let i = 1; i < s.length; i++) if (s[i].above === s[i - 1].above) return 'حدود الشرائح يجب أن تكون مختلفة';
  if (s.some((t) => t.rate < 0 || t.rate > 1)) return 'النسبة يجب أن تكون بين 0 و1';
  return null;
}

export interface CommissionResult {
  amount: Dec;
  /** whole: the tier rate; marginal: the blended effective rate (amount / gp) */
  rate: Dec;
}

/** Whole-profit method: the tier reached applies to ALL of the qualified profit. */
export function commissionWhole(gp: DecValue, tiers: Tier[]): CommissionResult {
  const g = D(gp);
  if (g.lte(0)) return { amount: ZERO, rate: ZERO };
  let rate = D(0);
  for (const t of sortTiers(tiers)) if (g.gt(t.above)) rate = D(t.rate);
  return { amount: round(g.mul(rate), 2), rate };
}

/** Progressive method: each slice of profit is charged at its own tier rate. */
export function commissionMarginal(gp: DecValue, tiers: Tier[]): CommissionResult {
  const g = D(gp);
  if (g.lte(0)) return { amount: ZERO, rate: ZERO };
  const s = sortTiers(tiers);
  let total = D(0);
  for (let i = 0; i < s.length; i++) {
    const lower = D(s[i].above);
    const upper = i + 1 < s.length ? D(s[i + 1].above) : null;
    if (g.lte(lower)) break;
    const top = upper && g.gt(upper) ? upper : g;
    total = total.plus(top.minus(lower).mul(s[i].rate));
  }
  const amount = round(total, 2);
  return { amount, rate: amount.div(g) };
}

export function computeCommission(gp: DecValue, tiers: Tier[], method: CommissionMethod): CommissionResult {
  return method === 'marginal' ? commissionMarginal(gp, tiers) : commissionWhole(gp, tiers);
}

/**
 * Attribute an employee's monthly commission to the lines that produced it (so a shipment / order can show
 * its share exactly once). Lines are weighted by their base profit; rounding differences are absorbed so that
 * Σ attributed == total. Negative bases (returns) are attributed at the effective rate and the remainder
 * is settled on the largest line.
 */
export function attributeCommission(total: DecValue, bases: DecValue[]): Dec[] {
  const T = D(total);
  const b = bases.map(D);
  const positive = b.every((x) => !x.isNeg());
  if (positive) return allocate(T, b, 2);
  const totalBase = sum(b);
  if (totalBase.isZero()) return b.map(() => ZERO);
  const eff = T.div(totalBase);
  const out = b.map((x) => round(x.mul(eff), 2));
  const diff = T.minus(sum(out));
  if (!diff.isZero()) {
    let idx = 0;
    b.forEach((x, i) => {
      if (x.abs().gt(b[idx].abs())) idx = i;
    });
    out[idx] = out[idx].plus(diff);
  }
  return out;
}
