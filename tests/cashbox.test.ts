import { beforeAll, describe, expect, it } from 'vitest';
import {
  boxBalances, boxDetail, closeBox, closingPreview, listBoxes, listClosings, recordMovement, saveBox, transferCash, transferTargets, voidMovement,
} from '@/server/finance/cashbox';
import { approveExpense, listExpenses, recordExpense, voidExpense } from '@/server/finance/expenses';
import { recordPayment, reversePayment } from '@/server/finance/payments';
import { courierBalances, createSettlement, openCollections, voidSettlement } from '@/server/finance/settlements';
import { deliverFully, mkOrder, mkSupplier } from './flow-helpers';
import { world, type World } from './helpers';

/**
 * «صندوق الشام»: the Damascus courier keeps the cash he collects, pays local expenses from it, and hands money to the owner
 * (to buy more goods, or for the owner personally). Neither hand-over is an expense. Every day the box is counted and closed.
 */
let w: World;
let supplier: string;
let box: string;
let category: string;

const bal = async (cur = 'USD') => (await boxBalances(w.db, box)).find((b) => b.currency === cur)?.balance ?? '0.00';
const payStatus = async (orderId: string) =>
  (await w.db.query<{ status: string; cash_box_id: string | null }>("SELECT status, cash_box_id FROM payments WHERE order_id = $1 AND kind = 'delivery_collection'", [orderId])).rows[0];
const expensesTotal = async () => (await listExpenses(w.accountant, {})).total;

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
  category = (await w.db.query<{ id: string }>('SELECT id FROM expense_categories WHERE is_active ORDER BY key LIMIT 1')).rows[0].id;
}, 60_000);

