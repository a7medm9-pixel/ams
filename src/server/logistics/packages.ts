import { D, round } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Tx } from '../db';
import { bump, contains, lockRow, nextRef, orderBy, pageOf, paged, Where, type PageInput } from '../common';
import { dayRange } from '../dates';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { assertAttachmentUsable, linkAttachment } from '../files';
import { withIdempotency } from '../idempotency';
import { refreshOrdersOfItems } from '../orders/status';
import { unpackCartonTx } from './receipts';
import { getSetting } from '../settings';

export type PackageStatus =
  | 'origin_received' | 'preparing' | 'international_transit' | 'customs' | 'destination_received'
  | 'ready_for_delivery' | 'out_for_delivery' | 'delivered' | 'returned' | 'lost' | 'cancelled';

export const PACKAGE_STATUS_AR: Record<PackageStatus, string> = {
  origin_received: 'وصل مستودع المنشأ',
  preparing: 'قيد التجهيز للشحن',
  international_transit: 'في الطريق إلى سوريا',
  customs: 'قيد التخليص',
  destination_received: 'وصل مستودع دمشق',
  ready_for_delivery: 'جاهز للتسليم',
  out_for_delivery: 'خرج للتوصيل',
  delivered: 'تم التسليم',
  returned: 'مرتجع',
  lost: 'مفقود',
  cancelled: 'ملغي',
};

/** Allowed manual / scan transitions. Shipment actions and delivery outcomes use the same table, so nothing can skip a step silently. */
export const TRANSITIONS: Record<PackageStatus, PackageStatus[]> = {
  origin_received: ['preparing', 'international_transit', 'lost', 'cancelled'],
  preparing: ['origin_received', 'international_transit', 'lost', 'cancelled'],
  international_transit: ['customs', 'destination_received', 'lost'],
  customs: ['destination_received', 'international_transit', 'lost'],
  destination_received: ['ready_for_delivery', 'out_for_delivery', 'lost'],
  ready_for_delivery: ['destination_received', 'out_for_delivery', 'lost'],
  out_for_delivery: ['delivered', 'returned', 'destination_received', 'ready_for_delivery'],
  delivered: ['returned'],
  returned: ['destination_received'],
  lost: [],
  cancelled: [],
};

const MOVEMENT_FOR: Partial<Record<PackageStatus, string>> = {
  preparing: 'adjust',
  international_transit: 'dispatch',
  customs: 'adjust',
  destination_received: 'arrive',
  ready_for_delivery: 'adjust',
  out_for_delivery: 'handover',
  delivered: 'deliver',
  returned: 'return',
};

/** A user may touch a warehouse only if assigned to it (or holds the view-all permission). */
export function assertWarehouseAccess(ctx: Ctx, warehouseId: string | null | undefined) {
  const a = ctx.actor;
  if (!a) throw forbidden();
  if (can(a, 'warehouse.view_all')) return;
  if (!warehouseId) return; // in transit: governed by the operation's own permission
  if (!a.warehouseIds.includes(warehouseId)) throw forbidden('هذا المستودع غير مُسند إليك');
}

export const canSeeWarehouse = (ctx: Ctx, wid: string | null) => !wid || can(ctx.actor, 'warehouse.view_all') || ctx.actor!.warehouseIds.includes(wid);

export interface ReceiveInput {
  warehouseId: string;
  supplierTrackingRef?: string | null;
  purchaseId?: string | null;
  items?: { orderItemId: string; qty: number }[];
  weightKg?: string | number | null;
  lengthCm?: string | number | null;
  widthCm?: string | number | null;
  heightCm?: string | number | null;
  isDamaged?: boolean;
  damageNotes?: string | null;
  notes?: string | null;
  photoAttachmentId?: string | null;
  shippingMethod?: 'fast' | 'slow';
  originCountry?: string | null;
  allowDuplicate?: boolean;
  idempotencyKey?: string | null;
}

/** Fills package_items from the purchase lines still waiting to arrive (FIFO). Marks purchases partially/fully received. */
async function allocateReceipt(tx: Tx, packageId: string, items: { orderItemId: string; qty: number }[], purchaseId?: string | null) {
  const touchedPurchases = new Set<string>();
  const orderItemIds: string[] = [];
  const merged = new Map<string, number>();
  for (const it of items) {
    if (!Number.isInteger(it.qty) || it.qty <= 0) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
    merged.set(it.orderItemId, (merged.get(it.orderItemId) ?? 0) + it.qty);
  }
  let singlePurchase: string | null = purchaseId ?? null;
  for (const [orderItemId, qty] of merged) {
    const lines = (
      await tx.query<{ id: string; purchase_id: string; remaining: number }>(
        `SELECT pi.id, pi.purchase_id, pi.qty - pi.qty_received AS remaining FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
          WHERE pi.order_item_id = $1 AND NOT pi.cancelled AND p.status <> 'cancelled' AND pi.qty > pi.qty_received
          ORDER BY (pi.purchase_id = $2::uuid) DESC, p.purchase_date, pi.created_at FOR UPDATE OF pi`,
        [orderItemId, purchaseId ?? null],
      )
    ).rows;
    let left = qty;
    for (const l of lines) {
      if (left === 0) break;
      const take = Math.min(left, l.remaining);
      await tx.query('UPDATE purchase_items SET qty_received = qty_received + $2 WHERE id = $1', [l.id, take]);
      touchedPurchases.add(l.purchase_id);
      singlePurchase = singlePurchase ?? l.purchase_id;
      left -= take;
    }
    if (left > 0) {
      const nm = (await tx.query<{ name: string }>('SELECT name FROM order_items WHERE id = $1', [orderItemId])).rows[0]?.name ?? '';
      throw unprocessable('OVER_RECEIPT', `الكمية المستلمة من «${nm}» تتجاوز ما تم شراؤه ولم يصل بعد (زيادة ${left}). سجّل الزائد ملاحظةً أو استثناءً.`);
    }
    try {
      await tx.query('INSERT INTO package_items(package_id, order_item_id, qty) VALUES ($1,$2,$3)', [packageId, orderItemId, qty]);
    } catch (e: any) {
      if (e?.code === '23514') throw unprocessable('OVER_PACKAGED', 'الكمية داخل الطرود تتجاوز الكمية المطلوبة لهذا البند');
      throw e;
    }
    orderItemIds.push(orderItemId);
  }
  for (const pid of touchedPurchases) {
    const r = (await tx.query<{ total: number; rec: number }>('SELECT SUM(qty)::int AS total, SUM(qty_received)::int AS rec FROM purchase_items WHERE purchase_id = $1 AND NOT cancelled', [pid])).rows[0];
    await tx.query('UPDATE purchases SET status = $2, version = version + 1 WHERE id = $1 AND status NOT IN (\'cancelled\')', [pid, r.rec >= r.total ? 'received' : 'partially_received']);
  }
  return { orderItemIds, purchaseId: singlePurchase };
}

