import { beforeAll, describe, expect, it } from 'vitest';
import { loadOrderProfit, loadOrderFinance, loadShipmentFinance } from '@/server/finance/loaders';
import { createDelivery, recordOutcome, getDelivery } from '@/server/logistics/deliveries';
import { getShipment } from '@/server/logistics/shipments';
import { getOrder } from '@/server/orders/service';
import { courierBalances, createSettlement, openCollections } from '@/server/finance/settlements';
import { setFxRate } from '@/server/finance/fx';
import { world, type World } from './helpers';
import { buy, expense, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

let w: World;
let supplier: string;

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
}, 60_000);

const statusOf = async (orderId: string) => (await w.db.query<{ derived_status: string; payment_status: string }>('SELECT derived_status, payment_status FROM orders WHERE id = $1', [orderId])).rows[0];

describe('spec §20 — UAE grouped shipment (5 orders, shared costs)', () => {
  const spec = [
    { buy: '40', sell: '65' },
    { buy: '100', sell: '140' },
    { buy: '25', sell: '45' },
    { buy: '70', sell: '110' },
    { buy: '50', sell: '85' },
  ];
  let orders: Awaited<ReturnType<typeof mkOrder>>[] = [];
  let shipmentId: string;
  let packages: string[] = [];

  it('orders → purchase → warehouse receipt → shipment lifecycle keeps every order in sync', async () => {
    orders = [];
    for (const [i, s] of spec.entries()) orders.push(await mkOrder(w, { name: `عميل الإمارات ${i + 1}`, items: [{ qty: 1, sell: s.sell }], deposit: '10', country: 'AE' }));
    expect((await statusOf(orders[0].orderId)).derived_status).toBe('confirmed');

    // one purchase covering the five orders
    await buy(w, supplier, orders.map((o, i) => ({ itemId: o.itemIds[0], qty: 1, cost: spec[i].buy })));
    expect((await statusOf(orders[0].orderId)).derived_status).toBe('purchased');

    packages = [];
    for (const o of orders) packages.push((await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }])).id);
    expect((await statusOf(orders[0].orderId)).derived_status).toBe('origin_received');

    const sh = await shipAndReceive(w, { origin: 'AE', packageIds: packages, originWh: w.wh.ae });
    shipmentId = sh.id;
    const row = (await w.db.query<any>('SELECT status, cost_method, financial_status, weight_actual_kg::text FROM shipments WHERE id = $1', [shipmentId])).rows[0];
    expect(row.status).toBe('received');
    expect(row.cost_method).toBe('grouped'); // default for AE from the editable setting
    expect(row.financial_status).toBe('open');
    expect(Number(row.weight_actual_kg)).toBeCloseTo(12.5, 3);
    for (const o of orders) expect((await statusOf(o.orderId)).derived_status).toBe('destination_received');
  });

  it('public tracking events are appended once per stage (no duplicates)', async () => {
    const ev = (await w.db.query<{ status_key: string; n: number }>('SELECT status_key, count(*)::int AS n FROM tracking_events WHERE order_id = $1 GROUP BY status_key', [orders[0].orderId])).rows;
    for (const e of ev) expect(e.n, e.status_key).toBe(1);
    const keys = ev.map((e) => e.status_key);
    for (const k of ['purchased', 'origin_received', 'international_transit', 'destination_received']) expect(keys).toContain(k);
  });

  it('shared shipping costs belong to the shipment, never to a single order; GP 160 → 70 before commission', async () => {
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '75', owner: 'shipment', shipmentId });
    await expense(w, w.logistics, { key: 'customs', amount: '10', owner: 'shipment', shipmentId });
    await expense(w, w.logistics, { key: 'packaging', amount: '5', owner: 'shipment', shipmentId });
    const f = (await loadShipmentFinance(w.db, [shipmentId])).get(shipmentId)!;
    expect(f.profit.salesUsd.toString()).toBe('445');
    expect(f.profit.purchaseUsd!.toString()).toBe('285');
    expect(f.profit.grossProfitUsd!.toString()).toBe('160');
    expect(f.profit.sharedExpensesUsd.toString()).toBe('90');
    expect(f.profit.profitBeforeCommissionUsd!.toString()).toBe('70');
    expect(f.profit.orderCount).toBe(5);
    expect(f.profit.provisional).toBe(true); // shipment still open

    // an individual order inside a grouped shipment shows its gross profit but no net profit
    const op = await loadOrderProfit(w.db, orders[0].orderId);
    expect(op!.profit.grossProfitUsd!.toString()).toBe('25');
    expect(op!.profit.netProfitBeforeCommissionUsd).toBeNull();
    expect(op!.profit.unavailableReason).toBe('SHARED_SHIPPING_COST');
  });

  it('delivery: handing over goods is separate from collecting cash, which is separate from settlement', async () => {
    const o = orders[1]; // sell 140, deposit 10 paid → balance 130
    const pk = (await w.db.query<{ package_id: string }>('SELECT pi.package_id FROM package_items pi WHERE pi.order_item_id = $1', [o.itemIds[0]])).rows[0].package_id;
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk, orderItemId: o.itemIds[0], qty: 1 }] });
    expect(d.amountDue).toBe('130.00');
    expect((await statusOf(o.orderId)).derived_status).toBe('ready_for_delivery');

    // a courier cannot see someone else's delivery (IDOR → not found)
    await expect(getDelivery(w.courier2, d.id)).rejects.toMatchObject({ status: 404 });

    const det = await getDelivery(w.courier, d.id);
    const res = await recordOutcome(w.courier, d.id, {
      allDelivered: true,
      collections: [{ orderId: o.orderId, amount: '130', currency: 'USD' }],
      idempotencyKey: 'dlv-1',
    });
    expect(res.status).toBe('delivered');
    expect(det.items).toHaveLength(1);

    // replay with the same key changes nothing
    const again = await recordOutcome(w.courier, d.id, { allDelivered: true, collections: [{ orderId: o.orderId, amount: '130', currency: 'USD' }], idempotencyKey: 'dlv-1' });
    expect((again as any).idempotentReplay).toBe(true);
    const pays = (await w.db.query<any>("SELECT status, kind, received_by FROM payments WHERE order_id = $1 AND kind = 'delivery_collection'", [o.orderId])).rows;
    expect(pays).toHaveLength(1);
    expect(pays[0].status).toBe('pending'); // cash is with the courier, not yet revenue
    expect(pays[0].received_by).toBe(w.ids.courier);

    // delivered but not yet paid in the books
    let st = await statusOf(o.orderId);
    expect(st.derived_status).toBe('delivered');
    expect(st.payment_status).toBe('partial');
    const fin = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(fin.paidApprovedCcy.toString()).toBe('10');
    expect(fin.paidPendingCcy.toString()).toBe('130');

    // the courier owes 130 to the company
    const bal = (await courierBalances(w.accountant, w.ids.courier))[0];
    expect(Number(bal.outstanding)).toBeCloseTo(130, 2);
    expect(bal.currency).toBe('USD');

    // partial settlement 100, then the rest: no extra revenue is ever created
    const open = await openCollections(w.accountant, w.ids.courier);
    expect(open).toHaveLength(1);
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: open[0].id, amount: '100' }] });
    st = await statusOf(o.orderId);
    expect(st.payment_status).toBe('partial');
    expect((await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!.paidApprovedCcy.toString()).toBe('10'); // still not approved: only partly settled
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: open[0].id, amount: '30' }] });
    st = await statusOf(o.orderId);
    expect(st.payment_status).toBe('paid');
    const fin2 = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(fin2.paidApprovedCcy.toString()).toBe('140');
    expect(fin2.receivedUsd.toString()).toBe('140'); // 10 deposit + 130 collection — exactly the sale value, not 270
    expect(Number((await courierBalances(w.accountant, w.ids.courier))[0]?.outstanding ?? 0)).toBe(0);
  });

  it('the shipment page exposes profit only to roles allowed to see it', async () => {
    const s = await getShipment(w.logistics, shipmentId);
    expect(s.finance).toBeUndefined(); // logistics has no shipments.view_finance
    expect(s.packages).toHaveLength(5);
    const a = await getShipment(w.accountant, shipmentId);
    expect(a.finance!.grossProfitUsd).toBe('160.00');
    expect(a.finance!.profitBeforeCommissionUsd).toBe('70.00');
  });
});

