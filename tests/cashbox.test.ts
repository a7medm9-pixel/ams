import { beforeAll, describe, expect, it } from 'vitest';
import { ltr } from '@/lib/exchange';
import {
  boxBalances, boxDetail, closeBox, closingPreview, enterOpening, exchangeCash, listBoxes, listClosings, recordMovement, saveBox, transferCash, transferTargets, voidMovement,
} from '@/server/finance/cashbox';
import { confirmBoxPayment } from '@/server/finance/box-payments';
import { approveExpense, listExpenses, recordExpense, voidExpense } from '@/server/finance/expenses';
import { setFxRate } from '@/server/finance/fx';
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
    expect(k.lines.filter((l) => l.currency !== 'SYP')).toEqual([{ currency: 'USD', expected: '25.00', counted: '23.00', difference: '-2.00' }]);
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

  it('a payment recorded into the box by the accountant, confirmed and then reversed leaves the box on the day of the reversal', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '40' }] });
    const p = await recordPayment(w.accountant, { orderId: o.orderId, kind: 'later', amount: '40', currency: 'USD', method: 'cash', cashBoxId: box });
    expect(await bal()).toBe('23.00'); // the holder of the box says when it arrived (tests/box-payments.test.ts)
    await confirmBoxPayment(w.courier, p.id);
    expect(await bal()).toBe('63.00');
    await reversePayment(w.accountant, p.id, 'دفعة مكررة');
    expect(await bal()).toBe('23.00');
    const d = await boxDetail(w.accountant, box);
    expect(d.ledger.map((r) => r.label)).toContain('عكس دفعة');
    // a refund out of the box is not for the sales person
    await expect(recordPayment(w.sales, { orderId: o.orderId, kind: 'refund', amount: '1', currency: 'USD', method: 'cash', cashBoxId: box, note: 'x' })).rejects.toMatchObject({ status: 403 });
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

