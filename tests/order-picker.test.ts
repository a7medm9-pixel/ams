import { beforeAll, describe, expect, it } from 'vitest';
import { foldText, searchWords } from '@/server/common';
import { recordExpense } from '@/server/finance/expenses';
import { listShipments } from '@/server/logistics/shipments';
import { listOrders } from '@/server/orders/service';
import { ctxOf, makeUser, world, type World } from './helpers';
import { buy, categoryId, mkOrder, mkSupplier, receive, shipAndReceive, type MadeOrder } from './flow-helpers';

describe('picking an order or a shipment from a list (expenses, tasks)', () => {
  let w: World;
  let samer: MadeOrder;
  let ahmad: MadeOrder;
  let big: MadeOrder;
  beforeAll(async () => {
    w = await world();
    samer = await mkOrder(w, { name: 'سامر الحلبي', items: [{ name: 'حذاء رياضي أسود', qty: 1, sell: '60', site: '40' }] });
    ahmad = await mkOrder(w, { name: 'أحمد خولة', items: [{ name: 'حقيبة جلد', qty: 1, sell: '80', site: '50' }, { name: 'ساعة', qty: 1, sell: '30', site: '20' }] });
    big = await mkOrder(w, { name: 'سامر ديب', items: ['قميص', 'بنطال', 'جاكيت', 'نظارة شمسية'].map((name) => ({ name, qty: 1, sell: '20', site: '10' })) });
  }, 120_000);
  const find = async (q?: string) => (await listOrders(w.admin, { q })).rows as any[];
  const refs = async (q?: string) => (await find(q)).map((r) => r.ref).sort();

  it('with nothing typed: every order, newest first, with the customer and what was ordered', async () => {
    const rows = await find();
    expect(rows.map((r) => r.ref)).toEqual([big.ref, ahmad.ref, samer.ref]);
    expect(rows[0]).toMatchObject({ customer: { name: 'سامر ديب' }, itemNames: ['قميص', 'بنطال', 'جاكيت'], itemsCount: 4 });
  });

  it('by customer, by number, or by the item', async () => {
    expect(await refs('سامر')).toEqual([samer.ref, big.ref].sort());
    expect(await refs(samer.ref)).toEqual([samer.ref]);
    expect(await refs(samer.ref.slice(-5))).toEqual([samer.ref]);
    expect(await refs('حذاء')).toEqual([samer.ref]);
    expect(await refs('لا يوجد شيء كهذا')).toEqual([]);
  });

  it('several words may describe different things: the customer and the item', async () => {
    expect(await refs('سامر حذاء')).toEqual([samer.ref]);
    expect(await refs('حذاء سامر')).toEqual([samer.ref]);
    expect(await refs('أحمد حذاء')).toEqual([]);
  });

  it('an item far down the order is shown first when it is the one searched for', async () => {
    const [r] = await find('نظارة');
    expect(r.ref).toBe(big.ref);
    expect(r.itemNames[0]).toBe('نظارة شمسية');
  });

  it('spelling variants of Arabic letters, short vowels and Arabic digits do not matter', async () => {
    expect(await refs('احمد خوله')).toEqual([ahmad.ref]);
    expect(await refs('حقيبه')).toEqual([ahmad.ref]);
    expect(await refs('حَقيبة')).toEqual([ahmad.ref]);
    const arabicDigits = samer.ref.slice(-5).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]);
    expect(await refs(arabicDigits)).toEqual([samer.ref]);
    expect(foldText('إلى مؤسّسة ٣٤')).toBe('الي موسسه 34');
  });

  it('typed wildcards are plain characters', async () => {
    expect(searchWords('50% a_b')).toEqual(['%50\\%%', '%a\\_b%']);
    expect(await refs('%')).toEqual([]);
    expect(await refs('_')).toEqual([]);
    expect(await refs("'; --")).toEqual([]);
  });

  it('the phone still works, also with spaces', async () => {
    const phone = (await w.db.query<{ phone: string }>('SELECT phone FROM customers WHERE id = $1', [samer.customerId])).rows[0].phone;
    const local = '0' + phone.replace(/^\+?963/, '');
    expect(await refs(local)).toEqual([samer.ref]);
    expect(await refs(`${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`)).toEqual([samer.ref]);
  });

  it('nobody finds an order he may not see', async () => {
    const other = await ctxOf(w.db, await makeUser(w.db, 'sales.other', ['sales']));
    expect((await listOrders(other, { q: 'حذاء' })).rows).toEqual([]);
  });

  it('a shipment is found by whose goods it carries, and an expense can be recorded on what was picked', async () => {
    const supplier = await mkSupplier(w);
    await buy(w, supplier, [{ itemId: samer.itemIds[0], qty: 1, cost: '35' }]);
    const pkg = await receive(w, w.wh.ae, [{ itemId: samer.itemIds[0], qty: 1 }]);
    const sh = await shipAndReceive(w, { origin: 'AE', packageIds: [pkg.id], originWh: w.wh.ae, costMethod: 'grouped' });
    const ships = async (q?: string) => (await listShipments(w.admin, { q, scope: 'costable' })).rows as any[];
    expect((await ships()).map((s) => s.id)).toEqual([sh.id]);
    for (const q of ['سامر', 'حذاء', samer.ref, 'سامر حذاء']) expect((await ships(q)).map((s) => s.id), q).toEqual([sh.id]);
    expect(await ships('أحمد')).toEqual([]);
    expect((await ships())[0].carries).toEqual([`سامر الحلبي (${samer.ref})`]);

    const cat = await categoryId(w, 'other').catch(async () => (await w.db.query<{ id: string }>('SELECT id FROM expense_categories WHERE is_active LIMIT 1')).rows[0].id);
    const base = { categoryId: cat, amount: '5', currency: 'USD' };
    await recordExpense(w.admin, { ...base, ownerType: 'order', orderId: (await find('حقيبه'))[0].id });
    await recordExpense(w.admin, { ...base, ownerType: 'shipment', shipmentId: (await ships('سامر'))[0].id });
    const own = (await w.db.query<any>('SELECT owner_type, owner_order_id, owner_shipment_id FROM expenses ORDER BY created_at')).rows;
    expect(own).toMatchObject([{ owner_type: 'order', owner_order_id: ahmad.orderId }, { owner_type: 'shipment', owner_shipment_id: sh.id }]);

    await w.db.query("UPDATE shipments SET financial_status = 'closed' WHERE id = $1", [sh.id]);
    expect(await ships()).toEqual([]); // closed: takes no more expenses
    expect((await listShipments(w.admin, {})).rows).toHaveLength(1);
  });
});
