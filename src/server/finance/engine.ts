import { D, ZERO, allocate, cumulativeSplit, pct, round, sum, toUsd, type Dec } from '@/lib/money';

/**
 * Pure financial engine (no I/O). Implements spec §7.
 *  - Gross Profit (the commission basis) = sell price − purchase cost ONLY.
 *  - Unknown costs stay unknown (null) — never zero.
 *  - Shared (grouped) shipment costs are never divided among orders to fabricate a per-order net profit.
 *  - Every expense has ONE owner; nothing is deducted twice.
 */

export type CostMethod = 'grouped' | 'individual' | 'mixed';

// ───────────────────────────── item level ─────────────────────────────
export interface ItemInput {
  itemId: string;
  qty: number;
  qtyCancelled: number;
  qtyReturned: number;
  sellUnitPrice: string; // order currency
  isCustomerOwned: boolean;
  plannedUnitCost: string | null; // in plannedCurrency
  plannedCurrency: string | null;
  plannedFx: string | null;
  /** actual purchases for the item (non-cancelled) */
  purchases: { qty: number; unitCost: string; fx: string }[];
}
export interface AdjustmentInput {
  kind: 'discount' | 'surcharge' | 'shipping_fee' | 'other';
  amount: string; // order currency, positive
  status: 'pending' | 'approved' | 'rejected';
}
export interface ItemMoney {
  itemId: string;
  qtyNet: number;
  /** full net sell value of the item's net quantity, in USD, incl. its allocated share of order adjustments */
  sellNetUsd: Dec;
  /** full purchase cost for the net quantity in USD, null = unknown */
  costUsd: Dec | null;
  costIsPlanned: boolean;
  /** USD unit cost (full precision) used for slicing; null = unknown */
  unitCostUsd: Dec | null;
}

export interface OrderMoney {
  items: ItemMoney[];
  itemsSellUsd: Dec;
  adjustmentsUsd: Dec; // approved, signed (discount negative)
  netValueUsd: Dec;
  netValueCcy: Dec;
  costUsd: Dec | null;
  grossProfitUsd: Dec | null;
  costIsPlanned: boolean;
}

/** Computes the money of every item of an order, allocating approved adjustments across items. */
export function computeOrderMoney(order: { currency: string; fxRate: string }, items: ItemInput[], adjustments: AdjustmentInput[]): OrderMoney {
  const fx = D(order.fxRate);
  const grossUsd = items.map((i) => {
    const net = Math.max(i.qty - i.qtyCancelled - i.qtyReturned, 0);
    return toUsd(D(i.sellUnitPrice).mul(net), fx, 2);
  });
  const adjCcy = sum(
    adjustments
      .filter((a) => a.status === 'approved')
      .map((a) => (a.kind === 'discount' ? D(a.amount).neg() : D(a.amount))),
  );
  const adjUsd = toUsd(adjCcy, fx, 2);
  const weights = grossUsd.every((g) => g.isZero()) ? items.map((i) => Math.max(i.qty - i.qtyCancelled - i.qtyReturned, 0)) : grossUsd;
  const adjShares = items.length ? allocate(adjUsd, weights, 2) : [];

  const money: ItemMoney[] = items.map((i, idx) => {
    const qtyNet = Math.max(i.qty - i.qtyCancelled - i.qtyReturned, 0);
    let unitCostUsd: Dec | null = null;
    let planned = false;
    const plannedUnitUsd = i.plannedUnitCost !== null && i.plannedFx ? D(i.plannedUnitCost).div(D(i.plannedFx)) : null;
    const boughtQty = i.purchases.reduce((a, p) => a + p.qty, 0);
    const boughtUsd = sum(i.purchases.map((p) => D(p.unitCost).mul(p.qty).div(D(p.fx))));
    if (i.isCustomerOwned) {
      unitCostUsd = D(0); // the customer's goods are outside the company's revenue and costs
    } else if (qtyNet === 0) {
      unitCostUsd = D(0); // nothing left to sell: no cost is attributable (a cancelled line must not make the order "unknown")
    } else if (boughtQty >= qtyNet) {
      unitCostUsd = boughtUsd.div(boughtQty); // fully purchased: actual cost
    } else if (boughtQty > 0 && plannedUnitUsd) {
      unitCostUsd = boughtUsd.plus(plannedUnitUsd.mul(qtyNet - boughtQty)).div(qtyNet); // partly bought: actual + planned for the rest
      planned = true;
    } else if (boughtQty === 0 && plannedUnitUsd) {
      unitCostUsd = plannedUnitUsd;
      planned = true;
    } // else: partly bought with no planned cost for the rest → unknown (never zero)
    return {
      itemId: i.itemId,
      qtyNet,
      sellNetUsd: grossUsd[idx].plus(adjShares[idx] ?? ZERO),
      costUsd: unitCostUsd === null ? null : round(unitCostUsd.mul(qtyNet), 2),
      costIsPlanned: planned,
      unitCostUsd,
    };
  });

  const itemsSellUsd = sum(grossUsd);
  const netValueUsd = itemsSellUsd.plus(adjUsd);
  const known = money.every((m) => m.costUsd !== null);
  const costUsd = known ? sum(money.map((m) => m.costUsd!)) : null;
  return {
    items: money,
    itemsSellUsd,
    adjustmentsUsd: adjUsd,
    netValueUsd,
    netValueCcy: sum(items.map((i) => D(i.sellUnitPrice).mul(Math.max(i.qty - i.qtyCancelled - i.qtyReturned, 0)))).plus(adjCcy),
    costUsd,
    grossProfitUsd: costUsd === null ? null : netValueUsd.minus(costUsd),
    costIsPlanned: money.some((m) => m.costIsPlanned),
  };
}