export async function receivePackage(ctx: Ctx, input: ReceiveInput) {
  assertCan(ctx, 'warehouse.receive');
  assertWarehouseAccess(ctx, input.warehouseId);
  return withIdempotency(ctx, { scope: 'package.receive', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const wh = (await tx.query<{ id: string; kind: string; country: string; is_active: boolean }>('SELECT id, kind, country, is_active FROM warehouses WHERE id = $1', [input.warehouseId])).rows[0];
    if (!wh || !wh.is_active) throw notFound('المستودع');
    const ref = input.supplierTrackingRef?.trim() || null;
    if (ref && !input.allowDuplicate) {
      const dup = (await tx.query<{ id: string; code: string }>("SELECT id, code FROM packages WHERE supplier_tracking_ref = $1 AND status <> 'cancelled' LIMIT 1", [ref])).rows[0];
      if (dup) throw conflict('DUPLICATE_TRACKING', `رقم التتبع مستخدم في الطرد ${dup.code}. إن كان صندوقاً آخر بنفس الرقم فأكّد "السماح بالتكرار".`, { existingId: dup.id });
    }
    const divisor = await getSetting<number>(tx, 'finance.volumetric_divisor');
    const L = input.lengthCm != null ? D(input.lengthCm) : null;
    const W = input.widthCm != null ? D(input.widthCm) : null;
    const H = input.heightCm != null ? D(input.heightCm) : null;
    const vol = L && W && H ? L.mul(W).mul(H) : null;
    await assertAttachmentUsable(c, input.photoAttachmentId);
    const code = await nextRef(tx, 'PKG', 'package', c.now());
    const status: PackageStatus = wh.kind === 'destination' ? 'destination_received' : 'origin_received';
    const pid = (
      await tx.query<{ id: string }>(
        `INSERT INTO packages(code, status, shipping_method, origin_country, destination_country, warehouse_id, holder_id, supplier_tracking_ref, weight_kg, length_cm, width_cm, height_cm,
                              volumetric_kg, cbm, photo_attachment_id, notes, damage_notes, is_damaged, needs_matching, received_at, received_by, created_by)
         VALUES ($1,$2,$3,$4,'SY',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$6,$6) RETURNING id`,
        [
          code, status, input.shippingMethod ?? 'fast', input.originCountry ?? (wh.kind === 'destination' ? null : wh.country), wh.id, c.actor!.id, ref,
          input.weightKg != null ? D(input.weightKg).toString() : null, L?.toString() ?? null, W?.toString() ?? null, H?.toString() ?? null,
          vol ? round(vol.div(divisor), 3).toString() : null, vol ? round(vol.div(1_000_000), 4).toString() : null, input.photoAttachmentId ?? null, input.notes ?? null,
          input.damageNotes ?? null, !!input.isDamaged, !input.items?.length, c.now(),
        ],
      )
    ).rows[0].id;
    await linkAttachment(c, input.photoAttachmentId, 'packages', pid);
    let orderItemIds: string[] = [];
    let purchaseId: string | null = input.purchaseId ?? null;
    if (input.items?.length) {
      const a = await allocateReceipt(tx, pid, input.items, input.purchaseId);
      orderItemIds = a.orderItemIds;
      purchaseId = a.purchaseId;
      await tx.query('UPDATE packages SET purchase_id = $2 WHERE id = $1', [pid, purchaseId]);
    }
    await tx.query(
      `INSERT INTO inventory_movements(package_id, movement_type, to_warehouse_id, to_status, holder_id, occurred_at, actor_id, note, dedupe_key) VALUES ($1,'receive',$2,$3,$4,$5,$4,$6,$7)`,
      [pid, wh.id, status, c.actor!.id, c.now(), input.notes ?? null, `recv:${pid}`],
    );
    if (input.isDamaged && orderItemIds.length) {
      for (const oi of orderItemIds) {
        const o = (await tx.query<{ order_id: string }>('SELECT order_id FROM order_items WHERE id = $1', [oi])).rows[0];
        await tx.query(`INSERT INTO exceptions(order_id, order_item_id, package_id, type, priority, description, opened_by) VALUES ($1,$2,$3,'damage','high',$4,$5)`, [
          o.order_id, oi, pid, input.damageNotes ?? 'تلف ظاهر عند الاستلام', c.actor!.id,
        ]);
      }
    }
    await refreshOrdersOfItems(tx, orderItemIds, { actorId: c.actor!.id, now: c.now() });
    return { id: pid, code, status, needsMatching: !input.items?.length };
  });
}

/** Links an unmatched package to order lines after the fact. */
export async function matchPackage(ctx: Ctx, packageId: string, items: { orderItemId: string; qty: number }[], purchaseId?: string | null) {
  assertCan(ctx, 'warehouse.receive');
  if (!items?.length) throw badRequest('ITEMS_REQUIRED', 'حدد محتويات الطرد');
  return inTx(ctx, async (tx, c) => {
    const p = await lockRow(tx, 'packages', packageId);
    assertWarehouseAccess(c, p.warehouse_id);
    if (!p.needs_matching) throw conflict('ALREADY_MATCHED', 'الطرد مرتبط بطلبات مسبقاً');
    const a = await allocateReceipt(tx, packageId, items, purchaseId);
    await tx.query('UPDATE packages SET needs_matching = false, purchase_id = $2, version = version + 1 WHERE id = $1', [packageId, a.purchaseId]);
    await refreshOrdersOfItems(tx, a.orderItemIds, { actorId: c.actor!.id, now: c.now() });
  });
}

