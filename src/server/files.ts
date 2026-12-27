import { randomUUID } from 'node:crypto';
import { config } from './env';
import { fileStore } from './storage';
import { safeEqual, sha256Hex, signValue } from './crypto';
import { assertCan, can, reader, type Ctx } from './ctx';
import type { Queryable } from './db';
import { badRequest, forbidden, notFound } from './errors';
import { inTx } from './ctx';

/**
 * Private file storage. Files live outside the web root, are never directly addressable,
 * are validated by magic bytes (not by the declared type) and are served only after an access check
 * or through a short-lived HMAC-signed URL.
 */
export interface DetectedType {
  mime: string;
  ext: string;
  image: boolean;
}

export function detectType(buf: Buffer): DetectedType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg', image: true };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png', image: true };
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp', image: true };
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf', image: false };
  return null;
}

const KINDS = new Set(['receipt', 'invoice', 'package_photo', 'item_image', 'delivery_proof', 'document', 'import', 'other']);

export interface AttachmentRow {
  id: string;
  original_name: string;
  mime: string;
  size_bytes: number;
  kind: string;
  entity_type: string | null;
  entity_id: string | null;
  uploaded_by: string | null;
  storage_key: string;
  created_at: Date;
}

const safeName = (n: string) => n.replace(/[\\/\0\r\n"]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150) || 'file';

export async function saveAttachment(
  ctx: Ctx,
  input: { name: string; data: Buffer; kind?: string; entityType?: string | null; entityId?: string | null; maxBytes?: number; allowCsv?: boolean },
) {
  const actor = ctx.actor;
  if (!actor) throw forbidden();
  const max = input.maxBytes ?? config.maxUploadBytes;
  if (input.data.length === 0) throw badRequest('EMPTY_FILE', 'الملف فارغ');
  if (input.data.length > max) throw badRequest('FILE_TOO_LARGE', `حجم الملف يتجاوز الحد المسموح (${Math.round(max / 1024 / 1024)} ميغابايت)`);
  const t = detectType(input.data);
  if (!t) throw badRequest('UNSUPPORTED_FILE', 'نوع الملف غير مسموح. المسموح: JPG, PNG, WEBP, PDF');
  // attaching to a record requires seeing that record: otherwise anyone could pin files onto other people's orders/payments
  if (input.entityType || input.entityId) {
    if (!input.entityType || !input.entityId) throw badRequest('ENTITY_INCOMPLETE', 'حدّد نوع السجل ومعرّفه معاً');
    if (!(await entityVisible(reader(ctx), ctx, input.entityType, input.entityId))) throw notFound('السجل المرتبط');
  }
  const kind = input.kind && KINDS.has(input.kind) ? input.kind : 'other';
  const sha = sha256Hex(input.data);
  const id = randomUUID();
  const key = `${new Date().getUTCFullYear()}/${id}.${t.ext}`; // server-generated name: no path traversal, no client control
  const store = fileStore();
  await store.put(key, input.data, t.mime);
  try {
    await inTx(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO attachments(id, storage_key, original_name, mime, size_bytes, sha256, kind, entity_type, entity_id, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, key, safeName(input.name), t.mime, input.data.length, sha, kind, input.entityType ?? null, input.entityId ?? null, actor.id],
      );
    });
  } catch (e) {
    await store.del(key).catch(() => undefined);
    throw e;
  }
  return { id, mime: t.mime, size: input.data.length, name: safeName(input.name), kind };
}

export const ATTACHMENT_ENTITIES = ['payments', 'expenses', 'orders', 'order_items', 'packages', 'purchases', 'deliveries', 'imports'] as const;
export type AttachmentEntity = (typeof ATTACHMENT_ENTITIES)[number];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Can this person see THIS record (not merely "records of this kind")? It applies the same rule as the record's own screens:
 * orders → all, or only the salesperson's own; payments/expenses follow their order; packages follow warehouse scope;
 * deliveries → staff or the assigned courier. A file attached to a record is exactly as visible as the record.
 */
