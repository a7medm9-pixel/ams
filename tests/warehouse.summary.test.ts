import { beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './helpers';
import { Client, clients, ok } from './api-helpers';

/**
 * Warehouse holdings and the inventory movement log: counts and "who moved what" — never a cost, never a customer.
 */
let w: World;
let c: Record<string, Client>;
const S: Record<string, any> = {};

beforeAll(async () => {
  w = await world();
  c = await clients(w);
  const o = ok(
    await c.sales.post('/orders', {
      newCustomer: { fullName: 'عميل سري للمستودع', phone: '0944 555 321' }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '10',
      items: [{ name: 'ساعة', qty: 2, sellUnitPrice: '77', sitePrice: '41' }, { name: 'سوار', qty: 1, sellUnitPrice: '33', sitePrice: '19' }], submit: true,
    }),
    201,
  );
  S.orderId = o.id;
  const d = ok(await c.admin.get(`/orders/${o.id}`));
  S.items = d.items;
  const pay = ok(await c.sales.post('/payments', { orderId: o.id, kind: 'deposit', amount: '10', currency: 'USD', method: 'cash' }, { 'idempotency-key': 'whs-dep-0001' }), 201);
  ok(await c.accountant.post(`/payments/${pay.id}/approve`));
  ok(await c.sales.post(`/orders/${o.id}/confirm`));
  const sup = ok(await c.admin.post('/suppliers', { name: 'مورد المستودع', platform: 'other', country: 'AE' }), 201);
  const buy = ok(
    await c.purchasing.post(
      '/purchases',
      { supplierId: sup.id, currency: 'USD', supplierTrackingRef: 'TRK-WH-1', items: S.items.map((i: any) => ({ orderItemId: i.id, qty: i.qty, unitCost: '45.67' })) },
      { 'idempotency-key': 'whs-buy-0001' },
    ),
    201,
  );
  S.purchaseId = buy.id;
  // one package with all three units, plus one that arrived with no paperwork (needs matching)
  const pk = ok(await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, purchaseId: S.purchaseId, items: S.items.map((i: any) => ({ orderItemId: i.id, qty: i.qty })), weightKg: '2.5' }), 201);
  S.pkgId = pk.id;
  ok(await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, supplierTrackingRef: 'UNKNOWN-WH-9' }), 201);
}, 120_000);

describe('GET /warehouses/summary', () => {
  it('counts what each warehouse physically holds right now', async () => {
    const rows = ok(await c.warehouse.get('/warehouses/summary'));
    const ae = rows.find((r: any) => r.id === w.wh.ae);
    expect(ae.packages).toBe(2);
    expect(ae.units).toBe(3);
    expect(ae.needs_matching).toBe(1);
    // the holdings list (?held=true) agrees with the summary count
    expect(ok(await c.warehouse.get('/packages', { held: true, warehouseId: w.wh.ae })).total).toBe(ae.packages);
    expect(ae.damaged).toBe(0);
    const sy = rows.find((r: any) => r.id === w.wh.sy);
    expect(sy.packages).toBe(0);
    expect(sy.units).toBe(0);
  });

  it('a package leaves the holdings when its shipment departs (international transit is only reachable through the shipment)', async () => {
    ok(await c.warehouse.post('/packages/transition', { ids: [S.pkgId], to: 'preparing' }, { 'idempotency-key': 'whs-prep-0001' }));
    expect(ok(await c.warehouse.get('/warehouses/summary')).find((r: any) => r.id === w.wh.ae).packages).toBe(2);
    const sh = ok(await c.logistics.post('/shipments', { originCountry: 'AE', shippingMethod: 'fast', costMethod: 'grouped', packageIds: [S.pkgId] }), 201);
    ok(await c.logistics.post(`/shipments/${sh.id}/confirm`, {}));
    ok(await c.logistics.post(`/shipments/${sh.id}/depart`, {}));
    const ae = ok(await c.warehouse.get('/warehouses/summary')).find((r: any) => r.id === w.wh.ae);
    expect(ae.packages).toBe(1);
    expect(ae.units).toBe(0);
  });

  it('carries no costs and no customer data', async () => {
    const text = JSON.stringify(ok(await c.warehouse.get('/warehouses/summary')));
    for (const secret of ['45.67', 'unit_cost', 'عميل سري للمستودع', '0944', 'sell']) expect(text, `leaked "${secret}"`).not.toContain(secret);
  });

  it('follows the role rules: sales and couriers are refused, purchasing sees only warehouses assigned to it (none), accountant and logistics see all', async () => {
    expect((await c.sales.get('/warehouses/summary')).status).toBe(403);
    expect((await c.courier.get('/warehouses/summary')).status).toBe(403);
    expect(ok(await c.purchasing.get('/warehouses/summary'))).toEqual([]);
    expect(ok(await c.accountant.get('/warehouses/summary'))).toHaveLength(3);
    expect(ok(await c.logistics.get('/warehouses/summary'))).toHaveLength(3);
  });
});

