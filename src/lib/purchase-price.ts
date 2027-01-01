import { D, allocate, round, sum, type Dec, type DecValue } from './money';

/**
 * What was really paid for the items of a purchase, in the currency of the purchase. Three ways to say it:
 *   • a price per item — an item left empty takes the site price written on the order,
 *   • one total for all the items,
 *   • the discount obtained off the site prices, as an amount or a percentage.
 * A total (written or computed) is split by the site value of the items, so the parts add up to it exactly.
 * Shared by the server and the dialog: what is shown before saving is what is saved.
 */
export interface PriceLine {
  qty: number;
  /** empty = the site price */
  unitCost?: DecValue | null;
  siteUnit?: DecValue | null;
  siteCurrency?: string | null;
  /** units per 1 USD on the day the site price was written */
  siteFx?: DecValue | null;
}
export interface PurchasePricing {
  total?: DecValue | null;
  discountAmount?: DecValue | null;
  discountPercent?: DecValue | null;
}
export interface PricedLine { unit: Dec; total: Dec; fromSite: boolean }
export interface PurchaseTotals {
  lines: PricedLine[];
  total: Dec;
  /** the same items at the site prices; null when one of them has none */
  siteTotal: Dec | null;
}
export type PriceProblem = 'ONE_WAY' | 'INVALID_COST' | 'INVALID_TOTAL' | 'INVALID_DISCOUNT' | 'DISCOUNT_TOO_BIG' | 'SITE_PRICE_MISSING';
export class PurchasePriceError extends Error {
  constructor(public code: PriceProblem, /** position of the item it is about */ public index: number | null = null) {
    super(code);
  }
}

const given = (v: DecValue | null | undefined): v is DecValue => v !== null && v !== undefined && v !== '';
const dec = (v: DecValue, problem: PriceProblem, index: number | null = null): Dec => {
  try {
    const d = D(v);
    if (d.isFinite()) return d;
  } catch {
    /* not a number */
  }
  throw new PurchasePriceError(problem, index);
};

/** The site price of one unit in the currency of the purchase (`fx` = units of it per 1 USD). */
export function siteUnitIn(l: PriceLine, currency: string, fx: DecValue): Dec | null {
  if (!given(l.siteUnit)) return null;
  const u = D(l.siteUnit);
  if ((l.siteCurrency ?? 'USD') === currency) return u;
  const from = D(l.siteFx ?? 0);
  return from.gt(0) ? round(u.div(from).mul(D(fx)), 4) : null;
}

export function purchaseCosts(lines: PriceLine[], currency: string, fx: DecValue, p: PurchasePricing = {}): PurchaseTotals {
  const site = lines.map((l) => siteUnitIn(l, currency, fx));
  const siteValue = lines.map((l, i) => site[i]?.mul(l.qty) ?? null);
  const siteTotal = siteValue.every((v) => v !== null) ? round(sum(siteValue as Dec[]), 2) : null;
  const ways = [p.total, p.discountAmount, p.discountPercent].filter(given).length;
  if (ways > 1 || (ways === 1 && lines.some((l) => given(l.unitCost)))) throw new PurchasePriceError('ONE_WAY');

  if (!ways) {
    const out = lines.map((l, i): PricedLine => {
      const unit = given(l.unitCost) ? dec(l.unitCost, 'INVALID_COST', i) : site[i];
      if (!unit) throw new PurchasePriceError('SITE_PRICE_MISSING', i);
      if (unit.isNeg()) throw new PurchasePriceError('INVALID_COST', i);
      return { unit, total: unit.mul(l.qty), fromSite: !given(l.unitCost) };
    });
    return { lines: out, total: round(sum(out.map((l) => l.total)), 2), siteTotal };
  }

  let target: Dec;
  if (given(p.total)) {
    target = round(dec(p.total, 'INVALID_TOTAL'), 2);
    if (target.lte(0)) throw new PurchasePriceError('INVALID_TOTAL');
    // one item needs no weight; several are split by their site value, so each must have one
    if (lines.length > 1 && siteTotal === null) throw new PurchasePriceError('SITE_PRICE_MISSING', siteValue.indexOf(null));
  } else {
    if (siteTotal === null) throw new PurchasePriceError('SITE_PRICE_MISSING', siteValue.indexOf(null));
    const off = given(p.discountPercent)
      ? siteTotal.mul(dec(p.discountPercent, 'INVALID_DISCOUNT')).div(100)
      : dec(p.discountAmount!, 'INVALID_DISCOUNT');
    if (off.isNeg()) throw new PurchasePriceError('INVALID_DISCOUNT');
    if (off.gt(siteTotal)) throw new PurchasePriceError('DISCOUNT_TOO_BIG');
    target = round(siteTotal.minus(off), 2);
  }
  const parts = lines.length > 1 ? allocate(target, siteValue as Dec[], 2) : [target];
  return { lines: parts.map((t, i) => ({ unit: round(t.div(lines[i].qty), 8), total: t, fromSite: false })), total: target, siteTotal };
}

/** `name` = the item the problem is about. */
export function purchasePriceMessage(e: PurchasePriceError, name?: string): string {
  switch (e.code) {
    case 'ONE_WAY': return 'اختر طريقة واحدة للسعر: سعر كل بند، أو سعر إجمالي، أو خصم.';
    case 'INVALID_COST': return `سعر غير صالح${name ? ` للبند «${name}»` : ''}`;
    case 'INVALID_TOTAL': return 'اكتب السعر الإجمالي المدفوع.';
    case 'INVALID_DISCOUNT': return 'اكتب قيمة الخصم.';
    case 'DISCOUNT_TOO_BIG': return 'الخصم أكبر من مجموع سعر الموقع.';
    case 'SITE_PRICE_MISSING': return `البند${name ? ` «${name}»` : ''} بلا سعر موقع. اختر «سعر كل بند» واكتب سعره.`;
  }
}