// ───────────────────────────── slices ─────────────────────────────
export interface Slice {
  orderId: string;
  itemId: string;
  key: string; // shipment id, or 'unassigned'
  qty: number;
  sellUsd: Dec;
  costUsd: Dec | null;
  gpUsd: Dec | null;
  costIsPlanned: boolean;
}

/**
 * Splits an item's money across its parts (shipments / deliveries) so that
 * Σ slices == the item's total exactly (cumulative rounding) — no duplication, no loss.
 */
export function sliceItem(orderId: string, item: ItemMoney, parts: { key: string; qty: number }[]): Slice[] {
  if (!parts.length) return [];
  const sells = cumulativeSplit(item.sellNetUsd, parts.map((p) => p.qty), 2);
  const costs = item.costUsd === null ? null : cumulativeSplit(item.costUsd, parts.map((p) => p.qty), 2);
  return parts.map((p, i) => ({
    orderId,
    itemId: item.itemId,
    key: p.key,
    qty: p.qty,
    sellUsd: sells[i],
    costUsd: costs ? costs[i] : null,
    gpUsd: costs ? sells[i].minus(costs[i]) : null,
    costIsPlanned: item.costIsPlanned,
  }));
}

// ───────────────────────────── shipment profit ─────────────────────────────
export interface ShipmentProfitInput {
  method: CostMethod;
  slices: Slice[];
  /** approved shipment-owned expenses (USD), adjustments included */
  sharedExpensesUsd: Dec[];
  /** approved order-owned expenses attributed to this shipment's slices (USD) */
  individualExpensesUsd: Dec[];
  /** commissions attributed to this shipment's slices, counted once */
  commissionsUsd: Dec[];
  /** any pending expense / non-final commission / open settlement → the figures are provisional */
  hasPendingItems: boolean;
  closed: boolean;
}
export interface ShipmentProfit {
  orderCount: number;
  itemQty: number;
  salesUsd: Dec;
  purchaseUsd: Dec | null;
  grossProfitUsd: Dec | null;
  individualExpensesUsd: Dec;
  sharedExpensesUsd: Dec;
  profitBeforeCommissionUsd: Dec | null;
  commissionsUsd: Dec;
  profitAfterCommissionUsd: Dec | null;
  marginBeforeCommissionPct: Dec | null;
  marginAfterCommissionPct: Dec | null;
  unknownCostSlices: number;
  provisional: boolean;
}

export function computeShipmentProfit(inp: ShipmentProfitInput): ShipmentProfit {
  const salesUsd = sum(inp.slices.map((s) => s.sellUsd));
  const unknown = inp.slices.filter((s) => s.costUsd === null).length;
  const purchaseUsd = unknown ? null : sum(inp.slices.map((s) => s.costUsd!));
  const gp = purchaseUsd === null ? null : salesUsd.minus(purchaseUsd);
  const indiv = sum(inp.individualExpensesUsd);
  const shared = sum(inp.sharedExpensesUsd);
  const before = gp === null ? null : gp.minus(indiv).minus(shared);
  const comm = sum(inp.commissionsUsd);
  const after = before === null ? null : before.minus(comm);
  return {
    orderCount: new Set(inp.slices.map((s) => s.orderId)).size,
    itemQty: inp.slices.reduce((a, s) => a + s.qty, 0),
    salesUsd,
    purchaseUsd,
    grossProfitUsd: gp,
    individualExpensesUsd: indiv,
    sharedExpensesUsd: shared,
    profitBeforeCommissionUsd: before,
    commissionsUsd: comm,
    profitAfterCommissionUsd: after,
    marginBeforeCommissionPct: pct(before, salesUsd),
    marginAfterCommissionPct: pct(after, salesUsd),
    unknownCostSlices: unknown,
    provisional: !inp.closed || inp.hasPendingItems || unknown > 0,
  };
}

