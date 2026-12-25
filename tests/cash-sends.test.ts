import { beforeAll, describe, expect, it } from 'vitest';
import { boxBalances, boxDetail, closeBox, closingPreview, recordMovement, saveBox, voidMovement } from '@/server/finance/cashbox';
import { cancelCashSend, confirmCashSend, listCashSends, reportCashSendProblem, sendCash } from '@/server/finance/cash-sends';
import { listExpenses } from '@/server/finance/expenses';
import { runTaskRules } from '@/server/ops/tasks';
import { world, type World } from './helpers';

/** The owner sends money to the Damascus cashier outside of orders: it counts only once the cashier confirms it, and shows as unconfirmed until then. */
let w: World;
let box: string;
const bal = async (cur = 'USD') => (await boxBalances(w.db, box)).find((b) => b.currency === cur)?.balance ?? '0.00';
const open = async (ctx = w.admin) => (await listCashSends(ctx, { open: true })).map((r) => r.id);
const status = async (id: string) => (await w.db.query<{ status: string }>('SELECT status FROM cash_sends WHERE id = $1', [id])).rows[0].status;

beforeAll(async () => {
  w = await world();
  box = (await saveBox(w.accountant, { name: 'صندوق الشام', holderId: w.ids.courier, opening: [{ currency: 'USD', amount: '100' }] })).id;
}, 60_000);

