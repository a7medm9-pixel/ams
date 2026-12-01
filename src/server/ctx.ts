import { randomUUID } from 'node:crypto';
import { setAuditContext, type Db, type Queryable, type Tx } from './db';
import { forbidden } from './errors';

export interface Actor {
  id: string;
  username: string;
  fullName: string;
  roles: string[];
  permissions: ReadonlySet<string>;
  warehouseIds: string[];
  shipmentIds: string[];
  timezone: string;
  language: string;
  mfaVerified: boolean;
}

export interface Ctx {
  db: Db;
  tx?: Tx;
  actor: Actor | null;
  now: () => Date;
  requestId: string;
  ip?: string;
  userAgent?: string;
  reason?: string;
}

export function makeCtx(db: Db, actor: Actor | null = null, extra: Partial<Ctx> = {}): Ctx {
  return { db, actor, now: () => new Date(), requestId: randomUUID(), ...extra };
}

/** Runs `fn` in a transaction (reusing the caller's when nested) with the audit context set for the DB triggers. */
export async function inTx<T>(ctx: Ctx, fn: (tx: Tx, c: Ctx) => Promise<T>): Promise<T> {
  if (ctx.tx) return fn(ctx.tx, ctx);
  return ctx.db.tx(async (tx) => {
    await setAuditContext(tx, {
      actorId: ctx.actor?.id,
      actorName: ctx.actor ? ctx.actor.fullName : 'system',
      ip: ctx.ip,
      requestId: ctx.requestId,
      reason: ctx.reason,
    });
    return fn(tx, { ...ctx, tx });
  });
}

/** Read-only convenience: use the open transaction if any, else the pool. */
export const reader = (ctx: Ctx): Queryable => ctx.tx ?? ctx.db;

export const can = (actor: Actor | null | undefined, perm: string): boolean => !!actor && actor.permissions.has(perm);
export const canAny = (actor: Actor | null | undefined, perms: string[]): boolean => perms.some((p) => can(actor, p));

export function assertCan(ctx: Ctx, perm: string | string[]): Actor {
  const a = ctx.actor;
  const perms = Array.isArray(perm) ? perm : [perm];
  if (!a || !perms.some((p) => a.permissions.has(p))) throw forbidden();
  return a;
}

export function requireActor(ctx: Ctx): Actor {
  if (!ctx.actor) throw forbidden('يلزم مستخدم مسجّل');
  return ctx.actor;
}

/** Explicit audit entry for semantic events that row triggers cannot express (login, close, merge, export …). */
export async function audit(
  ctx: Ctx,
  e: { action: string; entityType: string; entityId?: string | null; before?: unknown; after?: unknown; reason?: string | null },
) {
  await reader(ctx).query(
    `INSERT INTO audit_logs(actor_id, actor_name, action, entity_type, entity_id, before, after, reason, ip, request_id)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10)`,
    [
      ctx.actor?.id ?? null,
      ctx.actor?.fullName ?? 'system',
      e.action,
      e.entityType,
      e.entityId ?? null,
      e.before === undefined ? null : JSON.stringify(e.before),
      e.after === undefined ? null : JSON.stringify(e.after),
      e.reason ?? ctx.reason ?? null,
      ctx.ip ?? null,
      ctx.requestId,
    ],
  );
}
