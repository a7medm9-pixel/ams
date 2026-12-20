import { beforeAll, describe, expect, it } from 'vitest';
import { createOrder, confirmOrder, getOrder } from '@/server/orders/service';
import { createDelivery, recordOutcome } from '@/server/logistics/deliveries';
import { cancelPackage, getPackage, warehouseSummary } from '@/server/logistics/packages';
import { expectedItems, listStock, packCarton, receiveItems, unpackCarton, voidStock } from '@/server/logistics/receipts';
import { buy, mkOrder, mkSupplier, shipAndReceive, type MadeOrder } from './flow-helpers';
import { world, type World } from './helpers';

/**
 * The warehouse opens every supplier parcel, records which order lines arrived, and later packs units of several orders
 * into one big carton for shipping. The carton is an ordinary package from then on.
 */
let w: World;
let A: MadeOrder; // 2 lines: 3 × headphones, 1 × watch
let B: MadeOrder; // 1 line: 2 × shoes
let C: MadeOrder; // slow shipping
let supplier: string;

const status = async (id: string) => (await w.db.query<{ derived_status: string }>('SELECT derived_status FROM orders WHERE id = $1', [id])).rows[0].derived_status;
const purchaseStatus = async (itemId: string) =>
  (await w.db.query<{ status: string }>('SELECT p.status FROM purchases p JOIN purchase_items pi ON pi.purchase_id = p.id WHERE pi.order_item_id = $1', [itemId])).rows[0].status;
const stockOf = async (itemId: string) => (await listStock(w.warehouse, { warehouseId: w.wh.ae })).find((r) => r.orderItemId === itemId)?.qty ?? 0;

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w, 'أمازون');
  A = await mkOrder(w, { items: [{ name: 'سماعة', qty: 3, sell: '50' }, { name: 'ساعة', qty: 1, sell: '120' }] });
  B = await mkOrder(w, { items: [{ name: 'حذاء', qty: 2, sell: '70' }] });
  C = await mkOrder(w, { items: [{ name: 'كرسي', qty: 1, sell: '90' }], method: 'slow' });
  await buy(w, supplier, [{ itemId: A.itemIds[0], qty: 3, cost: '30' }, { itemId: A.itemIds[1], qty: 1, cost: '80' }]);
  await buy(w, supplier, [{ itemId: B.itemIds[0], qty: 2, cost: '40' }]);
  await buy(w, supplier, [{ itemId: C.itemIds[0], qty: 1, cost: '60' }]);
}, 120_000);

describe('receiving order items', () => {
  it('lists what is expected, item by item, searchable by order number — without costs or customers', async () => {
    const all = await expectedItems(w.warehouse, { warehouseId: w.wh.ae });
    expect(all.map((x) => x.orderItemId).sort()).toEqual([...A.itemIds, ...B.itemIds, ...C.itemIds].sort());
    const byRef = await expectedItems(w.warehouse, { q: A.ref });
    expect(byRef.map((x) => [x.name, x.remaining])).toEqual([['سماعة', 3], ['ساعة', 1]]);
    const text = JSON.stringify(all);
    for (const secret of ['"30"', '"80"', 'unit_cost', 'sell', '+963']) expect(text).not.toContain(secret);
  });

  it('receives part of a line: the order is "arrived" for those units, the purchase is partly received', async () => {
    await receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: A.itemIds[0], qty: 2 }], supplierTrackingRef: 'AMZ-1' });
    expect(await purchaseStatus(A.itemIds[0])).toBe('partially_received');
    expect(await stockOf(A.itemIds[0])).toBe(2);
    expect((await expectedItems(w.warehouse, { q: A.ref })).find((x) => x.orderItemId === A.itemIds[0])?.remaining).toBe(1);
    // the order's slowest unit is still "purchased"; 2 units already reached the origin warehouse
    const parts = (await w.db.query<{ status_parts: any }>('SELECT status_parts FROM orders WHERE id = $1', [A.orderId])).rows[0].status_parts;
    expect(parts.byStage.origin_received).toBe(2);
    const d = await getOrder(w.admin, A.orderId);
    expect(d.items.find((i: any) => i.id === A.itemIds[0])?.qtyPackaged).toBe(2);
  });

  it('refuses more than was bought and not yet received', async () => {
    await expect(receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: A.itemIds[0], qty: 2 }] })).rejects.toMatchObject({ code: 'OVER_RECEIPT' });
  });

  it('receives the rest of several orders at once', async () => {
    await receiveItems(w.warehouse, {
      warehouseId: w.wh.ae,
      items: [{ orderItemId: A.itemIds[0], qty: 1 }, { orderItemId: A.itemIds[1], qty: 1 }, { orderItemId: B.itemIds[0], qty: 2 }, { orderItemId: C.itemIds[0], qty: 1 }],
    });
    expect(await status(A.orderId)).toBe('origin_received');
    expect(await status(B.orderId)).toBe('origin_received');
    expect(await purchaseStatus(A.itemIds[0])).toBe('received');
    expect(await expectedItems(w.warehouse, {})).toHaveLength(0);
    const sum = (await warehouseSummary(w.warehouse)).find((x: any) => x.id === w.wh.ae);
    expect(sum.unpacked_units).toBe(7);
  });

  it('only warehouse staff receive', async () => {
    await expect(receiveItems(w.sales, { warehouseId: w.wh.ae, items: [{ orderItemId: A.itemIds[0], qty: 1 }] })).rejects.toMatchObject({ status: 403 });
    await expect(expectedItems(w.sales, {})).rejects.toMatchObject({ status: 403 });
  });
});

