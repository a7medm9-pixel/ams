import { D, toUsd } from '@/lib/money';
import { PurchasePriceError, purchaseCosts, purchasePriceMessage } from '@/lib/purchase-price';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { bump, contains, lockRow, nextRef, orderBy, pageOf, paged, requireFx, Where, type PageInput } from '../common';
import type { Queryable } from '../db';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { withIdempotency } from '../idempotency';
import { assertConsentToBuy } from '../orders/consent';
import { refreshOrdersOfItems } from '../orders/status';
import { getSetting, loadSettings } from '../settings';
import { dayRange } from '../dates';

// ───────────────────────── suppliers ─────────────────────────
export async function listSuppliers(ctx: Ctx, opts: { includeInactive?: boolean; q?: string } = {}) {
  assertCan(ctx, ['purchases.view', 'suppliers.manage']);
  const w = new Where();
  if (!opts.includeInactive) w.add('s.is_active');
  if (opts.q?.trim()) w.add('s.name ILIKE ?', contains(opts.q));
  return (
    await reader(ctx).query(
      `SELECT s.*, (SELECT count(*)::int FROM purchases p WHERE p.supplier_id = s.id) AS purchases_count FROM suppliers s ${w.sql} ORDER BY s.name`,
      w.params,
    )
  ).rows;
}

export async function saveSupplier(ctx: Ctx, input: { id?: string; name: string; platform?: string; country?: string | null; contact?: string | null; website?: string | null; notes?: string | null; isActive?: boolean }) {
  assertCan(ctx, 'suppliers.manage');
  if (!input.name?.trim()) throw badRequest('NAME_REQUIRED', 'اسم المورد مطلوب');
  const platform = input.platform ?? 'other';
  if (!['amazon', 'noon', 'aliexpress', 'alibaba', 'other'].includes(platform)) throw badRequest('INVALID_PLATFORM', 'المنصة غير معرّفة');
  return inTx(ctx, async (tx) => {
    if (input.id) {
      const r = await tx.query('UPDATE suppliers SET name=$2, platform=$3, country=$4, contact=$5, website=$6, notes=$7, is_active=COALESCE($8,is_active) WHERE id=$1', [
        input.id, input.name.trim(), platform, input.country ?? null, input.contact ?? null, input.website ?? null, input.notes ?? null, input.isActive ?? null,
      ]);
      if (!r.rowCount) throw notFound('المورد');
      return { id: input.id };
    }
    const r = await tx.query<{ id: string }>('INSERT INTO suppliers(name, platform, country, contact, website, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [
      input.name.trim(), platform, input.country ?? null, input.contact ?? null, input.website ?? null, input.notes ?? null,
    ]);
    return { id: r.rows[0].id };
  });
}

// ───────────────────────── purchases ─────────────────────────
export interface PurchaseInput {
  /** null = bought from a site or a shop we keep no account with: paid on the spot, nothing is owed for it */
  supplierId?: string | null;
  currency: string;
  fxRate?: string | number;
  supplierOrderRef?: string | null;
  invoiceNumber?: string | null;
  purchaseDate?: Date | string;
  expectedArrivalAt?: Date | string | null;
  supplierTrackingRef?: string | null;
  destinationWarehouseId?: string | null;
  notes?: string | null;
  /** no `unitCost` = bought at the site price written on the order */
  items: { orderItemId: string; qty: number; unitCost?: string | number | null }[];
  /** instead of a price per item: one total for all of them, or the discount off their site prices (see lib/purchase-price) */
  total?: string | number | null;
  discountAmount?: string | number | null;
  discountPercent?: string | number | null;
  idempotencyKey?: string | null;
}

async function assertSupplier(q: Queryable, id: string) {
  if (!(await q.query('SELECT 1 FROM suppliers WHERE id = $1 AND is_active', [id])).rowCount) throw notFound('المورد');
}

