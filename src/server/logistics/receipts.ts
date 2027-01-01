/**
 * Item-level receiving and carton packing.
 *
 * 1) Receive: the warehouse opens each supplier parcel and records which ORDER LINES (and how many units) arrived.
 *    Units are then "received, waiting to be packed" (item_receipts) — the customer already sees "arrived at the origin warehouse".
 * 2) Pack: units of one or many orders are packed together into a carton. The carton is an ordinary package
 *    (packed_from_stock = true), so shipments, labels, deliveries and finance keep working unchanged.
 * 3) Unpack: before it leaves, a carton can be opened again; its units go back to "waiting to be packed".
 */
import { D, round } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Tx } from '../db';
import { contains, lockRow, nextRef, Where } from '../common';
import { badRequest, conflict, notFound, unprocessable } from '../errors';
import { assertAttachmentUsable, linkAttachment } from '../files';
import { withIdempotency } from '../idempotency';
import { refreshOrdersOfItems } from '../orders/status';
import { getSetting } from '../settings';
import { attachItemPhotos } from './item-photos';
import { assertWarehouseAccess } from './packages';

export interface ItemQty {
  orderItemId: string;
  qty: number;
}
/** a received line may come with photos of the items (shown to the customer on the tracking page) */
export interface ReceiveItemQty extends ItemQty {
  photoIds?: string[] | null;
}

function mergeQty(items: ItemQty[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) {
    if (!Number.isInteger(it.qty) || it.qty <= 0) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
    m.set(it.orderItemId, (m.get(it.orderItemId) ?? 0) + it.qty);
  }
  if (!m.size) throw badRequest('NO_ITEMS', 'اختر بنداً واحداً على الأقل');
  return m;
}

async function activeWarehouse(tx: Tx, id: string) {
  const wh = (await tx.query<{ id: string; kind: string; country: string; is_active: boolean; name: string }>('SELECT id, kind, country, is_active, name FROM warehouses WHERE id = $1', [id])).rows[0];
  if (!wh || !wh.is_active) throw notFound('المستودع');
  return wh;
}

/** Units of a line already received (in stock or in a non-cancelled package), whatever the way they were received. */
async function receivedUnits(tx: Tx, orderItemId: string): Promise<number> {
  const r = (
    await tx.query<{ n: number }>(
      `SELECT (COALESCE((SELECT SUM(qty - qty_voided) FROM item_receipts WHERE order_item_id = $1), 0)
             + COALESCE((SELECT SUM(pi.qty - pi.qty_lost) FROM package_items pi JOIN packages p ON p.id = pi.package_id
                          WHERE pi.order_item_id = $1 AND p.status <> 'cancelled' AND NOT p.packed_from_stock), 0))::int AS n`,
      [orderItemId],
    )
  ).rows[0];
  return r?.n ?? 0;
}

async function syncPurchaseStatus(tx: Tx, purchaseIds: Iterable<string>) {
  for (const pid of purchaseIds) {
    const r = (
      await tx.query<{ total: number; rec: number }>('SELECT COALESCE(SUM(qty),0)::int AS total, COALESCE(SUM(qty_received),0)::int AS rec FROM purchase_items WHERE purchase_id = $1 AND NOT cancelled', [pid])
    ).rows[0];
    await tx.query(
      `UPDATE purchases SET status = CASE WHEN $2 = 0 THEN (CASE WHEN status = 'ordered' THEN 'ordered' ELSE 'shipped' END) WHEN $2 >= $3 THEN 'received' ELSE 'partially_received' END,
              version = version + 1
        WHERE id = $1 AND status <> 'cancelled'`,
      [pid, r.rec, r.total],
    );
  }
}

// ───────────────────────── what is expected ─────────────────────────
export interface ExpectedItem {
  orderItemId: string;
  name: string;
  /** the product page, to compare the picture there with the piece in hand */
  url: string | null;
  orderId: string;
  orderRef: string;
  shippingMethod: 'fast' | 'slow';
  purchaseCountry: string | null;
  remaining: number;
  customerOwned: boolean;
  purchaseRefs: string | null;
  supplierNames: string | null;
  trackingRefs: string | null;
  supplierOrderRefs: string | null;
  expectedArrivalAt: Date | null;
}

