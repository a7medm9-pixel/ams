import { beforeAll, describe, expect, it } from 'vitest';
import { approvePayment, listPayments, reversePayment } from '@/server/finance/payments';
import { courierBalances, createSettlement, getSettlement, listSettlements, openCollections, voidSettlement } from '@/server/finance/settlements';
import { resetSetting, setSetting } from '@/server/settings';
import { world, type World } from './helpers';
import { deliverFully, mkSupplier } from './flow-helpers';

/**
 * Courier cash settlement corrections. A collection is "received revenue" (approved) only while its cash is FULLY settled, so voiding
 * a settlement must be able to take it back to pending — while the database still refuses every other un-approval.
 */
let w: World;
let supplier: string;

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
}, 60_000);

const paymentOf = async (orderId: string) =>
  (await w.db.query<any>("SELECT id, status, approved_by, approved_at, reversed_at FROM payments WHERE order_id = $1 AND kind = 'delivery_collection'", [orderId])).rows[0];
const paymentStatus = async (orderId: string) => (await w.db.query<{ payment_status: string }>('SELECT payment_status FROM orders WHERE id = $1', [orderId])).rows[0].payment_status;
const openOf = async (orderId: string) => Number((await openCollections(w.accountant, w.ids.courier)).find((c: any) => c.order_id === orderId)?.open_amount ?? 0);
const collected = (sell: string, collect: string, deposit?: string) => deliverFully(w, { sell, cost: '30', supplierId: supplier, collect, deposit });

describe('voiding a courier settlement', () => {
  it('a partial settlement can be voided: the cash is simply back with the courier', async () => {
    const x = await collected('60', '60');
    const s = await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: (await paymentOf(x.orderId)).id, amount: '25' }] });
    expect(await openOf(x.orderId)).toBe(35);

    const r = await voidSettlement(w.accountant, s.id, 'مبلغ مدخل بالخطأ');
    expect(r.reopenedCollections).toBe(0); // nothing had been approved on its strength
    expect(await openOf(x.orderId)).toBe(60);
    expect((await paymentOf(x.orderId)).status).toBe('pending');
    expect((await getSettlement(w.accountant, s.id)).settlement.status).toBe('void');
    expect((await listSettlements(w.accountant, { status: 'void' })).rows.map((r: any) => r.id)).toContain(s.id);

    await expect(voidSettlement(w.accountant, s.id, 'مرة ثانية')).rejects.toMatchObject({ status: 409, code: 'ALREADY_VOID' });
    await expect(voidSettlement(w.courier, s.id, 'x')).rejects.toMatchObject({ status: 403 });
    await expect(voidSettlement(w.accountant, s.id, '  ')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
  });

  it('a mistaken FULL settlement is undone together with the approval it caused — and can be settled again', async () => {
    const x = await collected('80', '60', '20'); // sell 80, deposit 20, courier collected the 60 balance
    const pid = (await paymentOf(x.orderId)).id;
    const s = await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '60' }] });
    expect(s.approvedOrders).toBe(1);
    expect((await paymentOf(x.orderId)).status).toBe('approved');
    expect(await paymentStatus(x.orderId)).toBe('paid');

    // before the fix this was a dead end: the payment could not be reversed (it sits in a settlement) …
    await expect(reversePayment(w.accountant, pid, 'خطأ')).rejects.toMatchObject({ status: 409, code: 'IN_SETTLEMENT' });
    // … and the database refuses any other way of un-approving it
    await expect(w.db.query("UPDATE payments SET status = 'pending' WHERE id = $1", [pid])).rejects.toThrow(/cannot be un-approved/);

    const v = await voidSettlement(w.accountant, s.id, 'استلمت 50 فقط وليس 60');
    expect(v.reopenedCollections).toBe(1);
    const p = await paymentOf(x.orderId);
    expect(p.status).toBe('pending');
    expect(p.approved_by).toBeNull();
    expect(p.approved_at).toBeNull();
    expect(await paymentStatus(x.orderId)).toBe('partial'); // only the 20 deposit is approved again
    expect(await openOf(x.orderId)).toBe(60); // the courier holds it again

    // the correction is audited with the payments that were reopened
    const log = (await w.db.query<any>("SELECT after, reason FROM audit_logs WHERE action = 'settlement.void' AND entity_id = $1", [s.id])).rows[0];
    expect(log.reason).toBe('استلمت 50 فقط وليس 60');
    expect(log.after.reopenedCollections).toEqual([pid]);

    // the opt-in flag does not leak out of the voiding transaction: other approved payments stay locked
    const dep = (await w.db.query<{ id: string }>("SELECT id FROM payments WHERE order_id = $1 AND kind <> 'delivery_collection' AND status = 'approved'", [x.orderId])).rows[0];
    await expect(w.db.query("UPDATE payments SET status = 'pending' WHERE id = $1", [dep.id])).rejects.toThrow(/cannot be un-approved/);

    // settle again with the real amount: 50 received → partial, then the last 10 → approved
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '50' }] });
    expect((await paymentOf(x.orderId)).status).toBe('pending');
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '10' }] });
    expect((await paymentOf(x.orderId)).status).toBe('approved');
    expect(await paymentStatus(x.orderId)).toBe('paid');
  });

  it('voiding the FIRST of two settlements of one collection reopens it (coverage no longer reaches the full amount)', async () => {
    const x = await collected('60', '60');
    const pid = (await paymentOf(x.orderId)).id;
    const a = await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '25' }] });
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '35' }] });
    expect((await paymentOf(x.orderId)).status).toBe('approved');

    const v = await voidSettlement(w.accountant, a.id, 'سُجّلت على مندوب خطأ');
    expect(v.reopenedCollections).toBe(1);
    expect((await paymentOf(x.orderId)).status).toBe('pending');
    expect(await openOf(x.orderId)).toBe(25); // 35 is still validly settled
    expect(await paymentStatus(x.orderId)).toBe('unpaid');

    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '25' }] });
    expect((await paymentOf(x.orderId)).status).toBe('approved');
  });

  it('the courier balance after void + re-settle matches the cash really handed over', async () => {
    const before = Number((await courierBalances(w.accountant, w.ids.courier)).find((b: any) => b.currency === 'USD')?.outstanding ?? 0);
    const x = await collected('40', '40');
    const pid = (await paymentOf(x.orderId)).id;
    const s = await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '40' }] });
    await voidSettlement(w.accountant, s.id, 'تراجع');
    const after = Number((await courierBalances(w.accountant, w.ids.courier)).find((b: any) => b.currency === 'USD')?.outstanding ?? 0);
    expect(after - before).toBeCloseTo(40, 2); // exactly this collection is outstanding again — no more, no less
  });
});

