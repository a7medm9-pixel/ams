import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { bump, contains, lockRow, orderBy, pageOf, paged, Where, type PageInput } from '../common';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { phoneSearchPattern, requirePhone } from '../phone';

export interface CustomerInput {
  fullName: string;
  phone: string;
  whatsappPhone?: string | null;
  classification?: 'individual' | 'wholesale' | 'vip';
  marketingConsent?: boolean;
  contactPreference?: 'whatsapp' | 'call' | 'sms';
  internalNotes?: string | null;
  assignedSalesId?: string | null;
  source?: string | null;
}

export interface CustomerRow {
  id: string;
  phone: string;
  full_name: string;
  whatsapp_phone: string | null;
  classification: string | null;
  marketing_consent: boolean;
  contact_preference: string;
  internal_notes: string | null;
  assigned_sales_id: string | null;
  source: string | null;
  version: number;
  created_at: Date;
}

/** Internal fields (classification, notes) are only visible with customers.view_internal. */
function redact<T extends Record<string, any>>(ctx: Ctx, c: T): T {
  if (can(ctx.actor, 'customers.view_internal')) return c;
  return { ...c, classification: null, internal_notes: null, assigned_sales_id: null };
}

export async function createCustomer(ctx: Ctx, input: CustomerInput) {
  assertCan(ctx, 'customers.edit');
  const phone = requirePhone(input.phone);
  const wa = input.whatsappPhone ? requirePhone(input.whatsappPhone) : null;
  if (!input.fullName.trim()) throw badRequest('NAME_REQUIRED', 'اسم العميل مطلوب');
  return inTx(ctx, async (tx) => {
    const dup = (await tx.query<{ id: string; full_name: string }>('SELECT id, full_name FROM customers WHERE phone = $1 AND merged_into_id IS NULL', [phone])).rows[0];
    if (dup) throw conflict('DUPLICATE_PHONE', `يوجد عميل بنفس رقم الهاتف: ${dup.full_name}`, { existingId: dup.id });
    const internal = can(ctx.actor, 'customers.view_internal');
    const r = await tx.query<{ id: string }>(
      `INSERT INTO customers(phone, full_name, whatsapp_phone, classification, marketing_consent, contact_preference, internal_notes, assigned_sales_id, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        phone, input.fullName.trim(), wa, internal ? (input.classification ?? 'individual') : 'individual', !!input.marketingConsent,
        input.contactPreference ?? 'whatsapp', internal ? input.internalNotes ?? null : null, input.assignedSalesId ?? null, input.source ?? null, ctx.actor!.id,
      ],
    );
    return { id: r.rows[0].id, phone };
  });
}

export async function updateCustomer(ctx: Ctx, id: string, patch: Partial<CustomerInput>, expectedVersion?: number) {
  assertCan(ctx, 'customers.edit');
  return inTx(ctx, async (tx) => {
    await lockRow(tx, 'customers', id, expectedVersion);
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (patch.fullName !== undefined) set('full_name', patch.fullName.trim());
    if (patch.phone !== undefined) {
      const p = requirePhone(patch.phone);
      const dup = (await tx.query('SELECT 1 FROM customers WHERE phone = $1 AND id <> $2 AND merged_into_id IS NULL', [p, id])).rowCount;
      if (dup) throw conflict('DUPLICATE_PHONE', 'رقم الهاتف مستخدم لعميل آخر');
      set('phone', p);
    }
    if (patch.whatsappPhone !== undefined) set('whatsapp_phone', patch.whatsappPhone ? requirePhone(patch.whatsappPhone) : null);
    if (patch.marketingConsent !== undefined) set('marketing_consent', patch.marketingConsent);
    if (patch.contactPreference !== undefined) set('contact_preference', patch.contactPreference);
    if (patch.source !== undefined) set('source', patch.source);
    if (can(ctx.actor, 'customers.view_internal')) {
      if (patch.classification !== undefined) set('classification', patch.classification);
      if (patch.internalNotes !== undefined) set('internal_notes', patch.internalNotes);
      if (patch.assignedSalesId !== undefined) set('assigned_sales_id', patch.assignedSalesId);
    } else if (patch.classification !== undefined || patch.internalNotes !== undefined || patch.assignedSalesId !== undefined) {
      throw forbidden('لا تملك صلاحية تعديل التصنيف أو الملاحظات الداخلية');
    }
    if (sets.length) {
      vals.push(id);
      await tx.query(`UPDATE customers SET ${sets.join(', ')}, version = version + 1 WHERE id = $${vals.length}`, vals);
    }
  });
}

export interface CustomerFilters extends PageInput {
  q?: string;
  classification?: string;
  sort?: string;
  dir?: string;
}

export async function listCustomers(ctx: Ctx, f: CustomerFilters = {}) {
  assertCan(ctx, 'customers.view');
  const pg = pageOf(f);
  const w = new Where().add('c.merged_into_id IS NULL');
  if (f.q?.trim()) {
    const term = contains(f.q);
    w.add(`(c.full_name ILIKE ${w.p(term)} OR c.phone LIKE ${w.p(phoneSearchPattern(f.q) ?? '%__none__%')})`);
  }
  if (f.classification && can(ctx.actor, 'customers.view_internal')) w.add('c.classification = ?', f.classification);
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM customers c ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { name: 'c.full_name', created: 'c.created_at', orders: 'order_count' }, 'c.created_at');
  const rows = (
    await q.query<CustomerRow & { order_count: number }>(
      `SELECT c.*, (SELECT count(*)::int FROM orders o WHERE o.customer_id = c.id AND NOT o.is_draft) AS order_count
         FROM customers c ${w.sql} ORDER BY ${order}, c.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows.map((r) => redact(ctx, r)), total, pg);
}

export async function getCustomer(ctx: Ctx, id: string) {
  assertCan(ctx, 'customers.view');
  const q = reader(ctx);
  const c = (await q.query<CustomerRow & { merged_into_id: string | null }>('SELECT * FROM customers WHERE id = $1', [id])).rows[0];
  if (!c) throw notFound('العميل');
  const addresses = (await q.query('SELECT * FROM customer_addresses WHERE customer_id = $1 ORDER BY is_default DESC, created_at', [id])).rows;
  // orders limited by the viewer's own order visibility
  const viewAll = can(ctx.actor, 'orders.view_all');
  const viewMine = can(ctx.actor, 'orders.view_assigned');
  const orders = viewAll || viewMine
    ? (
        await q.query(
          `SELECT id, ref, derived_status, payment_status, created_at, service_type, is_draft FROM orders
            WHERE customer_id = $1 AND ($2::boolean OR sales_id = $3) ORDER BY created_at DESC LIMIT 50`,
          [id, viewAll, ctx.actor!.id],
        )
      ).rows
    : [];
  return { customer: redact(ctx, c), addresses, orders };
}

export async function saveAddress(
  ctx: Ctx,
  customerId: string,
  a: { id?: string; label?: string; governorate?: string; area?: string; addressLine?: string; notes?: string; isDefault?: boolean },
) {
  assertCan(ctx, 'customers.edit');
  return inTx(ctx, async (tx) => {
    if (!(await tx.query('SELECT 1 FROM customers WHERE id = $1', [customerId])).rowCount) throw notFound('العميل');
    if (a.isDefault) await tx.query('UPDATE customer_addresses SET is_default = false WHERE customer_id = $1', [customerId]);
    if (a.id) {
      const r = await tx.query(
        `UPDATE customer_addresses SET label=$3, governorate=$4, area=$5, address_line=$6, notes=$7, is_default=COALESCE($8, is_default)
          WHERE id=$1 AND customer_id=$2`,
        [a.id, customerId, a.label ?? null, a.governorate ?? null, a.area ?? null, a.addressLine ?? null, a.notes ?? null, a.isDefault ?? null],
      );
      if (!r.rowCount) throw notFound('العنوان');
      return { id: a.id };
    }
    const first = !(await tx.query('SELECT 1 FROM customer_addresses WHERE customer_id = $1', [customerId])).rowCount;
    const r = await tx.query<{ id: string }>(
      `INSERT INTO customer_addresses(customer_id, label, governorate, area, address_line, notes, is_default) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [customerId, a.label ?? null, a.governorate ?? null, a.area ?? null, a.addressLine ?? null, a.notes ?? null, a.isDefault ?? first],
    );
    return { id: r.rows[0].id };
  });
}

export async function deleteAddress(ctx: Ctx, customerId: string, addressId: string) {
  assertCan(ctx, 'customers.edit');
  await inTx(ctx, async (tx) => {
    const inUse = (await tx.query('SELECT 1 FROM orders WHERE address_id = $1 LIMIT 1', [addressId])).rowCount;
    if (inUse) throw conflict('ADDRESS_IN_USE', 'العنوان مرتبط بطلبات سابقة ولا يمكن حذفه');
    const r = await tx.query('DELETE FROM customer_addresses WHERE id = $1 AND customer_id = $2', [addressId, customerId]);
    if (!r.rowCount) throw notFound('العنوان');
  });
}

/** Possible duplicates for the merge screen: same name (case/space-insensitive) or phone sharing the last 8 digits. */
export async function findDuplicateCandidates(ctx: Ctx) {
  assertCan(ctx, 'customers.merge');
  return (
    await reader(ctx).query(
      `SELECT a.id AS a_id, a.full_name AS a_name, a.phone AS a_phone, b.id AS b_id, b.full_name AS b_name, b.phone AS b_phone
         FROM customers a JOIN customers b ON a.id < b.id AND a.merged_into_id IS NULL AND b.merged_into_id IS NULL
          AND (lower(regexp_replace(a.full_name, '\\s+', ' ', 'g')) = lower(regexp_replace(b.full_name, '\\s+', ' ', 'g'))
               OR right(a.phone, 8) = right(b.phone, 8))
        ORDER BY a.full_name LIMIT 200`,
    )
  ).rows;
}

/** Merges `sourceId` into `targetId`: orders, deliveries, tasks, notifications and addresses move; the source is retired (kept for audit). */
export async function mergeCustomers(ctx: Ctx, sourceId: string, targetId: string, reason: string) {
  assertCan(ctx, 'customers.merge');
  if (sourceId === targetId) throw badRequest('SAME_CUSTOMER', 'لا يمكن دمج العميل مع نفسه');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الدمج مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const [s, t] = await Promise.all([lockRow(tx, 'customers', sourceId), lockRow(tx, 'customers', targetId)]);
    if (s.merged_into_id || t.merged_into_id) throw conflict('ALREADY_MERGED', 'أحد العميلين مدموج مسبقاً');
    const moved = {
      orders: (await tx.query('UPDATE orders SET customer_id = $2 WHERE customer_id = $1', [sourceId, targetId])).rowCount,
      deliveries: (await tx.query('UPDATE deliveries SET customer_id = $2 WHERE customer_id = $1', [sourceId, targetId])).rowCount,
      addresses: (await tx.query('UPDATE customer_addresses SET customer_id = $2, is_default = false WHERE customer_id = $1', [sourceId, targetId])).rowCount,
    };
    await tx.query('UPDATE tasks SET customer_id = $2 WHERE customer_id = $1', [sourceId, targetId]);
    await tx.query('UPDATE notifications SET customer_id = $2 WHERE customer_id = $1', [sourceId, targetId]);
    await tx.query(`UPDATE customers SET merged_into_id = $2, internal_notes = COALESCE(internal_notes || E'\\n', '') || $3, version = version + 1 WHERE id = $1`, [
      sourceId, targetId, `[مدموج في ${t.full_name} بتاريخ ${c.now().toISOString().slice(0, 10)}]`,
    ]);
    await bump(tx, 'customers', targetId);
    await audit(c, { action: 'customer.merge', entityType: 'customers', entityId: targetId, before: { sourceId, sourcePhone: s.phone }, after: moved, reason });
    return moved;
  });
}

export { contains };
