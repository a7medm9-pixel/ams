import type { Ctx } from '@/server/ctx';
import { approvePayment, recordPayment } from '@/server/finance/payments';
import { recordExpense, approveExpense } from '@/server/finance/expenses';
import { createOrder, confirmOrder } from '@/server/orders/service';
import { recordPurchase, saveSupplier } from '@/server/purchasing/service';
import { receivePackage } from '@/server/logistics/packages';
import { createShipment, addPackages, confirmShipment, departShipment, arriveShipment, receiveShipment } from '@/server/logistics/shipments';
import { createDelivery, recordOutcome } from '@/server/logistics/deliveries';
import type { World } from './helpers';

let seq = 0;
const nextPhone = () => `+9639330${String(10000 + ++seq).slice(-5)}`;

export interface MadeOrder {
  orderId: string;
  ref: string;
  customerId: string;
  itemIds: string[];
}

/** Draft → submitted → (optional approved deposit) → confirmed. Prices are order-currency USD unless stated. */
export async function mkOrder(
  w: World,
  o: { name?: string; items: { name?: string; qty: number; sell: string; site?: string; siteCurrency?: string }[]; deposit?: string; country?: string; method?: 'fast' | 'slow'; serviceType?: 'retail' | 'wholesale' | 'shipping_only'; currency?: string; by?: Ctx },
): Promise<MadeOrder> {
  const by = o.by ?? w.sales;
  const created = await createOrder(by, {
    newCustomer: { fullName: o.name ?? `عميل ${seq + 1}`, phone: nextPhone() },
    serviceType: o.serviceType ?? 'retail',
    purchaseCountry: o.country ?? 'AE',
    shippingMethod: o.method ?? 'fast',
    currency: o.currency ?? 'USD',
    depositRequired: o.deposit ?? '0',
    governorate: 'دمشق',
    address: 'المزة - شارع الجلاء',
    items: o.items.map((i, n) => ({ name: i.name ?? `منتج ${n + 1}`, qty: i.qty, sellUnitPrice: i.sell, sitePrice: i.site ?? null, siteCurrency: i.siteCurrency ?? null })),
    submit: true,
    // items without a website price stand for records of the previous system: the commission falls back to the actual cost
  }, { imported: o.items.some((i) => i.site == null) });
  if (o.deposit && Number(o.deposit) > 0) {
    const p = await recordPayment(by, { orderId: created.id, kind: 'deposit', amount: o.deposit, currency: o.currency ?? 'USD' });
    await approvePayment(w.accountant, p.id);
  }
  await confirmOrder(by, created.id);
  const itemIds = (await w.db.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1 ORDER BY position', [created.id])).rows.map((r) => r.id);
  const customerId = (await w.db.query<{ customer_id: string }>('SELECT customer_id FROM orders WHERE id = $1', [created.id])).rows[0].customer_id;
  return { orderId: created.id, ref: created.ref, customerId, itemIds };
}

export async function mkSupplier(w: World, name = 'مورد تجريبي') {
  return (await saveSupplier(w.purchasing, { name, platform: 'other', country: 'AE' })).id;
}

export async function buy(w: World, supplierId: string, lines: { itemId: string; qty: number; cost: string }[], currency = 'USD') {
  return recordPurchase(w.purchasing, { supplierId, currency, items: lines.map((l) => ({ orderItemId: l.itemId, qty: l.qty, unitCost: l.cost })) });
}

export async function receive(w: World, warehouseId: string, items: { itemId: string; qty: number }[], extra: { weightKg?: string; method?: 'fast' | 'slow'; tracking?: string } = {}) {
  return receivePackage(w.warehouse, {
    warehouseId,
    items: items.map((i) => ({ orderItemId: i.itemId, qty: i.qty })),
    weightKg: extra.weightKg ?? '2.5',
    shippingMethod: extra.method ?? 'fast',
    supplierTrackingRef: extra.tracking,
  });
}

export const categoryId = async (w: World, key: string) => (await w.db.query<{ id: string }>('SELECT id FROM expense_categories WHERE key = $1', [key])).rows[0].id;

/** Records an expense as the logistics/accounting role and approves it with the accountant. */
export async function expense(
  w: World,
  by: Ctx,
  o: { key: string; amount: string; owner: 'order' | 'shipment' | 'general'; orderId?: string; shipmentId?: string; sliceShipmentId?: string; currency?: string },
) {
  const e = await recordExpense(by, {
    categoryId: await categoryId(w, o.key),
    ownerType: o.owner,
    orderId: o.orderId,
    shipmentId: o.shipmentId,
    sliceShipmentId: o.sliceShipmentId,
    amount: o.amount,
    currency: o.currency ?? 'USD',
  });
  if (e.status !== 'approved') await approveExpense(w.accountant, e.id);
  return e.id;
}

/** package → shipment → confirmed → departed → arrived → received at the Damascus warehouse. */
export async function shipAndReceive(w: World, opts: { origin: string; packageIds: string[]; originWh: string; costMethod?: 'grouped' | 'individual' | 'mixed'; method?: 'fast' | 'slow' }) {
  const sh = await createShipment(w.logistics, {
    originCountry: opts.origin,
    shippingMethod: opts.method ?? 'fast',
    originWarehouseId: opts.originWh,
    destinationWarehouseId: w.wh.sy,
    costMethod: opts.costMethod,
    packageIds: opts.packageIds,
    etaExpected: new Date(Date.now() + 10 * 86400_000),
  });
  await confirmShipment(w.logistics, sh.id);
  await departShipment(w.logistics, sh.id);
  await arriveShipment(w.logistics, sh.id);
  await receiveShipment(w.logistics, sh.id, { warehouseId: w.wh.sy, receiveAll: true });
  return sh;
}

export { addPackages };

/**
 * One-item order carried all the way to "delivered": purchase → receipt → its own shipment → courier delivery.
 * `cost` and `sell` are unit prices in USD; returns ids useful to the caller.
 */
export async function deliverFully(
  w: World,
  o: { sell: string; cost: string; site?: string; qty?: number; by?: Ctx; supplierId: string; costMethod?: 'grouped' | 'individual' | 'mixed'; deposit?: string; /** cash the courier collects on delivery (USD) */ collect?: string },
) {
  const qty = o.qty ?? 1;
  const made = await mkOrder(w, { items: [{ qty, sell: o.sell, site: o.site }], by: o.by, deposit: o.deposit });
  await buy(w, o.supplierId, [{ itemId: made.itemIds[0], qty, cost: o.cost }]);
  const pkg = await receive(w, w.wh.ae, [{ itemId: made.itemIds[0], qty }]);
  const shipment = await shipAndReceive(w, { origin: 'AE', packageIds: [pkg.id], originWh: w.wh.ae, costMethod: o.costMethod ?? 'individual' });
  const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pkg.id, orderItemId: made.itemIds[0], qty }] });
  await recordOutcome(w.courier, d.id, { allDelivered: true, collections: o.collect ? [{ orderId: made.orderId, amount: o.collect, currency: 'USD' }] : undefined });
  return { ...made, packageId: pkg.id, shipmentId: shipment.id, deliveryId: d.id };
}
