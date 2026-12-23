import { beforeAll, describe, expect, it } from 'vitest';
import { approvePolicy, approveRun, generateRun, getCommissionRate, listPolicies, previewRun, savePolicy, setCommissionRate } from '@/server/finance/commissions';
import { approveExpense, recordExpense } from '@/server/finance/expenses';
import { createDelivery, recordOutcome } from '@/server/logistics/deliveries';
import { addItem, createOrder, getOrder, submitOrder, updateItem, updateOrder } from '@/server/orders/service';
import { world, type World } from './helpers';
import { buy, categoryId, expense, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

const thisMonth = () => new Date().toISOString().slice(0, 7);
let phone = 0;

/** purchase → receipt → shipment of the given orders → delivery */
async function deliver(w: World, supplier: string, country: 'AE' | 'CN', orders: { sell: string; site: string }[], costMethod: 'grouped' | 'individual' = 'individual') {
  const wh = country === 'CN' ? w.wh.cn : w.wh.ae;
  const made = [];
  const pkgs: string[] = [];
  for (const o of orders) {
    const m = await mkOrder(w, { items: [{ qty: 1, sell: o.sell, site: o.site }], country });
    await buy(w, supplier, [{ itemId: m.itemIds[0], qty: 1, cost: '10' }]);
    pkgs.push((await receive(w, wh, [{ itemId: m.itemIds[0], qty: 1 }])).id);
    made.push(m);
  }
  const shipment = await shipAndReceive(w, { origin: country, packageIds: pkgs, originWh: wh, costMethod });
  for (const [i, m] of made.entries()) {
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pkgs[i], orderItemId: m.itemIds[0], qty: 1 }] });
    await recordOutcome(w.courier, d.id, { allDelivered: true });
  }
  return { orders: made, shipmentId: shipment.id };
}
const mine = async (w: World, month = thisMonth()) => {
  const run = await previewRun(w.accountant, month);
  return { ...run, me: run.employees.find((e) => e.employeeId === w.ids.sales) };
};

describe('what the sales employee must fill in', () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
  }, 120_000);
  const make = (patch: Record<string, unknown> = {}, item: Record<string, unknown> = {}) =>
    createOrder(w.sales, {
      newCustomer: { fullName: 'عميل', phone: `+96393310${String(1000 + ++phone)}` }, serviceType: 'retail', purchaseCountry: 'AE',
      items: [{ name: 'منتج', qty: 1, sellUnitPrice: '100', sitePrice: '60', ...item }], ...patch,
    } as Parameters<typeof createOrder>[1]);

  it('the shipping warehouse is required and is either UAE or China', async () => {
    await expect(make({ purchaseCountry: undefined })).rejects.toMatchObject({ code: 'SHIP_FROM_REQUIRED' });
    await expect(make({ purchaseCountry: 'TR' })).rejects.toMatchObject({ code: 'INVALID_SHIP_FROM' });
    await expect(make({ purchaseCountry: null, serviceType: 'shipping_only' }, { isCustomerOwned: true, sitePrice: null })).rejects.toMatchObject({ code: 'SHIP_FROM_REQUIRED' });
  });

  it('the purchase price is required on every item, also when items are added or edited later', async () => {
    await expect(make({}, { sitePrice: undefined })).rejects.toMatchObject({ code: 'SITE_PRICE_REQUIRED' });
    await expect(make({}, { sitePrice: '0' })).rejects.toMatchObject({ code: 'SITE_PRICE_REQUIRED' });
    const o = await make();
    await expect(addItem(w.sales, o.id, { name: 'ثانٍ', qty: 1, sellUnitPrice: '5' })).rejects.toMatchObject({ code: 'SITE_PRICE_REQUIRED' });
    const itemId = (await getOrder(w.sales, o.id)).items[0].id;
    await expect(updateItem(w.sales, itemId, { sitePrice: null })).rejects.toMatchObject({ code: 'SITE_PRICE_REQUIRED' });
  });

  it('goods the customer bought himself need no purchase price', async () => {
    await expect(make({ serviceType: 'shipping_only' }, { isCustomerOwned: true, sitePrice: null })).resolves.toMatchObject({ ref: expect.any(String) });
  });

  it('an old draft without them cannot be submitted until they are filled in', async () => {
    const o = await make();
    await w.db.query('UPDATE order_items SET site_unit_price = NULL, site_currency = NULL, site_fx_rate = NULL WHERE order_id = $1', [o.id]);
    await expect(submitOrder(w.sales, o.id)).rejects.toMatchObject({ code: 'SITE_PRICE_REQUIRED' });
  });

  it('after confirmation the warehouse is changed by an approver only, and it is audited', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '100', site: '60' }], country: 'CN' });
    await expect(updateOrder(w.sales, o.orderId, { purchaseCountry: 'AE' })).rejects.toMatchObject({ status: 403 });
    await updateOrder(w.sales, o.orderId, { purchaseCountry: 'CN', governorate: 'حلب' }); // unchanged value: allowed
    await updateOrder(w.admin, o.orderId, { purchaseCountry: 'AE' });
    expect((await w.db.query("SELECT 1 FROM audit_logs WHERE action = 'order.ship_from' AND entity_id = $1", [o.orderId])).rowCount).toBe(1);
  });
});

