import { beforeAll, describe, expect, it } from 'vitest';
import { dayRange, isCalendarDay } from '@/server/dates';
import { listExpenses, recordExpense } from '@/server/finance/expenses';
import { listPayments, recordPayment } from '@/server/finance/payments';
import { listShipments } from '@/server/logistics/shipments';
import { listOrders } from '@/server/orders/service';
import { listPurchases } from '@/server/purchasing/service';
import { runExport } from '@/server/exports';
import { setSetting } from '@/server/settings';
import { world, type World } from './helpers';
import { buy, categoryId, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

/**
 * 20:30 UTC on 29 Nov is 23:30 on 29 Nov in Damascus (+3) but already 00:30 / 04:30 on 30 Nov in Dubai (+4) / Shanghai (+8).
 * A filter that cut the day at UTC midnight would put this instant on the 29th for every company — the reports would disagree with the lists.
 */
const INSTANT = new Date('2026-11-29T20:30:00Z');

let w: World;
let orderRef: string;
let shipmentRef: string;
let purchaseRef: string;

beforeAll(async () => {
  w = await world();
  const supplier = await mkSupplier(w);
  const o = await mkOrder(w, { name: 'عميل التاريخ', items: [{ qty: 1, sell: '100' }], country: 'AE' });
  orderRef = o.ref;
  await w.db.query('UPDATE orders SET created_at = $2 WHERE id = $1', [o.orderId, INSTANT]);
  const pur = await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '60' }]);
  await w.db.query('UPDATE purchases SET purchase_date = $2 WHERE id = $1', [pur.id, INSTANT]);
  purchaseRef = (await w.db.query<{ ref: string }>('SELECT ref FROM purchases WHERE id = $1', [pur.id])).rows[0].ref;
  const pk = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
  const sh = await shipAndReceive(w, { origin: 'AE', packageIds: [pk.id], originWh: w.wh.ae });
  await w.db.query('UPDATE shipments SET created_at = $2 WHERE id = $1', [sh.id, INSTANT]);
  shipmentRef = (await w.db.query<{ ref: string }>('SELECT ref FROM shipments WHERE id = $1', [sh.id])).rows[0].ref;
  await recordPayment(w.accountant, { orderId: o.orderId, kind: 'later', amount: '7', currency: 'USD', paidAt: INSTANT });
  await recordExpense(w.accountant, { categoryId: await categoryId(w, 'rent'), ownerType: 'general', amount: '9', currency: 'USD', expenseDate: INSTANT });
}, 120_000);

const tz = (z: string) => setSetting(w.admin, 'locale.default_timezone', z, 'اختبار');

describe('calendar days', () => {
  it('accepts only real YYYY-MM-DD days', () => {
    for (const ok of ['2026-11-30', '2024-02-29', '1999-01-01']) expect(isCalendarDay(ok), ok).toBe(true);
    for (const bad of ['2026-02-31', '2026-13-01', '2026-1-1', '30/11/2026', '', '2026-11-30T00:00:00Z', '2025-02-29', 'garbage', '2026-00-10']) expect(isCalendarDay(bad), bad).toBe(false);
  });

  it('dayRange returns the company-local day boundaries as instants', async () => {
    await tz('Asia/Damascus');
    let r = await dayRange(w.db, '2026-11-30', '2026-11-30');
    expect(r.lo!.toISOString()).toBe('2026-11-29T21:00:00.000Z');
    expect(r.hi!.toISOString()).toBe('2026-11-30T21:00:00.000Z');
    await tz('Asia/Shanghai');
    r = await dayRange(w.db, '2026-11-30', null);
    expect(r.lo!.toISOString()).toBe('2026-11-29T16:00:00.000Z');
    expect(r.hi).toBeNull();
    expect(await dayRange(w.db, null, null)).toEqual({ lo: null, hi: null });
    await tz('Asia/Damascus');
  });
});