/** Order lines still waiting to arrive (bought and not received yet, or the customer's own goods). No costs, no customer data. */
export async function expectedItems(ctx: Ctx, f: { q?: string; warehouseId?: string | null; limit?: number } = {}): Promise<ExpectedItem[]> {
  assertCan(ctx, ['warehouse.receive', 'warehouse.view_all']);
  const w = new Where();
  if (f.q?.trim()) {
    const t = w.p(contains(f.q));
    w.add(`(x.order_ref ILIKE ${t} OR x.name ILIKE ${t} OR x.purchase_refs ILIKE ${t} OR x.tracking_refs ILIKE ${t} OR x.supplier_names ILIKE ${t} OR x.supplier_order_refs ILIKE ${t})`);
  }
  const wh = w.p(f.warehouseId ?? null);
  const limit = Math.min(Math.max(f.limit ?? 200, 1), 500);
  const rows = (
    await reader(ctx).query<any>(
      `SELECT * FROM (
         SELECT oi.id AS order_item_id, oi.name, oi.url, o.id AS order_id, o.ref AS order_ref, o.shipping_method, o.purchase_country, oi.position,
                b.remaining, false AS customer_owned, b.purchase_refs, b.supplier_names, b.tracking_refs,
                concat_ws(', ', oi.supplier_order_ref, b.supplier_order_refs) AS supplier_order_refs, b.expected_at
           FROM (SELECT pi.order_item_id, SUM(pi.qty - pi.qty_received)::int AS remaining,
                        string_agg(DISTINCT p.ref, ', ') AS purchase_refs, string_agg(DISTINCT s.name, ', ') AS supplier_names,
                        string_agg(DISTINCT p.supplier_tracking_ref, ', ') AS tracking_refs, string_agg(DISTINCT p.supplier_order_ref, ', ') AS supplier_order_refs,
                        MIN(p.expected_arrival_at) AS expected_at
                   FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id LEFT JOIN suppliers s ON s.id = p.supplier_id
                  WHERE NOT pi.cancelled AND p.status IN ('ordered','shipped','partially_received') AND pi.qty > pi.qty_received
                    AND (${wh}::uuid IS NULL OR p.destination_warehouse_id IS NULL OR p.destination_warehouse_id = ${wh}::uuid)
                  GROUP BY pi.order_item_id) b
           JOIN order_items oi ON oi.id = b.order_item_id JOIN orders o ON o.id = oi.order_id
          WHERE o.cancelled_at IS NULL
         UNION ALL
         SELECT oi.id, oi.name, oi.url, o.id, o.ref, o.shipping_method, o.purchase_country, oi.position,
                (oi.qty - oi.qty_cancelled - oi.qty_returned
                  - COALESCE((SELECT SUM(r.qty - r.qty_voided) FROM item_receipts r WHERE r.order_item_id = oi.id), 0)
                  - COALESCE((SELECT SUM(pi.qty - pi.qty_lost) FROM package_items pi JOIN packages p ON p.id = pi.package_id
                               WHERE pi.order_item_id = oi.id AND p.status <> 'cancelled' AND NOT p.packed_from_stock), 0))::int,
                true, NULL, NULL, NULL, oi.supplier_order_ref, NULL
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE oi.is_customer_owned AND o.confirmed_at IS NOT NULL AND o.cancelled_at IS NULL AND NOT o.is_draft
       ) x
       ${w.sql ? `${w.sql} AND x.remaining > 0` : 'WHERE x.remaining > 0'}
       ORDER BY x.order_ref, x.position
       LIMIT ${limit}`,
      w.params,
    )
  ).rows;
  return rows.map((r) => ({
    orderItemId: r.order_item_id, name: r.name, url: r.url, orderId: r.order_id, orderRef: r.order_ref, shippingMethod: r.shipping_method, purchaseCountry: r.purchase_country,
    remaining: r.remaining, customerOwned: r.customer_owned, purchaseRefs: r.purchase_refs, supplierNames: r.supplier_names, trackingRefs: r.tracking_refs,
    supplierOrderRefs: r.supplier_order_refs || null, expectedArrivalAt: r.expected_at,
  }));
}

// ───────────────────────── receive ─────────────────────────
export interface ReceiveItemsInput {
  warehouseId: string;
  items: ReceiveItemQty[];
  supplierTrackingRef?: string | null;
  isDamaged?: boolean;
  damageNotes?: string | null;
  notes?: string | null;
  photoAttachmentId?: string | null;
  idempotencyKey?: string | null;
}

