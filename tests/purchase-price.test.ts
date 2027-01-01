import { beforeAll, describe, expect, it } from 'vitest';
import { purchaseCosts, type PriceLine, type PurchasePricing } from '@/lib/purchase-price';
import { setFxRate } from '@/server/finance/fx';
import { getOrder } from '@/server/orders/service';
import { getPurchase, listPurchases, purchaseQueue, recordPurchase } from '@/server/purchasing/service';
import { mkOrder } from './flow-helpers';
import { world, type World } from './helpers';

/** The purchase price: per item (empty = the site price), one total for all, or the discount off the site prices. */
const L = (qty: number, siteUnit: string | null, unitCost?: string): PriceLine => ({ qty, siteUnit, siteCurrency: 'USD', siteFx: '1', unitCost });
const calc = (lines: PriceLine[], p?: PurchasePricing, ccy = 'USD', fx = '1') => {
  const r = purchaseCosts(lines, ccy, fx, p);
  return { units: r.lines.map((l) => l.unit.toString()), parts: r.lines.map((l) => l.total.toFixed(2)), total: r.total.toFixed(2), site: r.siteTotal?.toFixed(2) ?? null };
};
const fails = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return { code: (e as any).code, index: (e as any).index };
  }
  return null;
};

describe('the calculation', () => {
  it('takes the site price for every item left empty', () => {
    expect(calc([L(2, '60'), L(1, '25.5', '20')])).toEqual({ units: ['60', '20'], parts: ['120.00', '20.00'], total: '140.00', site: '145.50' });
    expect(calc([L(1, '60', '0')]).total).toBe('0.00'); // a written zero is a price, not an empty field
  });

  it('converts a site price written in another currency', () => {
    const aed: PriceLine = { qty: 2, siteUnit: '367.25', siteCurrency: 'AED', siteFx: '3.6725' };
    expect(calc([aed])).toMatchObject({ units: ['100'], total: '200.00' });
    expect(calc([aed], {}, 'AED', '3.70')).toMatchObject({ units: ['367.25'], total: '734.50' }); // the same currency is never recalculated
  });

  it('splits one total by the site value, to the cent', () => {
    expect(calc([L(1, '30'), L(2, '30')], { total: '60' })).toMatchObject({ units: ['20', '20'], parts: ['20.00', '40.00'], total: '60.00' });
    const r = purchaseCosts([L(3, '10'), L(3, '10'), L(1, '10')], 'USD', 1, { total: '100' });
    expect(r.lines.reduce((a, l) => a.plus(l.total), r.total.minus(r.total)).toFixed(2)).toBe('100.00');
    for (const [i, q] of [3, 3, 1].entries()) expect(r.lines[i].unit.mul(q).toFixed(2)).toBe(r.lines[i].total.toFixed(2));
  });

  it('takes a discount as an amount or a percentage', () => {
    expect(calc([L(1, '100'), L(1, '50')], { discountAmount: '30' })).toMatchObject({ units: ['80', '40'], total: '120.00', site: '150.00' });
    expect(calc([L(1, '100'), L(1, '50')], { discountPercent: '10' })).toMatchObject({ units: ['90', '45'], total: '135.00' });
    expect(calc([L(1, '100')], { discountPercent: '0' }).total).toBe('100.00');
    expect(calc([L(1, '100')], { discountPercent: '100' }).total).toBe('0.00');
  });

  it('refuses what it cannot work out', () => {
    expect(fails(() => calc([L(1, '10'), L(1, null)]))).toEqual({ code: 'SITE_PRICE_MISSING', index: 1 });
    expect(fails(() => calc([L(1, '10'), L(1, null)], { total: '15' }))).toEqual({ code: 'SITE_PRICE_MISSING', index: 1 });
    expect(calc([L(2, null)], { total: '15' })).toMatchObject({ units: ['7.5'], total: '15.00', site: null }); // one item needs no site price to carry a total
    expect(fails(() => calc([L(1, null)], { discountAmount: '1' }))?.code).toBe('SITE_PRICE_MISSING');
    expect(fails(() => calc([L(1, '10')], { discountAmount: '10.01' }))?.code).toBe('DISCOUNT_TOO_BIG');
    expect(fails(() => calc([L(1, '10')], { discountPercent: '101' }))?.code).toBe('DISCOUNT_TOO_BIG');
    expect(fails(() => calc([L(1, '10')], { discountPercent: '-5' }))?.code).toBe('INVALID_DISCOUNT');
    expect(fails(() => calc([L(1, '10')], { total: '0' }))?.code).toBe('INVALID_TOTAL');
    expect(fails(() => calc([L(1, '10')], { total: 'x' }))?.code).toBe('INVALID_TOTAL');
    expect(fails(() => calc([L(1, '10', '-1')]))).toEqual({ code: 'INVALID_COST', index: 0 });
    expect(fails(() => calc([L(1, '10', '9')], { total: '9' }))?.code).toBe('ONE_WAY');
    expect(fails(() => calc([L(1, '10')], { total: '9', discountAmount: '1' }))?.code).toBe('ONE_WAY');
  });
});

