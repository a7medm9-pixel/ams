import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '@/server/ctx';
import { boxBalances, closeBox, saveBox } from '@/server/finance/cashbox';
import { confirmBoxPayment } from '@/server/finance/box-payments';
import { recordPayment } from '@/server/finance/payments';
import { cancelDelivery, createDelivery } from '@/server/logistics/deliveries';
import { createShipment, confirmShipment, departShipment, getShipment } from '@/server/logistics/shipments';
import { runTaskRules } from '@/server/ops/tasks';
import { deleteOrder, previewOrderDelete, type DeletePreview } from '@/server/orders/remove';
import { createOrder, getOrder, listOrders } from '@/server/orders/service';
import { getPurchase, paySupplier, supplierBalances } from '@/server/purchasing/service';
import { cashFlowReport, companyPnlReport } from '@/server/reports';
import { buy, deliverFully, expense, mkOrder, mkSupplier, receive } from './flow-helpers';
import { world, type World } from './helpers';

/** Every table with its number of rows, except what is meant to stay (the log) or is technical. */
async function snapshot(w: World) {
  const skip = ['audit_logs', 'attachments', 'idempotency_keys', 'counters', 'schema_migrations', '_migrations', 'rate_limits', 'sessions', 'login_events', 'settings'];
  const tables = (await w.db.query<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1")).rows.map((r) => r.t);
  const out: Record<string, number> = {};
  for (const t of tables) if (!skip.includes(t)) out[t] = (await w.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
  return out;
}
const remove = async (ctx: Ctx, id: string, over: Partial<{ confirmRef: string; token: string; withCustomer: boolean }> = {}) => {
  const p = await previewOrderDelete(ctx, id);
  return deleteOrder(ctx, id, { reason: 'طلب تجريبي', confirmRef: p.ref, token: p.token, ...over });
};
const has = (p: DeletePreview, key: string) => p.deleted.find((g) => g.key === key);

describe('deleting an order for good', () => {
  let w: World;
  let supplier: string;
  let box: string;
  const bal = async () => (await boxBalances(w.db, box)).find((b) => b.currency === 'USD')?.balance ?? '0.00';
  beforeAll(async () => {
    w = await world();
    supplier = await mkSupplier(w);
    box = (await saveBox(w.accountant, { name: 'صندوق الشام', holderId: w.ids.courier, opening: [{ currency: 'USD', amount: '100' }] })).id;
  }, 120_000);

  /** two trial orders in ONE shipment at the customs, with a deposit in the box, a supplier payment, shipping and customs */
  const trial = async () => {
    const mk = async (name: string, sell: string) => {
      const o = await mkOrder(w, { name, items: [{ name: 'حذاء', qty: 2, sell, site: '60' }] });
      const pay = await recordPayment(w.sales, { orderId: o.orderId, kind: 'later', amount: '30', currency: 'USD', cashBoxId: box });
      await confirmBoxPayment(w.courier, pay.id);
      const pur = await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 2, cost: '45' }]);
      await paySupplier(w.accountant, { supplierId: supplier, purchaseId: pur.id, amount: '90', currency: 'USD' });
      const pkg = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 2 }]);
      return { ...o, purchaseId: pur.id, packageId: pkg.id };
    };
    const a = await mk('زبون تجربة أول', '100');
    const b = await mk('زبون تجربة ثاني', '120');
    const sh = await createShipment(w.logistics, { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, destinationWarehouseId: w.wh.sy, packageIds: [a.packageId, b.packageId] });
    await confirmShipment(w.logistics, sh.id);
    await departShipment(w.logistics, sh.id);
    await expense(w, w.accountant, { key: 'customs', amount: '40', owner: 'shipment', shipmentId: sh.id });
    await expense(w, w.accountant, { key: 'intl_shipping', amount: '25', owner: 'shipment', shipmentId: sh.id });
    await runTaskRules(w.db);
    return { a, b, shipmentId: sh.id };
  };

  it('two trial orders in one shipment: after both are deleted the system is as it was before them', async () => {
    const before = await snapshot(w);
    const pnl = await companyPnlReport(w.admin, {});
    const flow = (await cashFlowReport(w.admin, {})).totals;
    const t = await trial();
    expect(await bal()).toBe('160.00');

    // the first: the shipment is shared, so it stays with its expenses
    const during = await snapshot(w);
    const p = await previewOrderDelete(w.admin, t.a.orderId);
    expect(p).toMatchObject({ ref: t.a.ref, blockers: [], customer: { deletable: true }, kept: [{ kind: 'shipment' }], boxes: [{ name: 'صندوق الشام', lines: [{ currency: 'USD', before: '160.00', after: '130.00' }], countedIn: null }] });
    expect(has(p, 'payments')).toMatchObject({ count: 1, totals: [{ currency: 'USD', amount: '30.00' }] });
    expect(has(p, 'supplier_payments')).toMatchObject({ count: 1, totals: [{ currency: 'USD', amount: '90.00' }] });
    expect(has(p, 'purchases')?.count).toBe(1);
    expect(has(p, 'packages')?.count).toBe(1);
    expect(has(p, 'shipments')).toBeUndefined();
    expect(has(p, 'expenses')).toBeUndefined();
    expect(await snapshot(w)).toEqual(during); // a preview changes nothing
    expect(await bal()).toBe('160.00');

    expect(await remove(w.admin, t.a.orderId, { withCustomer: true })).toMatchObject({ ref: t.a.ref, customerDeleted: true, backup: null });
    await expect(getOrder(w.admin, t.a.orderId)).rejects.toMatchObject({ status: 404 });
    expect((await getShipment(w.admin, t.shipmentId)).shipment).toMatchObject({ status: 'departed' });
    expect((await getOrder(w.admin, t.b.orderId)).order.ref).toBe(t.b.ref);

    // the second: now nothing else is in the shipment, so it goes too, with the customs and the shipping
    const q = await previewOrderDelete(w.admin, t.b.orderId);
    expect(q.kept).toEqual([]);
    expect(has(q, 'shipments')?.count).toBe(1);
    expect(has(q, 'expenses')).toMatchObject({ count: 2, totals: [{ currency: 'USD', amount: '65.00' }] });
    await remove(w.admin, t.b.orderId, { withCustomer: true });

    expect(await snapshot(w)).toEqual(before);
    expect(await bal()).toBe('100.00');
    const { period: _p1, ...pnlNow } = (await companyPnlReport(w.admin, {})) as any;
    const { period: _p2, ...pnlWas } = pnl as any;
    expect(pnlNow).toEqual(pnlWas);
    expect((await cashFlowReport(w.admin, {})).totals).toEqual(flow);
    expect((await supplierBalances(w.accountant)).map((b: any) => Number(b.balance_usd))).toEqual([0]);

    // who, when, why — and every deleted money row — stay in the log
    const log = (await w.db.query<any>("SELECT actor_id, reason, before FROM audit_logs WHERE action = 'order.delete' ORDER BY id")).rows;
    expect(log.map((l) => [l.actor_id, l.reason, l.before.ref])).toEqual([[w.ids.admin, 'طلب تجريبي', t.a.ref], [w.ids.admin, 'طلب تجريبي', t.b.ref]]);
    expect((await w.db.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE entity_type = 'payments' AND action = 'delete' AND before->>'order_id' = ANY($1::text[])", [[t.a.orderId, t.b.orderId]])).rows[0].n).toBe(2);
  });

  it('the first real order takes the number of the first deleted one', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '10', site: '5' }] });
    expect(o.ref).toMatch(/^ORD-\d{4}-00001$/);
    const gap = await mkOrder(w, { items: [{ qty: 1, sell: '10', site: '5' }] });
    await remove(w.admin, o.orderId); // not the last one: its number is not used again
    expect((await mkOrder(w, { items: [{ qty: 1, sell: '10', site: '5' }] })).ref).toMatch(/-00003$/);
    expect((await getOrder(w.admin, gap.orderId)).order.ref).toMatch(/-00002$/);
  });

  it('asks for the permission, the order number and the list that was read', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '20' }] });
    for (const u of [w.sales, w.accountant, w.logistics]) {
      await expect(previewOrderDelete(u, o.orderId)).rejects.toMatchObject({ status: 403 });
      await expect(deleteOrder(u, o.orderId, { reason: 'x x x', confirmRef: o.ref, token: '' })).rejects.toMatchObject({ status: 403 });
    }
    await expect(remove(w.admin, o.orderId, { confirmRef: 'ORD-1' })).rejects.toMatchObject({ code: 'CONFIRM_REF' });
    const p = await previewOrderDelete(w.admin, o.orderId);
    await recordPayment(w.sales, { orderId: o.orderId, kind: 'later', amount: '5', currency: 'USD' });
    await expect(remove(w.admin, o.orderId, { token: p.token })).rejects.toMatchObject({ code: 'DELETE_LIST_CHANGED' });
    expect((await listOrders(w.admin, { q: o.ref })).rows).toHaveLength(1);
    await remove(w.admin, o.orderId);
    expect((await listOrders(w.admin, { q: o.ref })).rows).toHaveLength(0);
    // the customer was not asked to be deleted
    expect((await w.db.query('SELECT 1 FROM customers WHERE id = $1', [o.customerId])).rowCount).toBe(1);
  });

  it('a draft can be deleted, and a customer with other orders stays', async () => {
    const first = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '20' }] });
    const draft = await createOrder(w.sales, { customerId: first.customerId, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '0', items: [{ name: 'x', qty: 1, sellUnitPrice: '9', sitePrice: '5' }] } as any);
    expect((await previewOrderDelete(w.admin, draft.id)).customer.deletable).toBe(false);
    expect(await remove(w.admin, draft.id, { withCustomer: true })).toMatchObject({ customerDeleted: false });
    expect((await getOrder(w.admin, first.orderId)).order.id).toBe(first.orderId);
  });

  it('a purchase and a carton shared with another order keep the other order’s part', async () => {
    const a = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '20' }] });
    const b = await mkOrder(w, { items: [{ qty: 1, sell: '70', site: '20' }] });
    const pur = await buy(w, supplier, [{ itemId: a.itemIds[0], qty: 1, cost: '10' }, { itemId: b.itemIds[0], qty: 1, cost: '12' }]);
    const pkg = await receive(w, w.wh.ae, [{ itemId: b.itemIds[0], qty: 1 }]);
    const p = await previewOrderDelete(w.admin, a.orderId);
    expect(p.kept.map((k) => k.kind)).toEqual(['purchase']);
    await remove(w.admin, a.orderId);
    const left = await getPurchase(w.admin, pur.id);
    expect(left.items).toHaveLength(1);
    expect(left.purchase.status).toBe('received'); // only the order that was deleted was still awaited
    expect((await w.db.query('SELECT 1 FROM packages WHERE id = $1', [pkg.id])).rowCount).toBe(1);
  });

  it('a delivered order with a settled collection goes too, and says which count of the box included it', async () => {
    const start = Number(await bal());
    const d = await deliverFully(w, { sell: '80', cost: '30', supplierId: supplier, collect: '80' });
    expect(Number(await bal())).toBe(start + 80);
    const closed = await closeBox(w.courier, box, { counted: [{ currency: 'USD', amount: start + 80 }] });
    const p = await previewOrderDelete(w.admin, d.orderId);
    expect(p.boxes).toMatchObject([{ countedIn: closed.ref }]);
    expect(has(p, 'deliveries')?.count).toBe(1);
    await remove(w.admin, d.orderId);
    expect(Number(await bal())).toBe(start);
    expect((await w.db.query('SELECT 1 FROM cash_closings')).rowCount).toBe(1); // a closing is permanent
  });

  it('an unfinished delivery shared with another order must be cancelled first', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '20' }] });
    const other = await deliverable(o.customerId);
    const mine = await deliverable(o.customerId, o);
    const dl = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [mine, other] });
    const p = await previewOrderDelete(w.admin, o.orderId);
    expect(p.blockers).toHaveLength(1);
    expect(p.deleted).toEqual([]);
    await expect(remove(w.admin, o.orderId)).rejects.toMatchObject({ code: 'ORDER_NOT_DELETABLE' });
    await cancelDelivery(w.logistics, dl.id, 'إعادة ترتيب');
    await remove(w.admin, o.orderId);
    await expect(getOrder(w.admin, o.orderId)).rejects.toMatchObject({ status: 404 });
  });
  /** an order line of this customer that is ready to be delivered in Damascus */
  async function deliverable(customerId: string, made?: { itemIds: string[] }) {
    const o = made ?? (await mkOrder(w, { items: [{ qty: 1, sell: '20', site: '5' }] }));
    if (!made) await w.db.query('UPDATE orders SET customer_id = $2 WHERE id = (SELECT order_id FROM order_items WHERE id = $1)', [o.itemIds[0], customerId]);
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '5' }]);
    const pkg = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    const { shipAndReceive } = await import('./flow-helpers');
    await shipAndReceive(w, { origin: 'AE', packageIds: [pkg.id], originWh: w.wh.ae });
    return { packageId: pkg.id, orderItemId: o.itemIds[0], qty: 1 };
  }

  it('outside this operation the ledgers still refuse every deletion, and the log refuses it always', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '20' }], deposit: '10' });
    for (const t of ['payments', 'tracking_events']) await expect(w.db.query(`DELETE FROM ${t} WHERE order_id = $1`, [o.orderId])).rejects.toThrow(/append-only/);
    await expect(w.db.query("UPDATE payments SET amount = 1 WHERE order_id = $1", [o.orderId])).rejects.toThrow(/immutable/);
    await expect(w.db.tx(async (tx) => {
      await tx.query("SELECT set_config('ams.order_delete', 'on', true)");
      await tx.query('DELETE FROM audit_logs');
    })).rejects.toThrow(/append-only/);
    await expect(w.db.tx(async (tx) => {
      await tx.query("SELECT set_config('ams.order_delete', 'on', true)");
      await tx.query('UPDATE payments SET amount = 1 WHERE order_id = $1', [o.orderId]);
    })).rejects.toThrow(/immutable/);
  });

  it('makes a backup first, and deletes nothing when the backup fails', async () => {
    if (w.db.driver === 'pg') return; // needs pg_dump and a scratch server: the job itself is covered in backup.test.ts
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-odel-'));
    const old = { ...process.env };
    try {
      const o = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '20' }] });
      process.env.BACKUP_ENCRYPTION_KEY = 'a-long-test-passphrase-0123456789';
      await fsp.writeFile(path.join(tmp, 'file'), '');
      process.env.BACKUP_DIR = path.join(tmp, 'file', 'x'); // cannot be created
      await expect(remove(w.admin, o.orderId)).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
      expect((await getOrder(w.admin, o.orderId)).order.id).toBe(o.orderId);
      process.env.BACKUP_DIR = path.join(tmp, 'bk');
      const r = await remove(w.admin, o.orderId);
      expect(r.backup).toMatch(/\.amsbak$/);
      expect(await fsp.readdir(path.join(tmp, 'bk'))).toContain(r.backup);
    } finally {
      process.env = old;
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
