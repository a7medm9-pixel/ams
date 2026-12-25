import { z } from 'zod';
import {
  boxDetail, closeBox, closingPreview, enterOpening, exchangeCash, listBoxes, listClosings, recordMovement, saveBox, transferCash, transferTargets, voidMovement,
} from '../../finance/cashbox';
import { cancelCashSend, confirmCashSend, listCashSends, reportCashSendProblem, sendCash } from '../../finance/cash-sends';
import { recordExpense } from '../../finance/expenses';
import { route, type AnyRoute } from '../core';
import { body, currency, day, id, idempotencyKey, instant, money, note, query, qBool, qInt, reason, str } from '../schema';

const USE = ['cashbox.use', 'cashbox.manage'];
const amountLine = z.strictObject({ currency, amount: money });
const boxCurrencies = z.array(currency).min(1).max(6).optional();

export const cashboxRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/cashboxes', tag: 'finance', summary: 'الصناديق النقدية وأرصدتها (المندوب يرى صندوقه فقط)', auth: 'staff', perm: USE,
    input: query({}), handler: async ({ ctx }) => listBoxes(ctx),
  }),
  route({
    method: 'POST', path: '/cashboxes', tag: 'finance', summary: 'إنشاء صندوق (مع رصيد افتتاحي) — ما يقبضه حامله عند التسليم يدخل الصندوق تلقائياً', auth: 'staff', perm: ['cashbox.manage'], success: 201,
    input: body({ name: str(80).min(2), holderId: id.nullable().optional(), notes: note.nullable().optional(), currencies: boxCurrencies, opening: z.array(amountLine).max(6).optional() }),
    handler: async ({ ctx, input }) => saveBox(ctx, input),
  }),
  route({
    method: 'PUT', path: '/cashboxes/:id', tag: 'finance', summary: 'تعديل صندوق (الاسم/الحامل/الإيقاف)', auth: 'staff', perm: ['cashbox.manage'],
    input: body({ id, name: str(80).min(2), holderId: id.nullable().optional(), isActive: z.boolean().optional(), notes: note.nullable().optional(), currencies: boxCurrencies }),
    handler: async ({ ctx, input }) => saveBox(ctx, input),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/opening', tag: 'finance', summary: 'المبلغ الموجود في الصندوق عند بدء استخدامه بعملة معيّنة (مرة واحدة لكل عملة)', auth: 'staff', perm: ['cashbox.manage'], success: 201, idempotent: true,
    input: body({ id, currency, amount: money, idempotencyKey: idempotencyKey.nullable().optional() }),
    handler: async ({ ctx, input: { id: boxId, ...rest } }) => enterOpening(ctx, boxId, rest),
  }),
  route({
    method: 'GET', path: '/cashboxes/:id', tag: 'finance', summary: 'كشف الصندوق: الرصيد وكل حركة دخلت أو خرجت', auth: 'staff', perm: USE,
    input: query({ id, from: day.optional(), to: day.optional(), limit: qInt.min(1).max(2000).optional() }),
    handler: async ({ ctx, input }) => boxDetail(ctx, input.id, input),
  }),
  route({
    method: 'GET', path: '/cashboxes/:id/closing-preview', tag: 'finance', summary: 'ما يجب أن يكون في الصندوق الآن (قبل الجرد والتسكير)', auth: 'staff', perm: USE,
    input: query({ id }), handler: async ({ ctx, input }) => closingPreview(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/close', tag: 'finance', summary: 'تسكير الصندوق: جرد المبلغ الفعلي، تسجيل الفرق، وتأكيد تحصيلات المندوب', auth: 'staff', perm: USE, success: 201, idempotent: true,
    input: body({ id, counted: z.array(amountLine).max(6), note: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional() }),
    handler: async ({ ctx, input }) => closeBox(ctx, input.id, input),
  }),
  route({
    method: 'GET', path: '/cashboxes/:id/closings', tag: 'finance', summary: 'سجل تسكيرات الصندوق', auth: 'staff', perm: USE,
    input: query({ id, limit: qInt.min(1).max(500).optional() }), handler: async ({ ctx, input }) => listClosings(ctx, input.id, input.limit),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/movements', tag: 'finance', summary: 'سحب شخصي / تسليم للإدارة (تدوير رأس المال) / إيداع — ليست مصاريف', auth: 'staff', perm: USE, success: 201, idempotent: true,
    input: body({
      id, kind: z.enum(['owner_draw', 'capital_transfer', 'owner_deposit']), amount: money, currency,
      recipient: str(160).nullable().optional(), note: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => recordMovement(ctx, input.id, input),
  }),
  route({
    method: 'GET', path: '/cashboxes/:id/transfer-targets', tag: 'finance', summary: 'الصناديق التي يمكن التحويل إليها', auth: 'staff', perm: USE,
    input: query({ id }), handler: async ({ ctx, input }) => transferTargets(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/transfers', tag: 'finance', summary: 'تحويل نقد من هذا الصندوق إلى صندوق آخر (حركتان مرتبطتان، ليست مصروفاً ولا دخلاً)', auth: 'staff', perm: USE, success: 201, idempotent: true,
    input: body({ id, toBoxId: id, amount: money, currency, note: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional() }),
    handler: async ({ ctx, input }) => transferCash(ctx, input.id, input),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/exchanges', tag: 'finance', summary: 'تصريف عملة داخل الصندوق نفسه (خرج مبلغ بعملة ودخل بدله مبلغ بعملة أخرى) — ليس مصروفاً ولا دخلاً', auth: 'staff', perm: USE, success: 201, idempotent: true,
    input: body({
      id, fromCurrency: currency, fromAmount: money, toCurrency: currency, toAmount: money, place: str(160).nullable().optional(), note: note.nullable().optional(),
      confirmRate: z.boolean().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input: { id: boxId, ...rest } }) => exchangeCash(ctx, boxId, rest),
  }),
  route({
    method: 'POST', path: '/cash-movements/:id/void', tag: 'finance', summary: 'إلغاء حركة صندوق أُدخلت خطأً (قبل التسكير فقط)', auth: 'staff', perm: ['cashbox.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => voidMovement(ctx, input.id, input.reason),
  }),
  route({
    method: 'GET', path: '/cash-sends', tag: 'finance', summary: 'المبالغ التي أرسلتها الإدارة لحاملي الصناديق (المندوب يرى ما أُرسل إليه فقط)', auth: 'staff', perm: USE,
    input: query({ boxId: id.optional(), open: qBool.optional(), limit: qInt.min(1).max(200).optional() }), handler: async ({ ctx, input }) => listCashSends(ctx, input),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/sends', tag: 'finance', summary: 'إرسال مبلغ لحامل الصندوق خارج الطلبات — لا يدخل الرصيد قبل أن يؤكّد استلامه', auth: 'staff', perm: ['cashbox.manage'], success: 201, idempotent: true,
    input: body({ id, amount: money, currency, method: str(160).nullable().optional(), note: note.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional() }),
    handler: async ({ ctx, input }) => {
      const { id: boxId, ...rest } = input;
      return sendCash(ctx, boxId, rest);
    },
  }),
  route({
    method: 'POST', path: '/cash-sends/:id/confirm', tag: 'finance', summary: 'حامل الصندوق يؤكّد استلام المبلغ فيدخل رصيده (مرة واحدة)', auth: 'staff', perm: USE,
    input: body({ id }), handler: async ({ ctx, input }) => confirmCashSend(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/cash-sends/:id/problem', tag: 'finance', summary: 'حامل الصندوق يبلّغ أن المبلغ لم يصل أو وصل مختلفاً', auth: 'staff', perm: USE,
    input: body({ id, note: reason }), handler: async ({ ctx, input }) => reportCashSendProblem(ctx, input.id, input.note),
  }),
  route({
    method: 'POST', path: '/cash-sends/:id/cancel', tag: 'finance', summary: 'إلغاء مبلغ مرسل لم يؤكَّد استلامه', auth: 'staff', perm: ['cashbox.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => cancelCashSend(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/cashboxes/:id/expenses', tag: 'finance', summary: 'مصروف مدفوع نقداً من الصندوق (يسجّله حامل الصندوق ويعتمده المحاسب)', auth: 'staff', perm: USE, success: 201, idempotent: true,
    input: body({
      id, categoryId: id, amount: money, currency, expenseDate: instant.optional(), paidTo: str(160).nullable().optional(), description: str(1000).nullable().optional(),
      receiptAttachmentId: id.nullable().optional(), idempotencyKey: idempotencyKey.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => {
      const { id: boxId, ...rest } = input;
      return recordExpense(ctx, { ...rest, ownerType: 'general', method: 'cash', cashBoxId: boxId });
    },
  }),
];
