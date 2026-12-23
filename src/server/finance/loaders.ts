import { D, ZERO, sum, type Dec } from '@/lib/money';
import type { Queryable } from '../db';
import {
  computeBalance,
  computeOrderMoney,
  computeOrderProfit,
  computeShipmentProfit,
  sliceItem,
  type CostMethod,
  type ItemInput,
  type OrderMoney,
  type OrderProfit,
  type Slice,
  type ShipmentProfit,
} from './engine';

/** Loads the data the pure engine needs and returns its results. No business rules live here beyond data gathering. */
export interface OrderFinance {
  orderId: string;
  currency: string;
  fxRate: string;
  depositRequired: Dec;
  money: OrderMoney;
  netValueCcy: Dec;
  paidApprovedCcy: Dec;
  paidPendingCcy: Dec;
  /** USD actually received (approved, net of reversals/refunds) */
  receivedUsd: Dec;
  balance: ReturnType<typeof computeBalance>;
  depositSatisfied: boolean;
  /** USD value of receipts minus the USD value of the credited amount at the order's locked rate (FX difference, shown separately) */
  fxDiffUsd: Dec;
}

export async function loadOrderFinance(q: Queryable, orderIds: string[]): Promise<Map<string, OrderFinance>> {
  const out = new Map<string, OrderFinance>();
  if (!orderIds.length) return out;
  const orders = (
    await q.query<{ id: string; currency: string; fx_rate: string; deposit_required: string }>(
      'SELECT id, currency, fx_rate::text, deposit_required::text FROM orders WHERE id = ANY($1::uuid[])',
      [orderIds],
    )
  ).rows;
  const items = (
    await q.query<{
      id: string; order_id: string; qty: number; qty_cancelled: number; qty_returned: number; sell_unit_price: string; is_customer_owned: boolean;
      buy_unit_price: string | null; buy_currency: string | null; buy_fx_rate: string | null;
      site_unit_price: string | null; site_currency: string | null; site_fx_rate: string | null;
    }>(
      `SELECT id, order_id, qty, qty_cancelled, qty_returned, sell_unit_price::text, is_customer_owned, buy_unit_price::text, buy_currency, buy_fx_rate::text,
              site_unit_price::text, site_currency, site_fx_rate::text
         FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, position, created_at, id`,
      [orderIds],
    )
  ).rows;
  const buys = items.length
    ? (
        await q.query<{ order_item_id: string; qty: number; unit_cost: string; fx: string }>(
          `SELECT pi.order_item_id, pi.qty, pi.unit_cost::text, p.fx_rate::text AS fx
             FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
            WHERE pi.order_item_id = ANY($1::uuid[]) AND NOT pi.cancelled AND p.status <> 'cancelled'`,
          [items.map((i) => i.id)],
        )
      ).rows
    : [];
  const adjs = (
    await q.query<{ order_id: string; kind: any; amount: string; status: any }>(
      'SELECT order_id, kind, amount::text, status FROM order_adjustments WHERE order_id = ANY($1::uuid[])',
      [orderIds],
    )
  ).rows;
  const pays = (
    await q.query<{ order_id: string; approved: string; pending: string; usd: string }>(
      `SELECT order_id,
              COALESCE(SUM(credited_amount * effect_sign) FILTER (WHERE status = 'approved'), 0)::text AS approved,
              COALESCE(SUM(credited_amount * effect_sign) FILTER (WHERE status = 'pending' AND entry_kind = 'payment'), 0)::text AS pending,
              COALESCE(SUM(usd_amount * effect_sign) FILTER (WHERE status = 'approved'), 0)::text AS usd
         FROM payments WHERE order_id = ANY($1::uuid[]) GROUP BY order_id`,
      [orderIds],
    )
  ).rows;
  const buysByItem = new Map<string, { qty: number; unitCost: string; fx: string }[]>();
  for (const b of buys) {
    const l = buysByItem.get(b.order_item_id) ?? [];
    l.push({ qty: b.qty, unitCost: b.unit_cost, fx: b.fx });
    buysByItem.set(b.order_item_id, l);
  }
  for (const o of orders) {
    const its: ItemInput[] = items
      .filter((i) => i.order_id === o.id)
      .map((i) => ({
        itemId: i.id,
        qty: i.qty,
        qtyCancelled: i.qty_cancelled,
        qtyReturned: i.qty_returned,
        sellUnitPrice: i.sell_unit_price,
        isCustomerOwned: i.is_customer_owned,
        // before anything is bought, the website price is the best estimate of the cost (marked "planned" until the real purchase)
        plannedUnitCost: i.buy_unit_price ?? i.site_unit_price,
        plannedCurrency: i.buy_unit_price != null ? i.buy_currency : i.site_currency,
        plannedFx: i.buy_unit_price != null ? i.buy_fx_rate : i.site_fx_rate,
        purchases: buysByItem.get(i.id) ?? [],
        siteUnitPrice: i.site_unit_price,
        siteFx: i.site_fx_rate,
      }));
    const money = computeOrderMoney({ currency: o.currency, fxRate: o.fx_rate }, its, adjs.filter((a) => a.order_id === o.id));
    const p = pays.find((x) => x.order_id === o.id);
    const approved = D(p?.approved ?? 0);
    const received = D(p?.usd ?? 0);
    const dep = D(o.deposit_required);
    out.set(o.id, {
      orderId: o.id,
      currency: o.currency,
      fxRate: o.fx_rate,
      depositRequired: dep,
      money,
      netValueCcy: money.netValueCcy,
      paidApprovedCcy: approved,
      paidPendingCcy: D(p?.pending ?? 0),
      receivedUsd: received,
      balance: computeBalance(money.netValueCcy, approved),
      depositSatisfied: dep.isZero() || approved.gte(dep),
      fxDiffUsd: received.minus(approved.div(D(o.fx_rate)).toDecimalPlaces(2)),
    });
  }
  return out;
}