describe('one box, several currencies', () => {
  let b2: string;
  const cards = async () => (await listBoxes(w.accountant)).find((b) => b.id === b2)!;

  it('keeps dollars and Syrian pounds apart, and shows both even when one is empty', async () => {
    const old = (await listBoxes(w.accountant)).find((b) => b.holderId === w.ids.courier2)!;
    await saveBox(w.accountant, { id: old.id, name: old.name, holderId: null, isActive: false });
    b2 = (await saveBox(w.accountant, { name: 'صندوق بعملتين', holderId: w.ids.courier2, opening: [{ currency: 'USD', amount: '50' }] })).id;
    const x = await cards();
    expect(x.currencies).toEqual(['USD', 'SYP']);
    expect(x.balances).toEqual([{ currency: 'USD', balance: '50.00' }, { currency: 'SYP', balance: '0.00' }]);
    expect(x.openingDone).toEqual(['USD']);
    expect((await boxDetail(w.courier2, b2)).balances).toEqual(x.balances);
    await expect(saveBox(w.accountant, { name: 'مكرر', opening: [{ currency: 'USD', amount: '1' }, { currency: 'USD', amount: '2' }] })).rejects.toMatchObject({ code: 'DUPLICATE_CURRENCY' });
    await expect(saveBox(w.accountant, { name: 'بلا عملة', currencies: [] })).rejects.toMatchObject({ code: 'CURRENCY_REQUIRED' });
    await expect(saveBox(w.accountant, { name: 'عملة غير مفعلة', currencies: ['XXX'] })).rejects.toMatchObject({ code: 'CURRENCY_DISABLED' });
  });

  it('the pounds already in hand are entered later, by a manager, once', async () => {
    await setFxRate(w.admin, { currency: 'SYP', rate: '12000', effectiveAt: new Date('2025-01-01T00:00:00Z'), source: 'test' });
    await expect(enterOpening(w.courier2, b2, { currency: 'SYP', amount: '900000' })).rejects.toMatchObject({ status: 403 });
    await expect(enterOpening(w.accountant, b2, { currency: 'USD', amount: '5' })).rejects.toMatchObject({ code: 'OPENING_DONE' });
    await enterOpening(w.accountant, b2, { currency: 'SYP', amount: '900000' });
    await expect(enterOpening(w.accountant, b2, { currency: 'SYP', amount: '1' })).rejects.toMatchObject({ code: 'OPENING_DONE' });
    expect((await cards()).balances).toEqual([{ currency: 'USD', balance: '50.00' }, { currency: 'SYP', balance: '900000.00' }]);
    // entered wrongly: voiding it lets the right amount be entered
    const row = (await boxDetail(w.accountant, b2)).ledger.find((r) => r.type === 'opening' && r.currency === 'SYP')!;
    await voidMovement(w.accountant, row.id, 'مبلغ خطأ');
    await enterOpening(w.accountant, b2, { currency: 'SYP', amount: '750000' });
    expect((await cards()).balances[1].balance).toBe('750000.00');
  });

  it('spending in one currency never touches the other', async () => {
    await recordExpense(w.courier2, { categoryId: category, ownerType: 'general', amount: '50000', currency: 'SYP', paidTo: 'سرفيس', cashBoxId: b2 });
    await recordMovement(w.courier2, b2, { kind: 'capital_transfer', amount: '20', currency: 'USD', recipient: 'أحمد' });
    expect((await cards()).balances).toEqual([{ currency: 'USD', balance: '30.00' }, { currency: 'SYP', balance: '700000.00' }]);
    await expect(recordMovement(w.courier2, b2, { kind: 'capital_transfer', amount: '31', currency: 'USD' })).rejects.toMatchObject({ code: 'INSUFFICIENT_CASH' });
  });

  it('the daily count covers each currency by itself', async () => {
    expect((await closingPreview(w.courier2, b2)).expected.map((e) => e.currency)).toEqual(['USD', 'SYP']);
    await expect(closeBox(w.courier2, b2, { counted: [{ currency: 'USD', amount: '30' }] })).rejects.toMatchObject({ code: 'COUNT_REQUIRED' });
    const c = await closeBox(w.courier2, b2, { counted: [{ currency: 'USD', amount: '30' }, { currency: 'SYP', amount: '699000' }], note: 'فراطة' });
    expect(c.lines).toEqual([
      { currency: 'SYP', expected: '700000.00', counted: '699000.00', difference: '-1000.00' },
      { currency: 'USD', expected: '30.00', counted: '30.00', difference: '0.00' },
    ]);
    expect((await cards()).balances).toEqual([{ currency: 'USD', balance: '30.00' }, { currency: 'SYP', balance: '699000.00' }]);
  });

  it('the holder changes pounds for dollars: one balance goes down, the other up, and nothing is an expense', async () => {
    const before = await expensesTotal();
    const swap = (x: object) => exchangeCash(w.courier2, b2, { fromCurrency: 'SYP', fromAmount: '360000', toCurrency: 'USD', toAmount: '30', ...x });
    await expect(swap({ fromAmount: '699001' })).rejects.toMatchObject({ code: 'INSUFFICIENT_CASH' });
    await expect(swap({ toCurrency: 'SYP' })).rejects.toMatchObject({ code: 'SAME_CURRENCY' });
    await expect(swap({ toAmount: '0' })).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    await expect(exchangeCash(w.courier, b2, { fromCurrency: 'SYP', fromAmount: '12000', toCurrency: 'USD', toAmount: '1' })).rejects.toMatchObject({ status: 404 });
    // a zero too many (system rate 12,000): asks first
    await expect(swap({ toAmount: '300' })).rejects.toMatchObject({ code: 'RATE_FAR', message: expect.stringContaining('1 USD = 1,200 SYP') });
    await expect(swap({ toAmount: '3' })).rejects.toMatchObject({ code: 'RATE_FAR' });
    expect((await cards()).balances).toEqual([{ currency: 'USD', balance: '30.00' }, { currency: 'SYP', balance: '699000.00' }]);

    const e = await swap({ place: 'مكتب الصرافة' });
    expect(e.rate).toBe('1 USD = 12,000 SYP');
    expect((await cards()).balances).toEqual([{ currency: 'USD', balance: '60.00' }, { currency: 'SYP', balance: '339000.00' }]);
    expect(await expensesTotal()).toBe(before);
    const legs = (await boxDetail(w.courier2, b2)).ledger.filter((r) => r.type.startsWith('exchange'));
    expect(legs.map((r) => [r.type, r.currency, r.amount]).sort()).toEqual([['exchange_in', 'USD', '30.00'], ['exchange_out', 'SYP', '-360000.00']]);
    expect(legs.find((r) => r.type === 'exchange_out')!.details).toBe(`مقابل ${ltr('30 USD')} — السعر ${ltr('1 USD = 12,000 SYP')} — مكتب الصرافة`);
    const act = (await closingPreview(w.courier2, b2)).activity;
    expect([act.exchangedOut, act.exchangedIn]).toEqual([[{ currency: 'SYP', amount: '360000.00' }], [{ currency: 'USD', amount: '30.00' }]]);

    // back again at a different real rate, confirmed; then a manager cancels it as a whole
    const back = await exchangeCash(w.courier2, b2, { fromCurrency: 'USD', fromAmount: '10', toCurrency: 'SYP', toAmount: '150000', confirmRate: true });
    expect((await cards()).balances.map((x) => x.balance)).toEqual(['50.00', '489000.00']);
    await voidMovement(w.accountant, back.id, 'مبلغ خطأ');
    expect((await cards()).balances.map((x) => x.balance)).toEqual(['60.00', '339000.00']);
    await voidMovement(w.accountant, e.id, 'إلغاء للاختبار');
    expect((await cards()).balances.map((x) => x.balance)).toEqual(['30.00', '699000.00']);
  });

  it('a currency can be added to the box later; a used one stays visible after it is taken off the list', async () => {
    await saveBox(w.accountant, { id: b2, name: 'صندوق بعملتين', holderId: w.ids.courier2, currencies: ['USD', 'AED'] });
    expect((await cards()).balances).toEqual([{ currency: 'USD', balance: '30.00' }, { currency: 'AED', balance: '0.00' }, { currency: 'SYP', balance: '699000.00' }]);
    await saveBox(w.accountant, { id: b2, name: 'صندوق بعملتين', holderId: w.ids.courier2 }); // nothing said about currencies: unchanged
    expect((await cards()).currencies).toEqual(['USD', 'AED']);
  });
});
