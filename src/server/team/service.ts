import { randomInt } from 'node:crypto';
import { hashPassword } from '../crypto';
import { assertCan, audit, can, inTx, makeCtx, reader, type Ctx } from '../ctx';
import type { Db, Queryable } from '../db';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { checkPasswordPolicy, revokeUserSessions } from '../auth/service';
import { ALL_PERMISSION_KEYS } from '../rbac/catalog';
import { requirePhone } from '../phone';
import { loadSettings } from '../settings';

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

/** Easy to read out, type on a phone and copy: small letters and digits only, none that look alike (i l o 0 1). About 59 bits at 12. */
const EASY = 'abcdefghjkmnpqrstuvwxyz23456789';
export function generatePassword(length = 12): string {
  for (;;) {
    const p = Array.from({ length }, () => EASY[randomInt(EASY.length)]).join('');
    if (/[a-z]/.test(p) && /\d/.test(p)) return p;
  }
}
/** A temporary password that also meets a longer minimum length, when the settings ask for one. */
const temporaryPassword = async (q: Queryable) => generatePassword(Math.max(12, (await loadSettings(q)).get<number>('security.password_min_length')));

export async function createInitialAdmin(db: Db, input: { username: string; fullName: string; password: string }) {
  const username = input.username.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) throw badRequest('INVALID_USERNAME', 'اسم المستخدم: 3–32 حرفاً إنجليزياً صغيراً أو أرقاماً أو (. _ -)');
  await checkPasswordPolicy(db, input.password, username);
  const hash = await hashPassword(input.password);
  return db.tx(async (tx) => {
    const role = (await tx.query<{ id: string }>("SELECT id FROM roles WHERE key = 'admin'")).rows[0];
    if (!role) throw new Error('الأدوار الأساسية غير محمّلة. شغّل db:seed أولاً.');
    const u = (
      await tx.query<{ id: string; username: string }>(
        `INSERT INTO users(username, full_name, password_hash, must_change_password) VALUES ($1,$2,$3,true) RETURNING id, username`,
        [username, input.fullName.trim(), hash],
      )
    ).rows[0];
    await tx.query('INSERT INTO user_roles(user_id, role_id) VALUES ($1,$2)', [u.id, role.id]);
    return u;
  });
}

// ───────────────────────── users ─────────────────────────
export interface UserRow {
  id: string;
  username: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  is_active: boolean;
  totp_enabled: boolean;
  last_login_at: Date | null;
  timezone: string;
  roles: string[];
  created_at: Date;
}

export async function listUsers(ctx: Ctx, opts: { includeInactive?: boolean; role?: string } = {}) {
  // team directory is needed by assignment pickers (sales, couriers); sensitive columns require team.manage
  if (!ctx.actor) throw forbidden();
  const manage = ctx.actor.permissions.has('team.manage');
  const rows = (
    await reader(ctx).query<UserRow>(
      `SELECT u.id, u.username, u.full_name, u.email, u.phone, u.is_active, u.totp_enabled, u.last_login_at, u.created_at, u.timezone,
              COALESCE(array_agg(r.key) FILTER (WHERE r.key IS NOT NULL), '{}') AS roles
         FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
        WHERE ($1::boolean OR u.is_active)
        GROUP BY u.id ORDER BY u.full_name`,
      [!!opts.includeInactive && manage],
    )
  ).rows;
  const filtered = opts.role ? rows.filter((u) => u.roles.includes(opts.role!)) : rows;
  if (manage) return filtered;
  // a picker needs a name and an id — not the login name, contact details, roles or security state of colleagues
  return filtered.map((u) => ({ id: u.id, full_name: u.full_name, username: null, email: null, phone: null, is_active: u.is_active, totp_enabled: false, last_login_at: null, created_at: null, timezone: null, roles: [] as string[] }));
}

export async function getUser(ctx: Ctx, id: string) {
  assertCan(ctx, 'team.manage');
  const u = (await listUsers(ctx, { includeInactive: true })).find((x) => x.id === id);
  if (!u) throw notFound('المستخدم');
  const q = reader(ctx);
  const overrides = (await q.query('SELECT permission_key, effect FROM user_permission_overrides WHERE user_id = $1 ORDER BY 1', [id])).rows;
  const scopes = (await q.query('SELECT scope_type, scope_id FROM user_scopes WHERE user_id = $1', [id])).rows;
  const events = (await q.query('SELECT success, reason, ip, at FROM login_events WHERE user_id = $1 ORDER BY at DESC LIMIT 20', [id])).rows;
  return { ...u, overrides, scopes, loginEvents: events };
}

