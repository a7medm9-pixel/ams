import { beforeAll, describe, expect, it } from 'vitest';
import { parsePolicy } from '@/lib/policy';
import { deriveTrackingToken, formatTrackingToken } from '@/server/crypto';
import { prepareNotification } from '@/server/ops/notifications';
import { runTaskRules } from '@/server/ops/tasks';
import { approvePayment, recordPayment } from '@/server/finance/payments';
import {
  addItem, cancelItemQty, confirmApprovedOrders, confirmOrder, createOrder, decideAdjustment, getOrder, listConsents, listOrders, proposeAdjustment, updateItem, updateOrder, waiveConsent,
} from '@/server/orders/service';
import { decideOrder, reviewOrder, trackByToken } from '@/server/portal';
import { purchaseQueue } from '@/server/purchasing/service';
import { setSetting } from '@/server/settings';
import { DEFAULT_CUSTOMER_POLICY } from '@/server/settings/policy-text';
import { anon, clients } from './api-helpers';
import { buy, mkSupplier } from './flow-helpers';
import { world, type World } from './helpers';

/** The customer reviews and approves the order on its secret link before it may be confirmed or bought. */
let w: World;
let supplier: string;
let n = 0;
const tokenOf = (id: string) => formatTrackingToken(deriveTrackingToken(id, 1));
const env = () => ({ ip: `10.44.${Math.floor(++n / 250)}.${(n % 250) + 1}`, userAgent: 'test phone' });

async function mk(o: { sell?: string; qty?: number; deposit?: string; whatsapp?: string } = {}) {
  const tail = String(1000 + ++n);
  const r = await createOrder(w.sales, {
    newCustomer: { fullName: `زبون ${tail}`, phone: `+96393355${tail}`, whatsappPhone: o.whatsapp } as any,
    serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: o.deposit ?? '0', governorate: 'دمشق', address: 'المزة', internalNotes: 'سر داخلي',
    items: [{ name: 'حذاء أسود 42', qty: o.qty ?? 2, sellUnitPrice: o.sell ?? '40', sitePrice: '23.77', url: 'https://supplier.example/secret-item' }], submit: true,
  });
  const itemId = (await w.db.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [r.id])).rows[0].id;
  return { id: r.id, itemId, last4: tail, token: tokenOf(r.id) };
}
const review = (o: { token: string; last4: string }) => reviewOrder(w.db, o.token, { last4: o.last4 }, env());
const approve = async (o: { token: string; last4: string }) => {
  const r = await review(o);
  return decideOrder(w.db, o.token, { last4: o.last4, decision: 'approve', seen: r.seen, policyAccepted: true }, env());
};
const state = async (id: string) => (await getOrder(w.sales, id)).consent;

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
  await setSetting(w.admin, 'orders.require_customer_consent', true);
}, 120_000);

