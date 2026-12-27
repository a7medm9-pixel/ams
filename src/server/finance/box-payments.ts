/**
 * Customer payments handed to a cash box («صندوق الشام»): whoever records one (sales, the accountant, even the owner) only says that the
 * customer paid into the box. The holder of the box answers whether the money really arrived.
 *
 *   «استلمت المبلغ»  → the payment is approved and enters the box, dated at that moment, in one step
 *   «لم أستلمه»      → it stays waiting with the holder's note, visible to whoever recorded it and to the management
 *
 * Nobody answers for the holder. While it waits it counts neither for the order nor in the box balance / closing.
 */
import { D } from '@/lib/money';
import { assertCan, audit, inTx, reader, type Ctx } from '../ctx';
import type { Queryable, Tx } from '../db';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { refreshOrder } from '../orders/status';
import { isActiveUserWith } from '../rbac';
import { getSetting } from '../settings';
import { assertBoxWritable, assertCanBookInto, isManager, loadBox } from './cashbox';

/** Can this person answer for a box they hold? Otherwise a payment would wait for a confirmation nobody can give. */
const canAnswer = async (q: Queryable, userId: string) => (await isActiveUserWith(q, userId, 'cashbox.use')) || (await isActiveUserWith(q, userId, 'cashbox.manage'));

/**
 * Where a customer's payment may be said to have arrived: the active boxes whose holder can confirm it.
 * Names only (no balances): anyone who records payments has to choose one.
 */
export async function paymentBoxes(ctx: Ctx) {
  assertCan(ctx, 'payments.record');
  const q = reader(ctx);
  const rows = (
    await q.query<{ id: string; name: string; holder_id: string; holder_name: string }>(
      'SELECT b.id, b.name, b.holder_id, u.full_name AS holder_name FROM cash_boxes b JOIN users u ON u.id = b.holder_id WHERE b.is_active AND u.is_active ORDER BY b.opened_at, b.name',
    )
  ).rows;
  const out: { id: string; name: string; holderName: string; mine: boolean }[] = [];
  for (const b of rows) if (await canAnswer(q, b.holder_id)) out.push({ id: b.id, name: b.name, holderName: b.holder_name, mine: b.holder_id === ctx.actor!.id });
  return out;
}

/**
 * How a payment (never a refund) recorded into a box is booked: `confirm` = it waits for the holder; otherwise the recorder is the holder
 * (the money is in their own hands), or the box has no holder and a manager keeps it.
 */
export async function boxPaymentMode(tx: Tx, c: Ctx, boxId: string): Promise<{ confirm: boolean; mine: boolean }> {
  const b = await loadBox(tx, boxId, true); // the holder and the activity of the box must not change under us
  if (!b.is_active) throw conflict('BOX_INACTIVE', 'الصندوق موقوف');
  if (!b.holder_id) {
    await assertCanBookInto(c, tx, boxId);
    return { confirm: false, mine: false };
  }
  if (b.holder_id === c.actor!.id) return { confirm: false, mine: true };
  if (!(await canAnswer(tx, b.holder_id))) throw unprocessable('HOLDER_CANNOT_CONFIRM', 'حامل الصندوق موقوف أو بلا صلاحية «صندوقه»، فلا يستطيع تأكيد الاستلام');
  return { confirm: true, mine: false };
}

interface WaitingRow {
  id: string;
  order_id: string;
  amount: string;
  currency: string;
  status: 'pending' | 'approved' | 'rejected';
  cash_box_id: string | null;
  created_by: string | null;
}