/** Records that units of order lines arrived at a warehouse (not packed yet). Purchases are marked received; orders move to "arrived". */
export async function receiveItems(ctx: Ctx, input: ReceiveItemsInput) {
  assertCan(ctx, 'warehouse.receive');
  assertWarehouseAccess(ctx, input.warehouseId);
  const wanted = mergeQty(input.items ?? []);
  return withIdempotency(ctx, { scope: 'items.receive', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    await activeWarehouse(tx, input.warehouseId);
    await assertAttachmentUsable(c, input.photoAttachmentId);
    const touched = new Set<string>();
    const receiptIds: string[] = [];
    const photosOf = new Map<string, string[]>();
    for (const it of input.items) if (it.photoIds?.length) photosOf.set(it.orderItemId, [...(photosOf.get(it.orderItemId) ?? []), ...it.photoIds]);
    let photos = 0;
    for (const [orderItemId, qty] of wanted) {
      const it = (
        await tx.query<{ id: string; name: string; order_id: string; is_customer_owned: boolean; active: number; confirmed: boolean; cancelled: boolean }>(
          `SELECT oi.id, oi.name, oi.order_id, oi.is_customer_owned, (oi.qty - oi.qty_cancelled - oi.qty_returned)::int AS active,
                  (o.confirmed_at IS NOT NULL AND NOT o.is_draft) AS confirmed, (o.cancelled_at IS NOT NULL) AS cancelled
             FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = $1 FOR UPDATE OF oi`,
          [orderItemId],
        )
      ).rows[0];
      if (!it) throw notFound('بند الطلب');
      if (it.cancelled) throw unprocessable('ORDER_CANCELLED', `الطلب الخاص بـ«${it.name}» ملغي`);
      if (it.is_customer_owned) {
        if (!it.confirmed) throw unprocessable('ORDER_NOT_CONFIRMED', `الطلب الخاص بـ«${it.name}» غير مؤكد بعد`);
        const left = it.active - (await receivedUnits(tx, orderItemId));
        if (qty > left) throw unprocessable('OVER_RECEIPT', `الكمية المستلمة من «${it.name}» أكبر من المنتظر (المتبقي ${Math.max(left, 0)}).`);
      } else {
        const lines = (
          await tx.query<{ id: string; purchase_id: string; remaining: number }>(
            `SELECT pi.id, pi.purchase_id, pi.qty - pi.qty_received AS remaining FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
              WHERE pi.order_item_id = $1 AND NOT pi.cancelled AND p.status <> 'cancelled' AND pi.qty > pi.qty_received
              ORDER BY p.purchase_date, pi.created_at FOR UPDATE OF pi`,
            [orderItemId],
          )
        ).rows;
        const available = lines.reduce((a, l) => a + l.remaining, 0);
        if (qty > available) {
          throw unprocessable(
            'OVER_RECEIPT',
            available === 0
              ? `«${it.name}» لم يُسجَّل له شراء ينتظر الوصول. سجّل الشراء أولاً من صفحة المشتريات.`
              : `الكمية المستلمة من «${it.name}» أكبر مما تم شراؤه ولم يصل بعد (المتبقي ${available}).`,
          );
        }
        let left = qty;
        for (const l of lines) {
          if (!left) break;
          const take = Math.min(left, l.remaining);
          await tx.query('UPDATE purchase_items SET qty_received = qty_received + $2 WHERE id = $1', [l.id, take]);
          touched.add(l.purchase_id);
          left -= take;
        }
      }
      const rid = (
        await tx.query<{ id: string }>(
          `INSERT INTO item_receipts(order_item_id, warehouse_id, qty, supplier_tracking_ref, is_damaged, damage_notes, notes, received_at, received_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [orderItemId, input.warehouseId, qty, input.supplierTrackingRef?.trim() || null, !!input.isDamaged, input.isDamaged ? input.damageNotes ?? null : null, input.notes ?? null, c.now(), c.actor!.id],
        )
      ).rows[0].id;
      receiptIds.push(rid);
      photos += (await attachItemPhotos(tx, c, { orderItemId, attachmentIds: photosOf.get(orderItemId) ?? [], warehouseId: input.warehouseId, receiptId: rid })).length;
      if (input.isDamaged) {
        await tx.query(`INSERT INTO exceptions(order_id, order_item_id, type, priority, qty, description, opened_by) VALUES ($1,$2,'damage','high',$3,$4,$5)`, [
          it.order_id, orderItemId, qty, input.damageNotes || 'تلف ظاهر عند الاستلام', c.actor!.id,
        ]);
      }
    }
    // the photo of the opened parcel belongs to the first order line it showed
    if (input.photoAttachmentId) await linkAttachment(c, input.photoAttachmentId, 'order_items', [...wanted.keys()][0]);
    await syncPurchaseStatus(tx, touched);
    await audit(c, { action: 'items.receive', entityType: 'warehouses', entityId: input.warehouseId, after: { items: Object.fromEntries(wanted), receiptIds, photos } });
    await refreshOrdersOfItems(tx, [...wanted.keys()], { actorId: c.actor!.id, now: c.now() });
    return { receiptIds, units: [...wanted.values()].reduce((a, b) => a + b, 0), photos };
  });
}

// ───────────────────────── stock (received, not packed) ─────────────────────────
export interface StockRow {
  orderItemId: string;
  name: string;
  url: string | null;
  orderId: string;
  orderRef: string;
  orderCancelled: boolean;
  shippingMethod: 'fast' | 'slow';
  governorate: string | null;
  warehouseId: string;
  warehouseName: string;
  qty: number;
  isDamaged: boolean;
  trackingRefs: string | null;
  receivedAt: Date;
  /** photos of this line (taken at receiving or added later) */
  photos: number;
}

export async function listStock(ctx: Ctx, f: { warehouseId?: string | null; q?: string; orderId?: string } = {}): Promise<StockRow[]> {
  assertCan(ctx, ['warehouse.receive', 'warehouse.move', 'warehouse.view', 'warehouse.view_all']);
  const w = new Where().add('r.qty_packed + r.qty_voided < r.qty');
  if (f.warehouseId) w.add('r.warehouse_id = ?', f.warehouseId);
  if (!can(ctx.actor, 'warehouse.view_all')) w.add('r.warehouse_id = ANY(?::uuid[])', ctx.actor!.warehouseIds);
  if (f.orderId) w.add('o.id = ?', f.orderId);
  if (f.q?.trim()) {
    const t = w.p(contains(f.q));
    w.add(`(o.ref ILIKE ${t} OR oi.name ILIKE ${t} OR r.supplier_tracking_ref ILIKE ${t})`);
  }
  const rows = (
    await reader(ctx).query<any>(
      `SELECT r.order_item_id, oi.name, oi.url, o.id AS order_id, o.ref AS order_ref, (o.cancelled_at IS NOT NULL) AS order_cancelled, o.shipping_method, o.delivery_governorate,
              r.warehouse_id, wh.name AS warehouse_name, SUM(r.qty - r.qty_packed - r.qty_voided)::int AS qty, bool_or(r.is_damaged) AS is_damaged,
              string_agg(DISTINCT r.supplier_tracking_ref, ', ') AS tracking_refs, MIN(r.received_at) AS received_at, MIN(oi.position) AS position,
              (SELECT count(*) FROM item_photos ip WHERE ip.order_item_id = r.order_item_id AND ip.removed_at IS NULL)::int AS photos
         FROM item_receipts r JOIN order_items oi ON oi.id = r.order_item_id JOIN orders o ON o.id = oi.order_id JOIN warehouses wh ON wh.id = r.warehouse_id
         ${w.sql}
        GROUP BY r.order_item_id, oi.name, oi.url, o.id, o.ref, o.cancelled_at, o.shipping_method, o.delivery_governorate, r.warehouse_id, wh.name
        ORDER BY MIN(r.received_at), o.ref, MIN(oi.position)
        LIMIT 1000`,
      w.params,
    )
  ).rows;
  return rows.map((r) => ({
    orderItemId: r.order_item_id, name: r.name, url: r.url, orderId: r.order_id, orderRef: r.order_ref, orderCancelled: r.order_cancelled, shippingMethod: r.shipping_method,
    governorate: r.delivery_governorate, warehouseId: r.warehouse_id, warehouseName: r.warehouse_name, qty: r.qty, isDamaged: r.is_damaged, trackingRefs: r.tracking_refs,
    receivedAt: r.received_at, photos: r.photos,
  }));
}

/** Takes `qty` units of a line from the open receipts of one warehouse (oldest first). Returns [receiptId, qty] pairs. */
async function takeFromStock(tx: Tx, orderItemId: string, warehouseId: string, qty: number, name: string) {
  const rows = (
    await tx.query<{ id: string; free: number }>(
      `SELECT id, qty - qty_packed - qty_voided AS free FROM item_receipts
        WHERE order_item_id = $1 AND warehouse_id = $2 AND qty_packed + qty_voided < qty ORDER BY received_at, created_at FOR UPDATE`,
      [orderItemId, warehouseId],
    )
  ).rows;
  const free = rows.reduce((a, r) => a + r.free, 0);
  if (qty > free) throw unprocessable('NOT_IN_STOCK', `المتوفر من «${name}» في هذا المستودع ${free} فقط.`);
  const out: [string, number][] = [];
  let left = qty;
  for (const r of rows) {
    if (!left) break;
    const take = Math.min(left, r.free);
    out.push([r.id, take]);
    left -= take;
  }
  return out;
}

// ───────────────────────── pack a carton ─────────────────────────
export interface PackInput {
  warehouseId: string;
  items: ItemQty[];
  weightKg?: string | number | null;
  lengthCm?: string | number | null;
  widthCm?: string | number | null;
  heightCm?: string | number | null;
  notes?: string | null;
  photoAttachmentId?: string | null;
  idempotencyKey?: string | null;
}

/** Packs received units (of one or many orders) into a new carton, ready to be added to a shipment. */
export async function packCarton(ctx: Ctx, input: PackInput) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.move']);
  assertWarehouseAccess(ctx, input.warehouseId);
  const wanted = mergeQty(input.items ?? []);
  return withIdempotency(ctx, { scope: 'carton.pack', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const wh = await activeWarehouse(tx, input.warehouseId);
    await assertAttachmentUsable(c, input.photoAttachmentId);
    const lines = (
      await tx.query<{ id: string; name: string; shipping_method: 'fast' | 'slow'; cancelled: boolean; purchase_country: string | null }>(
        `SELECT oi.id, oi.name, o.shipping_method, (o.cancelled_at IS NOT NULL) AS cancelled, o.purchase_country
           FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = ANY($1::uuid[])`,
        [[...wanted.keys()]],
      )
    ).rows;
    if (lines.length !== wanted.size) throw notFound('بند الطلب');
    const cancelled = lines.find((l) => l.cancelled);
    if (cancelled) throw unprocessable('ORDER_CANCELLED', `«${cancelled.name}» يخص طلباً ملغياً، فلا يُعبّأ للشحن.`);
    const methods = new Set(lines.map((l) => l.shipping_method));
    if (methods.size > 1) throw unprocessable('MIXED_SHIPPING_METHOD', 'لا تجمع طلبات «شحن سريع» و«شحن اقتصادي» في كرتونة واحدة: كل نوع يُشحن في شحنة مختلفة.');
    const method = lines[0].shipping_method;

    const takes: { orderItemId: string; parts: [string, number][]; qty: number }[] = [];
    for (const l of lines) {
      const qty = wanted.get(l.id)!;
      takes.push({ orderItemId: l.id, parts: await takeFromStock(tx, l.id, input.warehouseId, qty, l.name), qty });
    }

    const divisor = await getSetting<number>(tx, 'finance.volumetric_divisor');
    const L = input.lengthCm != null ? D(input.lengthCm) : null;
    const W = input.widthCm != null ? D(input.widthCm) : null;
    const H = input.heightCm != null ? D(input.heightCm) : null;
    const vol = L && W && H ? L.mul(W).mul(H) : null;
    const code = await nextRef(tx, 'PKG', 'package', c.now());
    const status = wh.kind === 'destination' ? 'destination_received' : 'origin_received';
    const pid = (
      await tx.query<{ id: string }>(
        `INSERT INTO packages(code, status, shipping_method, origin_country, destination_country, warehouse_id, holder_id, weight_kg, length_cm, width_cm, height_cm,
                              volumetric_kg, cbm, photo_attachment_id, notes, is_damaged, needs_matching, received_at, received_by, created_by, packed_from_stock)
         VALUES ($1,$2,$3,$4,'SY',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,false,false,$15,$6,$6,true) RETURNING id`,
        [
          code, status, method, wh.kind === 'destination' ? null : wh.country, wh.id, c.actor!.id,
          input.weightKg != null ? D(input.weightKg).toString() : null, L?.toString() ?? null, W?.toString() ?? null, H?.toString() ?? null,
          vol ? round(vol.div(divisor), 3).toString() : null, vol ? round(vol.div(1_000_000), 4).toString() : null, input.photoAttachmentId ?? null, input.notes ?? null, c.now(),
        ],
      )
    ).rows[0].id;
    await linkAttachment(c, input.photoAttachmentId, 'packages', pid);
    for (const t of takes) {
      for (const [rid, q] of t.parts) {
        await tx.query('UPDATE item_receipts SET qty_packed = qty_packed + $2 WHERE id = $1', [rid, q]);
        await tx.query('INSERT INTO receipt_packings(receipt_id, package_id, qty) VALUES ($1,$2,$3)', [rid, pid, q]);
      }
      try {
        await tx.query('INSERT INTO package_items(package_id, order_item_id, qty) VALUES ($1,$2,$3)', [pid, t.orderItemId, t.qty]);
      } catch (e: any) {
        if (e?.code === '23514') throw unprocessable('OVER_PACKAGED', 'الكمية داخل الكراتين تتجاوز الكمية المطلوبة لهذا البند');
        throw e;
      }
    }
    await tx.query(
      `INSERT INTO inventory_movements(package_id, movement_type, to_warehouse_id, to_status, holder_id, occurred_at, actor_id, note, dedupe_key) VALUES ($1,'receive',$2,$3,$4,$5,$4,$6,$7)`,
      [pid, wh.id, status, c.actor!.id, c.now(), input.notes ? `تعبئة كرتونة — ${input.notes}` : 'تعبئة كرتونة من البضاعة المستلمة', `pack:${pid}`],
    );
    await audit(c, { action: 'carton.pack', entityType: 'packages', entityId: pid, after: { code, items: Object.fromEntries(wanted) } });
    await refreshOrdersOfItems(tx, [...wanted.keys()], { actorId: c.actor!.id, now: c.now() });
    return { id: pid, code, status, units: takes.reduce((a, t) => a + t.qty, 0) };
  });
}

/** Opens a carton that has not left yet: its units go back to "received, waiting to be packed". Used by cancelPackage too. */
export async function unpackCartonTx(tx: Tx, c: Ctx, id: string, reason: string) {
  const p = await lockRow(tx, 'packages', id);
  if (!p.packed_from_stock) throw conflict('NOT_A_CARTON', 'هذا طرد مستلم من المورد وليس كرتونة معبّأة');
  if (!['origin_received', 'preparing'].includes(p.status)) throw conflict('NOT_CANCELLABLE', 'لا يمكن فك الكرتونة بعد مغادرتها');
  if ((await tx.query('SELECT 1 FROM shipment_packages WHERE package_id = $1 AND active', [id])).rowCount) throw conflict('IN_SHIPMENT', 'أزل الكرتونة من الشحنة أولاً');
  if ((await tx.query('SELECT 1 FROM package_items WHERE package_id = $1 AND (qty_delivered > 0 OR qty_returned > 0 OR qty_lost > 0)', [id])).rowCount) {
    throw conflict('HAS_MOVEMENTS', 'سُجِّل تسليم أو فقدان لقطع من هذه الكرتونة، فلا يمكن فكها');
  }
  const parts = (
    await tx.query<{ receipt_id: string; qty: number; warehouse_id: string }>(
      'SELECT rp.receipt_id, rp.qty, r.warehouse_id FROM receipt_packings rp JOIN item_receipts r ON r.id = rp.receipt_id WHERE rp.package_id = $1 FOR UPDATE OF r',
      [id],
    )
  ).rows;
  if (parts.some((x) => x.warehouse_id !== p.warehouse_id)) throw conflict('MOVED_CARTON', 'نُقلت الكرتونة من مستودع التعبئة؛ أعدها إليه قبل فكها');
  for (const x of parts) await tx.query('UPDATE item_receipts SET qty_packed = qty_packed - $2 WHERE id = $1', [x.receipt_id, x.qty]);
  await tx.query('DELETE FROM receipt_packings WHERE package_id = $1', [id]);
  await tx.query("UPDATE packages SET status = 'cancelled', version = version + 1 WHERE id = $1", [id]);
  await tx.query(`INSERT INTO inventory_movements(package_id, movement_type, from_warehouse_id, from_status, to_status, actor_id, note) VALUES ($1,'adjust',$2,$3,'cancelled',$4,$5)`, [
    id, p.warehouse_id, p.status, c.actor!.id, `فك الكرتونة: ${reason}`,
  ]);
  await audit(c, { action: 'carton.unpack', entityType: 'packages', entityId: id, reason });
  const items = (await tx.query<{ order_item_id: string }>('SELECT order_item_id FROM package_items WHERE package_id = $1', [id])).rows.map((r) => r.order_item_id);
  await refreshOrdersOfItems(tx, items, { actorId: c.actor!.id, now: c.now() });
}

export async function unpackCarton(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.manage']);
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'السبب مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const wid = (await tx.query<{ warehouse_id: string | null }>('SELECT warehouse_id FROM packages WHERE id = $1', [id])).rows[0];
    if (!wid) throw notFound('الكرتونة');
    assertWarehouseAccess(c, wid.warehouse_id);
    await unpackCartonTx(tx, c, id, reason);
    return { ok: true };
  });
}

// ───────────────────────── undo a receipt ─────────────────────────
/** Units received by mistake: removed from stock and given back to their purchase ("awaiting arrival"). Only unpacked units. */
export async function voidStock(ctx: Ctx, input: { orderItemId: string; warehouseId: string; qty: number; reason: string }) {
  assertCan(ctx, 'warehouse.manage');
  if (!input.reason?.trim()) throw badRequest('REASON_REQUIRED', 'السبب مطلوب');
  if (!Number.isInteger(input.qty) || input.qty <= 0) throw badRequest('INVALID_QTY', 'كمية غير صالحة');
  return inTx({ ...ctx, reason: input.reason }, async (tx, c) => {
    const it = (await tx.query<{ name: string; is_customer_owned: boolean }>('SELECT name, is_customer_owned FROM order_items WHERE id = $1', [input.orderItemId])).rows[0];
    if (!it) throw notFound('بند الطلب');
    // newest receipts first
    const rows = (
      await tx.query<{ id: string; free: number }>(
        `SELECT id, qty - qty_packed - qty_voided AS free FROM item_receipts
          WHERE order_item_id = $1 AND warehouse_id = $2 AND qty_packed + qty_voided < qty ORDER BY received_at DESC, created_at DESC FOR UPDATE`,
        [input.orderItemId, input.warehouseId],
      )
    ).rows;
    const free = rows.reduce((a, r) => a + r.free, 0);
    if (input.qty > free) throw unprocessable('NOT_IN_STOCK', `غير المعبّأ من «${it.name}» في هذا المستودع ${free} فقط.`);
    let left = input.qty;
    for (const r of rows) {
      if (!left) break;
      const n = Math.min(left, r.free);
      await tx.query('UPDATE item_receipts SET qty_voided = qty_voided + $2 WHERE id = $1', [r.id, n]);
      left -= n;
    }
    if (!it.is_customer_owned) {
      const touched = new Set<string>();
      let back = input.qty;
      const lines = (
        await tx.query<{ id: string; purchase_id: string; qty_received: number }>(
          `SELECT pi.id, pi.purchase_id, pi.qty_received FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
            WHERE pi.order_item_id = $1 AND pi.qty_received > 0 ORDER BY p.purchase_date DESC, pi.created_at DESC FOR UPDATE OF pi`,
          [input.orderItemId],
        )
      ).rows;
      for (const l of lines) {
        if (!back) break;
        const n = Math.min(back, l.qty_received);
        await tx.query('UPDATE purchase_items SET qty_received = qty_received - $2 WHERE id = $1', [l.id, n]);
        touched.add(l.purchase_id);
        back -= n;
      }
      await syncPurchaseStatus(tx, touched);
    }
    await audit(c, { action: 'items.receive_void', entityType: 'order_items', entityId: input.orderItemId, reason: input.reason, after: { qty: input.qty, warehouseId: input.warehouseId } });
    await refreshOrdersOfItems(tx, [input.orderItemId], { actorId: c.actor!.id, now: c.now() });
    return { ok: true };
  });
}
