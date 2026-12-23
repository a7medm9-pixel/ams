import { beforeAll, describe, expect, it } from 'vitest';
import { ROUTES } from '@/server/api/routes';
import { ROLE_PRESETS } from '@/server/rbac/catalog';
import { world, type World } from './helpers';
import { Client, anon, clients, ok } from './api-helpers';

let w: World;
let c: Record<string, Client>;

/** which preset role each seeded test account carries */
const ROLE_OF: Record<string, string> = { admin: 'admin', sales: 'sales', purchasing: 'purchasing', warehouse: 'warehouse', logistics: 'logistics', courier: 'delivery', accountant: 'accountant' };
const held = (who: string) => new Set(ROLE_PRESETS.find((r) => r.key === ROLE_OF[who])!.permissions);
const UUID = '00000000-0000-4000-8000-000000000001';
const concrete = (p: string) => p.replace(/:[A-Za-z]+/g, UUID);

beforeAll(async () => {
  w = await world();
  c = await clients(w, [...Object.keys(ROLE_OF), 'sales2', 'courier2']);
}, 120_000);

describe('authentication gate on every private route', () => {
  const priv = ROUTES.filter((r) => r.auth !== 'public');
  it('there are private routes to check', () => expect(priv.length).toBeGreaterThan(150));

  it('without a session every staff/customer route answers 401 and never leaks data', async () => {
    const bad: string[] = [];
    const a = anon(w);
    for (const r of priv) {
      const res = await a.call(r.method, concrete(r.path), { body: r.method === 'GET' ? undefined : {} });
      if (res.status !== 401) bad.push(`${r.method} ${r.path} → ${res.status}`);
      if (res.status === 401 && res.json?.data !== undefined) bad.push(`${r.method} ${r.path} leaked data`);
    }
    expect(bad).toEqual([]);
  });

  it('a forged or malformed session cookie is just "not logged in"', async () => {
    const a = anon(w);
    a.jar.set('ams_session', 'x'.repeat(64));
    expect((await a.get('/orders')).status).toBe(401);
    a.jar.set('ams_session', '');
    expect((await a.get('/orders')).status).toBe(401);
  });
});

describe('permission matrix: GET routes without parameters × every role', () => {
  const reads = ROUTES.filter((r) => r.method === 'GET' && r.auth === 'staff' && !r.path.includes(':') && !r.binary);
  const noted: string[] = [];

  for (const who of Object.keys(ROLE_OF)) {
    it(`${who}: the gate says yes/no exactly as the role's permissions do`, async () => {
      const mine = held(who);
      const problems: string[] = [];
      for (const r of reads) {
        const gate = r.perm ?? [];
        const allowed = gate.length === 0 || gate.some((p) => mine.has(p));
        const res = await c[who].get(r.path);
        if (res.status >= 500) problems.push(`${r.path} → ${res.status} (server error!) ${JSON.stringify(res.json?.error)}`);
        else if (!allowed && res.status !== 403) problems.push(`${r.path} should be 403 for ${who} (needs ${gate.join('|')}) but was ${res.status}`);
        else if (allowed && (res.status === 401 || res.status === 403)) problems.push(`${r.path} gate lets ${who} in but the service says ${res.status}: ${res.json?.error?.message}`);
      }
      noted.push(...problems.map((p) => `[${who}] ${p}`));
      expect(problems).toEqual([]);
    });
  }
});

