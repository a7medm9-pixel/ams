import { D, round, sum, type Dec } from '@/lib/money';
import { assertCan, audit, inTx, reader, type Actor, type Ctx } from '../ctx';
import type { Queryable, Tx } from '../db';
import { contains, isUuid, nextRef, orderBy, pageOf, paged, Where, type PageInput } from '../common';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { loadOrderFinance } from '../finance/loaders';
import { insertPayment } from '../finance/payments';
import { activeCommissionPolicy } from '../finance/policy';
import { withIdempotency } from '../idempotency';
import { holdsPermissionSql, isActiveUserWith } from '../rbac';
import { refreshOrdersOfItems } from '../orders/status';
import type { OrderRow } from '../orders/service';
import { transitionPackagesTx, type PackageStatus } from './packages';

export type DeliveryStatus = 'assigned' | 'out' | 'delivered' | 'partial' | 'failed' | 'returned' | 'cancelled';
export const DELIVERY_STATUS_AR: Record<DeliveryStatus, string> = {
  assigned: 'مُسنَد',
  out: 'خرج للتوصيل',
  delivered: 'تم التسليم',
  partial: 'تسليم جزئي',
  failed: 'فشل التسليم',
  returned: 'مُرتجع',
  cancelled: 'ملغى',
};
const ACTIVE: DeliveryStatus[] = ['assigned', 'out'];

const isStaff = (a: Actor) => a.permissions.has('deliveries.view_all') || a.permissions.has('deliveries.assign');
const dec = (d: Dec | null | undefined) => (d == null ? null : d.toFixed(2));

// ───────────────────────── amount due ─────────────────────────
export interface DueLine {
  orderId: string;
  ref: string;
  currency: string;
  dueCcy: string;
  completesOrder: boolean;
}
export interface DuePreview {
  customerId: string;
  customerName: string;
  customerPhone: string;
  governorate: string | null;
  address: string | null;
  kind: 'individual' | 'wholesale';
  currency: string;
  amountDue: string;
  perOrder: DueLine[];
}

/**
 * Suggested cash to collect on this trip. When the trip hands over all that is left of an order, the courier collects the order's whole open
 * balance (net value − approved − pending collections). For a partial trip the customer settles what has been handed over so far.
 * It is only a suggestion: the coordinator may override it when assigning.
 */
export async function computeDue(q: Queryable, spec: { orderItemId: string; qty: number }[]): Promise<DuePreview> {
  const itemIds = [...new Set(spec.map((s) => s.orderItemId))];
  if (!itemIds.length) throw badRequest('ITEMS_REQUIRED', 'حدد البنود المراد توصيلها');
  const base = (
    await q.query<{ id: string; order_id: string }>('SELECT id, order_id FROM order_items WHERE id = ANY($1::uuid[])', [itemIds])
  ).rows;
  if (base.length !== itemIds.length) throw notFound('بند الطلب');
  const orderIds = [...new Set(base.map((b) => b.order_id))];
  const orders = (
    await q.query<any>(
      `SELECT o.id, o.ref, o.currency, o.fx_rate::text, o.customer_id, o.delivery_governorate, o.delivery_address, o.service_type, o.is_draft, o.cancelled_at,
              c.full_name, c.phone, c.classification
         FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ANY($1::uuid[]) ORDER BY o.ref`,
      [orderIds],
    )
  ).rows;
  const customers = new Set(orders.map((o) => o.customer_id));
  if (customers.size > 1) throw unprocessable('MIXED_CUSTOMERS', 'لا يمكن جمع طلبات عملاء مختلفين في توصيلة واحدة');
  for (const o of orders) if (o.is_draft || o.cancelled_at) throw unprocessable('ORDER_NOT_ACTIVE', `الطلب ${o.ref} غير نشط`);
  const fin = await loadOrderFinance(q, orderIds);
  const all = (
    await q.query<{ id: string; order_id: string; net: number; delivered: number }>(
      `SELECT oi.id, oi.order_id, GREATEST(oi.qty - oi.qty_cancelled - oi.qty_returned, 0) AS net,
              COALESCE((SELECT SUM(pi.qty_delivered) FROM package_items pi WHERE pi.order_item_id = oi.id), 0)::int AS delivered
         FROM order_items oi WHERE oi.order_id = ANY($1::uuid[])`,
      [orderIds],
    )
  ).rows;
  const thisTrip = new Map<string, number>();
  for (const s of spec) thisTrip.set(s.orderItemId, (thisTrip.get(s.orderItemId) ?? 0) + s.qty);
  const perOrder: DueLine[] = [];
  for (const o of orders) {
    const f = fin.get(o.id)!;
    const remaining = f.netValueCcy.minus(f.paidApprovedCcy).minus(f.paidPendingCcy);
    const open = remaining.isNeg() ? D(0) : remaining;
    const items = all.filter((i) => i.order_id === o.id);
    const completes = items.every((i) => i.net - i.delivered <= (thisTrip.get(i.id) ?? 0));
    let due: Dec;
    if (completes) due = open;
    else {
      const fx = D(o.fx_rate);
      let handed = D(0);
      for (const i of items) {
        const m = f.money.items.find((x) => x.itemId === i.id);
        if (!m || i.net === 0) continue;
        const share = Math.min(1, (i.delivered + (thisTrip.get(i.id) ?? 0)) / i.net);
        handed = handed.plus(m.sellNetUsd.mul(fx).mul(share));
      }
      const owedNow = handed.minus(f.paidApprovedCcy).minus(f.paidPendingCcy);
      due = owedNow.isNeg() ? D(0) : owedNow.gt(open) ? open : owedNow;
    }
    perOrder.push({ orderId: o.id, ref: o.ref, currency: o.currency, dueCcy: round(due, 2).toFixed(2), completesOrder: completes });
  }
  const currencies = new Set(perOrder.map((p) => p.currency));
  let currency: string;
  let amount: Dec;
  if (currencies.size === 1) {
    currency = perOrder[0].currency;
    amount = sum(perOrder.map((p) => D(p.dueCcy)));
  } else {
    currency = 'USD';
    amount = sum(perOrder.map((p) => D(p.dueCcy).div(D(orders.find((o) => o.id === p.orderId)!.fx_rate))));
  }
  const first = orders[0];
  const wholesale = first.classification === 'wholesale' || orders.some((o) => o.service_type === 'wholesale');
  return {
    customerId: first.customer_id,
    customerName: first.full_name,
    customerPhone: first.phone,
    governorate: first.delivery_governorate,
    address: first.delivery_address,
    kind: wholesale ? 'wholesale' : 'individual',
    currency,
    amountDue: round(amount, 2).toFixed(2),
    perOrder,
  };
}

