import { D, type Dec } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Queryable, Tx } from '../db';
import { contains, foldSql, isUuid, lockRow, nextRef, orderBy, pageOf, paged, searchWords, Where, type PageInput } from '../common';
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { loadShipmentFinance, type ShipmentFinance } from '../finance/loaders';
import { refreshOrdersOfItems } from '../orders/status';
import { getSetting } from '../settings';
import { assertWarehouseAccess, finalizeShipmentReceipt, openShortage, transitionPackagesTx } from './packages';
import { dayRange } from '../dates';

export type ShipmentStatus = 'draft' | 'confirmed' | 'departed' | 'arrived' | 'received' | 'cancelled';
export type CostMethodKey = 'grouped' | 'individual' | 'mixed';

export const SHIPMENT_STATUS_AR: Record<ShipmentStatus, string> = {
  draft: 'مسودة',
  confirmed: 'مؤكدة (قيد التجهيز)',
  departed: 'غادرت',
  arrived: 'وصلت — بانتظار الاستلام',
  received: 'مستلمة',
  cancelled: 'ملغاة',
};
export const FINANCIAL_STATUS_AR: Record<string, string> = { open: 'مفتوحة', pending_settlement: 'بانتظار الإغلاق المالي', closed: 'مغلقة ماليًا' };
export const COST_METHOD_AR: Record<CostMethodKey, string> = {
  grouped: 'مجمّعة — تكاليف مشتركة بين طلبات الشحنة',
  individual: 'مستقلة — طلب واحد وتكاليفه مباشرة',
  mixed: 'مختلطة',
};

const IN_SHIPMENT = "(sp.active OR sp.end_reason IN ('received','missing'))";