export async function entityVisible(q: Queryable, ctx: Ctx, type: string | null, id: string | null): Promise<boolean> {
  const a = ctx.actor;
  if (!a) return false;
  // not attached to anything: only its uploader (handled by the caller) and auditors/administrators
  if (!type || !id) return can(a, 'audit.view') || can(a, 'settings.manage');
  if (!UUID_RE.test(id)) return false;
  const exists = async (sql: string, params: unknown[]) => ((await q.query(sql, params)).rowCount ?? 0) > 0;
  const orderCond = (alias: string, params: unknown[]) => {
    if (can(a, 'orders.view_all')) return 'true';
    if (can(a, 'orders.view_assigned')) {
      params.push(a.id);
      return `${alias}.sales_id = $${params.length}`;
    }
    return 'false';
  };
  switch (type) {
    case 'orders': {
      const p: unknown[] = [id];
      return exists(`SELECT 1 FROM orders o WHERE o.id = $1 AND ${orderCond('o', p)}`, p);
    }
    case 'order_items': {
      const p: unknown[] = [id];
      return exists(`SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.id = $1 AND ${orderCond('o', p)}`, p);
    }
    case 'payments': {
      // the holder of the box it was paid into sees the transfer slip: they have to say whether the money arrived
      if ((can(a, 'cashbox.use') || can(a, 'cashbox.manage')) && (await exists('SELECT 1 FROM payments pay JOIN cash_boxes b ON b.id = pay.confirm_box_id WHERE pay.id = $1 AND b.holder_id = $2', [id, a.id]))) return true;
      if (!can(a, 'payments.view') && !can(a, 'orders.view_prices')) return false;
      const p: unknown[] = [id];
      return exists(`SELECT 1 FROM payments pay JOIN orders o ON o.id = pay.order_id WHERE pay.id = $1 AND ${orderCond('o', p)}`, p);
    }
    case 'expenses': {
      const e = (await q.query<{ owner_type: string; owner_order_id: string | null }>('SELECT owner_type, owner_order_id FROM expenses WHERE id = $1', [id])).rows[0];
      if (!e) return false;
      if (e.owner_type === 'order') {
        if (!can(a, 'expenses.view')) return false;
        const p: unknown[] = [e.owner_order_id];
        return exists(`SELECT 1 FROM orders o WHERE o.id = $1 AND ${orderCond('o', p)}`, p);
      }
      if (e.owner_type === 'shipment') return can(a, 'expenses.view') || can(a, 'shipments.expenses');
      return can(a, 'expenses.view');
    }
    case 'packages': {
      if (can(a, 'warehouse.view_all') || can(a, 'shipments.view')) return true;
      if (!can(a, 'warehouse.view') && !can(a, 'warehouse.scan')) return false;
      if (!a.warehouseIds.length) return false;
      return exists('SELECT 1 FROM packages WHERE id = $1 AND warehouse_id = ANY($2::uuid[])', [id, a.warehouseIds]);
    }
    case 'purchases':
      return can(a, 'purchases.view') && (await exists('SELECT 1 FROM purchases WHERE id = $1', [id]));
    case 'deliveries': {
      if (can(a, 'deliveries.view_all') || can(a, 'deliveries.assign')) return exists('SELECT 1 FROM deliveries WHERE id = $1', [id]);
      if (!can(a, 'deliveries.view_own')) return false;
      return exists('SELECT 1 FROM deliveries WHERE id = $1 AND courier_id = $2', [id, a.id]);
    }
    case 'imports':
      return can(a, 'imports.manage') && (await exists('SELECT 1 FROM imports WHERE id = $1', [id]));
    default:
      return false;
  }
}

async function canSeeAttachment(q: Queryable, ctx: Ctx, a: AttachmentRow): Promise<boolean> {
  const actor = ctx.actor;
  if (!actor) return false;
  if (a.uploaded_by === actor.id) return true;
  return entityVisible(q, ctx, a.entity_type, a.entity_id);
}

/**
 * Called when a record stores a reference to an uploaded file (a payment receipt, an item photo …).
 * The person must be able to see the file (their own upload, or visible through its record); an unattached file then becomes
 * part of the record so that everyone who sees the record sees the file, and nobody else does.
 */
