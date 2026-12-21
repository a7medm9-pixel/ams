/**
 * Photos of received items (taken when the goods are opened at the origin warehouse in the UAE / China).
 *
 * - A photo belongs to ONE order line, never to a parcel or carton, so a customer only ever sees photos of their own goods.
 * - Staff see them on the warehouse screens and the order page; the customer sees the visible ones on the tracking page,
 *   through short-lived signed links handed out only by the token-protected tracking endpoint.
 * - Staff can hide a photo from the customer, or remove it (removed files stop being served at once).
 */
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Queryable, Tx } from '../db';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { assertAttachmentUsable, entityVisible, signAttachmentUrl } from '../files';

export const MAX_PHOTOS_PER_ITEM = 20;
const MAX_PER_CALL = 10;

/** warehouses that hold (or held) units of this line: where it was received, plus where earlier photos were taken */
async function itemWarehouses(q: Queryable, orderItemId: string): Promise<string[]> {
  const rows = (
    await q.query<{ warehouse_id: string }>(
      `SELECT warehouse_id FROM item_receipts WHERE order_item_id = $1 AND qty_voided < qty
       UNION SELECT warehouse_id FROM item_photos WHERE order_item_id = $1 AND warehouse_id IS NOT NULL`,
      [orderItemId],
    )
  ).rows;
  return rows.map((r) => r.warehouse_id);
}

/** the warehouse of this line that the person works in (latest receipt first), or null */
async function myWarehouseOf(q: Queryable, ctx: Ctx, orderItemId: string): Promise<string | null> {
  const a = ctx.actor!;
  const rows = (
    await q.query<{ warehouse_id: string }>(
      'SELECT warehouse_id FROM item_receipts WHERE order_item_id = $1 AND qty_voided < qty ORDER BY received_at DESC, created_at DESC',
      [orderItemId],
    )
  ).rows;
  const all = can(a, 'warehouse.view_all') || can(a, 'warehouse.manage');
  return rows.find((r) => all || a.warehouseIds.includes(r.warehouse_id))?.warehouse_id ?? null;
}

async function canSeeItemPhotos(q: Queryable, ctx: Ctx, orderItemId: string): Promise<boolean> {
  const a = ctx.actor;
  if (!a) return false;
  if (await entityVisible(q, ctx, 'order_items', orderItemId)) return true;
  if (can(a, 'warehouse.view_all')) return true;
  if (!can(a, 'warehouse.view') && !can(a, 'warehouse.receive') && !can(a, 'warehouse.move')) return false;
  const wh = await itemWarehouses(q, orderItemId);
  return wh.some((w) => a.warehouseIds.includes(w));
}

/** add / hide / remove: the warehouse that received the line (warehouse.receive), or a warehouse manager */
async function assertCanManage(q: Queryable, ctx: Ctx, orderItemId: string) {
  const a = ctx.actor!;
  if (can(a, 'warehouse.manage')) return;
  if (!can(a, 'warehouse.receive')) throw forbidden();
  if (can(a, 'warehouse.view_all')) return;
  const wh = await itemWarehouses(q, orderItemId);
  if (!wh.some((w) => a.warehouseIds.includes(w))) throw notFound('البند');
}

/**
 * Links uploaded images to one order line as customer-visible photos. Used inside the receiving transaction and by the
 * "add photos later" action. Only images (no PDFs), only files the person may use, and a file can be used once.
 */