const parseDate = (v: string | Date | null | undefined, label: string): Date | null => {
  if (v == null || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest('INVALID_DATE', `تاريخ غير صالح: ${label}`);
  return d;
};
const s2 = (d: Dec | null | undefined) => (d == null ? null : d.toFixed(2));
const checkVersion = (row: { version: number }, expected?: number | null) => {
  if (expected != null && row.version !== expected) throw conflict('VERSION_CONFLICT', 'تم تعديل هذه الشحنة من مستخدم آخر. أعد تحميل الصفحة ثم أعد المحاولة.', { currentVersion: row.version });
};
const scoped = (ctx: Ctx, id: string) => {
  const a = ctx.actor!;
  return !a.shipmentIds.length || a.shipmentIds.includes(id);
};

async function activePackageIds(tx: Queryable, shipmentId: string): Promise<string[]> {
  return (await tx.query<{ package_id: string }>('SELECT package_id FROM shipment_packages WHERE shipment_id = $1 AND active ORDER BY added_at, id', [shipmentId])).rows.map((r) => r.package_id);
}

async function recomputeTotals(tx: Tx, shipmentId: string) {
  await tx.query(
    `UPDATE shipments s SET weight_actual_kg = t.w, weight_volumetric_kg = t.v, cbm = t.c
       FROM (SELECT COALESCE(SUM(p.weight_kg),0) AS w, COALESCE(SUM(p.volumetric_kg),0) AS v, COALESCE(SUM(p.cbm),0) AS c
               FROM shipment_packages sp JOIN packages p ON p.id = sp.package_id WHERE sp.shipment_id = $1 AND ${IN_SHIPMENT}) t
      WHERE s.id = $1`,
    [shipmentId],
  );
}

/** An order's packages were deleted from a shipment that others share: its weight, and its arrival if they were the last ones awaited. */
export async function afterPackagesRemoved(tx: Tx, c: Ctx, shipmentId: string) {
  await recomputeTotals(tx, shipmentId);
  await tx.query('UPDATE shipments SET version = version + 1 WHERE id = $1', [shipmentId]);
  const waiting = (await tx.query('SELECT 1 FROM shipment_packages WHERE shipment_id = $1 AND active LIMIT 1', [shipmentId])).rowCount;
  const came = (await tx.query("SELECT 1 FROM shipment_packages WHERE shipment_id = $1 AND end_reason = 'received' LIMIT 1", [shipmentId])).rowCount;
  if (!waiting && came) await finalizeShipmentReceipt(tx, c, shipmentId);
}

/** Orders must recompute ETA / status after the shipment itself changed (dates, membership). */
async function refreshShipmentOrders(tx: Tx, c: Ctx, shipmentId: string) {
  const items = (
    await tx.query<{ order_item_id: string }>(
      `SELECT DISTINCT pi.order_item_id FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id WHERE sp.shipment_id = $1 AND ${IN_SHIPMENT}`,
      [shipmentId],
    )
  ).rows.map((r) => r.order_item_id);
  await refreshOrdersOfItems(tx, items, { actorId: c.actor?.id ?? null, now: c.now() });
}

async function assertWarehouseUsable(tx: Queryable, id: string | null | undefined, label: string) {
  if (!id) return;
  const w = (await tx.query<{ is_active: boolean }>('SELECT is_active FROM warehouses WHERE id = $1', [id])).rows[0];
  if (!w || !w.is_active) throw unprocessable('WAREHOUSE_INVALID', `${label}: مستودع غير موجود أو غير مفعّل`);
}

async function assertIndividualOk(tx: Queryable, shipmentId: string) {
  const n = (
    await tx.query<{ n: number }>(
      `SELECT count(DISTINCT oi.order_id)::int AS n FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id
        WHERE sp.shipment_id = $1 AND ${IN_SHIPMENT}`,
      [shipmentId],
    )
  ).rows[0].n;
  if (n > 1) throw unprocessable('INDIVIDUAL_MULTI_ORDER', 'الشحنة «المستقلة» تخص طلباً واحداً فقط. غيّر طريقة الاحتساب إلى «مجمّعة» أو افصل الطلبات في شحنات مختلفة.');
}

// ───────────────────────── create / edit ─────────────────────────
export interface ShipmentInput {
  originCountry: string;
  destinationCountry?: string;
  shippingMethod: 'fast' | 'slow';
  carrier?: string | null;
  originWarehouseId?: string | null;
  destinationWarehouseId?: string | null;
  costMethod?: CostMethodKey;
  requiresCustoms?: boolean;
  revenueLeg?: boolean;
  etaExpected?: string | Date | null;
  notes?: string | null;
  packageIds?: string[];
}

export async function createShipment(ctx: Ctx, input: ShipmentInput) {
  assertCan(ctx, 'shipments.manage');
  const origin = String(input.originCountry ?? '').toUpperCase();
  const dest = String(input.destinationCountry ?? 'SY').toUpperCase();
  if (!/^[A-Z]{2}$/.test(origin) || !/^[A-Z]{2}$/.test(dest)) throw badRequest('INVALID_COUNTRY', 'رمز البلد يجب أن يكون حرفين (مثل AE أو CN أو SY)');
  if (!['fast', 'slow'].includes(input.shippingMethod)) throw badRequest('INVALID_METHOD', 'طريقة الشحن: سريع أو بطيء');
  const eta = parseDate(input.etaExpected, 'الوصول المتوقع');
  return inTx(ctx, async (tx, c) => {
    await assertWarehouseUsable(tx, input.originWarehouseId, 'مستودع المنشأ');
    await assertWarehouseUsable(tx, input.destinationWarehouseId, 'مستودع الوجهة');
    const defaults = await getSetting<Record<string, CostMethodKey>>(tx, 'logistics.default_cost_method_by_country');
    const costMethod: CostMethodKey = input.costMethod ?? defaults[origin] ?? 'grouped';
    if (!['grouped', 'individual', 'mixed'].includes(costMethod)) throw badRequest('INVALID_COST_METHOD', 'طريقة احتساب غير معروفة');
    const ref = await nextRef(tx, 'SHP', 'shipment', c.now());
    const id = (
      await tx.query<{ id: string }>(
        `INSERT INTO shipments(ref, origin_country, destination_country, shipping_method, carrier, origin_warehouse_id, destination_warehouse_id, cost_method, revenue_leg,
                               requires_customs, customs_status, eta_expected, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [
          ref, origin, dest, input.shippingMethod, input.carrier?.trim() || null, input.originWarehouseId ?? null, input.destinationWarehouseId ?? null, costMethod,
          input.revenueLeg ?? true, !!input.requiresCustoms, input.requiresCustoms ? 'pending' : 'not_required', eta, input.notes?.trim() || null, c.actor!.id,
        ],
      )
    ).rows[0].id;
    if (input.packageIds?.length) await addPackagesTx(tx, c, id, input.packageIds, false);
    await audit(c, { action: 'shipment.create', entityType: 'shipments', entityId: id, after: { ref, costMethod } });
    return { id, ref };
  });
}

export interface ShipmentPatch {
  carrier?: string | null;
  notes?: string | null;
  etaExpected?: string | Date | null;
  shippingMethod?: 'fast' | 'slow';
  costMethod?: CostMethodKey;
  requiresCustoms?: boolean;
  revenueLeg?: boolean;
  originWarehouseId?: string | null;
  destinationWarehouseId?: string | null;
}

export async function updateShipment(ctx: Ctx, id: string, patch: ShipmentPatch, expectedVersion?: number | null) {
  assertCan(ctx, 'shipments.manage');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    checkVersion(sh, expectedVersion);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (sh.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً. أعد فتحها لتعديلها.');
    if (['cancelled', 'received'].includes(sh.status)) throw conflict('SHIPMENT_FINAL', 'لا يمكن تعديل شحنة مستلمة أو ملغاة');
    const preDeparture = ['draft', 'confirmed'].includes(sh.status);
    if ((patch.shippingMethod !== undefined || patch.originWarehouseId !== undefined) && !preDeparture) throw conflict('SHIPMENT_LOCKED', 'لا يمكن تغيير طريقة الشحن أو مستودع المنشأ بعد المغادرة');
    if (patch.shippingMethod !== undefined && !['fast', 'slow'].includes(patch.shippingMethod)) throw badRequest('INVALID_METHOD', 'طريقة الشحن: سريع أو بطيء');
    if (patch.costMethod !== undefined) {
      if (!['grouped', 'individual', 'mixed'].includes(patch.costMethod)) throw badRequest('INVALID_COST_METHOD', 'طريقة احتساب غير معروفة');
      if (patch.costMethod === 'individual') await assertIndividualOk(tx, id);
    }
    if (patch.originWarehouseId !== undefined) await assertWarehouseUsable(tx, patch.originWarehouseId, 'مستودع المنشأ');
    if (patch.destinationWarehouseId !== undefined) await assertWarehouseUsable(tx, patch.destinationWarehouseId, 'مستودع الوجهة');
    const eta = patch.etaExpected !== undefined ? parseDate(patch.etaExpected, 'الوصول المتوقع') : undefined;
    const customs =
      patch.requiresCustoms === undefined ? sh.customs_status : patch.requiresCustoms ? (sh.customs_status === 'cleared' ? 'cleared' : 'pending') : 'not_required';
    await tx.query(
      `UPDATE shipments SET carrier = CASE WHEN $2::boolean THEN $3 ELSE carrier END, notes = CASE WHEN $4::boolean THEN $5 ELSE notes END,
              eta_expected = CASE WHEN $6::boolean THEN $7 ELSE eta_expected END, shipping_method = COALESCE($8, shipping_method), cost_method = COALESCE($9, cost_method),
              requires_customs = COALESCE($10, requires_customs), customs_status = $11, revenue_leg = COALESCE($12, revenue_leg),
              origin_warehouse_id = CASE WHEN $13::boolean THEN $14 ELSE origin_warehouse_id END, destination_warehouse_id = CASE WHEN $15::boolean THEN $16 ELSE destination_warehouse_id END,
              version = version + 1
        WHERE id = $1`,
      [
        id, patch.carrier !== undefined, patch.carrier?.trim() || null, patch.notes !== undefined, patch.notes?.trim() || null, eta !== undefined, eta ?? null,
        patch.shippingMethod ?? null, patch.costMethod ?? null, patch.requiresCustoms ?? null, customs, patch.revenueLeg ?? null,
        patch.originWarehouseId !== undefined, patch.originWarehouseId ?? null, patch.destinationWarehouseId !== undefined, patch.destinationWarehouseId ?? null,
      ],
    );
    if (eta !== undefined) await refreshShipmentOrders(tx, c, id);
    return { id };
  });
}

// ───────────────────────── packages in a shipment ─────────────────────────
async function addPackagesTx(tx: Tx, c: Ctx, shipmentId: string, packageIds: string[], force: boolean) {
  const sh = await lockRow(tx, 'shipments', shipmentId);
  if (!['draft', 'confirmed'].includes(sh.status)) throw conflict('SHIPMENT_LOCKED', 'لا يمكن إضافة طرود إلى شحنة غادرت أو أُلغيت');
  if (sh.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً');
  const ids = [...new Set(packageIds)];
  if (!ids.length) throw badRequest('PACKAGES_REQUIRED', 'اختر طروداً');
  if (ids.some((x) => !isUuid(x))) throw notFound('الطرد');
  const pkgs = (await tx.query<any>('SELECT * FROM packages WHERE id = ANY($1::uuid[]) ORDER BY code FOR UPDATE', [ids])).rows;
  if (pkgs.length !== ids.length) throw notFound('الطرد');
  const fresh: string[] = [];
  for (const p of pkgs) {
    const link = (await tx.query<{ shipment_id: string; ref: string }>('SELECT sp.shipment_id, s.ref FROM shipment_packages sp JOIN shipments s ON s.id = sp.shipment_id WHERE sp.package_id = $1 AND sp.active', [p.id])).rows[0];
    if (link) {
      if (link.shipment_id === shipmentId) continue; // already here: idempotent
      throw conflict('ALREADY_IN_SHIPMENT', `الطرد ${p.code} مضاف إلى الشحنة ${link.ref}`);
    }
    if (!['origin_received', 'preparing'].includes(p.status)) throw unprocessable('PACKAGE_STATE', `الطرد ${p.code} ليس في مستودع المنشأ`);
    if (p.needs_matching) throw unprocessable('NEEDS_MATCHING', `الطرد ${p.code} غير مرتبط بطلب بعد`);
    if (sh.origin_warehouse_id && p.warehouse_id !== sh.origin_warehouse_id) throw unprocessable('WAREHOUSE_MISMATCH', `الطرد ${p.code} موجود في مستودع آخر غير مستودع منشأ الشحنة`);
    if (!force && p.shipping_method !== sh.shipping_method) throw unprocessable('METHOD_MISMATCH', `طريقة شحن الطرد ${p.code} تخالف طريقة الشحنة`);
    if (!force && p.origin_country && p.origin_country !== sh.origin_country) throw unprocessable('ORIGIN_MISMATCH', `بلد منشأ الطرد ${p.code} يخالف بلد منشأ الشحنة`);
    await tx.query(
      `INSERT INTO shipment_packages(shipment_id, package_id, added_by) VALUES ($1,$2,$3)
       ON CONFLICT (shipment_id, package_id) DO UPDATE SET active = true, end_reason = NULL, ended_at = NULL, receipt_status = 'pending', receipt_note = NULL, added_at = now(), added_by = EXCLUDED.added_by
       WHERE shipment_packages.active = false AND shipment_packages.end_reason IN ('removed','cancelled')`,
      [shipmentId, p.id, c.actor?.id ?? null],
    );
    fresh.push(p.id);
  }
  if (sh.cost_method === 'individual') await assertIndividualOk(tx, shipmentId);
  if (fresh.length && sh.status === 'confirmed') await transitionPackagesTx(tx, c, fresh, 'preparing', { shipmentId, dedupe: `ship:${shipmentId}:confirm` });
  if (fresh.length) {
    await recomputeTotals(tx, shipmentId);
    await tx.query('UPDATE shipments SET version = version + 1 WHERE id = $1', [shipmentId]);
  }
  return fresh.length;
}

export async function addPackages(ctx: Ctx, shipmentId: string, packageIds: string[], opts: { force?: boolean; expectedVersion?: number | null } = {}) {
  assertCan(ctx, 'shipments.manage');
  return inTx(ctx, async (tx, c) => {
    if (opts.expectedVersion != null) checkVersion(await lockRow(tx, 'shipments', shipmentId), opts.expectedVersion);
    if (!scoped(c, shipmentId)) throw notFound('الشحنة');
    const added = await addPackagesTx(tx, c, shipmentId, packageIds, !!opts.force);
    return { added };
  });
}

export async function removePackages(ctx: Ctx, shipmentId: string, packageIds: string[], reason?: string | null) {
  assertCan(ctx, 'shipments.manage');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', shipmentId);
    if (!scoped(c, shipmentId)) throw notFound('الشحنة');
    if (!['draft', 'confirmed'].includes(sh.status)) throw conflict('SHIPMENT_LOCKED', 'لا يمكن إزالة طرود بعد المغادرة. استخدم الاستلام الجزئي أو الاستثناءات.');
    if (sh.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً');
    const removed: string[] = [];
    for (const pid of [...new Set(packageIds)]) {
      const r = await tx.query(`UPDATE shipment_packages SET active = false, end_reason = 'removed', ended_at = $3, receipt_note = $4 WHERE shipment_id = $1 AND package_id = $2 AND active`, [shipmentId, pid, c.now(), reason ?? null]);
      if (r.rowCount) removed.push(pid);
    }
    if (removed.length && sh.status === 'confirmed') await transitionPackagesTx(tx, c, removed, 'origin_received', { shipmentId, dedupe: `ship:${shipmentId}:unconfirm:${c.now().getTime()}` });
    if (removed.length) {
      await recomputeTotals(tx, shipmentId);
      await tx.query('UPDATE shipments SET version = version + 1 WHERE id = $1', [shipmentId]);
      await audit(c, { action: 'shipment.remove_packages', entityType: 'shipments', entityId: shipmentId, after: { count: removed.length }, reason });
    }
    return { removed: removed.length };
  });
}

// ───────────────────────── lifecycle actions (all idempotent by state) ─────────────────────────
export interface ActionResult {
  alreadyApplied?: boolean;
  status: ShipmentStatus;
  packages?: number;
  [k: string]: unknown;
}

export async function confirmShipment(ctx: Ctx, id: string, opts: { expectedVersion?: number | null } = {}): Promise<ActionResult> {
  assertCan(ctx, 'shipments.manage');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (['confirmed', 'departed', 'arrived', 'received'].includes(sh.status)) return { alreadyApplied: true, status: sh.status };
    if (sh.status === 'cancelled') throw conflict('SHIPMENT_CANCELLED', 'الشحنة ملغاة');
    checkVersion(sh, opts.expectedVersion);
    const pk = await activePackageIds(tx, id);
    if (!pk.length) throw unprocessable('EMPTY_SHIPMENT', 'أضف طروداً إلى الشحنة قبل تأكيدها');
    await tx.query("UPDATE shipments SET status = 'confirmed', version = version + 1 WHERE id = $1", [id]);
    await transitionPackagesTx(tx, c, pk, 'preparing', { shipmentId: id, dedupe: `ship:${id}:confirm` });
    await audit(c, { action: 'shipment.confirm', entityType: 'shipments', entityId: id, after: { packages: pk.length } });
    return { status: 'confirmed', packages: pk.length };
  });
}

export async function departShipment(ctx: Ctx, id: string, opts: { departedAt?: string | Date | null; etaExpected?: string | Date | null; note?: string | null; expectedVersion?: number | null } = {}): Promise<ActionResult> {
  assertCan(ctx, 'shipments.manage');
  const at = parseDate(opts.departedAt, 'تاريخ المغادرة');
  const eta = parseDate(opts.etaExpected, 'الوصول المتوقع');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (['departed', 'arrived', 'received'].includes(sh.status)) return { alreadyApplied: true, status: sh.status };
    if (sh.status === 'cancelled') throw conflict('SHIPMENT_CANCELLED', 'الشحنة ملغاة');
    checkVersion(sh, opts.expectedVersion);
    const pk = await activePackageIds(tx, id);
    if (!pk.length) throw unprocessable('EMPTY_SHIPMENT', 'لا توجد طرود في الشحنة');
    const when = at ?? c.now();
    if (when.getTime() > c.now().getTime() + 86400_000) throw badRequest('FUTURE_DATE', 'تاريخ المغادرة لا يمكن أن يكون في المستقبل');
    const customs = sh.requires_customs ? (sh.customs_status === 'cleared' ? 'cleared' : 'pending') : 'not_required';
    // the shipment row first, so the orders' ETA refresh below already sees the new dates
    await tx.query(
      `UPDATE shipments SET status = 'departed', departed_at = $2, eta_expected = COALESCE($3, eta_expected), customs_status = $4, notes = COALESCE($5, notes), version = version + 1 WHERE id = $1`,
      [id, when, eta, customs, opts.note?.trim() || null],
    );
    await recomputeTotals(tx, id);
    await transitionPackagesTx(tx, c, pk, 'international_transit', { shipmentId: id, dedupe: `ship:${id}:depart`, note: opts.note ?? null });
    await refreshShipmentOrders(tx, c, id);
    await audit(c, { action: 'shipment.depart', entityType: 'shipments', entityId: id, after: { packages: pk.length, departedAt: when.toISOString() } });
    return { status: 'departed', packages: pk.length };
  });
}

export async function setCustoms(ctx: Ctx, id: string, to: 'pending' | 'cleared', note?: string | null): Promise<ActionResult> {
  assertCan(ctx, 'shipments.manage');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (!['departed', 'arrived'].includes(sh.status)) throw conflict('INVALID_STATE', 'يُسجَّل التخليص الجمركي بعد مغادرة الشحنة');
    if (sh.customs_status === to && (to === 'cleared' || sh.requires_customs)) return { alreadyApplied: true, status: sh.status, customsStatus: to };
    const pk = await activePackageIds(tx, id);
    await tx.query('UPDATE shipments SET customs_status = $2, requires_customs = true, version = version + 1 WHERE id = $1', [id, to]);
    if (to === 'pending') await transitionPackagesTx(tx, c, pk, 'customs', { shipmentId: id, dedupe: `ship:${id}:customs`, note: note ?? null });
    // cleared before arrival: the cargo is moving again; after arrival it waits for warehouse receipt
    else if (sh.status === 'departed') await transitionPackagesTx(tx, c, pk, 'international_transit', { shipmentId: id, dedupe: `ship:${id}:customs_cleared`, note: note ?? null });
    await audit(c, { action: `shipment.customs_${to}`, entityType: 'shipments', entityId: id, reason: note });
    return { status: sh.status, customsStatus: to, packages: pk.length };
  });
}

export async function arriveShipment(ctx: Ctx, id: string, opts: { arrivedAt?: string | Date | null } = {}): Promise<ActionResult> {
  assertCan(ctx, 'shipments.manage');
  const at = parseDate(opts.arrivedAt, 'تاريخ الوصول');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (['arrived', 'received'].includes(sh.status)) return { alreadyApplied: true, status: sh.status };
    if (sh.status !== 'departed') throw conflict('INVALID_STATE', 'لا يمكن تسجيل الوصول قبل مغادرة الشحنة');
    const when = at ?? c.now();
    const needCustoms = sh.requires_customs && sh.customs_status !== 'cleared';
    await tx.query(`UPDATE shipments SET status = 'arrived', arrived_at = $2, customs_status = CASE WHEN $3::boolean THEN 'pending' ELSE customs_status END, version = version + 1 WHERE id = $1`, [id, when, needCustoms]);
    const pk = await activePackageIds(tx, id);
    if (needCustoms) await transitionPackagesTx(tx, c, pk, 'customs', { shipmentId: id, dedupe: `ship:${id}:customs` });
    await refreshShipmentOrders(tx, c, id);
    await audit(c, { action: 'shipment.arrive', entityType: 'shipments', entityId: id, after: { arrivedAt: when.toISOString() } });
    return { status: 'arrived', packages: pk.length };
  });
}

export interface PackageReceipt {
  packageId: string;
  status: 'received' | 'partial' | 'missing';
  note?: string | null;
  /** for "partial": units that did not arrive (absolute figures, so repeating the request changes nothing) */
  missing?: { packageItemId: string; qty: number }[];
}
export interface ReceiveInput {
  warehouseId?: string | null;
  /** receive every package still pending as complete */
  receiveAll?: boolean;
  receipts?: PackageReceipt[];
  note?: string | null;
}

export async function receiveShipment(ctx: Ctx, id: string, input: ReceiveInput = {}): Promise<ActionResult> {
  assertCan(ctx, ['shipments.manage', 'warehouse.receive']);
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (sh.status === 'received') return { alreadyApplied: true, status: 'received' };
    if (['draft', 'confirmed'].includes(sh.status)) throw conflict('INVALID_STATE', 'الشحنة لم تغادر بعد');
    if (sh.status === 'cancelled') throw conflict('SHIPMENT_CANCELLED', 'الشحنة ملغاة');
    if (sh.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً');
    const wid = input.warehouseId ?? sh.destination_warehouse_id;
    if (!wid) throw badRequest('WAREHOUSE_REQUIRED', 'حدد مستودع الاستلام');
    await assertWarehouseUsable(tx, wid, 'مستودع الاستلام');
    assertWarehouseAccess(c, wid);
    if (sh.status === 'departed') await tx.query("UPDATE shipments SET status = 'arrived', arrived_at = COALESCE(arrived_at, $2), version = version + 1 WHERE id = $1", [id, c.now()]);

    const pending = await activePackageIds(tx, id);
    const wanted: PackageReceipt[] = input.receipts?.length ? input.receipts : input.receiveAll === false ? [] : pending.map((packageId) => ({ packageId, status: 'received' as const }));
    if (!wanted.length) throw badRequest('NOTHING_TO_RECEIVE', 'لا توجد طرود لاستلامها');
    const out = { received: 0, partial: 0, missing: 0, skipped: 0 };
    for (const r of wanted) {
      const link = (await tx.query<{ active: boolean; receipt_status: string }>('SELECT active, receipt_status FROM shipment_packages WHERE shipment_id = $1 AND package_id = $2', [id, r.packageId])).rows[0];
      if (!link) throw unprocessable('PACKAGE_NOT_IN_SHIPMENT', 'الطرد ليس ضمن هذه الشحنة');
      if (!link.active) {
        out.skipped++; // already received / reported missing earlier: repeating the request is harmless
        continue;
      }
      const items = (await tx.query<any>('SELECT * FROM package_items WHERE package_id = $1 ORDER BY id', [r.packageId])).rows;
      if (r.status === 'partial') {
        if (!r.missing?.length) throw badRequest('MISSING_REQUIRED', 'حدد القطع الناقصة للاستلام الجزئي');
        for (const m of r.missing) {
          const it = items.find((x) => x.id === m.packageItemId);
          if (!it) throw unprocessable('ITEM_NOT_IN_PACKAGE', 'بند غير موجود في هذا الطرد');
          const open = it.qty - it.qty_delivered - it.qty_returned - it.qty_lost;
          if (!Number.isInteger(m.qty) || m.qty < 0 || m.qty > open) throw unprocessable('INVALID_MISSING_QTY', `الكمية الناقصة غير صالحة (المتاح ${open})`);
          await tx.query('UPDATE package_items SET qty_missing = $2 WHERE id = $1', [it.id, m.qty]);
          if (m.qty > 0) await openShortage(tx, c, { packageId: r.packageId, shipmentId: id, orderItemId: it.order_item_id, qty: m.qty, priority: 'high', description: r.note?.trim() || 'نقص عند الاستلام في الوجهة' });
        }
        if (!items.some((it) => (r.missing ?? []).some((m) => m.packageItemId === it.id && m.qty > 0))) throw badRequest('MISSING_REQUIRED', 'الاستلام الجزئي يتطلب كمية ناقصة واحدة على الأقل');
      }
      if (r.status === 'missing') {
        for (const it of items) {
          const open = it.qty - it.qty_delivered - it.qty_returned - it.qty_lost;
          await tx.query('UPDATE package_items SET qty_missing = $2 WHERE id = $1', [it.id, open]);
          if (open > 0) await openShortage(tx, c, { packageId: r.packageId, shipmentId: id, orderItemId: it.order_item_id, qty: open, priority: 'urgent', description: r.note?.trim() || 'طرد لم يصل مع الشحنة' });
        }
        await tx.query(`UPDATE shipment_packages SET active = false, receipt_status = 'missing', end_reason = 'missing', ended_at = $3, receipt_note = $4 WHERE shipment_id = $1 AND package_id = $2`, [id, r.packageId, c.now(), r.note ?? null]);
        await refreshOrdersOfItems(tx, items.map((i) => i.order_item_id), { actorId: c.actor!.id, now: c.now() });
        out.missing++;
        continue;
      }
      await transitionPackagesTx(tx, c, [r.packageId], 'destination_received', { toWarehouseId: wid, shipmentId: id, dedupe: `ship:${id}:recv`, note: r.note ?? input.note ?? null });
      if (r.note) await tx.query('UPDATE shipment_packages SET receipt_note = $3 WHERE shipment_id = $1 AND package_id = $2', [id, r.packageId, r.note]);
      if (r.status === 'partial') out.partial++;
      else out.received++;
    }
    await finalizeShipmentReceipt(tx, c, id);
    await recomputeTotals(tx, id);
    const after = (await tx.query<{ status: string }>('SELECT status FROM shipments WHERE id = $1', [id])).rows[0].status as ShipmentStatus;
    await audit(c, { action: 'shipment.receive', entityType: 'shipments', entityId: id, after: { ...out, status: after } });
    return { status: after, ...out };
  });
}

export async function cancelShipment(ctx: Ctx, id: string, reason: string): Promise<ActionResult> {
  assertCan(ctx, 'shipments.manage');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (sh.status === 'cancelled') return { alreadyApplied: true, status: 'cancelled' };
    if (!['draft', 'confirmed'].includes(sh.status)) throw conflict('NOT_CANCELLABLE', 'لا يمكن إلغاء شحنة غادرت. سجّل الاستثناء المناسب.');
    const exp = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM expenses WHERE (owner_shipment_id = $1 OR slice_shipment_id = $1) AND status <> 'void'`, [id])).rows[0].n;
    if (exp) throw conflict('HAS_EXPENSES', 'توجد مصاريف مسجلة على الشحنة. أبطلها أولاً أو انقلها قبل الإلغاء.');
    const pk = await activePackageIds(tx, id);
    await tx.query(`UPDATE shipment_packages SET active = false, end_reason = 'cancelled', ended_at = $2 WHERE shipment_id = $1 AND active`, [id, c.now()]);
    if (sh.status === 'confirmed' && pk.length) await transitionPackagesTx(tx, c, pk, 'origin_received', { shipmentId: id, dedupe: `ship:${id}:cancel` });
    await tx.query("UPDATE shipments SET status = 'cancelled', version = version + 1 WHERE id = $1", [id]);
    await audit(c, { action: 'shipment.cancel', entityType: 'shipments', entityId: id, reason });
    return { status: 'cancelled', packages: pk.length };
  });
}

/** Logistics marks the shipment ready for the accountant's financial closing (costs entered). */
export async function requestClosure(ctx: Ctx, id: string, undo = false): Promise<ActionResult> {
  assertCan(ctx, ['shipments.manage', 'shipments.expenses', 'shipments.close']);
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (sh.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة ماليًا');
    const to = undo ? 'open' : 'pending_settlement';
    if (sh.financial_status === to) return { alreadyApplied: true, status: sh.status, financialStatus: to };
    if (!undo && !['received', 'arrived'].includes(sh.status)) throw conflict('INVALID_STATE', 'يُطلب الإغلاق المالي بعد وصول الشحنة');
    await tx.query('UPDATE shipments SET financial_status = $2, version = version + 1 WHERE id = $1', [id, to]);
    return { status: sh.status, financialStatus: to };
  });
}

