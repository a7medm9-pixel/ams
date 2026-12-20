import { D, toUsd } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { nextRef, orderBy, pageOf, paged, Where, type PageInput } from '../common';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import type { Tx } from '../db';
import { withIdempotency } from '../idempotency';
import { refreshOrder } from '../orders/status';
import { getSetting } from '../settings';
import { dayRange } from '../dates';

/**
 * Courier money model (kept strictly separate):
 *   delivery  → goods handed to the customer (no money moves in the books)
 *   collection→ a `payments` row (kind=delivery_collection, received_by=courier, status=pending). The customer paid, but the
 *               company does not yet hold the cash: it sits in the courier's balance.
 *   settlement→ the courier hands cash to the accountant. settlement_items reference the collection rows (partial or full).
 *               A collection becomes `approved` (counts toward the order's paid amount) only when it is FULLY settled.
 * Settlements never create revenue: they only move the same collection row through its lifecycle.
 */
export interface CourierBalanceRow {
  courierId: string;
  courierName: string;
  currency: string;
  collected: string;
  settled: string;
  outstanding: string;
  collectionsCount: number;
  oldestOpenAt: Date | null;
}

export async function courierBalances(ctx: Ctx, courierId?: string): Promise<CourierBalanceRow[]> {
  const a = ctx.actor!;
  const all = can(a, 'deliveries.view_all') || can(a, 'settlements.manage');
  if (!all && !can(a, 'deliveries.view_own')) throw forbidden();
  const cid = all ? courierId ?? null : a.id; // couriers only ever see their own balance
  return (
    await reader(ctx).query<CourierBalanceRow>(
      `WITH coll AS (
         SELECT p.id, p.received_by, p.currency, p.amount, p.paid_at,
                p.amount - COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0) AS open_amount,
                COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0) AS settled_amount
           FROM payments p
          WHERE p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.status IN ('pending','approved') AND p.reversed_at IS NULL
            AND p.received_by IS NOT NULL AND ($1::uuid IS NULL OR p.received_by = $1)
            -- cash that went into a box is handled on the box page (amount hand-overs + daily closing), not order by order
            AND p.cash_box_id IS NULL)
       SELECT c.received_by AS "courierId", u.full_name AS "courierName", c.currency,
              SUM(c.amount)::text AS collected, SUM(c.settled_amount)::text AS settled, SUM(c.open_amount)::text AS outstanding,
              count(*) FILTER (WHERE c.open_amount > 0)::int AS "collectionsCount", MIN(c.paid_at) FILTER (WHERE c.open_amount > 0) AS "oldestOpenAt"
         FROM coll c JOIN users u ON u.id = c.received_by
        GROUP BY c.received_by, u.full_name, c.currency ORDER BY u.full_name, c.currency`,
      [cid],
    )
  ).rows;
}

/** Individual open collections of a courier (what can still be settled). */
export async function openCollections(ctx: Ctx, courierId: string) {
  const a = ctx.actor!;
  if (!can(a, 'settlements.manage') && !can(a, 'deliveries.view_all') && !(can(a, 'deliveries.view_own') && a.id === courierId)) throw forbidden();
  return (
    await reader(ctx).query(
      `SELECT p.id, p.order_id, o.ref AS order_ref, c.full_name AS customer_name, p.amount::text, p.currency, p.paid_at, p.status, p.delivery_id,
              (p.amount - COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0))::text AS open_amount
         FROM payments p JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = o.customer_id
        WHERE p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.received_by = $1 AND p.status IN ('pending','approved') AND p.reversed_at IS NULL
          AND p.cash_box_id IS NULL
          AND p.amount > COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0)
        ORDER BY p.paid_at`,
      [courierId],
    )
  ).rows;
}

export interface SettleInput {
  courierId: string;
  /** specific collections with the amount received for each (partial allowed) */
  items: { paymentId: string; amount: string | number }[];
  note?: string | null;
  idempotencyKey?: string | null;
}