export async function updatePackage(
  ctx: Ctx,
  id: string,
  patch: { weightKg?: string | number | null; lengthCm?: string | number | null; widthCm?: string | number | null; heightCm?: string | number | null; notes?: string | null; shippingMethod?: 'fast' | 'slow'; isDamaged?: boolean; damageNotes?: string | null; photoAttachmentId?: string | null },
  expectedVersion?: number,
) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.move']);
  return inTx(ctx, async (tx, c) => {
    const p = await lockRow(tx, 'packages', id, expectedVersion);
    assertWarehouseAccess(c, p.warehouse_id);
    if (patch.photoAttachmentId !== undefined) await assertAttachmentUsable(c, patch.photoAttachmentId);
    const divisor = await getSetting<number>(tx, 'finance.volumetric_divisor');
    const pick = (k: 'lengthCm' | 'widthCm' | 'heightCm', col: string) => (patch[k] !== undefined ? (patch[k] == null ? null : D(patch[k]!)) : p[col] == null ? null : D(p[col]));
    const L = pick('lengthCm', 'length_cm');
    const W = pick('widthCm', 'width_cm');
    const H = pick('heightCm', 'height_cm');
    const vol = L && W && H ? L.mul(W).mul(H) : null;
    await tx.query(
      `UPDATE packages SET weight_kg = CASE WHEN $2::boolean THEN $3 ELSE weight_kg END, length_cm = $4, width_cm = $5, height_cm = $6, volumetric_kg = $7, cbm = $8,
              notes = CASE WHEN $9::boolean THEN $10 ELSE notes END, shipping_method = COALESCE($11, shipping_method), is_damaged = COALESCE($12, is_damaged),
              damage_notes = CASE WHEN $13::boolean THEN $14 ELSE damage_notes END, photo_attachment_id = CASE WHEN $15::boolean THEN $16 ELSE photo_attachment_id END, version = version + 1
        WHERE id = $1`,
      [id, patch.weightKg !== undefined, patch.weightKg != null ? D(patch.weightKg).toString() : null, L?.toString() ?? null, W?.toString() ?? null, H?.toString() ?? null,
       vol ? round(vol.div(divisor), 3).toString() : null, vol ? round(vol.div(1_000_000), 4).toString() : null, patch.notes !== undefined, patch.notes ?? null,
       patch.shippingMethod ?? null, patch.isDamaged ?? null, patch.damageNotes !== undefined, patch.damageNotes ?? null, patch.photoAttachmentId !== undefined, patch.photoAttachmentId ?? null],
    );
    if (patch.photoAttachmentId) await linkAttachment(c, patch.photoAttachmentId, 'packages', id);
  });
}

export interface TransitionOpts {
  note?: string | null;
  /** warehouse where the packages end up (arrivals) */
  toWarehouseId?: string | null;
  shipmentId?: string | null;
  /** makes the movement + tracking idempotent per package and target: `${dedupe}:${pkg}:${to}` */
  dedupe?: string | null;
  /** who physically holds the package afterwards (defaults to the acting user; couriers hold packages that are out for delivery) */
  holderId?: string | null;
}

/**
 * A package that reaches the destination warehouse ends its membership in the active shipment (receipt_status received/partial) and,
 * once no package of that shipment is still pending, the shipment itself becomes "received". Works the same whether the receipt was
 * entered from the shipment screen or by scanning a single package — both paths lead to one consistent state.
 */
export async function syncShipmentOnReceipt(tx: Tx, c: Ctx, packageIds: string[]) {
  if (!packageIds.length) return;
  const now = c.now();
  const rows = (
    await tx.query<{ id: string; shipment_id: string; package_id: string; short: boolean }>(
      `SELECT sp.id, sp.shipment_id, sp.package_id,
              EXISTS (SELECT 1 FROM package_items pi WHERE pi.package_id = sp.package_id AND pi.qty_missing > 0) AS short
         FROM shipment_packages sp WHERE sp.package_id = ANY($1::uuid[]) AND sp.active`,
      [packageIds],
    )
  ).rows;
  const shipments = new Set<string>();
  for (const r of rows) {
    await tx.query(`UPDATE shipment_packages SET active = false, receipt_status = $2, end_reason = 'received', ended_at = $3 WHERE id = $1`, [r.id, r.short ? 'partial' : 'received', now]);
    shipments.add(r.shipment_id);
  }
  for (const sid of shipments) await finalizeShipmentReceipt(tx, c, sid);
}