export type BulkAction = 'confirm' | 'depart' | 'arrive' | 'receive' | 'customs_pending' | 'customs_cleared' | 'request_closure';
export interface BulkInput {
  ids: string[];
  action: BulkAction;
  at?: string | Date | null;
  etaExpected?: string | Date | null;
  warehouseId?: string | null;
  note?: string | null;
}

/**
 * Applies one action to many shipments. Every shipment runs in its own transaction and every action is idempotent by state,
 * so a retry after a timeout (or a double click) finishes what is left and never duplicates events, movements or notifications.
 * Do not call this inside an open transaction: a failure in one shipment would abort the others.
 */
export async function bulkShipmentAction(ctx: Ctx, input: BulkInput) {
  if (ctx.tx) throw new Error('bulkShipmentAction must not run inside an open transaction');
  const ids = [...new Set(input.ids ?? [])];
  if (!ids.length) throw badRequest('IDS_REQUIRED', 'اختر شحنة واحدة على الأقل');
  if (ids.length > 100) throw badRequest('TOO_MANY', 'الحد الأقصى 100 شحنة في العملية الواحدة');
  const results: { id: string; ok: boolean; alreadyApplied?: boolean; status?: string; code?: string; message?: string }[] = [];
  for (const id of ids) {
    try {
      let r: ActionResult;
      switch (input.action) {
        case 'confirm': r = await confirmShipment(ctx, id); break;
        case 'depart': r = await departShipment(ctx, id, { departedAt: input.at, etaExpected: input.etaExpected, note: input.note }); break;
        case 'arrive': r = await arriveShipment(ctx, id, { arrivedAt: input.at }); break;
        case 'receive': r = await receiveShipment(ctx, id, { warehouseId: input.warehouseId, receiveAll: true, note: input.note }); break;
        case 'customs_pending': r = await setCustoms(ctx, id, 'pending', input.note); break;
        case 'customs_cleared': r = await setCustoms(ctx, id, 'cleared', input.note); break;
        case 'request_closure': r = await requestClosure(ctx, id); break;
        default: throw badRequest('INVALID_ACTION', 'إجراء غير معروف');
      }
      results.push({ id, ok: true, alreadyApplied: !!r.alreadyApplied, status: r.status });
    } catch (e) {
      if (e instanceof AppError && !(e.status >= 500)) results.push({ id, ok: false, code: e.code, message: e.message });
      else throw e;
    }
  }
  return { results, okCount: results.filter((r) => r.ok).length, failCount: results.filter((r) => !r.ok).length };
}