describe('GET /inventory/movements', () => {
  it('lists who moved which package, newest first, with the warehouse names', async () => {
    const r = ok(await c.warehouse.get('/inventory/movements', { pageSize: 50 }));
    expect(r.total).toBeGreaterThanOrEqual(4);
    const mine = r.rows.filter((m: any) => m.package_id === S.pkgId);
    expect(mine[0].movement_type).toBe('dispatch');
    expect(mine.at(-1).movement_type).toBe('receive');
    expect(mine.length).toBeGreaterThanOrEqual(3);
    expect(mine.at(-1).to_wh).toBeTruthy();
    expect(mine.at(-1).actor_name).toBeTruthy();
    for (let i = 1; i < r.rows.length; i++) expect(new Date(r.rows[i - 1].occurred_at).getTime()).toBeGreaterThanOrEqual(new Date(r.rows[i].occurred_at).getTime());
  });

  it('filters by package, type, warehouse and package code', async () => {
    expect(ok(await c.warehouse.get('/inventory/movements', { packageId: S.pkgId })).total).toBeGreaterThanOrEqual(3);
    expect(ok(await c.warehouse.get('/inventory/movements', { type: 'dispatch' })).rows.every((m: any) => m.movement_type === 'dispatch')).toBe(true);
    expect(ok(await c.warehouse.get('/inventory/movements', { warehouseId: w.wh.sy })).total).toBe(0);
    expect(ok(await c.warehouse.get('/inventory/movements', { q: 'PKG-NOPE-XYZ' })).total).toBe(0);
    expect((await c.warehouse.get('/inventory/movements', { type: 'bogus' })).status).toBe(400);
    expect((await c.warehouse.get('/inventory/movements', { from: 'yesterday' })).status).toBe(400);
  });

  it('carries no costs and no customer data', async () => {
    const text = JSON.stringify(ok(await c.warehouse.get('/inventory/movements', { pageSize: 100 })));
    for (const secret of ['45.67', 'unit_cost', 'عميل سري للمستودع', '0944']) expect(text, `leaked "${secret}"`).not.toContain(secret);
  });

  it('sales and couriers cannot read it; purchasing has no assigned warehouse so sees nothing', async () => {
    expect((await c.sales.get('/inventory/movements')).status).toBe(403);
    expect((await c.courier.get('/inventory/movements')).status).toBe(403);
    expect(ok(await c.purchasing.get('/inventory/movements')).total).toBe(0);
  });

  it('warehouse staff only see warehouses assigned to them (summary and movements)', async () => {
    await w.db.query("DELETE FROM user_scopes WHERE user_id = $1 AND scope_type = 'warehouse' AND scope_id <> $2", [w.ids.warehouse, w.wh.sy]);
    const rows = ok(await c.warehouse.get('/warehouses/summary'));
    expect(rows.map((r: any) => r.id)).toEqual([w.wh.sy]);
    const mv = ok(await c.warehouse.get('/inventory/movements', { pageSize: 100 }));
    expect(mv.rows.every((m: any) => m.from_wh === 'مستودع دمشق' || m.to_wh === 'مستودع دمشق' || !m.from_wh && !m.to_wh)).toBe(true);
    expect(mv.rows.some((m: any) => m.movement_type === 'receive' && m.package_id === S.pkgId)).toBe(false);
    // logistics sees everything regardless of assignment
    expect(ok(await c.logistics.get('/warehouses/summary')).length).toBe(3);
  });
});
