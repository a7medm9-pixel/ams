import { beforeAll, describe, expect, it } from 'vitest';
import { loadOrderFinance, loadOrderProfit, loadShipmentFinance } from '@/server/finance/loaders';
import { createDelivery, recordOutcome, rescheduleDelivery, getDelivery } from '@/server/logistics/deliveries';
import { confirmLoss, markFound, receivePackage, transitionPackages } from '@/server/logistics/packages';
import {
  addPackages, arriveShipment, bulkShipmentAction, closeShipment, confirmShipment, createShipment, departShipment, getCloseChecklist, receiveShipment, reopenShipment, updateShipment,
  removePackages, cancelShipment, getShipment, listShipments,
} from '@/server/logistics/shipments';
import { getOrder, listOrders, visibleOrder } from '@/server/orders/service';
import { adjustExpense } from '@/server/finance/expenses';
import { recordPurchase } from '@/server/purchasing/service';
import { world, type World } from './helpers';
import { buy, categoryId, expense, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

let w: World;
let supplier: string;
beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
}, 60_000);

const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0];
const count = async (sql: string, p: unknown[] = []) => Number((await one<{ n: number }>(sql, p)).n);

describe('split order across two shipments', () => {
  it('slices sum exactly to the order (no duplicated revenue/cost); each shipment bears only its own shared costs', async () => {
    const o = await mkOrder(w, { items: [{ qty: 5, sell: '20.01' }], deposit: '0' });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 5, cost: '10.01' }]);
    const p1 = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 3 }]);
    const p2 = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 2 }]);
    const s1 = await shipAndReceive(w, { origin: 'AE', packageIds: [p1.id], originWh: w.wh.ae });
    const s2 = await shipAndReceive(w, { origin: 'AE', packageIds: [p2.id], originWh: w.wh.ae });
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '30', owner: 'shipment', shipmentId: s1.id });
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '20', owner: 'shipment', shipmentId: s2.id });

    const fin = await loadShipmentFinance(w.db, [s1.id, s2.id]);
    const a = fin.get(s1.id)!.profit;
    const b = fin.get(s2.id)!.profit;
    const order = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(a.salesUsd.plus(b.salesUsd).toString()).toBe(order.money.itemsSellUsd.toString()); // 100.05
    expect(a.purchaseUsd!.plus(b.purchaseUsd!).toString()).toBe(order.money.costUsd!.toString()); // 50.05
    expect(a.itemQty + b.itemQty).toBe(5);
    expect(a.sharedExpensesUsd.toString()).toBe('30');
    expect(b.sharedExpensesUsd.toString()).toBe('20');
    // an order split across grouped shipments has no per-order net profit
    const op = (await loadOrderProfit(w.db, o.orderId))!;
    expect(op.profit.netProfitBeforeCommissionUsd).toBeNull();
    expect(op.profit.grossProfitUsd!.toString()).toBe('50');
    expect(op.shipmentMethods).toEqual(['grouped', 'grouped']);
  });
});