export async function createSettlement(ctx: Ctx, input: SettleInput) {
  assertCan(ctx, 'settlements.manage');
  if (!input.items?.length) throw badRequest('ITEMS_REQUIRED', 'اختر مبالغ للتسوية');
  return withIdempotency(ctx, { scope: 'settlement', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => createSettlementTx(tx, c, input));
}

/** The settlement itself. Also used by a cash-box closing, which confirms the holder's collections into his box. */
export async function createSettlementTx(tx: Tx, c: Ctx, input: SettleInput, opts: { fromClosing?: boolean } = {}) {
  if (!input.items?.length) throw badRequest('ITEMS_REQUIRED', 'اختر مبالغ للتسوية');
  if (!(await tx.query('SELECT 1 FROM users WHERE id = $1', [input.courierId])).rowCount) throw notFound('المندوب');
  const ref = await nextRef(tx, 'STL', 'settlement', c.now());
  const autoApprove = await getSetting<boolean>(tx, 'finance.auto_approve_collection_on_settlement');
  const sid = (
    await tx.query<{ id: string }>('INSERT INTO settlements(ref, courier_id, settled_at, note, created_by, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [
      ref, input.courierId, c.now(), input.note ?? null, c.actor!.id, input.idempotencyKey ?? null,
    ])
  ).rows[0].id;
  const touched = new Set<string>();
  const seen = new Set<string>();
  let totalUsd = D(0);
  for (const it of input.items) {
    if (seen.has(it.paymentId)) throw badRequest('DUPLICATE_ITEM', 'تكرار دفعة في نفس التسوية');
    seen.add(it.paymentId);
    const amount = D(it.amount);
    if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'مبلغ التسوية يجب أن يكون أكبر من صفر');
    const p = (await tx.query<any>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [it.paymentId])).rows[0];
    if (!p || p.kind !== 'delivery_collection' || p.entry_kind !== 'payment' || p.received_by !== input.courierId) throw unprocessable('NOT_A_COLLECTION', 'الدفعة ليست من قبض هذا المندوب');
    if (p.status === 'rejected' || p.reversed_at) throw unprocessable('PAYMENT_VOID', 'الدفعة مرفوضة أو معكوسة');
    // cash that went into a box is confirmed by that box's closing; what the holder hands over is recorded on the box page
    if (p.cash_box_id && !opts.fromClosing) throw conflict('IN_CASH_BOX', 'هذا المبلغ في صندوق المندوب: يُؤكَّد عند تسكير الصندوق، وما يسلّمه للإدارة يُسجَّل من صفحة الصندوق.');
    const done = (await tx.query<{ s: string }>("SELECT COALESCE(SUM(si.amount),0)::text AS s FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = $1 AND s.status = 'posted' AND s.id <> $2", [p.id, sid])).rows[0].s;
    const open = D(p.amount).minus(D(done));
    if (amount.gt(open)) throw unprocessable('OVER_SETTLED', `المتبقي من هذه الدفعة ${open.toFixed(2)} ${p.currency} فقط`);
    const usd = toUsd(amount, p.fx_rate, 2);
    totalUsd = totalUsd.plus(usd);
    await tx.query('INSERT INTO settlement_items(settlement_id, payment_id, amount, currency, usd_amount) VALUES ($1,$2,$3,$4,$5)', [sid, p.id, amount.toString(), p.currency, usd.toString()]);
    if (open.minus(amount).isZero() && p.status === 'pending' && autoApprove) {
      await tx.query("UPDATE payments SET status = 'approved', approved_by = $2, approved_at = $3 WHERE id = $1", [p.id, c.actor!.id, c.now()]);
      touched.add(p.order_id);
    }
  }
  for (const oid of touched) await refreshOrder(tx, oid, { actorId: c.actor!.id, now: c.now() });
  await audit(c, { action: 'settlement.create', entityType: 'settlements', entityId: sid, after: { courierId: input.courierId, totalUsd: totalUsd.toFixed(2), items: input.items.length } });
  return { id: sid, ref, totalUsd: totalUsd.toFixed(2), approvedOrders: touched.size };
}

/**
 * Voids a settlement (the header is marked void; items are append-only history).
 * A collection counts as received revenue only while its cash is FULLY settled, so every collection of this settlement that was
 * approved on the strength of that coverage returns to "pending" (cash with the courier again) and its order is refreshed. This is
 * order-independent: voiding a partial settlement whose rest was settled later also reopens the collection, because the remaining
 * coverage no longer reaches the full amount. Nothing is deleted: the audit log keeps the before/after of every payment touched.
 */