describe('list filters cut days in the company time zone, exactly like the reports', () => {
  type Name = 'orders' | 'payments' | 'expenses' | 'purchases' | 'shipments';
  const lists: Record<Name, (from?: string, to?: string) => Promise<unknown[]>> = {
    orders: async (from, to) => (await listOrders(w.admin, { from, to, pageSize: 200 })).rows.map((r: any) => r.ref),
    payments: async (from, to) => (await listPayments(w.admin, { from, to, kind: 'later', pageSize: 200 })).rows.map((r: any) => r.order_ref),
    expenses: async (from, to) => (await listExpenses(w.admin, { from, to, pageSize: 200 })).rows.map((r: any) => Number(r.amount)),
    purchases: async (from, to) => (await listPurchases(w.admin, { from, to, pageSize: 200 })).rows.map((r: any) => r.ref),
    shipments: async (from, to) => (await listShipments(w.admin, { from, to, pageSize: 200 })).rows.map((r: any) => r.ref),
  };
  const names = Object.keys(lists) as Name[];
  const found = async (name: Name, from?: string, to?: string) => {
    const key = { orders: orderRef, payments: orderRef, expenses: 9, purchases: purchaseRef, shipments: shipmentRef }[name];
    return (await lists[name](from, to)).includes(key);
  };

  it('Damascus (UTC+3): the instant is on 29 Nov', async () => {
    await tz('Asia/Damascus');
    for (const name of names) {
      expect(await found(name, '2026-11-29', '2026-11-29'), `${name} on 29`).toBe(true);
      expect(await found(name, '2026-11-30', '2026-11-30'), `${name} on 30`).toBe(false);
      expect(await found(name, undefined, '2026-11-28'), `${name} up to 28`).toBe(false);
      expect(await found(name, '2026-11-30'), `${name} from 30`).toBe(false);
      expect(await found(name, '2026-11-29'), `${name} from 29`).toBe(true);
    }
  });

  it('Dubai (UTC+4) and Shanghai (UTC+8): the same instant is on 30 Nov', async () => {
    for (const z of ['Asia/Dubai', 'Asia/Shanghai']) {
      await tz(z);
      for (const name of names) {
        expect(await found(name, '2026-11-30', '2026-11-30'), `${z} ${name} on 30`).toBe(true);
        expect(await found(name, '2026-11-29', '2026-11-29'), `${z} ${name} on 29`).toBe(false);
        expect(await found(name, undefined, '2026-11-29'), `${z} ${name} up to 29`).toBe(false);
        expect(await found(name, '2026-11-30'), `${z} ${name} from 30`).toBe(true);
      }
    }
    await tz('Asia/Damascus');
  });

  it('the same day filter drives the exports', async () => {
    await tz('Asia/Dubai');
    const inDay = await runExport(w.admin, 'orders', 'csv', { from: '2026-11-30', to: '2026-11-30' });
    const outDay = await runExport(w.admin, 'orders', 'csv', { from: '2026-11-29', to: '2026-11-29' });
    expect(inDay.rows).toBe(1);
    expect(outDay.rows).toBe(0);
    await tz('Asia/Damascus');
  });

  it('a malformed or impossible day is a 400, never a database error or a silent roll-over', async () => {
    for (const bad of ['2026-02-31', 'garbage', '2026-1-1', '30/11/2026']) {
      await expect(listOrders(w.admin, { from: bad }), bad).rejects.toMatchObject({ code: 'INVALID_DATE', status: 400 });
      await expect(listPayments(w.admin, { to: bad }), bad).rejects.toMatchObject({ code: 'INVALID_DATE', status: 400 });
      await expect(listExpenses(w.admin, { from: bad }), bad).rejects.toMatchObject({ code: 'INVALID_DATE', status: 400 });
      await expect(listShipments(w.admin, { to: bad }), bad).rejects.toMatchObject({ code: 'INVALID_DATE', status: 400 });
      await expect(listPurchases(w.admin, { from: bad }), bad).rejects.toMatchObject({ code: 'INVALID_DATE', status: 400 });
    }
  });
});