export async function attachItemPhotos(
  tx: Tx, c: Ctx, input: { orderItemId: string; attachmentIds: string[]; warehouseId: string | null; receiptId?: string | null },
): Promise<string[]> {
  const ids = [...new Set(input.attachmentIds ?? [])];
  if (!ids.length) return [];
  if (ids.length > MAX_PER_CALL) throw badRequest('TOO_MANY_PHOTOS', `يمكن رفع ${MAX_PER_CALL} صور كحد أقصى في المرة الواحدة`);
  const have = (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM item_photos WHERE order_item_id = $1 AND removed_at IS NULL', [input.orderItemId])).rows[0].n;
  if (have + ids.length > MAX_PHOTOS_PER_ITEM) throw conflict('TOO_MANY_PHOTOS', `الحد الأقصى ${MAX_PHOTOS_PER_ITEM} صورة للبند الواحد`);
  const out: string[] = [];
  for (const attId of ids) {
    const att = (await assertAttachmentUsable(c, attId))!;
    if (!att.mime.startsWith('image/')) throw badRequest('NOT_AN_IMAGE', 'صور القطع يجب أن تكون صوراً (JPG / PNG / WEBP)');
    if (att.entity_id && !(att.entity_type === 'order_items' && att.entity_id === input.orderItemId)) {
      throw conflict('ATTACHMENT_IN_USE', 'هذه الصورة مرتبطة بسجل آخر');
    }
    await tx.query(
      `UPDATE attachments SET entity_type = 'order_items', entity_id = $2, kind = 'item_image' WHERE id = $1 AND (entity_id IS NULL OR entity_id = $2)`,
      [att.id, input.orderItemId],
    );
    const row = (
      await tx.query<{ id: string }>(
        `INSERT INTO item_photos(order_item_id, attachment_id, receipt_id, warehouse_id, added_by) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (attachment_id) DO NOTHING RETURNING id`,
        [input.orderItemId, att.id, input.receiptId ?? null, input.warehouseId, c.actor!.id],
      )
    ).rows[0];
    if (!row) throw conflict('ATTACHMENT_IN_USE', 'هذه الصورة مضافة مسبقاً');
    out.push(row.id);
  }
  return out;
}

/** "add photos" after the line was received (from the stock list or the order page) */
export async function addItemPhotos(ctx: Ctx, orderItemId: string, input: { attachmentIds: string[] }) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.manage']);
  return inTx(ctx, async (tx, c) => {
    const it = (await tx.query<{ id: string }>('SELECT id FROM order_items WHERE id = $1 FOR UPDATE', [orderItemId])).rows[0];
    if (!it) throw notFound('البند');
    await assertCanManage(tx, c, orderItemId);
    const wh = await myWarehouseOf(tx, c, orderItemId);
    if (!wh && !can(c.actor, 'warehouse.manage')) throw conflict('NOT_RECEIVED', 'لم يُستلم هذا البند في مستودعك بعد');
    const ids = await attachItemPhotos(tx, c, { orderItemId, attachmentIds: input.attachmentIds, warehouseId: wh });
    await audit(c, { action: 'item_photos.add', entityType: 'order_items', entityId: orderItemId, after: { photos: ids.length } });
    return { added: ids.length };
  });
}

export interface ItemPhoto {
  id: string;
  orderItemId: string;
  itemName: string;
  url: string;
  customerVisible: boolean;
  warehouseName: string | null;
  addedBy: string | null;
  createdAt: Date;
  canManage: boolean;
}

/** staff list: the photos of one line, or of every line of one order that the person may see */
export async function listItemPhotos(ctx: Ctx, f: { orderItemId?: string; orderId?: string }): Promise<ItemPhoto[]> {
  const q = reader(ctx);
  let itemIds: string[];
  if (f.orderItemId) itemIds = [f.orderItemId];
  else if (f.orderId) itemIds = (await q.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [f.orderId])).rows.map((r) => r.id);
  else throw badRequest('MISSING_FILTER', 'حدّد البند أو الطلب');
  const visible: string[] = [];
  for (const id of itemIds) if (await canSeeItemPhotos(q, ctx, id)) visible.push(id);
  if (!visible.length) {
    if (f.orderItemId) throw notFound('البند');
    return [];
  }
  const rows = (
    await q.query<any>(
      `SELECT p.id, p.order_item_id, oi.name AS item_name, p.attachment_id, p.customer_visible, w.name AS warehouse_name, u.full_name AS added_by, p.created_at
         FROM item_photos p JOIN order_items oi ON oi.id = p.order_item_id JOIN attachments a ON a.id = p.attachment_id
         LEFT JOIN warehouses w ON w.id = p.warehouse_id LEFT JOIN users u ON u.id = p.added_by
        WHERE p.order_item_id = ANY($1::uuid[]) AND p.removed_at IS NULL AND a.deleted_at IS NULL
        ORDER BY oi.position, p.created_at`,
      [visible],
    )
  ).rows;
  const manageable = new Map<string, boolean>();
  for (const id of visible) {
    try {
      await assertCanManage(q, ctx, id);
      manageable.set(id, true);
    } catch {
      manageable.set(id, false);
    }
  }
  return rows.map((r) => ({
    id: r.id, orderItemId: r.order_item_id, itemName: r.item_name, url: signAttachmentUrl(r.attachment_id, 1800), customerVisible: r.customer_visible,
    warehouseName: r.warehouse_name, addedBy: r.added_by, createdAt: r.created_at, canManage: !!manageable.get(r.order_item_id),
  }));
}