/** Moves a departed/arrived shipment to "arrived" (some packages pending) or "received" (none pending). Idempotent. */
export async function finalizeShipmentReceipt(tx: Tx, c: Ctx, shipmentId: string) {
  const s = (await tx.query<{ status: string }>('SELECT status FROM shipments WHERE id = $1 FOR UPDATE', [shipmentId])).rows[0];
  if (!s || !['departed', 'arrived'].includes(s.status)) return;
  const remaining = (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM shipment_packages WHERE shipment_id = $1 AND active', [shipmentId])).rows[0].n;
  const to = remaining === 0 ? 'received' : 'arrived';
  if (to === s.status) return;
  await tx.query(
    `UPDATE shipments SET status = $2, arrived_at = COALESCE(arrived_at, $3), received_at = CASE WHEN $2 = 'received' THEN $3 ELSE received_at END, version = version + 1 WHERE id = $1`,
    [shipmentId, to, c.now()],
  );
}

/** One open "shortage" exception per (package, order item): repeating the report updates it instead of duplicating it. */
export async function openShortage(tx: Tx, c: Ctx, o: { packageId: string; shipmentId?: string | null; orderItemId: string; qty: number; priority: 'high' | 'urgent'; description: string }) {
  const oi = (await tx.query<{ order_id: string }>('SELECT order_id FROM order_items WHERE id = $1', [o.orderItemId])).rows[0];
  if (!oi) throw notFound('بند الطلب');
  const ex = (await tx.query<{ id: string }>(`SELECT id FROM exceptions WHERE package_id = $1 AND order_item_id = $2 AND type = 'shortage' AND status = 'open' LIMIT 1`, [o.packageId, o.orderItemId])).rows[0];
  if (ex) {
    await tx.query('UPDATE exceptions SET qty = $2, description = $3, priority = $4 WHERE id = $1', [ex.id, o.qty, o.description, o.priority]);
    return ex.id;
  }
  return (
    await tx.query<{ id: string }>(
      `INSERT INTO exceptions(order_id, order_item_id, package_id, shipment_id, type, priority, qty, description, opened_by) VALUES ($1,$2,$3,$4,'shortage',$5,$6,$7,$8) RETURNING id`,
      [oi.order_id, o.orderItemId, o.packageId, o.shipmentId ?? null, o.priority, o.qty, o.description, c.actor?.id ?? null],
    )
  ).rows[0].id;
}

/** A package that had been reported missing turns up and is received: its shortage is closed automatically. */
async function recoverMissingPackages(tx: Tx, c: Ctx, packageIds: string[]) {
  for (const id of packageIds) {
    const r = await tx.query(`UPDATE shipment_packages SET receipt_status = 'received', end_reason = 'received' WHERE package_id = $1 AND receipt_status = 'missing' AND end_reason = 'missing'`, [id]);
    if (!r.rowCount) continue;
    await tx.query('UPDATE package_items SET qty_missing = 0 WHERE package_id = $1 AND qty_missing > 0', [id]);
    await tx.query(
      `UPDATE exceptions SET status = 'resolved', resolution = 'وُجد الطرد واستُلم', resolved_by = $2, resolved_at = $3 WHERE package_id = $1 AND type = 'shortage' AND status = 'open'`,
      [id, c.actor?.id ?? null, c.now()],
    );
  }
}

/**
 * Moves packages along their lifecycle. Idempotent: a package already at the target is skipped, movement rows carry a dedupe key
 * and tracking events are cumulative — repeating the call (or a retry after a network drop) never duplicates anything.
 */
export async function transitionPackagesTx(tx: Tx, c: Ctx, packageIds: string[], to: PackageStatus, opts: TransitionOpts = {}) {
  const changed: string[] = [];
  const skipped: string[] = [];
  const affectedItems: string[] = [];
  for (const id of packageIds) {
    const p = (await tx.query<any>('SELECT * FROM packages WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw notFound('الطرد');
    if (p.status === to) {
      skipped.push(id);
      continue;
    }
    if (!TRANSITIONS[p.status as PackageStatus]?.includes(to)) {
      throw conflict('INVALID_TRANSITION', `لا يمكن نقل الطرد ${p.code} من «${PACKAGE_STATUS_AR[p.status as PackageStatus]}» إلى «${PACKAGE_STATUS_AR[to]}»`, { code: p.code, from: p.status, to });
    }
    if (p.needs_matching && ['international_transit', 'customs', 'destination_received', 'ready_for_delivery', 'out_for_delivery', 'delivered'].includes(to)) {
      throw unprocessable('NEEDS_MATCHING', `الطرد ${p.code} غير مرتبط بطلب بعد. اربطه أولاً.`);
    }
    const wh = to === 'destination_received' ? opts.toWarehouseId ?? p.warehouse_id : to === 'international_transit' || to === 'customs' ? null : p.warehouse_id;
    const holder = opts.holderId ?? c.actor?.id ?? null;
    await tx.query('UPDATE packages SET status = $2, warehouse_id = $3, holder_id = $4, version = version + 1 WHERE id = $1', [id, to, wh, holder]);
    await tx.query(
      `INSERT INTO inventory_movements(package_id, movement_type, from_warehouse_id, to_warehouse_id, shipment_id, from_status, to_status, holder_id, occurred_at, actor_id, note, dedupe_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$12,$10,$11) ON CONFLICT (dedupe_key) DO NOTHING`,
      [id, MOVEMENT_FOR[to] ?? 'adjust', p.warehouse_id, wh, opts.shipmentId ?? null, p.status, to, holder, c.now(), opts.note ?? null, opts.dedupe ? `${opts.dedupe}:${id}:${to}` : null, c.actor?.id ?? null],
    );
    changed.push(id);
  }
  if (changed.length && to === 'destination_received') {
    await recoverMissingPackages(tx, c, changed);
    await syncShipmentOnReceipt(tx, c, changed);
  }
  if (changed.length) {
    const items = (await tx.query<{ order_item_id: string }>('SELECT DISTINCT order_item_id FROM package_items WHERE package_id = ANY($1::uuid[])', [changed])).rows.map((r) => r.order_item_id);
    affectedItems.push(...items);
    await refreshOrdersOfItems(tx, items, { actorId: c.actor?.id ?? null, now: c.now() });
  }
  return { changed, skipped, orderItemIds: affectedItems };
}

/** Manual / scan-driven transition by warehouse staff. */
export async function transitionPackages(ctx: Ctx, ids: string[], to: PackageStatus, opts: TransitionOpts & { idempotencyKey?: string | null } = {}) {
  assertCan(ctx, ['warehouse.move', 'warehouse.scan', 'shipments.manage']);
  if (['international_transit', 'customs'].includes(to) && !can(ctx.actor, 'shipments.manage')) throw forbidden('نقل الطرود إلى الشحن الدولي يتم عبر الشحنة');
  if (['out_for_delivery', 'delivered', 'returned'].includes(to)) throw forbidden('حالات التسليم تُسجَّل عبر شاشة التوصيل');
  if (to === 'lost' || to === 'cancelled') throw forbidden('استخدم "تأكيد فقدان" أو إلغاء الطرد بسبب موثّق');
  return withIdempotency(ctx, { scope: 'package.transition', key: opts.idempotencyKey, payload: { ids, to, note: opts.note ?? null } }, async (tx, c) => {
    for (const id of ids) {
      const p = (await tx.query<{ warehouse_id: string | null }>('SELECT warehouse_id FROM packages WHERE id = $1', [id])).rows[0];
      if (!p) throw notFound('الطرد');
      assertWarehouseAccess(c, p.warehouse_id);
    }
    if (opts.toWarehouseId) assertWarehouseAccess(c, opts.toWarehouseId);
    const r = await transitionPackagesTx(tx, c, ids, to, opts);
    return { changed: r.changed.length, skipped: r.skipped.length };
  });
}

/** Cancels a package that never left (e.g. wrong entry). Units return to the "purchased, not received" pool. */
export async function cancelPackage(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'warehouse.manage');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'السبب مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const p = await lockRow(tx, 'packages', id);
    // a carton packed from received items is opened again: its units go back to "waiting to be packed", purchases stay received
    if (p.packed_from_stock) return unpackCartonTx(tx, c, id, reason);
    if (!['origin_received', 'preparing', 'destination_received'].includes(p.status)) throw conflict('NOT_CANCELLABLE', 'لا يمكن إلغاء طرد بعد مغادرته');
    if ((await tx.query('SELECT 1 FROM shipment_packages WHERE package_id = $1 AND active', [id])).rowCount) throw conflict('IN_SHIPMENT', 'أزل الطرد من الشحنة أولاً');
    if ((await tx.query('SELECT 1 FROM package_items WHERE package_id = $1 AND (qty_delivered > 0 OR qty_returned > 0)', [id])).rowCount) throw conflict('HAS_DELIVERIES', 'سُلِّمت قطع من هذا الطرد');
    const items = (await tx.query<any>('SELECT * FROM package_items WHERE package_id = $1', [id])).rows;
    // give the received quantities back to their purchase lines (latest first)
    for (const it of items) {
      let left = it.qty - it.qty_lost;
      const lines = (await tx.query<any>(`SELECT id, qty_received FROM purchase_items WHERE order_item_id = $1 AND qty_received > 0 ORDER BY created_at DESC FOR UPDATE`, [it.order_item_id])).rows;
      for (const l of lines) {
        if (left <= 0) break;
        const back = Math.min(left, l.qty_received);
        await tx.query('UPDATE purchase_items SET qty_received = qty_received - $2 WHERE id = $1', [l.id, back]);
        left -= back;
      }
    }
    const purchases = (await tx.query<{ purchase_id: string }>('SELECT DISTINCT pi.purchase_id FROM purchase_items pi WHERE pi.order_item_id = ANY($1::uuid[])', [items.map((i) => i.order_item_id)])).rows;
    for (const pu of purchases) {
      const r = (await tx.query<{ total: number; rec: number }>('SELECT COALESCE(SUM(qty),0)::int AS total, COALESCE(SUM(qty_received),0)::int AS rec FROM purchase_items WHERE purchase_id = $1 AND NOT cancelled', [pu.purchase_id])).rows[0];
      await tx.query("UPDATE purchases SET status = CASE WHEN $2 = 0 THEN 'shipped' WHEN $2 >= $3 THEN 'received' ELSE 'partially_received' END, version = version + 1 WHERE id = $1 AND status <> 'cancelled'", [pu.purchase_id, r.rec, r.total]);
    }
    await tx.query("UPDATE packages SET status = 'cancelled', version = version + 1 WHERE id = $1", [id]);
    await tx.query(`INSERT INTO inventory_movements(package_id, movement_type, from_warehouse_id, from_status, to_status, actor_id, note) VALUES ($1,'adjust',$2,$3,'cancelled',$4,$5)`, [id, p.warehouse_id, p.status, c.actor!.id, reason]);
    await audit(c, { action: 'package.cancel', entityType: 'packages', entityId: id, reason });
    await refreshOrdersOfItems(tx, items.map((i) => i.order_item_id), { actorId: c.actor!.id, now: c.now() });
  });
}