// ───────────────────────── financial closing ─────────────────────────
export interface ChecklistItem {
  key: string;
  label: string;
  ok: boolean;
  blocking: boolean;
  detail?: string;
}

export async function buildChecklist(q: Queryable, sh: { id: string; status: string; cost_method: CostMethodKey }, fin: ShipmentFinance): Promise<ChecklistItem[]> {
  const n = async (sql: string) => (await q.query<{ n: number }>(sql, [sh.id])).rows[0].n;
  const pendingExpenses = await n(`SELECT count(*)::int AS n FROM expenses WHERE status = 'pending' AND (owner_shipment_id = $1 OR slice_shipment_id = $1)`);
  const unresolved = await n(`SELECT COALESCE(SUM(pi.qty_missing),0)::int AS n FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id WHERE sp.shipment_id = $1`);
  const active = await n('SELECT count(*)::int AS n FROM shipment_packages WHERE shipment_id = $1 AND active');
  const sharedApproved = await n(`SELECT count(*)::int AS n FROM expenses WHERE status = 'approved' AND (owner_shipment_id = $1 OR slice_shipment_id = $1)`);
  const openExceptions = await n(`SELECT count(*)::int AS n FROM exceptions e WHERE e.status = 'open' AND (e.shipment_id = $1 OR e.package_id IN (SELECT package_id FROM shipment_packages WHERE shipment_id = $1))`);
  const estimates = await n(`SELECT count(*)::int AS n FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id WHERE cl.shipment_id = $1 AND r.status IN ('estimate','calculated')`);
  return [
    { key: 'received', label: 'كل طرود الشحنة مستلمة في الوجهة', ok: sh.status === 'received' && active === 0, blocking: true, detail: active ? `${active} طرد بانتظار الاستلام` : undefined },
    { key: 'missing', label: 'لا قطع ناقصة غير محسومة', ok: unresolved === 0, blocking: true, detail: unresolved ? `${unresolved} قطعة ناقصة: أكّد الفقدان أو سجّل العثور عليها` : undefined },
    { key: 'pending_expenses', label: 'لا مصاريف بانتظار الاعتماد', ok: pendingExpenses === 0, blocking: true, detail: pendingExpenses ? `${pendingExpenses} مصروف قيد الاعتماد` : undefined },
    { key: 'costs_known', label: 'تكلفة شراء كل البنود معروفة', ok: fin.profit.unknownCostSlices === 0, blocking: true, detail: fin.profit.unknownCostSlices ? `${fin.profit.unknownCostSlices} بند بتكلفة غير معروفة` : undefined },
    { key: 'has_costs', label: 'سُجّلت مصاريف النقل/الجمارك', ok: sharedApproved > 0, blocking: false, detail: sharedApproved ? undefined : 'لا توجد مصاريف معتمدة على هذه الشحنة' },
    { key: 'exceptions', label: 'لا حالات استثنائية مفتوحة', ok: openExceptions === 0, blocking: false, detail: openExceptions ? `${openExceptions} حالة مفتوحة` : undefined },
    { key: 'commissions', label: 'لا عمولات تقديرية مرتبطة بالشحنة', ok: estimates === 0, blocking: false, detail: estimates ? 'توجد عمولات مُحتسبة من سياسة غير معتمدة أو غير نهائية' : undefined },
  ];
}

