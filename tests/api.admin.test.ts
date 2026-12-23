import ExcelJS from 'exceljs';
import { beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './helpers';
import { Client, anon, clients, ok } from './api-helpers';

let w: World;
let c: Record<string, Client>;
const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0] as T;
const count = async (sql: string, p: unknown[] = []) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, p)).n;

beforeAll(async () => {
  w = await world();
  c = await clients(w);
}, 120_000);

describe('employees: create → first login → forced password change → deactivate', () => {
  const S: Record<string, any> = {};
  it('only team managers manage people', async () => {
    for (const who of ['sales', 'purchasing', 'warehouse', 'logistics', 'courier', 'accountant']) {
      expect((await c[who].post('/users', { username: 'x-' + who, fullName: 'مستخدم تجريبي', roleKeys: ['sales'] })).status, who).toBe(403);
      expect((await c[who].put(`/users/${w.ids.sales}/roles`, { roleKeys: ['admin'] })).status, who).toBe(403);
    }
  });

  it('the admin creates an employee; the temporary password is shown once and must be changed at first sign-in', async () => {
    const u = ok(await c.admin.post('/users', { username: 'Nour.Sales', fullName: 'نور المبيعات', roleKeys: ['sales'], phone: '0933 000 111' }), 201);
    expect(u.username).toBe('nour.sales');
    expect(u.temporaryPassword).toMatch(/.{12,}/);
    S.id = u.id;
    S.temp = u.temporaryPassword;
    // the hash — never the password — is what is stored
    const row = await one('SELECT password_hash, must_change_password FROM users WHERE id = $1', [S.id]);
    expect(row.password_hash).not.toContain(S.temp);
    expect(row.must_change_password).toBe(true);
    // the audit trail carries no secret
    const log = JSON.stringify((await w.db.query("SELECT before, after FROM audit_logs WHERE entity_id = $1", [S.id])).rows);
    expect(log).not.toContain(S.temp);
    expect(log).not.toMatch(/\$argon2|\$2[aby]\$/);

    const me = new Client(w.db, '10.0.7.1');
    const l = ok(await me.login('nour.sales', S.temp));
    expect(l.next).toBe('change_password');
    const blocked = await me.get('/orders');
    expect(blocked.status).toBe(403);
    expect(blocked.json.error!.code).toBe('PASSWORD_CHANGE_REQUIRED');
    // weak, reused-from-username and unchanged passwords are refused
    expect((await me.post('/auth/password', { current: S.temp, next: 'short' })).status).toBe(400);
    expect((await me.post('/auth/password', { current: S.temp, next: 'nour.sales-12345' })).status).toBe(400);
    expect((await me.post('/auth/password', { current: S.temp, next: S.temp })).json.error!.code).toBe('SAME_PASSWORD');
    ok(await me.post('/auth/password', { current: S.temp, next: 'Brand-new-pass-9876' }));
    expect((await me.get('/orders')).status).toBe(200);
    S.me = me;
    // the temporary password no longer works
    expect((await new Client(w.db, '10.0.7.2').login('nour.sales', S.temp)).status).toBe(401);
  });

  it('privilege escalation is blocked: nobody can hand out permissions they do not hold', async () => {
    // a delegate who manages people and roles, but is not an administrator
    ok(await c.admin.post('/roles', { key: 'hr_delegate', name: 'مفوّض الموارد', description: 'يدير الموظفين فقط', permissions: ['team.manage', 'roles.manage', 'dashboard.view'] }), 201);
    const d = ok(await c.admin.post('/users', { username: 'delegate', fullName: 'مفوّض', roleKeys: ['hr_delegate'], password: 'Zx7!qW3#mK9$vB2' }), 201);
    const dc = new Client(w.db, '10.0.7.3');
    expect((await dc.login('delegate', 'Zx7!qW3#mK9$vB2')).data.next).toBe('change_password');
    ok(await dc.post('/auth/password', { current: 'Zx7!qW3#mK9$vB2', next: 'Rt5@nL8&cH4%yP6' }));
    // can create someone with a role no stronger than their own …
    ok(await dc.post('/users', { username: 'helper', fullName: 'مساعد', roleKeys: ['hr_delegate'] }), 201);
    // … but cannot give a role carrying permissions they lack (sales, admin), promote anyone (themselves included), or create a stronger role
    expect((await dc.post('/users', { username: 'rep', fullName: 'مندوب', roleKeys: ['sales'] })).status).toBe(403);
    expect((await dc.post('/users', { username: 'boss', fullName: 'مدير مزيف', roleKeys: ['admin'] })).status).toBe(403);
    expect((await dc.put(`/users/${d.id}/roles`, { roleKeys: ['hr_delegate', 'admin'] })).status).toBe(403);
    expect((await dc.put(`/users/${d.id}/overrides`, { overrides: [{ permission: 'settings.manage', effect: 'allow' }] })).status).toBeGreaterThanOrEqual(400);
    expect((await dc.post('/roles', { key: 'super', name: 'أقوى', description: 'محاولة', permissions: ['settings.manage', 'payments.approve'] })).status).toBe(403);
    expect((await dc.put('/roles/admin', { name: 'الإدارة', description: 'x', permissions: ['dashboard.view'] })).status).toBeGreaterThanOrEqual(400);
    expect(await count("user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.key = 'admin'")).toBe(1);
  });

  it('the last administrator can neither be disabled nor lose the role; disabling anyone ends their sessions at once', async () => {
    const adminId = w.ids.admin;
    expect((await c.admin.post(`/users/${adminId}/active`, { id: adminId, active: false })).json.error!.code).toBe('SELF_DISABLE');
    expect((await c.admin.put(`/users/${adminId}/roles`, { roleKeys: ['sales'] })).json.error!.code).toBe('LAST_ADMIN');
    ok(await c.admin.post(`/users/${S.id}/active`, { active: false, reason: 'ترك العمل' }));
    expect((await S.me.get('/orders')).status).toBe(401); // the live session is gone
    const blocked = await new Client(w.db, '10.0.7.4').login('nour.sales', 'Brand-new-pass-9876');
    expect(blocked.status).toBe(403);
    expect(blocked.json.error!.code).toBe('ACCOUNT_DISABLED'); // only revealed to someone who knows the right password
    expect((await new Client(w.db, '10.0.7.8').login('nour.sales', 'wrong-password-1')).status).toBe(401);
    ok(await c.admin.post(`/users/${S.id}/active`, { active: true }));
    expect((await new Client(w.db, '10.0.7.5').login('nour.sales', 'Brand-new-pass-9876')).status).toBe(200);
  });

  it('a reset link works exactly once, expires with the clock, and kills old sessions', async () => {
    const l = ok(await c.admin.post(`/users/${S.id}/reset-link`, {}));
    expect(l.token.length).toBeGreaterThanOrEqual(32);
    const pub = anon(w);
    expect((await pub.post('/auth/reset-password', { token: l.token, password: 'weak' })).status).toBe(400);
    ok(await pub.post('/auth/reset-password', { token: l.token, password: 'Another-pass-24680' }));
    expect((await pub.post('/auth/reset-password', { token: l.token, password: 'Third-pass-13579x' })).status).toBe(400); // already used
    expect((await new Client(w.db, '10.0.7.6').login('nour.sales', 'Brand-new-pass-9876')).status).toBe(401);
    expect((await new Client(w.db, '10.0.7.7').login('nour.sales', 'Another-pass-24680')).status).toBe(200);
    expect((await pub.post('/auth/reset-password', { token: 'x'.repeat(40), password: 'Whatever-pass-1357' })).status).toBe(400);
  });

  it('the profile timezone is validated and exposed to the team screen', async () => {
    expect((await c.admin.patch(`/users/${S.id}`, { timezone: 'Mars/Olympus' })).json.error!.code).toBe('INVALID_TIMEZONE');
    ok(await c.admin.patch(`/users/${S.id}`, { timezone: 'Asia/Dubai' }));
    const row = ok(await c.admin.get('/users')).find((u: any) => u.id === S.id);
    expect(row.timezone).toBe('Asia/Dubai');
    // people without team.manage get the directory, never the timezone of a colleague
    expect(ok(await c.sales.get('/users')).find((u: any) => u.id === S.id).timezone ?? null).toBeNull();
  });
});

