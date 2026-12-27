import { D, fromUsd, round, toUsd, type Dec } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Queryable, Tx } from '../db';
import { contains, orderBy, pageOf, paged, Where, requireFx, type PageInput } from '../common';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { assertAttachmentUsable, linkAttachment } from '../files';
import { withIdempotency } from '../idempotency';
import { refreshOrder } from '../orders/status';
import { scopeOrders, visibleOrder, type OrderRow } from '../orders/service';
import { getSetting, loadSettings } from '../settings';
import { loadOrderFinance } from './loaders';
import { boxPaymentMode } from './box-payments';
import { assertBoxWritable, assertCanBookInto, boxOfHolder } from './cashbox';
import { dayRange } from '../dates';

export type PaymentKind = 'deposit' | 'later' | 'delivery_collection' | 'refund';

export interface RecordPaymentInput {
  orderId: string;
  kind: PaymentKind;
  amount: string | number;
  currency: string;
  fxRate?: string | number;
  method?: string;
  reference?: string | null;
  receiptAttachmentId?: string | null;
  receivedBy?: string | null;
  deliveryId?: string | null;
  paidAt?: Date | string;
  note?: string | null;
  idempotencyKey?: string | null;
  legacyRef?: string | null;
  /**
   * the cash box the customer's money went to (a courier's collections go to his own box automatically). Unless the recorder holds that box,
   * the payment waits for the holder to confirm receiving it; without a box it went to the management and waits for the usual approval.
   */
  cashBoxId?: string | null;
}

/** Converts a payment to USD (at the rate in force) and to the order currency (via USD at the order's locked rate). */
export function convertPayment(amount: Dec, payCurrency: string, payFx: Dec, order: { currency: string; fx_rate: string }) {
  const usd = toUsd(amount, payFx, 2);
  const credited = payCurrency === order.currency ? round(amount, 2) : fromUsd(usd, order.fx_rate, 2);
  return { usd, credited };
}

