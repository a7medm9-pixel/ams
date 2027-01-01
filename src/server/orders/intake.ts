import { deriveTrackingToken, formatTrackingToken } from '../crypto';
import type { Ctx } from '../ctx';
import { badRequest } from '../errors';
import { recordPayment } from '../finance/payments';
import { withIdempotency } from '../idempotency';
import { createOrder, type CreateOrderInput } from './service';
import { refreshOrder } from './status';

export interface IntakeDeposit {
  amount: string | number;
  currency: string;
  method?: string;
  reference?: string | null;
  note?: string | null;
  receiptAttachmentId?: string | null;
  /** where the money went: a cash box (its holder confirms it), or none = straight to the management */
  cashBoxId?: string | null;
}

/**
 * The new-order screen: the order and, when the customer already paid, their deposit with its receipt. Both are saved or neither is, and a
 * repeated send (slow network, double tap) returns the first order instead of a second one with a second payment.
 */
export async function placeOrder(ctx: Ctx, input: CreateOrderInput & { deposit?: IntakeDeposit | null; idempotencyKey?: string | null }) {
  const { deposit, idempotencyKey, ...order } = input;
  if (deposit && !order.submit) throw badRequest('DEPOSIT_NEEDS_SUBMIT', 'العربون يُسجَّل مع إرسال الطلب، لا مع المسودة');
  const r = await withIdempotency(ctx, { scope: 'order.create', key: idempotencyKey, payload: { ...order, deposit } }, async (tx, c) => {
    const o = await createOrder(c, order);
    if (!deposit) return { id: o.id, ref: o.ref, payment: null };
    const p = await recordPayment(c, { ...deposit, orderId: o.id, kind: 'deposit' });
    if (order.depositRequired == null) {
      // no deposit was named: what the customer paid is what was agreed, not the suggested third
      await tx.query('UPDATE orders SET deposit_required = $2 WHERE id = $1', [o.id, p.credited]);
      await refreshOrder(tx, o.id, { actorId: c.actor!.id, now: c.now() });
    }
    return { id: o.id, ref: o.ref, payment: { id: p.id, status: p.status } };
  });
  return { ...r, trackingToken: formatTrackingToken(deriveTrackingToken(r.id, 1)) }; // derived, so the secret is never kept with the key
}