/**
 * Confirms that units are lost / short. The order loses those units (the customer is not charged for them), while the cost we already paid is
 * recognised as an order-owned "lost goods" expense, so profit is never overstated and nothing is counted twice.
 */
export async function confirmLoss(ctx: Ctx, packageItemId: string, qty: number, reason: string, opts: { lossUsd?: string | number } = {}) {
  assertCan(ctx, ['warehouse.manage', 'exceptions.manage']);
  if (!Number.isInteger(qty) || qty <= 0) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'السبب مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const pi = (await tx.query<any>('SELECT * FROM package_items WHERE id = $1 FOR UPDATE', [packageItemId])).rows[0];
    if (!pi) throw notFound('بند الطرد');
    const open = pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost;
    if (qty > open) throw unprocessable('QTY_EXCEEDS', `المتاح للتسجيل كمفقود ${open} فقط`);
    const oi = (await tx.query<any>('SELECT * FROM order_items WHERE id = $1 FOR UPDATE', [pi.order_item_id])).rows[0];
    // unit cost in USD from actual purchases (average) or the planned cost; explicit lossUsd overrides
    let lossUsd: ReturnType<typeof D>;
    if (opts.lossUsd != null) lossUsd = D(opts.lossUsd);
    else {
      const rows = (await tx.query<{ qty: number; unit_cost: string; fx: string }>(
        `SELECT pi.qty, pi.unit_cost::text, p.fx_rate::text AS fx FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE pi.order_item_id = $1 AND NOT pi.cancelled AND p.status <> 'cancelled'`, [oi.id])).rows;
      const q = rows.reduce((a, r) => a + r.qty, 0);
      if (q > 0) lossUsd = round(rows.reduce((a, r) => a.plus(D(r.unit_cost).mul(r.qty).div(D(r.fx))), D(0)).div(q).mul(qty), 2);
      else if (oi.buy_unit_price != null) lossUsd = round(D(oi.buy_unit_price).div(D(oi.buy_fx_rate)).mul(qty), 2);
      else throw unprocessable('COST_UNKNOWN', 'تكلفة هذا البند غير معروفة؛ أدخل قيمة الخسارة بالدولار يدوياً.');
    }
    if (lossUsd.isNaN() || lossUsd.isNeg()) throw badRequest('INVALID_AMOUNT', 'قيمة الخسارة غير صالحة');
    // The loss expense must be recorded BEFORE the sale quantity shrinks, using the cost owner = the order.
    const cat = (await tx.query<{ id: string }>("SELECT id FROM expense_categories WHERE key = 'goods_loss'")).rows[0] ?? (await tx.query<{ id: string }>("SELECT id FROM expense_categories WHERE key = 'other'")).rows[0];
    const slice = (await tx.query<{ shipment_id: string }>(
      `SELECT sp.shipment_id FROM shipment_packages sp WHERE sp.package_id = $1 AND (sp.active OR sp.end_reason IN ('received','missing')) ORDER BY sp.added_at DESC LIMIT 1`, [pi.package_id])).rows[0]?.shipment_id ?? null;
    const sh = slice ? (await tx.query<{ financial_status: string }>('SELECT financial_status FROM shipments WHERE id = $1', [slice])).rows[0] : null;
    if (sh?.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً. أعد فتحها قبل تسجيل الفقدان.');
    if (lossUsd.gt(0)) {
      await tx.query(
        `INSERT INTO expenses(category_id, owner_type, owner_order_id, slice_shipment_id, amount, currency, fx_rate, usd_amount, description, status, approved_by, approved_at, created_by)
         VALUES ($1,'order',$2,$3,$4,'USD',1,$4,$5,'approved',$6,$7,$6)`,
        [cat.id, oi.order_id, slice, lossUsd.toString(), `خسارة بضاعة مفقودة (${qty} × ${oi.name}): ${reason.trim()}`, c.actor!.id, c.now()],
      );
    }
    await tx.query('UPDATE package_items SET qty_lost = qty_lost + $2, qty_missing = GREATEST(qty_missing - $2, 0) WHERE id = $1', [packageItemId, qty]);
    await tx.query('UPDATE order_items SET qty_cancelled = qty_cancelled + $2 WHERE id = $1', [oi.id, qty]);
    await bump(tx, 'orders', oi.order_id);
    await audit(c, { action: 'package.confirm_loss', entityType: 'package_items', entityId: packageItemId, after: { qty, lossUsd: lossUsd.toFixed(2) }, reason });
    await refreshOrdersOfItems(tx, [oi.id], { actorId: c.actor!.id, now: c.now() });
    return { lossUsd: lossUsd.toFixed(2) };
  });
}