export async function getCloseChecklist(ctx: Ctx, id: string) {
  assertCan(ctx, ['shipments.close', 'shipments.view_finance']);
  if (!scoped(ctx, id)) throw notFound('الشحنة');
  const q = reader(ctx);
  const sh = (await q.query<any>('SELECT id, status, cost_method FROM shipments WHERE id = $1', [id])).rows[0];
  if (!sh) throw notFound('الشحنة');
  const fin = (await loadShipmentFinance(q, [id])).get(id)!;
  const items = await buildChecklist(q, sh, fin);
  return { items, canClose: items.filter((i) => i.blocking).every((i) => i.ok), warnings: items.filter((i) => !i.blocking && !i.ok).length };
}

function serializeFinance(f: ShipmentFinance) {
  const p = f.profit;
  return {
    provisional: p.provisional,
    orderCount: p.orderCount,
    itemQty: p.itemQty,
    salesUsd: s2(p.salesUsd),
    purchaseUsd: s2(p.purchaseUsd),
    grossProfitUsd: s2(p.grossProfitUsd),
    individualExpensesUsd: s2(p.individualExpensesUsd),
    sharedExpensesUsd: s2(p.sharedExpensesUsd),
    profitBeforeCommissionUsd: s2(p.profitBeforeCommissionUsd),
    commissionsUsd: s2(p.commissionsUsd),
    profitAfterCommissionUsd: s2(p.profitAfterCommissionUsd),
    marginBeforeCommissionPct: s2(p.marginBeforeCommissionPct),
    marginAfterCommissionPct: s2(p.marginAfterCommissionPct),
    unknownCostSlices: p.unknownCostSlices,
    pendingExpenses: f.pendingExpenses,
  };
}

