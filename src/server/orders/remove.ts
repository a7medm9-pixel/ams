import { createHash } from 'node:crypto';
import { D } from '@/lib/money';
import { assertCan, audit, inTx, type Ctx } from '../ctx';
import type { Tx } from '../db';
import { badRequest, conflict, unprocessable } from '../errors';
import { boxBalances } from '../finance/cashbox';
import { afterPackagesRemoved } from '../logistics/shipments';
import { backupConfigFromEnv, runScheduledBackup } from '../ops/backup-job';
import { visibleOrder } from './service';

/**
 * Deletes an order for good (a trial order, or one entered by mistake) — unlike a cancellation, which keeps it in the lists and the reports.
 *
 * One rule decides what goes: whatever exists only because of this order goes with it; whatever other orders share stays theirs and loses only
 * this order's part. So a shipment that carries nothing else is deleted with its expenses, and a shared one keeps them.
 *
 * The preview IS the deletion, rolled back: what the management reads before confirming is exactly what will happen, checked by the same guards.
 * Every deleted row is written to the audit log by the database, and a fresh backup is made first where backups are configured.
 */

export interface DeleteGroup {
  key: 'payments' | 'purchases' | 'supplier_payments' | 'packages' | 'receipts' | 'shipments' | 'expenses' | 'deliveries' | 'settlements' | 'photos' | 'files' | 'messages' | 'tasks' | 'exceptions';
  count: number;
  refs?: string[];
  totals?: { currency: string; amount: string }[];
}
export interface BoxChange {
  name: string;
  lines: { currency: string; before: string; after: string }[];
  /** the last count of this box that included the deleted money */
  countedIn: string | null;
}
export interface DeletePreview {
  ref: string;
  customer: { name: string; deletable: boolean };
  /** reasons why it cannot be deleted now (nothing else is filled in then) */
  blockers: string[];
  deleted: DeleteGroup[];
  /** shared with other orders: they stay, without this order's part */
  kept: { kind: 'purchase' | 'package' | 'shipment' | 'delivery' | 'settlement'; ref: string }[];
  boxes: BoxChange[];
  /** identifies this exact list: the deletion is refused if anything changed after it was read */
  token: string;
}

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const ANY = 'ANY($1::uuid[])';