/** Units reported short at receipt turn up: they rejoin the package's stage. */
export async function markFound(ctx: Ctx, packageItemId: string, qty: number, note?: string | null) {
  assertCan(ctx, ['warehouse.move', 'warehouse.manage', 'exceptions.manage']);
  if (!Number.isInteger(qty) || qty <= 0) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
  return inTx(ctx, async (tx, c) => {
    const pi = (await tx.query<any>('SELECT pi.*, p.warehouse_id FROM package_items pi JOIN packages p ON p.id = pi.package_id WHERE pi.id = $1 FOR UPDATE OF pi', [packageItemId])).rows[0];
    if (!pi) throw notFound('بند الطرد');
    assertWarehouseAccess(c, pi.warehouse_id);
    if (qty > pi.qty_missing) throw unprocessable('QTY_EXCEEDS', `المسجّل كناقص ${pi.qty_missing} فقط`);
    await tx.query('UPDATE package_items SET qty_missing = qty_missing - $2 WHERE id = $1', [packageItemId, qty]);
    const left = (await tx.query<{ n: number }>('SELECT COALESCE(SUM(qty_missing),0)::int AS n FROM package_items WHERE package_id = $1', [pi.package_id])).rows[0].n;
    if (left === 0) {
      await tx.query(`UPDATE exceptions SET status = 'resolved', resolution = $3, resolved_by = $2, resolved_at = $4 WHERE package_id = $1 AND type = 'shortage' AND status = 'open'`, [pi.package_id, c.actor!.id, note?.trim() || 'وُجدت القطع الناقصة', c.now()]);
      await tx.query(`UPDATE shipment_packages SET receipt_status = 'received' WHERE package_id = $1 AND receipt_status = 'partial' AND end_reason = 'received'`, [pi.package_id]);
    }
    await audit(c, { action: 'package.mark_found', entityType: 'package_items', entityId: packageItemId, after: { qty } });
    await refreshOrdersOfItems(tx, [pi.order_item_id], { actorId: c.actor!.id, now: c.now() });
  });
}

// ───────────────────────── reads ─────────────────────────
export interface PackageFilters extends PageInput {
  q?: string;
  status?: string;
  warehouseId?: string;
  shipmentId?: string;
  orderId?: string;
  needsMatching?: boolean;
  unassigned?: boolean;
  /** only packages that physically sit in a warehouse right now (not in transit, delivered, lost or cancelled) */
  held?: boolean;
  sort?: string;
  dir?: string;
}

