import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveBox } from '@/server/finance/cashbox';
import { setFxRate } from '@/server/finance/fx';
import { confirmBoxPayment, listBoxPayments } from '@/server/finance/box-payments';
import { processTrackingEvents } from '@/server/ops/notifications';
import { getOrder } from '@/server/orders/service';
import { setSetting } from '@/server/settings';
import { clients, ok, type Client } from './api-helpers';
import { world, type World } from './helpers';

/** The deposit a customer already paid is entered with the order itself, receipt included. */
let w: World;
let c: Record<string, Client>;
let box: string;
let dir: string;
let n = 0;
const was = process.env.STORAGE_DIR;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const order = (extra: Record<string, unknown> = {}) => ({
  newCustomer: { fullName: `عميل ${++n}`, phone: `09441100${String(10 + n)}` }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD',
  items: [{ name: 'ساعة', qty: 1, sellUnitPrice: '90', sitePrice: '60' }], submit: true, ...extra,
});
const count = async (t: 'orders' | 'payments' | 'customers') => (await w.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
const pays = async (orderId: string) => (await w.db.query<any>('SELECT * FROM payments WHERE order_id = $1', [orderId])).rows;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-intake-'));
  process.env.STORAGE_DIR = dir;
  w = await world();
  c = await clients(w, ['sales', 'accountant', 'courier']);
  await setFxRate(w.admin, { currency: 'AED', rate: '3.6725' });
  box = (await saveBox(w.accountant, { name: 'صندوق الشام', holderId: w.ids.courier })).id;
}, 120_000);
afterAll(() => {
  if (was === undefined) delete process.env.STORAGE_DIR;
  else process.env.STORAGE_DIR = was;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('an order with the deposit already paid', () => {
  it('saves both, attaches the receipt and asks the holder of the box', async () => {
    const receipt = ok(await c.sales.upload('/attachments', { name: 'transfer.png', data: PNG, type: 'image/png' }, { kind: 'receipt' }), 201).id;
    const r = ok(await c.sales.post('/orders', order({ deposit: { amount: '40', currency: 'USD', method: 'cash', reference: 'HW-1', cashBoxId: box, receiptAttachmentId: receipt } })), 201);
    expect(r.payment).toMatchObject({ status: 'pending' });
    expect(r.trackingToken).toBeTruthy();
    expect(await pays(r.id)).toMatchObject([{ id: r.payment.id, kind: 'deposit', method: 'cash', reference: 'HW-1', receipt_attachment_id: receipt, confirm_box_id: box, cash_box_id: null }]);
    // no deposit was named on the order: what was paid is what was agreed
    const before = await getOrder(w.admin, r.id);
    expect(before.order.depositRequired).toMatch(/^40(\.0+)?$/);
    expect(before.finance).toMatchObject({ paid: '0.00', paidPending: '40.00', depositSatisfied: false });
    expect(await listBoxPayments(w.courier)).toMatchObject([{ id: r.payment.id, amount: '40.00', canConfirm: true }]);
    await confirmBoxPayment(w.courier, r.payment.id);
    expect((await getOrder(w.admin, r.id)).finance).toMatchObject({ paid: '40.00', depositSatisfied: true });
    // later payments are still added from the order itself
    ok(await c.sales.post('/payments', { orderId: r.id, kind: 'later', amount: '10', currency: 'USD', method: 'cash', cashBoxId: box }), 201);
    expect(await pays(r.id)).toHaveLength(2);
  });

  it('keeps a deposit that was named, and converts one paid in another currency', async () => {
    const a = ok(await c.sales.post('/orders', order({ depositRequired: '50', deposit: { amount: '20', currency: 'USD', cashBoxId: box } })), 201);
    expect(Number((await getOrder(w.admin, a.id)).order.depositRequired)).toBe(50);
    const b = ok(await c.sales.post('/orders', order({ deposit: { amount: '73.45', currency: 'AED', cashBoxId: box } })), 201);
    expect(Number((await getOrder(w.admin, b.id)).order.depositRequired)).toBe(20);
  });

  it('a repeated send returns the same order: no second order, no second payment', async () => {
    const body = order({ deposit: { amount: '30', currency: 'USD', cashBoxId: box } });
    const key = { 'idempotency-key': 'order-intake-0001' };
    const [o, p] = [await count('orders'), await count('payments')];
    const res = await Promise.all([c.sales.post('/orders', body, key), c.sales.post('/orders', body, key)]);
    const again = await c.sales.post('/orders', body, key);
    expect(new Set([...res, again].map((r) => ok(r, 201).id)).size).toBe(1);
    expect([await count('orders'), await count('payments')]).toEqual([o + 1, p + 1]);
    const kept = (await w.db.query<any>("SELECT response FROM idempotency_keys WHERE key = 'order-intake-0001'")).rows[0].response;
    expect(JSON.stringify(kept)).not.toContain(again.data.trackingToken); // the customer's secret link is not stored
  });

  it('saves nothing at all when the deposit is refused', async () => {
    const before = [await count('orders'), await count('customers'), await count('payments')];
    for (const deposit of [{ amount: '0', currency: 'USD' }, { amount: '10', currency: 'XXX' }, { amount: '10', currency: 'USD', method: 'barter' }, { amount: '10', currency: 'USD', cashBoxId: w.ids.sales }])
      expect((await c.sales.post('/orders', order({ deposit }))).status).toBeGreaterThanOrEqual(400);
    const draft = await c.sales.post('/orders', order({ submit: false, deposit: { amount: '10', currency: 'USD', cashBoxId: box } }));
    expect(draft.json.error!.code).toBe('DEPOSIT_NEEDS_SUBMIT');
    expect([await count('orders'), await count('customers'), await count('payments')]).toEqual(before);
  });

  it('does not prepare a message asking for a deposit that was just recorded', async () => {
    await setSetting(w.admin, 'notifications.events', ['awaiting_deposit']);
    const paid = ok(await c.sales.post('/orders', order({ deposit: { amount: '30', currency: 'USD', cashBoxId: box } })), 201).id;
    const unpaid = ok(await c.sales.post('/orders', order()), 201).id;
    await processTrackingEvents(w.db);
    const asked = (await w.db.query<{ order_id: string }>("SELECT order_id FROM notifications WHERE template_key = 'deposit_request'")).rows.map((r) => r.order_id);
    expect(asked).toContain(unpaid);
    expect(asked).not.toContain(paid);
  });

  it('works as before without a deposit', async () => {
    const r = ok(await c.sales.post('/orders', order()), 201);
    expect(r.payment).toBeNull();
    expect(Number((await getOrder(w.admin, r.id)).order.depositRequired)).toBe(30); // the suggested third
    expect(ok(await c.sales.post('/orders', order({ submit: false })), 201).payment).toBeNull();
  });
});