// ───────────────────────────── slices & shipments ─────────────────────────────
interface PartRow {
  order_item_id: string;
  shipment_id: string;
  qty: number;
  created_at: Date;
}

/** Item → ordered list of (shipment, qty) it travels in. Packages that left a shipment as 'removed'/'cancelled' do not count. */
async function loadItemParts(q: Queryable, itemIds: string[]): Promise<Map<string, PartRow[]>> {
  const m = new Map<string, PartRow[]>();
  if (!itemIds.length) return m;
  const rows = (
    await q.query<PartRow>(
      `SELECT pi.order_item_id, s.id AS shipment_id, SUM(pi.qty - pi.qty_lost)::int AS qty, MIN(s.created_at) AS created_at
         FROM package_items pi
         JOIN shipment_packages sp ON sp.package_id = pi.package_id AND (sp.active OR sp.end_reason IN ('received','missing'))
         JOIN shipments s ON s.id = sp.shipment_id AND s.status <> 'cancelled'
        WHERE pi.order_item_id = ANY($1::uuid[])
        GROUP BY pi.order_item_id, s.id
       HAVING SUM(pi.qty - pi.qty_lost) > 0
        ORDER BY pi.order_item_id, MIN(s.created_at), s.id`,
      [itemIds],
    )
  ).rows;
  for (const r of rows) {
    const l = m.get(r.order_item_id) ?? [];
    l.push(r);
    m.set(r.order_item_id, l);
  }
  return m;
}

export const UNASSIGNED = 'unassigned';

/** Splits one order item across the shipments it travels in (units not on any shipment fall under UNASSIGNED). */
function slicesOfItem(orderId: string, money: OrderMoney['items'][number], parts: PartRow[]): Slice[] {
  if (money.qtyNet === 0) return [];
  let remaining = money.qtyNet;
  const ps: { key: string; qty: number }[] = [];
  for (const p of parts) {
    const take = Math.min(p.qty, remaining);
    if (take > 0) ps.push({ key: p.shipment_id, qty: take });
    remaining -= take;
  }
  if (remaining > 0) ps.push({ key: UNASSIGNED, qty: remaining });
  return sliceItem(orderId, money, ps);
}

/** Slices of every order item for the given shipments (each item's money is split across ALL its shipments, never duplicated). */
export async function loadShipmentSlices(q: Queryable, shipmentIds: string[]): Promise<Map<string, Slice[]>> {
  const bySh = new Map<string, Slice[]>(shipmentIds.map((s) => [s, []]));
  if (!shipmentIds.length) return bySh;
  const itemRows = (
    await q.query<{ order_item_id: string; order_id: string }>(
      `SELECT DISTINCT pi.order_item_id, oi.order_id
         FROM shipment_packages sp JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id
        WHERE sp.shipment_id = ANY($1::uuid[]) AND (sp.active OR sp.end_reason IN ('received','missing'))`,
      [shipmentIds],
    )
  ).rows;
  if (!itemRows.length) return bySh;
  const orderIds = [...new Set(itemRows.map((r) => r.order_id))];
  const fin = await loadOrderFinance(q, orderIds);
  const parts = await loadItemParts(q, itemRows.map((r) => r.order_item_id));
  const wanted = new Set(shipmentIds);
  for (const { order_item_id, order_id } of itemRows) {
    const money = fin.get(order_id)?.money.items.find((i) => i.itemId === order_item_id);
    if (!money) continue;
    for (const s of slicesOfItem(order_id, money, parts.get(order_item_id) ?? [])) {
      if (wanted.has(s.key)) bySh.get(s.key)!.push(s);
    }
  }
  return bySh;
}

