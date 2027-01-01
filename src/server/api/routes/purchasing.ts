import { z } from 'zod';
import {
  cancelPurchase, correctPurchaseCost, getPurchase, listPurchases, listSuppliers, paySupplier, purchaseQueue, recordPurchase,
  reverseSupplierPayment, saveSupplier, setPurchaseStatus, supplierBalances, updatePurchase,
} from '../../purchasing/service';
import { route, type AnyRoute } from '../core';
import { body, country, currency, day, id, idempotencyKey, instant, money, note, pageQuery, qBool, query, reason, str, version } from '../schema';

const supplierFields = {
  name: str(160).min(2),
  platform: str(80).optional(),
  country: country.nullable().optional(),
  contact: str(300).nullable().optional(),
  website: str(300).nullable().optional(),
  notes: str(1000).nullable().optional(),
  isActive: z.boolean().optional(),
};

export const purchasingRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/suppliers', tag: 'purchasing', summary: 'الموردون', auth: 'staff', perm: ['purchases.view', 'suppliers.manage'],
    input: query({ includeInactive: qBool.optional(), q: str(100).optional() }), handler: async ({ ctx, input }) => listSuppliers(ctx, input),
  }),
  route({
    method: 'GET', path: '/suppliers/balances', tag: 'purchasing', summary: 'أرصدة الموردين (المشتريات − المدفوعات) بالدولار', auth: 'staff', perm: ['purchases.pay_supplier', 'reports.finance'],
    handler: async ({ ctx }) => supplierBalances(ctx),
  }),
  route({
    method: 'POST', path: '/suppliers', tag: 'purchasing', summary: 'إضافة مورد', auth: 'staff', perm: ['suppliers.manage'], success: 201,
    input: body(supplierFields), handler: async ({ ctx, input }) => saveSupplier(ctx, input),
  }),
  route({
    method: 'PUT', path: '/suppliers/:id', tag: 'purchasing', summary: 'تعديل مورد', auth: 'staff', perm: ['suppliers.manage'],
    input: body({ id, ...supplierFields }), handler: async ({ ctx, input }) => saveSupplier(ctx, input),
  }),

  route({
    method: 'GET', path: '/purchases', tag: 'purchasing', summary: 'قائمة المشتريات', auth: 'staff', perm: ['purchases.view'],
    input: query({ q: str(100).optional(), status: str(40).optional(), supplierId: z.union([id, z.literal('none')]).optional(), from: day.optional(), to: day.optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => listPurchases(ctx, input),
  }),
  route({
    method: 'GET', path: '/purchases/queue', tag: 'purchasing', summary: 'قائمة "المطلوب شراؤه": بنود الطلبات المؤكدة التي لم تُشترَ بعد', auth: 'staff', perm: ['purchases.record'],
    input: query({ country: country.optional() }), handler: async ({ ctx, input }) => purchaseQueue(ctx, input),
  }),
  route({
    method: 'POST', path: '/purchases', tag: 'purchasing', summary: 'تسجيل عملية شراء لبنود طلبات مؤكدة (تُثبَّت عملتها وسعر صرفها، والمورد اختياري؛ السعر لكل بند أو إجمالي أو خصم، وبلا سعر يؤخذ سعر الموقع)', auth: 'staff', perm: ['purchases.record'], success: 201, idempotent: true,
    input: body({
      supplierId: id.nullable().optional(), currency, fxRate: money.optional(), supplierOrderRef: str(100).nullable().optional(), invoiceNumber: str(100).nullable().optional(),
      purchaseDate: instant.optional(), expectedArrivalAt: instant.nullable().optional(), supplierTrackingRef: str(120).nullable().optional(),
      destinationWarehouseId: id.nullable().optional(), notes: note.nullable().optional(),
      items: z.array(z.strictObject({ orderItemId: id, qty: z.number().int().min(1), unitCost: money.nullable().optional() })).min(1).max(200),
      total: money.nullable().optional(), discountAmount: money.nullable().optional(), discountPercent: money.nullable().optional(),
      idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => recordPurchase(ctx, input),
  }),
  route({
    method: 'GET', path: '/purchases/:id', tag: 'purchasing', summary: 'تفاصيل عملية شراء', auth: 'staff', perm: ['purchases.view'],
    input: query({ id }), handler: async ({ ctx, input }) => getPurchase(ctx, input.id),
  }),
  route({
    method: 'PATCH', path: '/purchases/:id', tag: 'purchasing', summary: 'تعديل بيانات عملية الشراء غير المالية', auth: 'staff', perm: ['purchases.record'],
    input: body({
      id, expectedVersion: version.optional(), supplierId: id.nullable().optional(), supplierOrderRef: str(100).nullable().optional(), invoiceNumber: str(100).nullable().optional(),
      expectedArrivalAt: instant.nullable().optional(), supplierTrackingRef: str(120).nullable().optional(), notes: note.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => { const { id: pid, expectedVersion, ...patch } = input; return updatePurchase(ctx, pid, patch, expectedVersion); },
  }),
  route({
    method: 'POST', path: '/purchases/:id/ship', tag: 'purchasing', summary: 'وضع علامة "شُحن من المورد" مع رقم التتبع', auth: 'staff', perm: ['purchases.record'],
    input: body({ id, supplierTrackingRef: str(120).nullable().optional(), expectedArrivalAt: instant.nullable().optional(), expectedVersion: version.optional() }),
    handler: async ({ ctx, input }) => setPurchaseStatus(ctx, input.id, 'shipped', { supplierTrackingRef: input.supplierTrackingRef, expectedArrivalAt: input.expectedArrivalAt, expectedVersion: input.expectedVersion }),
  }),
  route({
    method: 'POST', path: '/purchases/:id/cancel', tag: 'purchasing', summary: 'إبطال عملية شراء أو بند منها (بسبب)', auth: 'staff', perm: ['purchases.record'],
    input: body({ id, reason, purchaseItemId: id.optional() }), handler: async ({ ctx, input }) => cancelPurchase(ctx, input.id, input.reason, input.purchaseItemId),
  }),
  route({
    method: 'POST', path: '/purchase-items/:id/correct-cost', tag: 'purchasing', summary: 'تصحيح تكلفة بند مشتريات (قيد تعديل موثّق بسبب)', auth: 'staff', perm: ['purchases.pay_supplier'],
    input: body({ id, unitCost: money, reason }), handler: async ({ ctx, input }) => correctPurchaseCost(ctx, input.id, input.unitCost, input.reason),
  }),

  route({
    method: 'POST', path: '/supplier-payments', tag: 'purchasing', summary: 'تسجيل دفعة لمورد (سجل مالي لا يُعدَّل — العكس بقيد مستقل)', auth: 'staff', perm: ['purchases.pay_supplier'], success: 201, idempotent: true,
    input: body({
      supplierId: id, purchaseId: id.nullable().optional(), amount: money, currency, fxRate: money.optional(), method: str(40).optional(),
      reference: str(120).nullable().optional(), paidAt: instant.optional(), note: note.nullable().optional(),
      allocations: z.array(z.strictObject({ purchaseItemId: id, amount: money })).max(200).optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => paySupplier(ctx, input),
  }),
  route({
    method: 'POST', path: '/supplier-payments/:id/reverse', tag: 'purchasing', summary: 'عكس دفعة مورد (قيد معاكس بسبب)', auth: 'staff', perm: ['purchases.pay_supplier'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => reverseSupplierPayment(ctx, input.id, input.reason),
  }),
];