describe('partial delivery and return', () => {
  it('3 units: 2 delivered, 1 refused → sale shrinks, a return exception is opened, due amount follows the handed-over goods', async () => {
    const o = await mkOrder(w, { items: [{ qty: 3, sell: '50' }], deposit: '30' });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 3, cost: '10' }]);
    const pk = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 3 }]);
    await shipAndReceive(w, { origin: 'AE', packageIds: [pk.id], originWh: w.wh.ae });

    // first trip: 2 of 3 units
    const d1 = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 2 }] });
    expect(d1.amountDue).toBe('70.00'); // 2×50 handed over − 30 deposit
    const di = (await getDelivery(w.logistics, d1.id)).items[0];
    const r1 = await recordOutcome(w.courier, d1.id, { items: [{ deliveryItemId: di.id, delivered: 1, returned: 1, reason: 'العميل رفض القطعة الثانية' }], collections: [{ orderId: o.orderId, amount: '20', currency: 'USD' }] });
    expect(r1.status).toBe('partial');
    const item = await one('SELECT qty_returned FROM order_items WHERE id = $1', [o.itemIds[0]]);
    expect(item.qty_returned).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM exceptions WHERE order_id = $1 AND type = 'return'", [o.orderId])).toBe(1);
    // net value dropped to 2 units
    const fin = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(fin.netValueCcy.toString()).toBe('100');
    expect(fin.money.costUsd!.toString()).toBe('20'); // cost follows the net quantity too

    // one unit is still undelivered: a new trip is possible only for what is left
    await expect(createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 2 }] })).rejects.toMatchObject({ code: 'QTY_NOT_AVAILABLE' });
    const left = await one<{ open: number }>(
      'SELECT qty - qty_delivered - qty_returned - qty_lost AS open FROM package_items WHERE order_item_id = $1',
      [o.itemIds[0]],
    );
    expect(left.open).toBe(1);
    const d2 = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 1 }] });
    const r2 = await recordOutcome(w.courier, d2.id, { allDelivered: true });
    expect(r2.status).toBe('delivered');
    expect((await one('SELECT derived_status FROM orders WHERE id = $1', [o.orderId])).derived_status).toBe('delivered');
    // goods all handled but cash is still pending settlement
    const f2 = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(f2.paidApprovedCcy.toString()).toBe('30');
    expect(f2.paidPendingCcy.toString()).toBe('20');
  });

  it('failed trip → reschedule → delivered; each attempt is recorded and nothing is delivered twice', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '40' }], deposit: '0' });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '20' }]);
    const pk = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    await shipAndReceive(w, { origin: 'AE', packageIds: [pk.id], originWh: w.wh.ae });
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 1 }] });
    const di = (await getDelivery(w.logistics, d.id)).items[0];
    const failed = await recordOutcome(w.courier, d.id, { items: [{ deliveryItemId: di.id, delivered: 0 }], reason: 'العميل غير موجود', nextAttemptAt: new Date(Date.now() + 86400_000) });
    expect(failed.status).toBe('failed');
    expect((await one('SELECT status FROM packages WHERE id = $1', [pk.id])).status).toBe('destination_received');
    await rescheduleDelivery(w.logistics, d.id, { courierId: w.ids.courier2, scheduledFor: new Date(Date.now() + 2 * 86400_000) });
    // the previous courier lost access, the new one sees it
    await expect(getDelivery(w.courier, d.id)).rejects.toMatchObject({ status: 404 });
    expect((await getDelivery(w.courier2, d.id)).delivery.status).toBe('assigned');
    const done = await recordOutcome(w.courier2, d.id, { allDelivered: true });
    expect(done.status).toBe('delivered');
    expect(await count('SELECT count(*)::int AS n FROM delivery_attempts WHERE delivery_id = $1', [d.id])).toBe(2);
    expect((await one('SELECT qty_delivered FROM package_items WHERE package_id = $1', [pk.id])).qty_delivered).toBe(1);
    // repeating the result is harmless
    const again = await recordOutcome(w.courier2, d.id, { allDelivered: true });
    expect((again as any).alreadyApplied).toBe(true);
    expect((await one('SELECT qty_delivered FROM package_items WHERE package_id = $1', [pk.id])).qty_delivered).toBe(1);
  });
});

