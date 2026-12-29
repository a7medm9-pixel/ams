import { beforeAll, describe, expect, it } from 'vitest';
import { purchaseTooLow } from '@/lib/commission-basis';
import { offPeg } from '@/lib/exchange';
import { commissionRateNow, previewRun, setCommissionRate } from '@/server/finance/commissions';
import { setFxRate } from '@/server/finance/fx';
import { getOrder } from '@/server/orders/service';
import { can } from '@/server/ctx';
import { ctxOf, makeUser, world, type World } from './helpers';
import { deliverFully, mkOrder, mkSupplier } from './flow-helpers';

describe('the commission is 20% of the profit (sale − the purchase price the employee recorded), never of the sale', () => {
  let w: World;
  let supplier: string;
  beforeAll(async () => {
    w = await world();
    supplier = await mkSupplier(w);
    await setCommissionRate(w.admin, { rate: 0.2 });
  }, 120_000);

  it('the order shows the whole sum: sale 100, purchase 60, profit 40, commission 8 (not 20)', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '100', site: '60' }] });
    expect((await getOrder(w.sales, o.orderId)).finance).toMatchObject({
      netValueUsd: '100.00', commissionPurchaseUsd: '60.00', commissionGpUsd: '40.00', commissionRate: 0.2, commissionUsd: '8.00',
    });
  });

  it('several pieces and several items: 20% of the total profit', async () => {
    const o = await mkOrder(w, { items: [{ qty: 3, sell: '60', site: '40' }, { qty: 2, sell: '25', site: '10' }] });
    // sale 180 + 50, purchase 120 + 20
    expect((await getOrder(w.sales, o.orderId)).finance).toMatchObject({ netValueUsd: '230.00', commissionPurchaseUsd: '140.00', commissionGpUsd: '90.00', commissionUsd: '18.00' });
  });

  it('the monthly statement pays the same amount, whatever the company really paid for the goods', async () => {
    const x = await deliverFully(w, { sell: '100', site: '60', cost: '30', supplierId: supplier });
    const run = await previewRun(w.accountant, new Date().toISOString().slice(0, 7));
    const me = run.employees.find((e) => e.employeeId === w.ids.sales);
    expect(me).toMatchObject({ salesGpUsd: '40.00', salesCommissionUsd: '8.00' });
    expect(run.warnings.filter((v) => v.ref === x.ref && v.code === 'SITE_PRICE_LOW')).toEqual([]);
  });

  it('a purchase price that is almost nothing is pointed out in the statement before anyone approves it', async () => {
    const x = await deliverFully(w, { sell: '100', site: '0.02', cost: '60', supplierId: supplier });
    const run = await previewRun(w.accountant, new Date().toISOString().slice(0, 7));
    expect(run.warnings.filter((v) => v.code === 'SITE_PRICE_LOW').map((v) => v.ref)).toEqual([x.ref]);
  });

  it('the rate and the amount are shown to the employee of the order and to commission managers only', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '100', site: '60' }] });
    expect((await getOrder(w.admin, o.orderId)).finance).toMatchObject({ commissionRate: 0.2, commissionUsd: '8.00' });
    const other = await ctxOf(w.db, await makeUser(w.db, 'viewer1', [], { permissions: ['orders.view_all', 'orders.view_prices', 'commissions.view_own'] }));
    expect(can(other.actor, 'orders.view_prices')).toBe(true);
    expect((await getOrder(other, o.orderId)).finance).toMatchObject({ commissionGpUsd: '40.00', commissionRate: null, commissionUsd: null });
    expect(await commissionRateNow(w.sales)).toEqual({ rate: 0.2, deductCnCosts: true });
    await expect(commissionRateNow(w.courier)).resolves.toBeTruthy();
    const none = await ctxOf(w.db, await makeUser(w.db, 'viewer2', [], { permissions: ['orders.view_all'] }));
    await expect(commissionRateNow(none)).rejects.toMatchObject({ status: 403 });
  });

  it('a dirham rate that is really the price in pounds is questioned, even as the first one recorded', async () => {
    await expect(setFxRate(w.admin, { currency: 'AED', rate: '3300' })).rejects.toMatchObject({ code: 'LARGE_FX_CHANGE' });
    await expect(setFxRate(w.admin, { currency: 'AED', rate: '0.2723' })).rejects.toMatchObject({ code: 'LARGE_FX_CHANGE' });
    await setFxRate(w.admin, { currency: 'AED', rate: '3.67' });
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '100', site: '220.20', siteCurrency: 'AED' }] });
    expect((await getOrder(w.sales, o.orderId)).finance).toMatchObject({ commissionGpUsd: '40.00', commissionUsd: '8.00' });
  });

  it('the thresholds', () => {
    expect(purchaseTooLow(100, 19.99)).toBe(true);
    expect(purchaseTooLow(100, 20)).toBe(false);
    expect(purchaseTooLow(0, 0)).toBe(false);
    expect(offPeg('AED', 3.67)).toBe(false);
    expect(offPeg('AED', 367)).toBe(true);
    expect(offPeg('SYP', 150)).toBe(false);
  });
});