export async function listPackages(ctx: Ctx, f: PackageFilters = {}) {
  assertCan(ctx, ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan']);
  const a = ctx.actor!;
  const pg = pageOf(f);
  const w = new Where();
  if (!can(a, 'warehouse.view_all') && !can(a, 'shipments.view')) {
    if (!a.warehouseIds.length) w.add('false');
    else w.add('p.warehouse_id = ANY(?::uuid[])', a.warehouseIds);
  }
  if (f.status) w.add('p.status = ?', f.status);
  if (f.warehouseId) w.add('p.warehouse_id = ?', f.warehouseId);
  if (f.shipmentId) w.add('EXISTS (SELECT 1 FROM shipment_packages sp WHERE sp.package_id = p.id AND sp.shipment_id = ? AND sp.active)', f.shipmentId);
  if (f.orderId) w.add('EXISTS (SELECT 1 FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id WHERE pi.package_id = p.id AND oi.order_id = ?::uuid)', f.orderId);
  if (f.needsMatching) w.add('p.needs_matching');
  if (f.held) w.add('p.warehouse_id IS NOT NULL AND p.status = ANY(?::text[])', HELD_STATUSES);
  if (f.unassigned) w.add("NOT EXISTS (SELECT 1 FROM shipment_packages sp WHERE sp.package_id = p.id AND sp.active) AND p.status IN ('origin_received','preparing')");
  if (f.q?.trim()) {
    const t = contains(f.q);
    w.add(`(p.code ILIKE ${w.p(t)} OR p.supplier_tracking_ref ILIKE ${w.p(t)} OR EXISTS (SELECT 1 FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id WHERE pi.package_id = p.id AND o.ref ILIKE ${w.p(t)}))`);
  }
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM packages p ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { created: 'p.created_at', code: 'p.code', status: 'p.status', received: 'p.received_at' }, 'p.created_at');
  const rows = (
    await q.query<any>(
      `SELECT p.id, p.code, p.status, p.shipping_method, p.warehouse_id, wh.name AS warehouse_name, p.supplier_tracking_ref, p.weight_kg::text, p.volumetric_kg::text, p.is_damaged, p.needs_matching,
              p.received_at, p.version, p.label_printed_at, p.packed_from_stock,
              (SELECT string_agg(DISTINCT o.ref, ', ') FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id WHERE pi.package_id = p.id) AS order_refs,
              (SELECT COALESCE(SUM(pi.qty),0)::int FROM package_items pi WHERE pi.package_id = p.id) AS units,
              (SELECT s.ref FROM shipment_packages sp JOIN shipments s ON s.id = sp.shipment_id WHERE sp.package_id = p.id AND sp.active LIMIT 1) AS shipment_ref,
              (SELECT sp.shipment_id FROM shipment_packages sp WHERE sp.package_id = p.id AND sp.active LIMIT 1) AS shipment_id
         FROM packages p LEFT JOIN warehouses wh ON wh.id = p.warehouse_id ${w.sql} ORDER BY ${order}, p.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}

/** Look up by package code or supplier tracking number (scan or manual entry). */
export async function findPackage(ctx: Ctx, codeOrRef: string) {
  assertCan(ctx, ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan']);
  const t = codeOrRef.trim();
  if (!t) throw badRequest('CODE_REQUIRED', 'أدخل الرمز');
  const p = (await reader(ctx).query<{ id: string; warehouse_id: string | null }>(
    `SELECT id, warehouse_id FROM packages WHERE upper(code) = upper($1) OR supplier_tracking_ref = $1 ORDER BY (upper(code) = upper($1)) DESC LIMIT 1`, [t])).rows[0];
  if (!p || !canSeeWarehouse(ctx, p.warehouse_id) && !can(ctx.actor, 'shipments.view')) throw notFound('الطرد');
  return getPackage(ctx, p.id);
}

export async function getPackage(ctx: Ctx, id: string) {
  assertCan(ctx, ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan']);
  const q = reader(ctx);
  const p = (await q.query<any>('SELECT p.*, wh.name AS warehouse_name, hu.full_name AS holder_name FROM packages p LEFT JOIN warehouses wh ON wh.id = p.warehouse_id LEFT JOIN users hu ON hu.id = p.holder_id WHERE p.id = $1', [id])).rows[0];
  if (!p || (!canSeeWarehouse(ctx, p.warehouse_id) && !can(ctx.actor, 'shipments.view'))) throw notFound('الطرد');
  const items = (
    await q.query<any>(
      `SELECT pi.id, pi.order_item_id, pi.qty, pi.qty_delivered, pi.qty_returned, pi.qty_lost, pi.qty_missing, pi.qty_damaged, oi.name, oi.url, o.id AS order_id, o.ref AS order_ref, c.full_name AS customer_name
         FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id WHERE pi.package_id = $1 ORDER BY o.ref, oi.position`,
      [id],
    )
  ).rows;
  const moves = (
    await q.query<any>(
      `SELECT m.id, m.movement_type, m.from_status, m.to_status, m.occurred_at, m.note, u.full_name AS actor_name, fw.name AS from_wh, tw.name AS to_wh
         FROM inventory_movements m LEFT JOIN users u ON u.id = m.actor_id LEFT JOIN warehouses fw ON fw.id = m.from_warehouse_id LEFT JOIN warehouses tw ON tw.id = m.to_warehouse_id
        WHERE m.package_id = $1 ORDER BY m.occurred_at, m.id`,
      [id],
    )
  ).rows;
  const shipments = (
    await q.query<any>(
      `SELECT s.id, s.ref, s.status, sp.active, sp.receipt_status FROM shipment_packages sp JOIN shipments s ON s.id = sp.shipment_id WHERE sp.package_id = $1 ORDER BY sp.added_at`,
      [id],
    )
  ).rows;
  return { package: { ...p, statusLabel: PACKAGE_STATUS_AR[p.status as PackageStatus] }, items, movements: moves, shipments, nextStatuses: TRANSITIONS[p.status as PackageStatus] ?? [] };
}

/**
 * What the origin warehouse should expect to receive: purchases that are ordered / shipped / partly received, with the lines still outstanding.
 * Deliberately cost-free and customer-free — warehouse staff need to know WHAT arrives for WHICH order, never what it cost or who bought it.
 */
export async function expectedReceipts(ctx: Ctx, f: { q?: string; warehouseId?: string | null; limit?: number } = {}) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.view_all']);
  const w = new Where().add(`p.status IN ('ordered','shipped','partially_received')`);
  w.add('EXISTS (SELECT 1 FROM purchase_items px WHERE px.purchase_id = p.id AND NOT px.cancelled AND px.qty > px.qty_received)');
  if (f.warehouseId) w.add('(p.destination_warehouse_id IS NULL OR p.destination_warehouse_id = ?)', f.warehouseId);
  if (f.q?.trim()) {
    const t = w.p(contains(f.q));
    w.add(
      `(p.ref ILIKE ${t} OR p.supplier_tracking_ref ILIKE ${t} OR p.supplier_order_ref ILIKE ${t} OR s.name ILIKE ${t}
        OR EXISTS (SELECT 1 FROM purchase_items pi2 JOIN order_items oi2 ON oi2.id = pi2.order_item_id JOIN orders o2 ON o2.id = oi2.order_id
                    WHERE pi2.purchase_id = p.id AND NOT pi2.cancelled AND (o2.ref ILIKE ${t} OR oi2.name ILIKE ${t})))`,
    );
  }
  const q = reader(ctx);
  const purchases = (
    await q.query<{ id: string; ref: string; status: string; supplier_tracking_ref: string | null; supplier_order_ref: string | null; expected_arrival_at: Date | null; destination_warehouse_id: string | null; supplier_name: string }>(
      `SELECT p.id, p.ref, p.status, p.supplier_tracking_ref, p.supplier_order_ref, p.expected_arrival_at, p.destination_warehouse_id, s.name AS supplier_name
         FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id ${w.sql}
        ORDER BY p.expected_arrival_at NULLS LAST, p.created_at DESC, p.id LIMIT ${Math.min(Math.max(f.limit ?? 30, 1), 100)}`,
      w.params,
    )
  ).rows;
  if (!purchases.length) return [];
  const lines = (
    await q.query<{ purchase_id: string; order_item_id: string; name: string; url: string | null; order_ref: string; remaining: number }>(
      `SELECT pi.purchase_id, pi.order_item_id, oi.name, oi.url, o.ref AS order_ref, (pi.qty - pi.qty_received)::int AS remaining
         FROM purchase_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id
        WHERE pi.purchase_id = ANY($1::uuid[]) AND NOT pi.cancelled AND pi.qty > pi.qty_received ORDER BY o.ref, oi.position`,
      [purchases.map((x) => x.id)],
    )
  ).rows;
  return purchases.map((x) => ({
    purchaseId: x.id, ref: x.ref, status: x.status, supplierName: x.supplier_name, supplierTrackingRef: x.supplier_tracking_ref, supplierOrderRef: x.supplier_order_ref,
    expectedArrivalAt: x.expected_arrival_at, destinationWarehouseId: x.destination_warehouse_id,
    items: lines.filter((l) => l.purchase_id === x.id).map((l) => ({ orderItemId: l.order_item_id, name: l.name, url: l.url, orderRef: l.order_ref, remaining: l.remaining })),
  }));
}

export async function listWarehouses(ctx: Ctx, includeInactive = false) {
  if (!ctx.actor) throw forbidden();
  return (await reader(ctx).query('SELECT * FROM warehouses WHERE ($1::boolean OR is_active) ORDER BY kind, name', [includeInactive])).rows;
}

/** Package statuses in which a package physically sits in a warehouse (in transit / delivered / cancelled ones do not). */
const HELD_STATUSES = ['origin_received', 'preparing', 'destination_received', 'ready_for_delivery', 'returned'];

/**
 * What each warehouse holds right now. Counts only — no costs, no customer data — so the warehouse role can use it.
 * A user sees the warehouses assigned to them; `warehouse.view_all` / `warehouse.manage` / `shipments.view` see them all.
 */
export async function warehouseSummary(ctx: Ctx, includeInactive = false) {
  assertCan(ctx, ['warehouse.view', 'warehouse.view_all', 'warehouse.manage', 'shipments.view', 'warehouse.scan', 'warehouse.receive']);
  const a = ctx.actor!;
  const seeAll = can(a, 'warehouse.view_all') || can(a, 'warehouse.manage') || can(a, 'shipments.view');
  const w = new Where();
  if (!includeInactive) w.add('wh.is_active');
  if (!seeAll) {
    if (!a.warehouseIds.length) w.add('false');
    else w.add('wh.id = ANY(?::uuid[])', a.warehouseIds);
  }
  const held = w.p(HELD_STATUSES);
  const rows = (
    await reader(ctx).query<any>(
      `SELECT wh.id, wh.code, wh.name, wh.country, wh.city, wh.address, wh.kind, wh.is_active,
              COALESCE(h.packages, 0)::int AS packages, COALESCE(h.units, 0)::int AS units, COALESCE(h.needs_matching, 0)::int AS needs_matching,
              COALESCE(h.damaged, 0)::int AS damaged, COALESCE(h.ready, 0)::int AS ready, h.oldest_at,
              COALESCE(c.with_courier, 0)::int AS with_courier, COALESCE(st.units, 0)::int AS unpacked_units
         FROM warehouses wh
         LEFT JOIN (
           SELECT p.warehouse_id, count(*) AS packages,
                  COALESCE(SUM((SELECT COALESCE(SUM(pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost), 0) FROM package_items pi WHERE pi.package_id = p.id)), 0) AS units,
                  count(*) FILTER (WHERE p.needs_matching) AS needs_matching,
                  count(*) FILTER (WHERE p.is_damaged) AS damaged,
                  count(*) FILTER (WHERE p.status = 'ready_for_delivery') AS ready,
                  min(p.received_at) AS oldest_at
             FROM packages p WHERE p.warehouse_id IS NOT NULL AND p.status = ANY(${held}::text[]) GROUP BY p.warehouse_id
         ) h ON h.warehouse_id = wh.id
         LEFT JOIN (
           SELECT p.warehouse_id, count(*) AS with_courier FROM packages p WHERE p.warehouse_id IS NOT NULL AND p.status = 'out_for_delivery' GROUP BY p.warehouse_id
         ) c ON c.warehouse_id = wh.id
         LEFT JOIN (
           SELECT r.warehouse_id, SUM(r.qty - r.qty_packed - r.qty_voided) AS units FROM item_receipts r WHERE r.qty_packed + r.qty_voided < r.qty GROUP BY r.warehouse_id
         ) st ON st.warehouse_id = wh.id
         ${w.sql} ORDER BY wh.kind, wh.name`,
      w.params,
    )
  ).rows;
  return rows;
}

export interface MovementFilters extends PageInput {
  warehouseId?: string | null;
  packageId?: string | null;
  type?: string | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
}

/** The inventory movement log (who moved which package, from where to where, when). Scoped to the user's warehouses like the packages list. */
export async function inventoryMovements(ctx: Ctx, f: MovementFilters = {}) {
  assertCan(ctx, ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan']);
  const a = ctx.actor!;
  const pg = pageOf(f);
  const w = new Where();
  if (!can(a, 'warehouse.view_all') && !can(a, 'shipments.view')) {
    if (!a.warehouseIds.length) w.add('false');
    else w.add('(m.from_warehouse_id = ANY(?::uuid[]) OR m.to_warehouse_id = ANY(?::uuid[]))', a.warehouseIds, a.warehouseIds);
  }
  if (f.warehouseId) w.add('(m.from_warehouse_id = ? OR m.to_warehouse_id = ?)', f.warehouseId, f.warehouseId);
  if (f.packageId) w.add('m.package_id = ?', f.packageId);
  if (f.type) w.add('m.movement_type = ?', f.type);
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('m.occurred_at >= ?', range.lo);
  if (range.hi) w.add('m.occurred_at < ?', range.hi);
  if (f.q?.trim()) w.add(`p.code ILIKE ${w.p(contains(f.q))}`);
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM inventory_movements m JOIN packages p ON p.id = m.package_id ${w.sql}`, w.params)).rows[0].n;
  const rows = (
    await q.query<any>(
      `SELECT m.id, m.movement_type, m.from_status, m.to_status, m.occurred_at, m.note, m.package_id, p.code AS package_code, m.shipment_id, s.ref AS shipment_ref,
              u.full_name AS actor_name, hu.full_name AS holder_name, fw.name AS from_wh, tw.name AS to_wh
         FROM inventory_movements m JOIN packages p ON p.id = m.package_id
         LEFT JOIN users u ON u.id = m.actor_id LEFT JOIN users hu ON hu.id = m.holder_id
         LEFT JOIN warehouses fw ON fw.id = m.from_warehouse_id LEFT JOIN warehouses tw ON tw.id = m.to_warehouse_id LEFT JOIN shipments s ON s.id = m.shipment_id
         ${w.sql} ORDER BY m.occurred_at DESC, m.id DESC LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}

export async function saveWarehouse(ctx: Ctx, input: { id?: string; code: string; name: string; country: string; city?: string | null; address?: string | null; kind: 'origin' | 'transit' | 'destination'; isActive?: boolean }) {
  assertCan(ctx, 'warehouse.manage');
  if (!/^[A-Z0-9-]{2,12}$/.test(input.code)) throw badRequest('INVALID_CODE', 'رمز المستودع: أحرف كبيرة وأرقام و - (2–12)');
  return inTx(ctx, async (tx) => {
    if (input.id) {
      await tx.query('UPDATE warehouses SET code=$2, name=$3, country=$4, city=$5, address=$6, kind=$7, is_active=COALESCE($8,is_active) WHERE id=$1', [input.id, input.code, input.name.trim(), input.country, input.city ?? null, input.address ?? null, input.kind, input.isActive ?? null]);
      return { id: input.id };
    }
    const r = await tx.query<{ id: string }>('INSERT INTO warehouses(code, name, country, city, address, kind) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [input.code, input.name.trim(), input.country, input.city ?? null, input.address ?? null, input.kind]);
    return { id: r.rows[0].id };
  });
}