/** What the order touches. "own" = no other order has a part in it. */
async function scopeOf(tx: Tx, orderId: string) {
  const all = async <T = any>(sql: string, ...p: unknown[]) => (await tx.query<any>(sql, p)).rows as T[];
  const items = ids(await all('SELECT id FROM order_items WHERE order_id = $1', orderId));
  type R = { id: string; ref: string; own: boolean };
  const purchases = await all<R>(
    `SELECT p.id, p.ref, NOT EXISTS (SELECT 1 FROM purchase_items x WHERE x.purchase_id = p.id AND x.order_item_id <> ALL($1::uuid[])) AS own
       FROM purchases p WHERE EXISTS (SELECT 1 FROM purchase_items x WHERE x.purchase_id = p.id AND x.order_item_id = ${ANY}) ORDER BY p.ref FOR UPDATE`, items);
  const packages = await all<R>(
    `SELECT p.id, p.code AS ref, NOT EXISTS (SELECT 1 FROM package_items x WHERE x.package_id = p.id AND x.order_item_id <> ALL($1::uuid[])) AS own
       FROM packages p WHERE EXISTS (SELECT 1 FROM package_items x WHERE x.package_id = p.id AND x.order_item_id = ${ANY}) ORDER BY p.code FOR UPDATE`, items);
  const ownPackages = ids(packages.filter((p) => p.own));
  const shipments = await all<R & { financial_status: string }>(
    `SELECT s.id, s.ref, s.financial_status,
            NOT EXISTS (SELECT 1 FROM shipment_packages x WHERE x.shipment_id = s.id AND x.package_id <> ALL($2::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.slice_shipment_id = s.id AND e.owner_order_id <> $3) AS own
       FROM shipments s WHERE EXISTS (SELECT 1 FROM shipment_packages x WHERE x.shipment_id = s.id AND x.package_id = ${ANY}) ORDER BY s.ref FOR UPDATE`,
    ids(packages), ownPackages, orderId);
  const deliveries = await all<R & { status: string }>(
    `SELECT d.id, d.ref, d.status, NOT EXISTS (SELECT 1 FROM delivery_items x WHERE x.delivery_id = d.id AND x.order_item_id <> ALL($1::uuid[])) AS own
       FROM deliveries d WHERE EXISTS (SELECT 1 FROM delivery_items x WHERE x.delivery_id = d.id AND x.order_item_id = ${ANY}) ORDER BY d.ref FOR UPDATE`, items);
  const payments = ids(await all('SELECT id FROM payments WHERE order_id = $1 FOR UPDATE', orderId));
  const settlements = await all<R & { closing: string | null }>(
    `SELECT s.id, s.ref, NOT EXISTS (SELECT 1 FROM settlement_items x WHERE x.settlement_id = s.id AND x.payment_id <> ALL($1::uuid[])) AS own,
            (SELECT k.ref FROM cash_closings k WHERE k.settlement_id = s.id LIMIT 1) AS closing
       FROM settlements s WHERE EXISTS (SELECT 1 FROM settlement_items x WHERE x.settlement_id = s.id AND x.payment_id = ${ANY}) ORDER BY s.ref FOR UPDATE`, payments);
  // a settlement made by a box closing stays with it, even when nothing is left in it: a closing is permanent
  for (const s of settlements) s.own = s.own && !s.closing;
  const own = <T extends R>(rows: T[]) => ids(rows.filter((r) => r.own));
  return { items, purchases, packages, shipments, deliveries, payments, settlements, own };
}
type Scope = Awaited<ReturnType<typeof scopeOf>>;

async function blockersOf(tx: Tx, orderId: string, s: Scope): Promise<string[]> {
  const out: string[] = [];
  for (const x of s.shipments) if (!x.own && x.financial_status === 'closed') out.push(`الشحنة ${x.ref} مغلقة مالياً وفيها طلبات أخرى. أعد فتحها أولاً.`);
  for (const x of s.deliveries) if (!x.own && ['assigned', 'out'].includes(x.status)) out.push(`التوصيلة ${x.ref} لم تنتهِ وفيها طلبات أخرى. ألغِها أولاً ثم أعد إنشاءها بلا هذا الطلب.`);
  const runs = (
    await tx.query<{ ref: string; status: string }>(
      `SELECT DISTINCT r.ref, r.status FROM commission_lines l JOIN commission_runs r ON r.id = l.run_id
        WHERE r.status <> 'void' AND (l.order_id = $1 OR l.order_item_id = ANY($2::uuid[]) OR l.shipment_id = ANY($3::uuid[]) OR l.delivery_id = ANY($4::uuid[])) ORDER BY r.ref`,
      [orderId, s.items, s.own(s.shipments), s.own(s.deliveries)],
    )
  ).rows;
  for (const r of runs) out.push(r.status === 'paid' ? `الطلب داخل في كشف العمولات ${r.ref} المصروف، فلا يمكن حذفه.` : `الطلب داخل في كشف العمولات ${r.ref}. ألغِ الكشف أولاً ثم أعد إصداره بعد الحذف.`);
  return out;
}

const COUNTERS: [name: string, prefix: string, table: string][] = [
  ['order', 'ORD', 'orders'], ['purchase', 'PUR', 'purchases'], ['shipment', 'SHP', 'shipments'], ['delivery', 'DLV', 'deliveries'],
];