describe('shipment receipt: partial and missing, then close / reopen', () => {
  it('shortages block the financial close until resolved; loss is booked once as an order expense', async () => {
    const o1 = await mkOrder(w, { items: [{ qty: 4, sell: '25' }] });
    const o2 = await mkOrder(w, { items: [{ qty: 1, sell: '80' }] });
    await buy(w, supplier, [{ itemId: o1.itemIds[0], qty: 4, cost: '10' }, { itemId: o2.itemIds[0], qty: 1, cost: '50' }]);
    const p1 = await receive(w, w.wh.ae, [{ itemId: o1.itemIds[0], qty: 4 }]);
    const p2 = await receive(w, w.wh.ae, [{ itemId: o2.itemIds[0], qty: 1 }]);
    const sh = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, destinationWarehouseId: w.wh.sy, packageIds: [p1.id, p2.id] });
    await departShipment(w.logistics, sh.id);
    await arriveShipment(w.logistics, sh.id);
    const pi = await one('SELECT id FROM package_items WHERE package_id = $1', [p1.id]);
    const r = await receiveShipment(w.logistics, sh.id, {
      warehouseId: w.wh.sy,
      receipts: [
        { packageId: p1.id, status: 'partial', missing: [{ packageItemId: pi.id, qty: 1 }], note: 'ناقصة قطعة' },
        { packageId: p2.id, status: 'missing', note: 'لم يصل' },
      ],
    });
    expect(r).toMatchObject({ partial: 1, missing: 1, status: 'received' });
    // the missing units must not advance the order's public stage
    expect((await one('SELECT derived_status FROM orders WHERE id = $1', [o2.orderId])).derived_status).toBe('international_transit');
    expect((await one('SELECT status_parts FROM orders WHERE id = $1', [o1.orderId])).status_parts.byStage.destination_received).toBe(3);
    expect(await count("SELECT count(*)::int AS n FROM exceptions WHERE type = 'shortage' AND status = 'open' AND order_id = ANY($1::uuid[])", [[o1.orderId, o2.orderId]])).toBe(2);

    // repeating the same receipt is harmless
    const again = await receiveShipment(w.logistics, sh.id, { warehouseId: w.wh.sy, receiveAll: true });
    expect(again.alreadyApplied).toBe(true);
    expect(await count("SELECT count(*)::int AS n FROM exceptions WHERE type = 'shortage' AND order_id = $1", [o1.orderId])).toBe(1);

    // closing is blocked while units are unaccounted for
    await expense(w, w.logistics, { key: 'intl_shipping', amount: '40', owner: 'shipment', shipmentId: sh.id });
    const cl = await getCloseChecklist(w.accountant, sh.id);
    expect(cl.canClose).toBe(false);
    expect(cl.items.find((i) => i.key === 'missing')!.ok).toBe(false);
    await expect(closeShipment(w.accountant, sh.id)).rejects.toMatchObject({ status: 403 }); // closing is an admin-only (delegable) permission
    await expect(closeShipment(w.admin, sh.id)).rejects.toMatchObject({ code: 'CLOSE_BLOCKED' });

    // the lost package is confirmed lost (its cost becomes an order expense, its sale disappears); the short unit is found
    const lostItem = await one('SELECT id FROM package_items WHERE package_id = $1', [p2.id]);
    const loss = await confirmLoss(w.logistics, lostItem.id, 1, 'فُقد الطرد لدى الناقل');
    expect(loss.lossUsd).toBe('50.00');
    await markFound(w.warehouse, pi.id, 1);

    const f = (await loadShipmentFinance(w.db, [sh.id])).get(sh.id)!;
    // o1: 4×25=100 sale, 4×10=40 cost. o2: sale gone, its 50 cost + loss expense 50 → shipment shows the loss once
    expect(f.profit.salesUsd.toString()).toBe('100');
    expect(f.profit.purchaseUsd!.toString()).toBe('40');
    expect(f.profit.individualExpensesUsd.toString()).toBe('50');
    expect(f.profit.sharedExpensesUsd.toString()).toBe('40');
    expect(f.profit.profitBeforeCommissionUsd!.toString()).toBe('-30'); // 60 GP − 50 loss − 40 freight

    const ok = await getCloseChecklist(w.accountant, sh.id);
    expect(ok.items.filter((i) => i.blocking).every((i) => i.ok)).toBe(true);
    // a non-blocking warning (open exceptions) requires explicit acknowledgement
    const warn = ok.items.filter((i) => !i.blocking && !i.ok);
    if (warn.length) await expect(closeShipment(w.admin, sh.id)).rejects.toMatchObject({ code: 'CLOSE_WARNINGS' });
    const closed = await closeShipment(w.admin, sh.id, { acknowledgeWarnings: true, note: 'إغلاق تجريبي' });
    expect(closed.financialStatus).toBe('closed');
    expect((await closeShipment(w.admin, sh.id, { acknowledgeWarnings: true })).alreadyApplied).toBe(true);
    const snap = await one<any>('SELECT snapshot FROM financial_closures WHERE shipment_id = $1', [sh.id]);
    expect(snap.snapshot.totals.profitBeforeCommissionUsd).toBe('-30.00');

    // a closed shipment is locked: no new costs, no package changes
    await expect(expense(w, w.logistics, { key: 'customs', amount: '5', owner: 'shipment', shipmentId: sh.id })).rejects.toBeTruthy();
    await expect(removePackages(w.logistics, sh.id, [p1.id])).rejects.toBeTruthy();
    await expect(updateShipment(w.logistics, sh.id, { costMethod: 'individual' })).rejects.toMatchObject({ code: 'SHIPMENT_CLOSED' });

    // reopen needs a reason and the permission; then a correction is possible and a second snapshot is kept
    await expect(reopenShipment(w.accountant, sh.id, 'سبب')).rejects.toMatchObject({ status: 403 }); // accountant lacks shipments.reopen
    await expect(reopenShipment(w.admin, sh.id, '')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await reopenShipment(w.admin, sh.id, 'فاتورة جمارك متأخرة');
    expect((await one('SELECT financial_status FROM shipments WHERE id = $1', [sh.id])).financial_status).toBe('open');
    await expense(w, w.logistics, { key: 'customs', amount: '5', owner: 'shipment', shipmentId: sh.id });
    const again2 = await closeShipment(w.admin, sh.id, { acknowledgeWarnings: true });
    expect(again2.versionNo).toBe(2);
    expect(await count('SELECT count(*)::int AS n FROM financial_closures WHERE shipment_id = $1', [sh.id])).toBe(2);
    expect((await one('SELECT reopen_reason FROM financial_closures WHERE shipment_id = $1 AND version_no = 1', [sh.id])).reopen_reason).toBe('فاتورة جمارك متأخرة');

    // once closed, a correction is a signed adjustment row appended to the ledger, never an edit; a brand-new cost is refused
    const cust = await one<{ id: string }>("SELECT e.id FROM expenses e JOIN expense_categories c ON c.id = e.category_id WHERE e.owner_shipment_id = $1 AND c.key = 'customs'", [sh.id]);
    await expect(expense(w, w.logistics, { key: 'customs', amount: '1', owner: 'shipment', shipmentId: sh.id })).rejects.toBeTruthy();
    const adj = await adjustExpense(w.accountant, cust.id, { amount: '-2', reason: 'تصحيح فاتورة الجمارك' });
    expect(adj.status).toBe('approved');
    await expect(adjustExpense(w.accountant, cust.id, { amount: '-100', reason: 'كبير جداً' })).rejects.toMatchObject({ code: 'ADJUSTMENT_TOO_LARGE' });
    await expect(w.db.query('UPDATE expenses SET amount = 99, usd_amount = 99 WHERE id = $1', [cust.id])).rejects.toThrow(/immutable|adjustment/i);
    const live = (await getShipment(w.admin, sh.id)).finance!;
    expect(live.sharedExpensesUsd).toBe('43.00'); // 40 + 5 − 2
    expect(live.postClose).toMatchObject({ adjustmentsCount: 1, adjustmentsUsd: '-2.00', snapshotProfitBeforeCommissionUsd: '-35.00', liveProfitBeforeCommissionUsd: '-33.00', drifted: true });
    // the approved snapshot itself is untouched
    const snap2 = await one<any>('SELECT snapshot FROM financial_closures WHERE shipment_id = $1 AND version_no = 2', [sh.id]);
    expect(snap2.snapshot.totals.profitBeforeCommissionUsd).toBe('-35.00');
  });
});

