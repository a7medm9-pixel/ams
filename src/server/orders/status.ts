import { D } from '@/lib/money';
import { deriveOrderStatus, PKG_STAGES, STAGES, STAGE_LABEL_AR, type DerivedStatus, type ItemUnits, type OrderStatus, type Stage } from '@/lib/order-status';
import { deriveFeedbackToken, sha256Hex, normalizeCode } from '../crypto';
import type { Queryable } from '../db';
import { notFound } from '../errors';
import { loadOrderFinance } from '../finance/loaders';
import { getSetting } from '../settings';

/** Stages that a unit may legitimately skip: their tracking event is only emitted if units actually stopped there. */
const OPTIONAL_STAGES = new Set<Stage>(['awaiting_deposit', 'preparing', 'customs', 'ready_for_delivery']);
const POST_TRANSIT = new Set(['destination_received', 'ready_for_delivery', 'out_for_delivery']);

export async function loadUnits(q: Queryable, orderId: string): Promise<{ items: ItemUnits[]; ids: string[] }> {
  const items = (
    await q.query<{ id: string; qty: number; qty_cancelled: number; qty_returned: number; is_customer_owned: boolean }>(
      'SELECT id, qty, qty_cancelled, qty_returned, is_customer_owned FROM order_items WHERE order_id = $1 ORDER BY position, created_at, id',
      [orderId],
    )
  ).rows;
  if (!items.length) return { items: [], ids: [] };
  const ids = items.map((i) => i.id);
  const buys = (
    await q.query<{ order_item_id: string; status: string; remaining: number }>(
      `SELECT pi.order_item_id, p.status, SUM(pi.qty - pi.qty_received)::int AS remaining
         FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
        WHERE pi.order_item_id = ANY($1::uuid[]) AND NOT pi.cancelled AND p.status <> 'cancelled'
        GROUP BY pi.order_item_id, p.status`,
      [ids],
    )
  ).rows;
  const pk = (
    await q.query<{ order_item_id: string; status: string; und: number; missing: number; delivered: number }>(
      `SELECT pi.order_item_id, pk.status,
              SUM(pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost)::int AS und,
              SUM(LEAST(pi.qty_missing, pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost))::int AS missing,
              SUM(pi.qty_delivered)::int AS delivered
         FROM package_items pi JOIN packages pk ON pk.id = pi.package_id
        WHERE pi.order_item_id = ANY($1::uuid[]) AND pk.status NOT IN ('cancelled')
        GROUP BY pi.order_item_id, pk.status`,
      [ids],
    )
  ).rows;
  // received at a warehouse, not packed into a carton yet
  const stock = (
    await q.query<{ order_item_id: string; destination: boolean; n: number }>(
      `SELECT r.order_item_id, (w.kind = 'destination') AS destination, SUM(r.qty - r.qty_packed - r.qty_voided)::int AS n
         FROM item_receipts r JOIN warehouses w ON w.id = r.warehouse_id
        WHERE r.order_item_id = ANY($1::uuid[]) AND r.qty_packed + r.qty_voided < r.qty
        GROUP BY r.order_item_id, (w.kind = 'destination')`,
      [ids],
    )
  ).rows;
  return {
    ids,
    items: items.map((it) => {
      const pkg: ItemUnits['pkg'] = {};
      for (const r of stock.filter((x) => x.order_item_id === it.id)) {
        const k = r.destination ? 'destination_received' : 'origin_received';
        if (r.n > 0) pkg[k] = (pkg[k] ?? 0) + r.n;
      }
      let delivered = 0;
      for (const r of pk.filter((x) => x.order_item_id === it.id)) {
        delivered += r.delivered;
        if (!(PKG_STAGES as string[]).includes(r.status)) continue;
        // Units reported short at the destination are still "on the road": they must not advance the order's stage.
        const shortUnits = POST_TRANSIT.has(r.status) ? Math.min(r.missing, r.und) : 0;
        const here = r.und - shortUnits;
        if (here > 0) pkg[r.status as keyof ItemUnits['pkg']] = (pkg[r.status as keyof ItemUnits['pkg']] ?? 0) + here;
        if (shortUnits > 0) pkg.international_transit = (pkg.international_transit ?? 0) + shortUnits;
      }
      const mine = buys.filter((b) => b.order_item_id === it.id);
      return {
        qty: it.qty,
        cancelled: it.qty_cancelled,
        returned: it.qty_returned,
        customerOwned: it.is_customer_owned,
        purchasedOrdered: mine.filter((b) => b.status === 'ordered').reduce((a, b) => a + b.remaining, 0),
        purchasedShipped: mine.filter((b) => b.status === 'shipped' || b.status === 'partially_received').reduce((a, b) => a + b.remaining, 0),
        pkg,
        delivered,
      };
    }),
  };
}

