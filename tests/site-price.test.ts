import { beforeAll, describe, expect, it } from 'vitest';
import { approvePolicy, previewRun, savePolicy } from '@/server/finance/commissions';
import { REFERENCE_TIERS } from '@/server/finance/commission';
import { computeOrderMoney } from '@/server/finance/engine';
import { getOrder, updateItem } from '@/server/orders/service';
import { deliverFully, mkOrder, mkSupplier } from './flow-helpers';
import { world, type World } from './helpers';

/**
 * Two purchase prices per item:
 *  - the WEBSITE price the sales employee enters → the gross profit his commission is calculated on;
 *  - the ACTUAL price the company paid (recorded on the purchase) → the company's profit.
 */
describe('engine: commission basis vs. company profit', () => {
  const item = (o: Partial<Parameters<typeof computeOrderMoney>[1][number]> = {}) => ({
    itemId: 'i1', qty: 2, qtyCancelled: 0, qtyReturned: 0, sellUnitPrice: '100', isCustomerOwned: false,
    plannedUnitCost: null, plannedCurrency: null, plannedFx: null, purchases: [{ qty: 2, unitCost: '55', fx: '1' }], ...o,
  });
  it('uses the website price for the commission and the actual purchase for the profit', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item({ siteUnitPrice: '60', siteFx: '1' })], []);
    expect(m.grossProfitUsd!.toFixed(2)).toBe('90.00'); // 200 − 2 × 55
    expect(m.commissionGpUsd!.toFixed(2)).toBe('80.00'); // 200 − 2 × 60
    expect(m.itemsWithoutSitePrice).toBe(0);
  });
  it('converts a website price in another currency at its own locked rate', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item({ siteUnitPrice: '220.35', siteFx: '3.6725' })], []);
    expect(m.commissionGpUsd!.toFixed(2)).toBe('80.00'); // 220.35 AED = 60 USD
  });
  it('without a website price the commission falls back to the actual cost (and says so)', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item()], []);
    expect(m.commissionGpUsd!.toFixed(2)).toBe('90.00');
    expect(m.itemsWithoutSitePrice).toBe(1);
  });
  it('a discount lowers both profits', () => {
    const m = computeOrderMoney({ currency: 'USD', fxRate: '1' }, [item({ siteUnitPrice: '60', siteFx: '1' })], [{ kind: 'discount', amount: '10', status: 'approved' }]);
    expect(m.grossProfitUsd!.toFixed(2)).toBe('80.00');
    expect(m.commissionGpUsd!.toFixed(2)).toBe('70.00');
  });
});

describe('the sales employee’s website price', () => {
  let w: World;
  let supplier: string;
  beforeAll(async () => {
    w = await world();
    supplier = await mkSupplier(w);
    const pol = await savePolicy(w.accountant, { name: 'سياسة', effectiveFrom: '2020-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 });
    await approvePolicy(w.admin, pol.id);
  }, 120_000);

  it('sales enters it and sees his own commission profit — never the actual cost', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '120', site: '80' }] });
    const d = await getOrder(w.sales, o.orderId);
    expect(d.items[0].sitePrice).toBe('80.0000');
    expect(d.finance?.commissionGpUsd).toBe('40.00');
    expect(d.items[0].costUsd).toBeNull();
    expect(d.finance?.grossProfitUsd).toBeNull();
  });

  it('the commission run is calculated on the website price; the company profit on the actual purchase', async () => {
    const x = await deliverFully(w, { sell: '300', site: '200', cost: '150', supplierId: supplier }); // bought cheaper than the site
    const month = new Date().toISOString().slice(0, 7);
    const run = await previewRun(w.accountant, month);
    const me = run.employees.find((e: any) => e.employeeId === w.ids.sales);
    expect(me?.salesGpUsd).toBe('100.00'); // 300 − 200 (website), not 300 − 150
    const admin = await getOrder(w.admin, x.orderId);
    expect(admin.finance?.grossProfitUsd).toBe('150.00'); // the company's real gross profit
    expect(admin.finance?.commissionGpUsd).toBe('100.00');
  });

  it('after confirmation only an approver may change it, and the change is audited', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '40' }] });
    await expect(updateItem(w.sales, o.itemIds[0], { sitePrice: '20' })).rejects.toMatchObject({ status: 403 });
    await updateItem(w.admin, o.itemIds[0], { sitePrice: '35', siteCurrency: 'USD' });
    expect((await getOrder(w.admin, o.orderId)).finance?.commissionGpUsd).toBe('15.00');
    const log = (await w.db.query<any>("SELECT after FROM audit_logs WHERE action = 'order.site_price' AND entity_id = $1", [o.itemIds[0]])).rows[0];
    expect(log.after).toMatchObject({ to: '35' });
  });

  it('before the item is bought, the website price serves as the planned cost', async () => {
    const o = await mkOrder(w, { items: [{ qty: 2, sell: '30', site: '20' }] });
    const d = await getOrder(w.admin, o.orderId);
    expect(d.items[0].costUsd).toBe('40.00');
    expect(d.items[0].costIsPlanned).toBe(true);
  });
});