/** The price of each item, whichever way it was given. The site price was written by the sales employee; what is settled here is the real cost. */
async function resolveCosts(tx: Queryable, input: PurchaseInput, fx: string) {
  const ids = input.items.map((i) => i.orderItemId);
  if (new Set(ids).size !== ids.length) throw badRequest('DUPLICATE_ITEM', 'تكرار بند في نفس الشراء');
  if (input.items.some((i) => !Number.isInteger(i.qty) || i.qty <= 0)) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
  const site = new Map(
    (
      await tx.query<{ id: string; name: string; unit: string | null; ccy: string | null; fx: string | null }>(
        'SELECT id, name, site_unit_price::text AS unit, site_currency AS ccy, site_fx_rate::text AS fx FROM order_items WHERE id = ANY($1::uuid[])', [ids],
      )
    ).rows.map((r) => [r.id, r]),
  );
  if (site.size !== ids.length) throw notFound('بند الطلب');
  try {
    return purchaseCosts(
      input.items.map((i) => {
        const s = site.get(i.orderItemId)!;
        return { qty: i.qty, unitCost: i.unitCost, siteUnit: s.unit, siteCurrency: s.ccy, siteFx: s.fx };
      }),
      input.currency, fx, input,
    );
  } catch (e) {
    if (!(e instanceof PurchasePriceError)) throw e;
    throw badRequest(e.code, purchasePriceMessage(e, e.index === null ? undefined : site.get(ids[e.index])!.name));
  }
}