export async function closeShipment(ctx: Ctx, id: string, opts: { note?: string | null; acknowledgeWarnings?: boolean } = {}) {
  assertCan(ctx, 'shipments.close');
  return inTx(ctx, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (sh.financial_status === 'closed') return { alreadyApplied: true, financialStatus: 'closed' as const };
    if (sh.status === 'cancelled' || sh.status === 'draft') throw conflict('INVALID_STATE', 'لا يمكن إغلاق هذه الشحنة ماليًا');
    const fin = (await loadShipmentFinance(tx, [id])).get(id)!;
    const checklist = await buildChecklist(tx, sh, fin);
    const blockers = checklist.filter((i) => i.blocking && !i.ok);
    if (blockers.length) throw unprocessable('CLOSE_BLOCKED', 'لا يمكن الإغلاق المالي قبل استيفاء الشروط الإلزامية', { checklist });
    const warns = checklist.filter((i) => !i.blocking && !i.ok);
    if (warns.length && !opts.acknowledgeWarnings) throw unprocessable('CLOSE_WARNINGS', 'توجد ملاحظات غير إلزامية. أكّد المتابعة للإغلاق.', { checklist });

    const orderIds = [...new Set(fin.slices.map((s) => s.orderId))];
    const refs = new Map((await tx.query<{ id: string; ref: string }>('SELECT id, ref FROM orders WHERE id = ANY($1::uuid[])', [orderIds])).rows.map((r) => [r.id, r.ref]));
    const perOrder = new Map<string, { orderId: string; ref: string; qty: number; sell: Dec; cost: Dec | null }>();
    for (const s of fin.slices) {
      const e = perOrder.get(s.orderId) ?? { orderId: s.orderId, ref: refs.get(s.orderId) ?? '', qty: 0, sell: D(0), cost: D(0) as Dec | null };
      e.qty += s.qty;
      e.sell = e.sell.plus(s.sellUsd);
      e.cost = e.cost === null || s.costUsd === null ? null : e.cost.plus(s.costUsd);
      perOrder.set(s.orderId, e);
    }
    const expenses = (
      await tx.query<any>(
        `SELECT e.id, e.kind, e.owner_type, e.usd_amount::text AS usd, e.status, e.description, ec.name_ar AS category, o.ref AS order_ref
           FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id LEFT JOIN orders o ON o.id = e.owner_order_id
          WHERE (e.owner_shipment_id = $1 OR e.slice_shipment_id = $1) AND e.status = 'approved' ORDER BY e.created_at`,
        [id],
      )
    ).rows;
    const snapshot = {
      version: 1,
      closedAt: c.now().toISOString(),
      shipment: { ref: sh.ref, status: sh.status, costMethod: sh.cost_method, shippingMethod: sh.shipping_method, origin: sh.origin_country, destination: sh.destination_country, departedAt: sh.departed_at, receivedAt: sh.received_at, weightKg: sh.weight_actual_kg, cbm: sh.cbm },
      totals: serializeFinance(fin),
      orders: [...perOrder.values()].map((o) => ({ orderId: o.orderId, ref: o.ref, qty: o.qty, sellUsd: s2(o.sell), costUsd: s2(o.cost), grossProfitUsd: o.cost === null ? null : s2(o.sell.minus(o.cost)) })),
      expenses,
      checklist,
    };
    const versionNo = (await tx.query<{ n: number }>('SELECT COALESCE(MAX(version_no),0)::int + 1 AS n FROM financial_closures WHERE shipment_id = $1', [id])).rows[0].n;
    const closureId = (
      await tx.query<{ id: string }>(
        'INSERT INTO financial_closures(shipment_id, version_no, closed_at, closed_by, snapshot, checklist, note) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7) RETURNING id',
        [id, versionNo, c.now(), c.actor!.id, JSON.stringify(snapshot), JSON.stringify(checklist), opts.note?.trim() || null],
      )
    ).rows[0].id;
    await tx.query("UPDATE shipments SET financial_status = 'closed', closed_at = $2, closed_by = $3, version = version + 1 WHERE id = $1", [id, c.now(), c.actor!.id]);
    await audit(c, { action: 'shipment.close', entityType: 'shipments', entityId: id, after: { versionNo, profitAfterCommissionUsd: snapshot.totals.profitAfterCommissionUsd } });
    return { financialStatus: 'closed' as const, closureId, versionNo };
  });
}

