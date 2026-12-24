/**
 * Money the management sends to a box holder outside of any order (the owner in the UAE → the Damascus cashier).
 *
 * The box balance does not move when the money is sent. The holder confirms receiving it; only then is one `owner_deposit` movement
 * booked, dated at that moment. While it is unanswered (or the holder reported a problem) it is "open": the holder is asked to
 * confirm it and the management sees that it was not confirmed. Only the holder can confirm — never the sender on their behalf.
 */
import { D } from '@/lib/money';
import { nextRef, requireFx } from '../common';
import { assertCan, audit, inTx, reader, type Ctx } from '../ctx';
import type { Tx } from '../db';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { withIdempotency } from '../idempotency';
import { isActiveUserWith } from '../rbac';
import { loadSettings } from '../settings';
import { assertBoxWritable, insertMovement, isManager, loadBox } from './cashbox';

export type CashSendStatus = 'pending' | 'problem' | 'received' | 'cancelled';

interface SendRow {
  id: string;
  ref: string;
  box_id: string;
  holder_id: string;
  amount: string;
  currency: string;
  method: string | null;
  note: string | null;
  status: CashSendStatus;
  sent_by: string;
}

export interface SendCashInput {
  amount: string | number;
  currency: string;
  method?: string | null;
  note?: string | null;
  idempotencyKey?: string | null;
}

/** The management records money sent to the holder of a box. Nothing enters the box yet. */
export async function sendCash(ctx: Ctx, boxId: string, input: SendCashInput) {
  assertCan(ctx, 'cashbox.manage');
  return withIdempotency(ctx, { scope: 'cashbox.send', key: input.idempotencyKey, payload: { boxId, ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const b = await loadBox(tx, boxId, true);
    if (!b.is_active) throw conflict('BOX_INACTIVE', 'الصندوق موقوف');
    if (!b.holder_id) throw unprocessable('NO_HOLDER', 'حدّد أولاً مع من الصندوق: هو من يؤكّد الاستلام');
    if (b.holder_id === c.actor!.id) throw badRequest('OWN_BOX', 'هذا صندوقك أنت: سجّل المبلغ «إيداع في الصندوق»');
    // otherwise the money would wait for a confirmation nobody can give
    if (!(await isActiveUserWith(tx, b.holder_id, 'cashbox.use')) && !(await isActiveUserWith(tx, b.holder_id, 'cashbox.manage'))) {
      throw unprocessable('HOLDER_CANNOT_CONFIRM', 'حامل الصندوق موقوف أو بلا صلاحية «صندوقه»، فلا يستطيع تأكيد الاستلام');
    }
    const amount = D(input.amount);
    if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
    if (!(await loadSettings(tx)).get<string[]>('finance.currencies').includes(input.currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${input.currency} غير مفعّلة`);
    await requireFx(tx, input.currency, c.now()); // a missing rate must stop the sender now, not the holder later
    const ref = await nextRef(tx, 'SND', 'cash_send', c.now());
    const id = (
      await tx.query<{ id: string }>(
        `INSERT INTO cash_sends(ref, box_id, holder_id, amount, currency, method, note, sent_by, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [ref, boxId, b.holder_id, amount.toString(), input.currency, input.method?.trim() || null, input.note?.trim() || null, c.actor!.id, c.now()],
      )
    ).rows[0].id;
    await audit(c, { action: 'cash_send.create', entityType: 'cash_sends', entityId: id, after: { ref, box: b.name, amount: amount.toString(), currency: input.currency } });
    return { id, ref };
  });
}

/** Locks the box, then the send (same order everywhere), and hides both from anyone who is neither a manager nor the holder. */
async function lockSend(tx: Tx, c: Ctx, id: string) {
  const at = (await tx.query<{ box_id: string }>('SELECT box_id FROM cash_sends WHERE id = $1', [id])).rows[0];
  if (!at) throw notFound('المبلغ');
  const box = await loadBox(tx, at.box_id, true);
  const s = (await tx.query<SendRow>('SELECT * FROM cash_sends WHERE id = $1 FOR UPDATE', [id])).rows[0];
  const holder = !!c.actor && box.holder_id === c.actor.id && s.holder_id === c.actor.id;
  if (!holder && !isManager(c)) throw notFound('المبلغ');
  return { box, s, holder };
}

function assertOpen(s: SendRow) {
  if (s.status === 'received') throw conflict('ALREADY_RECEIVED', 'تأكّد استلام هذا المبلغ مسبقاً ونزل بالرصيد');
  if (s.status === 'cancelled') throw conflict('SEND_CANCELLED', 'أُلغي هذا المبلغ من الإدارة');
}

const onlyHolder = () => forbidden('حامل الصندوق وحده يؤكّد الاستلام');

/** «استلمت المبلغ»: the holder has the money in hand. It enters the box now, once. */
export async function confirmCashSend(ctx: Ctx, id: string) {
  return inTx(ctx, async (tx, c) => {
    const { box, s, holder } = await lockSend(tx, c, id);
    if (!holder) throw onlyHolder();
    assertOpen(s);
    await assertBoxWritable(tx, box.id, c.now());
    const sender = (await tx.query<{ full_name: string }>('SELECT full_name FROM users WHERE id = $1', [s.sent_by])).rows[0].full_name;
    const movementId = await insertMovement(tx, c, box.id, {
      kind: 'owner_deposit', amount: s.amount, currency: s.currency, recipient: `من ${sender}`, note: [s.method, s.note].filter(Boolean).join(' — ') || null,
    });
    await tx.query("UPDATE cash_sends SET status = 'received', answered_at = $2, movement_id = $3 WHERE id = $1", [id, c.now(), movementId]);
    await audit(c, { action: 'cash_send.receive', entityType: 'cash_sends', entityId: id, after: { ref: s.ref, movementId } });
    return { id, movementId };
  });
}

/** «في مشكلة»: it did not arrive, or the amount is different. It stays open for the management to follow up. */
export async function reportCashSendProblem(ctx: Ctx, id: string, note: string) {
  if (!note?.trim()) throw badRequest('REASON_REQUIRED', 'اكتب ما المشكلة');
  return inTx(ctx, async (tx, c) => {
    const { s, holder } = await lockSend(tx, c, id);
    if (!holder) throw onlyHolder();
    assertOpen(s);
    await tx.query("UPDATE cash_sends SET status = 'problem', answered_at = $2, answer_note = $3 WHERE id = $1", [id, c.now(), note.trim()]);
    await audit(c, { action: 'cash_send.problem', entityType: 'cash_sends', entityId: id, reason: note.trim(), after: { ref: s.ref } });
    return { ok: true };
  });
}

/** The management withdraws money that was not confirmed (entered by mistake, wrong amount, came back). */
export async function cancelCashSend(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'cashbox.manage');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'السبب مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const { s, holder } = await lockSend(tx, c, id);
    // a holder who also manages boxes must not make the reminder disappear on their own
    if (holder) throw forbidden('المبلغ مرسل إليك: أكّد استلامه أو اضغط «في مشكلة». الإلغاء لمن أرسله');
    assertOpen(s);
    await tx.query("UPDATE cash_sends SET status = 'cancelled', cancelled_by = $2, cancelled_at = $3, cancel_reason = $4 WHERE id = $1", [id, c.actor!.id, c.now(), reason.trim()]);
    await audit(c, { action: 'cash_send.cancel', entityType: 'cash_sends', entityId: id, reason, after: { ref: s.ref } });
    return { ok: true };
  });
}

