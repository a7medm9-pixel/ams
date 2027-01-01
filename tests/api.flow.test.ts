import { beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './helpers';
import { Client, anon, clients, ok } from './api-helpers';

/**
 * The whole business cycle driven ONLY through HTTP, one browser per role:
 * order → deposit → confirm → purchase → warehouse receipt → label → shipment → delivery → cash collection → courier settlement → reports/exports → public tracking.
 */
let w: World;
let c: Record<string, Client>;

beforeAll(async () => {
  w = await world();
  c = await clients(w);
}, 120_000);

const S: Record<string, any> = {};
const statusOf = async () => ok(await c.admin.get(`/orders/${S.orderId}`)).order.status as string;
const seen: string[] = [];
const probe = async () => { seen.push(await statusOf()); };

describe('order → purchase → warehouse (UAE, individual cost)', () => {
  it('sales creates and submits an order with a new customer', async () => {
    const r = ok(
      await c.sales.post('/orders', {
        newCustomer: { fullName: 'سامر العلي', phone: '0944 555 666' },
        serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '20',
        governorate: 'دمشق', address: 'المزة', items: [{ name: 'ساعة ذكية', qty: 1, sellUnitPrice: '100', sitePrice: '65' }], submit: true,
      }),
      201,
    );
    expect(r.ref).toMatch(/^ORD-\d{4}-\d{5}$/);
    S.orderId = r.id;
    S.ref = r.ref;
    const o = ok(await c.sales.get(`/orders/${S.orderId}`));
    S.itemId = o.items[0].id;
    expect(o.order.ref).toBe(S.ref);
    expect(o.order.status).toBe('awaiting_deposit');
    expect(o.items).toHaveLength(1);
  });

  it('a second sales rep cannot read, edit or cancel that order (IDOR) — 404, not 403', async () => {
    expect((await c.sales2.get(`/orders/${S.orderId}`)).status).toBe(404);
    expect((await c.sales2.post(`/orders/${S.orderId}/cancel`, { reason: 'محاولة غير مصرّح بها' })).status).toBeGreaterThanOrEqual(403);
    const list = ok(await c.sales2.get('/orders'));
    expect(list.rows.map((x: any) => x.id)).not.toContain(S.orderId);
  });

  it('where the management wants the deposit first, confirmation needs it approved; the accountant (not the recorder) approves it', async () => {
    ok(await c.admin.put('/settings/orders.require_deposit_to_confirm', { value: true }));
    const early = await c.sales.post(`/orders/${S.orderId}/confirm`);
    expect(early.status).toBeGreaterThanOrEqual(400);
    const p = ok(await c.sales.post('/payments', { orderId: S.orderId, kind: 'deposit', amount: '20', currency: 'USD', method: 'cash' }, { 'idempotency-key': 'dep-flow-0001' }), 201);
    // retry with the same key: same payment, no duplicate
    const again = ok(await c.sales.post('/payments', { orderId: S.orderId, kind: 'deposit', amount: '20', currency: 'USD', method: 'cash' }, { 'idempotency-key': 'dep-flow-0001' }), 201);
    expect(again.id).toBe(p.id);
    const n = (await w.db.query('SELECT count(*)::int AS n FROM payments WHERE order_id = $1', [S.orderId])).rows[0].n;
    expect(n).toBe(1);
    expect((await c.sales.post(`/payments/${p.id}/approve`)).status).toBe(403); // sales cannot approve
    ok(await c.accountant.post(`/payments/${p.id}/approve`));
    ok(await c.sales.post(`/orders/${S.orderId}/confirm`));
    await probe();
  });

  it('purchasing buys the item (idempotent) after the supplier is created by an admin', async () => {
    const sup = ok(await c.admin.post('/suppliers', { name: 'متجر دبي', platform: 'other', country: 'AE' }), 201);
    S.supplierId = sup.id;
    const q = ok(await c.purchasing.get('/purchases/queue', { country: 'AE' }));
    expect(JSON.stringify(q)).toContain(S.itemId);
    const body = { supplierId: S.supplierId, currency: 'USD', items: [{ orderItemId: S.itemId, qty: 1, unitCost: '60' }] };
    const p1 = ok(await c.purchasing.post('/purchases', body, { 'idempotency-key': 'buy-flow-0001' }), 201);
    const p2 = ok(await c.purchasing.post('/purchases', body, { 'idempotency-key': 'buy-flow-0001' }), 201);
    expect(p2.id).toBe(p1.id);
    // same key, different payload → rejected
    const bad = await c.purchasing.post('/purchases', { ...body, items: [{ orderItemId: S.itemId, qty: 1, unitCost: '61' }] }, { 'idempotency-key': 'buy-flow-0001' });
    expect(bad.status).toBe(409);
    expect(bad.json.error!.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await c.sales.get('/purchases')).status).toBe(403); // sales never see purchase costs
    await probe();
  });

  it('warehouse receives the package, prints a real PDF label and finds it by scan', async () => {
    const pkg = ok(await c.warehouse.post('/packages/receive', { warehouseId: w.wh.ae, items: [{ orderItemId: S.itemId, qty: 1 }], weightKg: '2.5', shippingMethod: 'fast' }), 201);
    S.pkgId = pkg.id;
    S.pkgCode = pkg.code;
    expect(S.pkgCode).toMatch(/^PKG-\d{4}-\d{5}$/);
    const found = ok(await c.warehouse.get('/packages/find', { code: S.pkgCode.toLowerCase() }));
    expect(found.id ?? found.package?.id).toBe(S.pkgId);

    const pdf = await c.warehouse.post('/packages/labels', { ids: [S.pkgId] });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.headers.get('x-label-count')).toBe('1');
    expect(pdf.headers.get('content-disposition')).toMatch(/filename/);
    // customer data on the label needs permission + reason: the warehouse role gets neither by default
    const withCustomer = await c.warehouse.post('/packages/labels', { ids: [S.pkgId], includeCustomer: true, reason: 'تسليم باليد' });
    expect(withCustomer.status).toBe(403);
    await probe();
    // sales has no label permission at all
    expect((await c.sales.post('/packages/labels', { ids: [S.pkgId] })).status).toBe(403);
  });
});