describe('commercial policies are editable from the admin panel — no code change, fully audited', () => {
  it('lists every setting with its default; non-admins cannot read or change them', async () => {
    const all = ok(await c.admin.get('/settings'));
    const arr = Array.isArray(all) ? all : all.settings ?? all.rows ?? Object.values(all);
    expect(arr.length).toBeGreaterThan(30);
    for (const who of ['sales', 'accountant', 'logistics']) {
      expect((await c[who].get('/settings')).status, who).toBe(403);
      expect((await c[who].put('/settings/company.name', { value: 'x' })).status, who).toBe(403);
    }
  });

  it('a changed value shows up in the public configuration immediately and is traceable; invalid values are refused', async () => {
    const before = (await c.sales.get('/config')).data['company.name'];
    ok(await c.admin.put('/settings/company.name', { value: 'مجموعة الاختبار', reason: 'تغيير الاسم التجاري' }));
    expect((await c.sales.get('/config')).data['company.name']).toBe('مجموعة الاختبار');
    expect((await c.sales.get('/auth/me')).data.config['company.name']).toBe('مجموعة الاختبار');
    const log = (await c.admin.get('/audit', { action: 'setting.change' })).data.rows[0];
    expect(log).toMatchObject({ entity_id: 'company.name', reason: 'تغيير الاسم التجاري' });
    expect(log.has_changes).toBe(true);
    const detail = ok(await c.admin.get(`/audit/${log.id}`));
    expect(JSON.stringify(detail)).toContain('مجموعة الاختبار'); // the new value
    expect(JSON.stringify(detail)).toContain(String(before)); // and the old one

    expect((await c.admin.put('/settings/uploads.max_mb', { value: 'كثير' })).json.error!.code).toBe('INVALID_SETTING');
    expect((await c.admin.put('/settings/uploads.max_mb', { value: -5 })).json.error!.code).toBe('INVALID_SETTING');
    expect((await c.admin.put('/settings/no.such.setting', { value: 1 })).json.error!.code).toBe('UNKNOWN_SETTING');
    ok(await c.admin.del('/settings/company.name', { key: 'company.name' }));
    expect((await c.sales.get('/config')).data['company.name']).not.toBe('مجموعة الاختبار');
  });

  it('a commercial rule really changes behaviour: raising the deposit rule changes what an order needs', async () => {
    const mk = async (dep: string) =>
      ok(await c.sales.post('/orders', { newCustomer: { fullName: 'عميل سياسة ' + dep, phone: '09' + String(Math.floor(10000000 + Math.random() * 89999999)) }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: dep, items: [{ name: 'س', qty: 1, sellUnitPrice: '100', sitePrice: '60' }], submit: true }), 201);
    const a = await mk('10');
    ok(await c.admin.put('/settings/orders.require_deposit_to_confirm', { value: false }));
    const b = await mk('10');
    const confirmWithoutDeposit = await c.sales.post(`/orders/${b.id}/confirm`);
    expect(confirmWithoutDeposit.status).toBe(200); // policy off: no deposit needed
    ok(await c.admin.put('/settings/orders.require_deposit_to_confirm', { value: true }));
    expect((await c.sales.post(`/orders/${a.id}/confirm`)).status).toBeGreaterThanOrEqual(400); // policy on: blocked until the deposit is approved
  });
});