// ───────────────────────── assignment ─────────────────────────
export interface DeliveryItemInput {
  packageId: string;
  orderItemId: string;
  qty: number;
}
export interface CreateDeliveryInput {
  courierId: string;
  items: DeliveryItemInput[];
  kind?: 'individual' | 'wholesale';
  amountDue?: string | number | null;
  amountCurrency?: string | null;
  scheduledFor?: string | Date | null;
  governorate?: string | null;
  address?: string | null;
  contactPhone?: string | null;
  notes?: string | null;
  idempotencyKey?: string | null;
}

export async function previewDelivery(ctx: Ctx, items: DeliveryItemInput[]) {
  assertCan(ctx, 'deliveries.assign');
  return computeDue(reader(ctx), items);
}

/** Units of a package line that can still be put on a trip. */
async function availableUnits(tx: Tx, packageId: string, orderItemId: string, lock: boolean) {
  const r = (
    await tx.query<{ id: string; avail: number; status: string; warehouse_kind: string | null; wid: string | null }>(
      `SELECT pi.id, p.status, w.kind AS warehouse_kind, p.warehouse_id AS wid,
              pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost - pi.qty_missing
                - COALESCE((SELECT SUM(di.qty - di.qty_delivered - di.qty_returned) FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
                             WHERE di.package_id = pi.package_id AND di.order_item_id = pi.order_item_id AND d.status IN ('assigned','out') AND di.outcome = 'pending'), 0)::int AS avail
         FROM package_items pi JOIN packages p ON p.id = pi.package_id LEFT JOIN warehouses w ON w.id = p.warehouse_id
        WHERE pi.package_id = $1 AND pi.order_item_id = $2 ${lock ? 'FOR UPDATE OF pi' : ''}`,
      [packageId, orderItemId],
    )
  ).rows[0];
  return r;
}