/** Records a purchase against confirmed order lines. The purchase locks its own FX rate; order sell price is never touched. */
export async function recordPurchase(ctx: Ctx, input: PurchaseInput) {
  assertCan(ctx, 'purchases.record');
  if (!input.items?.length) throw badRequest('ITEMS_REQUIRED', 'أضف بنداً واحداً على الأقل');
  return withIdempotency(ctx, { scope: 'purchase.record', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const s = await loadSettings(tx);
    if (!s.get<string[]>('finance.currencies').includes(input.currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${input.currency} غير مفعّلة`);
    if (input.supplierId) await assertSupplier(tx, input.supplierId);
    if (input.fxRate != null && !can(c.actor, 'fx.manage')) throw forbidden('تحديد سعر الصرف يدوياً يتطلب صلاحية إدارة أسعار الصرف');
    const fx = input.fxRate != null ? D(input.fxRate).toString() : await requireFx(tx, input.currency, c.now());
    const costs = await resolveCosts(tx, input, fx);
    const date = input.purchaseDate ? new Date(input.purchaseDate) : c.now();
    const ref = await nextRef(tx, 'PUR', 'purchase', c.now());
    const pid = (
      await tx.query<{ id: string }>(
        `INSERT INTO purchases(ref, supplier_id, supplier_order_ref, invoice_number, purchase_date, currency, fx_rate, expected_arrival_at, supplier_tracking_ref,
                               destination_warehouse_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [ref, input.supplierId ?? null, input.supplierOrderRef ?? null, input.invoiceNumber ?? null, date, input.currency, fx, input.expectedArrivalAt ?? null, input.supplierTrackingRef ?? null,
         input.destinationWarehouseId ?? null, input.notes ?? null, c.actor!.id],
      )
    ).rows[0].id;
    const itemIds: string[] = [];
    const orderIds = new Set<string>();
    for (const [n, it] of input.items.entries()) {
      const oi = (
        await tx.query<any>(
          `SELECT oi.id, oi.is_customer_owned, o.id AS order_id, o.confirmed_at, o.cancelled_at, o.ref AS order_ref FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = $1`,
          [it.orderItemId],
        )
      ).rows[0];
      if (!oi) throw notFound('بند الطلب');
      if (!oi.confirmed_at || oi.cancelled_at) throw unprocessable('ORDER_NOT_CONFIRMED', `الطلب ${oi.order_ref} غير مؤكد أو ملغي`);
      if (oi.is_customer_owned) throw unprocessable('CUSTOMER_OWNED', 'بضاعة العميل لا تُشترى');
      try {
        await tx.query('INSERT INTO purchase_items(purchase_id, order_item_id, qty, unit_cost) VALUES ($1,$2,$3,$4)', [pid, it.orderItemId, it.qty, costs.lines[n].unit.toString()]);
      } catch (e: any) {
        if (e?.code === '23514') throw unprocessable('OVER_PURCHASE', 'الكمية المشتراة تتجاوز الكمية المطلوبة غير المشتراة لهذا البند');
        throw e;
      }
      itemIds.push(it.orderItemId);
      orderIds.add(oi.order_id);
    }
    await assertConsentToBuy(tx, [...orderIds]);
    await refreshOrdersOfItems(tx, itemIds, { actorId: c.actor!.id, now: c.now() });
    return { id: pid, ref };
  });
}

export async function setPurchaseStatus(ctx: Ctx, id: string, to: 'shipped', opts: { supplierTrackingRef?: string | null; expectedArrivalAt?: Date | string | null; expectedVersion?: number } = {}) {
  assertCan(ctx, 'purchases.record');
  return inTx(ctx, async (tx, c) => {
    const p = await lockRow(tx, 'purchases', id, opts.expectedVersion);
    if (p.status !== 'ordered') throw conflict('INVALID_TRANSITION', 'لا يمكن وضع علامة "شُحن من المورد" إلا لشراء بحالة "تم الطلب"');
    await tx.query(
      `UPDATE purchases SET status = 'shipped', supplier_tracking_ref = COALESCE($2, supplier_tracking_ref), expected_arrival_at = COALESCE($3, expected_arrival_at), version = version + 1 WHERE id = $1`,
      [id, opts.supplierTrackingRef ?? null, opts.expectedArrivalAt ?? null],
    );
    const items = (await tx.query<{ order_item_id: string }>('SELECT order_item_id FROM purchase_items WHERE purchase_id = $1', [id])).rows.map((r) => r.order_item_id);
    await refreshOrdersOfItems(tx, items, { actorId: c.actor!.id, now: c.now() });
    void to;
  });
}

export async function updatePurchase(ctx: Ctx, id: string, patch: { supplierId?: string | null; supplierOrderRef?: string | null; invoiceNumber?: string | null; expectedArrivalAt?: Date | string | null; supplierTrackingRef?: string | null; notes?: string | null }, expectedVersion?: number) {
  assertCan(ctx, 'purchases.record');
  return inTx(ctx, async (tx, c) => {
    const p = await lockRow(tx, 'purchases', id, expectedVersion);
    if (patch.supplierId !== undefined && patch.supplierId !== p.supplier_id) {
      // it decides whom the money is owed to: not once a payment to the present supplier is recorded on this purchase
      if ((await tx.query('SELECT 1 FROM supplier_payments WHERE purchase_id = $1 LIMIT 1', [id])).rowCount) throw conflict('SUPPLIER_PAID', 'سُجّلت دفعة للمورد على هذه العملية، فلا يمكن تغيير المورد');
      if (patch.supplierId) await assertSupplier(tx, patch.supplierId);
      await tx.query('UPDATE purchases SET supplier_id = $2 WHERE id = $1', [id, patch.supplierId]);
      await audit(c, { action: 'purchase.supplier', entityType: 'purchases', entityId: id, before: { supplierId: p.supplier_id }, after: { supplierId: patch.supplierId } });
    }
    await tx.query(
      `UPDATE purchases SET supplier_order_ref = CASE WHEN $2::boolean THEN $3 ELSE supplier_order_ref END, invoice_number = CASE WHEN $4::boolean THEN $5 ELSE invoice_number END,
              expected_arrival_at = CASE WHEN $6::boolean THEN $7 ELSE expected_arrival_at END, supplier_tracking_ref = CASE WHEN $8::boolean THEN $9 ELSE supplier_tracking_ref END,
              notes = CASE WHEN $10::boolean THEN $11 ELSE notes END, version = version + 1 WHERE id = $1`,
      [id, patch.supplierOrderRef !== undefined, patch.supplierOrderRef ?? null, patch.invoiceNumber !== undefined, patch.invoiceNumber ?? null, patch.expectedArrivalAt !== undefined,
       patch.expectedArrivalAt ?? null, patch.supplierTrackingRef !== undefined, patch.supplierTrackingRef ?? null, patch.notes !== undefined, patch.notes ?? null],
    );
  });
}

/** Cancels a purchase (or one line) when nothing has been received yet; the order units go back to "ready to purchase". */
export async function cancelPurchase(ctx: Ctx, id: string, reason: string, purchaseItemId?: string) {
  assertCan(ctx, 'purchases.record');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const p = await lockRow(tx, 'purchases', id);
    if (p.status === 'cancelled') throw conflict('ALREADY_CANCELLED', 'الشراء ملغى مسبقاً');
    const rows = (await tx.query<any>('SELECT * FROM purchase_items WHERE purchase_id = $1 AND NOT cancelled AND ($2::uuid IS NULL OR id = $2) FOR UPDATE', [id, purchaseItemId ?? null])).rows;
    if (!rows.length) throw notFound('بند الشراء');
    if (rows.some((r) => r.qty_received > 0)) throw conflict('ALREADY_RECEIVED', 'استُلمت كميات من هذا الشراء؛ لا يمكن إلغاؤه. سجّل مرتجعاً للمورد/استثناءً.');
    await tx.query('UPDATE purchase_items SET cancelled = true WHERE id = ANY($1::uuid[])', [rows.map((r) => r.id)]);
    const left = (await tx.query('SELECT 1 FROM purchase_items WHERE purchase_id = $1 AND NOT cancelled', [id])).rowCount;
    if (!left) await tx.query("UPDATE purchases SET status = 'cancelled', version = version + 1 WHERE id = $1", [id]);
    else await bump(tx, 'purchases', id);
    await audit(c, { action: 'purchase.cancel', entityType: 'purchases', entityId: id, after: { itemIds: rows.map((r) => r.id) }, reason });
    await refreshOrdersOfItems(tx, rows.map((r) => r.order_item_id), { actorId: c.actor!.id, now: c.now() });
  });
}

