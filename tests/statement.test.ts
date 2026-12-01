import { beforeAll, describe, expect, it } from 'vitest';
import { world, type World } from './helpers';
import { Client, clients } from './api-helpers';
import { buy, mkOrder, mkSupplier } from './flow-helpers';
import { approvePayment, recordPayment } from '@/server/finance/payments';
import { proposeAdjustment } from '@/server/orders/service';
import { renderStatementPdf } from '@/server/orders/invoice';
import { resetSetting, setSetting } from '@/server/settings';
import { buildOpenApi } from '@/server/api/openapi';
import { pdfInfo, pdfText as rawText, renderPdf, ink } from './pdf-helpers';

let w: World;
let c: Record<string, Client>;
let o: Awaited<ReturnType<typeof mkOrder>>;

/** poppler wraps right-to-left runs in bidi control characters; they are not part of the words */
const pdfText = async (b: Buffer) => (await rawText(b)).replace(/[\u202a-\u202e\u2066-\u2069]/g, '');

const text = async (id = o.orderId, who = w.admin) => pdfText((await renderStatementPdf(who, id)).buffer);
/** letters of a word, sorted: poppler may return Arabic words in either direction */
const canon = (s: string) => [...s].sort().join('');
const hasWord = (t: string, target: string) => t.split(/\s+/).some((x) => canon(x) === canon(target));

beforeAll(async () => {
  w = await world();
  c = await clients(w);
  const sup = await mkSupplier(w);
  // 2 × 50 + 1 × 30 = 130; the buying price (23.45) must never reach the customer's page
  o = await mkOrder(w, { name: 'ليلى الحسن', items: [{ name: 'سماعة بلوتوث', qty: 2, sell: '50' }, { name: 'شاحن سريع', qty: 1, sell: '30' }], deposit: '40' });
  await buy(w, sup, [{ itemId: o.itemIds[0], qty: 2, cost: '23.45' }, { itemId: o.itemIds[1], qty: 1, cost: '11.11' }]);
  await proposeAdjustment(w.admin, o.orderId, { kind: 'discount', amount: '10', reason: 'خصم ولاء' }); // admin → approved at once
  await proposeAdjustment(w.sales, o.orderId, { kind: 'surcharge', amount: '7.77', reason: 'رسوم لم تُعتمد بعد' }); // stays pending
  await recordPayment(w.sales, { orderId: o.orderId, kind: 'later', amount: '13.13', currency: 'USD' }); // recorded, not approved
}, 120_000);

describe('order statement PDF (customer-facing)', () => {
  it('shows items, approved adjustments, approved payments and what is still due', async () => {
    const r = await renderStatementPdf(w.admin, o.orderId);
    expect(r.contentType).toBe('application/pdf');
    expect(r.filename).toBe(`statement-${o.ref}.pdf`);
    expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    const t = await pdfText(r.buffer);
    expect(t).toContain(o.ref);
    for (const n of ['100.00', '50.00', '30.00', '130.00', '120.00', '40.00', '80.00']) expect(t, n).toContain(n); // 130 − 10 = 120; paid 40; due 80
    for (const word of ['سماعة', 'بلوتوث', 'شاحن', 'ليلى', 'الحسن', 'خصم', 'عربون', 'المتبقي']) expect(hasWord(t, word), word).toBe(true);
    // the document says what it is
    expect(t).toContain('كشف');
  });

  it('never carries purchase costs, profit, or anything that is not approved', async () => {
    const t = await text();
    for (const secret of ['23.45', '11.11', '46.90', '7.77', '13.13']) expect(t, secret).not.toContain(secret);
    for (const word of ['ربح', 'تكلفة', 'عمولة']) expect(hasWord(t, word), word).toBe(false);
  });

  it('turns into a credit line when the customer has paid more than the order is worth', async () => {
    const extra = await mkOrder(w, { name: 'نور الدين', items: [{ qty: 1, sell: '20' }], deposit: '20' });
    const p = await recordPayment(w.sales, { orderId: extra.orderId, kind: 'later', amount: '5', currency: 'USD' });
    await approvePayment(w.accountant, p.id);
    const t = await text(extra.orderId);
    expect(hasWord(t, 'دائن')).toBe(true);
    expect(t).toContain('25.00');
    expect(hasWord(t, 'المتبقي')).toBe(false);
  });

  it('payment instructions come from a setting and only appear while something is due', async () => {
    await setSetting(w.admin, 'invoice.payment_instructions', 'حوّل المبلغ إلى مكتب الصرافة المعتمد');
    await setSetting(w.admin, 'invoice.footer_text', 'نص تذييل مخصص للتجربة');
    try {
      const due = await text();
      expect(hasWord(due, 'الصرافة')).toBe(true);
      expect(hasWord(due, 'تذييل')).toBe(true);
      const paid = await mkOrder(w, { items: [{ qty: 1, sell: '10' }], deposit: '10' });
      expect(hasWord(await text(paid.orderId), 'الصرافة')).toBe(false); // nothing due → no instructions
    } finally {
      await resetSetting(w.admin, 'invoice.payment_instructions');
      await resetSetting(w.admin, 'invoice.footer_text');
    }
    expect(hasWord(await text(), 'الصرافة')).toBe(false);
  });

  it('long orders continue on more pages with the table header repeated', async () => {
    const many = await mkOrder(w, { name: 'عميل كبير', items: Array.from({ length: 45 }, (_, i) => ({ name: `صنف رقم ${i + 1}`, qty: 1 + (i % 3), sell: '12.5' })) });
    const r = await renderStatementPdf(w.admin, many.orderId);
    const info = await pdfInfo(r.buffer);
    expect(Number(info.Pages)).toBeGreaterThanOrEqual(2);
    const t = await pdfText(r.buffer);
    for (const n of [1, 22, 45]) expect(hasWord(t, String(n)), `item ${n}`).toBe(true);
    const pages = await renderPdf(r.buffer, 60);
    for (const g of pages) expect(ink(g)).toBeGreaterThan(0);
  });

  it('each print is audited', async () => {
    const before = (await w.db.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'order.statement_print' AND entity_id = $1", [o.orderId])).rows[0].n;
    await renderStatementPdf(w.admin, o.orderId);
    const rows = (await w.db.query<{ after: any }>("SELECT after FROM audit_logs WHERE action = 'order.statement_print' AND entity_id = $1 ORDER BY id", [o.orderId])).rows;
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)!.after).toMatchObject({ ref: o.ref, net: '120.00', remaining: '80.00' });
  });
});

describe('GET /orders/:id/statement', () => {
  it('serves the PDF to the order owner and to the accountant', async () => {
    for (const who of [c.sales, c.accountant, c.admin]) {
      const r = await who.get(`/orders/${o.orderId}/statement`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('application/pdf');
      expect(r.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    }
  });

  it("is a 404 for another sales rep's order and a 403 for roles that may not see selling prices", async () => {
    expect((await c.sales2.get(`/orders/${o.orderId}/statement`)).status).toBe(404);
    for (const who of [c.warehouse, c.courier]) expect((await who.get(`/orders/${o.orderId}/statement`)).status).toBe(403);
    const missing = await c.admin.get('/orders/00000000-0000-4000-8000-000000000000/statement');
    expect(missing.status).toBe(404);
  });

  it('the statement is listed in the generated OpenAPI document with its permission', async () => {
    const spec: any = buildOpenApi();
    const op = spec.paths['/orders/{id}/statement']?.get;
    expect(op).toBeTruthy();
    expect(JSON.stringify(op)).toContain('orders.view_prices');
  });
});
