import { z } from 'zod';
import {
  addPackages, arriveShipment, bulkShipmentAction, cancelShipment, closeShipment, confirmShipment, createShipment, departShipment,
  getClosureSnapshot, getCloseChecklist, getShipment, listOpenShipments, listShipments, receiveShipment, removePackages, reopenShipment,
  requestClosure, setCustoms, updateShipment,
} from '../../logistics/shipments';
import {
  cancelDelivery, createDelivery, getDelivery, listCouriers, listDeliverable, listDeliveries, markOut, previewDelivery, reassignCourier,
  recordOutcome, rescheduleDelivery, setDeliveryCommission,
} from '../../logistics/deliveries';
import { route, type AnyRoute } from '../core';
import { body, country, day, id, idempotencyKey, idList, instant, money, note, pageQuery, qBool, query, reason, shippingMethod, str, version, currency } from '../schema';

const costMethod = z.enum(['grouped', 'individual', 'mixed']);
const shipFields = {
  carrier: str(120).nullable().optional(),
  notes: note.nullable().optional(),
  etaExpected: instant.nullable().optional(),
  shippingMethod: shippingMethod.optional(),
  costMethod: costMethod.optional(),
  requiresCustoms: z.boolean().optional(),
  revenueLeg: z.boolean().optional(),
  originWarehouseId: id.nullable().optional(),
  destinationWarehouseId: id.nullable().optional(),
};