export async function assertAttachmentUsable(ctx: Ctx, attachmentId: string | null | undefined) {
  if (!attachmentId) return null;
  const q = reader(ctx);
  const a = UUID_RE.test(attachmentId) ? (await q.query<AttachmentRow>('SELECT * FROM attachments WHERE id = $1 AND deleted_at IS NULL', [attachmentId])).rows[0] : undefined;
  if (!a || !(await canSeeAttachment(q, ctx, a))) throw badRequest('ATTACHMENT_NOT_FOUND', 'المرفق غير موجود أو لا تملك الوصول إليه');
  return a;
}

export async function linkAttachment(ctx: Ctx, attachmentId: string | null | undefined, entityType: AttachmentEntity, entityId: string) {
  const a = await assertAttachmentUsable(ctx, attachmentId);
  if (a && !a.entity_id) await reader(ctx).query('UPDATE attachments SET entity_type = $2, entity_id = $3 WHERE id = $1 AND entity_id IS NULL', [a.id, entityType, entityId]);
}

export async function getAttachmentMeta(ctx: Ctx, id: string): Promise<AttachmentRow> {
  const q = reader(ctx);
  const a = (await q.query<AttachmentRow>('SELECT * FROM attachments WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];
  if (!a) throw notFound('الملف');
  if (!(await canSeeAttachment(q, ctx, a))) throw notFound('الملف'); // 404, not 403: do not confirm existence (IDOR)
  return a;
}

export async function readAttachment(ctx: Ctx, id: string) {
  const a = await getAttachmentMeta(ctx, id);
  const data = await fileStore().get(a.storage_key);
  if (!data) throw notFound('الملف');
  return { meta: a, data };
}

/** Short-lived signed URL (default 5 min) so <img> tags / downloads work without exposing a permanent link. */
export function signAttachmentUrl(id: string, ttlSec = 300, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ttlSec;
  const sig = signValue(`att:${id}:${exp}`);
  return `/api/v1/files/${id}?exp=${exp}&sig=${sig}`;
}

export function verifyAttachmentSignature(id: string, exp: string | null, sig: string | null, now = Date.now()): boolean {
  if (!exp || !sig || !/^\d+$/.test(exp)) return false;
  if (Number(exp) < Math.floor(now / 1000)) return false;
  return safeEqual(sig, signValue(`att:${id}:${exp}`));
}

export async function readAttachmentBySignature(id: string, exp: string | null, sig: string | null, db: Ctx['db']) {
  if (!verifyAttachmentSignature(id, exp, sig)) throw notFound('الملف');
  const a = (await db.query<AttachmentRow>('SELECT * FROM attachments WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];
  if (!a) throw notFound('الملف');
  const data = await fileStore().get(a.storage_key);
  if (!data) throw notFound('الملف');
  return { meta: a, data };
}

export async function deleteAttachment(ctx: Ctx, id: string) {
  const a = await getAttachmentMeta(ctx, id);
  if (a.uploaded_by !== ctx.actor!.id) assertCan(ctx, 'settings.manage');
  await inTx(ctx, async (tx) => {
    await tx.query('UPDATE attachments SET deleted_at = now() WHERE id = $1', [id]);
  });
}

/** Files attached to one record, for the record's own screen: allowed exactly when the record is visible to the caller. */
export async function listAttachments(ctx: Ctx, entityType: AttachmentEntity, entityId: string) {
  const q = reader(ctx);
  if (!(await entityVisible(q, ctx, entityType, entityId))) throw notFound('السجل');
  const rows = (
    await q.query<{ id: string; original_name: string; mime: string; size_bytes: number; kind: string; uploaded_by: string | null; uploaded_by_name: string | null; created_at: Date }>(
      `SELECT a.id, a.original_name, a.mime, a.size_bytes, a.kind, a.uploaded_by, u.full_name AS uploaded_by_name, a.created_at
         FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by
        WHERE a.entity_type = $1 AND a.entity_id = $2 AND a.deleted_at IS NULL
        ORDER BY a.created_at DESC LIMIT 200`,
      [entityType, entityId],
    )
  ).rows;
  return rows.map((r) => ({ ...r, url: signAttachmentUrl(r.id) }));
}