export async function reopenShipment(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'shipments.reopen');
  if (!reason || reason.trim().length < 5) throw badRequest('REASON_REQUIRED', 'سبب إعادة الفتح مطلوب (5 أحرف على الأقل)');
  return inTx({ ...ctx, reason: reason.trim() }, async (tx, c) => {
    const sh = await lockRow(tx, 'shipments', id);
    if (!scoped(c, id)) throw notFound('الشحنة');
    if (sh.financial_status !== 'closed') return { alreadyApplied: true, financialStatus: sh.financial_status as string };
    await tx.query(
      `UPDATE financial_closures SET reopened_at = $2, reopened_by = $3, reopen_reason = $4
        WHERE id = (SELECT id FROM financial_closures WHERE shipment_id = $1 AND reopened_at IS NULL ORDER BY version_no DESC LIMIT 1)`,
      [id, c.now(), c.actor!.id, reason.trim()],
    );
    await tx.query("UPDATE shipments SET financial_status = 'open', closed_at = NULL, closed_by = NULL, version = version + 1 WHERE id = $1", [id]);
    await audit(c, { action: 'shipment.reopen', entityType: 'shipments', entityId: id, reason: reason.trim() });
    return { financialStatus: 'open' as const };
  });
}

export async function getClosureSnapshot(ctx: Ctx, closureId: string) {
  assertCan(ctx, ['shipments.close', 'shipments.view_finance']);
  if (!isUuid(closureId)) throw notFound('اللقطة');
  const r = (await reader(ctx).query<any>('SELECT fc.*, s.ref AS shipment_ref, u.full_name AS closed_by_name FROM financial_closures fc JOIN shipments s ON s.id = fc.shipment_id LEFT JOIN users u ON u.id = fc.closed_by WHERE fc.id = $1', [closureId])).rows[0];
  if (!r || !scoped(ctx, r.shipment_id)) throw notFound('اللقطة');
  return r;
}

// ───────────────────────── reads ─────────────────────────
export interface ShipmentFilters extends PageInput {
  q?: string;
  status?: string;
  financialStatus?: string;
  method?: string;
  costMethod?: string;
  origin?: string;
  from?: string;
  to?: string;
  /** dashboard drill-down: 'open' = draft / confirmed / departed / arrived */
  scope?: 'open' | 'costable';
  sort?: string;
  dir?: string;
}

