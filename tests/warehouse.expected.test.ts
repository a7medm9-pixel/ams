import { beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './helpers';
import { Client, clients, ok } from './api-helpers';

/**
 * The origin warehouse must know WHAT is about to arrive for WHICH order without ever seeing a cost or a customer.
 * GET /packages/expected is that cost-free, customer-free view.
 */
let w: World;
let c: Record<string, Client>;
const S: Record<string, any> = {};

beforeAll(async () => {
  w = await world();
  c = await clients(w);
  const o = ok(
    await c.sales.post('/orders', {
      newCustomer: { fullName: 'عميل سري الاسم', phone: '0944 777 123' }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '10',
      items: [{ name: 'حقيبة جلد', qty: 3, sellUnitPrice: '90', sitePrice: '50' }, { name: 'محفظة', qty: 1, sellUnitPrice: '40', sitePrice: '22' }], submit: true,
    }),
    201,
  );
  S.orderId = o.id;
  S.ref = o.ref;
  const d = ok(await c.admin.get(`/orders/${o.id}`));
  S.items = d.items;
  const pay = ok(await c.sales.post('/payments', { orderId: o.id, kind: 'deposit', amount: '10', currency: 'USD', method: 'cash' }, { 'idempotency-key': 'exp-dep-0001' }), 201);
  ok(await c.accountant.post(`/payments/${pay.id}/approve`));
  ok(await c.sales.post(`/orders/${o.id}/confirm`));
  const sup = ok(await c.admin.post('/suppliers', { name: 'مورد الاختبار', platform: 'other', country: 'AE' }), 201);
  const buy = ok(
    await c.purchasing.post(
      '/purchases',
      { supplierId: sup.id, currency: 'USD', supplierTrackingRef: 'TRK-EXPECT-1', items: S.items.map((i: any) => ({ orderItemId: i.id, qty: i.qty, unitCost: '12.34' })) },
      { 'idempotency-key': 'exp-buy-0001' },
    ),
    201,
  );
  S.purchaseId = buy.id;
}, 120_000);

describe('GET /packages/expected', () => {
  it('lists the outstanding lines of ordered purchases with the order reference — and nothing financial or personal', async () => {
    const r = ok(await c.warehouse.get('/packages/expected'));
    expect(r).toHaveLength(1);
    expect(r[0].purchaseId).toBe(S.purchaseId);
    expect(r[0].supplierTrackingRef).toBe('TRK-EXPECT-1');
    expect(r[0].items.map((i: any) => [i.orderRef, i.name, i.remaining]).sort()).toEqual([[S.ref, 'حقيبة جلد', 3], [S.ref, 'محفظة', 1]].sort());
    const text = JSON.stringify(r).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'); // random ids may contain any digit pair
    for (const secret of ['12.34', 'unit_cost', 'unitCost', 'عميل سري الاسم', '0944', '+963', '90', 'sell']) expect(text, `leaked "${secret}"`).not.toContain(secret);
  });

  it('searches by supplier tracking number, order reference and item name', async () => {
    expect(ok(await c.warehouse.get('/packages/expected', { q: 'TRK-EXPECT' }))).toHaveLength(1);
    expect(ok(await c.warehouse.get('/packages/expected', { q: S.ref }))).toHaveLength(1);
    expect(ok(await c.warehouse.get('/packages/expected', { q: 'محفظة' }))).toHaveLength(1);
    expect(ok(await c.warehouse.get('/packages/expected', { q: 'no-such-thing-xyz' }))).toHaveLength(0);
  });

  it('only people who receive goods can call it', async () => {
    expect((await c.sales.get('/packages/expected')).status).toBe(403);
    expect((await c.purchasing.get('/packages/expected')).status).toBe(403);
    expect((await c.courier.get('/packages/expected')).status).toBe(403);
  });

  it('shrinks as the warehouse receives units, and disappears once everything has arrived', async () => {
    const [bag, wallet] = [S.items.find((i: any) => i.name === 'حقيبة جلد'), S.items.find((i: any) => i.name === 'محفظة')];
    ok(await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, purchaseId: S.purchaseId, items: [{ orderItemId: bag.id, qty: 2 }] }), 201);
    const after1 = ok(await c.warehouse.get('/packages/expected'));
    expect(after1[0].status).toBe('partially_received');
    expect(after1[0].items.find((i: any) => i.name === 'حقيبة جلد').remaining).toBe(1);
    ok(await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, purchaseId: S.purchaseId, items: [{ orderItemId: bag.id, qty: 1 }, { orderItemId: wallet.id, qty: 1 }] }), 201);
    expect(ok(await c.warehouse.get('/packages/expected'))).toHaveLength(0);
  });

  it('a purchase that was cancelled is no longer expected', async () => {
    const o2 = ok(
      await c.sales.post('/orders', {
        customerId: ok(await c.admin.get(`/orders/${S.orderId}`)).customer.id, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '0',
        items: [{ name: 'عطر', qty: 1, sellUnitPrice: '50', sitePrice: '21' }], submit: true,
      }),
      201,
    );
    const item = ok(await c.admin.get(`/orders/${o2.id}`)).items[0];
    ok(await c.sales.post(`/orders/${o2.id}/confirm`));
    const sup = ok(await c.admin.get('/suppliers'))[0];
    const buy = ok(await c.purchasing.post('/purchases', { supplierId: sup.id, currency: 'USD', items: [{ orderItemId: item.id, qty: 1, unitCost: '20' }] }, { 'idempotency-key': 'exp-buy-0002' }), 201);
    expect(ok(await c.warehouse.get('/packages/expected'))).toHaveLength(1);
    ok(await c.purchasing.post(`/purchases/${buy.id}/cancel`, { reason: 'تغيّر قرار الشراء' }));
    expect(ok(await c.warehouse.get('/packages/expected'))).toHaveLength(0);
  });
});