/** The numbers after the last remaining record are free again, so real work starts where the trial began. (Parcel codes are printed on labels: never reused.) */
async function releaseNumbers(tx: Tx) {
  for (const [name, prefix, table] of COUNTERS) {
    // lock first, then look: a record being created now holds this row until it is saved
    const rows = (await tx.query<{ year: number }>('SELECT year FROM counters WHERE name = $1 ORDER BY year FOR UPDATE', [name])).rows;
    for (const { year } of rows) {
      await tx.query(
        `UPDATE counters SET value = LEAST(value, COALESCE((SELECT MAX(split_part(ref, '-', 3)::int) FROM ${table} WHERE ref ~ $3), 0)) WHERE name = $1 AND year = $2`,
        [name, year, `^${prefix}-${year}-[0-9]+$`],
      );
    }
  }
}

/** Deletes inside the given transaction and returns what was deleted (the caller commits, or rolls back for a preview). */
async function removeTx(tx: Tx, c: Ctx, orderId: string): Promise<{ preview: DeletePreview; customerId: string }> {
  const o = await visibleOrder({ ...c, tx }, orderId, { lock: true });
  const customer = (
    await tx.query<{ full_name: string; deletable: boolean }>(
      `SELECT full_name, NOT EXISTS (SELECT 1 FROM orders x WHERE x.customer_id = c.id AND x.id <> $2) AND NOT EXISTS (SELECT 1 FROM customers m WHERE m.merged_into_id = c.id) AS deletable
         FROM customers c WHERE c.id = $1`,
      [o.customer_id, orderId],
    )
  ).rows[0];
  const s = await scopeOf(tx, orderId);
  const preview: DeletePreview = {
    ref: o.ref, customer: { name: customer.full_name, deletable: customer.deletable }, blockers: await blockersOf(tx, orderId, s), deleted: [], kept: [], boxes: [], token: '',
  };
  if (preview.blockers.length) return { preview, customerId: o.customer_id };

  const purchases = s.own(s.purchases);
  const packages = s.own(s.packages);
  const shipments = s.own(s.shipments);
  const deliveries = s.own(s.deliveries);
  const settlements = s.own(s.settlements);
  const expenses = ids((
    await tx.query<{ id: string }>(
      `WITH own AS (SELECT id FROM expenses WHERE owner_order_id = $1 OR owner_shipment_id = ANY($2::uuid[]))
       SELECT id FROM expenses WHERE id IN (SELECT id FROM own) OR adjusts_expense_id IN (SELECT id FROM own) FOR UPDATE`, [orderId, shipments])
  ).rows);
  const supplierPayments = ids((await tx.query<{ id: string }>('SELECT id FROM supplier_payments WHERE purchase_id = ANY($1::uuid[])', [purchases])).rows);
  const photos = (await tx.query<{ id: string; attachment_id: string; shown: boolean }>(`SELECT id, attachment_id, removed_at IS NULL AS shown FROM item_photos WHERE order_item_id = ${ANY}`, [s.items])).rows;

  // ── what the management is told ──
  const totals = async (from: string, list: string[], sign = '1') =>
    (await tx.query<{ currency: string; amount: string }>(`SELECT currency::text AS currency, SUM(amount * ${sign})::text AS amount FROM ${from} AND id = ${ANY} GROUP BY 1 ORDER BY 1`, [list])).rows.map((r) => ({ currency: r.currency, amount: D(r.amount).toFixed(2) }));
  const REVERSAL = "(CASE WHEN entry_kind = 'reversal' THEN -1 ELSE 1 END)";
  const count = async (sql: string, ...p: unknown[]) => (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, p)).rows[0].n;
  const LINKED = '(order_id = $1 OR purchase_id = ANY($2::uuid[]) OR package_id = ANY($3::uuid[]) OR shipment_id = ANY($4::uuid[]) OR delivery_id = ANY($5::uuid[]))';
  const linked = [orderId, purchases, packages, shipments, deliveries];
  const files = ids((
    await tx.query<{ id: string }>(
      `SELECT id FROM attachments WHERE deleted_at IS NULL AND NOT (id = ANY($8::uuid[])) AND (
         (entity_type = 'orders' AND entity_id = $1::text) OR (entity_type = 'order_items' AND entity_id = ANY($2::text[])) OR (entity_type = 'payments' AND entity_id = ANY($3::text[]))
         OR (entity_type = 'expenses' AND entity_id = ANY($4::text[])) OR (entity_type = 'packages' AND entity_id = ANY($5::text[])) OR (entity_type = 'purchases' AND entity_id = ANY($6::text[]))
         OR (entity_type = 'deliveries' AND entity_id = ANY($7::text[])))`,
      [orderId, s.items, s.payments, expenses, packages, purchases, deliveries, photos.map((p) => p.attachment_id)],
    )
  ).rows);
  const refs = (rows: { ref: string; own: boolean }[]) => rows.filter((r) => r.own).map((r) => r.ref);
  const groups: DeleteGroup[] = [
    { key: 'payments', count: s.payments.length, totals: await totals("payments WHERE status <> 'rejected'", s.payments, `(CASE WHEN kind = 'refund' THEN -1 ELSE 1 END) * ${REVERSAL}`) },
    { key: 'settlements', count: settlements.length, refs: refs(s.settlements) },
    { key: 'purchases', count: purchases.length, refs: refs(s.purchases) },
    { key: 'supplier_payments', count: supplierPayments.length, totals: await totals('supplier_payments WHERE true', supplierPayments, REVERSAL) },
    { key: 'receipts', count: await count(`item_receipts WHERE order_item_id = ${ANY}`, s.items) },
    { key: 'packages', count: packages.length, refs: refs(s.packages) },
    { key: 'shipments', count: shipments.length, refs: refs(s.shipments) },
    { key: 'expenses', count: expenses.length, totals: await totals("expenses WHERE status <> 'void'", expenses) },
    { key: 'deliveries', count: deliveries.length, refs: refs(s.deliveries) },
    { key: 'exceptions', count: await count('exceptions WHERE order_id = $1', orderId) },
    { key: 'photos', count: photos.filter((p) => p.shown).length },
    { key: 'files', count: files.length },
    { key: 'messages', count: await count('notifications WHERE order_id = $1', orderId) },
    { key: 'tasks', count: await count(`tasks WHERE ${LINKED}`, ...linked) },
  ];
  preview.deleted = groups.filter((g) => g.count > 0);
  const kept = (kind: DeletePreview['kept'][number]['kind'], rows: { ref: string; own: boolean }[]) => preview.kept.push(...rows.filter((r) => !r.own).map((r) => ({ kind, ref: r.ref })));
  kept('purchase', s.purchases);
  kept('package', s.packages);
  kept('shipment', s.shipments);
  kept('delivery', s.deliveries);
  kept('settlement', s.settlements);

  // the boxes whose balance this changes, with the last count that already included the money
  const boxes = (
    await tx.query<{ id: string; name: string; counted: string | null }>(
      `WITH m AS (SELECT cash_box_id AS box, COALESCE(boxed_at, paid_at) AS at FROM payments WHERE id = ANY($1::uuid[]) AND cash_box_id IS NOT NULL
                  UNION ALL SELECT cash_box_id, expense_date FROM expenses WHERE id = ANY($2::uuid[]) AND cash_box_id IS NOT NULL)
       SELECT b.id, b.name, (SELECT k.ref FROM cash_closings k WHERE k.box_id = b.id AND k.closed_at >= (SELECT MIN(at) FROM m WHERE m.box = b.id) ORDER BY k.closed_at DESC LIMIT 1) AS counted
         FROM cash_boxes b WHERE b.id IN (SELECT box FROM m) ORDER BY b.name FOR UPDATE OF b`,
      [s.payments, expenses],
    )
  ).rows;
  const before = new Map<string, Map<string, string>>();
  for (const b of boxes) before.set(b.id, new Map((await boxBalances(tx, b.id)).map((x) => [x.currency, x.balance])));

  // ── the deletion ──
  const del = (sql: string, ...p: unknown[]) => tx.query(`DELETE FROM ${sql}`, p);
  await tx.query("SELECT set_config('ams.order_delete', 'on', true)");
  await del(`tasks WHERE ${LINKED}`, ...linked);
  await del('notifications WHERE order_id = $1', orderId);
  await del('order_consents WHERE order_id = $1', orderId);
  await del( // only cancelled runs are left here (see blockersOf)
    'commission_lines WHERE order_id = $1 OR order_item_id = ANY($2::uuid[]) OR shipment_id = ANY($3::uuid[]) OR delivery_id = ANY($4::uuid[])', orderId, s.items, shipments, deliveries);
  await del(`settlement_items WHERE payment_id = ${ANY}`, s.payments);
  await del(`settlements WHERE id = ${ANY}`, settlements);
  await del(`payments WHERE id = ${ANY}`, s.payments);
  await del(`expenses WHERE id = ${ANY}`, expenses);
  await del(`supplier_payments WHERE id = ${ANY}`, supplierPayments);
  await del(`supplier_payment_items WHERE purchase_item_id IN (SELECT id FROM purchase_items WHERE order_item_id = ${ANY})`, s.items);
  await del('tracking_events WHERE order_id = $1', orderId);
  await del(`exceptions WHERE order_id = $1`, orderId);
  await del(`delivery_items WHERE order_item_id = ${ANY}`, s.items);
  await del(`deliveries WHERE id = ${ANY}`, deliveries);
  await del(`item_photos WHERE order_item_id = ${ANY}`, s.items);
  await del(`receipt_packings WHERE receipt_id IN (SELECT id FROM item_receipts WHERE order_item_id = ${ANY})`, s.items);
  await del(`item_receipts WHERE order_item_id = ${ANY}`, s.items);
  await del(`inventory_movements WHERE package_id = ${ANY}`, packages);
  await del(`shipment_packages WHERE package_id = ${ANY}`, packages);
  await del(`package_items WHERE order_item_id = ${ANY}`, s.items);
  await del(`packages WHERE id = ${ANY}`, packages);
  await del(`financial_closures WHERE shipment_id = ${ANY}`, shipments);
  await del(`shipments WHERE id = ${ANY}`, shipments);
  await tx.query(`UPDATE packages SET purchase_id = NULL WHERE purchase_id = ${ANY}`, [purchases]);
  await del(`purchase_items WHERE order_item_id = ${ANY}`, s.items);
  await del(`purchases WHERE id = ${ANY}`, purchases);
  await del('orders WHERE id = $1', orderId);
  await tx.query("SELECT set_config('ams.order_delete', '', true)");
  await tx.query(`UPDATE attachments SET deleted_at = $2 WHERE id = ${ANY} AND deleted_at IS NULL`, [[...files, ...photos.map((p) => p.attachment_id)], c.now()]);

  // ── what is shared goes on without this order's part ──
  for (const p of s.purchases.filter((x) => !x.own)) {
    await tx.query(
      `UPDATE purchases p SET version = version + 1, status = CASE WHEN p.status = 'cancelled' THEN p.status WHEN t.n = 0 THEN 'cancelled' WHEN t.rec >= t.total THEN 'received'
              WHEN t.rec > 0 THEN 'partially_received' WHEN p.status = 'ordered' THEN 'ordered' ELSE 'shipped' END
         FROM (SELECT count(*) AS n, COALESCE(SUM(qty), 0) AS total, COALESCE(SUM(qty_received), 0) AS rec FROM purchase_items WHERE purchase_id = $1 AND NOT cancelled) t WHERE p.id = $1`,
      [p.id],
    );
  }
  for (const sh of s.shipments.filter((x) => !x.own)) await afterPackagesRemoved(tx, c, sh.id);
  await releaseNumbers(tx);

  for (const b of boxes) {
    const was = before.get(b.id)!;
    const now = new Map((await boxBalances(tx, b.id)).map((x) => [x.currency, x.balance]));
    const lines = [...new Set([...was.keys(), ...now.keys()])].sort()
      .map((currency) => ({ currency, before: was.get(currency) ?? '0.00', after: now.get(currency) ?? '0.00' })).filter((l) => l.before !== l.after);
    if (lines.length) preview.boxes.push({ name: b.name, lines, countedIn: b.counted });
  }
  // reminders and messages come and go by themselves: they do not make the list a different one
  const fixed = { ...preview, deleted: preview.deleted.filter((g) => g.key !== 'tasks' && g.key !== 'messages') };
  preview.token = createHash('sha256').update(JSON.stringify(fixed)).digest('hex').slice(0, 32);
  return { preview, customerId: o.customer_id };
}

