import { D, ZERO, cumulativeSplit, fixed, pct, type Dec } from '@/lib/money';
import { Where } from '../common';
import type { Queryable } from '../db';
import { computeCompanyPnl } from '../finance/engine';
import { monthCommission } from '../finance/commissions';
import { loadOrderFinance } from '../finance/loaders';
import { coversMonth, type Period } from './period';

/**
 * Company profit & loss for a period (spec §8 / §10).
 *
 * Recognition policy (proposed to management, spec §8): sales AND their purchase cost are recognised when the quantities are
 * DELIVERED (`delivery_items.outcome_at`). Each KPI therefore carries its own date basis:
 *   sales / purchase cost → delivery date of the units
 *   direct expenses       → expense date (approved only)
 *   commissions           → commission month (stored run, or a live estimate when no run exists yet)
 *   general expenses      → expense date (approved only)
 * Every expense has ONE owner and commissions come from run totals, so nothing is deducted twice.
 * Anything that cannot be attributed to the requested filter is reported as `null` (never as zero).
 */
export interface OrderFilter {
  country?: string | null;
  service?: string | null;
  salesId?: string | null;
}

export function applyOrderFilter(w: Where, f: OrderFilter, alias = 'o') {
  if (f.country) w.add(`${alias}.purchase_country = ?`, f.country);
  if (f.service) w.add(`${alias}.service_type = ?`, f.service);
  if (f.salesId) w.add(`${alias}.sales_id = ?`, f.salesId);
}

export interface RecognizedOrder {
  orderId: string;
  salesId: string | null;
  salesUsd: Dec;
  costUsd: Dec | null;
  planned: boolean;
}
export interface Recognized {
  salesUsd: Dec;
  purchaseUsd: Dec | null;
  perOrder: Map<string, RecognizedOrder>;
  unknownCostOrders: number;
  plannedCost: boolean;
}

/**
 * Sales and purchase cost of the units delivered inside the period. Each item's exact net values are split across its delivery
 * events with cumulative rounding, so a fully delivered item recognises exactly its total — across any number of periods.
 */
export async function recognizedByDelivery(q: Queryable, p: Period, f: OrderFilter, scope?: (w: Where) => void): Promise<Recognized> {
  const w = new Where();
  w.add('di.qty_delivered > 0');
  w.add('di.outcome_at >= ? AND di.outcome_at < ?', p.from, p.to);
  w.add('NOT o.is_draft');
  applyOrderFilter(w, f);
  scope?.(w);
  const items = (
    await q.query<{ item_id: string; order_id: string; sales_id: string | null }>(
      `SELECT DISTINCT oi.id AS item_id, oi.order_id, o.sales_id
         FROM delivery_items di JOIN order_items oi ON oi.id = di.order_item_id JOIN orders o ON o.id = oi.order_id ${w.sql}`,
      w.params,
    )
  ).rows;
  const perOrder = new Map<string, RecognizedOrder>();
  if (!items.length) return { salesUsd: ZERO, purchaseUsd: ZERO, perOrder, unknownCostOrders: 0, plannedCost: false };

  const fin = await loadOrderFinance(q, [...new Set(items.map((i) => i.order_id))]);
  const events = (
    await q.query<{ item_id: string; qty: number; at: Date }>(
      `SELECT di.order_item_id AS item_id, di.qty_delivered AS qty, di.outcome_at AS at
         FROM delivery_items di WHERE di.order_item_id = ANY($1::uuid[]) AND di.qty_delivered > 0 AND di.outcome_at IS NOT NULL
        ORDER BY di.order_item_id, di.outcome_at, di.id`,
      [items.map((i) => i.item_id)],
    )
  ).rows;
  const byItem = new Map<string, { qty: number; at: Date }[]>();
  for (const e of events) (byItem.get(e.item_id) ?? byItem.set(e.item_id, []).get(e.item_id)!).push(e);

  for (const it of items) {
    const money = fin.get(it.order_id)?.money.items.find((m) => m.itemId === it.item_id);
    if (!money || money.qtyNet === 0) continue;
    let left = money.qtyNet;
    const parts: { qty: number; at: Date | null }[] = [];
    for (const e of byItem.get(it.item_id) ?? []) {
      const take = Math.min(e.qty, left);
      if (take > 0) parts.push({ qty: take, at: e.at });
      left -= take;
      if (left <= 0) break;
    }
    if (left > 0) parts.push({ qty: left, at: null });
    const sells = cumulativeSplit(money.sellNetUsd, parts.map((x) => x.qty), 2);
    const costs = money.costUsd === null ? null : cumulativeSplit(money.costUsd, parts.map((x) => x.qty), 2);
    parts.forEach((part, i) => {
      if (!part.at || part.at < p.from || part.at >= p.to) return;
      const o = perOrder.get(it.order_id) ?? { orderId: it.order_id, salesId: it.sales_id, salesUsd: ZERO, costUsd: ZERO as Dec | null, planned: false };
      perOrder.set(it.order_id, o);
      o.salesUsd = o.salesUsd.plus(sells[i]);
      o.costUsd = costs === null || o.costUsd === null ? null : o.costUsd.plus(costs[i]);
      o.planned = o.planned || money.costIsPlanned;
    });
  }
  const list = [...perOrder.values()];
  const unknown = list.filter((o) => o.costUsd === null).length;
  return {
    salesUsd: list.reduce((a, o) => a.plus(o.salesUsd), ZERO),
    purchaseUsd: unknown ? null : list.reduce((a, o) => a.plus(o.costUsd!), ZERO),
    perOrder,
    unknownCostOrders: unknown,
    plannedCost: list.some((o) => o.planned),
  };
}