describe('recording a purchase', () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
    await setFxRate(w.admin, { currency: 'AED', rate: '3.6725' });
  }, 120_000);
  const order = () => mkOrder(w, { items: [{ name: 'حذاء', qty: 2, sell: '100', site: '60' }, { name: 'حقيبة', qty: 1, sell: '80', site: '30' }] });
  const lines = (o: { itemIds: string[] }) => [{ orderItemId: o.itemIds[0], qty: 2 }, { orderItemId: o.itemIds[1], qty: 1 }];
  const costs = async (id: string) => (await getPurchase(w.purchasing, id)).items.map((i: any) => i.unit_cost);
  const fin = async (o: { orderId: string }) => (await getOrder(w.admin, o.orderId)).finance!;

  it('without a price: the site price, shown in the queue beforehand', async () => {
    const o = await order();
    expect((await purchaseQueue(w.purchasing)).filter((r: any) => r.order_id === o.orderId)).toMatchObject([{ site_unit_price: '60', site_currency: 'USD', deposit_state: null }, { site_unit_price: '30' }]);
    const p = await recordPurchase(w.purchasing, { currency: 'USD', items: lines(o) });
    expect(await costs(p.id)).toEqual(['60', '30']);
    expect(await fin(o)).toMatchObject({ costUsd: '150.00', costIsPlanned: false, grossProfitUsd: '130.00' });
  });

  it('a discount raises the profit of the company and leaves the commission alone', async () => {
    const [a, b] = [await order(), await order()];
    await recordPurchase(w.purchasing, { currency: 'USD', items: lines(a) });
    const p = await recordPurchase(w.purchasing, { currency: 'USD', items: lines(b), discountPercent: '10' });
    expect(await costs(p.id)).toEqual(['54', '27']);
    const [full, off] = [await fin(a), await fin(b)];
    expect(off).toMatchObject({ costUsd: '135.00', grossProfitUsd: '145.00' });
    expect(off.commissionGpUsd).toBe(full.commissionGpUsd);
  });

  it('one total for items of several orders adds up exactly, also when it does not divide evenly', async () => {
    const [a, b] = [await order(), await order()];
    const p = await recordPurchase(w.purchasing, { currency: 'AED', items: [...lines(a), ...lines(b)], total: '1000' });
    expect((await listPurchases(w.purchasing)).rows.find((r: any) => r.id === p.id)).toMatchObject({ total_amount: '1000.00', currency: 'AED', qty: 6 });
    const big = await mkOrder(w, { items: [{ qty: 3000, sell: '1', site: '0.5' }] });
    const q = await recordPurchase(w.purchasing, { currency: 'USD', items: [{ orderItemId: big.itemIds[0], qty: 3000 }], total: '1000' });
    expect((await listPurchases(w.purchasing)).rows.find((r: any) => r.id === q.id).total_amount).toBe('1000.00');
    expect((await fin(big)).costUsd).toBe('1000.00');
  });

  it('names the item whose price is missing, and records nothing', async () => {
    const o = await mkOrder(w, { items: [{ name: 'بند قديم', qty: 1, sell: '100' }] });
    const before = (await listPurchases(w.purchasing)).total;
    await expect(recordPurchase(w.purchasing, { currency: 'USD', items: [{ orderItemId: o.itemIds[0], qty: 1 }] })).rejects.toMatchObject({ code: 'SITE_PRICE_MISSING', message: expect.stringContaining('بند قديم') });
    await expect(recordPurchase(w.purchasing, { currency: 'USD', items: [{ orderItemId: o.itemIds[0], qty: 1, unitCost: '5' }], discountAmount: '1' })).rejects.toMatchObject({ code: 'ONE_WAY' });
    expect((await listPurchases(w.purchasing)).total).toBe(before);
  });
});
