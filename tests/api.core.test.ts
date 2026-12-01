import { beforeAll, describe, expect, it } from 'vitest';
import { duplicateRoutes } from '@/server/api/dispatch';
import { ROUTES } from '@/server/api/routes';
import { world, PASSWORD, type World } from './helpers';
import { Client, anon, clients } from './api-helpers';

let w: World;
let c: Record<string, Client>;

beforeAll(async () => {
  w = await world();
  c = await clients(w, ['admin', 'sales', 'warehouse']);
});

describe('route table', () => {
  it('has no duplicate method+path and every route declares a tag, summary and handler', () => {
    expect(duplicateRoutes()).toEqual([]);
    for (const r of ROUTES) {
      expect(r.tag, r.path).toBeTruthy();
      expect(r.summary, r.path).toBeTruthy();
      expect(typeof r.handler).toBe('function');
    }
  });
  it('every authenticated read goes through a permission pre-check, except this reviewed list of reference-data reads', () => {
    const open = ROUTES.filter((r) => r.method === 'GET' && r.auth === 'staff' && !r.perm?.length).map((r) => r.path).sort();
    // each of these is checked again inside its service (rows are filtered by the caller's visibility) — a new ungated read must be reviewed and added here on purpose
    expect(open).toEqual([
      '/attachments', '/attachments/:id', '/attachments/:id/url', '/config', '/exceptions/types', '/expense-categories', '/fx-rates', '/fx-rates/current', '/search', '/users', '/warehouses',
    ]);
  });
});

describe('envelope, errors and routing', () => {
  it('unknown path → 404 JSON envelope with a request id', async () => {
    const r = await anon(w).get('/nope');
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(r.json.error!.requestId).toMatch(/[0-9a-f-]{36}/);
    expect(r.headers.get('x-request-id')).toBe(r.json.error!.requestId);
  });
  it('wrong method → 405 with Allow', async () => {
    const r = await anon(w).call('DELETE', '/health', { body: {} });
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toContain('GET');
  });
  it('API responses are never cacheable and carry nosniff', async () => {
    const r = await anon(w).get('/health');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.data).toMatchObject({ status: 'ok' });
  });
  it('protected route without a session → 401 UNAUTHENTICATED', async () => {
    const r = await anon(w).get('/orders');
    expect(r.status).toBe(401);
    expect(r.json.error!.code).toBe('UNAUTHENTICATED');
  });
  it('garbage cookie → 401 and the stale cookie is cleared', async () => {
    const k = new Client(w.db);
    k.jar.set('ams_session', 'x'.repeat(40));
    const r = await k.get('/orders');
    expect(r.status).toBe(401);
    expect(r.setCookies.join(';')).toMatch(/ams_session=;/);
  });
});