export interface ExpenseTotals {
  orderOwnedUsd: Dec;
  shipmentOwnedUsd: Dec | null;
  generalUsd: Dec | null;
  pendingCount: number;
  pendingUsd: Dec;
}

/** Approved expenses by expense date. Shared (shipment) and general costs cannot be attributed to an employee/service → null. */
export async function expensesInPeriod(q: Queryable, p: Period, f: OrderFilter): Promise<ExpenseTotals> {
  const strict = !!(f.service || f.salesId);
  const wo = new Where();
  wo.add("e.status = 'approved' AND e.owner_type = 'order'");
  wo.add('e.expense_date >= ? AND e.expense_date < ?', p.from, p.to);
  applyOrderFilter(wo, f);
  const orderOwned = (await q.query<{ s: string }>(`SELECT COALESCE(SUM(e.usd_amount), 0)::text AS s FROM expenses e JOIN orders o ON o.id = e.owner_order_id ${wo.sql}`, wo.params)).rows[0].s;

  let shipmentOwned: Dec | null = null;
  if (!strict) {
    const ws = new Where();
    ws.add("e.status = 'approved' AND e.owner_type = 'shipment'");
    ws.add('e.expense_date >= ? AND e.expense_date < ?', p.from, p.to);
    if (f.country) ws.add('s.origin_country = ?', f.country);
    shipmentOwned = D((await q.query<{ s: string }>(`SELECT COALESCE(SUM(e.usd_amount), 0)::text AS s FROM expenses e JOIN shipments s ON s.id = e.owner_shipment_id ${ws.sql}`, ws.params)).rows[0].s);
  }
  let general: Dec | null = null;
  if (!strict && !f.country) {
    general = D((await q.query<{ s: string }>("SELECT COALESCE(SUM(usd_amount), 0)::text AS s FROM expenses WHERE status = 'approved' AND owner_type = 'general' AND expense_date >= $1 AND expense_date < $2", [p.from, p.to])).rows[0].s);
  }
  const pend = (await q.query<{ n: number; s: string }>("SELECT count(*)::int AS n, COALESCE(SUM(usd_amount), 0)::text AS s FROM expenses WHERE status = 'pending' AND expense_date >= $1 AND expense_date < $2", [p.from, p.to])).rows[0];
  return { orderOwnedUsd: D(orderOwned), shipmentOwnedUsd: shipmentOwned, generalUsd: general, pendingCount: pend.n, pendingUsd: D(pend.s) };
}

