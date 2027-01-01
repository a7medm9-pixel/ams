import { z } from 'zod';
import {
  createCustomer, deleteAddress, findDuplicateCandidates, getCustomer, listCustomers, mergeCustomers, saveAddress, updateCustomer,
} from '../../customers/service';
import {
  addItem, approveAccounting, cancelItemQty, cancelOrder, confirmOrder, decideAdjustment, getOrder, getTrackingLink, listConsents, listOrders,
  proposeAdjustment, reassignSales, regenerateTrackingLink, removeDraftItem, setDisputeStatus, setPaused, submitOrder, updateItem, updateOrder, waiveConsent,
} from '../../orders/service';
import { placeOrder } from '../../orders/intake';
import { deleteOrder, previewOrderDelete } from '../../orders/remove';
import { renderStatementPdf } from '../../orders/invoice';
import { prepareNotification } from '../../ops/notifications';
import { Binary, route, type AnyRoute } from '../core';
import { body, country, currency, day, id, idempotencyKey, idNull, money, note, pageQuery, qBool, query, reason, serviceType, shippingMethod, str, version } from '../schema';

// ───────────────────────── customers ─────────────────────────
const customerFields = {
  fullName: str(120).min(2),
  phone: str(30).min(5),
  whatsappPhone: str(30).min(5).nullable().optional(),
  classification: z.enum(['individual', 'wholesale', 'vip']).optional(),
  marketingConsent: z.boolean().optional(),
  contactPreference: z.enum(['whatsapp', 'call', 'sms']).optional(),
  internalNotes: str(2000).nullable().optional(),
  assignedSalesId: idNull.optional(),
  source: str(60).nullable().optional(),
};
export const newCustomerSchema = z.strictObject(customerFields);

const address = {
  label: str(60).optional(),
  governorate: str(60).optional(),
  area: str(120).optional(),
  addressLine: str(300).optional(),
  notes: str(500).optional(),
  isDefault: z.boolean().optional(),
};

export const customerRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/customers', tag: 'customers', summary: 'قائمة العملاء (بحث/تصنيف/ترتيب/ترقيم)', auth: 'staff', perm: ['customers.view'],
    input: query({ q: str(100).optional(), classification: z.enum(['individual', 'wholesale', 'vip']).optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => listCustomers(ctx, input),
  }),
  route({
    method: 'POST', path: '/customers', tag: 'customers', summary: 'إضافة عميل', auth: 'staff', perm: ['customers.edit'], success: 201,
    input: newCustomerSchema, handler: async ({ ctx, input }) => createCustomer(ctx, input),
  }),
  route({
    method: 'GET', path: '/customers/duplicates', tag: 'customers', summary: 'عملاء محتمل تكرارهم (للدمج)', auth: 'staff', perm: ['customers.merge'],
    handler: async ({ ctx }) => findDuplicateCandidates(ctx),
  }),
  route({
    method: 'GET', path: '/customers/:id', tag: 'customers', summary: 'ملف العميل مع عناوينه وطلباته', auth: 'staff', perm: ['customers.view'],
    input: query({ id }), handler: async ({ ctx, input }) => getCustomer(ctx, input.id),
  }),
  route({
    method: 'PATCH', path: '/customers/:id', tag: 'customers', summary: 'تعديل عميل (مع رقم النسخة لمنع الكتابة فوق تعديل آخر)', auth: 'staff', perm: ['customers.edit'],
    input: body({ id, expectedVersion: version.optional(), ...Object.fromEntries(Object.entries(customerFields).map(([k, v]) => [k, (v as z.ZodType).optional()])) } as any),
    handler: async ({ ctx, input }) => {
      const { id: cid, expectedVersion, ...patch } = input as any;
      return updateCustomer(ctx, cid, patch, expectedVersion);
    },
  }),
  route({
    method: 'POST', path: '/customers/:id/addresses', tag: 'customers', summary: 'إضافة عنوان لعميل', auth: 'staff', perm: ['customers.edit'], success: 201,
    input: body({ id, ...address }), handler: async ({ ctx, input }) => { const { id: cid, ...a } = input; return saveAddress(ctx, cid, a); },
  }),
  route({
    method: 'PUT', path: '/customers/:id/addresses/:addressId', tag: 'customers', summary: 'تعديل عنوان', auth: 'staff', perm: ['customers.edit'],
    input: body({ id, addressId: id, ...address }), handler: async ({ ctx, input }) => { const { id: cid, addressId, ...a } = input; return saveAddress(ctx, cid, { ...a, id: addressId }); },
  }),
  route({
    method: 'DELETE', path: '/customers/:id/addresses/:addressId', tag: 'customers', summary: 'حذف عنوان غير مستخدم', auth: 'staff', perm: ['customers.edit'],
    input: body({ id, addressId: id }), handler: async ({ ctx, input }) => { await deleteAddress(ctx, input.id, input.addressId); return { deleted: true }; },
  }),
  route({
    method: 'POST', path: '/customers/:id/merge', tag: 'customers', summary: 'دمج هذا العميل في عميل آخر (يُحفظ السجل المصدر للتدقيق)', auth: 'staff', perm: ['customers.merge'],
    input: body({ id, targetId: id, reason }), handler: async ({ ctx, input }) => mergeCustomers(ctx, input.id, input.targetId, input.reason),
  }),
];