async function loadPhoto(tx: Tx, c: Ctx, photoId: string) {
  const p = (await tx.query<{ id: string; order_item_id: string; attachment_id: string; customer_visible: boolean }>(
    'SELECT id, order_item_id, attachment_id, customer_visible FROM item_photos WHERE id = $1 AND removed_at IS NULL FOR UPDATE', [photoId],
  )).rows[0];
  if (!p || !(await canSeeItemPhotos(tx, c, p.order_item_id))) throw notFound('الصورة');
  await assertCanManage(tx, c, p.order_item_id);
  return p;
}

export async function setItemPhotoVisibility(ctx: Ctx, photoId: string, customerVisible: boolean) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.manage']);
  return inTx(ctx, async (tx, c) => {
    const p = await loadPhoto(tx, c, photoId);
    if (p.customer_visible !== customerVisible) {
      await tx.query('UPDATE item_photos SET customer_visible = $2 WHERE id = $1', [p.id, customerVisible]);
      await audit(c, { action: customerVisible ? 'item_photos.show' : 'item_photos.hide', entityType: 'order_items', entityId: p.order_item_id, after: { photoId: p.id } });
    }
    return { id: p.id, customerVisible };
  });
}

/** removes a photo: it disappears for staff and the customer, and its file stops being served (also through links already handed out) */
export async function removeItemPhoto(ctx: Ctx, photoId: string) {
  assertCan(ctx, ['warehouse.receive', 'warehouse.manage']);
  return inTx(ctx, async (tx, c) => {
    const p = await loadPhoto(tx, c, photoId);
    await tx.query('UPDATE item_photos SET removed_at = $2, removed_by = $3 WHERE id = $1', [p.id, c.now(), c.actor!.id]);
    await tx.query('UPDATE attachments SET deleted_at = $2 WHERE id = $1 AND deleted_at IS NULL', [p.attachment_id, c.now()]);
    await audit(c, { action: 'item_photos.remove', entityType: 'order_items', entityId: p.order_item_id, after: { photoId: p.id } });
    return { removed: true };
  });
}

// ───────────────────────── customer side ─────────────────────────
export interface PublicItemPhoto {
  /** position of the line in the order's item list (0-based), so the page can say "منتج 1" when names are hidden */
  itemIndex: number;
  url: string;
  takenAt: string;
}

/** Visible photos of ONE order for the tracking page. Signed links last 2 hours (the page is rendered fresh on every visit). */
export async function publicItemPhotos(q: Queryable, orderId: string, now = Date.now()): Promise<PublicItemPhoto[]> {
  const rows = (
    await q.query<{ attachment_id: string; created_at: Date; idx: number }>(
      `SELECT p.attachment_id, p.created_at, x.idx
         FROM item_photos p
         JOIN (SELECT id, (row_number() OVER (ORDER BY position, created_at) - 1)::int AS idx FROM order_items WHERE order_id = $1) x ON x.id = p.order_item_id
         JOIN attachments a ON a.id = p.attachment_id
        WHERE p.customer_visible AND p.removed_at IS NULL AND a.deleted_at IS NULL AND a.mime LIKE 'image/%'
        ORDER BY x.idx, p.created_at
        LIMIT 200`,
      [orderId],
    )
  ).rows;
  return rows.map((r) => ({ itemIndex: r.idx, url: signAttachmentUrl(r.attachment_id, 7200, now), takenAt: new Date(r.created_at).toISOString() }));
}