export interface Reason {
  code: string;
  message: string;
  count?: number;
  month?: string;
}

/** Commission cost of the months the period covers (run totals or live estimate). Partial months are excluded and reported. */
export async function commissionsInPeriod(q: Queryable, p: Period, f: OrderFilter) {
  const reasons: Reason[] = [];
  if (f.country || f.service) {
    return { totalUsd: null as Dec | null, reasons: [{ code: 'COMMISSIONS_NOT_ATTRIBUTABLE', message: 'العمولات تُحتسب لكل موظف شهرياً ولا تُنسب إلى بلد أو نوع خدمة' }] as Reason[], months: [] as { month: string; source: string; status: string | null; totalUsd: string; final: boolean }[] };
  }
  let total = ZERO;
  const months: { month: string; source: string; status: string | null; totalUsd: string; final: boolean }[] = [];
  for (const m of p.months) {
    if (!coversMonth(p, m)) {
      reasons.push({ code: 'COMMISSIONS_PARTIAL_MONTH', month: m, message: `الفترة لا تغطي شهر ${m} بالكامل؛ العمولات شهرية ولم تُدرج في هذا الشهر` });
      continue;
    }
    const c = await monthCommission(q, m);
    if (c.source === 'none') {
      reasons.push({ code: 'COMMISSIONS_NO_POLICY', month: m, message: `لا توجد سياسة عمولات لشهر ${m}` });
      continue;
    }
    const amount = f.salesId ? c.byEmployee.get(f.salesId) ?? ZERO : c.totalUsd;
    total = total.plus(amount);
    months.push({ month: m, source: c.source, status: c.status, totalUsd: fixed(amount), final: c.final });
    if (!c.final) reasons.push({ code: c.source === 'estimate' ? 'COMMISSIONS_ESTIMATE' : 'COMMISSIONS_NOT_APPROVED', month: m, message: c.source === 'estimate' ? `عمولات ${m} تقديرية (لا يوجد كشف محفوظ)` : `كشف عمولات ${m} غير معتمد بعد` });
    else if (!c.policyApproved) reasons.push({ code: 'COMMISSION_POLICY_UNAPPROVED', month: m, message: `كشف ${m} احتُسب بسياسة غير معتمدة` });
  }
  return { totalUsd: total as Dec | null, reasons, months };
}

export interface CompanyPnlReport {
  period: { from: string; to: string; timezone: string };
  filters: OrderFilter;
  basis: Record<string, string>;
  ordersDelivered: number;
  recognizedSalesUsd: string;
  recognizedPurchaseUsd: string | null;
  grossProfitUsd: string | null;
  directExpensesUsd: string | null;
  profitAfterDirectUsd: string | null;
  commissionsUsd: string | null;
  profitAfterCommissionUsd: string | null;
  generalExpensesUsd: string | null;
  netProfitUsd: string | null;
  netMarginPct: string | null;
  grossMarginPct: string | null;
  commissionMonths: { month: string; source: string; status: string | null; totalUsd: string; final: boolean }[];
  provisional: boolean;
  reasons: Reason[];
  pendingExpenses: { count: number; usd: string };
}

const f2 = (v: Dec | null) => (v === null ? null : fixed(v));