export interface RefreshResult extends DerivedStatus {
  paymentStatus: string;
  changed: boolean;
}

/**
 * Recomputes the order's derived status, payment status and ETA from the current quantities, and appends
 * the (idempotent) public tracking events. Safe to call after ANY change touching the order.
 */
export async function refreshOrder(tx: Queryable, orderId: string, opts: { actorId?: string | null; now?: Date } = {}): Promise<RefreshResult> {
  const now = opts.now ?? new Date();
  const order = (
    await tx.query<{
      id: string; is_draft: boolean; confirmed_at: Date | null; cancelled_at: Date | null; deposit_required: string; derived_status: string; payment_status: string;
      delivered_at: Date | null; shipping_method: 'fast' | 'slow'; expected_at: Date | null; status_parts: any;
    }>('SELECT id, is_draft, confirmed_at, cancelled_at, deposit_required::text, derived_status, payment_status, delivered_at, shipping_method, expected_at, status_parts FROM orders WHERE id = $1 FOR UPDATE', [orderId])
  ).rows[0];
  if (!order) throw notFound('الطلب');
  const fin = (await loadOrderFinance(tx, [orderId])).get(orderId)!;
  const { items } = await loadUnits(tx, orderId);
  const depositRequired = D(order.deposit_required).gt(0);
  const d = deriveOrderStatus({
    isDraft: order.is_draft,
    confirmed: !!order.confirmed_at,
    depositRequired,
    depositSatisfied: fin.depositSatisfied,
    items,
  });
  let status: OrderStatus = d.status;
  if (order.cancelled_at) status = 'cancelled';
  const paymentStatus = fin.balance.status;
  const parts = { total: d.total, delivered: d.delivered, byStage: d.byStage, reached: d.reached, partial: d.partial };
  const changed = status !== order.derived_status || paymentStatus !== order.payment_status || JSON.stringify(order.status_parts) !== JSON.stringify(parts);

  // The order is cancelled automatically when every unit has been cancelled
  const autoCancel = !order.is_draft && !order.cancelled_at && items.length > 0 && d.total === 0 && d.delivered === 0 && status === 'cancelled';
  if (changed || autoCancel) {
    await tx.query(
      `UPDATE orders SET derived_status = $2, payment_status = $3, status_parts = $4::jsonb,
              status_updated_at = CASE WHEN derived_status <> $2 THEN $5 ELSE status_updated_at END,
              delivered_at = CASE WHEN $2 = 'delivered' THEN COALESCE(delivered_at, $5) ELSE delivered_at END,
              cancelled_at = CASE WHEN $6::boolean THEN COALESCE(cancelled_at, $5) ELSE cancelled_at END,
              cancel_reason = CASE WHEN $6::boolean THEN COALESCE(cancel_reason, 'أُلغيت كل البنود') ELSE cancel_reason END
        WHERE id = $1`,
      [orderId, status, paymentStatus, JSON.stringify(parts), now, autoCancel],
    );
  }

  // ── public tracking events (idempotent: one per stage & reached-count) ──
  if (!order.is_draft && !order.cancelled_at && d.total > 0) {
    for (const s of STAGES) {
      const n = d.reached[s];
      if (!n) continue;
      if (s === 'awaiting_deposit' && !depositRequired) continue;
      if (OPTIONAL_STAGES.has(s) && !(d.byStage[s] && d.byStage[s]! > 0)) continue;
      await tx.query(
        `INSERT INTO tracking_events(order_id, status_key, qty_reached, qty_total, title, occurred_at, source, actor_id, dedupe_key)
         VALUES ($1,$2,$3,$4,$5,$6,'system',$7,$8) ON CONFLICT (dedupe_key) DO NOTHING`,
        [orderId, s, n, d.total, STAGE_LABEL_AR[s], now, opts.actorId ?? null, `ord:${orderId}:${s}:${n}:${d.total}`],
      );
    }
  }

  // ── feedback link once the order is delivered ──
  if (status === 'delivered' && order.derived_status !== 'delivered') {
    const days = await getSetting<number>(tx, 'tracking.feedback_link_days');
    const token = deriveFeedbackToken(orderId);
    await tx.query(
      `INSERT INTO feedback(order_id, token_hash, expires_at) VALUES ($1,$2,$3) ON CONFLICT (order_id) DO NOTHING`,
      [orderId, sha256Hex(normalizeCode(token)), new Date(now.getTime() + days * 86400_000)],
    );
  }
  await refreshEta(tx, orderId);
  return { ...d, status, paymentStatus, changed: changed || autoCancel };
}