describe('permission matrix: every gated mutation × every role that lacks the permission', () => {
  const writes = ROUTES.filter((r) => r.method !== 'GET' && r.auth === 'staff' && (r.perm?.length ?? 0) > 0);
  it('there are many gated mutations', () => expect(writes.length).toBeGreaterThan(100));

  for (const who of Object.keys(ROLE_OF)) {
    it(`${who}: is refused (403, before any validation or side effect) wherever the role lacks the permission`, async () => {
      const mine = held(who);
      const problems: string[] = [];
      let tried = 0;
      for (const r of writes) {
        if (r.perm!.some((p) => mine.has(p))) continue;
        tried++;
        const res = await c[who].call(r.method, concrete(r.path), { body: {} });
        if (res.status !== 403) problems.push(`${r.method} ${r.path} → ${res.status} ${res.json?.error?.code ?? ''}`);
      }
      expect(problems).toEqual([]);
      if (who !== 'admin') expect(tried).toBeGreaterThan(40);
    });
  }

  it('the only private mutations without a permission gate are the self-service ones, and each is checked inside its service', () => {
    const open = ROUTES.filter((r) => r.method !== 'GET' && r.auth !== 'public' && !(r.perm?.length)).map((r) => `${r.method} ${r.path}`).sort();
    expect(open).toEqual(['DELETE /attachments/:id', 'POST /attachments', 'POST /auth/2fa/begin', 'POST /auth/2fa/confirm', 'POST /auth/2fa/verify', 'POST /auth/password']);
  });

  it('public routes are exactly the intended ones', () => {
    const pub = ROUTES.filter((r) => r.auth === 'public').map((r) => `${r.method} ${r.path}`).sort();
    expect(pub).toEqual([
      'GET /files/:id', 'GET /health', 'GET /public/config', 'GET /public/feedback/:token', 'GET /public/track/:token', 'POST /auth/login', 'POST /auth/logout',
      'POST /auth/reset-password', 'POST /internal/tick', 'POST /public/feedback/:token', 'POST /public/logout', 'POST /public/otp/request', 'POST /public/otp/verify',
      'POST /public/track/:token/decision', 'POST /public/track/:token/review',
    ]);
  });
});

describe('what each role sees on the same order (field-level redaction)', () => {
  const S: Record<string, any> = {};
  beforeAll(async () => {
    const o = ok(
      await c.sales.post('/orders', {
        newCustomer: { fullName: 'عميل الحجب', phone: '0966 111 222' }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '0',
        governorate: 'حلب', address: 'الفرقان', items: [{ name: 'قطعة', qty: 2, sellUnitPrice: '100', sitePrice: '75' }], submit: true,
      }),
      201,
    );
    S.id = o.id;
    ok(await c.sales.post(`/orders/${S.id}/confirm`));
    const item = ok(await c.admin.get(`/orders/${S.id}`)).items[0].id;
    const sup = ok(await c.admin.post('/suppliers', { name: 'مورد الحجب', platform: 'other', country: 'AE' }), 201);
    ok(await c.purchasing.post('/purchases', { supplierId: sup.id, currency: 'USD', items: [{ orderItemId: item, qty: 2, unitCost: '70' }] }, { 'idempotency-key': 'rbac-buy-0001' }), 201);
  }, 60_000);

  it('sales: prices and customer, but never costs or profit', async () => {
    const d = ok(await c.sales.get(`/orders/${S.id}`));
    expect(d.items[0].sellUnitPrice).toBeTruthy();
    expect(d.items[0].buyUnitPrice).toBeNull();
    expect(d.items[0].costUsd).toBeNull();
    expect(d.items[0].supplierOrderRef).toBeNull();
    expect(d.customer.phone).toBeTruthy();
    expect(d.finance.costUsd).toBeNull();
    expect(d.finance.grossProfitUsd).toBeNull();
    expect(d.finance.netProfitBeforeCommissionUsd).toBeNull();
    expect(d.finance.marginPct).toBeNull();
    expect(JSON.stringify(d)).not.toMatch(/"(70|140)(\.0+)?"/); // the purchase price appears nowhere
  });
  it('purchasing: costs and the order lines, but no selling prices and no customer phone', async () => {
    const d = ok(await c.purchasing.get(`/orders/${S.id}`));
    expect(d.items[0].costUsd).toBe('140.00'); // 2 pieces × 70
    expect(d.finance.costUsd).toBe('140.00');
    expect(d.items[0].sellUnitPrice).toBeNull();
    expect(d.items[0].lineTotal).toBeNull();
    expect(d.finance.netValue).toBeNull();
    expect(d.finance.paid).toBeNull();
    expect(d.finance.grossProfitUsd).toBeNull(); // would reveal the selling price
    expect(d.customer.phone).toBeNull();
    expect(d.order.depositRequired).toBeNull();
    expect(JSON.stringify(d)).not.toContain('0966');
    expect(JSON.stringify(d)).not.toMatch(/"(100|200)(\.0+)?"/); // neither the unit price nor the line total leaks anywhere
  });
  it('accountant and admin: everything including profit', async () => {
    for (const who of ['accountant', 'admin']) {
      const d = ok(await c[who].get(`/orders/${S.id}`));
      expect(d.items[0].sellUnitPrice).toBeTruthy();
      expect(d.items[0].costUsd).toBe('140.00');
      expect(d.finance.grossProfitUsd).toBe('60.00'); // 200 − 140
      expect(d.customer.phone).toBeTruthy();
    }
  });
  it('warehouse, courier and logistics-without-prices see no financial order detail at all', async () => {
    expect((await c.warehouse.get(`/orders/${S.id}`)).status).toBe(403);
    expect((await c.courier.get(`/orders/${S.id}`)).status).toBe(403);
    const l = ok(await c.logistics.get(`/orders/${S.id}`));
    expect(l.items[0].sellUnitPrice).toBeNull();
    expect(l.items[0].buyUnitPrice).toBeNull();
    expect(l.customer.phone).toBeNull();
  });
  it('the customer card hides internal notes and classification from people without the internal permission', async () => {
    const id = ok(await c.admin.get(`/orders/${S.id}`)).customer.id;
    ok(await c.admin.patch(`/customers/${id}`, { classification: 'vip', internalNotes: 'عميل صعب — ملاحظة داخلية' }));
    const asSales = ok(await c.sales.get(`/customers/${id}`));
    expect(asSales.customer.classification).toBeNull();
    expect(asSales.customer.internal_notes).toBeNull();
    expect(JSON.stringify(asSales)).not.toContain('ملاحظة داخلية');
    const asAdmin = ok(await c.admin.get(`/customers/${id}`));
    expect(asAdmin.customer.classification).toBe('vip');
    // another salesperson finds the customer by phone (to avoid duplicates) but sees none of the first one's orders
    const found = ok(await c.sales2.get('/customers', { q: '0966111222' }));
    expect(found.rows.map((r: any) => r.id)).toContain(id);
    expect(ok(await c.sales2.get(`/customers/${id}`)).orders).toEqual([]);
    expect(ok(await c.sales.get(`/customers/${id}`)).orders).toHaveLength(1);
  });
  it('optimistic concurrency: a stale version is refused with 409 instead of overwriting the other editor', async () => {
    const d = ok(await c.sales.get(`/orders/${S.id}`));
    const v = d.order.version;
    ok(await c.sales.patch(`/orders/${S.id}`, { expectedVersion: v, customerNotes: 'تعديل أول' }));
    const stale = await c.sales.patch(`/orders/${S.id}`, { expectedVersion: v, customerNotes: 'تعديل متأخر' });
    expect(stale.status).toBe(409);
    expect(stale.json.error!.code).toBe('VERSION_CONFLICT');
    expect(ok(await c.sales.get(`/orders/${S.id}`)).order.customerNotes).toBe('تعديل أول');
  });
});