class RolledBack extends Error {
  constructor(readonly preview: DeletePreview) {
    super('preview only');
  }
}

/** What deleting this order would remove, keep and change. Changes nothing. */
export async function previewOrderDelete(ctx: Ctx, id: string): Promise<DeletePreview> {
  assertCan(ctx, 'orders.delete');
  try {
    return await inTx(ctx, async (tx, c) => {
      throw new RolledBack((await removeTx(tx, c, id)).preview);
    });
  } catch (e) {
    if (e instanceof RolledBack) return e.preview;
    throw e;
  }
}

export interface DeleteOrderInput {
  reason: string;
  /** the order number, typed by the person who deletes it */
  confirmRef: string;
  token: string;
  /** also delete the customer, when this was their only order */
  withCustomer?: boolean;
}

export async function deleteOrder(ctx: Ctx, id: string, input: DeleteOrderInput): Promise<{ ref: string; backup: string | null; customerDeleted: boolean }> {
  assertCan(ctx, 'orders.delete');
  const reason = input.reason?.trim();
  if (!reason) throw badRequest('REASON_REQUIRED', 'سبب الحذف مطلوب');
  const check = (p: DeletePreview) => {
    if (input.confirmRef.trim().toUpperCase() !== p.ref.toUpperCase()) throw badRequest('CONFIRM_REF', `للتأكيد اكتب رقم الطلب كما هو: ${p.ref}`);
    if (p.blockers.length) throw unprocessable('ORDER_NOT_DELETABLE', p.blockers.join(' '));
    if (p.token !== input.token) throw conflict('DELETE_LIST_CHANGED', 'تغيّرت بيانات الطلب بعد عرض القائمة. راجعها من جديد ثم أكّد الحذف.');
  };
  check(await previewOrderDelete(ctx, id));

  // nothing is deleted before a good backup exists (where backups are configured)
  const b = await runScheduledBackup(ctx.db, backupConfigFromEnv(), ctx.now(), true);
  if (!b.ran && b.reason === 'busy') throw conflict('BACKUP_BUSY', 'تُؤخذ نسخة احتياطية الآن. أعد المحاولة بعد دقيقة. لم يُحذف شيء.');
  if (b.ran && !b.status.ok) throw conflict('BACKUP_FAILED', `لم يُحذف شيء، لأن النسخة الاحتياطية قبل الحذف لم تنجح: ${b.status.error ?? ''}`);
  const backup = b.ran ? (b.status.file ?? null) : null;

  return inTx({ ...ctx, reason }, async (tx, c) => {
    const { preview, customerId } = await removeTx(tx, c, id);
    check(preview);
    const customerDeleted = !!input.withCustomer && preview.customer.deletable;
    if (customerDeleted) {
      await tx.query('DELETE FROM tasks WHERE customer_id = $1', [customerId]);
      await tx.query('DELETE FROM notifications WHERE customer_id = $1', [customerId]);
      await tx.query('DELETE FROM customers WHERE id = $1', [customerId]);
    }
    await audit(c, { action: 'order.delete', entityType: 'orders', entityId: id, before: { ...preview, token: undefined }, after: { backup, customerDeleted }, reason });
    return { ref: preview.ref, backup, customerDeleted };
  });
}