describe('approving a courier collection', () => {
  it('is refused until the cash is fully settled (the money is still in the courier’s hands)', async () => {
    const x = await collected('50', '50');
    const pid = (await paymentOf(x.orderId)).id;
    await expect(approvePayment(w.accountant, pid)).rejects.toMatchObject({ status: 409, code: 'NOT_SETTLED' });
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '20' }] });
    await expect(approvePayment(w.accountant, pid)).rejects.toMatchObject({ code: 'NOT_SETTLED' }); // partial is not enough
    expect(Number((await listPayments(w.accountant, { orderId: x.orderId })).rows.find((p: any) => p.id === pid).settled_amount)).toBe(20);
  });

  it('with auto-approval switched off, a fully settled collection waits for the accountant’s explicit approval', async () => {
    await setSetting(w.admin, 'finance.auto_approve_collection_on_settlement', false);
    try {
      const x = await collected('70', '70');
      const pid = (await paymentOf(x.orderId)).id;
      const s = await createSettlement(w.accountant, { courierId: w.ids.courier, items: [{ paymentId: pid, amount: '70' }] });
      expect(s.approvedOrders).toBe(0);
      expect((await paymentOf(x.orderId)).status).toBe('pending');
      expect(await openOf(x.orderId)).toBe(0); // settled, but not yet approved

      await approvePayment(w.accountant, pid);
      expect((await paymentOf(x.orderId)).status).toBe('approved');
      expect(await paymentStatus(x.orderId)).toBe('paid');
    } finally {
      await resetSetting(w.admin, 'finance.auto_approve_collection_on_settlement');
    }
  });
});