/** Low-level insert shared by the finance UI and the courier flow. Does NOT check permissions. */
export async function insertPayment(
  tx: Tx,
  c: Ctx,
  order: OrderRow,
  input: RecordPaymentInput,
  status: 'pending' | 'approved',
  opts: { allowFxOverride?: boolean; /** the money waits for this box's holder: it is not in the box yet */ confirmBoxId?: string | null } = {},
) {
  const s = await loadSettings(tx);
  const amount = D(input.amount);
  if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
  if (!s.get<string[]>('finance.currencies').includes(input.currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${input.currency} غير مفعّلة`);
  const method = input.method ?? 'cash';
  if (!s.get<string[]>('finance.payment_methods').includes(method)) throw badRequest('INVALID_METHOD', 'طريقة الدفع غير معرّفة في الإعدادات');
  const paidAt = input.paidAt ? new Date(input.paidAt) : c.now();
  if (paidAt.getTime() > c.now().getTime() + 10 * 60_000) throw badRequest('FUTURE_DATE', 'تاريخ الدفعة في المستقبل');
  let fx: string;
  if (input.fxRate != null) {
    if (!opts.allowFxOverride && !can(c.actor, 'fx.manage')) throw forbidden('تحديد سعر الصرف يدوياً يتطلب صلاحية إدارة أسعار الصرف');
    fx = D(input.fxRate).toString();
    if (D(fx).lte(0)) throw badRequest('INVALID_FX', 'سعر الصرف غير صالح');
  } else fx = await requireFx(tx, input.currency, paidAt);
  const { usd, credited } = convertPayment(amount, input.currency, D(fx), order);
  if (credited.lte(0)) throw badRequest('AMOUNT_TOO_SMALL', 'المبلغ صغير جداً بعد التحويل');
  await assertAttachmentUsable({ ...c, tx }, input.receiptAttachmentId);
  const confirmBoxId = opts.confirmBoxId ?? null;
  let boxId = confirmBoxId ? null : input.cashBoxId ?? null;
  if (!boxId && input.kind === 'delivery_collection' && input.receivedBy) {
    const box = await boxOfHolder(tx, input.receivedBy);
    if (box && paidAt.getTime() >= new Date(box.opened_at).getTime()) boxId = box.id;
  }
  if (boxId) await assertBoxWritable(tx, boxId, paidAt);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO payments(order_id, kind, amount, currency, fx_rate, usd_amount, credited_amount, method, reference, receipt_attachment_id, received_by, delivery_id,
                          paid_at, status, approved_by, approved_at, note, legacy_ref, idempotency_key, created_by, cash_box_id, confirm_box_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
    [
      order.id, input.kind, amount.toString(), input.currency, fx, usd.toString(), credited.toString(), method, input.reference ?? null, input.receiptAttachmentId ?? null,
      input.receivedBy ?? null, input.deliveryId ?? null, paidAt, status, status === 'approved' ? c.actor?.id ?? null : null, status === 'approved' ? c.now() : null,
      input.note ?? null, input.legacyRef ?? null, input.idempotencyKey ?? null, c.actor?.id ?? null, boxId, confirmBoxId,
    ],
  );
  await linkAttachment({ ...c, tx }, input.receiptAttachmentId, 'payments', r.rows[0].id);
  return { id: r.rows[0].id, usd, credited };
}

export async function recordPayment(ctx: Ctx, input: RecordPaymentInput) {
  assertCan(ctx, 'payments.record');
  if (input.kind === 'delivery_collection') throw badRequest('COLLECTION_VIA_DELIVERY', 'مبالغ التسليم تُسجَّل من شاشة التوصيل');
  if (input.kind === 'refund') assertCan(ctx, 'payments.approve');
  return withIdempotency(ctx, { scope: 'payment.record', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    // the box before the order: the same lock order as the holder's confirmation and the closing
    const box = input.cashBoxId && input.kind !== 'refund' ? await boxPaymentMode(tx, c, input.cashBoxId) : null;
    const order = await visibleOrder(c, input.orderId, { lock: true });
    if (order.is_draft) throw conflict('IS_DRAFT', 'الطلب مسودة؛ أرسله أولاً');
    if (order.cancelled_at && input.kind !== 'refund') throw conflict('ORDER_CANCELLED', 'الطلب ملغي: يمكن تسجيل استرداد فقط');
    if (input.cashBoxId && !box) await assertCanBookInto(c, tx, input.cashBoxId);
    const sod = await getSetting<boolean>(tx, 'finance.segregation_of_duties');
    if (input.kind === 'refund') {
      const fin = (await loadOrderFinance(tx, [order.id])).get(order.id)!;
      const probe = convertPayment(D(input.amount), input.currency, D(input.fxRate ?? (await requireFx(tx, input.currency, c.now()))), order);
      if (probe.credited.gt(fin.paidApprovedCcy)) throw unprocessable('REFUND_EXCEEDS_PAID', 'مبلغ الاسترداد أكبر من المدفوع المعتمد');
      if (!input.note?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الاسترداد مطلوب في الملاحظة');
    }
    // into a box: only its holder's word counts — not even an approver's. The holder's own entry is that word already.
    const auto = !box?.confirm && !sod && (can(c.actor, 'payments.approve') || !!box?.mine);
    const p = await insertPayment(tx, c, order, input, auto ? 'approved' : 'pending', { confirmBoxId: box?.confirm ? input.cashBoxId : null });
    await refreshOrder(tx, order.id, { actorId: c.actor!.id, now: c.now() });
    return { id: p.id, status: auto ? 'approved' : 'pending', waitsForBox: !!box?.confirm, usd: p.usd.toFixed(2), credited: p.credited.toFixed(2) };
  });
}

async function lockPayment(tx: Queryable, id: string) {
  const p = (await tx.query<any>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!p) throw notFound('الدفعة');
  return p;
}

export async function approvePayment(ctx: Ctx, id: string) {
  assertCan(ctx, 'payments.approve');
  return inTx(ctx, async (tx, c) => {
    const p = await lockPayment(tx, id);
    await visibleOrder(c, p.order_id, { lock: true });
    if (p.status !== 'pending') throw conflict('ALREADY_DECIDED', 'تم البت في الدفعة مسبقاً');
    if (p.confirm_box_id) {
      const holder = (await tx.query<{ name: string | null }>('SELECT u.full_name AS name FROM cash_boxes b LEFT JOIN users u ON u.id = b.holder_id WHERE b.id = $1', [p.confirm_box_id])).rows[0].name;
      throw conflict('WAITS_FOR_BOX', `هذه الدفعة تنتظر تأكيد ${holder ?? 'حامل الصندوق'}: هو من يؤكّد إن وصل المبلغ إلى الصندوق أم لا.`);
    }
    if (p.kind === 'delivery_collection') {
      // the cash is still in the courier's hands until the courier settles it: approving earlier would book it as received
      const open = (
        await tx.query<{ open: string }>(
          `SELECT (p.amount - COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0))::text AS open FROM payments p WHERE p.id = $1`,
          [id],
        )
      ).rows[0].open;
      if (D(open).gt(0)) throw conflict('NOT_SETTLED', 'لا يُعتمد تحصيل المندوب قبل أن يسوّي كامل مبلغه مع المحاسب (استلام النقد من المندوب).');
    }
    if ((await getSetting<boolean>(tx, 'finance.segregation_of_duties')) && p.created_by === c.actor!.id) {
      throw forbidden('لا يمكنك اعتماد دفعة سجّلتها بنفسك (الفصل بين الصلاحيات)');
    }
    await tx.query("UPDATE payments SET status = 'approved', approved_by = $2, approved_at = $3 WHERE id = $1", [id, c.actor!.id, c.now()]);
    await refreshOrder(tx, p.order_id, { actorId: c.actor!.id, now: c.now() });
  });
}

/** Also «إلغاء»: whoever recorded a payment may withdraw it while the box holder has not confirmed it (wrong amount, wrong order). */
export async function rejectPayment(ctx: Ctx, id: string, reason: string) {
  if (!can(ctx.actor, 'payments.approve')) assertCan(ctx, 'payments.record');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الرفض مطلوب');
  return inTx(ctx, async (tx, c) => {
    const p = await lockPayment(tx, id);
    await visibleOrder(c, p.order_id, { lock: true });
    if (!can(c.actor, 'payments.approve') && !(p.confirm_box_id && p.created_by === c.actor!.id)) throw forbidden('يمكنك إلغاء دفعة سجّلتها أنت ولم يؤكّد الصندوق استلامها بعد');
    if (p.status !== 'pending') throw conflict('ALREADY_DECIDED', 'تم البت في الدفعة مسبقاً');
    const settled = (await tx.query("SELECT 1 FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = $1 AND s.status = 'posted'", [id])).rowCount;
    if (settled) throw conflict('IN_SETTLEMENT', 'الدفعة مشمولة بتسوية. أبطل التسوية أولاً.');
    // money that was already counted in a box closing cannot disappear from it
    if (p.cash_box_id) await assertBoxWritable(tx, p.cash_box_id, new Date(p.paid_at));
    await tx.query("UPDATE payments SET status = 'rejected', reject_reason = $2, approved_by = $3, approved_at = $4 WHERE id = $1", [id, reason.trim(), c.actor!.id, c.now()]);
    await refreshOrder(tx, p.order_id, { actorId: c.actor!.id, now: c.now() });
  });
}

/** Void = a reversing entry (the original row is never edited or deleted). */
export async function reversePayment(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'payments.reverse');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب العكس مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const p = await lockPayment(tx, id);
    await visibleOrder(c, p.order_id, { lock: true });
    if (p.entry_kind !== 'payment') throw conflict('IS_REVERSAL', 'لا يمكن عكس قيد عكسي');
    if (p.status !== 'approved') throw conflict('NOT_APPROVED', 'يمكن عكس الدفعات المعتمدة فقط؛ ارفض الدفعة المعلّقة بدلاً من ذلك');
    if (p.reversed_at) throw conflict('ALREADY_REVERSED', 'الدفعة معكوسة مسبقاً');
    const settled = (await tx.query("SELECT 1 FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = $1 AND s.status = 'posted'", [id])).rowCount;
    if (p.cash_box_id) await assertBoxWritable(tx, p.cash_box_id, c.now());
    if (settled) throw conflict('IN_SETTLEMENT', 'الدفعة مشمولة بتسوية مندوب. أبطل التسوية أولاً (تعود الدفعة إلى «بانتظار الاعتماد»)، ثم ارفضها إن كانت خاطئة.');
    const r = await tx.query<{ id: string }>(
      `INSERT INTO payments(order_id, kind, entry_kind, reverses_payment_id, amount, currency, fx_rate, usd_amount, credited_amount, method, reference, paid_at, status,
                            approved_by, approved_at, note, created_by, cash_box_id)
       VALUES ($1,$2,'reversal',$3,$4,$5,$6,$7,$8,$9,$10,$11,'approved',$12,$11,$13,$12,$14) RETURNING id`,
      [p.order_id, p.kind, id, p.amount, p.currency, p.fx_rate, p.usd_amount, p.credited_amount, p.method, p.reference, c.now(), c.actor!.id, reason.trim(), p.cash_box_id ?? null],
    );
    await tx.query('UPDATE payments SET reversed_at = $2 WHERE id = $1', [id, c.now()]);
    await audit(c, { action: 'payment.reverse', entityType: 'payments', entityId: id, after: { reversalId: r.rows[0].id }, reason });
    await refreshOrder(tx, p.order_id, { actorId: c.actor!.id, now: c.now() });
    return { reversalId: r.rows[0].id };
  });
}

export interface PaymentFilters extends PageInput {
  orderId?: string;
  status?: string;
  kind?: string;
  method?: string;
  receivedBy?: string;
  q?: string;
  from?: string;
  to?: string;
  sort?: string;
  dir?: string;
}

export async function listPayments(ctx: Ctx, f: PaymentFilters = {}) {
  assertCan(ctx, 'payments.view');
  const pg = pageOf(f);
  const w = new Where();
  scopeOrders(ctx, w, 'o');
  if (f.orderId) w.add('p.order_id = ?', f.orderId);
  if (f.status) w.add('p.status = ?', f.status);
  if (f.kind) w.add('p.kind = ?', f.kind);
  if (f.method) w.add('p.method = ?', f.method);
  if (f.receivedBy) w.add('p.received_by = ?', f.receivedBy);
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('p.paid_at >= ?', range.lo);
  if (range.hi) w.add('p.paid_at < ?', range.hi);
  if (f.q?.trim()) {
    const t = contains(f.q);
    w.add(`(o.ref ILIKE ${w.p(t)} OR c.full_name ILIKE ${w.p(t)} OR p.reference ILIKE ${w.p(t)})`);
  }
  const q = reader(ctx);
  const from = 'FROM payments p JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = o.customer_id LEFT JOIN users r ON r.id = p.received_by LEFT JOIN users cb ON cb.id = p.created_by LEFT JOIN cash_boxes bx ON bx.id = p.confirm_box_id LEFT JOIN users bh ON bh.id = bx.holder_id LEFT JOIN users ab ON ab.id = p.approved_by';
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n ${from} ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { paid: 'p.paid_at', amount: 'p.usd_amount', created: 'p.created_at' }, 'p.paid_at');
  const rows = (
    await q.query<any>(
      `SELECT p.id, p.order_id, o.ref AS order_ref, c.full_name AS customer_name, p.kind, p.entry_kind, p.reverses_payment_id, p.amount::text, p.currency, p.fx_rate::text,
              p.usd_amount::text, p.credited_amount::text, o.currency AS order_currency, p.method, p.reference, p.status, p.paid_at, p.reversed_at, p.note, p.reject_reason,
              p.receipt_attachment_id, r.full_name AS received_by_name, p.received_by, cb.full_name AS created_by_name, p.created_by, p.delivery_id,
              p.confirm_box_id, p.box_problem_note, bx.name AS box_name, bh.full_name AS box_holder_name, CASE WHEN p.boxed_at IS NOT NULL THEN ab.full_name END AS box_confirmed_by,
              CASE WHEN p.kind = 'delivery_collection' AND p.entry_kind = 'payment' THEN COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0)::text END AS settled_amount
         ${from} ${w.sql} ORDER BY ${order}, p.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}