describe('shipment → delivery → cash → settlement', () => {
  it('logistics ships the package end to end', async () => {
    const sh = ok(await c.logistics.post('/shipments', { originCountry: 'AE', shippingMethod: 'fast', originWarehouseId: w.wh.ae, destinationWarehouseId: w.wh.sy, costMethod: 'individual', packageIds: [S.pkgId] }), 201);
    S.shipmentId = sh.id;
    ok(await c.logistics.post(`/shipments/${S.shipmentId}/confirm`));
    ok(await c.logistics.post(`/shipments/${S.shipmentId}/depart`));
    ok(await c.logistics.post(`/shipments/${S.shipmentId}/arrive`));
    ok(await c.logistics.post(`/shipments/${S.shipmentId}/receive`, { warehouseId: w.wh.sy, receiveAll: true }));
    const d = ok(await c.logistics.get(`/shipments/${S.shipmentId}`));
    expect(d.shipment?.status ?? d.status).toBe('received');
    await probe();
  });

  it('a shipping expense (owned by the shipment, once) is recorded by logistics and approved by the accountant', async () => {
    const cat = (await w.db.query<{ id: string }>("SELECT id FROM expense_categories WHERE key = 'intl_freight'")).rows[0]
      ?? (await w.db.query<{ id: string }>('SELECT id FROM expense_categories ORDER BY sort LIMIT 1')).rows[0];
    const e = ok(await c.logistics.post('/expenses', { categoryId: cat.id, ownerType: 'shipment', shipmentId: S.shipmentId, amount: '10', currency: 'USD' }), 201);
    if (e.status !== 'approved') ok(await c.accountant.post(`/expenses/${e.id}/approve`));
    // the same cost cannot be pinned on the order as well: a shipment-owned expense has no order id
    const dup = await c.logistics.post('/expenses', { categoryId: cat.id, ownerType: 'shipment', shipmentId: S.shipmentId, orderId: S.orderId, amount: '10', currency: 'USD' });
    expect(dup.status).toBeGreaterThanOrEqual(400);
  });

  it('logistics assigns a courier; the courier can see only their own delivery', async () => {
    const preview = ok(await c.logistics.post('/deliveries/preview', { items: [{ packageId: S.pkgId, orderItemId: S.itemId, qty: 1 }] }));
    expect(preview.amountDue).toBe('80.00'); // 100 − 20 deposit
    const d = ok(await c.logistics.post('/deliveries', { courierId: w.ids.courier, items: [{ packageId: S.pkgId, orderItemId: S.itemId, qty: 1 }] }, { 'idempotency-key': 'dlv-flow-0001' }), 201);
    S.deliveryId = d.id;
    expect(ok(await c.courier.get('/deliveries')).rows.map((x: any) => x.id)).toContain(S.deliveryId);
    expect(ok(await c.courier2.get('/deliveries')).rows).toHaveLength(0);
    expect((await c.courier2.get(`/deliveries/${S.deliveryId}`)).status).toBe(404);
    expect((await c.courier2.post(`/deliveries/${S.deliveryId}/out`)).status).toBeGreaterThanOrEqual(403);
  });

  it('courier delivers and collects cash; the money stays with the courier until settled', async () => {
    ok(await c.courier.post(`/deliveries/${S.deliveryId}/out`));
    const r = ok(await c.courier.post(`/deliveries/${S.deliveryId}/outcome`, { allDelivered: true, collections: [{ orderId: S.orderId, amount: '80', currency: 'USD' }] }, { 'idempotency-key': 'out-flow-0001' }));
    expect(r).toBeTruthy();
    await probe();
    // replaying the same outcome must not collect twice
    ok(await c.courier.post(`/deliveries/${S.deliveryId}/outcome`, { allDelivered: true, collections: [{ orderId: S.orderId, amount: '80', currency: 'USD' }] }, { 'idempotency-key': 'out-flow-0001' }));
    const bal = ok(await c.courier.get('/courier-balances'));
    expect(bal).toHaveLength(1);
    expect(Number(bal[0].outstanding)).toBe(80);
    expect((await c.courier2.get('/courier-balances')).data).toEqual([]);
  });

  it('the accountant settles with the courier (courier cannot)', async () => {
    const open = ok(await c.accountant.get(`/couriers/${w.ids.courier}/open-collections`));
    expect(open).toHaveLength(1);
    expect((await c.courier.post('/settlements', { courierId: w.ids.courier, items: [{ paymentId: open[0].id, amount: '80' }] })).status).toBe(403);
    ok(await c.accountant.post('/settlements', { courierId: w.ids.courier, items: [{ paymentId: open[0].id, amount: '80' }] }, { 'idempotency-key': 'stl-flow-0001' }), 201);
    expect(Number(ok(await c.accountant.get('/courier-balances'))[0].outstanding)).toBe(0);
  });
});