describe('commission by shipping warehouse', () => {
  let w: World;
  let supplier: string;
  beforeAll(async () => {
    w = await world();
    supplier = await mkSupplier(w);
    await setCommissionRate(w.admin, { rate: 0.2 });
  }, 120_000);

  it('UAE: 20% of sale − purchase price, whatever the shipment cost', async () => {
    const x = await deliver(w, supplier, 'AE', [{ sell: '100', site: '60' }]);
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '30', owner: 'shipment', shipmentId: x.shipmentId });
    const r = await mine(w);
    expect(r.me).toMatchObject({ salesGpUsd: '40.00', salesCommissionUsd: '8.00' });
    expect(r.warnings).toEqual([]);
    expect((await getOrder(w.sales, x.orders[0].orderId)).finance).toMatchObject({ commissionGpUsd: '40.00', commissionCosts: null });
  });

  it('China: shipping, customs and delivery are deducted first; other expenses are not', async () => {
    const x = await deliver(w, supplier, 'CN', [{ sell: '200', site: '100' }]);
    const orderId = x.orders[0].orderId;
    let r = await mine(w);
    expect(r.warnings.map((m) => m.code)).toEqual(['CN_COST_MISSING']); // nothing recorded yet: said out loud, not hidden
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '20', owner: 'shipment', shipmentId: x.shipmentId }); // a shipment carrying this order alone
    await expense(w, w.accountant, { key: 'customs', amount: '10', owner: 'order', orderId });
    await expense(w, w.accountant, { key: 'local_delivery', amount: '5', owner: 'order', orderId });
    await expense(w, w.accountant, { key: 'packaging', amount: '7', owner: 'order', orderId });
    r = await mine(w);
    expect(r.me).toMatchObject({ ordersCount: 2, salesGpUsd: '105.00', salesCommissionUsd: '21.00' }); // 40 + (100 − 35)
    expect(r.warnings).toEqual([]);
    expect((await getOrder(w.sales, orderId)).finance).toMatchObject({
      commissionGpUsd: '65.00', commissionBeforeCostsUsd: '100.00', commissionCosts: { totalUsd: '35.00', pending: 0, shared: false },
    });
  });

  it('China: an expense is deducted once approved, and the statement says that it is waiting', async () => {
    const x = await deliver(w, supplier, 'CN', [{ sell: '50', site: '40' }]);
    const e = await recordExpense(w.logistics, { categoryId: await categoryId(w, 'customs'), ownerType: 'shipment', shipmentId: x.shipmentId, amount: '4', currency: 'USD' });
    const r = await mine(w);
    expect(r.me?.salesGpUsd).toBe('115.00');
    expect(r.warnings.map((m) => m.code)).toEqual(['CN_COST_PENDING']);
    await approveExpense(w.accountant, e.id);
    expect((await mine(w)).me?.salesGpUsd).toBe('111.00');
  });

  it('China: the cost of a shipment shared by several orders is never divided; it is reported instead', async () => {
    const x = await deliver(w, supplier, 'CN', [{ sell: '30', site: '20' }, { sell: '30', site: '20' }], 'grouped');
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '12', owner: 'shipment', shipmentId: x.shipmentId });
    const r = await mine(w);
    expect(r.me?.salesGpUsd).toBe('131.00'); // 111 + 10 + 10
    expect(r.warnings.map((m) => m.code)).toEqual(['CN_SHARED_COST', 'CN_SHARED_COST']);
  });

  it('the statement lines add up to the commission and the profit', async () => {
    const run = await generateRun(w.accountant, { month: thisMonth() });
    const t = (await w.db.query<any>("SELECT SUM(base_usd)::numeric(18,2)::text AS base, SUM(amount_usd)::numeric(18,2)::text AS amount FROM commission_lines WHERE run_id = $1 AND kind = 'sales'", [run.id])).rows[0];
    expect(t).toEqual({ base: '131.00', amount: '26.20' });
  });
});