export async function companyPnl(q: Queryable, p: Period, f: OrderFilter): Promise<CompanyPnlReport> {
  const [rec, exp, comm] = await Promise.all([recognizedByDelivery(q, p, f), expensesInPeriod(q, p, f), commissionsInPeriod(q, p, f)]);
  const openShipments = (
    await q.query<{ n: number }>(
      `SELECT count(DISTINCT s.id)::int AS n
         FROM delivery_items di JOIN shipment_packages sp ON sp.package_id = di.package_id AND (sp.active OR sp.end_reason IN ('received','missing'))
         JOIN shipments s ON s.id = sp.shipment_id
        WHERE di.qty_delivered > 0 AND di.outcome_at >= $1 AND di.outcome_at < $2 AND s.status <> 'cancelled' AND s.financial_status <> 'closed'`,
      [p.from, p.to],
    )
  ).rows[0].n;

  const reasons: Reason[] = [];
  if (rec.unknownCostOrders) reasons.push({ code: 'COST_UNKNOWN', count: rec.unknownCostOrders, message: `تكلفة الشراء غير معروفة لـ ${rec.unknownCostOrders} طلب — الربح غير متاح لها بدلاً من اعتبارها صفراً` });
  if (rec.plannedCost) reasons.push({ code: 'COST_PLANNED', message: 'بعض التكاليف مخططة وليست مشتريات فعلية' });
  if (exp.pendingCount) reasons.push({ code: 'PENDING_EXPENSES', count: exp.pendingCount, message: `${exp.pendingCount} مصروف بانتظار الاعتماد (${fixed(exp.pendingUsd)}$) غير محسوب` });
  if (openShipments) reasons.push({ code: 'OPEN_SHIPMENTS', count: openShipments, message: `${openShipments} شحنة لم تُغلق ماليًا وقد تُضاف إليها تكاليف لاحقاً` });
  if (exp.shipmentOwnedUsd === null) reasons.push({ code: 'SHARED_COSTS_NOT_ATTRIBUTABLE', message: 'تكاليف الشحن المشتركة لا تُنسب إلى موظف أو نوع خدمة محدد' });
  if (exp.generalUsd === null) reasons.push({ code: 'GENERAL_NOT_ATTRIBUTABLE', message: 'المصاريف العامة لا تُنسب إلى موظف أو بلد أو خدمة محددة' });
  reasons.push(...comm.reasons);

  const directKnown = exp.shipmentOwnedUsd !== null;
  const pnl = computeCompanyPnl({
    recognizedSalesUsd: rec.salesUsd,
    recognizedPurchaseUsd: rec.purchaseUsd,
    directExpensesUsd: exp.orderOwnedUsd.plus(exp.shipmentOwnedUsd ?? ZERO),
    commissionsUsd: comm.totalUsd ?? ZERO,
    generalExpensesUsd: exp.generalUsd ?? ZERO,
    provisional: reasons.length > 0,
  });
  const commKnown = comm.totalUsd !== null;
  const afterDirect = directKnown ? pnl.profitAfterDirectUsd : null;
  const afterComm = directKnown && commKnown ? pnl.profitAfterCommissionUsd : null;
  const net = directKnown && commKnown && exp.generalUsd !== null ? pnl.netProfitUsd : null;
  return {
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    filters: f,
    basis: {
      sales: 'تاريخ تسليم الكميات للعميل',
      purchase: 'تاريخ تسليم الكميات (تكلفة ما سُلِّم فقط)',
      directExpenses: 'تاريخ المصروف — معتمد فقط (طلب/شحنة)',
      commissions: 'شهر كشف العمولات (محفوظ أو تقديري)',
      generalExpenses: 'تاريخ المصروف — معتمد فقط',
    },
    ordersDelivered: rec.perOrder.size,
    recognizedSalesUsd: fixed(rec.salesUsd),
    recognizedPurchaseUsd: f2(rec.purchaseUsd),
    grossProfitUsd: f2(pnl.grossProfitUsd),
    directExpensesUsd: directKnown ? fixed(exp.orderOwnedUsd.plus(exp.shipmentOwnedUsd!)) : null,
    profitAfterDirectUsd: f2(afterDirect),
    commissionsUsd: f2(comm.totalUsd),
    profitAfterCommissionUsd: f2(afterComm),
    generalExpensesUsd: f2(exp.generalUsd),
    netProfitUsd: f2(net),
    netMarginPct: net === null ? null : f2(pct(net, rec.salesUsd)),
    grossMarginPct: pnl.grossProfitUsd === null ? null : f2(pct(pnl.grossProfitUsd, rec.salesUsd)),
    commissionMonths: comm.months,
    provisional: reasons.length > 0,
    reasons,
    pendingExpenses: { count: exp.pendingCount, usd: fixed(exp.pendingUsd) },
  };
}