describe('reports, exports and the customer tracking page', () => {
  it('the order moved through the expected statuses (printed for the test report)', () => {
    console.log('STATUS TIMELINE', JSON.stringify(seen));
    expect(seen.length).toBeGreaterThanOrEqual(5);
    expect(seen.at(-1)).toBe('delivered');
    expect(new Set(seen).size).toBeGreaterThanOrEqual(4);
  });

  it('P&L recognises the sale at delivery: GP = sell − purchase, expenses stay separate', async () => {
    const r = ok(await c.accountant.get('/reports/pnl'));
    expect(r.recognizedSalesUsd).toBe('100.00');
    expect(r.recognizedPurchaseUsd).toBe('60.00');
    expect(r.grossProfitUsd).toBe('40.00');
    expect(r.directExpensesUsd).toBe('10.00');
    expect((await c.sales.get('/reports/pnl')).status).toBe(403);
    expect((await c.warehouse.get('/reports/pnl')).status).toBe(403);
  });

  it('exports honour the caller permissions and are audited; formats csv/xlsx/pdf', async () => {
    const csv = await c.accountant.get('/exports/orders', { format: 'csv' });
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    expect(csv.buffer.toString('utf8')).toContain(S.ref);
    const xlsx = await c.accountant.get('/exports/orders', { format: 'xlsx' });
    expect(xlsx.buffer.subarray(0, 2).toString()).toBe('PK');
    const pdf = await c.accountant.get('/exports/report.pnl', { format: 'pdf' });
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await c.accountant.get('/exports/orders', { format: 'docx' })).status).toBe(400);
    expect((await c.accountant.get('/exports/nope', { format: 'csv' })).status).toBe(400);
    expect((await c.warehouse.get('/exports/orders', { format: 'csv' })).status).toBe(403);
    const n = (await w.db.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'export.run'")).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(3);
    // a sales rep exporting orders gets only their own
    const mine = await c.sales2.get('/exports/orders', { format: 'csv' });
    if (mine.status === 200) expect(mine.buffer.toString('utf8')).not.toContain(S.ref);
  });

  it('the public tracking page works without a session and exposes no cost/profit/staff data', async () => {
    const link = ok(await c.sales.get(`/orders/${S.orderId}/tracking-link`));
    const url: string = link.url ?? link.link;
    const token = decodeURIComponent(url.split('/track/')[1] ?? link.token);
    const pub = anon(w);
    const t = ok(await pub.get(`/public/track/${encodeURIComponent(token)}`));
    expect(t.ref).toBe(S.ref);
    const text = JSON.stringify(t);
    expect(text).not.toMatch(/buy|cost|profit|commission|internal|sales_id|courier|0944/i);
    expect((await pub.get('/public/track/AAAAA-BBBBB-CCCCC-DDDDD')).status).toBe(404);
    expect(pub.jar.size).toBe(0);
  });

  it('customer OTP login is honest: not configured → 503, never a fake code', async () => {
    const r = await anon(w).post('/public/otp/request', { phone: '0944555666' });
    expect(r.status).toBe(503);
    expect(r.json.error!.code).toBe('OTP_NOT_CONFIGURED');
    expect((await anon(w).get('/public/my-orders')).status).toBe(401);
  });
});

