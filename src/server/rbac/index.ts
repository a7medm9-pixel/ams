import type { Queryable } from '../db';
import type { Actor } from '../ctx';

/** Loads the effective permissions of a user: role grants ± per-user overrides (deny wins). */
export async function loadActor(q: Queryable, userId: string, mfaVerified = true): Promise<Actor | null> {
  const u = (
    await q.query<{ id: string; username: string; full_name: string; timezone: string; language: string; is_active: boolean }>(
      'SELECT id, username, full_name, timezone, language, is_active FROM users WHERE id = $1',
      [userId],
    )
  ).rows[0];
  if (!u || !u.is_active) return null;
  const roles = (
    await q.query<{ key: string }>('SELECT r.key FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1', [userId])
  ).rows.map((r) => r.key);
  const perms = new Set(
    (
      await q.query<{ permission_key: string }>(
        `SELECT DISTINCT rp.permission_key FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = $1`,
        [userId],
      )
    ).rows.map((r) => r.permission_key),
  );
  const overrides = (
    await q.query<{ permission_key: string; effect: 'allow' | 'deny' }>(
      'SELECT permission_key, effect FROM user_permission_overrides WHERE user_id = $1',
      [userId],
    )
  ).rows;
  for (const o of overrides) if (o.effect === 'allow') perms.add(o.permission_key);
  for (const o of overrides) if (o.effect === 'deny') perms.delete(o.permission_key);
  const scopes = (
    await q.query<{ scope_type: string; scope_id: string }>('SELECT scope_type, scope_id FROM user_scopes WHERE user_id = $1', [userId])
  ).rows;
  return {
    id: u.id,
    username: u.username,
    fullName: u.full_name,
    roles,
    permissions: perms,
    warehouseIds: scopes.filter((s) => s.scope_type === 'warehouse').map((s) => s.scope_id),
    shipmentIds: scopes.filter((s) => s.scope_type === 'shipment').map((s) => s.scope_id),
    timezone: u.timezone,
    language: u.language,
    mfaVerified,
  };
}

/**
 * SQL predicate: user `alias` effectively holds the permission bound to placeholder `param` (a role grant or an "allow" override,
 * unless a "deny" override removes it) — the same rule loadActor applies in memory.
 */
export const holdsPermissionSql = (alias: string, param: string) =>
  `((EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = ${alias}.id AND rp.permission_key = ${param})
     OR EXISTS (SELECT 1 FROM user_permission_overrides upo WHERE upo.user_id = ${alias}.id AND upo.permission_key = ${param} AND upo.effect = 'allow'))
    AND NOT EXISTS (SELECT 1 FROM user_permission_overrides upd WHERE upd.user_id = ${alias}.id AND upd.permission_key = ${param} AND upd.effect = 'deny'))`;

export async function isActiveUserWith(q: Queryable, userId: string, permission: string): Promise<boolean> {
  const r = await q.query(`SELECT 1 FROM users u WHERE u.id = $1 AND u.is_active AND ${holdsPermissionSql('u', '$2')}`, [userId, permission]);
  return (r.rowCount ?? 0) > 0;
}