/** Locks the box, then the payment, then its order; hides them from anyone who is neither a manager nor the holder. */
async function lockForAnswer(tx: Tx, c: Ctx, id: string) {
  const at = (await tx.query<{ confirm_box_id: string | null }>('SELECT confirm_box_id FROM payments WHERE id = $1', [id])).rows[0];
  if (!at?.confirm_box_id) throw notFound('الدفعة');
  const box = await loadBox(tx, at.confirm_box_id, true);
  const holder = !!c.actor && box.holder_id === c.actor.id;
  if (!holder && !isManager(c)) throw notFound('الدفعة');
  if (!holder) throw forbidden('حامل الصندوق وحده يؤكّد إن وصل المبلغ أم لا');
  const p = (await tx.query<WaitingRow>('SELECT id, order_id, amount::text AS amount, currency, status, cash_box_id, created_by FROM payments WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (p.status === 'approved') throw conflict('ALREADY_RECEIVED', 'تأكّد استلام هذه الدفعة مسبقاً ونزلت بالرصيد');
  if (p.status === 'rejected') throw conflict('PAYMENT_WITHDRAWN', 'أُلغيت هذه الدفعة');
  await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [p.order_id]);
  return { box, p };
}

/** «استلمت المبلغ»: approves the customer's payment and puts it in the box, once. */
export async function confirmBoxPayment(ctx: Ctx, id: string) {
  return inTx(ctx, async (tx, c) => {
    const { box, p } = await lockForAnswer(tx, c, id);
    if (p.created_by === c.actor!.id && (await getSetting<boolean>(tx, 'finance.segregation_of_duties'))) {
      throw forbidden('لا يمكنك اعتماد دفعة سجّلتها بنفسك (الفصل بين الصلاحيات)');
    }
    await assertBoxWritable(tx, box.id, c.now());
    await tx.query("UPDATE payments SET status = 'approved', approved_by = $2, approved_at = $3, cash_box_id = $4, boxed_at = $3 WHERE id = $1", [id, c.actor!.id, c.now(), box.id]);
    await audit(c, { action: 'payment.box_receive', entityType: 'payments', entityId: id, after: { box: box.name, amount: p.amount, currency: p.currency } });
    await refreshOrder(tx, p.order_id, { actorId: c.actor!.id, now: c.now() });
    return { id };
  });
}

/** «لم أستلمه»: nothing arrived, or another amount. It keeps waiting, and the people who recorded it see the note. */
export async function reportBoxPaymentMissing(ctx: Ctx, id: string, note: string) {
  if (!note?.trim()) throw badRequest('REASON_REQUIRED', 'اكتب ما حصل');
  return inTx(ctx, async (tx, c) => {
    const { box } = await lockForAnswer(tx, c, id);
    await tx.query('UPDATE payments SET box_problem_at = $2, box_problem_note = $3 WHERE id = $1', [id, c.now(), note.trim()]);
    await audit(c, { action: 'payment.box_missing', entityType: 'payments', entityId: id, reason: note.trim(), after: { box: box.name } });
    return { ok: true };
  });
}

/** Payments waiting for the holder's answer: every box for the management, only their own for a holder. The oldest come first. */
export async function listBoxPayments(ctx: Ctx, f: { boxId?: string } = {}) {
  const me = ctx.actor?.id ?? null;
  const rows = (
    await reader(ctx).query<any>(
      `SELECT p.id, p.order_id, o.ref AS order_ref, cu.full_name AS customer_name, p.kind, p.amount, p.currency, p.method, p.reference, p.note, p.receipt_attachment_id, p.paid_at, p.created_at,
              p.box_problem_at, p.box_problem_note, b.id AS box_id, b.name AS box_name, b.holder_id, h.full_name AS holder_name, r.full_name AS recorded_by
         FROM payments p JOIN orders o ON o.id = p.order_id JOIN customers cu ON cu.id = o.customer_id JOIN cash_boxes b ON b.id = p.confirm_box_id
              LEFT JOIN users h ON h.id = b.holder_id LEFT JOIN users r ON r.id = p.created_by
        WHERE p.status = 'pending' AND ($1::boolean OR b.holder_id = $2) AND ($3::uuid IS NULL OR b.id = $3)
        ORDER BY p.created_at, p.id LIMIT 200`,
      [isManager(ctx), me, f.boxId ?? null],
    )
  ).rows;
  return rows.map((r) => ({
    id: r.id as string, orderId: r.order_id as string, orderRef: r.order_ref as string, customerName: r.customer_name as string, kind: r.kind as string,
    amount: D(r.amount).toFixed(2), currency: r.currency as string, method: r.method as string, reference: r.reference as string | null, note: r.note as string | null,
    receiptAttachmentId: r.receipt_attachment_id as string | null, paidAt: r.paid_at as Date, recordedAt: r.created_at as Date, recordedBy: r.recorded_by as string | null,
    problemAt: r.box_problem_at as Date | null, problemNote: r.box_problem_note as string | null,
    boxId: r.box_id as string, boxName: r.box_name as string, holderName: r.holder_name as string | null,
    /** the holder said it did not arrive, or gave no answer for a day: the management is told */
    late: !!r.box_problem_at || ctx.now().getTime() - new Date(r.created_at).getTime() > 86400_000,
    canConfirm: r.holder_id === me,
  }));
}