describe('sensitive settings and expense categories leave a reason and a trail', () => {
  it('a sensitive setting cannot be changed or reset without a reason; the listing shows who changed what and when', async () => {
    const key = 'labels.allow_customer_info';
    expect((await c.admin.put(`/settings/${key}`, { value: true })).json.error!.code).toBe('REASON_REQUIRED');
    expect((await c.admin.put(`/settings/${key}`, { value: true, reason: 'x' })).json.error!.code).toBe('REASON_REQUIRED');
    const rowOf = async () => (ok(await c.admin.get('/settings')) as any[]).find((r) => r.key === key);
    expect((await rowOf()).overridden).toBe(false);
    ok(await c.admin.put(`/settings/${key}`, { value: true, reason: 'ملصقات للمندوبين لمدة أسبوع' }));
    const r = await rowOf();
    expect(r).toMatchObject({ sensitive: true, overridden: true, value: true, default: false });
    expect(r.updatedAt).toBeTruthy();
    expect(r.updatedByName).toBeTruthy();
    expect((await c.admin.del(`/settings/${key}`, { key })).json.error!.code).toBe('REASON_REQUIRED');
    ok(await c.admin.del(`/settings/${key}`, { key, reason: 'انتهت الحاجة' }));
    const log = (await c.admin.get('/audit', { action: 'setting.reset', entityId: key })).data.rows[0];
    expect(log.reason).toBe('انتهت الحاجة');
    // an ordinary setting stays frictionless, and is flagged as such
    expect((await (async () => (ok(await c.admin.get('/settings')) as any[]).find((x) => x.key === 'company.name'))()).sensitive).toBe(false);
    ok(await c.admin.put('/settings/tasks.due_hours_normal', { value: 50 }));
    ok(await c.admin.del('/settings/tasks.due_hours_normal', { key: 'tasks.due_hours_normal' }));
  });

  it('expense categories: only settings managers edit them; names are unique; every change is audited; the last active one stays', async () => {
    for (const who of ['sales', 'accountant']) expect((await c[who].post('/expense-categories', { name: 'فئة ممنوعة', suggestedOwner: 'general' })).status, who).toBe(403);
    const created = ok(await c.admin.post('/expense-categories', { name: 'رسوم تخليص جمركي', suggestedOwner: 'shipment' }), 201);
    expect((await c.admin.post('/expense-categories', { name: 'رسوم تخليص جمركي', suggestedOwner: 'shipment' })).json.error!.code).toBe('CATEGORY_EXISTS');
    expect((await c.admin.post('/expense-categories', { id: '00000000-0000-4000-8000-000000000000', name: 'غير موجودة', suggestedOwner: 'order' })).status).toBe(404);
    ok(await c.admin.post('/expense-categories', { id: created.id, name: 'رسوم التخليص الجمركي', suggestedOwner: 'order', isActive: false }), 201);
    const audit = (await c.admin.get('/audit', { entityType: 'expense_categories', entityId: created.id, action: 'expense_category.' })).data.rows.map((r: any) => r.action).sort();
    expect(audit).toEqual(['expense_category.create', 'expense_category.update']);
    // the generic row trail of the same record sits under the same entity type (one history per table row)
    const generic = (await c.admin.get('/audit', { entityType: 'expense_categories', entityId: created.id, action: 'insert,update' })).data.rows.map((r: any) => r.action);
    expect(generic.filter((a: string) => a === 'insert')).toHaveLength(1);
    expect(generic.filter((a: string) => a === 'update').length).toBeGreaterThanOrEqual(1);
    const active = ok(await c.admin.get('/expense-categories')) as any[];
    const all = ok(await c.admin.get('/expense-categories', { includeInactive: true })) as any[];
    expect(active.some((x) => x.id === created.id)).toBe(false);
    expect(all.find((x) => x.id === created.id)).toMatchObject({ name_ar: 'رسوم التخليص الجمركي', suggested_owner: 'order', is_active: false });

    // switch everything off except one — the last cannot go
    const toRestore: string[] = [];
    for (const cat of active.slice(1)) {
      ok(await c.admin.post('/expense-categories', { id: cat.id, name: cat.name_ar, suggestedOwner: cat.suggested_owner, isActive: false }), 201);
      toRestore.push(cat.id);
    }
    const last = active[0];
    expect((await c.admin.post('/expense-categories', { id: last.id, name: last.name_ar, suggestedOwner: last.suggested_owner, isActive: false })).json.error!.code).toBe('LAST_CATEGORY');
    for (const cat of active.slice(1)) ok(await c.admin.post('/expense-categories', { id: cat.id, name: cat.name_ar, suggestedOwner: cat.suggested_owner, isActive: true }), 201);
  });
});

