import { z } from 'zod';
import {
  approveRun, generateRun, getPolicy, getRun, listPolicies, listRuns, markRunPaid, myCommissions, newPolicyVersion, previewRun,
  commissionRateNow, getCommissionRate, retirePolicy, savePolicy, setCommissionRate, simulate, voidRun, approvePolicy, ELIGIBILITY_AR,
} from '../../finance/commissions';
import {
  adjustExpense, approveExpense, listExpenseCategories, listExpenses, recordExpense, saveExpenseCategory, updatePendingExpense, voidExpense,
} from '../../finance/expenses';
import { currentRates, listFxRates, setFxRate } from '../../finance/fx';
import { confirmBoxPayment, listBoxPayments, paymentBoxes, reportBoxPaymentMissing } from '../../finance/box-payments';
import { approvePayment, listPayments, recordPayment, rejectPayment, reversePayment } from '../../finance/payments';
import { courierBalances, createSettlement, getSettlement, listSettlements, openCollections, voidSettlement } from '../../finance/settlements';
import { reader } from '../../ctx';
import { route, type AnyRoute } from '../core';
import { body, currency, day, id, idempotencyKey, instant, money, month, note, pageQuery, qBool, query, reason, str } from '../schema';

const paymentKind = z.enum(['deposit', 'later', 'delivery_collection', 'refund']);
const tiers = z.array(z.strictObject({ above: z.number().min(0), rate: z.number().min(0).max(1) })).min(1).max(12);