/** Every slice of the given orders across ALL their shipments (+ UNASSIGNED). Used to attribute commissions to shipments exactly once. */
export async function loadOrderSlices(q: Queryable, orderIds: string[], fin?: Map<string, OrderFinance>): Promise<Map<string, Slice[]>> {
  const out = new Map<string, Slice[]>(orderIds.map((o) => [o, []]));
  if (!orderIds.length) return out;
  const f = fin ?? (await loadOrderFinance(q, orderIds));
  const parts = await loadItemParts(q, [...f.values()].flatMap((o) => o.money.items.map((i) => i.itemId)));
  for (const [orderId, of] of f) for (const money of of.money.items) out.get(orderId)!.push(...slicesOfItem(orderId, money, parts.get(money.itemId) ?? []));
  return out;
}

/** Orders shipped from this warehouse country have a known cost per order, so the commission may deduct it. */
export const NET_COMMISSION_COUNTRY = 'CN';

export interface CommissionCosts {
  /** approved shipping / customs / delivery expenses that belong to this order alone */
  totalUsd: Dec;
  /** the same amount by shipment (UNASSIGNED = recorded on the order without a shipment) */
  byShipment: Map<string, Dec>;
  /** deductible expenses still waiting for approval (not deducted yet) */
  pending: number;
  /** the order travels in a shipment shared with other orders whose own cost cannot be deducted (never divided among orders) */
  sharedShipmentCost: boolean;
}

/**
 * Costs deducted from the commission basis, for the China-warehouse orders among `orderIds` (other orders are absent from the map).
 * An order carries its own expenses plus those of shipments that carry nothing but this order.
 */
export async function loadCommissionCosts(q: Queryable, orderIds: string[]): Promise<Map<string, CommissionCosts>> {
  const out = new Map<string, CommissionCosts>();
  if (!orderIds.length) return out;
  const ids = (await q.query<{ id: string }>('SELECT id FROM orders WHERE id = ANY($1::uuid[]) AND purchase_country = $2', [orderIds, NET_COMMISSION_COUNTRY])).rows.map((r) => r.id);
  if (!ids.length) return out;
  for (const id of ids) out.set(id, { totalUsd: ZERO, byShipment: new Map(), pending: 0, sharedShipmentCost: false });
  const carried = (
    await q.query<{ shipment_id: string; order_id: string }>(
      `WITH mine AS (
         SELECT DISTINCT sp.shipment_id FROM order_items oi JOIN package_items pi ON pi.order_item_id = oi.id
           JOIN shipment_packages sp ON sp.package_id = pi.package_id AND (sp.active OR sp.end_reason IN ('received','missing'))
           JOIN shipments s ON s.id = sp.shipment_id AND s.status <> 'cancelled'
          WHERE oi.order_id = ANY($1::uuid[]))
       SELECT DISTINCT sp.shipment_id, oi.order_id FROM mine JOIN shipment_packages sp ON sp.shipment_id = mine.shipment_id AND (sp.active OR sp.end_reason IN ('received','missing'))
         JOIN package_items pi ON pi.package_id = sp.package_id JOIN order_items oi ON oi.id = pi.order_item_id`,
      [ids],
    )
  ).rows;
  const ordersOf = new Map<string, string[]>();
  for (const r of carried) ordersOf.set(r.shipment_id, [...(ordersOf.get(r.shipment_id) ?? []), r.order_id]);
  const exp = (
    await q.query<{ order_id: string | null; shipment_id: string | null; usd: string; status: string }>(
      `SELECT e.owner_order_id AS order_id, COALESCE(e.owner_shipment_id, e.slice_shipment_id) AS shipment_id, e.usd_amount::text AS usd, e.status
         FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id AND ec.deduct_from_commission
        WHERE e.status IN ('approved','pending') AND (e.owner_order_id = ANY($1::uuid[]) OR e.owner_shipment_id = ANY($2::uuid[]))`,
      [ids, [...ordersOf.keys()]],
    )
  ).rows;
  for (const e of exp) {
    const carriedBy = e.order_id ? [e.order_id] : ordersOf.get(e.shipment_id!) ?? [];
    if (carriedBy.length !== 1) {
      for (const o of carriedBy) if (out.has(o)) out.get(o)!.sharedShipmentCost = true;
      continue;
    }
    const c = out.get(carriedBy[0]);
    if (!c) continue;
    if (e.status === 'pending') c.pending += 1;
    else {
      const key = e.shipment_id ?? UNASSIGNED;
      c.byShipment.set(key, (c.byShipment.get(key) ?? ZERO).plus(D(e.usd)));
    }
  }
  for (const c of out.values()) {
    for (const [k, v] of c.byShipment) c.byShipment.set(k, v.toDecimalPlaces(2));
    c.totalUsd = sum([...c.byShipment.values()]);
  }
  return out;
}