describe('audit trail', () => {
  it('records who/what/when and is readable only with the audit permission', async () => {
    for (const who of ['sales', 'purchasing', 'warehouse', 'courier', 'accountant', 'logistics']) expect((await c[who].get('/audit')).status, who).toBe(403);
    const r = ok(await c.admin.get('/audit', { pageSize: 5 }));
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows[0]).toHaveProperty('action');
    expect(r.rows[0]).toHaveProperty('actor_name');
    const logins = ok(await c.admin.get('/audit/logins'));
    expect(JSON.stringify(logins)).toMatch(/sales/);
    // secrets are never part of the trail
    const blob = JSON.stringify((await w.db.query('SELECT before, after FROM audit_logs')).rows);
    expect(blob).not.toMatch(/password_hash|totp_secret|recovery_codes|token_hash/);
  });

  it('filters: several actions/prefixes at once, by entity and by action group; the login log is searchable', async () => {
    const key = 'tasks.due_hours_normal';
    ok(await c.admin.put(`/settings/${key}`, { value: 50 }));
    ok(await c.admin.del(`/settings/${key}`, { key }));
    const actionsOf = async (q: Record<string, any>) => [...new Set(((await c.admin.get('/audit', { pageSize: 200, ...q })).data.rows as any[]).map((r) => r.action))].sort();
    // one exact action
    expect(await actionsOf({ action: 'setting.reset', entityId: key })).toEqual(['setting.reset']);
    // two exact actions
    expect(await actionsOf({ action: 'setting.change,setting.reset', entityId: key })).toEqual(['setting.change', 'setting.reset']);
    // a prefix and an exact action mixed, with spaces tolerated
    const mixed = await actionsOf({ action: 'setting. , insert' });
    expect(mixed).toEqual(expect.arrayContaining(['setting.change', 'setting.reset']));
    expect(mixed.every((a) => a.startsWith('setting.') || a === 'insert')).toBe(true);
    // a prefix never matches by accident (LIKE wildcards in the input are escaped)
    expect(await actionsOf({ action: 'setting_.' })).toEqual([]);
    expect(await actionsOf({ action: '%' })).toEqual([]);
    // the generic row trail of the same setting sits under the same entity type
    const rows = (await c.admin.get('/audit', { entityType: 'settings', entityId: key, pageSize: 50 })).data.rows as any[];
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['setting.change', 'setting.reset']));
    // generic setting rows now carry the key as entity id, and internal "_" bookkeeping rows are not audited at all
    expect(rows.filter((r) => r.action === 'insert' || r.action === 'update' || r.action === 'delete').every((r) => r.entity_id === key)).toBe(true);
    const before = ((await c.admin.get('/audit', { entityType: 'settings', pageSize: 1 })).data.total) as number;
    await w.db.query(`INSERT INTO settings(key, value) VALUES ('_test.bookkeeping', '1'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '2'::jsonb`);
    await w.db.query(`DELETE FROM settings WHERE key = '_test.bookkeeping'`);
    expect(((await c.admin.get('/audit', { entityType: 'settings', pageSize: 1 })).data.total) as number).toBe(before);
    // limits
    const many = Array.from({ length: 21 }, (_, i) => `a${i}.`).join(',');
    expect((await c.admin.get('/audit', { action: many })).json.error!.code).toBe('TOO_MANY_ACTIONS');
    // the login log: text search over the account name / full name / address, and the success flag
    const all = ok(await c.admin.get('/audit/logins', { pageSize: 200 })) as any;
    expect(all.total).toBeGreaterThan(0);
    const sample = all.rows.find((r: any) => r.username);
    const found = ok(await c.admin.get('/audit/logins', { q: sample.username, pageSize: 200 })) as any;
    expect(found.total).toBeGreaterThan(0);
    expect(found.rows.every((r: any) => (r.username ?? '').includes(sample.username) || (r.full_name ?? '').includes(sample.username) || (r.ip ?? '').includes(sample.username))).toBe(true);
    expect(ok(await c.admin.get('/audit/logins', { q: 'zzz-no-such-account', pageSize: 5 })).total).toBe(0);
    const okOnly = ok(await c.admin.get('/audit/logins', { success: 'true', pageSize: 200 })) as any;
    expect(okOnly.rows.every((r: any) => r.success === true)).toBe(true);
    const bad = ok(await c.admin.get('/audit/logins', { success: 'false', pageSize: 200 })) as any;
    expect(bad.rows.every((r: any) => r.success === false)).toBe(true);
    expect(okOnly.total + bad.total).toBe(all.total);
  });

  it('audit rows cannot be edited or deleted, not even by the database owner role used by the app', async () => {
    await expect(w.db.query("UPDATE audit_logs SET action = 'x'")).rejects.toThrow();
    await expect(w.db.query('DELETE FROM audit_logs')).rejects.toThrow();
  });
});