describe('packing cartons', () => {
  let carton: { id: string; code: string };

  it('does not mix fast and slow shipping in one carton', async () => {
    await expect(
      packCarton(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: B.itemIds[0], qty: 2 }, { orderItemId: C.itemIds[0], qty: 1 }] }),
    ).rejects.toMatchObject({ code: 'MIXED_SHIPPING_METHOD' });
  });

  it('packs only what is in stock', async () => {
    await expect(packCarton(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: B.itemIds[0], qty: 3 }] })).rejects.toMatchObject({ code: 'NOT_IN_STOCK' });
  });

  it('packs units of two orders into one carton', async () => {
    carton = await packCarton(w.warehouse, {
      warehouseId: w.wh.ae, weightKg: '9.5', lengthCm: '60', widthCm: '40', heightCm: '40',
      items: [{ orderItemId: A.itemIds[0], qty: 3 }, { orderItemId: A.itemIds[1], qty: 1 }, { orderItemId: B.itemIds[0], qty: 2 }],
    });
    const p = await getPackage(w.warehouse, carton.id);
    expect(p.package.packed_from_stock).toBe(true);
    expect(p.package.status).toBe('origin_received');
    expect(p.items.map((i: any) => [i.order_ref, i.qty]).sort()).toEqual([[A.ref, 3], [A.ref, 1], [B.ref, 2]].sort());
    expect(await stockOf(A.itemIds[0])).toBe(0);
    expect(await stockOf(C.itemIds[0])).toBe(1);
    expect(await status(A.orderId)).toBe('origin_received');
    const d = await getOrder(w.admin, A.orderId);
    expect(d.items.find((i: any) => i.id === A.itemIds[0])?.qtyPackaged).toBe(3); // received, counted once
  });

  it('unpacks a carton back into stock, and the units can be packed again', async () => {
    await unpackCarton(w.warehouse, carton.id, 'نسيت قطعة');
    expect(await stockOf(A.itemIds[0])).toBe(3);
    expect(await stockOf(B.itemIds[0])).toBe(2);
    expect(await purchaseStatus(A.itemIds[0])).toBe('received'); // still received: only the carton was opened
    expect(await status(A.orderId)).toBe('origin_received');
    carton = await packCarton(w.warehouse, {
      warehouseId: w.wh.ae, weightKg: '9.8',
      items: [{ orderItemId: A.itemIds[0], qty: 3 }, { orderItemId: A.itemIds[1], qty: 1 }, { orderItemId: B.itemIds[0], qty: 2 }],
    });
    expect(await stockOf(A.itemIds[0])).toBe(0);
  });

  it('ships the carton and delivers each customer only their own items', async () => {
    await shipAndReceive(w, { origin: 'AE', packageIds: [carton.id], originWh: w.wh.ae, costMethod: 'grouped' });
    expect(await status(A.orderId)).toBe('destination_received');
    expect(await status(B.orderId)).toBe('destination_received');
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: carton.id, orderItemId: B.itemIds[0], qty: 2 }] });
    await recordOutcome(w.courier, d.id, { allDelivered: true });
    expect(await status(B.orderId)).toBe('delivered');
    expect(await status(A.orderId)).toBe('destination_received');
    await expect(unpackCarton(w.admin, carton.id, 'x')).rejects.toMatchObject({ code: 'NOT_CANCELLABLE' });
  });
});

describe('correcting a receipt', () => {
  it('voids units received by mistake: back to "awaiting arrival"', async () => {
    await expect(voidStock(w.warehouse, { orderItemId: C.itemIds[0], warehouseId: w.wh.ae, qty: 1, reason: 'خطأ' })).rejects.toMatchObject({ status: 403 });
    await voidStock(w.admin, { orderItemId: C.itemIds[0], warehouseId: w.wh.ae, qty: 1, reason: 'سُجّل بالخطأ' });
    expect(await stockOf(C.itemIds[0])).toBe(0);
    expect(await purchaseStatus(C.itemIds[0])).toBe('shipped');
    expect(await status(C.orderId)).toBe('supplier_transit');
    expect((await expectedItems(w.warehouse, {})).map((x) => x.orderItemId)).toEqual([C.itemIds[0]]);
  });

  it('cancelling a packed carton unpacks it instead of touching the purchases', async () => {
    await receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: C.itemIds[0], qty: 1 }] });
    const box = await packCarton(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: C.itemIds[0], qty: 1 }] });
    await cancelPackage(w.admin, box.id, 'إعادة تعبئة');
    expect(await stockOf(C.itemIds[0])).toBe(1);
    expect(await purchaseStatus(C.itemIds[0])).toBe('received');
  });
});

describe("the customer's own goods (shipping only)", () => {
  it('are received without a purchase, up to the ordered quantity', async () => {
    const o = await createOrder(w.sales, {
      newCustomer: { fullName: 'عميل شحن', phone: '+963933099001' }, serviceType: 'shipping_only', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD',
      depositRequired: '0', governorate: 'دمشق', address: 'المزة', items: [{ name: 'لابتوب العميل', qty: 1, sellUnitPrice: '25', isCustomerOwned: true }], submit: true,
    });
    await confirmOrder(w.sales, o.id);
    const item = (await w.db.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [o.id])).rows[0].id;
    expect((await expectedItems(w.warehouse, { q: o.ref })).map((x) => [x.remaining, x.customerOwned])).toEqual([[1, true]]);
    await expect(receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: item, qty: 2 }] })).rejects.toMatchObject({ code: 'OVER_RECEIPT' });
    await receiveItems(w.warehouse, { warehouseId: w.wh.ae, items: [{ orderItemId: item, qty: 1 }] });
    expect(await status(o.id)).toBe('origin_received');
    expect(await expectedItems(w.warehouse, { q: o.ref })).toHaveLength(0);
  });
});