export async function listShipments(ctx: Ctx, f: ShipmentFilters = {}) {
  assertCan(ctx, ['shipments.view', 'shipments.manage']);
  const a = ctx.actor!;
  const pg = pageOf(f);
  const w = new Where();
  if (a.shipmentIds.length) w.add('s.id = ANY(?::uuid[])', a.shipmentIds);
  if (f.status) w.add('s.status = ?', f.status);
  if (f.scope === 'open') w.add("s.status IN ('draft','confirmed','departed','arrived')");
  if (f.scope === 'costable') w.add("s.financial_status <> 'closed' AND s.status <> 'cancelled'"); // an expense can still be recorded on it
  if (f.financialStatus) w.add('s.financial_status = ?', f.financialStatus);
  if (f.method) w.add('s.shipping_method = ?', f.method);
  if (f.costMethod) w.add('s.cost_method = ?', f.costMethod);
  if (f.origin) w.add('s.origin_country = ?', f.origin.toUpperCase());
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('s.created_at >= ?', range.lo);
  if (range.hi) w.add('s.created_at < ?', range.hi);
  if (f.q?.trim()) {
    const t = contains(f.q);
    // or by what it carries: every word is found in one of its orders (number, customer or item)
    const words = searchWords(f.q).map((x) => {
      const p = w.p(x);
      return `(o.ref ILIKE ${p} OR ${foldSql('c.full_name')} ILIKE ${p} OR ${foldSql('oi.name')} ILIKE ${p})`;
    });
    w.add(`(s.ref ILIKE ${w.p(t)} OR s.carrier ILIKE ${w.p(t)} OR EXISTS (SELECT 1 FROM shipment_packages sp JOIN packages p ON p.id = sp.package_id WHERE sp.shipment_id = s.id AND (p.code ILIKE ${w.p(t)} OR p.supplier_tracking_ref ILIKE ${w.p(t)}))
             OR EXISTS (SELECT 1 FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id
                          JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id
                         WHERE sp.shipment_id = s.id AND ${IN_SHIPMENT} AND ${words.join(' AND ') || 'TRUE'}))`);
  }
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM shipments s ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { created: 's.created_at', ref: 's.ref', status: 's.status', eta: 's.eta_expected', departed: 's.departed_at' }, 's.created_at');
  // whose goods it carries, for whoever picks a shipment from a list: the orders that match the search come first
  const hit = w.params.length + 1;
  const rows = (
    await q.query<any>(
      `SELECT s.id, s.ref, s.status, s.financial_status, s.shipping_method, s.cost_method, s.origin_country, s.destination_country, s.carrier, s.requires_customs, s.customs_status,
              s.departed_at, s.eta_expected, s.arrived_at, s.received_at, s.weight_actual_kg::text AS weight_kg, s.cbm::text AS cbm, s.version, s.created_at,
              (SELECT count(*)::int FROM shipment_packages sp WHERE sp.shipment_id = s.id AND ${IN_SHIPMENT}) AS packages,
              (SELECT count(*)::int FROM shipment_packages sp WHERE sp.shipment_id = s.id AND sp.active) AS pending_packages,
              (SELECT count(DISTINCT oi.order_id)::int FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id WHERE sp.shipment_id = s.id AND ${IN_SHIPMENT}) AS orders,
              ARRAY(SELECT x.label FROM (
                      SELECT c.full_name || ' (' || o.ref || ')' AS label, o.ref,
                             bool_or(o.ref ILIKE ANY($${hit}::text[]) OR ${foldSql('c.full_name')} ILIKE ANY($${hit}::text[]) OR ${foldSql('oi.name')} ILIKE ANY($${hit}::text[])) AS found
                        FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id
                        JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id
                       WHERE sp.shipment_id = s.id AND ${IN_SHIPMENT} GROUP BY o.id, o.ref, c.full_name) x ORDER BY x.found DESC, x.ref LIMIT 3) AS carries
         FROM shipments s ${w.sql} ORDER BY ${order}, s.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      [...w.params, searchWords(f.q ?? '')],
    )
  ).rows;
  const showFin = can(a, 'shipments.view_finance');
  const fin = showFin ? await loadShipmentFinance(q, rows.map((r) => r.id)) : null;
  const items = rows.map((r) => ({
    ...r,
    statusLabel: SHIPMENT_STATUS_AR[r.status as ShipmentStatus],
    financialLabel: FINANCIAL_STATUS_AR[r.financial_status],
    finance: fin?.get(r.id) ? serializeFinance(fin.get(r.id)!) : undefined,
  }));
  return paged(items, total, pg);
}

export async function getShipment(ctx: Ctx, id: string) {
  assertCan(ctx, ['shipments.view', 'shipments.manage']);
  if (!isUuid(id)) throw notFound('الشحنة');
  const a = ctx.actor!;
  const q = reader(ctx);
  const s = (await q.query<any>('SELECT s.*, ow.name AS origin_warehouse_name, dw.name AS destination_warehouse_name FROM shipments s LEFT JOIN warehouses ow ON ow.id = s.origin_warehouse_id LEFT JOIN warehouses dw ON dw.id = s.destination_warehouse_id WHERE s.id = $1', [id])).rows[0];
  if (!s || !scoped(ctx, id)) throw notFound('الشحنة');
  const packages = (
    await q.query<any>(
      `SELECT sp.id AS link_id, sp.active, sp.receipt_status, sp.receipt_note, sp.end_reason, sp.added_at, p.id, p.code, p.status, p.shipping_method, p.supplier_tracking_ref, p.is_damaged,
              p.weight_kg::text, p.volumetric_kg::text, p.cbm::text,
              (SELECT COALESCE(SUM(pi.qty),0)::int FROM package_items pi WHERE pi.package_id = p.id) AS units,
              (SELECT COALESCE(SUM(pi.qty_missing),0)::int FROM package_items pi WHERE pi.package_id = p.id) AS missing_units,
              (SELECT string_agg(DISTINCT o.ref, ', ') FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id WHERE pi.package_id = p.id) AS order_refs
         FROM shipment_packages sp JOIN packages p ON p.id = sp.package_id WHERE sp.shipment_id = $1 AND ${IN_SHIPMENT} ORDER BY sp.added_at, p.code`,
      [id],
    )
  ).rows;
  const orders = (
    await q.query<any>(
      `SELECT o.id, o.ref, o.derived_status, c.full_name AS customer_name, SUM(pi.qty - pi.qty_lost)::int AS units
         FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id
         JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id
        WHERE sp.shipment_id = $1 AND ${IN_SHIPMENT} GROUP BY o.id, o.ref, o.derived_status, c.full_name ORDER BY o.ref`,
      [id],
    )
  ).rows;
  const closures = (
    await q.query<any>(
      `SELECT fc.id, fc.version_no, fc.closed_at, fc.note, fc.reopened_at, fc.reopen_reason, u.full_name AS closed_by_name, ru.full_name AS reopened_by_name
         FROM financial_closures fc LEFT JOIN users u ON u.id = fc.closed_by LEFT JOIN users ru ON ru.id = fc.reopened_by WHERE fc.shipment_id = $1 ORDER BY fc.version_no DESC`,
      [id],
    )
  ).rows;
  let finance: any;
  let expenses: any[] | undefined;
  if (can(a, 'shipments.view_finance')) {
    const f = (await loadShipmentFinance(q, [id])).get(id)!;
    const refs = new Map(orders.map((o) => [o.id, o.ref]));
    const per = new Map<string, { orderId: string; ref: string; qty: number; sellUsd: Dec; costUsd: Dec | null }>();
    for (const sl of f.slices) {
      const e = per.get(sl.orderId) ?? { orderId: sl.orderId, ref: refs.get(sl.orderId) ?? '', qty: 0, sellUsd: D(0), costUsd: D(0) as Dec | null };
      e.qty += sl.qty;
      e.sellUsd = e.sellUsd.plus(sl.sellUsd);
      e.costUsd = e.costUsd === null || sl.costUsd === null ? null : e.costUsd.plus(sl.costUsd);
      per.set(sl.orderId, e);
    }
    finance = {
      ...serializeFinance(f),
      perOrder: [...per.values()].map((o) => ({ orderId: o.orderId, ref: o.ref, qty: o.qty, sellUsd: s2(o.sellUsd), costUsd: s2(o.costUsd), grossProfitUsd: o.costUsd === null ? null : s2(o.sellUsd.minus(o.costUsd)) })),
      checklist: await buildChecklist(q, s, f),
    };
    // After a financial close, later corrections are appended as adjustment entries. The approved copy is never rewritten;
    // the page shows how far the live figures have moved away from it.
    if (s.financial_status === 'closed') {
      const last = closures.find((cl) => !cl.reopened_at);
      if (last) {
        const snap = (await q.query<{ snapshot: any }>('SELECT snapshot FROM financial_closures WHERE id = $1', [last.id])).rows[0]?.snapshot;
        const adj = (
          await q.query<{ n: number; usd: string }>(
            `SELECT count(*)::int AS n, COALESCE(SUM(usd_amount), 0)::text AS usd FROM expenses
              WHERE (owner_shipment_id = $1 OR slice_shipment_id = $1) AND kind = 'adjustment' AND status = 'approved' AND created_at > $2`,
            [id, last.closed_at],
          )
        ).rows[0];
        finance.postClose = {
          closedAt: last.closed_at,
          adjustmentsCount: adj.n,
          adjustmentsUsd: s2(D(adj.usd)),
          snapshotProfitBeforeCommissionUsd: snap?.totals?.profitBeforeCommissionUsd ?? null,
          liveProfitBeforeCommissionUsd: finance.profitBeforeCommissionUsd,
          drifted: snap?.totals?.profitBeforeCommissionUsd != null && snap.totals.profitBeforeCommissionUsd !== finance.profitBeforeCommissionUsd,
        };
      }
    }
  }
  if (can(a, 'shipments.view_finance') || can(a, 'expenses.view') || can(a, 'shipments.expenses')) {
    expenses = (
      await q.query<any>(
        `SELECT e.id, e.kind, e.owner_type, e.amount::text, e.currency, e.usd_amount::text AS usd_amount, e.status, e.description, e.expense_date, ec.name_ar AS category, o.ref AS order_ref
           FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id LEFT JOIN orders o ON o.id = e.owner_order_id
          WHERE e.owner_shipment_id = $1 OR e.slice_shipment_id = $1 ORDER BY e.expense_date, e.created_at`,
        [id],
      )
    ).rows;
  }
  const act = {
    edit: can(a, 'shipments.manage') && !['cancelled', 'received'].includes(s.status) && s.financial_status !== 'closed',
    managePackages: can(a, 'shipments.manage') && ['draft', 'confirmed'].includes(s.status),
    confirm: can(a, 'shipments.manage') && s.status === 'draft',
    depart: can(a, 'shipments.manage') && ['draft', 'confirmed'].includes(s.status),
    customs: can(a, 'shipments.manage') && ['departed', 'arrived'].includes(s.status),
    arrive: can(a, 'shipments.manage') && s.status === 'departed',
    receive: (can(a, 'shipments.manage') || can(a, 'warehouse.receive')) && ['departed', 'arrived'].includes(s.status),
    cancel: can(a, 'shipments.manage') && ['draft', 'confirmed'].includes(s.status),
    requestClosure: can(a, 'shipments.manage') && ['arrived', 'received'].includes(s.status) && s.financial_status === 'open',
    close: can(a, 'shipments.close') && s.financial_status !== 'closed' && !['draft', 'cancelled'].includes(s.status),
    reopen: can(a, 'shipments.reopen') && s.financial_status === 'closed',
    addExpense: (can(a, 'shipments.expenses') || can(a, 'expenses.record')) && s.financial_status !== 'closed' && s.status !== 'cancelled',
  };
  return {
    shipment: { ...s, statusLabel: SHIPMENT_STATUS_AR[s.status as ShipmentStatus], financialLabel: FINANCIAL_STATUS_AR[s.financial_status], costMethodLabel: COST_METHOD_AR[s.cost_method as CostMethodKey] },
    packages,
    orders,
    closures,
    finance,
    expenses,
    actions: act,
  };
}

/** Shipments that still accept packages (for the "add to shipment" picker). */
export async function listOpenShipments(ctx: Ctx, origin?: string) {
  assertCan(ctx, ['shipments.manage']);
  const w = new Where();
  w.add("s.status IN ('draft','confirmed')");
  if (origin) w.add('s.origin_country = ?', origin.toUpperCase());
  if (ctx.actor!.shipmentIds.length) w.add('s.id = ANY(?::uuid[])', ctx.actor!.shipmentIds);
  return (await reader(ctx).query(`SELECT s.id, s.ref, s.origin_country, s.shipping_method, s.status, s.cost_method FROM shipments s ${w.sql} ORDER BY s.created_at DESC LIMIT 100`, w.params)).rows;
}

export { forbidden };