describe('login / session', () => {
  it('bad credentials → 401 with the same message for unknown user and wrong password', async () => {
    const a = await anon(w).post('/auth/login', { username: 'ghost', password: 'whatever-123' });
    const b = await anon(w).post('/auth/login', { username: 'sales', password: 'wrong-pass-123' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.json.error!.message).toBe(b.json.error!.message);
    expect(a.setCookies).toEqual([]);
  });
  it('success sets an HttpOnly SameSite cookie and /auth/me returns permissions + UI config', async () => {
    const k = new Client(w.db);
    const r = await k.login('sales');
    expect(r.status).toBe(200);
    expect(r.data.next).toBe('app');
    const sc = r.setCookies[0];
    expect(sc).toMatch(/HttpOnly/);
    expect(sc).toMatch(/SameSite=Lax/);
    expect(JSON.stringify(r.json)).not.toMatch(/"token"|passwordHash|password_hash|"password"/);
    const me = await k.get('/auth/me');
    expect(me.status).toBe(200);
    expect(me.data.user.username).toBe('sales');
    expect(me.data.permissions).toContain('orders.create');
    expect(me.data.permissions).not.toContain('team.manage');
    expect(me.data.security.ready).toBe(true);
    expect(me.data.config['company.name']).toBe('AS GROUP');
    expect(Object.keys(me.data.config)).not.toContain('security.require_2fa_roles');
  });
  it('logout revokes the session server-side (replaying the old cookie fails)', async () => {
    const k = new Client(w.db);
    await k.login('sales');
    const old = new Map(k.jar);
    expect((await k.post('/auth/logout')).status).toBe(200);
    expect((await k.get('/auth/me')).status).toBe(401);
    k.jar = old; // an attacker who kept the cookie value
    expect((await k.get('/auth/me')).status).toBe(401);
  });
  it('login is rate limited per IP (brute force)', async () => {
    const k = new Client(w.db, '10.77.0.1');
    let last = 0;
    for (let i = 0; i < 40; i++) last = (await k.post('/auth/login', { username: `nobody${i}`, password: 'x'.repeat(12) })).status;
    expect(last).toBe(429);
  });
});

describe('CSRF and content-type hardening', () => {
  it('rejects a cross-site browser request', async () => {
    const r = await c.admin.call('POST', '/orders/00000000-0000-4000-8000-000000000000/cancel', { body: { reason: 'اختبار' }, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
    expect(r.json.error!.code).toBe('CSRF_REJECTED');
  });
  it('rejects a foreign Origin even without Sec-Fetch-Site', async () => {
    const r = await c.admin.call('POST', '/auth/logout', { body: {}, headers: { origin: 'https://evil.example', 'sec-fetch-site': '' } });
    expect(r.status).toBe(403);
    expect(r.json.error!.code).toBe('CSRF_REJECTED');
    // the victim's session survived the forged request
    expect((await c.admin.get('/auth/me')).status).toBe(200);
  });
  it('rejects a same-site (sibling sub-domain) request too', async () => {
    const r = await c.admin.call('POST', '/auth/logout', { body: {}, headers: { 'sec-fetch-site': 'same-site' } });
    expect(r.status).toBe(403);
  });
  it('non-browser clients (no Origin / Fetch-Metadata) are allowed — they cannot ride a victim cookie', async () => {
    const k = new Client(w.db);
    const r = await k.call('POST', '/auth/login', { body: { username: 'ghost', password: 'x'.repeat(12) }, headers: { origin: '', 'sec-fetch-site': '' } });
    expect(r.status).toBe(401); // reached the handler
  });
  it('JSON-only: form-encoded and malformed bodies are rejected before any service runs', async () => {
    const f = await c.sales.call('POST', '/customers', { raw: 'fullName=x&phone=1', contentType: 'application/x-www-form-urlencoded' });
    expect(f.status).toBe(415);
    const t = await c.sales.call('POST', '/customers', { raw: '{"fullName":', contentType: 'application/json' });
    expect(t.status).toBe(400);
    expect(t.json.error!.code).toBe('INVALID_JSON');
    const arr = await c.sales.call('POST', '/customers', { raw: '[1,2]' });
    expect(arr.json.error!.code).toBe('INVALID_BODY');
  });
  it('oversized bodies → 413', async () => {
    const r = await c.sales.call('POST', '/customers', { raw: JSON.stringify({ fullName: 'x'.repeat(1_100_000), phone: '1' }) });
    expect(r.status).toBe(413);
  });
});

describe('validation', () => {
  it('unknown fields on writes are rejected, not silently ignored (mass-assignment guard)', async () => {
    const r = await c.sales.post('/customers', { fullName: 'عميل اختبار', phone: '0933111222', isAdmin: true, version: 99 });
    expect(r.status).toBe(400);
    expect(r.json.error!.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(r.json.error!.details)).toBe(true);
  });
  it('messages are Arabic and name the field', async () => {
    const r = await c.sales.post('/customers', { fullName: 'ع', phone: 5 });
    expect(r.status).toBe(400);
    expect(r.json.error!.message).toMatch(/[؀-ۿ]/);
    expect(r.json.error!.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['fullName', 'phone']));
  });
  it('malformed ids are rejected before touching the database', async () => {
    const r = await c.sales.get('/orders/not-a-uuid');
    expect(r.status).toBe(400);
    expect(r.json.error!.code).toBe('VALIDATION_ERROR');
  });
  it('reads ignore unknown query keys (cache-busters) and treat empty filters as absent', async () => {
    const r = await c.sales.get('/customers', { q: '', _: 12345, classification: '' });
    expect(r.status).toBe(200);
    expect(r.data).toHaveProperty('rows');
  });
});

describe('permissions', () => {
  it('route-level pre-check rejects users without any of the listed permissions', async () => {
    const r = await c.warehouse.get('/customers/duplicates');
    expect(r.status).toBe(403);
    expect(r.json.error!.code).toBe('FORBIDDEN');
  });
  it('admin passes the same route', async () => {
    expect((await c.admin.get('/customers/duplicates')).status).toBe(200);
  });
});

describe('2FA and forced password change gate every business route', () => {
  it('a user who must change the password can only reach the setup routes', async () => {
    await w.db.query("UPDATE users SET must_change_password = true WHERE username = 'sales2'");
    const k = new Client(w.db, '10.5.5.5');
    const l = await k.login('sales2');
    expect(l.data.next).toBe('change_password');
    const blocked = await k.get('/orders');
    expect(blocked.status).toBe(403);
    expect(blocked.json.error!.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await k.get('/auth/me')).data.security.ready).toBe(false);
    const weak = await k.post('/auth/password', { current: PASSWORD, next: 'abc' });
    expect(weak.status).toBe(400);
    const ok = await k.post('/auth/password', { current: PASSWORD, next: 'New-pass-98765' });
    expect(ok.status).toBe(200);
    expect((await k.get('/orders')).status).toBe(200);
    // the old password no longer works
    expect((await new Client(w.db, '10.5.5.6').login('sales2', PASSWORD)).status).toBe(401);
  });

  it('a role that requires 2FA is blocked until a valid code is entered', async () => {
    await w.db.query(`INSERT INTO settings(key, value) VALUES ('security.require_2fa_roles', '["accountant"]'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const k = new Client(w.db, '10.6.6.6');
    const l = await k.login('accountant');
    expect(l.data.next).toBe('enroll_mfa');
    const blocked = await k.get('/config');
    expect(blocked.status).toBe(403);
    expect(blocked.json.error!.code).toBe('MFA_REQUIRED');
    const begin = await k.post('/auth/2fa/begin');
    expect(begin.status).toBe(200);
    expect(begin.data.secret).toMatch(/^[A-Z2-7]+$/);
    expect(begin.data.uri).toMatch(/^otpauth:\/\/totp\//);
    expect((await k.post('/auth/2fa/confirm', { code: '000000' })).status).toBe(400);
    const { totp: generateTotp } = await import('@/server/auth/totp');
    const confirm = await k.post('/auth/2fa/confirm', { code: generateTotp(begin.data.secret) });
    expect(confirm.status).toBe(200);
    expect(confirm.data.recoveryCodes).toHaveLength(10);
    expect((await k.get('/config')).status).toBe(200);

    // a fresh login now asks for the code
    const k2 = new Client(w.db, '10.6.6.7');
    const l2 = await k2.login('accountant');
    expect(l2.data.next).toBe('mfa');
    expect((await k2.get('/config')).json.error!.code).toBe('MFA_REQUIRED');
    expect((await k2.post('/auth/2fa/verify', { code: '123456' })).status).toBe(401);
    expect((await k2.post('/auth/2fa/verify', { code: generateTotp(begin.data.secret) })).status).toBe(200);
    expect((await k2.get('/config')).status).toBe(200);
    // a recovery code works once
    const k3 = new Client(w.db, '10.6.6.8');
    await k3.login('accountant');
    const rc = confirm.data.recoveryCodes[0];
    expect((await k3.post('/auth/2fa/verify', { code: rc })).status).toBe(200);
    const k4 = new Client(w.db, '10.6.6.9');
    await k4.login('accountant');
    expect((await k4.post('/auth/2fa/verify', { code: rc })).status).toBe(401);
    await w.db.query("DELETE FROM settings WHERE key = 'security.require_2fa_roles'");
  });
});