export interface ShipmentFinance {
  shipmentId: string;
  method: CostMethod;
  closed: boolean;
  profit: ShipmentProfit;
  slices: Slice[];
  pendingExpenses: number;
}

export async function loadShipmentFinance(q: Queryable, shipmentIds: string[]): Promise<Map<string, ShipmentFinance>> {
  const out = new Map<string, ShipmentFinance>();
  if (!shipmentIds.length) return out;
  const ships = (
    await q.query<{ id: string; cost_method: CostMethod; financial_status: string }>(
      'SELECT id, cost_method, financial_status FROM shipments WHERE id = ANY($1::uuid[])',
      [shipmentIds],
    )
  ).rows;
  const slices = await loadShipmentSlices(q, shipmentIds);
  const exp = (
    await q.query<{ shipment_id: string; owner_type: string; usd: string; status: string }>(
      `SELECT COALESCE(owner_shipment_id, slice_shipment_id) AS shipment_id, owner_type, usd_amount::text AS usd, status
         FROM expenses
        WHERE status IN ('approved','pending') AND (owner_shipment_id = ANY($1::uuid[]) OR slice_shipment_id = ANY($1::uuid[]))`,
      [shipmentIds],
    )
  ).rows;
  const com = (
    await q.query<{ shipment_id: string; amount: string; run_status: string }>(
      `SELECT cl.shipment_id, cl.amount_usd::text AS amount, r.status AS run_status
         FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id
        WHERE cl.shipment_id = ANY($1::uuid[]) AND cl.kind IN ('sales','adjustment') AND r.status <> 'void'`,
      [shipmentIds],
    )
  ).rows;
  for (const s of ships) {
    const sl = slices.get(s.id) ?? [];
    const e = exp.filter((x) => x.shipment_id === s.id);
    const approved = e.filter((x) => x.status === 'approved');
    const c = com.filter((x) => x.shipment_id === s.id);
    const pendingExpenses = e.filter((x) => x.status === 'pending').length;
    const profit = computeShipmentProfit({
      method: s.cost_method,
      slices: sl,
      sharedExpensesUsd: approved.filter((x) => x.owner_type === 'shipment').map((x) => D(x.usd)),
      individualExpensesUsd: approved.filter((x) => x.owner_type === 'order').map((x) => D(x.usd)),
      commissionsUsd: c.map((x) => D(x.amount)),
      hasPendingItems: pendingExpenses > 0 || c.some((x) => x.run_status === 'estimate' || x.run_status === 'calculated'),
      closed: s.financial_status === 'closed',
    });
    out.set(s.id, { shipmentId: s.id, method: s.cost_method, closed: s.financial_status === 'closed', profit, slices: sl, pendingExpenses });
  }
  return out;
}

export interface OrderFinanceDetail extends OrderFinance {
  profit: OrderProfit;
  shipmentMethods: CostMethod[];
  directExpensesUsd: Dec;
}

/** Full order profitability: order-owned expenses + shipment-owned expenses of single-order (individual) shipments. */
export async function loadOrderProfit(q: Queryable, orderId: string, fin?: OrderFinance): Promise<OrderFinanceDetail | null> {
  const f = fin ?? (await loadOrderFinance(q, [orderId])).get(orderId);
  if (!f) return null;
  const ships = (
    await q.query<{ id: string; cost_method: CostMethod; financial_status: string }>(
      `SELECT DISTINCT s.id, s.cost_method, s.financial_status
         FROM order_items oi JOIN package_items pi ON pi.order_item_id = oi.id
         JOIN shipment_packages sp ON sp.package_id = pi.package_id AND (sp.active OR sp.end_reason IN ('received','missing'))
         JOIN shipments s ON s.id = sp.shipment_id AND s.status <> 'cancelled'
        WHERE oi.order_id = $1`,
      [orderId],
    )
  ).rows;
  const individualIds = ships.filter((s) => s.cost_method === 'individual').map((s) => s.id);
  const exp = (
    await q.query<{ usd: string; status: string }>(
      `SELECT usd_amount::text AS usd, status FROM expenses
        WHERE status IN ('approved','pending') AND (owner_order_id = $1 OR owner_shipment_id = ANY($2::uuid[]))`,
      [orderId, individualIds],
    )
  ).rows;
  const approved = exp.filter((e) => e.status === 'approved');
  const methods = ships.map((s) => s.cost_method);
  const profit = computeOrderProfit({
    money: f.money,
    directExpensesUsd: approved.map((e) => D(e.usd)),
    shipmentMethods: methods,
    closedShipments: ships.length > 0 && ships.every((s) => s.financial_status === 'closed'),
    hasPending: exp.some((e) => e.status === 'pending'),
  });
  return { ...f, profit, shipmentMethods: methods, directExpensesUsd: sum(approved.map((e) => D(e.usd))) };
}

export { ZERO };