// ───────────────────────── orders ─────────────────────────
const itemFields = {
  name: str(300).min(1),
  url: str(1000).nullable().optional(),
  qty: z.number().int().min(1).max(100000),
  sellUnitPrice: money,
  buyUnitPrice: money.nullable().optional(),
  buyCurrency: currency.nullable().optional(),
  buyFxRate: money.nullable().optional(),
  supplierOrderRef: str(100).nullable().optional(),
  /** the purchase price the sales employee sees on the supplier's website (his commission basis) */
  sitePrice: money.nullable().optional(),
  siteCurrency: currency.nullable().optional(),
  isCustomerOwned: z.boolean().optional(),
  notes: str(1000).nullable().optional(),
  imageAttachmentId: idNull.optional(),
};
const itemSchema = z.strictObject(itemFields);

const orderFields = {
  source: str(40),
  purchaseCountry: country.nullable(),
  destinationCountry: country,
  shippingMethod,
  governorate: str(60).nullable(),
  address: str(500).nullable(),
  addressId: idNull,
  internalNotes: str(2000).nullable(),
  customerNotes: str(2000).nullable(),
  depositRequired: money,
  serviceType,
  currency,
  fxRate: money,
};

export const orderRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/orders', tag: 'orders', summary: 'قائمة الطلبات (فلاتر الحالة/الدفع/المبيعات/التاريخ)', auth: 'staff', perm: ['orders.view_all', 'orders.view_assigned'],
    input: query({
      q: str(100).optional(), status: str(40).optional(), paymentStatus: str(40).optional(), serviceType: serviceType.optional(), salesId: id.optional(),
      customerId: id.optional(), from: day.optional(), to: day.optional(), country: country.optional(), shippingMethod: shippingMethod.optional(),
      openExceptions: qBool.optional(), includeDrafts: qBool.optional(), scope: z.enum(['active', 'late']).optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listOrders(ctx, input),
  }),
  route({
    method: 'POST', path: '/orders', tag: 'orders', summary: 'إنشاء طلب (عميل موجود أو جديد) مع بنوده — مسودة أو مُرسَل، ومع العربون المدفوع وإيصاله إن وُجد', auth: 'staff', perm: ['orders.create'], success: 201, idempotent: true,
    input: body({
      customerId: id.optional(), newCustomer: newCustomerSchema.optional(),
      serviceType, source: orderFields.source.optional(), purchaseCountry: orderFields.purchaseCountry.optional(), destinationCountry: country.optional(),
      shippingMethod: shippingMethod.optional(), currency: currency.optional(), fxRate: money.optional(), addressId: idNull.optional(),
      governorate: orderFields.governorate.optional(), address: orderFields.address.optional(), salesId: idNull.optional(),
      depositRequired: money.nullable().optional(), internalNotes: orderFields.internalNotes.optional(), customerNotes: orderFields.customerNotes.optional(),
      items: z.array(itemSchema).min(1).max(200), submit: z.boolean().optional(), legacyRef: str(60).nullable().optional(),
      deposit: z.strictObject({
        amount: money, currency, method: str(40).optional(), reference: str(120).nullable().optional(), note: note.nullable().optional(),
        receiptAttachmentId: idNull.optional(), cashBoxId: idNull.optional(),
      }).nullable().optional(),
      idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => placeOrder(ctx, input),
  }),
  route({
    method: 'GET', path: '/orders/:id', tag: 'orders', summary: 'تفاصيل الطلب: البنود، الحالة المشتقة، الدفعات، الخط الزمني (حسب الصلاحية)', auth: 'staff', perm: ['orders.view_all', 'orders.view_assigned'],
    input: query({ id }), handler: async ({ ctx, input }) => getOrder(ctx, input.id),
  }),
  route({
    method: 'PATCH', path: '/orders/:id', tag: 'orders', summary: 'تعديل بيانات الطلب', auth: 'staff', perm: ['orders.edit'],
    input: body({ id, expectedVersion: version.optional(), ...Object.fromEntries(Object.entries(orderFields).map(([k, v]) => [k, (v as z.ZodType).optional()])), expectedAt: day.nullable().optional() } as any),
    handler: async ({ ctx, input }) => { const { id: oid, expectedVersion, ...patch } = input as any; return updateOrder(ctx, oid, patch, expectedVersion); },
  }),
  route({
    method: 'POST', path: '/orders/:id/submit', tag: 'orders', summary: 'إرسال المسودة (تثبيت رقم الطلب وسعر الصرف)', auth: 'staff', perm: ['orders.edit'],
    input: body({ id, expectedVersion: version.optional() }), handler: async ({ ctx, input }) => submitOrder(ctx, input.id, input.expectedVersion),
  }),
  route({
    method: 'POST', path: '/orders/:id/confirm', tag: 'orders', summary: 'تأكيد الطلب يدوياً (موافقة الزبون على الرابط تؤكّده تلقائياً؛ والعربون المعتمد مطلوب فقط إذا فُعّل إعداده)', auth: 'staff', perm: ['orders.confirm'],
    input: body({ id, overrideReason: reason.optional(), expectedVersion: version.optional() }),
    handler: async ({ ctx, input }) => confirmOrder(ctx, input.id, { overrideReason: input.overrideReason, expectedVersion: input.expectedVersion }),
  }),
  route({
    method: 'GET', path: '/orders/:id/consents', tag: 'orders', summary: 'سجل موافقات الزبون على الطلب: ما عُرض عليه، ونص السياسة، والوقت', auth: 'staff', perm: ['orders.view_prices'],
    input: query({ id }), handler: async ({ ctx, input }) => listConsents(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/orders/:id/consents/waive', tag: 'orders', summary: 'المتابعة دون موافقة الزبون على الرابط (استثناء بسبب مكتوب)', auth: 'staff', perm: ['orders.confirm_without_consent'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => waiveConsent(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/orders/:id/cancel', tag: 'orders', summary: 'إلغاء الطلب بسبب', auth: 'staff', perm: ['orders.cancel'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => cancelOrder(ctx, input.id, input.reason),
  }),
  route({
    method: 'GET', path: '/orders/:id/delete-preview', tag: 'orders', summary: 'ما الذي يُحذف مع الطلب، وما الذي يبقى لأن طلبات أخرى تشترك فيه، وأثره على الصناديق (لا يغيّر شيئاً)', auth: 'staff', perm: ['orders.delete'],
    input: query({ id }), handler: async ({ ctx, input }) => previewOrderDelete(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/orders/:id/delete', tag: 'orders', summary: 'حذف الطلب نهائياً مع كل ما يتبعه وحده (بعد نسخة احتياطية، وبكتابة رقم الطلب)', auth: 'staff', perm: ['orders.delete'],
    input: body({ id, reason, confirmRef: str(40), token: str(64), withCustomer: z.boolean().optional() }),
    handler: async ({ ctx, input }) => { const { id: oid, ...x } = input; return deleteOrder(ctx, oid, x); },
  }),
  route({
    method: 'POST', path: '/orders/:id/reassign', tag: 'orders', summary: 'نقل الطلب إلى موظف مبيعات آخر (يؤثر على العمولة)', auth: 'staff', perm: ['orders.reassign'],
    input: body({ id, salesId: idNull, reason }), handler: async ({ ctx, input }) => reassignSales(ctx, input.id, input.salesId, input.reason),
  }),
  route({
    method: 'POST', path: '/orders/:id/pause', tag: 'orders', summary: 'إيقاف/استئناف الطلب مؤقتاً', auth: 'staff', perm: ['orders.edit'],
    input: body({ id, paused: z.boolean(), reason: reason.optional() }), handler: async ({ ctx, input }) => setPaused(ctx, input.id, input.paused, input.reason),
  }),
  route({
    method: 'POST', path: '/orders/:id/dispute', tag: 'orders', summary: 'حالة النزاع (none/open/resolved)', auth: 'staff', perm: ['exceptions.manage'],
    input: body({ id, status: z.enum(['none', 'open', 'resolved']), note: note.optional() }), handler: async ({ ctx, input }) => setDisputeStatus(ctx, input.id, input.status, input.note),
  }),
  route({
    method: 'POST', path: '/orders/:id/approve-accounting', tag: 'orders', summary: 'اعتماد المحاسب لمالية الطلب', auth: 'staff', perm: ['orders.approve_accounting'],
    input: body({ id }), handler: async ({ ctx, input }) => approveAccounting(ctx, input.id),
  }),
  route({
    method: 'GET', path: '/orders/:id/statement', tag: 'orders', summary: 'كشف حساب الطلب للعميل PDF (بنود، تعديلات معتمدة، دفعات معتمدة، المتبقي) — بلا تكاليف ولا أرباح',
    auth: 'staff', perm: ['orders.view_prices'], binary: true,
    input: query({ id }),
    handler: async ({ ctx, input }) => {
      const r = await renderStatementPdf(ctx, input.id);
      return new Binary(r.buffer, r.contentType, r.filename, 'inline');
    },
  }),
  route({
    method: 'GET', path: '/orders/:id/tracking-link', tag: 'orders', summary: 'رابط التتبع العام للطلب', auth: 'staff', perm: ['orders.view_all', 'orders.view_assigned'],
    input: query({ id }), handler: async ({ ctx, input }) => getTrackingLink(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/orders/:id/tracking-link/regenerate', tag: 'orders', summary: 'إبطال رابط التتبع وإصدار رابط جديد', auth: 'staff', perm: ['orders.edit'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => regenerateTrackingLink(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/orders/:id/items', tag: 'orders', summary: 'إضافة بند إلى طلب', auth: 'staff', perm: ['orders.edit'], success: 201,
    input: body({ id, expectedVersion: version.optional(), ...itemFields }),
    handler: async ({ ctx, input }) => { const { id: oid, expectedVersion, ...item } = input; return addItem(ctx, oid, item, expectedVersion); },
  }),
  route({
    method: 'PATCH', path: '/order-items/:id', tag: 'orders', summary: 'تعديل بند (الاسم/الكمية/السعر/التكلفة المقدّرة)', auth: 'staff', perm: ['orders.edit'],
    input: body({
      id, expectedVersion: version.optional(), name: itemFields.name.optional(), url: itemFields.url, qty: itemFields.qty.optional(),
      sellUnitPrice: money.optional(), buyUnitPrice: itemFields.buyUnitPrice, buyCurrency: itemFields.buyCurrency, buyFxRate: itemFields.buyFxRate,
      supplierOrderRef: itemFields.supplierOrderRef, notes: itemFields.notes, sitePrice: itemFields.sitePrice, siteCurrency: itemFields.siteCurrency,
    }),
    handler: async ({ ctx, input }) => { const { id: iid, expectedVersion, ...patch } = input; return updateItem(ctx, iid, patch, expectedVersion); },
  }),
  route({
    method: 'DELETE', path: '/order-items/:id', tag: 'orders', summary: 'حذف بند من مسودة', auth: 'staff', perm: ['orders.edit'],
    input: body({ id }), handler: async ({ ctx, input }) => removeDraftItem(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/order-items/:id/cancel-qty', tag: 'orders', summary: 'إلغاء كمية من بند (فقط ما لم يُشترَ/يُستلم)', auth: 'staff', perm: ['orders.cancel'],
    input: body({ id, qty: z.number().int().min(1), reason }), handler: async ({ ctx, input }) => cancelItemQty(ctx, input.id, input.qty, input.reason),
  }),
  route({
    method: 'POST', path: '/orders/:id/adjustments', tag: 'orders', summary: 'اقتراح تعديل مالي (خصم/رسوم/شحن) بدل تعديل المبالغ', auth: 'staff', perm: ['orders.adjust'], success: 201,
    input: body({ id, kind: z.enum(['discount', 'surcharge', 'shipping_fee', 'other']), amount: money, reason }),
    handler: async ({ ctx, input }) => proposeAdjustment(ctx, input.id, { kind: input.kind, amount: input.amount, reason: input.reason }),
  }),
  route({
    method: 'POST', path: '/adjustments/:id/decide', tag: 'orders', summary: 'اعتماد أو رفض تعديل مالي', auth: 'staff', perm: ['orders.approve_adjustment'],
    input: body({ id, decision: z.enum(['approved', 'rejected']) }), handler: async ({ ctx, input }) => decideAdjustment(ctx, input.id, input.decision),
  }),
  route({
    method: 'POST', path: '/orders/:id/notifications', tag: 'orders', summary: 'تجهيز رسالة واتساب للعميل من قالب (رابط wa.me — لا يُسجَّل الإرسال قبل تأكيد الموظف)', auth: 'staff', perm: ['notifications.send'], success: 201,
    input: body({ id, templateKey: str(60).min(1), customBody: str(2000).nullable().optional() }),
    handler: async ({ ctx, input }) => prepareNotification(ctx, input.id, input.templateKey, { customBody: input.customBody }),
  }),
];