export const financeRoutes: AnyRoute[] = [
  // ── customer payments ──
  route({
    method: 'GET', path: '/payments', tag: 'finance', summary: 'دفعات العملاء (الحالة/النوع/الطريقة/التاريخ)', auth: 'staff', perm: ['payments.view'],
    input: query({
      orderId: id.optional(), status: str(40).optional(), kind: paymentKind.optional(), method: str(40).optional(), receivedBy: id.optional(),
      q: str(100).optional(), from: day.optional(), to: day.optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listPayments(ctx, input),
  }),
  route({
    method: 'POST', path: '/payments', tag: 'finance', summary: 'تسجيل دفعة عميل (تُقفل عملتها وسعر صرفها وقت التسجيل؛ التكرار محمي بمفتاح)', auth: 'staff', perm: ['payments.record'], success: 201, idempotent: true,
    input: body({
      orderId: id, kind: paymentKind, amount: money, currency, fxRate: money.optional(), method: str(40).optional(), reference: str(120).nullable().optional(),
      receiptAttachmentId: id.nullable().optional(), receivedBy: id.nullable().optional(), deliveryId: id.nullable().optional(), paidAt: instant.optional(),
      note: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(), legacyRef: str(60).nullable().optional(),
      cashBoxId: id.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => recordPayment(ctx, input),
  }),
  route({
    method: 'GET', path: '/payments/boxes', tag: 'finance', summary: 'الصناديق التي قد تصل إليها دفعة الزبون (الاسم وحامل الصندوق فقط، دون أرصدة)', auth: 'staff', perm: ['payments.record'],
    input: query({}), handler: async ({ ctx }) => paymentBoxes(ctx),
  }),
  route({
    method: 'GET', path: '/box-payments', tag: 'finance', summary: 'دفعات زبائن تنتظر تأكيد حامل الصندوق (حامل الصندوق يرى صندوقه فقط)', auth: 'staff', perm: ['cashbox.use', 'cashbox.manage'],
    input: query({ boxId: id.optional() }), handler: async ({ ctx, input }) => listBoxPayments(ctx, input),
  }),
  route({
    method: 'POST', path: '/box-payments/:id/confirm', tag: 'finance', summary: 'حامل الصندوق يؤكّد استلام الدفعة: تُعتمد وتدخل رصيد الصندوق (مرة واحدة)', auth: 'staff', perm: ['cashbox.use', 'cashbox.manage'],
    input: body({ id }), handler: async ({ ctx, input }) => confirmBoxPayment(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/box-payments/:id/missing', tag: 'finance', summary: 'حامل الصندوق يبلّغ أن الدفعة لم تصل أو وصل مبلغ مختلف (تبقى معلّقة)', auth: 'staff', perm: ['cashbox.use', 'cashbox.manage'],
    input: body({ id, note: reason }), handler: async ({ ctx, input }) => reportBoxPaymentMissing(ctx, input.id, input.note),
  }),
  route({
    method: 'POST', path: '/payments/:id/approve', tag: 'finance', summary: 'اعتماد دفعة (فصل المهام: لا يعتمد من سجّلها)', auth: 'staff', perm: ['payments.approve'],
    input: body({ id }), handler: async ({ ctx, input }) => approvePayment(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/payments/:id/reject', tag: 'finance', summary: 'رفض دفعة بسبب، أو سحب من سجّلها لها قبل أن يؤكّدها الصندوق', auth: 'staff', perm: ['payments.approve', 'payments.record'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => rejectPayment(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/payments/:id/reverse', tag: 'finance', summary: 'عكس دفعة معتمدة بقيد معاكس (لا يُحذف السجل)', auth: 'staff', perm: ['payments.reverse'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => reversePayment(ctx, input.id, input.reason),
  }),

  // ── expenses ──
  route({
    method: 'GET', path: '/expenses', tag: 'finance', summary: 'المصاريف (مالك واحد لكل مصروف: طلب/شحنة/عام)', auth: 'staff', perm: ['expenses.view', 'shipments.expenses'],
    input: query({
      ownerType: z.enum(['order', 'shipment', 'general']).optional(), orderId: id.optional(), shipmentId: id.optional(), categoryId: id.optional(),
      status: str(40).optional(), q: str(100).optional(), from: day.optional(), to: day.optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listExpenses(ctx, input),
  }),
  route({
    method: 'POST', path: '/expenses', tag: 'finance', summary: 'تسجيل مصروف على مالك واحد فقط — يمنع احتساب المصروف مرتين', auth: 'staff', perm: ['expenses.record', 'shipments.expenses'], success: 201, idempotent: true,
    input: body({
      categoryId: id, ownerType: z.enum(['order', 'shipment', 'general']), orderId: id.nullable().optional(), shipmentId: id.nullable().optional(),
      sliceShipmentId: id.nullable().optional(), amount: money, currency, fxRate: money.optional(), expenseDate: instant.optional(),
      paidTo: str(160).nullable().optional(), method: str(40).nullable().optional(), description: str(1000).nullable().optional(),
      receiptAttachmentId: id.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(), legacyRef: str(60).nullable().optional(),
      cashBoxId: id.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => recordExpense(ctx, input),
  }),
  route({
    method: 'PATCH', path: '/expenses/:id', tag: 'finance', summary: 'تعديل مصروف قيد الانتظار (المعتمد يُصحَّح بقيد تعديل)', auth: 'staff', perm: ['expenses.record', 'expenses.approve', 'shipments.expenses'],
    input: body({ id, amount: money.optional(), description: str(1000).nullable().optional(), paidTo: str(160).nullable().optional(), categoryId: id.optional(), receiptAttachmentId: id.nullable().optional() }),
    handler: async ({ ctx, input }) => { const { id: eid, ...patch } = input; await updatePendingExpense(ctx, eid, patch); return { updated: true }; },
  }),
  route({
    method: 'POST', path: '/expenses/:id/approve', tag: 'finance', summary: 'اعتماد مصروف', auth: 'staff', perm: ['expenses.approve'],
    input: body({ id }), handler: async ({ ctx, input }) => approveExpense(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/expenses/:id/void', tag: 'finance', summary: 'إلغاء مصروف بسبب', auth: 'staff', perm: ['expenses.record', 'expenses.approve', 'shipments.expenses'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => voidExpense(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/expenses/:id/adjust', tag: 'finance', summary: 'قيد تعديل على مصروف معتمد (موجب أو سالب) بدل تعديل الأصل', auth: 'staff', perm: ['expenses.record'], idempotent: true,
    input: body({ id, amount: money, reason, idempotencyKey: idempotencyKey.nullable().optional() }),
    handler: async ({ ctx, input }) => adjustExpense(ctx, input.id, { amount: input.amount, reason: input.reason, idempotencyKey: input.idempotencyKey }),
  }),
  route({
    method: 'GET', path: '/expense-categories', tag: 'finance', summary: 'فئات المصاريف', auth: 'staff',
    input: query({ includeInactive: qBool.optional() }), handler: async ({ ctx, input }) => listExpenseCategories(ctx, input.includeInactive),
  }),
  route({
    method: 'POST', path: '/expense-categories', tag: 'finance', summary: 'إضافة/تعديل فئة مصاريف', auth: 'staff', perm: ['settings.manage'], success: 201,
    input: body({ id: id.optional(), key: str(40).optional(), name: str(120).min(2), suggestedOwner: z.enum(['order', 'shipment', 'general']), isActive: z.boolean().optional(), deductFromCommission: z.boolean().optional() }),
    handler: async ({ ctx, input }) => saveExpenseCategory(ctx, input),
  }),

  // ── exchange rates ──
  route({
    method: 'GET', path: '/fx-rates', tag: 'finance', summary: 'سجل أسعار الصرف (وحدات العملة لكل 1 دولار)', auth: 'staff',
    input: query({ currency: currency.optional() }), handler: async ({ ctx, input }) => listFxRates(ctx, input.currency),
  }),
  route({
    method: 'GET', path: '/fx-rates/current', tag: 'finance', summary: 'الأسعار الحالية لكل عملة', auth: 'staff',
    handler: async ({ ctx }) => currentRates(reader(ctx), ctx.now()),
  }),
  route({
    method: 'POST', path: '/fx-rates', tag: 'finance', summary: 'إضافة سعر صرف جديد (لا يغيّر الأرقام السابقة؛ تغيّر >25% يحتاج تأكيداً)', auth: 'staff', perm: ['fx.manage'], success: 201,
    input: body({ currency, rate: money, effectiveAt: instant.optional(), source: str(80).optional(), note: str(300).optional(), confirmLargeChange: z.boolean().optional() }),
    handler: async ({ ctx, input }) => setFxRate(ctx, { ...input, effectiveAt: input.effectiveAt ? new Date(input.effectiveAt) : undefined }),
  }),

  // ── courier cash settlement ──
  route({
    method: 'GET', path: '/courier-balances', tag: 'finance', summary: 'أرصدة المناديب: المحصَّل − المسوّى (المندوب يرى رصيده فقط)', auth: 'staff', perm: ['settlements.manage', 'deliveries.view_all', 'deliveries.view_own'],
    input: query({ courierId: id.optional() }), handler: async ({ ctx, input }) => courierBalances(ctx, input.courierId),
  }),
  route({
    method: 'GET', path: '/couriers/:id/open-collections', tag: 'finance', summary: 'التحصيلات المفتوحة لمندوب (غير مسوّاة)', auth: 'staff', perm: ['settlements.manage', 'deliveries.view_all', 'deliveries.view_own'],
    input: query({ id }), handler: async ({ ctx, input }) => openCollections(ctx, input.id),
  }),
  route({
    method: 'GET', path: '/settlements', tag: 'finance', summary: 'التسويات مع المناديب', auth: 'staff', perm: ['settlements.manage', 'deliveries.view_all'],
    input: query({ courierId: id.optional(), status: str(40).optional(), from: day.optional(), to: day.optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => listSettlements(ctx, input),
  }),
  route({
    method: 'POST', path: '/settlements', tag: 'finance', summary: 'تسوية نقدية مع مندوب: استلام مبلغ مقابل تحصيلات محددة (جزئي مسموح)', auth: 'staff', perm: ['settlements.manage'], success: 201, idempotent: true,
    input: body({
      courierId: id, items: z.array(z.strictObject({ paymentId: id, amount: money })).min(1).max(500), note: note.nullable().optional(),
      idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => createSettlement(ctx, input),
  }),
  route({
    method: 'GET', path: '/settlements/:id', tag: 'finance', summary: 'تفاصيل تسوية', auth: 'staff', perm: ['settlements.manage', 'deliveries.view_all'],
    input: query({ id }), handler: async ({ ctx, input }) => getSettlement(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/settlements/:id/void', tag: 'finance', summary: 'إلغاء تسوية بقيد معاكس', auth: 'staff', perm: ['settlements.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => voidSettlement(ctx, input.id, input.reason),
  }),

  // ── commissions ──
  route({
    method: 'GET', path: '/commission-rate', tag: 'commissions', summary: 'نسبة عمولة المبيعات السارية (كما تظهر في الإعدادات)', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all'],
    handler: async ({ ctx }) => getCommissionRate(ctx),
  }),
  route({
    method: 'GET', path: '/commission-rate/now', tag: 'commissions', summary: 'النسبة التي تُطبَّق على ربح الطلب الجديد (تظهر لمن يدخل الطلب)', auth: 'staff', perm: ['commissions.view_own'],
    handler: async ({ ctx }) => commissionRateNow(ctx),
  }),
  route({
    method: 'POST', path: '/commission-rate', tag: 'commissions', summary: 'تعديل نسبة عمولة المبيعات من بداية شهر (نسخة سياسة جديدة معتمدة) — تتطلب أيضاً commissions.approve', auth: 'staff', perm: ['commissions.manage'],
    input: body({ rate: z.number().min(0).max(1), deductCnCosts: z.boolean().optional(), from: z.enum(['this_month', 'next_month']).optional() }),
    handler: async ({ ctx, input }) => setCommissionRate(ctx, input),
  }),
  route({
    method: 'GET', path: '/commission-policies', tag: 'commissions', summary: 'سياسات العمولة (قابلة للتعديل دون تغيير الكود)', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all'],
    handler: async ({ ctx }) => listPolicies(ctx),
  }),
  route({
    method: 'POST', path: '/commission-policies', tag: 'commissions', summary: 'إنشاء/تعديل مسودة سياسة (شرائح، طريقة الاحتساب، شرط الاستحقاق، عمولة التوصيل)', auth: 'staff', perm: ['commissions.manage'], success: 201,
    input: body({
      id: id.optional(), name: str(120).min(2), effectiveFrom: day, effectiveTo: day.nullable().optional(), calcMethod: z.enum(['whole', 'marginal']),
      eligibility: z.enum(Object.keys(ELIGIBILITY_AR) as [keyof typeof ELIGIBILITY_AR, ...(keyof typeof ELIGIBILITY_AR)[]]), tiers,
      deliveryIndividualUsd: money, deliveryWholesaleMaxUsd: money, deductCnCosts: z.boolean().optional(), notes: note.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => savePolicy(ctx, input),
  }),
  route({
    method: 'POST', path: '/commission-policies/simulate', tag: 'commissions', summary: 'مقارنة طريقتي الاحتساب لربح شهري معيّن قبل اعتماد السياسة', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all'],
    input: body({ gp: money, tiers }), handler: async ({ input }) => simulate(input.gp, input.tiers),
  }),
  route({
    method: 'GET', path: '/commission-policies/:id', tag: 'commissions', summary: 'تفاصيل سياسة', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all'],
    input: query({ id }), handler: async ({ ctx, input }) => getPolicy(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/commission-policies/:id/new-version', tag: 'commissions', summary: 'نسخة جديدة من سياسة معتمدة للتعديل', auth: 'staff', perm: ['commissions.manage'], success: 201,
    input: body({ id }), handler: async ({ ctx, input }) => newPolicyVersion(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/commission-policies/:id/approve', tag: 'commissions', summary: 'اعتماد سياسة (فصل المهام عن معدّها)', auth: 'staff', perm: ['commissions.approve'],
    input: body({ id }), handler: async ({ ctx, input }) => approvePolicy(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/commission-policies/:id/retire', tag: 'commissions', summary: 'تقاعد سياسة بسبب', auth: 'staff', perm: ['commissions.approve'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => retirePolicy(ctx, input.id, input.reason),
  }),
  route({
    method: 'GET', path: '/commission-runs', tag: 'commissions', summary: 'كشوف العمولات الشهرية', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all'],
    handler: async ({ ctx }) => listRuns(ctx),
  }),
  route({
    method: 'GET', path: '/commission-runs/preview', tag: 'commissions', summary: 'كشف عمولات حي لشهر (لا يُخزَّن)', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all'],
    input: query({ month, policyId: id.optional() }), handler: async ({ ctx, input }) => previewRun(ctx, input.month, input.policyId),
  }),
  route({
    method: 'POST', path: '/commission-runs', tag: 'commissions', summary: 'توليد كشف عمولات شهري', auth: 'staff', perm: ['commissions.manage'], success: 201,
    input: body({ month, policyId: id.nullable().optional(), note: note.nullable().optional() }), handler: async ({ ctx, input }) => generateRun(ctx, input),
  }),
  route({
    method: 'GET', path: '/commission-runs/:id', tag: 'commissions', summary: 'تفاصيل كشف عمولات (الإدارة: الكل — الموظف: بنوده هو فقط في كشف معتمد)', auth: 'staff', perm: ['commissions.manage', 'commissions.approve', 'commissions.view_all', 'commissions.view_own'],
    input: query({ id }), handler: async ({ ctx, input }) => getRun(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/commission-runs/:id/approve', tag: 'commissions', summary: 'اعتماد الكشف', auth: 'staff', perm: ['commissions.approve'],
    input: body({ id }), handler: async ({ ctx, input }) => approveRun(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/commission-runs/:id/pay', tag: 'commissions', summary: 'تسجيل الصرف (كل الموظفين أو بعضهم)', auth: 'staff', perm: ['commissions.approve'],
    input: body({ id, employeeIds: z.array(id).max(200).optional() }), handler: async ({ ctx, input }) => markRunPaid(ctx, input.id, { employeeIds: input.employeeIds }),
  }),
  route({
    method: 'POST', path: '/commission-runs/:id/void', tag: 'commissions', summary: 'إلغاء كشف بسبب', auth: 'staff', perm: ['commissions.approve'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => voidRun(ctx, input.id, input.reason),
  }),
  route({
    method: 'GET', path: '/me/commissions', tag: 'commissions', summary: 'عمولاتي (الشهر الحالي المباشر + الكشوف المعتمدة)', auth: 'staff', perm: ['commissions.view_own'],
    handler: async ({ ctx }) => myCommissions(ctx),
  }),
];

