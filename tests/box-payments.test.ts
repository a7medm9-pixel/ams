import { beforeAll, describe, expect, it } from 'vitest';
import { boxBalances, boxDetail, closeBox, closingPreview, saveBox } from '@/server/finance/cashbox';
import { confirmBoxPayment, listBoxPayments, paymentBoxes, reportBoxPaymentMissing } from '@/server/finance/box-payments';
import { approvePayment, listPayments, recordPayment, rejectPayment, reversePayment } from '@/server/finance/payments';
import { entityVisible } from '@/server/files';
import { getOrder } from '@/server/orders/service';
import { runTaskRules } from '@/server/ops/tasks';
import { setSetting } from '@/server/settings';
import { mkOrder } from './flow-helpers';
import { world, type World } from './helpers';

/** A customer's payment that went to the Damascus box counts only once the holder of the box says it arrived. */
let w: World;
let box: string;
let orderId: string;
const bal = async (id = box, cur = 'USD') => (await boxBalances(w.db, id)).find((b) => b.currency === cur)?.balance ?? '0.00';
const row = async (id: string) => (await w.db.query<any>('SELECT * FROM payments WHERE id = $1', [id])).rows[0];
const paid = async () => Number(((await getOrder(w.admin, orderId)) as any).finance.paid);
const pay = (ctx = w.sales, amount = '40', extra: Record<string, unknown> = {}) =>
  recordPayment(ctx, { orderId, kind: 'deposit', amount, currency: 'USD', method: 'cash', cashBoxId: box, ...extra } as any);

beforeAll(async () => {
  w = await world();
  box = (await saveBox(w.accountant, { name: 'صندوق الشام', holderId: w.ids.courier, opening: [{ currency: 'USD', amount: '100' }] })).id;
  orderId = (await mkOrder(w, { items: [{ qty: 1, sell: '500' }] })).orderId;
}, 60_000);