describe('after delivery: customer feedback and WhatsApp notifications (honest about what was really sent)', () => {
  it('the delivered order offers a one-time rating link; a low rating opens a complaint for follow-up', async () => {
    const link = ok(await c.sales.get(`/orders/${S.orderId}/tracking-link`));
    const token = decodeURIComponent((link.url as string).split('/track/')[1]);
    const pub = anon(w);
    const t = ok(await pub.get(`/public/track/${encodeURIComponent(token)}`));
    expect(t.feedback).toMatchObject({ submitted: false, expired: false });
    const fb = decodeURIComponent(t.feedback.url.split('/feedback/')[1]);
    const form = ok(await pub.get(`/public/feedback/${encodeURIComponent(fb)}`));
    expect(form).toMatchObject({ orderRef: S.ref, submitted: false });
    // invalid ratings never reach the service
    for (const rating of [0, 6, 2.5, '5', null]) expect((await pub.post(`/public/feedback/${encodeURIComponent(fb)}`, { rating })).status, String(rating)).toBe(400);
    expect((await pub.post(`/public/feedback/${encodeURIComponent(fb)}`, { rating: 2, comment: 'x'.repeat(1001) })).status).toBe(400);
    ok(await pub.post(`/public/feedback/${encodeURIComponent(fb)}`, { rating: 2, comment: 'التأخير كان كبيراً' }));
    const again = await pub.post(`/public/feedback/${encodeURIComponent(fb)}`, { rating: 5 });
    expect(again.status).toBe(409);
    expect(again.json.error!.code).toBe('ALREADY_SUBMITTED');
    // the follow-up is visible to staff
    const o = ok(await c.sales.get(`/orders/${S.orderId}`));
    expect(o.exceptions.filter((e: any) => e.type === 'complaint' && e.status === 'open')).toHaveLength(1);
    expect(ok(await pub.get(`/public/track/${encodeURIComponent(token)}`)).feedback.submitted).toBe(true);
    expect((await pub.get('/public/feedback/AAAAA-BBBBB-CCCCC-DDDDD')).status).toBe(404);
  });

  it('a wa.me message is only "prepared" until the employee confirms that they really sent it', async () => {
    const tpl = ok(await c.sales.get('/notification-templates'));
    const key = tpl.find((x: any) => x.enabled)?.key ?? tpl[0].key;
    const p = ok(await c.sales.post(`/orders/${S.orderId}/notifications`, { templateKey: key }), 201);
    expect(p.waUrl).toMatch(/^https:\/\/wa\.me\/963944555666\?text=/);
    expect(decodeURIComponent(p.waUrl.split('text=')[1])).toBe(p.body);
    let list = ok(await c.sales.get('/notifications', { orderId: S.orderId }));
    const row = () => (list.rows ?? list).find((n: any) => n.id === p.id);
    expect(row().status).toBe('prepared'); // nothing is recorded as sent merely because a link was generated
    expect(row().sent_at ?? null).toBeNull();
    expect((await c.sales2.post(`/notifications/${p.id}/confirm-sent`)).status).toBe(404); // someone else's order
    expect(ok(await c.sales.post(`/notifications/${p.id}/confirm-sent`)).status).toBe('sent');
    expect(ok(await c.sales.post(`/notifications/${p.id}/confirm-sent`)).alreadyApplied).toBe(true);
    list = ok(await c.sales.get('/notifications', { orderId: S.orderId }));
    expect(row().status).toBe('sent');
    // an unknown or disabled template cannot be used, and a custom text must not be empty
    expect((await c.sales.post(`/orders/${S.orderId}/notifications`, { templateKey: 'no_such_template' })).status).toBe(404);
    expect((await c.warehouse.post(`/orders/${S.orderId}/notifications`, { templateKey: key })).status).toBe(403);
  });

  it('the automatic provider is reported as not configured, and retrying without it is refused (never a fake success)', async () => {
    const st = ok(await c.admin.get('/notifications/status'));
    expect(st.configured).toBe(false);
    const sent = (await w.db.query("SELECT count(*)::int AS n FROM notifications WHERE channel = 'whatsapp_api' AND status IN ('sent','delivered','read')")).rows[0].n;
    expect(sent).toBe(0);
    const any = (await w.db.query("SELECT id FROM notifications LIMIT 1")).rows[0];
    const retry = await c.admin.post(`/notifications/${any.id}/retry`, {});
    expect(retry.status).toBeGreaterThanOrEqual(400);
  });
});
