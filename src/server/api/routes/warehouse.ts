import { z } from 'zod';
import { renderLabelsPdf } from '../../labels';
import {
  cancelPackage, confirmLoss, expectedReceipts, findPackage, getPackage, inventoryMovements, listPackages, listWarehouses, markFound, matchPackage, PACKAGE_STATUS_AR,
  receivePackage, saveWarehouse, transitionPackages, updatePackage, warehouseSummary, type PackageStatus,
} from '../../logistics/packages';
import { addItemPhotos, listItemPhotos, removeItemPhoto, setItemPhotoVisibility } from '../../logistics/item-photos';
import { expectedItems, listStock, packCarton, receiveItems, unpackCarton, voidStock } from '../../logistics/receipts';
import { Binary, route, type AnyRoute } from '../core';
import { body, country, day, id, idempotencyKey, money, note, pageQuery, qBool, query, reason, shippingMethod, str, version } from '../schema';

const statusEnum = z.enum(Object.keys(PACKAGE_STATUS_AR) as [PackageStatus, ...PackageStatus[]]);
const measures = {
  weightKg: money.nullable().optional(), lengthCm: money.nullable().optional(), widthCm: money.nullable().optional(), heightCm: money.nullable().optional(),
};
const warehouseFields = {
  code: z.string().regex(/^[A-Z0-9-]{2,12}$/, 'رمز المستودع: أحرف كبيرة وأرقام و - (2–12)'),
  name: str(120).min(2),
  country,
  city: str(80).nullable().optional(),
  address: str(300).nullable().optional(),
  kind: z.enum(['origin', 'transit', 'destination']),
  isActive: z.boolean().optional(),
};