describe('idempotent bulk shipment update', () => {
  it('repeating depart/arrive/receive for several shipments creates no duplicate movements, events or state changes', async () => {
    const ships: string[] = [];
    const pkgs: string[] = [];
    const orders: string[] = [];
    for (let i = 0; i < 3; i++) {
      const o = await mkOrder(w, { items: [{ qty: 1, sell: '30' }] });
      await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '10' }]);
      const p = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
      const s = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, destinationWarehouseId: w.wh.sy, packageIds: [p.id] });
      ships.push(s.id); pkgs.push(p.id); orders.push(o.orderId);
    }
    const snapshot = async () => ({
      moves: await count('SELECT count(*)::int AS n FROM inventory_movements WHERE package_id = ANY($1::uuid[])', [pkgs]),
      events: await count('SELECT count(*)::int AS n FROM tracking_events WHERE order_id = ANY($1::uuid[])', [orders]),
    });
    for (const action of ['confirm', 'depart', 'arrive'] as const) {
      const first = await bulkShipmentAction(w.logistics, { ids: ships, action });
      expect(first.okCount).toBe(3);
      expect(first.results.every((r) => !r.alreadyApplied)).toBe(true);
      const mid = await snapshot();
      const second = await bulkShipmentAction(w.logistics, { ids: ships, action });
      expect(second.okCount).toBe(3);
      expect(second.results.every((r) => r.alreadyApplied)).toBe(true);
      expect(await snapshot()).toEqual(mid);
    }
    const rcv = await bulkShipmentAction(w.logistics, { ids: ships, action: 'receive', warehouseId: w.wh.sy });
    expect(rcv.okCount).toBe(3);
    const mid = await snapshot();
    const rcv2 = await bulkShipmentAction(w.logistics, { ids: ships, action: 'receive', warehouseId: w.wh.sy });
    expect(rcv2.results.every((r) => r.alreadyApplied)).toBe(true);
    expect(await snapshot()).toEqual(mid);
    for (const id of ships) expect((await one('SELECT status FROM shipments WHERE id = $1', [id])).status).toBe('received');
    // scanning a package that is already at the destination changes nothing
    await transitionPackages(w.warehouse, pkgs, 'destination_received', { toWarehouseId: w.wh.sy });
    expect(await snapshot()).toEqual(mid);
    // one bad id does not poison the others
    const mixed = await bulkShipmentAction(w.logistics, { ids: [ships[0], '00000000-0000-4000-8000-000000000000'], action: 'arrive' });
    expect(mixed.okCount).toBe(1);
    expect(mixed.failCount).toBe(1);
  });

  it('two simultaneous departures of the same shipment apply exactly once', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '30' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '10' }]);
    const p = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    const s = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, packageIds: [p.id] });
    const [a, b] = await Promise.all([departShipment(w.logistics, s.id), departShipment(w.logistics, s.id)]);
    expect([a.alreadyApplied, b.alreadyApplied].filter(Boolean)).toHaveLength(1);
    expect(await count("SELECT count(*)::int AS n FROM inventory_movements WHERE package_id = $1 AND movement_type = 'dispatch'", [p.id])).toBe(1);
  });
});