/**
 * Accountant correction of an actual purchase cost (invoice differs from the recorded value).
 * Blocked while any shipment carrying the item is financially closed (reopen it first) — closed figures never change silently.
 */
export async function correctPurchaseCost(ctx: Ctx, purchaseItemId: string, unitCost: string | number, reason: string) {
  assertCan(ctx, 'purchases.pay_supplier');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب التصحيح مطلوب');
  const cost = D(unitCost);
  if (cost.isNaN() || cost.isNeg()) throw badRequest('INVALID_COST', 'تكلفة غير صالحة');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const pi = (await tx.query<any>('SELECT * FROM purchase_items WHERE id = $1 FOR UPDATE', [purchaseItemId])).rows[0];
    if (!pi) throw notFound('بند الشراء');
    const closed = (
      await tx.query(
        `SELECT 1 FROM package_items k JOIN shipment_packages sp ON sp.package_id = k.package_id AND (sp.active OR sp.end_reason = 'received')
           JOIN shipments s ON s.id = sp.shipment_id AND s.financial_status = 'closed' WHERE k.order_item_id = $1 LIMIT 1`,
        [pi.order_item_id],
      )
    ).rowCount;
    if (closed) throw conflict('SHIPMENT_CLOSED', 'البند ضمن شحنة مغلقة مالياً. أعد فتح الشحنة أولاً.');
    await tx.query('UPDATE purchase_items SET unit_cost = $2 WHERE id = $1', [purchaseItemId, cost.toString()]);
    await audit(c, { action: 'purchase.correct_cost', entityType: 'purchase_items', entityId: purchaseItemId, before: { unitCost: pi.unit_cost }, after: { unitCost: cost.toString() }, reason });
  });
}

export interface PurchaseFilters extends PageInput {
  q?: string;
  status?: string;
  supplierId?: string;
  from?: string;
  to?: string;
  sort?: string;
  dir?: string;
}