describe('the staff directory shows colleagues no more than a picker needs', () => {
  it('a salesperson gets names and ids only; the roles/permission map is for people who manage them', async () => {
    const d = ok(await c.sales.get('/users'));
    expect(d.length).toBeGreaterThanOrEqual(9);
    for (const u of d) {
      expect(u.full_name).toBeTruthy();
      expect(u.id).toBeTruthy();
      expect(u.username).toBeNull(); // the login name is half of a credential
      expect(u.email).toBeNull();
      expect(u.phone).toBeNull();
      expect(u.roles).toEqual([]);
      expect(u.totp_enabled).toBe(false);
    }
    // the role filter still works server-side, so a "choose a courier" picker needs nothing more
    expect(ok(await c.logistics.get('/users', { role: 'delivery' })).map((u: any) => u.id).sort()).toEqual([w.ids.courier, w.ids.courier2].sort());
    for (const who of ['sales', 'purchasing', 'warehouse', 'logistics', 'courier', 'accountant']) expect((await c[who].get('/roles')).status, who).toBe(403);
    const mgr = ok(await c.admin.get('/users'));
    expect(mgr.find((u: any) => u.id === w.ids.sales)).toMatchObject({ username: 'sales', roles: ['sales'] });
    expect(ok(await c.admin.get('/roles')).find((r: any) => r.key === 'sales').permissions).toContain('orders.create');
  });
});
