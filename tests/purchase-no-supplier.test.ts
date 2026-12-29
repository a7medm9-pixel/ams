import { beforeAll, describe, expect, it } from 'vitest';
import { recordPurchase, getPurchase, listPurchases, paySupplier, supplierBalances, updatePurchase } from '@/server/purchasing/service';
import { expectedReceipts } from '@/server/logistics/packages';
import { expectedItems, receiveItems } from '@/server/logistics/receipts';
import { runTaskRules } from '@/server/ops/tasks';
import { getOrder } from '@/server/orders/service';
import { cashFlowReport } from '@/server/reports';
import { world, type World } from './helpers';
import { buy, mkOrder, mkSupplier, type MadeOrder } from './flow-helpers';

const DAY = 86_400_000;

describe('a purchase without a supplier', () => {
  let w: World;
  let supplier: string;
  let o: MadeOrder;
  let id: string;
  beforeAll(async () => {
    w = await world();
    supplier = await mkSupplier(w, 'مورد الشارقة');
    o = await mkOrder(w, { items: [{ name: 'حذاء', qty: 2, sell: '100', site: '60' }] });
    id = (await recordPurchase(w.purchasing, { currency: 'USD', expectedArrivalAt: new Date(Date.now() - 5 * DAY), items: [{ orderItemId: o.itemIds[0], qty: 2, unitCost: '45' }] })).id;
  }, 120_000);
  const cashOut = async () => (await cashFlowReport(w.admin, {})).totals;

  it('is recorded, listed and opened like any other', async () => {
    expect((await getPurchase(w.purchasing, id)).purchase).toMatchObject({ supplier_id: null, supplier_name: null });
    expect((await listPurchases(w.purchasing)).rows).toMatchObject([{ id, supplier_name: null, qty: 2 }]);
    expect((await listPurchases(w.purchasing, { supplierId: 'none' })).rows).toHaveLength(1);
    expect((await listPurchases(w.purchasing, { supplierId: supplier })).rows).toHaveLength(0);
    const ref = (await listPurchases(w.purchasing)).rows[0].ref;
    expect((await listPurchases(w.purchasing, { q: ref })).rows).toHaveLength(1);
  });

  it('counts in the profit of the order', async () => {
    expect((await getOrder(w.admin, o.orderId)).finance).toMatchObject({ costUsd: '90.00', costIsPlanned: false, grossProfitUsd: '110.00' });
  });

  it('nothing is owed to anyone for it, and the money is out on the day of the purchase', async () => {
    expect((await supplierBalances(w.accountant)).map((b: any) => Number(b.purchased_usd))).toEqual([0]);
    expect(await cashOut()).toMatchObject({ supplierPaymentsUsd: '90.00', outflowUsd: '90.00', netUsd: '-90.00' });
  });

  it('a late arrival is still followed up', async () => {
    await runTaskRules(w.db);
    const t = (await w.db.query<{ title: string }>('SELECT title FROM tasks WHERE purchase_id = $1', [id])).rows;
    expect(t).toHaveLength(1);
    expect(t[0].title).toMatch(/^تأخر وصول المشتريات PUR-\S+$/);
  });

  it('the warehouse sees it as expected and receives it', async () => {
    expect((await expectedReceipts(w.warehouse)).map((x: any) => [x.purchaseId, x.supplierName])).toEqual([[id, null]]);
    expect(await expectedItems(w.warehouse, { q: 'حذاء' })).toMatchObject([{ orderItemId: o.itemIds[0], remaining: 2, supplierNames: null }]);
    await receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: o.itemIds[0], qty: 1 }] });
    expect((await getPurchase(w.purchasing, id)).purchase.status).toBe('partially_received');
  });

  it('the supplier can be set later: then it is owed, and only its payments are money out', async () => {
    await updatePurchase(w.purchasing, id, { supplierId: supplier });
    expect((await getPurchase(w.purchasing, id)).purchase).toMatchObject({ supplier_name: 'مورد الشارقة' });
    expect((await supplierBalances(w.accountant)).map((b: any) => Number(b.balance_usd))).toEqual([90]);
    expect((await cashOut()).supplierPaymentsUsd).toBe('0.00');
    await paySupplier(w.accountant, { supplierId: supplier, purchaseId: id, amount: '90', currency: 'USD' });
    expect((await cashOut()).supplierPaymentsUsd).toBe('90.00'); // not twice
    await expect(updatePurchase(w.purchasing, id, { supplierId: null })).rejects.toMatchObject({ code: 'SUPPLIER_PAID' });
    await updatePurchase(w.purchasing, id, { invoiceNumber: 'INV-7' }); // the rest stays editable, and the supplier stays
    expect((await getPurchase(w.purchasing, id)).purchase).toMatchObject({ supplier_id: supplier, invoice_number: 'INV-7' });
    const log = (await w.db.query<any>("SELECT before, after FROM audit_logs WHERE action = 'purchase.supplier' AND entity_id = $1", [id])).rows;
    expect(log).toMatchObject([{ before: { supplierId: null }, after: { supplierId: supplier } }]);
  });

  it('a supplier that is given must exist', async () => {
    const x = await mkOrder(w, { items: [{ qty: 1, sell: '10', site: '5' }] });
    await expect(buy(w, '00000000-0000-4000-8000-000000000000', [{ itemId: x.itemIds[0], qty: 1, cost: '5' }])).rejects.toMatchObject({ status: 404 });
    await expect(updatePurchase(w.purchasing, id, { supplierId: '00000000-0000-4000-8000-000000000000' })).rejects.toBeTruthy();
  });

  it('a cancelled one is not money out', async () => {
    const before = Number((await cashOut()).supplierPaymentsUsd);
    const x = await mkOrder(w, { items: [{ qty: 1, sell: '50', site: '30' }] });
    const p = await recordPurchase(w.purchasing, { supplierId: null, currency: 'USD', items: [{ orderItemId: x.itemIds[0], qty: 1, unitCost: '25' }] });
    expect(Number((await cashOut()).supplierPaymentsUsd)).toBe(before + 25);
    const { cancelPurchase } = await import('@/server/purchasing/service');
    await cancelPurchase(w.purchasing, p.id, 'ألغى الزبون');
    expect(Number((await cashOut()).supplierPaymentsUsd)).toBe(before);
  });
});