export async function listPurchases(ctx: Ctx, f: PurchaseFilters = {}) {
  assertCan(ctx, 'purchases.view');
  const pg = pageOf(f);
  const w = new Where();
  if (f.status) w.add('p.status = ?', f.status);
  if (f.supplierId === 'none') w.add('p.supplier_id IS NULL');
  else if (f.supplierId) w.add('p.supplier_id = ?', f.supplierId);
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('p.purchase_date >= ?', range.lo);
  if (range.hi) w.add('p.purchase_date < ?', range.hi);
  if (f.q?.trim()) {
    const t = contains(f.q);
    w.add(`(p.ref ILIKE ${w.p(t)} OR p.supplier_order_ref ILIKE ${w.p(t)} OR p.invoice_number ILIKE ${w.p(t)} OR s.name ILIKE ${w.p(t)} OR p.supplier_tracking_ref ILIKE ${w.p(t)})`);
  }
  const q = reader(ctx);
  const from = 'FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id';
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n ${from} ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { date: 'p.purchase_date', ref: 'p.ref', status: 'p.status', expected: 'p.expected_arrival_at' }, 'p.purchase_date');
  const rows = (
    await q.query<any>(
      `SELECT p.id, p.ref, p.status, p.currency, p.fx_rate::text, p.purchase_date, p.expected_arrival_at, p.supplier_order_ref, p.invoice_number, p.supplier_tracking_ref, p.version,
              s.id AS supplier_id, s.name AS supplier_name,
              (SELECT ROUND(COALESCE(SUM(pi.qty * pi.unit_cost), 0), 2)::text FROM purchase_items pi WHERE pi.purchase_id = p.id AND NOT pi.cancelled) AS total_amount,
              (SELECT COALESCE(SUM(pi.qty), 0)::int FROM purchase_items pi WHERE pi.purchase_id = p.id AND NOT pi.cancelled) AS qty,
              (SELECT COALESCE(SUM(pi.qty_received), 0)::int FROM purchase_items pi WHERE pi.purchase_id = p.id AND NOT pi.cancelled) AS qty_received
         ${from} ${w.sql} ORDER BY ${order}, p.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}

export async function getPurchase(ctx: Ctx, id: string) {
  assertCan(ctx, 'purchases.view');
  const q = reader(ctx);
  const p = (await q.query<any>('SELECT p.*, s.name AS supplier_name FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.id = $1', [id])).rows[0];
  if (!p) throw notFound('الشراء');
  const items = (
    await q.query<any>(
      `SELECT pi.id, pi.order_item_id, pi.qty, trim_scale(pi.unit_cost)::text AS unit_cost, pi.qty_received, pi.cancelled, oi.name AS item_name, o.id AS order_id, o.ref AS order_ref
         FROM purchase_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id WHERE pi.purchase_id = $1 ORDER BY o.ref, oi.position`,
      [id],
    )
  ).rows;
  const payments = (await q.query<any>('SELECT id, entry_kind, amount::text, currency, usd_amount::text, method, reference, paid_at, note FROM supplier_payments WHERE purchase_id = $1 ORDER BY paid_at', [id])).rows;
  return { purchase: p, items, payments };
}

/** Order lines waiting to be bought (confirmed, not cancelled, with unpurchased quantity). */
export async function purchaseQueue(ctx: Ctx, opts: { country?: string } = {}) {
  assertCan(ctx, 'purchases.record');
  return (
    await reader(ctx).query(
      `SELECT oi.id AS order_item_id, oi.name, oi.url, oi.qty - oi.qty_cancelled - oi.qty_returned AS active_qty,
              (SELECT COALESCE(SUM(pi.qty),0)::int FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE pi.order_item_id = oi.id AND NOT pi.cancelled AND p.status <> 'cancelled') AS purchased,
              oi.supplier_order_ref, oi.buy_unit_price::text, oi.buy_currency, trim_scale(oi.site_unit_price)::text AS site_unit_price, oi.site_currency, oi.site_fx_rate::text,
              -- the order does not wait for the money, so whoever buys sees where it stands: null = nothing missing
              (SELECT CASE WHEN o.deposit_required <= COALESCE(SUM(p.credited_amount * p.effect_sign) FILTER (WHERE p.status = 'approved'), 0) THEN NULL
                           WHEN o.deposit_required <= COALESCE(SUM(p.credited_amount * p.effect_sign) FILTER (WHERE p.status IN ('approved', 'pending')), 0) THEN 'waiting'
                           ELSE 'missing' END FROM payments p WHERE p.order_id = o.id) AS deposit_state,
              o.id AS order_id, o.ref AS order_ref, o.purchase_country, o.confirmed_at, c.full_name AS customer_name
         FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id
        WHERE o.confirmed_at IS NOT NULL AND o.cancelled_at IS NULL AND NOT oi.is_customer_owned AND ($1::text IS NULL OR o.purchase_country = $1)
          AND oi.qty - oi.qty_cancelled - oi.qty_returned > (SELECT COALESCE(SUM(pi.qty),0) FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE pi.order_item_id = oi.id AND NOT pi.cancelled AND p.status <> 'cancelled')
        ORDER BY o.confirmed_at, oi.position LIMIT 500`,
      [opts.country ?? null],
    )
  ).rows;
}

// ───────────────────────── supplier payments (append-only ledger) ─────────────────────────
export async function paySupplier(
  ctx: Ctx,
  input: { supplierId: string; purchaseId?: string | null; amount: string | number; currency: string; fxRate?: string | number; method?: string; reference?: string | null; paidAt?: Date | string; note?: string | null; allocations?: { purchaseItemId: string; amount: string | number }[]; idempotencyKey?: string | null },
) {
  assertCan(ctx, 'purchases.pay_supplier');
  const amount = D(input.amount);
  if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
  return withIdempotency(ctx, { scope: 'supplier.pay', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    if (!(await tx.query('SELECT 1 FROM suppliers WHERE id = $1', [input.supplierId])).rowCount) throw notFound('المورد');
    if (input.purchaseId) {
      const ok = (await tx.query('SELECT 1 FROM purchases WHERE id = $1 AND supplier_id = $2', [input.purchaseId, input.supplierId])).rowCount;
      if (!ok) throw unprocessable('PURCHASE_MISMATCH', 'الشراء لا يخص هذا المورد');
    }
    const s = await loadSettings(tx);
    if (!s.get<string[]>('finance.currencies').includes(input.currency)) throw badRequest('CURRENCY_DISABLED', 'العملة غير مفعّلة');
    const method = input.method ?? 'bank_transfer';
    if (!s.get<string[]>('finance.payment_methods').includes(method)) throw badRequest('INVALID_METHOD', 'طريقة الدفع غير معرّفة');
    if (input.fxRate != null && !can(c.actor, 'fx.manage')) throw forbidden('تحديد سعر الصرف يدوياً يتطلب صلاحية إدارة أسعار الصرف');
    const fx = input.fxRate != null ? D(input.fxRate).toString() : await requireFx(tx, input.currency, c.now());
    const usd = toUsd(amount, fx, 2);
    const r = await tx.query<{ id: string }>(
      `INSERT INTO supplier_payments(supplier_id, purchase_id, amount, currency, fx_rate, usd_amount, method, reference, paid_at, note, idempotency_key, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [input.supplierId, input.purchaseId ?? null, amount.toString(), input.currency, fx, usd.toString(), method, input.reference ?? null, input.paidAt ? new Date(input.paidAt) : c.now(), input.note ?? null, input.idempotencyKey ?? null, c.actor!.id],
    );
    if (input.allocations?.length) {
      const total = input.allocations.reduce((a, x) => a.plus(D(x.amount)), D(0));
      if (total.gt(amount)) throw unprocessable('ALLOCATION_EXCEEDS', 'مجموع التوزيع أكبر من المبلغ المدفوع');
      for (const al of input.allocations) await tx.query('INSERT INTO supplier_payment_items(supplier_payment_id, purchase_item_id, amount) VALUES ($1,$2,$3)', [r.rows[0].id, al.purchaseItemId, D(al.amount).toString()]);
    }
    return { id: r.rows[0].id, usd: usd.toFixed(2) };
  });
}