describe('a customer payment waits for the holder of the box', () => {
  let first: string;

  it('whoever records it chooses the box by name; the balance is not told', async () => {
    expect(await paymentBoxes(w.sales)).toEqual([{ id: box, name: 'صندوق الشام', holderName: expect.any(String), mine: false }]);
    await expect(paymentBoxes(w.courier)).rejects.toMatchObject({ status: 403 });
  });

  it('recorded by sales: it counts neither for the order nor in the box', async () => {
    const p = await pay();
    first = p.id;
    expect(p).toMatchObject({ status: 'pending', waitsForBox: true });
    expect(await row(first)).toMatchObject({ status: 'pending', cash_box_id: null, confirm_box_id: box });
    expect(await bal()).toBe('100.00');
    expect(await paid()).toBe(0);
    expect((await boxDetail(w.courier, box)).ledger.some((r) => r.id === first)).toBe(false);
    const pv = await closingPreview(w.courier, box);
    expect(pv.expected.find((x) => x.currency === 'USD')!.balance).toBe('100.00');
    expect(pv.waitingPayments).toEqual([{ currency: 'USD', amount: '40.00', count: 1 }]);
  });

  it('the holder sees what to answer; the management sees it; strangers do not', async () => {
    expect((await listBoxPayments(w.courier))[0]).toMatchObject({ id: first, amount: '40.00', canConfirm: true, late: false });
    expect((await listBoxPayments(w.admin))[0]).toMatchObject({ id: first, canConfirm: false });
    expect(await listBoxPayments(w.courier2)).toEqual([]);
    expect(await listBoxPayments(w.sales)).toEqual([]);
    // the transfer slip: the holder may open it, another courier may not
    expect(await entityVisible(w.db, w.courier, 'payments', first)).toBe(true);
    expect(await entityVisible(w.db, w.courier2, 'payments', first)).toBe(false);
  });

  it('nobody answers for the holder — neither the admin nor the accountant, by any route', async () => {
    await expect(approvePayment(w.admin, first)).rejects.toMatchObject({ code: 'WAITS_FOR_BOX' });
    await expect(approvePayment(w.accountant, first)).rejects.toMatchObject({ code: 'WAITS_FOR_BOX' });
    await expect(confirmBoxPayment(w.admin, first)).rejects.toMatchObject({ status: 403 });
    await expect(reportBoxPaymentMissing(w.accountant, first, 'لم يصل')).rejects.toMatchObject({ status: 403 });
    await expect(confirmBoxPayment(w.courier2, first)).rejects.toMatchObject({ status: 404 });
    await expect(confirmBoxPayment(w.sales, first)).rejects.toMatchObject({ status: 404 });
    // the database itself refuses an approval that does not put the money in the box
    await expect(w.db.query("UPDATE payments SET status = 'approved' WHERE id = $1", [first])).rejects.toThrow();
    expect(await bal()).toBe('100.00');
  });

  it('«استلمت المبلغ» approves it and puts it in the box, once', async () => {
    const r = await Promise.allSettled([confirmBoxPayment(w.courier, first), confirmBoxPayment(w.courier, first)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await bal()).toBe('140.00');
    expect(await paid()).toBe(40);
    expect(await row(first)).toMatchObject({ status: 'approved', cash_box_id: box, approved_by: w.ids.courier });
    expect(await listBoxPayments(w.courier)).toEqual([]);
    const l = (await boxDetail(w.courier, box)).ledger.find((x) => x.id === first)!;
    expect(l).toMatchObject({ label: 'عربون', amount: '40.00', status: 'approved' });
    const mine = (await listPayments(w.sales, { orderId })).rows.find((x: any) => x.id === first);
    expect(mine.box_confirmed_by).toBe(l.by);
    await expect(confirmBoxPayment(w.courier, first)).rejects.toMatchObject({ code: 'ALREADY_RECEIVED' });
    await expect(reportBoxPaymentMissing(w.courier, first, 'تراجعت')).rejects.toMatchObject({ code: 'ALREADY_RECEIVED' });
    // it cannot be moved to another box or out of it behind the holder's back
    await expect(w.db.query('UPDATE payments SET boxed_at = now() WHERE id = $1', [first])).rejects.toThrow();
  });

  it('«لم أستلمه» leaves it waiting with the note; it may still arrive', async () => {
    const p = await pay(w.sales, '25');
    await expect(reportBoxPaymentMissing(w.courier, p.id, '  ')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await reportBoxPaymentMissing(w.courier, p.id, 'لم يصل شيء بعد');
    expect((await listBoxPayments(w.admin))[0]).toMatchObject({ id: p.id, late: true, problemNote: 'لم يصل شيء بعد' });
    expect((await listPayments(w.sales, { orderId })).rows.find((x: any) => x.id === p.id)).toMatchObject({ status: 'pending', box_problem_note: 'لم يصل شيء بعد' });
    expect(await bal()).toBe('140.00');
    await runTaskRules(w.db); // at once: whoever recorded it is told
    const t = (await w.db.query<any>('SELECT assignee_id, order_id FROM tasks WHERE dedupe_key = $1', [`box_payment_unconfirmed:${p.id}:problem`])).rows[0];
    expect(t).toMatchObject({ assignee_id: w.ids.sales, order_id: orderId });
    await confirmBoxPayment(w.courier, p.id);
    expect(await bal()).toBe('165.00');
    await runTaskRules(w.db);
    expect((await w.db.query<any>('SELECT status FROM tasks WHERE dedupe_key = $1', [`box_payment_unconfirmed:${p.id}:problem`])).rows[0].status).toBe('done');
  });

  it('a wrong entry is withdrawn by whoever recorded it, only before the confirmation', async () => {
    const p = await pay(w.sales, '400');
    await expect(rejectPayment(w.sales2, p.id, 'خطأ')).rejects.toMatchObject({ status: 404 });
    await rejectPayment(w.sales, p.id, 'المبلغ 40 وليس 400');
    await expect(confirmBoxPayment(w.courier, p.id)).rejects.toMatchObject({ code: 'PAYMENT_WITHDRAWN' });
    await expect(rejectPayment(w.sales, first, 'خطأ')).rejects.toMatchObject({ code: 'ALREADY_DECIDED' });
    // money sent to the management is not hers to withdraw, and not the holder's to confirm
    const m = await pay(w.sales, '10', { cashBoxId: null });
    expect(m).toMatchObject({ status: 'pending', waitsForBox: false });
    await expect(rejectPayment(w.sales, m.id, 'خطأ')).rejects.toMatchObject({ status: 403 });
    await expect(confirmBoxPayment(w.courier, m.id)).rejects.toMatchObject({ status: 404 });
    expect(await listBoxPayments(w.courier)).toEqual([]);
    await approvePayment(w.accountant, m.id);
    expect(await bal()).toBe('165.00');
  });

  it('the owner and the accountant wait for the holder too; the holder’s own entry is already the answer', async () => {
    const p = await pay(w.admin, '5');
    expect(p).toMatchObject({ status: 'pending', waitsForBox: true });
    await rejectPayment(w.admin, p.id, 'تجربة');
    const mine = (await saveBox(w.admin, { name: 'مع المحاسبة', holderId: w.ids.accountant })).id;
    const q = await pay(w.accountant, '7', { cashBoxId: mine });
    expect(q).toMatchObject({ status: 'approved', waitsForBox: false });
    expect(await bal(mine)).toBe('7.00');
    expect((await paymentBoxes(w.accountant)).map((b) => b.mine)).toEqual([false, true]);
  });

  it('a day without an answer: the holder gets a task and the management sees it as late', async () => {
    const p = await pay(w.sales, '30');
    const key = `box_payment_unconfirmed:${p.id}:pending`;
    await runTaskRules(w.db, new Date(Date.now() + 23 * 3600_000));
    expect((await w.db.query('SELECT 1 FROM tasks WHERE dedupe_key = $1', [key])).rowCount).toBe(0);
    await runTaskRules(w.db, new Date(Date.now() + 25 * 3600_000));
    expect((await w.db.query<any>('SELECT assignee_id, status FROM tasks WHERE dedupe_key = $1', [key])).rows[0]).toEqual({ assignee_id: w.ids.courier, status: 'open' });
    // not the accountant's approval task as well
    expect((await w.db.query('SELECT 1 FROM tasks WHERE dedupe_key = $1', [`payment_pending_approval:${p.id}`])).rowCount).toBe(0);
    expect((await listBoxPayments({ ...w.admin, now: () => new Date(Date.now() + 25 * 3600_000) }))[0].late).toBe(true);
    // the box keeps someone who can answer
    await expect(saveBox(w.accountant, { id: box, name: 'صندوق الشام', holderId: null })).rejects.toMatchObject({ code: 'HAS_WAITING_PAYMENTS' });
    await expect(saveBox(w.accountant, { id: box, name: 'صندوق الشام', holderId: w.ids.courier, isActive: false })).rejects.toMatchObject({ code: 'HAS_WAITING_PAYMENTS' });
    // recorded before a closing and confirmed after it: it belongs to the new period, and the closed one stays as counted
    await closeBox(w.courier, box, { counted: [{ currency: 'USD', amount: '165' }] });
    await confirmBoxPayment(w.courier, p.id);
    expect(await bal()).toBe('195.00');
    expect((await closingPreview(w.courier, box)).activity.collections).toEqual([{ currency: 'USD', amount: '30.00' }]);
    await reversePayment(w.accountant, p.id, 'دفعة مكررة');
    expect(await bal()).toBe('165.00');
  });

  it('a holder who cannot sign in to answer is refused at once; separation of duties also binds the box', async () => {
    await w.db.query('UPDATE users SET is_active = false WHERE id = $1', [w.ids.courier]);
    await expect(pay()).rejects.toMatchObject({ code: 'HOLDER_CANNOT_CONFIRM' });
    expect((await paymentBoxes(w.sales)).map((b) => b.id)).not.toContain(box);
    await w.db.query('UPDATE users SET is_active = true WHERE id = $1', [w.ids.courier]);
    // recorded by someone who then took the box over: with separation of duties somebody else has to answer
    const p = await pay(w.accountant, '9');
    await setSetting(w.admin, 'finance.segregation_of_duties', true);
    await w.db.query('UPDATE cash_boxes SET is_active = false WHERE holder_id = $1', [w.ids.accountant]);
    await w.db.query('UPDATE cash_boxes SET holder_id = $2 WHERE id = $1', [box, w.ids.accountant]);
    await expect(confirmBoxPayment(w.accountant, p.id)).rejects.toMatchObject({ status: 403 });
    await setSetting(w.admin, 'finance.segregation_of_duties', false);
    await confirmBoxPayment(w.accountant, p.id);
    expect(await bal()).toBe('174.00');
  });
});