describe('editing the rate from the settings', () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
  }, 120_000);

  it('only someone who manages and approves commissions may change it', async () => {
    await expect(setCommissionRate(w.sales, { rate: 0.9 })).rejects.toMatchObject({ status: 403 });
    await expect(getCommissionRate(w.sales)).rejects.toMatchObject({ status: 403 });
    await expect(setCommissionRate(w.admin, { rate: 1.5 })).rejects.toMatchObject({ code: 'INVALID_RATE' });
  });

  it('applies from the start of this month, can be corrected the same day, and can be scheduled for next month', async () => {
    await setCommissionRate(w.admin, { rate: 0.2 });
    await setCommissionRate(w.admin, { rate: 0.225 });
    await setCommissionRate(w.admin, { rate: 0.3, from: 'next_month' });
    const v = await getCommissionRate(w.admin);
    expect(v.current).toMatchObject({ rate: 0.225, approved: true, deductCnCosts: true, effectiveFrom: `${v.month}-01` });
    expect(v.scheduled).toMatchObject({ rate: 0.3 });
    // correcting this month replaces the scheduled change as well: exactly one approved policy stays open
    await setCommissionRate(w.admin, { rate: 0.2, deductCnCosts: false });
    expect(await getCommissionRate(w.admin)).toMatchObject({ current: { rate: 0.2, deductCnCosts: false }, scheduled: null });
    expect((await listPolicies(w.admin)).filter((p) => p.status === 'approved')).toHaveLength(1);
  });

  it('a statement prepared with the old rate must be computed again; an approved one freezes the month', async () => {
    const run = await generateRun(w.accountant, { month: thisMonth() });
    await setCommissionRate(w.admin, { rate: 0.21 });
    await expect(approveRun(w.admin, run.id)).rejects.toMatchObject({ code: 'REGENERATE_REQUIRED' });
    await generateRun(w.accountant, { month: thisMonth() });
    await approveRun(w.admin, run.id);
    await expect(setCommissionRate(w.admin, { rate: 0.5 })).rejects.toMatchObject({ code: 'RUN_FROZEN' });
    await setCommissionRate(w.admin, { rate: 0.25, from: 'next_month' });
    expect(await getCommissionRate(w.admin)).toMatchObject({ current: { rate: 0.21 }, scheduled: { rate: 0.25 }, currentMonthFrozen: true });
  });
});

describe('statements approved earlier keep the rule they were computed with', () => {
  const settle = async (deductCnCosts: boolean) => {
    const w = await world();
    const supplier = await mkSupplier(w);
    const pol = await savePolicy(w.accountant, { name: 'قديمة', effectiveFrom: '2025-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: [{ above: 0, rate: 0.15 }], deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6, deductCnCosts });
    await approvePolicy(w.admin, pol.id);
    const x = await deliver(w, supplier, 'CN', [{ sell: '200', site: '100' }]);
    await expense(w, w.accountant, { key: 'customs', amount: '40', owner: 'order', orderId: x.orders[0].orderId });
    await w.db.query("UPDATE orders SET delivered_at = '2025-03-10' WHERE id = $1", [x.orders[0].orderId]);
    const run = await generateRun(w.accountant, { month: '2025-03' });
    await approveRun(w.admin, run.id);
    await setCommissionRate(w.admin, { rate: 0.2 });
    return { w, run, orderId: x.orders[0].orderId };
  };

  it('no retroactive deduction under a policy without it', async () => {
    const { w, run } = await settle(false);
    expect(run.employees.find((e) => e.employeeId === w.ids.sales)?.salesCommissionUsd).toBe('15.00');
    expect((await mine(w)).me).toBeUndefined();
  }, 120_000);

  it('a cost recorded after approval is settled in the next statement at the old rate', async () => {
    const { w, run, orderId } = await settle(true);
    expect(run.employees.find((e) => e.employeeId === w.ids.sales)?.salesCommissionUsd).toBe('9.00'); // 15% of 60
    await expense(w, w.accountant, { key: 'local_delivery', amount: '20', owner: 'order', orderId });
    expect((await mine(w)).me).toMatchObject({ adjustmentsUsd: '-3.00', salesCommissionUsd: '0.00' });
  }, 120_000);
});