// ───────────────────────────── order profit (independent costs) ─────────────────────────────
export type OrderProfitUnavailable = 'SHARED_SHIPPING_COST' | 'PURCHASE_COST_UNKNOWN' | null;
export interface OrderProfit {
  salesUsd: Dec;
  purchaseUsd: Dec | null;
  grossProfitUsd: Dec | null;
  directExpensesUsd: Dec;
  /** null when it cannot be stated truthfully */
  netProfitBeforeCommissionUsd: Dec | null;
  unavailableReason: OrderProfitUnavailable;
  marginPct: Dec | null;
  provisional: boolean;
}

/**
 * Net profit of a single order is shown ONLY when none of its shipments pools costs
 * (grouped / mixed) — otherwise "غير متاح — تكلفة الشحن مجمعة" and never a made-up number.
 */
export function computeOrderProfit(args: {
  money: OrderMoney;
  directExpensesUsd: Dec[];
  shipmentMethods: CostMethod[];
  closedShipments: boolean;
  hasPending: boolean;
}): OrderProfit {
  const sales = args.money.netValueUsd;
  const purchase = args.money.costUsd;
  const gp = args.money.grossProfitUsd;
  const direct = sum(args.directExpensesUsd);
  let reason: OrderProfitUnavailable = null;
  if (args.shipmentMethods.some((m) => m !== 'individual')) reason = 'SHARED_SHIPPING_COST';
  else if (gp === null) reason = 'PURCHASE_COST_UNKNOWN';
  const net = reason ? null : gp!.minus(direct);
  return {
    salesUsd: sales,
    purchaseUsd: purchase,
    grossProfitUsd: gp,
    directExpensesUsd: direct,
    netProfitBeforeCommissionUsd: net,
    unavailableReason: reason,
    marginPct: pct(net, sales),
    provisional: args.hasPending || args.money.costIsPlanned || !args.closedShipments,
  };
}

// ───────────────────────────── company P&L (period) ─────────────────────────────
export interface CompanyPnlInput {
  recognizedSalesUsd: Dec;
  recognizedPurchaseUsd: Dec | null;
  directExpensesUsd: Dec; // shipping, customs, transfer, delivery … (order/shipment owned), by expense date
  commissionsUsd: Dec;
  generalExpensesUsd: Dec; // company-owned (salaries, ads, rent …)
  provisional: boolean;
}
export interface CompanyPnl extends CompanyPnlInput {
  grossProfitUsd: Dec | null;
  profitAfterDirectUsd: Dec | null;
  profitAfterCommissionUsd: Dec | null;
  netProfitUsd: Dec | null;
  marginPct: Dec | null;
}
export function computeCompanyPnl(i: CompanyPnlInput): CompanyPnl {
  const gp = i.recognizedPurchaseUsd === null ? null : i.recognizedSalesUsd.minus(i.recognizedPurchaseUsd);
  const afterDirect = gp === null ? null : gp.minus(i.directExpensesUsd);
  const afterComm = afterDirect === null ? null : afterDirect.minus(i.commissionsUsd);
  const net = afterComm === null ? null : afterComm.minus(i.generalExpensesUsd);
  return { ...i, grossProfitUsd: gp, profitAfterDirectUsd: afterDirect, profitAfterCommissionUsd: afterComm, netProfitUsd: net, marginPct: pct(net, i.recognizedSalesUsd) };
}

/** Order balance. Overpayment is surfaced as a credit balance, never hidden. */
export function computeBalance(netValueCcy: Dec, paidCreditedCcy: Dec) {
  const remaining = netValueCcy.minus(paidCreditedCcy);
  return {
    remaining: remaining.isNeg() ? ZERO : remaining,
    creditBalance: remaining.isNeg() ? remaining.neg() : ZERO,
    status: paidCreditedCcy.lte(0) ? ('unpaid' as const) : remaining.gt(0) ? ('partial' as const) : remaining.isZero() ? ('paid' as const) : ('overpaid' as const),
  };
}