async function assertGrantable(ctx: Ctx, permKeys: string[]) {
  const a = ctx.actor!;
  const bad = permKeys.filter((k) => !a.permissions.has(k));
  if (bad.length) throw forbidden(`لا يمكنك منح صلاحيات لا تملكها: ${bad.join(', ')}`);
}

async function rolePerms(q: Queryable, roleKeys: string[]): Promise<string[]> {
  if (!roleKeys.length) return [];
  return (
    await q.query<{ permission_key: string }>(
      `SELECT DISTINCT rp.permission_key FROM roles r JOIN role_permissions rp ON rp.role_id = r.id WHERE r.key = ANY($1::text[])`,
      [roleKeys],
    )
  ).rows.map((r) => r.permission_key);
}

async function activeAdminCount(q: Queryable, excludeUserId?: string) {
  return (
    await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
        WHERE r.key = 'admin' AND u.is_active AND ($1::uuid IS NULL OR u.id <> $1)`,
      [excludeUserId ?? null],
    )
  ).rows[0].n;
}

export async function createUser(
  ctx: Ctx,
  input: { username: string; fullName: string; email?: string | null; phone?: string | null; roleKeys: string[]; password?: string },
) {
  assertCan(ctx, 'team.manage');
  const username = input.username.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) throw badRequest('INVALID_USERNAME', 'اسم المستخدم: 3–32 حرفاً إنجليزياً صغيراً أو أرقاماً أو (. _ -)');
  await assertGrantable(ctx, await rolePerms(reader(ctx), input.roleKeys));
  const password = input.password ?? (await temporaryPassword(reader(ctx)));
  await checkPasswordPolicy(reader(ctx), password, username);
  const phone = input.phone ? requirePhone(input.phone) : null;
  const hash = await hashPassword(password);
  const id = await inTx(ctx, async (tx, c) => {
    const roles = (await tx.query<{ id: string; key: string }>('SELECT id, key FROM roles WHERE key = ANY($1::text[])', [input.roleKeys])).rows;
    if (roles.length !== new Set(input.roleKeys).size) throw badRequest('UNKNOWN_ROLE', 'دور غير معروف');
    const u = (
      await tx.query<{ id: string }>(
        `INSERT INTO users(username, full_name, email, phone, password_hash, must_change_password) VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
        [username, input.fullName.trim(), input.email?.trim() || null, phone, hash],
      )
    ).rows[0];
    for (const r of roles) await tx.query('INSERT INTO user_roles(user_id, role_id) VALUES ($1,$2)', [u.id, r.id]);
    await audit(c, { action: 'user.create', entityType: 'users', entityId: u.id, after: { username, roles: input.roleKeys } });
    return u.id;
  });
  // The temporary password is returned once; only its hash is stored. The employee must change it at first login.
  return { id, username, temporaryPassword: input.password ? null : password };
}

export async function updateUser(ctx: Ctx, id: string, patch: { fullName?: string; email?: string | null; phone?: string | null; timezone?: string }) {
  assertCan(ctx, 'team.manage');
  if (patch.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: patch.timezone });
    } catch {
      throw badRequest('INVALID_TIMEZONE', 'منطقة زمنية غير معروفة');
    }
  }
  await inTx(ctx, async (tx) => {
    const r = await tx.query(
      `UPDATE users SET full_name = COALESCE($2, full_name), email = CASE WHEN $3::boolean THEN $4 ELSE email END,
              phone = CASE WHEN $5::boolean THEN $6 ELSE phone END, timezone = COALESCE($7, timezone) WHERE id = $1`,
      [id, patch.fullName?.trim() ?? null, patch.email !== undefined, patch.email?.trim() || null, patch.phone !== undefined, patch.phone ? requirePhone(patch.phone) : null, patch.timezone ?? null],
    );
    if (!r.rowCount) throw notFound('المستخدم');
  });
}