describe('the customer approves before the order goes ahead', () => {
  it('blocks confirmation until the customer approves, then lets it through', async () => {
    const o = await mk();
    expect(await state(o.id)).toMatchObject({ needed: true, state: 'none', valid: false });
    await expect(confirmOrder(w.sales, o.id)).rejects.toMatchObject({ code: 'CUSTOMER_CONSENT_REQUIRED' });
    // the rule holds for management too: the exception is a separate, written step
    await expect(confirmOrder(w.admin, o.id)).rejects.toMatchObject({ code: 'CUSTOMER_CONSENT_REQUIRED' });
    expect((await approve(o)).state).toBe('approved');
    expect(await state(o.id)).toMatchObject({ needed: false, state: 'approved', valid: true });
    // nobody has to press anything after that: it is already waiting to be bought
    await expect(confirmOrder(w.sales, o.id)).rejects.toMatchObject({ code: 'ALREADY_CONFIRMED' });
    expect((await purchaseQueue(w.purchasing)).map((r: any) => r.order_item_id)).toContain(o.itemId);
    await buy(w, supplier, [{ itemId: o.itemId, qty: 2, cost: '20' }]);
  });

  it('does not wait for the deposit to be confirmed, unless the management asked for that', async () => {
    const o = await mk({ deposit: '30' });
    const pay = await recordPayment(w.sales, { orderId: o.id, kind: 'deposit', amount: '20', currency: 'USD' });
    // what the customer paid and is still being confirmed is not asked for again
    expect(await approve(o)).toEqual({ state: 'approved', confirmed: true, depositDue: '10.00', currency: 'USD' });
    const row = async () => (await purchaseQueue(w.purchasing)).find((r: any) => r.order_item_id === o.itemId) as any;
    expect((await row()).deposit_state).toBe('missing');
    const rest = await recordPayment(w.sales, { orderId: o.id, kind: 'deposit', amount: '10', currency: 'USD' });
    expect((await row()).deposit_state).toBe('waiting');
    expect((await getOrder(w.admin, o.id)).finance).toMatchObject({ paid: '0.00', paidPending: '30.00' }); // going ahead approved no money
    for (const p of [pay, rest]) await approvePayment(w.accountant, p.id);
    expect((await row()).deposit_state).toBeNull();

    await setSetting(w.admin, 'orders.require_deposit_to_confirm', true);
    const x = await mk({ deposit: '30' });
    expect(await approve(x)).toMatchObject({ confirmed: false, depositDue: '30.00' });
    await expect(confirmOrder(w.sales, x.id)).rejects.toMatchObject({ code: 'DEPOSIT_REQUIRED' });
    expect(await confirmApprovedOrders(w.db)).toBe(0);
    await approvePayment(w.accountant, (await recordPayment(w.sales, { orderId: x.id, kind: 'deposit', amount: '30', currency: 'USD' })).id);
    expect(await confirmApprovedOrders(w.db)).toBe(1); // goes on by itself
    await setSetting(w.admin, 'orders.require_deposit_to_confirm', false);
  });

  it('an order that went ahead without (all of) its deposit is followed up', async () => {
    const [none, paid] = [await mk({ deposit: '30' }), await mk({ deposit: '30' })];
    await recordPayment(w.sales, { orderId: paid.id, kind: 'deposit', amount: '30', currency: 'USD' });
    for (const o of [none, paid]) await approve(o);
    await runTaskRules(w.db, new Date(Date.now() + 50 * 3600_000));
    const late = (await w.db.query<{ order_id: string }>("SELECT order_id FROM tasks WHERE rule_key = 'deposit_overdue' AND status = 'open'")).rows.map((r) => r.order_id);
    expect(late).toContain(none.id);
    expect(late).not.toContain(paid.id);
  });

  it('orders the customer approved before this rule go on too; changed ones wait for a new approval', async () => {
    const [o, changed] = [await mk(), await mk()];
    for (const x of [o, changed]) {
      await approve(x);
      await w.db.query('UPDATE orders SET confirmed_at = NULL WHERE id = $1', [x.id]);
    }
    await updateItem(w.sales, changed.itemId, { qty: 3 });
    expect(await confirmApprovedOrders(w.db)).toBe(1);
    expect((await getOrder(w.sales, o.id)).order.status).toBe('confirmed');
    expect((await getOrder(w.sales, changed.id)).order.confirmedAt).toBeNull();
  });

  it('shows the customer products, prices, address and policy, and nothing internal', async () => {
    const o = await mk({ deposit: '30' });
    const r = await review(o);
    expect(r.order).toMatchObject({ currency: 'USD', total: '80.00', deposit: '30.00', governorate: 'دمشق', address: 'المزة', items: [{ name: 'حذاء أسود 42', qty: 2, unitPrice: '40.00', total: '80.00' }] });
    expect(r.policy).toBe(DEFAULT_CUSTOMER_POLICY);
    expect(JSON.stringify(r)).not.toMatch(/23\.77|سر داخلي|supplier\.example|commission|profit|cost/i);
    // the page behind the bare link says only that an approval is needed
    const t = await trackByToken(w.db, o.token, env());
    expect(t.approval).toEqual({ needed: true, state: 'none', confirmed: false, approvedAt: null });
    expect(JSON.stringify(t)).not.toMatch(/المزة|80\.00|حذاء/);
    expect((await approve(o)).depositDue).toBe('30.00');
    expect((await trackByToken(w.db, o.token, env())).approval).toMatchObject({ needed: false, state: 'approved', approvedAt: expect.any(String) });
  });

  it('needs the last 4 digits of the phone (Arabic digits and the WhatsApp number work) and stops guessing', async () => {
    const o = await mk({ whatsapp: '+971501237788' });
    await expect(reviewOrder(w.db, o.token, { last4: '0000' }, env())).rejects.toMatchObject({ code: 'WRONG_DIGITS' });
    await expect(reviewOrder(w.db, o.token, { last4: '' }, env())).rejects.toMatchObject({ code: 'WRONG_DIGITS' });
    await expect(reviewOrder(w.db, o.token, { last4: '7788' }, env())).resolves.toBeTruthy();
    await expect(reviewOrder(w.db, o.token, { last4: o.last4.replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]) }, env())).resolves.toBeTruthy();
    for (let i = 0; i < 6; i++) await reviewOrder(w.db, o.token, { last4: '0001' }, env()).catch(() => undefined);
    // after 10 tries even the right digits are refused for a while, from any address
    await expect(review(o)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(reviewOrder(w.db, 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA', { last4: '1234' }, env())).rejects.toMatchObject({ status: 404 });
  });

  it('requires the policy tick, and accepts only what was on the screen', async () => {
    const o = await mk();
    const r = await review(o);
    await expect(decideOrder(w.db, o.token, { last4: o.last4, decision: 'approve', seen: r.seen }, env())).rejects.toMatchObject({ code: 'POLICY_NOT_ACCEPTED' });
    await updateItem(w.sales, o.itemId, { sellUnitPrice: '45' }); // the price changes while the customer is reading
    await expect(decideOrder(w.db, o.token, { last4: o.last4, decision: 'approve', seen: r.seen, policyAccepted: true }, env())).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    const r2 = await review(o);
    await setSetting(w.admin, 'orders.customer_policy', DEFAULT_CUSTOMER_POLICY + '\n13) بند جديد');
    await expect(decideOrder(w.db, o.token, { last4: o.last4, decision: 'approve', seen: r2.seen, policyAccepted: true }, env())).rejects.toMatchObject({ code: 'ORDER_CHANGED' });
    await setSetting(w.admin, 'orders.customer_policy', DEFAULT_CUSTOMER_POLICY);
    expect((await state(o.id)).state).toBe('none');
    await approve(o);
    await expect(approve(o)).rejects.toMatchObject({ code: 'NOTHING_TO_APPROVE' });
  });

  it('two answers at the same time: only one is recorded', async () => {
    const o = await mk();
    const r = await review(o);
    const send = () => decideOrder(w.db, o.token, { last4: o.last4, decision: 'approve', seen: r.seen, policyAccepted: true }, env());
    const res = await Promise.allSettled([send(), send()]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(await listConsents(w.sales, o.id)).toHaveLength(1);
  });
});

describe('changes', () => {
  it('a product, quantity, price or approved fee change voids the approval; address, deposit and notes do not', async () => {
    const o = await mk();
    await approve(o);
    await updateOrder(w.sales, o.id, { address: 'كفرسوسة', depositRequired: '10', customerNotes: 'يفضّل المساء' });
    expect((await state(o.id)).state).toBe('approved');
    const same = async (f: () => Promise<unknown>) => {
      await f();
      expect(await state(o.id)).toMatchObject({ state: 'stale', needed: true });
      await expect(buy(w, supplier, [{ itemId: o.itemId, qty: 1, cost: '20' }])).rejects.toMatchObject({ code: 'CUSTOMER_CONSENT_REQUIRED' });
      await approve(o);
      expect((await state(o.id)).state).toBe('approved');
    };
    await expect(updateItem(w.sales, o.itemId, { sellUnitPrice: '41' })).rejects.toMatchObject({ status: 403 }); // agreed with the customer: only an approver
    await same(() => updateItem(w.admin, o.itemId, { sellUnitPrice: '41' }));
    await same(() => updateItem(w.sales, o.itemId, { qty: 3 }));
    await same(() => addItem(w.admin, o.id, { name: 'جوارب', qty: 1, sellUnitPrice: '5', sitePrice: '2' }));
    await same(async () => {
      const a = await proposeAdjustment(w.sales, o.id, { kind: 'shipping_fee', amount: '7', reason: 'وزن زائد' });
      expect((await state(o.id)).state).toBe('approved'); // only a proposal so far
      const adjId = (a as any)?.id ?? (await w.db.query<{ id: string }>('SELECT id FROM order_adjustments WHERE order_id = $1', [o.id])).rows[0].id;
      await decideAdjustment(w.admin, adjId, 'approved');
    });
    // the website price is internal: changing it does not bother the customer
    await updateItem(w.admin, o.itemId, { sitePrice: '25' });
    expect((await state(o.id)).state).toBe('approved');
  });

  it('after confirmation a change stops buying until the customer (or management) agrees', async () => {
    const o = await mk({ qty: 3 });
    await approve(o);
    await cancelItemQty(w.admin, o.itemId, 1, 'نفد من المورد');
    await expect(buy(w, supplier, [{ itemId: o.itemId, qty: 2, cost: '20' }])).rejects.toMatchObject({ code: 'CUSTOMER_CONSENT_REQUIRED' });
    expect((await trackByToken(w.db, o.token, env())).approval).toMatchObject({ needed: true, state: 'stale', confirmed: true });
    await approve(o);
    await buy(w, supplier, [{ itemId: o.itemId, qty: 2, cost: '20' }]);
  });

  it('the customer asks for a change instead: the note reaches the sales employee and blocks confirmation', async () => {
    const o = await mk();
    const r = await review(o);
    await expect(decideOrder(w.db, o.token, { last4: o.last4, decision: 'changes', seen: r.seen, note: ' ' }, env())).rejects.toMatchObject({ code: 'NOTE_REQUIRED' });
    await decideOrder(w.db, o.token, { last4: o.last4, decision: 'changes', seen: r.seen, note: 'المقاس 43 بدل 42' }, env());
    expect(await state(o.id)).toMatchObject({ state: 'changes', needed: true, note: 'المقاس 43 بدل 42' });
    await expect(confirmOrder(w.sales, o.id)).rejects.toMatchObject({ code: 'CUSTOMER_CONSENT_REQUIRED' });
    const row = (await listOrders(w.sales, { pageSize: 100 })).rows.find((x: any) => x.id === o.id)!;
    expect(row.requiredAction).toBe('الزبون طلب تعديلاً — راجع ملاحظته');
    await runTaskRules(w.db);
    const task = (await w.db.query<any>("SELECT title, description, assignee_id, status FROM tasks WHERE order_id = $1 AND rule_key = 'consent_changes'", [o.id])).rows[0];
    expect(task).toMatchObject({ description: 'المقاس 43 بدل 42', assignee_id: w.ids.sales, status: 'open' });
    await updateItem(w.sales, o.itemId, { name: 'حذاء أسود 43' });
    expect((await review(o)).myNote).toBe('المقاس 43 بدل 42');
    await approve(o);
    await runTaskRules(w.db);
    expect((await w.db.query<any>("SELECT status FROM tasks WHERE order_id = $1 AND rule_key = 'consent_changes'", [o.id])).rows[0].status).toBe('done');
    expect((await getOrder(w.sales, o.id)).order.status).toBe('confirmed');
  });
});

describe('management exception, proof and the switch', () => {
  it('only management may skip the approval, with a reason, and it covers only the order as it was', async () => {
    const o = await mk();
    await expect(waiveConsent(w.sales, o.id, 'وافق بالهاتف')).rejects.toMatchObject({ status: 403 });
    await expect(waiveConsent(w.accountant, o.id, 'وافق بالهاتف')).rejects.toMatchObject({ status: 403 });
    await expect(waiveConsent(w.admin, o.id, ' ')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await waiveConsent(w.admin, o.id, 'وافق بالهاتف');
    expect(await state(o.id)).toMatchObject({ state: 'waived', valid: true, note: 'وافق بالهاتف', byName: 'admin' });
    await updateItem(w.sales, o.itemId, { qty: 5 });
    await expect(confirmOrder(w.sales, o.id)).rejects.toMatchObject({ code: 'CUSTOMER_CONSENT_REQUIRED' });
    await waiveConsent(w.admin, o.id, 'وافق على الكمية الجديدة');
    await confirmOrder(w.sales, o.id);
    expect((await w.db.query("SELECT 1 FROM audit_logs WHERE action = 'order.consent_waived' AND entity_id = $1", [o.id])).rowCount).toBe(2);
  });

  it('keeps what the customer saw and the policy text of that moment, and nobody can alter it', async () => {
    const o = await mk();
    await approve(o);
    await setSetting(w.admin, 'orders.customer_policy', 'سياسة جديدة مختلفة تماماً عن السابقة');
    await updateItem(w.admin, o.itemId, { sellUnitPrice: '99' });
    const [p] = await listConsents(w.sales, o.id);
    expect(p).toMatchObject({ kind: 'approved', policy: DEFAULT_CUSTOMER_POLICY, ip: null });
    expect(p.snapshot.total).toBe('80.00');
    expect((await listConsents(w.admin, o.id))[0].ip).toMatch(/^10\.44\./);
    await setSetting(w.admin, 'orders.customer_policy', DEFAULT_CUSTOMER_POLICY);
    await expect(w.db.query("UPDATE order_consents SET note = 'x' WHERE order_id = $1", [o.id])).rejects.toThrow();
    await expect(w.db.query('DELETE FROM order_consents WHERE order_id = $1', [o.id])).rejects.toThrow();
    // another sales employee's order, and roles without prices, are out of reach
    await expect(listConsents(w.sales2, o.id)).rejects.toMatchObject({ status: 404 });
    await expect(listConsents(w.purchasing, o.id)).rejects.toMatchObject({ status: 403 });
  });

  it('changing the policy later does not void approvals already given', async () => {
    const o = await mk();
    await approve(o);
    await setSetting(w.admin, 'orders.customer_policy', DEFAULT_CUSTOMER_POLICY + '\n13) بند إضافي');
    expect((await state(o.id)).valid).toBe(true);
    await setSetting(w.admin, 'orders.customer_policy', DEFAULT_CUSTOMER_POLICY);
  });

  it('orders confirmed before the rule existed are left alone, and the rule can be switched off', async () => {
    await setSetting(w.admin, 'orders.require_customer_consent', false);
    const o = await mk();
    expect((await trackByToken(w.db, o.token, env())).approval.needed).toBe(false);
    await confirmOrder(w.sales, o.id);
    await setSetting(w.admin, 'orders.require_customer_consent', true);
    expect(await state(o.id)).toMatchObject({ needed: false, state: 'none' });
    await buy(w, supplier, [{ itemId: o.itemId, qty: 2, cost: '20' }]);
  });

  it('prepares the WhatsApp message with the link, and reminds about orders waiting too long', async () => {
    const o = await mk();
    const msg = await prepareNotification(w.sales, o.id, 'order_approval');
    expect(msg.body).toContain('/track/');
    expect(msg.body).toContain('سياسة');
    await runTaskRules(w.db, new Date(Date.now() + 30 * 3600_000));
    expect((await w.db.query("SELECT 1 FROM tasks WHERE order_id = $1 AND rule_key = 'consent_pending' AND status = 'open'", [o.id])).rowCount).toBe(1);
  });

  it('works over the public API without a session', async () => {
    const o = await mk();
    const a = anon(w);
    const p = `/public/track/${encodeURIComponent(o.token)}`;
    expect((await a.post(`${p}/review`, { last4: '0000' })).status).toBe(400);
    const r = await a.post(`${p}/review`, { last4: o.last4 });
    expect(r.status).toBe(200);
    const d = await a.post(`${p}/decision`, { last4: o.last4, decision: 'approve', seen: r.data.seen, policyAccepted: true });
    expect(d.data).toMatchObject({ state: 'approved', depositDue: null });
    const c = await clients(w, ['sales']);
    expect((await c.sales.get(`/orders/${o.id}/consents`)).data).toHaveLength(1);
    expect((await c.sales.post(`/orders/${o.id}/consents/waive`, { reason: 'تجربة' })).status).toBe(403);
  });
});

describe('policy text layout', () => {
  it('turns the owner’s text into headings, lists and paragraphs without losing a line', () => {
    const b = parsePolicy(DEFAULT_CUSTOMER_POLICY);
    expect(b.filter((x) => x.type === 'h')).toHaveLength(12);
    const lines = DEFAULT_CUSTOMER_POLICY.split('\n').filter((l) => l.trim()).length;
    expect(b.reduce((s, x) => s + ('items' in x ? x.items.length : 1), 0)).toBe(lines);
  });
});