export async function createDelivery(ctx: Ctx, input: CreateDeliveryInput) {
  assertCan(ctx, 'deliveries.assign');
  if (!input.items?.length) throw badRequest('ITEMS_REQUIRED', 'حدد البنود المراد توصيلها');
  for (const it of input.items) if (!Number.isInteger(it.qty) || it.qty <= 0) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
  return withIdempotency(ctx, { scope: 'delivery.create', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    if (!(await isActiveUserWith(tx, input.courierId, 'deliveries.update_own'))) throw unprocessable('INVALID_COURIER', 'المندوب غير موجود أو غير مفعّل أو لا يملك صلاحية التوصيل');
    // merge duplicates of the same line
    const lines = new Map<string, DeliveryItemInput>();
    for (const it of input.items) {
      const k = `${it.packageId}:${it.orderItemId}`;
      const e = lines.get(k);
      lines.set(k, e ? { ...e, qty: e.qty + it.qty } : { ...it });
    }
    const spec = [...lines.values()];
    const touched: string[] = [];
    for (const l of spec) {
      const u = await availableUnits(tx, l.packageId, l.orderItemId, true);
      if (!u) throw notFound('بند الطرد');
      if (!['destination_received', 'ready_for_delivery'].includes(u.status)) throw unprocessable('PACKAGE_NOT_READY', 'الطرد ليس جاهزاً للتسليم (يجب أن يكون في مستودع الوجهة)');
      if (u.warehouse_kind !== 'destination') throw unprocessable('PACKAGE_NOT_AT_DESTINATION', 'الطرد ليس في مستودع الوجهة');
      if (l.qty > u.avail) throw unprocessable('QTY_NOT_AVAILABLE', `المتاح للتسليم ${Math.max(u.avail, 0)} فقط (الباقي مُسنَد أو مُسلَّم أو ناقص)`);
      touched.push(l.packageId);
    }
    const due = await computeDue(tx, spec.map((l) => ({ orderItemId: l.orderItemId, qty: l.qty })));
    const amount = input.amountDue != null && input.amountDue !== '' ? D(input.amountDue) : D(due.amountDue);
    if (amount.isNaN() || amount.isNeg()) throw badRequest('INVALID_AMOUNT', 'المبلغ المستحق غير صالح');
    const currency = input.amountCurrency ?? due.currency;
    const sched = input.scheduledFor ? new Date(input.scheduledFor) : null;
    if (sched && Number.isNaN(sched.getTime())) throw badRequest('INVALID_DATE', 'موعد التسليم غير صالح');
    const ref = await nextRef(tx, 'DLV', 'delivery', c.now());
    const id = (
      await tx.query<{ id: string }>(
        `INSERT INTO deliveries(ref, courier_id, customer_id, kind, delivery_governorate, delivery_address, contact_phone, amount_due, amount_currency, scheduled_for, assigned_by, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [
          ref, input.courierId, due.customerId, input.kind ?? due.kind, input.governorate ?? due.governorate, input.address ?? due.address, input.contactPhone ?? due.customerPhone,
          round(amount, 2).toString(), currency, sched, c.actor!.id, input.notes?.trim() || null,
        ],
      )
    ).rows[0].id;
    for (const l of spec) await tx.query('INSERT INTO delivery_items(delivery_id, package_id, order_item_id, qty) VALUES ($1,$2,$3,$4)', [id, l.packageId, l.orderItemId, l.qty]);
    await transitionPackagesTx(tx, c, [...new Set(touched)], 'ready_for_delivery', { dedupe: `dlv:${id}:ready`, holderId: input.courierId });
    await audit(c, { action: 'delivery.assign', entityType: 'deliveries', entityId: id, after: { ref, courierId: input.courierId, amountDue: round(amount, 2).toFixed(2), currency } });
    return { id, ref, amountDue: round(amount, 2).toFixed(2), currency };
  });
}

// ───────────────────────── access ─────────────────────────
async function loadDelivery(ctx: Ctx, tx: Queryable, id: string, lock = false) {
  if (!isUuid(id)) throw notFound('التوصيلة');
  const a = ctx.actor;
  if (!a) throw forbidden();
  const d = (await tx.query<any>(`SELECT * FROM deliveries WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0];
  if (!d) throw notFound('التوصيلة');
  const own = d.courier_id === a.id && a.permissions.has('deliveries.view_own');
  if (!own && !isStaff(a)) throw notFound('التوصيلة'); // IDOR → 404, never 403
  return d;
}
const canAct = (a: Actor, d: { courier_id: string }) => isStaff(a) || (a.permissions.has('deliveries.update_own') && d.courier_id === a.id);

// ───────────────────────── lifecycle ─────────────────────────
export async function markOut(ctx: Ctx, id: string) {
  assertCan(ctx, ['deliveries.update_own', 'deliveries.assign']);
  return inTx(ctx, async (tx, c) => {
    const d = await loadDelivery(c, tx, id, true);
    if (!canAct(c.actor!, d)) throw notFound('التوصيلة');
    if (d.status === 'out') return { alreadyApplied: true, status: 'out' as const };
    if (d.status !== 'assigned') throw conflict('INVALID_STATE', `لا يمكن الإخراج من حالة «${DELIVERY_STATUS_AR[d.status as DeliveryStatus]}»`);
    const pk = await pendingPackages(tx, id);
    await tx.query("UPDATE deliveries SET status = 'out', out_at = $2, version = version + 1 WHERE id = $1", [id, c.now()]);
    await transitionPackagesTx(tx, c, pk, 'out_for_delivery', { dedupe: `dlv:${id}:out:${d.version}`, holderId: d.courier_id });
    await audit(c, { action: 'delivery.out', entityType: 'deliveries', entityId: id });
    return { status: 'out' as const };
  });
}

async function pendingPackages(tx: Queryable, deliveryId: string) {
  return (await tx.query<{ package_id: string }>(`SELECT DISTINCT package_id FROM delivery_items WHERE delivery_id = $1 AND outcome IN ('pending')`, [deliveryId])).rows.map((r) => r.package_id);
}

export interface ItemOutcome {
  deliveryItemId: string;
  /** units handed to the customer in this attempt */
  delivered?: number;
  /** units the customer refused / sent back in this attempt */
  returned?: number;
  reason?: string | null;
}
export interface CollectionInput {
  orderId: string;
  amount: string | number;
  currency: string;
  method?: string;
  note?: string | null;
}
export interface OutcomeInput {
  /** shortcut: everything still pending was handed over */
  allDelivered?: boolean;
  items?: ItemOutcome[];
  /** cash received from the customer (recorded as PENDING: the money stays with the courier until settled) */
  collections?: CollectionInput[];
  reason?: string | null;
  nextAttemptAt?: string | Date | null;
  notes?: string | null;
  idempotencyKey?: string | null;
}

/**
 * Records the result of a trip. Goods, cash and settlement are three separate facts:
 *  - goods: package_items.qty_delivered / qty_returned move (the order's sale shrinks only for returned units);
 *  - cash: a PENDING `delivery_collection` payment held by the courier (revenue is recognised only once it is approved after settlement);
 *  - settlement: handled by the accountant in settlements.ts — it never creates revenue.
 */
export async function recordOutcome(ctx: Ctx, id: string, input: OutcomeInput) {
  assertCan(ctx, ['deliveries.update_own', 'deliveries.assign']);
  return withIdempotency(ctx, { scope: `delivery.outcome:${id}`, key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const d = await loadDelivery(c, tx, id, true);
    if (!canAct(c.actor!, d)) throw notFound('التوصيلة');
    if (['delivered', 'partial', 'failed', 'returned', 'cancelled'].includes(d.status)) {
      return { alreadyApplied: true, status: d.status as DeliveryStatus, collectedIds: [] as string[] };
    }
    const items = (await tx.query<any>('SELECT di.*, oi.order_id, oi.name FROM delivery_items di JOIN order_items oi ON oi.id = di.order_item_id WHERE di.delivery_id = $1 ORDER BY di.id FOR UPDATE OF di', [id])).rows;
    const pendingItems = items.filter((i) => i.outcome === 'pending');
    if (!pendingItems.length) throw conflict('NOTHING_PENDING', 'لا توجد بنود معلّقة في هذه التوصيلة');
    const given = new Map((input.items ?? []).map((i) => [i.deliveryItemId, i]));
    for (const k of given.keys()) if (!pendingItems.some((p) => p.id === k)) throw unprocessable('ITEM_NOT_PENDING', 'بند غير معلّق أو غير تابع لهذه التوصيلة');
    if (!input.allDelivered && !given.size) throw badRequest('OUTCOME_REQUIRED', 'حدّد نتيجة التسليم');

    // an unconfirmed "out" is implied when the result is entered directly
    if (d.status === 'assigned') {
      await tx.query("UPDATE deliveries SET status = 'out', out_at = $2 WHERE id = $1", [id, c.now()]);
      await transitionPackagesTx(tx, c, await pendingPackages(tx, id), 'out_for_delivery', { dedupe: `dlv:${id}:out:${d.version}`, holderId: d.courier_id });
    }

    const touchedPkgs = new Set<string>();
    const touchedItems = new Set<string>();
    let handed = 0;
    let sentBack = 0;
    for (const it of pendingItems) {
      const o = given.get(it.id);
      const left = it.qty - it.qty_delivered - it.qty_returned;
      const dlv = o?.delivered ?? (input.allDelivered ? left : 0);
      const ret = o?.returned ?? 0;
      if (!Number.isInteger(dlv) || !Number.isInteger(ret) || dlv < 0 || ret < 0 || dlv + ret > left) {
        throw unprocessable('INVALID_OUTCOME_QTY', `الكميات غير صالحة للبند «${it.name}» (المتبقي ${left})`);
      }
      const qd = it.qty_delivered + dlv;
      const qr = it.qty_returned + ret;
      const rest = it.qty - qd - qr;
      const outcome = rest > 0 ? 'failed' : qd > 0 ? 'delivered' : 'returned';
      const reason = o?.reason?.trim() || (rest > 0 || ret > 0 ? input.reason?.trim() || null : null);
      if ((rest > 0 || ret > 0) && !reason) throw badRequest('REASON_REQUIRED', `اذكر سبب عدم التسليم أو الإرجاع للبند «${it.name}»`);
      await tx.query('UPDATE delivery_items SET qty_delivered = $2, qty_returned = $3, outcome = $4, reason = $5, outcome_at = $6 WHERE id = $1', [it.id, qd, qr, outcome, reason, c.now()]);
      if (dlv > 0 || ret > 0) {
        await tx.query('UPDATE package_items SET qty_delivered = qty_delivered + $3, qty_returned = qty_returned + $4 WHERE package_id = $1 AND order_item_id = $2', [it.package_id, it.order_item_id, dlv, ret]);
      }
      if (ret > 0) {
        await tx.query('UPDATE order_items SET qty_returned = qty_returned + $2 WHERE id = $1', [it.order_item_id, ret]);
        await tx.query(
          `INSERT INTO exceptions(order_id, order_item_id, package_id, type, priority, qty, description, opened_by) VALUES ($1,$2,$3,'return','high',$4,$5,$6)`,
          [it.order_id, it.order_item_id, it.package_id, ret, `مرتجع أثناء التوصيل ${d.ref}: ${reason}`, c.actor!.id],
        );
      }
      handed += dlv;
      sentBack += ret;
      touchedPkgs.add(it.package_id);
      touchedItems.add(it.order_item_id);
    }

    // trip result
    const after = (await tx.query<{ q: number; d: number; r: number }>('SELECT SUM(qty)::int AS q, SUM(qty_delivered)::int AS d, SUM(qty_returned)::int AS r FROM delivery_items WHERE delivery_id = $1', [id])).rows[0];
    const status: DeliveryStatus = after.d === after.q ? 'delivered' : after.r === after.q ? 'returned' : after.d === 0 && after.r === 0 ? 'failed' : 'partial';
    const attemptNo = (await tx.query<{ n: number }>('SELECT COALESCE(MAX(attempt_no),0)::int + 1 AS n FROM delivery_attempts WHERE delivery_id = $1', [id])).rows[0].n;
    const next = input.nextAttemptAt ? new Date(input.nextAttemptAt) : null;
    await tx.query('INSERT INTO delivery_attempts(delivery_id, attempt_no, outcome, reason, next_attempt_at, at, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, attemptNo, status, input.reason?.trim() || null, next, c.now(), c.actor!.id]);

    // commission of an individual delivery is fixed at completion from the policy in force (null = decided when the run is generated)
    let commission: string | null = null;
    if (['delivered', 'partial'].includes(status) && d.kind === 'individual' && d.commission_usd == null) {
      const pol = await activeCommissionPolicy(tx, c.now().toISOString().slice(0, 10));
      if (pol?.approved) commission = pol.policy.delivery_individual_usd;
    }
    await tx.query(
      `UPDATE deliveries SET status = $2, completed_at = CASE WHEN $2 IN ('delivered','partial','returned') THEN $3 ELSE completed_at END,
              commission_usd = COALESCE(commission_usd, $4), notes = COALESCE($5, notes), version = version + 1 WHERE id = $1`,
      [id, status, c.now(), commission, input.notes?.trim() || null],
    );

    // packages: finish them when nothing is left, otherwise put them back on the shelf (or keep them out if another trip still holds them)
    for (const pid of touchedPkgs) {
      const st = (
        await tx.query<{ rest: number; delivered: number }>('SELECT SUM(qty - qty_delivered - qty_returned - qty_lost)::int AS rest, SUM(qty_delivered)::int AS delivered FROM package_items WHERE package_id = $1', [pid])
      ).rows[0];
      let to: PackageStatus;
      if (st.rest === 0) to = st.delivered > 0 ? 'delivered' : 'returned';
      else {
        const other = (
          await tx.query<{ status: string }>(
            `SELECT d2.status FROM delivery_items di JOIN deliveries d2 ON d2.id = di.delivery_id WHERE di.package_id = $1 AND d2.status IN ('assigned','out') AND di.outcome = 'pending' AND d2.id <> $2 ORDER BY (d2.status = 'out') DESC LIMIT 1`,
            [pid, id],
          )
        ).rows[0];
        to = other ? (other.status === 'out' ? 'out_for_delivery' : 'ready_for_delivery') : 'destination_received';
      }
      await transitionPackagesTx(tx, c, [pid], to, { dedupe: `dlv:${id}:res:${attemptNo}`, note: `توصيلة ${d.ref}` });
    }

    // cash collected: one pending payment per order, held by the courier
    const collectedIds: string[] = [];
    const orderIds = new Set(items.map((i) => i.order_id));
    for (const [idx, col] of (input.collections ?? []).entries()) {
      if (!orderIds.has(col.orderId)) throw unprocessable('ORDER_NOT_IN_DELIVERY', 'الطلب ليس ضمن هذه التوصيلة');
      const order = (await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [col.orderId])).rows[0];
      const p = await insertPayment(
        tx,
        c,
        order,
        { orderId: col.orderId, kind: 'delivery_collection', amount: col.amount, currency: col.currency, method: col.method ?? 'cash', receivedBy: d.courier_id, deliveryId: id, note: col.note ?? null, idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:col:${idx}` : null },
        'pending',
      );
      collectedIds.push(p.id);
    }

    await refreshOrdersOfItems(tx, [...touchedItems], { actorId: c.actor!.id, now: c.now() });
    for (const oid of orderIds) {
      const orderItems = (await tx.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1 LIMIT 1', [oid])).rows;
      if (orderItems.length && !touchedItems.size) await refreshOrdersOfItems(tx, [orderItems[0].id], { actorId: c.actor!.id, now: c.now() });
    }
    await audit(c, { action: 'delivery.outcome', entityType: 'deliveries', entityId: id, after: { status, handed, sentBack, collections: collectedIds.length } });
    return { status, handed, returned: sentBack, collectedIds, alreadyApplied: false };
  });
}

/** Failed or partly failed trip: put the leftover units back on a new attempt (same trip record, new date, optionally another courier). */
export async function rescheduleDelivery(ctx: Ctx, id: string, opts: { scheduledFor?: string | Date | null; courierId?: string | null; note?: string | null }) {
  assertCan(ctx, 'deliveries.assign');
  return inTx(ctx, async (tx, c) => {
    const d = await loadDelivery(c, tx, id, true);
    if (!['failed', 'partial'].includes(d.status)) throw conflict('INVALID_STATE', 'تُعاد جدولة التوصيلات الفاشلة أو الجزئية فقط');
    const left = (await tx.query<any>(`SELECT * FROM delivery_items WHERE delivery_id = $1 AND outcome = 'failed' FOR UPDATE`, [id])).rows;
    if (!left.length) throw conflict('NOTHING_LEFT', 'لا توجد بنود متبقية لإعادة جدولتها');
    for (const it of left) {
      const u = await availableUnits(tx, it.package_id, it.order_item_id, true);
      const want = it.qty - it.qty_delivered - it.qty_returned;
      if (!u || u.avail < want) throw unprocessable('QTY_NOT_AVAILABLE', 'بعض الوحدات لم تعد متاحة للتسليم');
      if (!['destination_received', 'ready_for_delivery'].includes(u.status)) throw unprocessable('PACKAGE_NOT_READY', 'الطرد ليس في مستودع الوجهة');
    }
    if (opts.courierId) {
      if (!(await isActiveUserWith(tx, opts.courierId, 'deliveries.update_own'))) throw unprocessable('INVALID_COURIER', 'المندوب غير صالح');
    }
    const sched = opts.scheduledFor ? new Date(opts.scheduledFor) : null;
    await tx.query(`UPDATE delivery_items SET outcome = 'pending', reason = NULL, outcome_at = NULL WHERE delivery_id = $1 AND outcome = 'failed'`, [id]);
    await tx.query(
      `UPDATE deliveries SET status = 'assigned', courier_id = COALESCE($2, courier_id), scheduled_for = COALESCE($3, scheduled_for), out_at = NULL, completed_at = NULL, notes = COALESCE($4, notes), version = version + 1 WHERE id = $1`,
      [id, opts.courierId ?? null, sched, opts.note?.trim() || null],
    );
    await transitionPackagesTx(tx, c, [...new Set(left.map((l) => l.package_id))], 'ready_for_delivery', { dedupe: `dlv:${id}:ready:${d.version}`, holderId: opts.courierId ?? d.courier_id });
    await audit(c, { action: 'delivery.reschedule', entityType: 'deliveries', entityId: id, after: { courierId: opts.courierId ?? d.courier_id } });
    return { status: 'assigned' as const };
  });
}

export async function reassignCourier(ctx: Ctx, id: string, courierId: string) {
  assertCan(ctx, 'deliveries.assign');
  return inTx(ctx, async (tx, c) => {
    const d = await loadDelivery(c, tx, id, true);
    if (!ACTIVE.includes(d.status)) throw conflict('INVALID_STATE', 'لا يمكن تغيير المندوب بعد إنهاء التوصيلة');
    if (d.courier_id === courierId) return { alreadyApplied: true };
    if (!(await isActiveUserWith(tx, courierId, 'deliveries.update_own'))) throw unprocessable('INVALID_COURIER', 'المندوب غير صالح');
    await tx.query('UPDATE deliveries SET courier_id = $2, version = version + 1 WHERE id = $1', [id, courierId]);
    await tx.query('UPDATE packages SET holder_id = $2 WHERE id IN (SELECT package_id FROM delivery_items WHERE delivery_id = $1 AND outcome = $3)', [id, courierId, 'pending']);
    await audit(c, { action: 'delivery.reassign', entityType: 'deliveries', entityId: id, before: { courierId: d.courier_id }, after: { courierId } });
    return { alreadyApplied: false };
  });
}

export async function cancelDelivery(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'deliveries.assign');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const d = await loadDelivery(c, tx, id, true);
    if (d.status === 'cancelled') return { alreadyApplied: true };
    if (!ACTIVE.includes(d.status)) throw conflict('INVALID_STATE', 'لا يمكن إلغاء توصيلة منتهية');
    const done = (await tx.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM delivery_items WHERE delivery_id = $1 AND (qty_delivered > 0 OR qty_returned > 0)', [id])).rows[0].n;
    if (done) throw conflict('HAS_RESULTS', 'سُجّلت نتائج لبعض البنود. استخدم إعادة الجدولة أو الاستثناءات.');
    const pay = (await tx.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM payments WHERE delivery_id = $1 AND status <> 'rejected'", [id])).rows[0].n;
    if (pay) throw conflict('HAS_COLLECTIONS', 'توجد مبالغ مقبوضة مرتبطة بالتوصيلة');
    const pk = await pendingPackages(tx, id);
    await tx.query("UPDATE deliveries SET status = 'cancelled', version = version + 1 WHERE id = $1", [id]);
    await tx.query("UPDATE delivery_items SET outcome = 'failed', reason = $2, outcome_at = $3 WHERE delivery_id = $1 AND outcome = 'pending'", [id, reason.trim(), c.now()]);
    for (const pid of pk) {
      const other = (await tx.query<{ status: string }>(`SELECT d2.status FROM delivery_items di JOIN deliveries d2 ON d2.id = di.delivery_id WHERE di.package_id = $1 AND d2.status IN ('assigned','out') AND di.outcome = 'pending' AND d2.id <> $2 ORDER BY (d2.status = 'out') DESC LIMIT 1`, [pid, id])).rows[0];
      await transitionPackagesTx(tx, c, [pid], other ? (other.status === 'out' ? 'out_for_delivery' : 'ready_for_delivery') : 'destination_received', { dedupe: `dlv:${id}:cancel`, note: reason });
    }
    await audit(c, { action: 'delivery.cancel', entityType: 'deliveries', entityId: id, reason });
    return { alreadyApplied: false };
  });
}

/** Wholesale trips get a commission chosen by the coordinator within the policy ceiling. */
export async function setDeliveryCommission(ctx: Ctx, id: string, amountUsd: string | number) {
  assertCan(ctx, 'deliveries.set_commission');
  const v = D(amountUsd);
  if (v.isNaN() || v.isNeg()) throw badRequest('INVALID_AMOUNT', 'المبلغ غير صالح');
  return inTx(ctx, async (tx, c) => {
    const d = await loadDelivery(c, tx, id, true);
    if (!['delivered', 'partial'].includes(d.status) && !ACTIVE.includes(d.status)) throw conflict('INVALID_STATE', 'لا يمكن تحديد العمولة لهذه التوصيلة');
    const pol = await activeCommissionPolicy(tx, c.now().toISOString().slice(0, 10));
    if (!pol) throw unprocessable('NO_POLICY', 'لا توجد سياسة عمولات معرّفة');
    const max = D(d.kind === 'wholesale' ? pol.policy.delivery_wholesale_max_usd : pol.policy.delivery_individual_usd);
    if (v.gt(max)) throw unprocessable('ABOVE_CEILING', `الحد الأقصى المسموح لهذه التوصيلة ${max.toFixed(2)} دولار`);
    const used = (await tx.query(`SELECT 1 FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id WHERE cl.delivery_id = $1 AND r.status IN ('approved','paid')`, [id])).rowCount;
    if (used) throw conflict('COMMISSION_FROZEN', 'العمولة مشمولة بدورة معتمدة');
    await tx.query('UPDATE deliveries SET commission_usd = $2, commission_set_by = $3, version = version + 1 WHERE id = $1', [id, round(v, 2).toString(), c.actor!.id]);
    await audit(c, { action: 'delivery.set_commission', entityType: 'deliveries', entityId: id, before: { commission: d.commission_usd }, after: { commission: round(v, 2).toFixed(2), policyApproved: pol.approved } });
    return { commissionUsd: round(v, 2).toFixed(2), policyApproved: pol.approved };
  });
}

// ───────────────────────── reads ─────────────────────────
export interface DeliveryFilters extends PageInput {
  q?: string;
  status?: string;
  courierId?: string;
  customerId?: string;
  orderId?: string;
  activeOnly?: boolean;
  from?: string;
  to?: string;
  sort?: string;
  dir?: string;
}

export async function listDeliveries(ctx: Ctx, f: DeliveryFilters = {}) {
  assertCan(ctx, ['deliveries.view_all', 'deliveries.assign', 'deliveries.view_own']);
  const a = ctx.actor!;
  const pg = pageOf(f);
  const w = new Where();
  if (!isStaff(a)) w.add('d.courier_id = ?', a.id);
  else if (f.courierId) w.add('d.courier_id = ?', f.courierId);
  if (f.status) w.add('d.status = ?', f.status);
  if (f.activeOnly) w.add("d.status IN ('assigned','out')");
  if (f.customerId) w.add('d.customer_id = ?', f.customerId);
  if (f.orderId) w.add('EXISTS (SELECT 1 FROM delivery_items di JOIN order_items oi ON oi.id = di.order_item_id WHERE di.delivery_id = d.id AND oi.order_id = ?::uuid)', f.orderId);
  if (f.from) w.add('d.assigned_at >= ?', new Date(f.from));
  if (f.to) w.add('d.assigned_at < ?', new Date(new Date(f.to).getTime() + 86400_000));
  if (f.q?.trim()) {
    const t = contains(f.q);
    w.add(`(d.ref ILIKE ${w.p(t)} OR c.full_name ILIKE ${w.p(t)} OR c.phone ILIKE ${w.p(t)} OR EXISTS (SELECT 1 FROM delivery_items di JOIN order_items oi ON oi.id = di.order_item_id JOIN orders o ON o.id = oi.order_id WHERE di.delivery_id = d.id AND o.ref ILIKE ${w.p(t)}))`);
  }
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries d JOIN customers c ON c.id = d.customer_id ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { assigned: 'd.assigned_at', scheduled: 'd.scheduled_for', status: 'd.status', ref: 'd.ref' }, f.activeOnly || !isStaff(a) ? 'd.scheduled_for' : 'd.assigned_at');
  const rows = (
    await q.query<any>(
      `SELECT d.id, d.ref, d.status, d.kind, d.courier_id, u.full_name AS courier_name, d.customer_id, c.full_name AS customer_name, c.phone AS customer_phone,
              d.delivery_governorate, d.delivery_address, d.contact_phone, d.amount_due::text, d.amount_currency, d.scheduled_for, d.assigned_at, d.out_at, d.completed_at, d.commission_usd::text, d.version,
              (SELECT COALESCE(SUM(qty),0)::int FROM delivery_items di WHERE di.delivery_id = d.id) AS units,
              (SELECT COALESCE(SUM(qty_delivered),0)::int FROM delivery_items di WHERE di.delivery_id = d.id) AS units_delivered,
              (SELECT string_agg(DISTINCT o.ref, ', ') FROM delivery_items di JOIN order_items oi ON oi.id = di.order_item_id JOIN orders o ON o.id = oi.order_id WHERE di.delivery_id = d.id) AS order_refs,
              (SELECT COALESCE(SUM(p.usd_amount * p.effect_sign),0)::text FROM payments p WHERE p.delivery_id = d.id AND p.status IN ('pending','approved')) AS collected_usd
         FROM deliveries d JOIN customers c ON c.id = d.customer_id JOIN users u ON u.id = d.courier_id ${w.sql}
        ORDER BY ${order}, d.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows.map((r) => ({ ...r, statusLabel: DELIVERY_STATUS_AR[r.status as DeliveryStatus] })), total, pg);
}

export async function getDelivery(ctx: Ctx, id: string) {
  assertCan(ctx, ['deliveries.view_all', 'deliveries.assign', 'deliveries.view_own']);
  const q = reader(ctx);
  const a = ctx.actor!;
  const d = await loadDelivery(ctx, q, id);
  const base = (
    await q.query<any>(
      `SELECT d.*, u.full_name AS courier_name, c.full_name AS customer_name, c.phone AS customer_phone, c.whatsapp_phone AS customer_whatsapp
         FROM deliveries d JOIN users u ON u.id = d.courier_id JOIN customers c ON c.id = d.customer_id WHERE d.id = $1`,
      [id],
    )
  ).rows[0];
  const items = (
    await q.query<any>(
      `SELECT di.id, di.qty, di.qty_delivered, di.qty_returned, di.outcome, di.reason, di.outcome_at, di.package_id, pk.code AS package_code, di.order_item_id, oi.name AS item_name,
              o.id AS order_id, o.ref AS order_ref
         FROM delivery_items di JOIN packages pk ON pk.id = di.package_id JOIN order_items oi ON oi.id = di.order_item_id JOIN orders o ON o.id = oi.order_id
        WHERE di.delivery_id = $1 ORDER BY o.ref, oi.position, pk.code`,
      [id],
    )
  ).rows;
  const attempts = (await q.query<any>('SELECT da.*, u.full_name AS actor_name FROM delivery_attempts da LEFT JOIN users u ON u.id = da.actor_id WHERE da.delivery_id = $1 ORDER BY da.attempt_no', [id])).rows;
  const collections = (
    await q.query<any>(
      `SELECT p.id, p.status, p.entry_kind, p.amount::text, p.currency, p.usd_amount::text, p.credited_amount::text, p.method, p.paid_at, o.ref AS order_ref,
              EXISTS (SELECT 1 FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted') AS settled
         FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.delivery_id = $1 ORDER BY p.paid_at, p.created_at`,
      [id],
    )
  ).rows;
  const spec = items.filter((i) => i.outcome === 'pending').map((i) => ({ orderItemId: i.order_item_id, qty: i.qty - i.qty_delivered - i.qty_returned }));
  const due = spec.length ? await computeDue(q, spec).catch(() => null) : null;
  const staff = isStaff(a);
  return {
    delivery: { ...base, statusLabel: DELIVERY_STATUS_AR[base.status as DeliveryStatus], commission_usd: staff || a.permissions.has('commissions.view_own') ? base.commission_usd : undefined },
    items,
    attempts,
    collections,
    dueNow: due ? { currency: due.currency, amount: due.amountDue, perOrder: due.perOrder } : null,
    actions: {
      out: canAct(a, d) && d.status === 'assigned',
      outcome: canAct(a, d) && ACTIVE.includes(d.status),
      reschedule: a.permissions.has('deliveries.assign') && ['failed', 'partial'].includes(d.status),
      reassign: a.permissions.has('deliveries.assign') && ACTIVE.includes(d.status),
      cancel: a.permissions.has('deliveries.assign') && ACTIVE.includes(d.status),
      setCommission: a.permissions.has('deliveries.set_commission') && d.kind === 'wholesale',
    },
  };
}

/** Packages in destination warehouses that can be put on a trip (grouped by customer for the assignment screen). */
export async function listDeliverable(ctx: Ctx, f: { q?: string; warehouseId?: string } = {}) {
  assertCan(ctx, 'deliveries.assign');
  const w = new Where();
  w.add("p.status IN ('destination_received','ready_for_delivery')");
  w.add("wh.kind = 'destination'");
  if (f.warehouseId) w.add('p.warehouse_id = ?', f.warehouseId);
  if (f.q?.trim()) {
    const t = contains(f.q);
    w.add(`(p.code ILIKE ${w.p(t)} OR o.ref ILIKE ${w.p(t)} OR c.full_name ILIKE ${w.p(t)} OR c.phone ILIKE ${w.p(t)})`);
  }
  const rows = (
    await reader(ctx).query<any>(
      `SELECT * FROM (
         SELECT c.id AS customer_id, c.full_name AS customer_name, c.phone AS customer_phone, o.id AS order_id, o.ref AS order_ref, o.delivery_governorate, p.id AS package_id, p.code AS package_code,
                p.status AS package_status, pi.order_item_id, oi.name AS item_name,
                pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost - pi.qty_missing
                  - COALESCE((SELECT SUM(di.qty - di.qty_delivered - di.qty_returned) FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id
                               WHERE di.package_id = pi.package_id AND di.order_item_id = pi.order_item_id AND d.status IN ('assigned','out') AND di.outcome = 'pending'), 0)::int AS available
           FROM package_items pi JOIN packages p ON p.id = pi.package_id JOIN warehouses wh ON wh.id = p.warehouse_id JOIN order_items oi ON oi.id = pi.order_item_id
           JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id ${w.sql}) x
        WHERE available > 0 ORDER BY customer_name, order_ref, package_code LIMIT 500`,
      w.params,
    )
  ).rows;
  return rows;
}

export async function listCouriers(ctx: Ctx) {
  assertCan(ctx, ['deliveries.assign', 'deliveries.view_all']);
  return (
    await reader(ctx).query<any>(
      `SELECT u.id, u.full_name, u.phone,
              (SELECT count(*)::int FROM deliveries d WHERE d.courier_id = u.id AND d.status IN ('assigned','out')) AS active_deliveries
         FROM users u WHERE u.is_active AND ${holdsPermissionSql('u', '$1')}
        ORDER BY u.full_name`,
      ['deliveries.update_own'],
    )
  ).rows;
}

export { dec as _dec };