describe('scheduler hook /internal/tick', () => {
  const call = (auth?: string) => anon(w).call('POST', '/internal/tick', { body: {}, headers: auth ? { authorization: auth } : {} });
  it('does not exist unless CRON_SECRET is configured', async () => {
    delete process.env.CRON_SECRET;
    expect((await call('Bearer anything')).status).toBe(404);
  });
  it('with a secret: 401 without/with a wrong token, 200 with the right one', async () => {
    process.env.CRON_SECRET = 'cron-secret-for-tests-0123456789';
    try {
      expect((await call()).status).toBe(401);
      expect((await call('Bearer wrong')).status).toBe(401);
      expect((await call('Bearer cron-secret-for-tests-012345678')).status).toBe(401);
      const r = ok(await call('Bearer cron-secret-for-tests-0123456789'));
      expect(r).toHaveProperty('tasks');
    } finally {
      delete process.env.CRON_SECRET;
    }
  });
});

describe('system status for administrators (backups, worker, queue)', () => {
  it('is visible only to settings managers and tells the truth about backups', async () => {
    for (const who of ['sales', 'accountant', 'logistics']) expect((await c[who].get('/system/status')).status, who).toBe(403);
    const keep = process.env.BACKUP_ENCRYPTION_KEY;
    delete process.env.BACKUP_ENCRYPTION_KEY;
    try {
      const s = ok(await c.admin.get('/system/status'));
      expect(s.backup).toMatchObject({ configured: false, last: null });
      expect(s.warnings.some((x: string) => x.includes('BACKUP_ENCRYPTION_KEY'))).toBe(true);
      expect(s.whatsapp.mode).toBe('manual_links');
      // no official WhatsApp number → the portal shows no contact button, and the admin is told so
      expect(s.warnings.some((x: string) => x.includes('رقم واتساب الرسمي غير مضبوط'))).toBe(true);
      expect(typeof s.version).toBe('string');
      expect(JSON.stringify(s)).not.toMatch(/passphrase|secret|password/i);

      process.env.BACKUP_ENCRYPTION_KEY = 'x'.repeat(24);
      await w.db.query(`INSERT INTO settings(key, value) VALUES ('_backup.last', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ at: new Date().toISOString(), ok: false, error: 'disk full' })]);
      const f = ok(await c.admin.get('/system/status'));
      expect(f.backup.configured).toBe(true);
      expect(f.backup.last).toMatchObject({ ok: false, error: 'disk full' });
      expect(f.warnings.some((x: string) => x.includes('disk full'))).toBe(true);
    } finally {
      if (keep === undefined) delete process.env.BACKUP_ENCRYPTION_KEY;
      else process.env.BACKUP_ENCRYPTION_KEY = keep;
      await w.db.query("DELETE FROM settings WHERE key = '_backup.last'");
    }
  });
});

// ───────────────────────────────── imports over HTTP ─────────────────────────────────
const csv = (rows: string[][], delim = ';') => Buffer.from('﻿' + rows.map((r) => r.map((x) => (/[",;\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x)).join(delim)).join('\r\n'), 'utf8');
const HEADER = ['رقم الطلب', 'اسم العميل', 'الهاتف', 'المنتج', 'الكمية', 'سعر البيع', 'سعر الشراء', 'العملة', 'بلد الشراء', 'الموظف', 'التاريخ', 'الحالة', 'ملاحظات'];
const ROWS = [
  ['H-2001', 'ليلى حداد', '0933112233', 'ساعة ذكية', '2', '45,50', '30', 'دولار', 'الإمارات', 'sales', '15/03/2025', 'مسلّم', 'عميلة مميزة'],
  ['H-2001', 'ليلى حداد', '0933112233', 'كفر هاتف', '1', '12', '', 'USD', 'AE', 'sales', '15/03/2025', 'مسلّم', ''],
  ['H-2002', 'كريم ناصر', '0933445566', 'سماعات', '1', '80', '', 'USD', 'الصين', '', '2025-04-02', 'قيد الشحن', ''],
  ['H-2003', '', '0933778899', 'شاحن', '1', '20', '', 'USD', 'AE', '', '', '', ''],
  ['H-2004', '=cmd|calc', '0933556600', '=HYPERLINK("http://evil")', '1', 'abc', '', 'USD', 'AE', '', '', '', ''],
];

describe('imports over HTTP: upload → map → dry run → error report → commit once → no duplicates', () => {
  const S: Record<string, any> = {};
  it('only people with the import permission can use it', async () => {
    expect((await c.sales.upload('/imports', { name: 'o.csv', data: csv([HEADER, ...ROWS]) }, { kind: 'orders' })).status).toBe(403);
    expect((await c.sales.get('/imports')).status).toBe(403);
    expect((await c.warehouse.get('/imports/meta')).status).toBe(403);
  });

  it('rejects unusable files and unknown kinds with a clear error', async () => {
    expect((await c.admin.upload('/imports', { name: 'x.csv', data: Buffer.alloc(0) }, { kind: 'orders' })).json.error!.code).toBe('EMPTY_FILE');
    expect((await c.admin.upload('/imports', { name: 'x.csv', data: csv([['a', 'b']]) }, { kind: 'orders' })).json.error!.code).toBe('NO_DATA_ROWS');
    expect((await c.admin.upload('/imports', { name: 'x.csv', data: csv([['a'], ['1']]) }, { kind: 'weird' })).status).toBe(400);
    expect((await c.admin.upload('/imports', null, { kind: 'orders' })).status).toBe(400);
    expect((await c.admin.upload('/imports', { name: 'x.xls', data: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]) }, { kind: 'orders' })).json.error!.code).toBe('LEGACY_XLS');
  });

  it('suggests the column mapping, validates without creating anything, and explains each rejected row', async () => {
    const up = ok(await c.admin.upload('/imports', { name: 'orders.csv', data: csv([HEADER, ...ROWS]) }, { kind: 'orders' }), 201);
    S.id = up.id;
    expect(up.suggestedMapping).toMatchObject({ legacyRef: 'رقم الطلب', customerName: 'اسم العميل', phone: 'الهاتف', itemName: 'المنتج', qty: 'الكمية', sellUnitPrice: 'سعر البيع' });
    ok(await c.admin.put(`/imports/${S.id}/mapping`, { mapping: up.suggestedMapping }));
    const v = ok(await c.admin.post(`/imports/${S.id}/validate`, {}));
    expect(v.stats).toMatchObject({ total: 5, valid: 3, invalid: 2 }); // rows: two lines of H-2001 + H-2002 are fine; H-2003 and H-2004 are rejected
    expect(await count("orders WHERE legacy_ref LIKE 'H-%'")).toBe(0); // a dry run writes nothing
    const rows = ok(await c.admin.get(`/imports/${S.id}/rows`, { status: 'invalid' }));
    expect(rows.total).toBe(2);
    expect(JSON.stringify(rows.rows)).toMatch(/اسم العميل فارغ/);
    // committing over errors is refused with the counts
    const refused = await c.admin.post(`/imports/${S.id}/commit`, {});
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.json.error!.code).toBe('IMPORT_HAS_ERRORS');
    expect(await count("orders WHERE legacy_ref LIKE 'H-%'")).toBe(0);
  });

  it('the error report is a CSV that cannot execute formulas when opened in Excel', async () => {
    const r = await c.admin.get(`/imports/${S.id}/errors`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/csv');
    expect(r.headers.get('content-disposition')).toMatch(/attachment/);
    const text = r.buffer.toString('utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff); // BOM so Excel reads Arabic correctly
    for (const line of text.split(/\r?\n/)) for (const cell of line.split(',')) expect(cell.replace(/^"/, '')).not.toMatch(/^[=+\-@]/);
    expect(text).toContain("'=cmd|calc"); // neutralised, but still readable
  });

  it('commits once; a second upload of the same file creates nothing new; a committed batch is frozen', async () => {
    const r = ok(await c.admin.post(`/imports/${S.id}/commit`, { skipInvalid: true }));
    expect(r).toMatchObject({ status: 'committed', created: 2 });
    expect(await count("orders WHERE legacy_ref IN ('H-2001','H-2002')")).toBe(2);
    expect(await count("order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.legacy_ref = 'H-2001'")).toBe(2);
    const again = await c.admin.post(`/imports/${S.id}/commit`, { skipInvalid: true });
    expect(again.json.error!.code).toBe('ALREADY_COMMITTED');
    expect((await c.admin.put(`/imports/${S.id}/mapping`, { mapping: {} })).json.error!.code).toBe('ALREADY_COMMITTED');

    const up2 = ok(await c.admin.upload('/imports', { name: 'orders-again.csv', data: csv([HEADER, ...ROWS]) }, { kind: 'orders' }), 201);
    expect(up2.previouslyCommittedAt).not.toBeNull();
    ok(await c.admin.put(`/imports/${up2.id}/mapping`, { mapping: up2.suggestedMapping }));
    const v2 = ok(await c.admin.post(`/imports/${up2.id}/validate`, {}));
    expect(v2.stats).toMatchObject({ valid: 0, duplicate: 3 });
    expect((await c.admin.post(`/imports/${up2.id}/commit`, { skipInvalid: true })).json.error!.code).toBe('NOTHING_TO_IMPORT');
    expect(await count("orders WHERE legacy_ref LIKE 'H-%'")).toBe(2);
    expect(await count("customers WHERE phone IN ('+963933112233','+963933445566')")).toBe(2);
  });

  it('xlsx works too (sheet selection, real date cells and numbers)', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('فارغة').addRow(['x']);
    const ws = wb.addWorksheet('بيانات');
    ws.addRow(['رقم الطلب', 'المبلغ', 'تاريخ الدفع']);
    ws.addRow(['H-2001', 12.5, new Date(Date.UTC(2025, 5, 7))]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const up = ok(await c.accountant.upload('/imports', { name: 'p.xlsx', data: buf }, { kind: 'payments', sheet: 'بيانات' }), 201);
    expect(up).toMatchObject({ format: 'xlsx', sheet: 'بيانات', rowCount: 1 });
    expect((await c.accountant.upload('/imports', { name: 'p.xlsx', data: buf }, { kind: 'payments', sheet: 'غير موجودة' })).json.error!.code).toBe('SHEET_NOT_FOUND');
  });
});
