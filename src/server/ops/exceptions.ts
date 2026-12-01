import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { contains, orderBy, pageOf, paged, Where, isUuid, type PageInput } from '../common';
import { badRequest, conflict, notFound } from '../errors';
import { refreshOrder } from '../orders/status';
import { scopeOrders, visibleOrder } from '../orders/service';

export const EXCEPTION_TYPES = {
  supplier_delay: 'تأخر المورد',
  out_of_stock: 'نفاد المخزون',
  shortage: 'نقص كمية',
  damage: 'تلف',
  partial_arrival: 'وصول جزئي',
  delivery_failed: 'فشل محاولة توصيل',
  return: 'مرتجع',
  complaint: 'شكوى',
  other: 'أخرى',
} as const;
export type ExceptionType = keyof typeof EXCEPTION_TYPES;
export const EXCEPTION_STATUS_AR = { open: 'مفتوحة', resolved: 'مُعالَجة', dismissed: 'مُهمَلة' } as const;

export interface ExceptionFilters extends PageInput {
  status?: string;
  type?: string;
  orderId?: string;
  q?: string;
  sort?: string;
  dir?: string;
}

/** Exceptions follow order visibility: staff only see the exceptions of orders they may see. */
export async function listExceptions(ctx: Ctx, f: ExceptionFilters = {}) {
  const a = ctx.actor;
  if (!a || !(can(a, 'exceptions.manage') || can(a, 'orders.view_all') || can(a, 'orders.view_assigned'))) assertCan(ctx, 'exceptions.manage');
  const pg = pageOf(f);
  const w = new Where();
  scopeOrders(ctx, w, 'o');
  if (f.status) w.add('x.status = ?', f.status);
  if (f.type) w.add('x.type = ?', f.type);
  if (f.orderId) w.add('x.order_id = ?', f.orderId);
  if (f.q?.trim()) w.add('(o.ref ILIKE ? OR x.description ILIKE ?)', contains(f.q), contains(f.q));
  const from = 'FROM exceptions x JOIN orders o ON o.id = x.order_id LEFT JOIN users u ON u.id = x.opened_by';
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n ${from} ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { created: 'x.created_at', priority: 'x.priority' }, 'x.created_at');
  const rows = (
    await q.query<any>(
      `SELECT x.id, x.order_id, o.ref AS order_ref, x.order_item_id, x.package_id, x.shipment_id, x.type, x.status, x.priority, x.qty, x.description, x.resolution,
              x.created_at, x.resolved_at, u.full_name AS opened_by_name
         ${from} ${w.sql} ORDER BY CASE x.status WHEN 'open' THEN 0 ELSE 1 END, ${order}, x.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows.map((r) => ({ ...r, typeLabel: EXCEPTION_TYPES[r.type as ExceptionType], statusLabel: EXCEPTION_STATUS_AR[r.status as keyof typeof EXCEPTION_STATUS_AR] }));
  return paged(rows, total, pg);
}

export interface OpenExceptionInput {
  orderId: string;
  type: ExceptionType;
  description: string;
  orderItemId?: string | null;
  packageId?: string | null;
  shipmentId?: string | null;
  qty?: number | null;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
}

export async function openException(ctx: Ctx, input: OpenExceptionInput) {
  assertCan(ctx, 'exceptions.manage');
  if (!(input.type in EXCEPTION_TYPES)) throw badRequest('INVALID_TYPE', 'نوع الحالة الاستثنائية غير صالح');
  if (!input.description?.trim()) throw badRequest('DESCRIPTION_REQUIRED', 'وصف الحالة مطلوب');
  if (!isUuid(input.orderId)) throw notFound('الطلب');
  return inTx(ctx, async (tx, c) => {
    await visibleOrder(c, input.orderId, { lock: true });
    if (input.orderItemId) {
      const ok = (await tx.query('SELECT 1 FROM order_items WHERE id = $1 AND order_id = $2', [input.orderItemId, input.orderId])).rowCount;
      if (!ok) throw badRequest('INVALID_ITEM', 'البند لا يتبع هذا الطلب');
    }
    const r = await tx.query<{ id: string }>(
      `INSERT INTO exceptions(order_id, order_item_id, package_id, shipment_id, type, priority, qty, description, opened_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [input.orderId, input.orderItemId ?? null, input.packageId ?? null, input.shipmentId ?? null, input.type, input.priority ?? 'high', input.qty ?? null, input.description.trim(), c.actor!.id],
    );
    await audit(c, { action: 'exception.open', entityType: 'exceptions', entityId: r.rows[0].id, after: { type: input.type, orderId: input.orderId } });
    return { id: r.rows[0].id };
  });
}

export async function resolveException(ctx: Ctx, id: string, input: { resolution: string; dismiss?: boolean }) {
  assertCan(ctx, 'exceptions.manage');
  if (!isUuid(id)) throw notFound('الحالة');
  if (!input.resolution?.trim()) throw badRequest('RESOLUTION_REQUIRED', 'اكتب كيف عولجت الحالة');
  return inTx(ctx, async (tx, c) => {
    const x = (await tx.query<{ order_id: string; status: string }>('SELECT order_id, status FROM exceptions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!x) throw notFound('الحالة');
    await visibleOrder(c, x.order_id); // 404 when the order is not visible to the actor
    if (x.status !== 'open') return { id, status: x.status, alreadyApplied: true };
    const status = input.dismiss ? 'dismissed' : 'resolved';
    await tx.query('UPDATE exceptions SET status = $2, resolution = $3, resolved_by = $4, resolved_at = $5, updated_at = now() WHERE id = $1', [id, status, input.resolution.trim(), c.actor!.id, c.now()]);
    await audit(c, { action: `exception.${status}`, entityType: 'exceptions', entityId: id, reason: input.resolution.trim() });
    await refreshOrder(tx, x.order_id, { actorId: c.actor!.id, now: c.now() });
    return { id, status, alreadyApplied: false };
  });
}

export async function reopenException(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'exceptions.manage');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب إعادة الفتح مطلوب');
  return inTx(ctx, async (tx, c) => {
    const x = (await tx.query<{ order_id: string; status: string }>('SELECT order_id, status FROM exceptions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!x) throw notFound('الحالة');
    await visibleOrder(c, x.order_id);
    if (x.status === 'open') throw conflict('ALREADY_OPEN', 'الحالة مفتوحة أصلاً');
    await tx.query("UPDATE exceptions SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = now() WHERE id = $1", [id]);
    await audit(c, { action: 'exception.reopen', entityType: 'exceptions', entityId: id, reason: reason.trim() });
    return { id };
  });
}