export async function voidSettlement(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'settlements.manage');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإبطال مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const s = (await tx.query<any>('SELECT * FROM settlements WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!s) throw notFound('التسوية');
    if (s.status === 'void') throw conflict('ALREADY_VOID', 'التسوية مبطلة مسبقاً');
    if ((await tx.query('SELECT 1 FROM cash_closings WHERE settlement_id = $1', [id])).rowCount) throw conflict('FROM_CLOSING', 'هذه التسوية جزء من تسكير صندوق ولا تُبطل');
    await tx.query("UPDATE settlements SET status = 'void', voided_by = $2, voided_at = $3, void_reason = $4 WHERE id = $1", [id, c.actor!.id, c.now(), reason.trim()]);

    const covered = (
      await tx.query<{ id: string; order_id: string; status: string; reversed: boolean; open: string }>(
        `SELECT p.id, p.order_id, p.status, (p.reversed_at IS NOT NULL) AS reversed,
                (p.amount - COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s2 ON s2.id = si.settlement_id WHERE si.payment_id = p.id AND s2.status = 'posted'), 0))::text AS open
           FROM payments p WHERE p.id IN (SELECT payment_id FROM settlement_items WHERE settlement_id = $1) ORDER BY p.id FOR UPDATE OF p`,
        [id],
      )
    ).rows;
    const reopened = covered.filter((p) => p.status === 'approved' && !p.reversed && D(p.open).gt(0));
    if (reopened.length) {
      // the guard trigger only lets this one transition through while the flag is on for this transaction
      await tx.query("SELECT set_config('ams.settlement_void', 'on', true)");
      for (const p of reopened) await tx.query("UPDATE payments SET status = 'pending', approved_by = NULL, approved_at = NULL WHERE id = $1", [p.id]);
      await tx.query("SELECT set_config('ams.settlement_void', 'off', true)");
      for (const oid of new Set(reopened.map((p) => p.order_id))) await refreshOrder(tx, oid, { actorId: c.actor!.id, now: c.now() });
    }
    await audit(c, { action: 'settlement.void', entityType: 'settlements', entityId: id, reason, after: { ref: s.ref, reopenedCollections: reopened.map((p) => p.id) } });
    return { id, reopenedCollections: reopened.length };
  });
}

export interface SettlementFilters extends PageInput {
  courierId?: string;
  status?: string;
  from?: string;
  to?: string;
  sort?: string;
  dir?: string;
}

export async function listSettlements(ctx: Ctx, f: SettlementFilters = {}) {
  assertCan(ctx, ['settlements.manage', 'deliveries.view_all']);
  const pg = pageOf(f);
  const w = new Where();
  if (f.courierId) w.add('s.courier_id = ?', f.courierId);
  if (f.status) w.add('s.status = ?', f.status);
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('s.settled_at >= ?', range.lo);
  if (range.hi) w.add('s.settled_at < ?', range.hi);
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM settlements s ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { date: 's.settled_at', ref: 's.ref' }, 's.settled_at');
  const rows = (
    await q.query<any>(
      `SELECT s.id, s.ref, s.courier_id, u.full_name AS courier_name, s.settled_at, s.status, s.note, s.void_reason, cb.full_name AS created_by_name,
              (SELECT COALESCE(SUM(usd_amount),0)::text FROM settlement_items WHERE settlement_id = s.id) AS total_usd,
              (SELECT count(*)::int FROM settlement_items WHERE settlement_id = s.id) AS items
         FROM settlements s JOIN users u ON u.id = s.courier_id LEFT JOIN users cb ON cb.id = s.created_by
         ${w.sql} ORDER BY ${order}, s.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}

export async function getSettlement(ctx: Ctx, id: string) {
  assertCan(ctx, ['settlements.manage', 'deliveries.view_all']);
  const q = reader(ctx);
  const s = (await q.query<any>('SELECT s.*, u.full_name AS courier_name FROM settlements s JOIN users u ON u.id = s.courier_id WHERE s.id = $1', [id])).rows[0];
  if (!s) throw notFound('التسوية');
  const items = (
    await q.query(
      `SELECT si.id, si.payment_id, si.amount::text, si.currency, si.usd_amount::text, o.ref AS order_ref, c.full_name AS customer_name
         FROM settlement_items si JOIN payments p ON p.id = si.payment_id JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = o.customer_id
        WHERE si.settlement_id = $1 ORDER BY si.created_at`,
      [id],
    )
  ).rows;
  return { settlement: s, items };
}
