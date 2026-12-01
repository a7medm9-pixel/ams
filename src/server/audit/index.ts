import { assertCan, reader, type Ctx } from '../ctx';
import { dayRange } from '../dates';
import { badRequest, notFound } from '../errors';
import { Where, contains, likeEscape, orderBy, pageOf, paged, type PageInput } from '../common';

export interface AuditFilters extends PageInput {
  q?: string;
  entityType?: string;
  entityId?: string;
  actorId?: string;
  /** exact action or a prefix ending with "." (e.g. "order."); several may be given comma-separated ("order.,payment.reverse") */
  action?: string;
  from?: string;
  to?: string;
  sort?: string;
  dir?: string;
}

/** The audit trail (who / what / when / why). Read-only: the table itself rejects updates and deletes at database level. */
export async function listAudit(ctx: Ctx, f: AuditFilters = {}) {
  assertCan(ctx, 'audit.view');
  const q = reader(ctx);
  const pg = pageOf(f, 50, 200);
  const { lo, hi } = await dayRange(q, f.from, f.to);
  const w = new Where();
  if (f.entityType) w.add('a.entity_type = ?', f.entityType);
  if (f.entityId) w.add('a.entity_id = ?', f.entityId);
  if (f.actorId) w.add('a.actor_id = ?', f.actorId);
  const actions = (f.action ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (actions.length > 20) throw badRequest('TOO_MANY_ACTIONS', 'يمكن اختيار 20 عملية أو مجموعة كحد أقصى');
  if (actions.length) {
    const sql = actions.map((x) => (x.endsWith('.') ? 'a.action LIKE ?' : 'a.action = ?'));
    w.add(`(${sql.join(' OR ')})`, ...actions.map((x) => (x.endsWith('.') ? likeEscape(x) + '%' : x)));
  }
  if (lo) w.add('a.at >= ?', lo);
  if (hi) w.add('a.at < ?', hi);
  if (f.q?.trim()) w.add('(a.actor_name ILIKE ? OR a.action ILIKE ? OR a.entity_type ILIKE ? OR a.entity_id = ? OR a.reason ILIKE ?)', contains(f.q), contains(f.q), contains(f.q), f.q.trim(), contains(f.q));
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs a ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { at: 'a.at', action: 'a.action', actor: 'a.actor_name' }, 'a.at');
  const rows = (
    await q.query<any>(
      `SELECT a.id, a.at, a.actor_id, a.actor_name, a.action, a.entity_type, a.entity_id, a.reason, a.ip, a.request_id,
              (a.before IS NOT NULL OR a.after IS NOT NULL) AS has_changes
         FROM audit_logs a ${w.sql} ORDER BY ${order}, a.id DESC LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}

export async function getAuditEntry(ctx: Ctx, id: number) {
  assertCan(ctx, 'audit.view');
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('INVALID_ID', 'معرّف غير صالح');
  const r = (await reader(ctx).query<any>('SELECT * FROM audit_logs WHERE id = $1', [id])).rows[0];
  if (!r) throw notFound('السجل');
  return r;
}

export async function listLoginEvents(ctx: Ctx, f: PageInput & { q?: string; userId?: string; success?: boolean; from?: string; to?: string } = {}) {
  assertCan(ctx, 'audit.view');
  const q = reader(ctx);
  const pg = pageOf(f, 50, 200);
  const { lo, hi } = await dayRange(q, f.from, f.to);
  const w = new Where();
  if (f.userId) w.add('e.user_id = ?', f.userId);
  if (f.success !== undefined) w.add('e.success = ?', f.success);
  if (f.q?.trim()) w.add('(e.username ILIKE ? OR u.full_name ILIKE ? OR e.ip ILIKE ?)', contains(f.q), contains(f.q), contains(f.q));
  if (lo) w.add('e.at >= ?', lo);
  if (hi) w.add('e.at < ?', hi);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM login_events e LEFT JOIN users u ON u.id = e.user_id ${w.sql}`, w.params)).rows[0].n;
  const rows = (
    await q.query<any>(
      `SELECT e.id, e.at, e.user_id, e.username, u.full_name, e.success, e.reason, e.ip, e.user_agent
         FROM login_events e LEFT JOIN users u ON u.id = e.user_id ${w.sql} ORDER BY e.at DESC, e.id DESC LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}