/** Sends to follow up: every box for the management, only their own for a holder. Unanswered first come first. */
export async function listCashSends(ctx: Ctx, f: { boxId?: string; open?: boolean; limit?: number } = {}) {
  const me = ctx.actor?.id ?? null;
  const rows = (
    await reader(ctx).query<any>(
      `SELECT s.*, b.name AS box_name, h.full_name AS holder_name, u.full_name AS sender_name, k.full_name AS canceller_name
         FROM cash_sends s JOIN cash_boxes b ON b.id = s.box_id JOIN users h ON h.id = s.holder_id JOIN users u ON u.id = s.sent_by LEFT JOIN users k ON k.id = s.cancelled_by
        WHERE ($1::boolean OR (s.holder_id = $2 AND b.holder_id = $2)) AND ($3::uuid IS NULL OR s.box_id = $3) AND (NOT $4::boolean OR s.status IN ('pending','problem'))
        ORDER BY (s.status IN ('pending','problem')) DESC, CASE WHEN s.status IN ('pending','problem') THEN s.sent_at END, s.sent_at DESC
        LIMIT $5`,
      [isManager(ctx), me, f.boxId ?? null, !!f.open, Math.min(Math.max(f.limit ?? 50, 1), 200)],
    )
  ).rows;
  return rows.map((r) => ({
    id: r.id as string, ref: r.ref as string, boxId: r.box_id as string, boxName: r.box_name as string, holderId: r.holder_id as string, holderName: r.holder_name as string,
    amount: D(r.amount).toFixed(2), currency: r.currency as string, method: r.method as string | null, note: r.note as string | null, status: r.status as CashSendStatus,
    sentAt: r.sent_at as Date, senderName: r.sender_name as string, answeredAt: r.answered_at as Date | null, answerNote: r.answer_note as string | null,
    cancelledAt: r.cancelled_at as Date | null, cancelledBy: r.canceller_name as string | null, cancelReason: r.cancel_reason as string | null,
    /** a reported problem, or no answer for a day: shown in red to the management */
    late: r.status === 'problem' || (r.status === 'pending' && ctx.now().getTime() - new Date(r.sent_at).getTime() > 86400_000),
    canConfirm: r.holder_id === me && (r.status === 'pending' || r.status === 'problem'),
  }));
}