export async function setUserRoles(ctx: Ctx, id: string, roleKeys: string[]) {
  assertCan(ctx, 'team.manage');
  await assertGrantable(ctx, await rolePerms(reader(ctx), roleKeys));
  await inTx(ctx, async (tx, c) => {
    const roles = (await tx.query<{ id: string }>('SELECT id FROM roles WHERE key = ANY($1::text[])', [roleKeys])).rows;
    if (roles.length !== new Set(roleKeys).size) throw badRequest('UNKNOWN_ROLE', 'دور غير معروف');
    if (!roleKeys.includes('admin') && (await activeAdminCount(tx, id)) === 0) {
      const isAdmin = (await tx.query("SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1 AND r.key = 'admin'", [id])).rowCount > 0;
      if (isAdmin) throw conflict('LAST_ADMIN', 'لا يمكن إزالة صلاحية الإدارة عن آخر مدير فعّال');
    }
    await tx.query('DELETE FROM user_roles WHERE user_id = $1', [id]);
    for (const r of roles) await tx.query('INSERT INTO user_roles(user_id, role_id) VALUES ($1,$2)', [id, r.id]);
    await revokeUserSessions(tx, id); // permissions changed: force a fresh session
    await audit(c, { action: 'user.set_roles', entityType: 'users', entityId: id, after: { roles: roleKeys } });
  });
}

export async function setUserOverrides(ctx: Ctx, id: string, overrides: { permission: string; effect: 'allow' | 'deny' }[]) {
  assertCan(ctx, 'team.manage');
  for (const o of overrides) if (!ALL_PERMISSION_KEYS.includes(o.permission)) throw badRequest('UNKNOWN_PERMISSION', `صلاحية غير معروفة: ${o.permission}`);
  await assertGrantable(ctx, overrides.filter((o) => o.effect === 'allow').map((o) => o.permission));
  await inTx(ctx, async (tx, c) => {
    await tx.query('DELETE FROM user_permission_overrides WHERE user_id = $1', [id]);
    for (const o of overrides) await tx.query('INSERT INTO user_permission_overrides(user_id, permission_key, effect) VALUES ($1,$2,$3)', [id, o.permission, o.effect]);
    await audit(c, { action: 'user.set_overrides', entityType: 'users', entityId: id, after: overrides });
  });
}

export async function setUserScopes(ctx: Ctx, id: string, scopes: { type: 'warehouse' | 'shipment'; id: string }[]) {
  assertCan(ctx, 'team.manage');
  await inTx(ctx, async (tx, c) => {
    await tx.query('DELETE FROM user_scopes WHERE user_id = $1', [id]);
    for (const s of scopes) await tx.query('INSERT INTO user_scopes(user_id, scope_type, scope_id) VALUES ($1,$2,$3)', [id, s.type, s.id]);
    await audit(c, { action: 'user.set_scopes', entityType: 'users', entityId: id, after: scopes });
  });
}

export async function setUserActive(ctx: Ctx, id: string, active: boolean, reason?: string) {
  assertCan(ctx, 'team.manage');
  if (!active && id === ctx.actor!.id) throw conflict('SELF_DISABLE', 'لا يمكنك تعطيل حسابك بنفسك');
  await inTx(ctx, async (tx, c) => {
    if (!active) {
      const isAdmin = (await tx.query("SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1 AND r.key = 'admin'", [id])).rowCount > 0;
      if (isAdmin && (await activeAdminCount(tx, id)) === 0) throw conflict('LAST_ADMIN', 'لا يمكن تعطيل آخر مدير فعّال');
    }
    const r = await tx.query(
      'UPDATE users SET is_active = $2, deactivated_at = CASE WHEN $2 THEN NULL ELSE now() END, deactivated_by = CASE WHEN $2 THEN NULL ELSE $3::uuid END WHERE id = $1',
      [id, active, c.actor!.id],
    );
    if (!r.rowCount) throw notFound('المستخدم');
    if (!active) await revokeUserSessions(tx, id);
    await audit(c, { action: active ? 'user.activate' : 'user.deactivate', entityType: 'users', entityId: id, reason: reason ?? null });
  });
}

export async function adminSetPassword(ctx: Ctx, id: string, password?: string) {
  assertCan(ctx, 'team.manage');
  const user = (await reader(ctx).query<{ username: string }>('SELECT username FROM users WHERE id = $1', [id])).rows[0];
  if (!user) throw notFound('المستخدم');
  const pw = password ?? (await temporaryPassword(reader(ctx)));
  await checkPasswordPolicy(reader(ctx), pw, user.username);
  const hash = await hashPassword(pw);
  await inTx(ctx, async (tx, c) => {
    await tx.query('UPDATE users SET password_hash = $2, must_change_password = true, failed_login_count = 0, locked_until = NULL WHERE id = $1', [id, hash]);
    await revokeUserSessions(tx, id);
    await audit(c, { action: 'user.admin_set_password', entityType: 'users', entityId: id });
  });
  return { temporaryPassword: password ? null : pw };
}