export const warehouseRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/warehouses', tag: 'warehouse', summary: 'المستودعات', auth: 'staff',
    input: query({ includeInactive: qBool.optional() }), handler: async ({ ctx, input }) => listWarehouses(ctx, input.includeInactive),
  }),
  route({
    method: 'GET', path: '/warehouses/summary', tag: 'warehouse', summary: 'موجودات كل مستودع الآن (عدد الطرود والقطع والمطابقة والتالف) — بلا تكاليف ولا بيانات عملاء', auth: 'staff',
    perm: ['warehouse.view', 'warehouse.view_all', 'warehouse.manage', 'shipments.view', 'warehouse.scan', 'warehouse.receive'],
    input: query({ includeInactive: qBool.optional() }), handler: async ({ ctx, input }) => warehouseSummary(ctx, input.includeInactive),
  }),
  route({
    method: 'GET', path: '/inventory/movements', tag: 'warehouse', summary: 'سجل حركة المخزون: من نقل أي طرد ومن أين إلى أين ومتى', auth: 'staff', perm: ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan'],
    input: query({
      warehouseId: id.optional(), packageId: id.optional(), type: z.enum(['receive', 'transfer', 'dispatch', 'arrive', 'handover', 'deliver', 'return', 'adjust']).optional(),
      from: day.optional(), to: day.optional(), q: str(100).optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => inventoryMovements(ctx, input),
  }),
  route({
    method: 'POST', path: '/warehouses', tag: 'warehouse', summary: 'إضافة مستودع', auth: 'staff', perm: ['warehouse.manage'], success: 201,
    input: body(warehouseFields), handler: async ({ ctx, input }) => saveWarehouse(ctx, input),
  }),
  route({
    method: 'PUT', path: '/warehouses/:id', tag: 'warehouse', summary: 'تعديل مستودع', auth: 'staff', perm: ['warehouse.manage'],
    input: body({ id, ...warehouseFields }), handler: async ({ ctx, input }) => saveWarehouse(ctx, input),
  }),

  route({
    method: 'GET', path: '/packages', tag: 'warehouse', summary: 'الطرود (فلاتر المستودع/الحالة/الشحنة/بانتظار الربط)', auth: 'staff', perm: ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan'],
    input: query({
      q: str(100).optional(), status: statusEnum.optional(), warehouseId: id.optional(), shipmentId: id.optional(), orderId: id.optional(),
      needsMatching: qBool.optional(), unassigned: qBool.optional(), held: qBool.optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listPackages(ctx, input),
  }),
  route({
    method: 'GET', path: '/packages/expected', tag: 'warehouse', summary: 'المشتريات المنتظر وصولها لمستودع المنشأ (بنود متبقية فقط — بلا تكاليف ولا بيانات عملاء)', auth: 'staff', perm: ['warehouse.receive', 'warehouse.view_all'],
    input: query({ q: str(100).optional(), warehouseId: id.optional() }), handler: async ({ ctx, input }) => expectedReceipts(ctx, input),
  }),
  route({
    method: 'GET', path: '/packages/find', tag: 'warehouse', summary: 'بحث/مسح: يجد طرداً برمزه المطبوع أو رقم تتبع المورد', auth: 'staff', perm: ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan'],
    input: query({ code: str(80).min(1) }), handler: async ({ ctx, input }) => findPackage(ctx, input.code),
  }),
  route({
    method: 'POST', path: '/packages/receive', tag: 'warehouse', summary: 'استلام طرد في مستودع المصدر (يولّد رمز الطرد؛ التكرار محمي بمفتاح)', auth: 'staff', perm: ['warehouse.receive'], success: 201, idempotent: true,
    input: body({
      warehouseId: id, supplierTrackingRef: str(120).nullable().optional(), purchaseId: id.nullable().optional(),
      items: z.array(z.strictObject({ orderItemId: id, qty: z.number().int().min(1) })).max(200).optional(), ...measures,
      isDamaged: z.boolean().optional(), damageNotes: str(1000).nullable().optional(), notes: note.nullable().optional(),
      photoAttachmentId: id.nullable().optional(), shippingMethod: shippingMethod.optional(), originCountry: country.nullable().optional(),
      allowDuplicate: z.boolean().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => receivePackage(ctx, input),
  }),
  route({
    method: 'POST', path: '/packages/transition', tag: 'warehouse', summary: 'تحريك طرود إلى حالة تالية (مسح جماعي) مع سجل حركة المخزون', auth: 'staff', perm: ['warehouse.move', 'warehouse.scan', 'shipments.manage'], idempotent: true,
    input: body({
      ids: z.array(id).min(1).max(500), to: statusEnum, note: str(500).nullable().optional(), toWarehouseId: id.nullable().optional(),
      idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => transitionPackages(ctx, input.ids, input.to, { note: input.note, toWarehouseId: input.toWarehouseId, idempotencyKey: input.idempotencyKey }),
  }),
  route({
    method: 'POST', path: '/packages/labels', tag: 'warehouse', summary: 'ملصقات PDF بباركود حقيقي (Code 128 + QR) لعدة طرود', auth: 'staff', perm: ['packages.label'], binary: true,
    input: body({ ids: z.array(id).min(1).max(200), includeCustomer: z.boolean().optional(), reason: str(500).nullable().optional() }),
    handler: async ({ ctx, input }) => {
      const r = await renderLabelsPdf(ctx, input.ids, { includeCustomer: input.includeCustomer, reason: input.reason });
      return new Binary(r.buffer, r.contentType, r.filename, 'inline', { 'x-label-count': String(r.count) });
    },
  }),
  route({
    method: 'GET', path: '/packages/:id', tag: 'warehouse', summary: 'تفاصيل الطرد: المحتويات، الحركات، حامل الطرد الحالي', auth: 'staff', perm: ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan'],
    input: query({ id }), handler: async ({ ctx, input }) => getPackage(ctx, input.id),
  }),
  route({
    method: 'GET', path: '/packages/:id/label', tag: 'warehouse', summary: 'ملصق PDF لطرد واحد (بدون بيانات العميل)', auth: 'staff', perm: ['packages.label'], binary: true,
    input: query({ id }),
    handler: async ({ ctx, input }) => {
      const r = await renderLabelsPdf(ctx, [input.id]);
      return new Binary(r.buffer, r.contentType, r.filename, 'inline', { 'x-label-count': String(r.count) });
    },
  }),
  route({
    method: 'PATCH', path: '/packages/:id', tag: 'warehouse', summary: 'تعديل قياسات الطرد/ملاحظاته (تُحسب الأبعاد الحجمية تلقائياً)', auth: 'staff', perm: ['warehouse.receive', 'warehouse.move'],
    input: body({
      id, expectedVersion: version.optional(), ...measures, notes: note.nullable().optional(), shippingMethod: shippingMethod.optional(),
      isDamaged: z.boolean().optional(), damageNotes: str(1000).nullable().optional(), photoAttachmentId: id.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => { const { id: pid, expectedVersion, ...patch } = input; return updatePackage(ctx, pid, patch, expectedVersion); },
  }),
  route({
    method: 'POST', path: '/packages/:id/match', tag: 'warehouse', summary: 'ربط طرد مستلم بلا بيانات (بحاجة لمطابقة) ببنود الطلبات', auth: 'staff', perm: ['warehouse.receive'],
    input: body({ id, items: z.array(z.strictObject({ orderItemId: id, qty: z.number().int().min(1) })).min(1).max(200), purchaseId: id.nullable().optional() }),
    handler: async ({ ctx, input }) => matchPackage(ctx, input.id, input.items, input.purchaseId),
  }),
  route({
    method: 'POST', path: '/packages/:id/cancel', tag: 'warehouse', summary: 'إلغاء طرد لم يغادر (إدخال خاطئ)', auth: 'staff', perm: ['warehouse.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => cancelPackage(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/package-items/:id/confirm-loss', tag: 'warehouse', summary: 'تأكيد فقدان كمية من بند طرد (يُسجَّل خسارة موثّقة)', auth: 'staff', perm: ['warehouse.manage', 'exceptions.manage'],
    input: body({ id, qty: z.number().int().min(1), reason, lossUsd: money.optional() }),
    handler: async ({ ctx, input }) => confirmLoss(ctx, input.id, input.qty, input.reason, { lossUsd: input.lossUsd }),
  }),
  route({
    method: 'POST', path: '/package-items/:id/mark-found', tag: 'warehouse', summary: 'العثور على كمية كانت مفقودة', auth: 'staff', perm: ['warehouse.move', 'warehouse.manage', 'exceptions.manage'],
    input: body({ id, qty: z.number().int().min(1), note: note.nullable().optional() }), handler: async ({ ctx, input }) => markFound(ctx, input.id, input.qty, input.note),
  }),

  // ── receive order items, then pack them into cartons ──
  route({
    method: 'GET', path: '/receiving/expected', tag: 'warehouse', summary: 'بنود الطلبات المنتظر وصولها (بلا تكاليف ولا بيانات عملاء) — بحث برقم الطلب أو تتبع المورد أو اسم المنتج', auth: 'staff',
    perm: ['warehouse.receive', 'warehouse.view_all'],
    input: query({ q: str(100).optional(), warehouseId: id.optional() }), handler: async ({ ctx, input }) => expectedItems(ctx, input),
  }),
  route({
    method: 'POST', path: '/receiving/receive', tag: 'warehouse', summary: 'استلام بنود طلبات في المستودع (قبل تعبئتها في كرتونة)', auth: 'staff', perm: ['warehouse.receive'], success: 201, idempotent: true,
    input: body({
      warehouseId: id, items: z.array(z.strictObject({ orderItemId: id, qty: z.number().int().min(1), photoIds: z.array(id).max(10).nullable().optional() })).min(1).max(200),
      supplierTrackingRef: str(120).nullable().optional(), isDamaged: z.boolean().optional(), damageNotes: str(1000).nullable().optional(), notes: note.nullable().optional(),
      photoAttachmentId: id.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => receiveItems(ctx, input),
  }),
  // ── photos of received items (shown to the customer on the tracking page) ──
  route({
    method: 'GET', path: '/order-items/:id/photos', tag: 'warehouse', summary: 'صور بند طلب (الملتقطة عند الاستلام في مستودع المنشأ)', auth: 'staff',
    perm: ['orders.view_all', 'orders.view_assigned', 'warehouse.view', 'warehouse.view_all', 'warehouse.receive', 'warehouse.move', 'warehouse.manage'],
    input: query({ id }), handler: async ({ ctx, input }) => listItemPhotos(ctx, { orderItemId: input.id }),
  }),
  route({
    method: 'GET', path: '/orders/:id/item-photos', tag: 'warehouse', summary: 'صور بضاعة الطلب لكل البنود التي يراها المستخدم', auth: 'staff',
    perm: ['orders.view_all', 'orders.view_assigned', 'warehouse.view', 'warehouse.view_all', 'warehouse.receive', 'warehouse.move', 'warehouse.manage'],
    input: query({ id }), handler: async ({ ctx, input }) => listItemPhotos(ctx, { orderId: input.id }),
  }),
  route({
    method: 'POST', path: '/order-items/:id/photos', tag: 'warehouse', summary: 'إضافة صور لبند مستلم (تظهر للعميل في التتبع)', auth: 'staff', perm: ['warehouse.receive', 'warehouse.manage'], success: 201,
    input: body({ id, attachmentIds: z.array(id).min(1).max(10) }), handler: async ({ ctx, input }) => addItemPhotos(ctx, input.id, input),
  }),
  route({
    method: 'PATCH', path: '/item-photos/:id', tag: 'warehouse', summary: 'إظهار صورة للعميل أو إخفاؤها عنه', auth: 'staff', perm: ['warehouse.receive', 'warehouse.manage'],
    input: body({ id, customerVisible: z.boolean() }), handler: async ({ ctx, input }) => setItemPhotoVisibility(ctx, input.id, input.customerVisible),
  }),
  route({
    method: 'DELETE', path: '/item-photos/:id', tag: 'warehouse', summary: 'حذف صورة بند (تختفي عن الموظفين والعميل)', auth: 'staff', perm: ['warehouse.receive', 'warehouse.manage'],
    input: body({ id }), handler: async ({ ctx, input }) => removeItemPhoto(ctx, input.id),
  }),
  route({
    method: 'GET', path: '/receiving/stock', tag: 'warehouse', summary: 'البضاعة المستلمة بانتظار التعبئة في كرتونة', auth: 'staff', perm: ['warehouse.receive', 'warehouse.move', 'warehouse.view', 'warehouse.view_all'],
    input: query({ warehouseId: id.optional(), q: str(100).optional(), orderId: id.optional() }), handler: async ({ ctx, input }) => listStock(ctx, input),
  }),
  route({
    method: 'POST', path: '/receiving/pack', tag: 'warehouse', summary: 'تعبئة كرتونة من البضاعة المستلمة (من طلب واحد أو عدة طلبات)', auth: 'staff', perm: ['warehouse.receive', 'warehouse.move'], success: 201, idempotent: true,
    input: body({
      warehouseId: id, items: z.array(z.strictObject({ orderItemId: id, qty: z.number().int().min(1) })).min(1).max(500), ...measures,
      notes: note.nullable().optional(), photoAttachmentId: id.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => packCarton(ctx, input),
  }),
  route({
    method: 'POST', path: '/receiving/void', tag: 'warehouse', summary: 'إلغاء استلام كمية سُجّلت بالخطأ (غير المعبّأ فقط؛ تعود «بانتظار الوصول»)', auth: 'staff', perm: ['warehouse.manage'],
    input: body({ orderItemId: id, warehouseId: id, qty: z.number().int().min(1), reason }), handler: async ({ ctx, input }) => voidStock(ctx, input),
  }),
  route({
    method: 'POST', path: '/packages/:id/unpack', tag: 'warehouse', summary: 'فك كرتونة لم تغادر: تعود محتوياتها إلى «بانتظار التعبئة»', auth: 'staff', perm: ['warehouse.receive', 'warehouse.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => unpackCarton(ctx, input.id, input.reason),
  }),
];