export const shipmentRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/shipments', tag: 'shipments', summary: 'الشحنات (فلاتر الحالة/المالية/طريقة التكلفة/المنشأ/التاريخ)', auth: 'staff', perm: ['shipments.view', 'shipments.manage'],
    input: query({
      q: str(100).optional(), status: str(40).optional(), financialStatus: str(40).optional(), method: shippingMethod.optional(),
      costMethod: costMethod.optional(), origin: country.optional(), from: day.optional(), to: day.optional(), scope: z.enum(['open', 'costable']).optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listShipments(ctx, input),
  }),
  route({
    method: 'GET', path: '/shipments/open', tag: 'shipments', summary: 'الشحنات المفتوحة (مسودة/مؤكدة) لإضافة طرود إليها', auth: 'staff', perm: ['shipments.manage'],
    input: query({ origin: country.optional() }), handler: async ({ ctx, input }) => listOpenShipments(ctx, input.origin),
  }),
  route({
    method: 'POST', path: '/shipments', tag: 'shipments', summary: 'إنشاء شحنة (مجمّعة أو فردية) مع طرودها', auth: 'staff', perm: ['shipments.manage'], success: 201,
    input: body({ ...shipFields, originCountry: country, destinationCountry: country.optional(), shippingMethod, packageIds: z.array(id).max(500).optional() }),
    handler: async ({ ctx, input }) => createShipment(ctx, input),
  }),
  route({
    method: 'POST', path: '/shipments/bulk', tag: 'shipments', summary: 'إجراء جماعي على عدة شحنات (تأكيد/مغادرة/وصول/استلام/جمارك/طلب إغلاق)', auth: 'staff', perm: ['shipments.manage', 'warehouse.receive'],
    input: body({
      ids: idList, action: z.enum(['confirm', 'depart', 'arrive', 'receive', 'customs_pending', 'customs_cleared', 'request_closure']),
      at: instant.nullable().optional(), etaExpected: instant.nullable().optional(), warehouseId: id.nullable().optional(), note: str(500).nullable().optional(),
    }),
    handler: async ({ ctx, input }) => bulkShipmentAction(ctx, input),
  }),
  route({
    method: 'GET', path: '/shipments/:id', tag: 'shipments', summary: 'تفاصيل الشحنة: الطرود، المصاريف، التكاليف، قائمة الإغلاق (حسب الصلاحية)', auth: 'staff', perm: ['shipments.view', 'shipments.manage'],
    input: query({ id }), handler: async ({ ctx, input }) => getShipment(ctx, input.id),
  }),
  route({
    method: 'PATCH', path: '/shipments/:id', tag: 'shipments', summary: 'تعديل بيانات الشحنة (طريقة التكلفة تُقفل بعد أول مصروف)', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, expectedVersion: version.nullable().optional(), ...shipFields } as any),
    handler: async ({ ctx, input }) => { const { id: sid, expectedVersion, ...patch } = input as any; return updateShipment(ctx, sid, patch, expectedVersion); },
  }),
  route({
    method: 'POST', path: '/shipments/:id/packages', tag: 'shipments', summary: 'إضافة طرود إلى الشحنة', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, packageIds: idList, force: z.boolean().optional(), expectedVersion: version.nullable().optional() }),
    handler: async ({ ctx, input }) => addPackages(ctx, input.id, input.packageIds, { force: input.force, expectedVersion: input.expectedVersion }),
  }),
  route({
    method: 'POST', path: '/shipments/:id/packages/remove', tag: 'shipments', summary: 'إزالة طرود من الشحنة', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, packageIds: idList, reason: str(500).nullable().optional() }),
    handler: async ({ ctx, input }) => removePackages(ctx, input.id, input.packageIds, input.reason),
  }),
  route({
    method: 'POST', path: '/shipments/:id/confirm', tag: 'shipments', summary: 'تأكيد الشحنة', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, expectedVersion: version.nullable().optional() }), handler: async ({ ctx, input }) => confirmShipment(ctx, input.id, { expectedVersion: input.expectedVersion }),
  }),
  route({
    method: 'POST', path: '/shipments/:id/depart', tag: 'shipments', summary: 'مغادرة الشحنة (تتحرك طرودها إلى الشحن الدولي)', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, departedAt: instant.nullable().optional(), etaExpected: instant.nullable().optional(), note: str(500).nullable().optional(), expectedVersion: version.nullable().optional() }),
    handler: async ({ ctx, input }) => departShipment(ctx, input.id, { departedAt: input.departedAt, etaExpected: input.etaExpected, note: input.note, expectedVersion: input.expectedVersion }),
  }),
  route({
    method: 'POST', path: '/shipments/:id/customs', tag: 'shipments', summary: 'حالة الجمارك: pending أو cleared', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, to: z.enum(['pending', 'cleared']), note: str(500).nullable().optional() }), handler: async ({ ctx, input }) => setCustoms(ctx, input.id, input.to, input.note),
  }),
  route({
    method: 'POST', path: '/shipments/:id/arrive', tag: 'shipments', summary: 'وصول الشحنة إلى بلد الوجهة', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, arrivedAt: instant.nullable().optional() }), handler: async ({ ctx, input }) => arriveShipment(ctx, input.id, { arrivedAt: input.arrivedAt }),
  }),
  route({
    method: 'POST', path: '/shipments/:id/receive', tag: 'shipments', summary: 'استلام الشحنة في مستودع الوجهة (كامل أو جزئي مع تسجيل النواقص)', auth: 'staff', perm: ['shipments.manage', 'warehouse.receive'],
    input: body({
      id, warehouseId: id.nullable().optional(), receiveAll: z.boolean().optional(), note: str(500).nullable().optional(),
      receipts: z.array(z.strictObject({
        packageId: id, status: z.enum(['received', 'partial', 'missing']), note: str(500).nullable().optional(),
        missing: z.array(z.strictObject({ packageItemId: id, qty: z.number().int().min(1) })).max(200).optional(),
      })).max(500).optional(),
    }),
    handler: async ({ ctx, input }) => { const { id: sid, ...rest } = input; return receiveShipment(ctx, sid, rest); },
  }),
  route({
    method: 'POST', path: '/shipments/:id/cancel', tag: 'shipments', summary: 'إلغاء الشحنة (قبل المغادرة) بسبب', auth: 'staff', perm: ['shipments.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => cancelShipment(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/shipments/:id/request-closure', tag: 'shipments', summary: 'طلب الإغلاق المالي (أو سحب الطلب) — الإغلاق نفسه للإدارة فقط', auth: 'staff', perm: ['shipments.manage', 'shipments.expenses', 'shipments.close'],
    input: body({ id, undo: z.boolean().optional() }), handler: async ({ ctx, input }) => requestClosure(ctx, input.id, !!input.undo),
  }),
  route({
    method: 'GET', path: '/shipments/:id/close-checklist', tag: 'shipments', summary: 'قائمة فحص الإغلاق المالي (مانعة/تحذيرية)', auth: 'staff', perm: ['shipments.close', 'shipments.view_finance'],
    input: query({ id }), handler: async ({ ctx, input }) => getCloseChecklist(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/shipments/:id/close', tag: 'shipments', summary: 'الإغلاق المالي (يحفظ لقطة نهائية ويقفل السجلات)', auth: 'staff', perm: ['shipments.close'],
    input: body({ id, note: str(1000).nullable().optional(), acknowledgeWarnings: z.boolean().optional() }),
    handler: async ({ ctx, input }) => closeShipment(ctx, input.id, { note: input.note, acknowledgeWarnings: input.acknowledgeWarnings }),
  }),
  route({
    method: 'POST', path: '/shipments/:id/reopen', tag: 'shipments', summary: 'إعادة فتح شحنة مغلقة ماليًا (صلاحية خاصة + سبب + تدقيق)', auth: 'staff', perm: ['shipments.reopen'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => reopenShipment(ctx, input.id, input.reason),
  }),
  route({
    method: 'GET', path: '/financial-closures/:id', tag: 'shipments', summary: 'اللقطة المالية المحفوظة عند الإغلاق', auth: 'staff', perm: ['shipments.close', 'shipments.view_finance'],
    input: query({ id }), handler: async ({ ctx, input }) => getClosureSnapshot(ctx, input.id),
  }),
];

// ───────────────────────── deliveries ─────────────────────────
const deliveryItems = z.array(z.strictObject({ packageId: id, orderItemId: id, qty: z.number().int().min(1) })).min(1).max(200);

export const deliveryRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/deliveries', tag: 'deliveries', summary: 'التوصيلات (المندوب يرى توصيلاته فقط)', auth: 'staff', perm: ['deliveries.view_all', 'deliveries.assign', 'deliveries.view_own'],
    input: query({
      q: str(100).optional(), status: str(40).optional(), courierId: id.optional(), customerId: id.optional(), orderId: id.optional(), activeOnly: qBool.optional(),
      from: day.optional(), to: day.optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listDeliveries(ctx, input),
  }),
  route({
    method: 'GET', path: '/deliveries/deliverable', tag: 'deliveries', summary: 'الطرود الجاهزة للتسليم في مستودعات الوجهة', auth: 'staff', perm: ['deliveries.assign'],
    input: query({ q: str(100).optional(), warehouseId: id.optional() }), handler: async ({ ctx, input }) => listDeliverable(ctx, input),
  }),
  route({
    method: 'GET', path: '/couriers', tag: 'deliveries', summary: 'المندوبون', auth: 'staff', perm: ['deliveries.assign', 'deliveries.view_all'],
    handler: async ({ ctx }) => listCouriers(ctx),
  }),
  route({
    method: 'POST', path: '/deliveries/preview', tag: 'deliveries', summary: 'معاينة المبلغ المستحق عند التسليم قبل إسناد التوصيلة', auth: 'staff', perm: ['deliveries.assign'],
    input: body({ items: deliveryItems }), handler: async ({ ctx, input }) => previewDelivery(ctx, input.items),
  }),
  route({
    method: 'POST', path: '/deliveries', tag: 'deliveries', summary: 'إسناد توصيلة إلى مندوب', auth: 'staff', perm: ['deliveries.assign'], success: 201, idempotent: true,
    input: body({
      courierId: id, items: deliveryItems, kind: z.enum(['individual', 'wholesale']).optional(), amountDue: money.nullable().optional(), amountCurrency: currency.nullable().optional(),
      scheduledFor: instant.nullable().optional(), governorate: str(60).nullable().optional(), address: str(500).nullable().optional(),
      contactPhone: str(30).nullable().optional(), notes: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => createDelivery(ctx, input),
  }),
  route({
    method: 'GET', path: '/deliveries/:id', tag: 'deliveries', summary: 'تفاصيل التوصيلة والمحاولات والتحصيلات', auth: 'staff', perm: ['deliveries.view_all', 'deliveries.assign', 'deliveries.view_own'],
    input: query({ id }), handler: async ({ ctx, input }) => getDelivery(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/deliveries/:id/out', tag: 'deliveries', summary: 'خروج المندوب بالطرود للتوصيل', auth: 'staff', perm: ['deliveries.update_own', 'deliveries.assign'],
    input: body({ id }), handler: async ({ ctx, input }) => markOut(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/deliveries/:id/outcome', tag: 'deliveries', summary: 'تسجيل نتيجة التوصيل: تسليم كامل/جزئي/فشل/مرتجع + التحصيل النقدي (يبقى معلّقاً حتى التسوية)', auth: 'staff', perm: ['deliveries.update_own', 'deliveries.assign'], idempotent: true,
    input: body({
      id, allDelivered: z.boolean().optional(),
      items: z.array(z.strictObject({ deliveryItemId: id, delivered: z.number().int().min(0).optional(), returned: z.number().int().min(0).optional(), reason: str(500).nullable().optional() })).max(200).optional(),
      collections: z.array(z.strictObject({ orderId: id, amount: money, currency, method: str(40).optional(), note: str(500).nullable().optional() })).max(50).optional(),
      reason: str(500).nullable().optional(), nextAttemptAt: instant.nullable().optional(), notes: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => { const { id: did, ...rest } = input; return recordOutcome(ctx, did, rest); },
  }),
  route({
    method: 'POST', path: '/deliveries/:id/reschedule', tag: 'deliveries', summary: 'إعادة جدولة توصيلة فاشلة/جزئية', auth: 'staff', perm: ['deliveries.assign'],
    input: body({ id, scheduledFor: instant.nullable().optional(), courierId: id.nullable().optional(), note: str(500).nullable().optional() }),
    handler: async ({ ctx, input }) => { const { id: did, ...rest } = input; return rescheduleDelivery(ctx, did, rest); },
  }),
  route({
    method: 'POST', path: '/deliveries/:id/reassign', tag: 'deliveries', summary: 'تغيير المندوب', auth: 'staff', perm: ['deliveries.assign'],
    input: body({ id, courierId: id }), handler: async ({ ctx, input }) => reassignCourier(ctx, input.id, input.courierId),
  }),
  route({
    method: 'POST', path: '/deliveries/:id/cancel', tag: 'deliveries', summary: 'إلغاء توصيلة بسبب', auth: 'staff', perm: ['deliveries.assign'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => cancelDelivery(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/deliveries/:id/commission', tag: 'deliveries', summary: 'تحديد عمولة التوصيل (للجملة: بالسقف المسموح)', auth: 'staff', perm: ['deliveries.set_commission'],
    input: body({ id, amountUsd: money }), handler: async ({ ctx, input }) => setDeliveryCommission(ctx, input.id, input.amountUsd),
  }),
];