// ───────────────────────── roles ─────────────────────────
export async function listRoles(ctx: Ctx) {
  if (!ctx.actor || !(can(ctx.actor, 'roles.manage') || can(ctx.actor, 'team.manage'))) throw forbidden();
  const q = reader(ctx);
  const roles = (await q.query<{ id: string; key: string; name_ar: string; description: string | null; is_system: boolean; users: number }>(
    `SELECT r.id, r.key, r.name_ar, r.description, r.is_system, (SELECT count(*)::int FROM user_roles ur WHERE ur.role_id = r.id) AS users FROM roles r ORDER BY r.is_system DESC, r.name_ar`)).rows;
  const perms = (await q.query<{ role_id: string; permission_key: string }>('SELECT role_id, permission_key FROM role_permissions')).rows;
  return roles.map((r) => ({ ...r, permissions: perms.filter((p) => p.role_id === r.id).map((p) => p.permission_key) }));
}

export async function saveRole(ctx: Ctx, input: { key: string; name: string; description?: string; permissions: string[] }) {
  assertCan(ctx, 'roles.manage');
  const key = input.key.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,30}$/.test(key)) throw badRequest('INVALID_ROLE_KEY', 'مفتاح الدور: أحرف إنجليزية صغيرة وأرقام و _');
  for (const p of input.permissions) if (!ALL_PERMISSION_KEYS.includes(p)) throw badRequest('UNKNOWN_PERMISSION', `صلاحية غير معروفة: ${p}`);
  const existing = (await reader(ctx).query<{ id: string }>('SELECT id FROM roles WHERE key = $1', [key])).rows[0];
  if (key === 'admin') throw conflict('ADMIN_ROLE_FIXED', 'دور الإدارة يملك كل الصلاحيات ولا يُعدَّل');
  const current = existing ? (await reader(ctx).query<{ permission_key: string }>('SELECT permission_key FROM role_permissions WHERE role_id = $1', [existing.id])).rows.map((r) => r.permission_key) : [];
  await assertGrantable(ctx, input.permissions.filter((p) => !current.includes(p))); // may only ADD permissions you hold yourself
  return inTx(ctx, async (tx, c) => {
    const row = (
      await tx.query<{ id: string }>(
        `INSERT INTO roles(key, name_ar, description) VALUES ($1,$2,$3)
         ON CONFLICT (key) DO UPDATE SET name_ar = EXCLUDED.name_ar, description = EXCLUDED.description RETURNING id`,
        [key, input.name.trim(), input.description ?? null],
      )
    ).rows[0];
    await tx.query('DELETE FROM role_permissions WHERE role_id = $1', [row.id]);
    for (const p of new Set(input.permissions)) await tx.query('INSERT INTO role_permissions(role_id, permission_key) VALUES ($1,$2)', [row.id, p]);
    // users holding this role get a fresh session so the change takes effect immediately
    await tx.query(`UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM user_roles WHERE role_id = $1)`, [row.id]);
    await audit(c, { action: 'role.save', entityType: 'roles', entityId: row.id, after: { key, permissions: input.permissions } });
    return row.id;
  });
}

export async function deleteRole(ctx: Ctx, key: string) {
  assertCan(ctx, 'roles.manage');
  await inTx(ctx, async (tx) => {
    const r = (await tx.query<{ id: string; is_system: boolean }>('SELECT id, is_system FROM roles WHERE key = $1', [key])).rows[0];
    if (!r) throw notFound('الدور');
    if (r.is_system) throw conflict('SYSTEM_ROLE', 'لا يمكن حذف دور أساسي');
    const used = (await tx.query('SELECT 1 FROM user_roles WHERE role_id = $1 LIMIT 1', [r.id])).rowCount;
    if (used) throw conflict('ROLE_IN_USE', 'الدور مُسند لموظفين. انقلهم إلى دور آخر أولاً');
    await tx.query('DELETE FROM roles WHERE id = $1', [r.id]);
  });
}

export const systemCtx = (db: Db) => makeCtx(db, null);