describe('spec §20 — China individual order (own costs, no sharing)', () => {
  it('cost 1479 / GP 800 / profit before commission 321 / margin 17.83%', async () => {
    const o = await mkOrder(w, { name: 'عميل الصين', items: [{ qty: 1, sell: '1800', name: 'ماكينة' }], deposit: '600', country: 'CN', method: 'slow' });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '1000' }]);
    const pk = await receive(w, w.wh.cn, [{ itemId: o.itemIds[0], qty: 1 }], { method: 'slow', weightKg: '40' });
    const sh = await shipAndReceive(w, { origin: 'CN', packageIds: [pk.id], originWh: w.wh.cn, method: 'slow' });
    const row = (await w.db.query<{ cost_method: string }>('SELECT cost_method FROM shipments WHERE id = $1', [sh.id])).rows[0];
    expect(row.cost_method).toBe('individual'); // default for CN from the editable setting

    await expense(w, w.logistics, { key: 'intl_shipping', amount: '195', owner: 'shipment', shipmentId: sh.id });
    await expense(w, w.logistics, { key: 'customs', amount: '150', owner: 'shipment', shipmentId: sh.id });
    await expense(w, w.accountant, { key: 'transfer_fees', amount: '54', owner: 'order', orderId: o.orderId });
    await expense(w, w.accountant, { key: 'domestic_shipping', amount: '80', owner: 'order', orderId: o.orderId });

    const op = (await loadOrderProfit(w.db, o.orderId))!;
    expect(op.profit.grossProfitUsd!.toString()).toBe('800');
    expect(op.directExpensesUsd.toString()).toBe('479'); // 195 + 150 + 54 + 80, each counted exactly once
    expect(op.profit.netProfitBeforeCommissionUsd!.toString()).toBe('321');
    expect(op.profit.marginPct!.toString()).toBe('17.83');

    // the same costs, seen from the shipment, must not be counted a second time
    const f = (await loadShipmentFinance(w.db, [sh.id])).get(sh.id)!;
    expect(f.profit.sharedExpensesUsd.toString()).toBe('345');
  });
});

describe('currency / FX', () => {
  it('a second currency keeps its locked rate and credits payments in the order currency', async () => {
    await setFxRate(w.admin, { currency: 'AED', rate: '3.6725', source: 'test' });
    const o = await mkOrder(w, { name: 'عميل بالدرهم', items: [{ qty: 2, sell: '100' }], deposit: '50', currency: 'AED' });
    const f = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(f.currency).toBe('AED');
    expect(f.netValueCcy.toString()).toBe('200');
    expect(f.paidApprovedCcy.toString()).toBe('50');
    const view = await getOrder(w.sales, o.orderId);
    expect(view.order.id).toBe(o.orderId);
  });
});