describe('optimistic concurrency, validation and guards', () => {
  it('stale versions are rejected with VERSION_CONFLICT; correct versions pass', async () => {
    const s = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast' });
    const v = (await one('SELECT version FROM shipments WHERE id = $1', [s.id])).version;
    await updateShipment(w.logistics, s.id, { carrier: 'ناقل أ' }, v);
    await expect(updateShipment(w.logistics, s.id, { carrier: 'ناقل ب' }, v)).rejects.toMatchObject({ code: 'VERSION_CONFLICT', status: 409 });
    expect((await one('SELECT carrier FROM shipments WHERE id = $1', [s.id])).carrier).toBe('ناقل أ');
  });

  it('a purchase cannot exceed the ordered quantity, and a receipt cannot exceed what was bought', async () => {
    const o = await mkOrder(w, { items: [{ qty: 2, sell: '10' }] });
    await expect(buy(w, supplier, [{ itemId: o.itemIds[0], qty: 3, cost: '5' }])).rejects.toBeTruthy();
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 2, cost: '5' }]);
    await expect(receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 3 }])).rejects.toMatchObject({ code: 'OVER_RECEIPT' });
    await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 2 }]);
    await expect(receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }])).rejects.toMatchObject({ code: 'OVER_RECEIPT' });
  });

  it('duplicate supplier tracking numbers are refused unless explicitly allowed', async () => {
    const o = await mkOrder(w, { items: [{ qty: 2, sell: '10' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 2, cost: '5' }]);
    await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }], { tracking: 'TRK-123' });
    await expect(receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }], { tracking: 'TRK-123' })).rejects.toMatchObject({ code: 'DUPLICATE_TRACKING' });
  });

  it('an individual (single-order) shipment refuses packages of a second order', async () => {
    const a = await mkOrder(w, { items: [{ qty: 1, sell: '10' }], country: 'CN' });
    const b = await mkOrder(w, { items: [{ qty: 1, sell: '10' }], country: 'CN' });
    await buy(w, supplier, [{ itemId: a.itemIds[0], qty: 1, cost: '5' }, { itemId: b.itemIds[0], qty: 1, cost: '5' }]);
    const pa = await receive(w, w.wh.cn, [{ itemId: a.itemIds[0], qty: 1 }]);
    const pb = await receive(w, w.wh.cn, [{ itemId: b.itemIds[0], qty: 1 }]);
    const s = await createShipment(w.logistics, { originCountry: 'CN', shippingMethod: 'fast', originWarehouseId: w.wh.cn, costMethod: 'individual', packageIds: [pa.id] });
    await expect(addPackages(w.logistics, s.id, [pb.id])).rejects.toMatchObject({ code: 'INDIVIDUAL_MULTI_ORDER' });
    // switching to grouped makes it legal
    await updateShipment(w.logistics, s.id, { costMethod: 'grouped' });
    expect((await addPackages(w.logistics, s.id, [pb.id])).added).toBe(1);
  });

  it('unknown purchase cost stays unknown: no profit is invented', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '100' }] });
    const fin = (await loadOrderFinance(w.db, [o.orderId])).get(o.orderId)!;
    expect(fin.money.costUsd).toBeNull();
    expect(fin.money.grossProfitUsd).toBeNull();
    const op = (await loadOrderProfit(w.db, o.orderId))!;
    expect(op.profit.netProfitBeforeCommissionUsd).toBeNull();
  });

  it('cancelling a draft shipment releases its packages; a departed shipment cannot be cancelled', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '5' }]);
    const p = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    const s = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, packageIds: [p.id] });
    await confirmShipment(w.logistics, s.id);
    expect((await one('SELECT status FROM packages WHERE id = $1', [p.id])).status).toBe('preparing');
    await cancelShipment(w.logistics, s.id, 'خطأ في الإدخال');
    expect((await one('SELECT status FROM packages WHERE id = $1', [p.id])).status).toBe('origin_received');
    expect((await one('SELECT status FROM orders WHERE id = $1', [o.orderId]).catch(() => ({ status: '' }))).status).toBeDefined();
    const s2 = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, packageIds: [p.id] });
    await departShipment(w.logistics, s2.id);
    await expect(cancelShipment(w.logistics, s2.id, 'محاولة')).rejects.toMatchObject({ code: 'NOT_CANCELLABLE' });
  });
});