describe('money sent to the cashier outside of orders', () => {
  let first: string;

  it('only the management sends; the balance does not move and the management sees it as unconfirmed', async () => {
    await expect(sendCash(w.courier, box, { amount: '500', currency: 'USD' })).rejects.toMatchObject({ status: 403 });
    await expect(sendCash(w.admin, box, { amount: '0', currency: 'USD' })).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    const a = await sendCash(w.admin, box, { amount: '500', currency: 'USD', method: 'مكتب حوالات', note: 'لشراء بضاعة', idempotencyKey: 'send-cash-key-0001' });
    const again = await sendCash(w.admin, box, { amount: '500', currency: 'USD', method: 'مكتب حوالات', note: 'لشراء بضاعة', idempotencyKey: 'send-cash-key-0001' });
    expect(again.id).toBe(a.id); // a double tap sends once
    first = a.id;
    expect(a.ref).toMatch(/^SND-/);
    expect(await bal()).toBe('100.00');
    expect((await boxDetail(w.accountant, box)).ledger.some((r) => r.type === 'management_send')).toBe(false);
    const [row] = await listCashSends(w.accountant, { open: true });
    expect(row).toMatchObject({ id: first, holderId: w.ids.courier, amount: '500.00', status: 'pending', canConfirm: false, late: false });
    expect((await listCashSends(w.courier, { open: true }))[0]).toMatchObject({ id: first, canConfirm: true });
    // strangers see nothing at all
    expect(await listCashSends(w.courier2, {})).toEqual([]);
    expect(await listCashSends(w.sales, {})).toEqual([]);
  });

  it('nobody confirms on behalf of the holder — not even the sender or the admin', async () => {
    await expect(confirmCashSend(w.admin, first)).rejects.toMatchObject({ status: 403 });
    await expect(confirmCashSend(w.accountant, first)).rejects.toMatchObject({ status: 403 });
    await expect(confirmCashSend(w.courier2, first)).rejects.toMatchObject({ status: 404 });
    await expect(reportCashSendProblem(w.accountant, first, 'لم يصل')).rejects.toMatchObject({ status: 403 });
    expect(await bal()).toBe('100.00');
  });

  it('neither side can slip the money in as a plain deposit', async () => {
    await expect(recordMovement(w.admin, box, { kind: 'owner_deposit', amount: '50', currency: 'USD' })).rejects.toMatchObject({ code: 'CONFIRM_REQUIRED' });
    await expect(recordMovement(w.courier, box, { kind: 'owner_deposit', amount: '500.00', currency: 'USD' })).rejects.toMatchObject({ code: 'SEND_WAITING' });
    const m = await recordMovement(w.courier, box, { kind: 'owner_deposit', amount: '7', currency: 'USD' }); // his own deposit still works
    await voidMovement(w.accountant, m.id, 'تجربة');
    expect(await bal()).toBe('100.00');
  });

  it('the closing warns about it but does not count it; the holder and the box stay as they are until it is answered', async () => {
    const pv = await closingPreview(w.courier, box);
    expect(pv.unconfirmedSends).toEqual([{ currency: 'USD', amount: '500.00', count: 1 }]);
    expect(pv.expected).toEqual([{ currency: 'USD', balance: '100.00' }, { currency: 'SYP', balance: '0.00' }]);
    await expect(saveBox(w.accountant, { id: box, name: 'صندوق الشام', holderId: w.ids.courier2 })).rejects.toMatchObject({ code: 'HAS_OPEN_SENDS' });
    await expect(saveBox(w.accountant, { id: box, name: 'صندوق الشام', holderId: w.ids.courier, isActive: false })).rejects.toMatchObject({ code: 'HAS_OPEN_SENDS' });
  });

  it('a payment left unconfirmed for a day becomes a task for whoever sent it, closed by the confirmation', async () => {
    const task = async () => (await w.db.query<any>("SELECT title, status, assignee_id, auto_closed FROM tasks WHERE dedupe_key = $1", [`cash_send_unconfirmed:${first}:pending`])).rows[0];
    await runTaskRules(w.db, new Date(Date.now() + 23 * 3600_000));
    expect(await task()).toBeUndefined();
    await runTaskRules(w.db, new Date(Date.now() + 25 * 3600_000));
    expect(await task()).toMatchObject({ status: 'open', assignee_id: w.ids.admin });
    expect((await task()).title).toContain('500 USD');
    const tomorrow = { ...w.admin, now: () => new Date(Date.now() + 25 * 3600_000) };
    expect((await listCashSends(tomorrow, { open: true }))[0].late).toBe(true);

    await confirmCashSend(w.courier, first);
    await runTaskRules(w.db, new Date(Date.now() + 26 * 3600_000));
    expect(await task()).toMatchObject({ status: 'done', auto_closed: true });
  });

  it('the confirmation put the money in the box once, as neither income nor expense', async () => {
    expect(await bal()).toBe('600.00');
    expect(await open()).toEqual([]);
    await expect(confirmCashSend(w.courier, first)).rejects.toMatchObject({ code: 'ALREADY_RECEIVED' });
    await expect(cancelCashSend(w.admin, first, 'خطأ إدخال')).rejects.toMatchObject({ code: 'ALREADY_RECEIVED' });
    expect(await bal()).toBe('600.00');
    const row = (await boxDetail(w.courier, box)).ledger.find((r) => r.type === 'management_send');
    expect(row).toMatchObject({ label: 'مبلغ من الإدارة', amount: '500.00' });
    expect(row!.details).toContain('مكتب حوالات');
    expect((await listExpenses(w.accountant, {})).total).toBe(0);
    expect((await w.db.query('SELECT 1 FROM payments')).rowCount).toBe(0);
  });

  it('two confirmations at the same moment book it once', async () => {
    const x = await sendCash(w.accountant, box, { amount: '10', currency: 'USD' });
    const r = await Promise.allSettled([confirmCashSend(w.courier, x.id), confirmCashSend(w.courier, x.id)]);
    expect(r.filter((y) => y.status === 'fulfilled')).toHaveLength(1);
    expect(await bal()).toBe('610.00');
  });

  it('a reported problem stays visible to the management; it can still arrive, or be cancelled', async () => {
    const x = await sendCash(w.admin, box, { amount: '300', currency: 'USD' });
    await expect(reportCashSendProblem(w.courier, x.id, ' ')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await reportCashSendProblem(w.courier, x.id, 'وصلني 250 بدل 300');
    expect((await listCashSends(w.admin, { open: true }))[0]).toMatchObject({ id: x.id, status: 'problem', answerNote: 'وصلني 250 بدل 300', late: true });
    await runTaskRules(w.db); // at once, no waiting
    expect((await w.db.query("SELECT 1 FROM tasks WHERE dedupe_key = $1 AND status = 'open'", [`cash_send_unconfirmed:${x.id}:problem`])).rowCount).toBe(1);
    await expect(cancelCashSend(w.courier, x.id, 'لا أريده')).rejects.toMatchObject({ status: 403 });
    await cancelCashSend(w.admin, x.id, 'أعيد إرساله بالمبلغ الصحيح');
    await expect(confirmCashSend(w.courier, x.id)).rejects.toMatchObject({ code: 'SEND_CANCELLED' });
    expect(await open()).toEqual([]);
    expect(await bal()).toBe('610.00');
    const y = await sendCash(w.admin, box, { amount: '20', currency: 'USD' });
    await reportCashSendProblem(w.courier, y.id, 'لم يصل بعد');
    await confirmCashSend(w.courier, y.id); // it arrived after all
    expect(await status(y.id)).toBe('received');
    expect(await bal()).toBe('630.00');
  });

  it('a confirmation by mistake is undone by voiding its movement, until the box is closed', async () => {
    const x = await sendCash(w.admin, box, { amount: '40', currency: 'USD' });
    const { movementId } = await confirmCashSend(w.courier, x.id);
    await voidMovement(w.accountant, movementId, 'أكّد بالخطأ');
    expect(await bal()).toBe('630.00');
    expect(await status(x.id)).toBe('cancelled');
    const y = await sendCash(w.admin, box, { amount: '5', currency: 'USD' });
    const c = await confirmCashSend(w.courier, y.id);
    await closeBox(w.courier, box, { counted: [{ currency: 'USD', amount: '635' }] });
    await expect(voidMovement(w.accountant, c.movementId, 'خطأ')).rejects.toMatchObject({ code: 'BOX_PERIOD_CLOSED' });
    // sent before a closing and confirmed after it: it belongs to the new period
    const z = await sendCash(w.admin, box, { amount: '15', currency: 'USD' });
    await closeBox(w.courier, box, { counted: [{ currency: 'USD', amount: '635' }] });
    await confirmCashSend(w.courier, z.id);
    expect(await bal()).toBe('650.00');
  });

  it('a holder who also manages boxes confirms like anyone else, but cannot make the send disappear', async () => {
    const mine = (await saveBox(w.admin, { name: 'مع المحاسبة', holderId: w.ids.accountant })).id;
    const total = async () => (await boxBalances(w.db, mine)).find((b) => b.currency === 'USD')?.balance ?? '0.00';
    await expect(sendCash(w.accountant, mine, { amount: '70', currency: 'USD' })).rejects.toMatchObject({ code: 'OWN_BOX' });
    const x = await sendCash(w.admin, mine, { amount: '70', currency: 'USD' });
    await expect(cancelCashSend(w.accountant, x.id, 'لا داعي له')).rejects.toMatchObject({ status: 403 });
    expect(await open()).toContain(x.id);
    const c = await confirmCashSend(w.accountant, x.id);
    expect(await total()).toBe('70.00');
    await expect(voidMovement(w.accountant, c.movementId, 'تراجع')).rejects.toMatchObject({ status: 403 });
    expect(await total()).toBe('70.00');
    await voidMovement(w.admin, c.movementId, 'أكّد بالخطأ');
    expect(await total()).toBe('0.00');
  });

  it('refuses a send nobody could confirm, and the database protects what was sent', async () => {
    const empty = (await saveBox(w.accountant, { name: 'بلا حامل' })).id;
    await expect(sendCash(w.admin, empty, { amount: '5', currency: 'USD' })).rejects.toMatchObject({ code: 'NO_HOLDER' });
    const sales = (await saveBox(w.accountant, { name: 'مع موظف المبيعات', holderId: w.ids.sales })).id;
    await expect(sendCash(w.admin, sales, { amount: '5', currency: 'USD' })).rejects.toMatchObject({ code: 'HOLDER_CANNOT_CONFIRM' });
    const own = (await saveBox(w.admin, { name: 'صندوق المدير', holderId: w.ids.admin })).id;
    await expect(sendCash(w.admin, own, { amount: '5', currency: 'USD' })).rejects.toMatchObject({ code: 'OWN_BOX' });
    const x = await sendCash(w.admin, box, { amount: '9', currency: 'USD' });
    await expect(w.db.query('UPDATE cash_sends SET amount = 90 WHERE id = $1', [x.id])).rejects.toThrow();
    await expect(w.db.query('DELETE FROM cash_sends WHERE id = $1', [x.id])).rejects.toThrow();
    await expect(w.db.query("UPDATE cash_sends SET status = 'received' WHERE id = $1", [x.id])).rejects.toThrow(); // no movement, no receipt
    await expect(w.db.query("UPDATE cash_sends SET status = 'pending' WHERE id = $1", [first])).rejects.toThrow();
  });
});