describe('the courier’s cash box', () => {
  it('only a manager creates a box; it starts with the cash already in hand', async () => {
    await expect(saveBox(w.courier, { name: 'صندوق الشام', holderId: w.ids.courier })).rejects.toMatchObject({ status: 403 });
    box = (await saveBox(w.accountant, { name: 'صندوق الشام', holderId: w.ids.courier, opening: [{ currency: 'USD', amount: '100' }] })).id;
    expect(await bal()).toBe('100.00');
    await expect(saveBox(w.accountant, { name: 'صندوق ثاني', holderId: w.ids.courier })).rejects.toMatchObject({ code: 'HOLDER_HAS_BOX' });
  });

  it('what he collects on delivery goes into his box automatically (still unconfirmed until the closing)', async () => {
    const x = await deliverFully(w, { sell: '60', cost: '30', supplierId: supplier, collect: '60' });
    const p = await payStatus(x.orderId);
    expect(p.cash_box_id).toBe(box);
    expect(p.status).toBe('pending');
    expect(await bal()).toBe('160.00');
    const [mine] = await listBoxes(w.courier);
    expect(mine.unconfirmedCollections).toBe(1);
    // the old manual settlement cannot take money that is in a box
    const pid = (await w.db.query<{ id: string }>("SELECT id FROM payments WHERE order_id = $1 AND kind = 'delivery_collection'", [x.orderId])).rows[0].id;
    await expect(createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '60' }] })).rejects.toMatchObject({ code: 'IN_CASH_BOX' });
    // and the order-by-order settlement screen does not list it at all
    expect((await openCollections(w.accountant, w.ids.courier)).map((c: any) => c.id)).not.toContain(pid);
    expect(await courierBalances(w.accountant, w.ids.courier)).toEqual([]);
  });

  it('he records a Damascus expense from his box: pending for the accountant, and the cash is out at once', async () => {
    const before = await expensesTotal();
    const e = await recordExpense(w.courier, { categoryId: category, ownerType: 'general', amount: '15', currency: 'USD', paidTo: 'سرفيس', cashBoxId: box });
    expect(e.status).toBe('pending');
    expect(await bal()).toBe('145.00');
    expect(await expensesTotal()).toBe(before + 1);
    // only company (general) expenses, and only from his own box
    await expect(recordExpense(w.courier, { categoryId: category, ownerType: 'general', amount: '5', currency: 'USD' })).rejects.toMatchObject({ status: 403 });
    await expect(recordExpense(w.courier2, { categoryId: category, ownerType: 'general', amount: '5', currency: 'USD', cashBoxId: box })).rejects.toMatchObject({ status: 404 });
    await approveExpense(w.accountant, e.id);
    expect(await bal()).toBe('145.00');
  });

  it('a hand-over to the owner and a personal draw take cash out — but are NOT expenses', async () => {
    const before = await expensesTotal();
    await recordMovement(w.courier, box, { kind: 'capital_transfer', amount: '100', currency: 'USD', recipient: 'أحمد', note: 'لشراء بضاعة' });
    await recordMovement(w.accountant, box, { kind: 'owner_draw', amount: '20', currency: 'USD', recipient: 'أهل أحمد' });
    expect(await bal()).toBe('25.00');
    expect(await expensesTotal()).toBe(before);
    await expect(recordMovement(w.courier, box, { kind: 'owner_draw', amount: '26', currency: 'USD' })).rejects.toMatchObject({ code: 'INSUFFICIENT_CASH' });
    await expect(recordMovement(w.courier2, box, { kind: 'owner_draw', amount: '1', currency: 'USD' })).rejects.toMatchObject({ status: 404 });
    await expect(recordMovement(w.sales, box, { kind: 'owner_draw', amount: '1', currency: 'USD' })).rejects.toMatchObject({ status: 404 });
    // a mistaken movement can be voided by a manager, not by the courier
    const m = await recordMovement(w.courier, box, { kind: 'owner_deposit', amount: '5', currency: 'USD' });
    expect(await bal()).toBe('30.00');
    await expect(voidMovement(w.courier, m.id, 'خطأ إدخال')).rejects.toMatchObject({ status: 403 });
    await voidMovement(w.accountant, m.id, 'خطأ إدخال');
    expect(await bal()).toBe('25.00');
  });

  it('the daily closing: a difference needs a reason, is booked, and confirms his collections', async () => {
    const pv = await closingPreview(w.courier, box);
    expect(pv.expected.find((x: any) => x.currency === 'USD')?.balance).toBe('25.00');
    await expect(closeBox(w.courier, box, { counted: [] })).rejects.toMatchObject({ code: 'COUNT_REQUIRED' });
    await expect(closeBox(w.courier, box, { counted: [{ currency: 'USD', amount: '23' }] })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    const k = await closeBox(w.courier, box, { counted: [{ currency: 'USD', amount: '23' }], note: 'نقص 2 دولار فراطة' });
    expect(k.ref).toMatch(/^CLS-/);
    expect(k.lines).toEqual([{ currency: 'USD', expected: '25.00', counted: '23.00', difference: '-2.00' }]);
    expect(await bal()).toBe('23.00');
    expect(k.settlementId).toBeTruthy();
    const order = (await w.db.query<{ order_id: string }>("SELECT order_id FROM payments WHERE cash_box_id = $1 AND kind = 'delivery_collection'", [box])).rows[0].order_id;
    expect((await payStatus(order)).status).toBe('approved');
    expect((await listBoxes(w.courier))[0].unconfirmedCollections).toBe(0);
    // the settlement behind a closing cannot be voided on its own
    await expect(voidSettlement(w.accountant, k.settlementId!, 'تجربة')).rejects.toMatchObject({ code: 'FROM_CLOSING' });
    // the count difference is part of the closing
    const diff = (await w.db.query<{ id: string }>("SELECT id FROM cash_movements WHERE box_id = $1 AND kind = 'count_difference'", [box])).rows[0].id;
    await expect(voidMovement(w.accountant, diff, 'تجربة')).rejects.toMatchObject({ code: 'FROM_CLOSING' });
    expect((await listClosings(w.accountant, box)).map((r: any) => r.ref)).toEqual([k.ref]);
  });

  it('a closed day is locked: nothing can be booked or removed before the closing', async () => {
    const yesterday = new Date(Date.now() - 86400_000);
    await expect(recordExpense(w.courier, { categoryId: category, ownerType: 'general', amount: '1', currency: 'USD', cashBoxId: box, expenseDate: yesterday })).rejects.toMatchObject({ code: 'BOX_PERIOD_CLOSED' });
    const old = (await w.db.query<{ id: string }>("SELECT id FROM expenses WHERE cash_box_id = $1 AND kind = 'expense'", [box])).rows[0].id;
    await expect(voidExpense(w.accountant, old, 'خطأ')).rejects.toMatchObject({ code: 'BOX_PERIOD_CLOSED' });
    // the database refuses edits of a closing outright
    await expect(w.db.query('UPDATE cash_closings SET note = $1 WHERE box_id = $2', ['x', box])).rejects.toThrow();
    await expect(w.db.query('DELETE FROM cash_closings WHERE box_id = $1', [box])).rejects.toThrow();
  });

  it('a payment booked into the box by the accountant and then reversed leaves the box on the day of the reversal', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '40' }] });
    const p = await recordPayment(w.accountant, { orderId: o.orderId, kind: 'later', amount: '40', currency: 'USD', method: 'cash', cashBoxId: box });
    expect(await bal()).toBe('63.00');
    await reversePayment(w.accountant, p.id, 'دفعة مكررة');
    expect(await bal()).toBe('23.00');
    const d = await boxDetail(w.accountant, box);
    expect(d.ledger.map((r) => r.label)).toContain('عكس دفعة');
    // the sales person cannot book into a box
    await expect(recordPayment(w.sales, { orderId: o.orderId, kind: 'later', amount: '1', currency: 'USD', method: 'cash', cashBoxId: box })).rejects.toMatchObject({ status: 404 });
  });

  it('cash moves from one box to another as one linked pair, cancelled together', async () => {
    const box2 = (await saveBox(w.accountant, { name: 'صندوق المزة', holderId: w.ids.courier2 })).id;
    const bal2 = async () => (await boxBalances(w.db, box2)).find((b) => b.currency === 'USD')?.balance ?? '0.00';
    expect((await transferTargets(w.courier, box)).map((t) => t.id)).toEqual([box2]);
    await expect(transferCash(w.courier, box, { toBoxId: box2, amount: '1000', currency: 'USD' })).rejects.toMatchObject({ code: 'INSUFFICIENT_CASH' });
    await expect(transferCash(w.courier2, box, { toBoxId: box2, amount: '1', currency: 'USD' })).rejects.toMatchObject({ status: 404 }); // not his box
    await expect(transferCash(w.courier, box, { toBoxId: box, amount: '1', currency: 'USD' })).rejects.toMatchObject({ code: 'SAME_BOX' });
    const t = await transferCash(w.courier, box, { toBoxId: box2, amount: '10', currency: 'USD', note: 'فراطة' });
    expect(await bal()).toBe('13.00');
    expect(await bal2()).toBe('10.00');
    const labels = (await boxDetail(w.courier2, box2)).ledger.map((r) => r.label);
    expect(labels).toContain('تحويل من صندوق آخر');
    // the receiver's leg cannot be cancelled alone: voiding either side cancels both
    const inLeg = (await w.db.query<{ id: string }>("SELECT id FROM cash_movements WHERE transfer_id = $1 AND kind = 'transfer_in'", [t.transferId])).rows[0].id;
    await voidMovement(w.accountant, inLeg, 'تحويل بالخطأ');
    expect(await bal()).toBe('23.00');
    expect(await bal2()).toBe('0.00');
    // once the receiving box is closed, a transfer into it can no longer be cancelled
    const t2 = await transferCash(w.accountant, box, { toBoxId: box2, amount: '3', currency: 'USD' });
    await closeBox(w.courier2, box2, { counted: [{ currency: 'USD', amount: '3' }] });
    await expect(voidMovement(w.accountant, t2.id, 'خطأ')).rejects.toMatchObject({ code: 'BOX_PERIOD_CLOSED' });
    expect(await bal()).toBe('20.00');
  });

  it('only the holder and managers see the box', async () => {
    expect((await listBoxes(w.courier2)).map((b) => b.name)).toEqual(['صندوق المزة']); // his own box only
    await expect(boxDetail(w.courier2, box)).rejects.toMatchObject({ status: 404 });
    await expect(listBoxes(w.sales)).rejects.toMatchObject({ status: 403 });
    const d = await boxDetail(w.courier, box);
    expect(d.box.holderId).toBe(w.ids.courier);
    expect(d.ledger.length).toBeGreaterThan(5);
  });
});