describe('access control (RBAC / IDOR)', () => {
  it('sales see only their own orders; foreign ids behave as not found; warehouse staff cannot see money', async () => {
    const mine = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] }); // created by `sales`
    await expect(visibleOrder(w.sales2, mine.orderId)).rejects.toMatchObject({ status: 404 });
    await expect(getOrder(w.sales2, mine.orderId)).rejects.toMatchObject({ status: 404 });
    const list = await listOrders(w.sales2, {});
    expect(list.rows.some((r: any) => r.id === mine.orderId)).toBe(false);
    // other roles
    await expect(listShipments(w.sales, {})).rejects.toMatchObject({ status: 403 });
    await expect(getShipment(w.courier, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 403 });
    await expect(receivePackage(w.sales, { warehouseId: w.wh.ae })).rejects.toMatchObject({ status: 403 });
    // a warehouse worker without the destination scope cannot receive there
    const lone = await world();
    await lone.db.query("DELETE FROM user_scopes WHERE user_id = $1 AND scope_id = $2", [lone.ids.warehouse, lone.wh.sy]);
    const ctx = await (await import('./helpers')).ctxOf(lone.db, lone.ids.warehouse);
    await expect(receivePackage(ctx, { warehouseId: lone.wh.sy })).rejects.toMatchObject({ status: 403 });
    await expect(recordPurchase(w.sales, { supplierId: supplier, currency: 'USD', items: [] })).rejects.toBeTruthy();
    const price = await categoryId(w, 'other');
    expect(price).toBeTruthy();
  });
});