export async function reverseSupplierPayment(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'purchases.pay_supplier');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب العكس مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const p = (await tx.query<any>('SELECT * FROM supplier_payments WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw notFound('الدفعة');
    if (p.entry_kind !== 'payment') throw conflict('IS_REVERSAL', 'لا يمكن عكس قيد عكسي');
    if ((await tx.query('SELECT 1 FROM supplier_payments WHERE reverses_id = $1', [id])).rowCount) throw conflict('ALREADY_REVERSED', 'الدفعة معكوسة مسبقاً');
    const r = await tx.query<{ id: string }>(
      `INSERT INTO supplier_payments(supplier_id, purchase_id, entry_kind, reverses_id, amount, currency, fx_rate, usd_amount, method, reference, paid_at, note, created_by)
       VALUES ($1,$2,'reversal',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [p.supplier_id, p.purchase_id, id, p.amount, p.currency, p.fx_rate, p.usd_amount, p.method, p.reference, c.now(), reason.trim(), c.actor!.id],
    );
    await audit(c, { action: 'supplier_payment.reverse', entityType: 'supplier_payments', entityId: id, reason });
    return { reversalId: r.rows[0].id };
  });
}

/** What we owe each supplier (USD): purchase value of non-cancelled lines − net payments. */
export async function supplierBalances(ctx: Ctx) {
  assertCan(ctx, ['purchases.pay_supplier', 'reports.finance']);
  return (
    await reader(ctx).query(
      `SELECT s.id, s.name,
              COALESCE((SELECT SUM(ROUND(pi.qty * pi.unit_cost / p.fx_rate, 2)) FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE p.supplier_id = s.id AND NOT pi.cancelled AND p.status <> 'cancelled'), 0)::text AS purchased_usd,
              COALESCE((SELECT SUM(sp.usd_amount * sp.effect_sign) FROM supplier_payments sp WHERE sp.supplier_id = s.id), 0)::text AS paid_usd
         FROM suppliers s WHERE s.is_active OR EXISTS (SELECT 1 FROM purchases p WHERE p.supplier_id = s.id) ORDER BY s.name`,
    )
  ).rows.map((r: any) => ({ ...r, balance_usd: D(r.purchased_usd).minus(D(r.paid_usd)).toFixed(2) }));
}

export { getSetting };