/** Expected delivery window: derived from the latest linked shipment ETA unless staff set a manual date. */
async function refreshEta(tx: Queryable, orderId: string) {
  const o = (await tx.query<{ expected_at: Date | null; shipping_method: 'fast' | 'slow'; derived_status: string }>(
    `SELECT expected_at, shipping_method, derived_status FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!o || ['delivered', 'cancelled', 'draft'].includes(o.derived_status)) return;
  const sh = (
    await tx.query<{ eta: Date | null }>(
      `SELECT MAX(s.eta_expected) AS eta
         FROM order_items oi JOIN package_items pi ON pi.order_item_id = oi.id
         JOIN shipment_packages sp ON sp.package_id = pi.package_id AND sp.active
         JOIN shipments s ON s.id = sp.shipment_id AND s.status IN ('confirmed','departed')
        WHERE oi.order_id = $1`,
      [orderId],
    )
  ).rows[0];
  const eta = sh?.eta ?? o.expected_at;
  if (!eta) return;
  const days = await getSetting<number>(tx, o.shipping_method === 'slow' ? 'tracking.eta_window_days_slow' : 'tracking.eta_window_days_fast');
  const from = new Date(new Date(eta).getTime() - days * 86400_000);
  const to = new Date(new Date(eta).getTime() + days * 86400_000);
  await tx.query(
    `UPDATE orders SET expected_at = COALESCE($2, expected_at), eta_from = $3, eta_to = $4
      WHERE id = $1 AND (eta_from IS DISTINCT FROM $3 OR eta_to IS DISTINCT FROM $4 OR ($2::timestamptz IS NOT NULL AND expected_at IS DISTINCT FROM $2))`,
    [orderId, sh?.eta ?? null, from, to],
  );
}

/** Refresh every order touched by the given order items (used after package / purchase / delivery changes). */
export async function refreshOrdersOfItems(tx: Queryable, itemIds: string[], opts: { actorId?: string | null; now?: Date } = {}) {
  if (!itemIds.length) return [];
  const ids = (await tx.query<{ order_id: string }>('SELECT DISTINCT order_id FROM order_items WHERE id = ANY($1::uuid[])', [itemIds])).rows.map((r) => r.order_id);
  for (const id of ids) await refreshOrder(tx, id, opts);
  return ids;
}
