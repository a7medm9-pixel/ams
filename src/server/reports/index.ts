import { D, ZERO, fixed, pct, toUsd, type Dec } from '@/lib/money';
import { STATUS_LABEL_STAFF_AR, type OrderStatus } from '@/lib/order-status';
import { assertCan, can, reader, type Ctx } from '../ctx';
import { Where, pageOf, paged, isUuid } from '../common';
import { forbidden, badRequest } from '../errors';
import { monthCommission } from '../finance/commissions';
import { loadOrderFinance, loadShipmentFinance } from '../finance/loaders';
import { scopeOrders } from '../orders/service';
import { taskCounts } from '../ops/tasks';
import { applyOrderFilter, companyPnl, commissionsInPeriod, recognizedByDelivery, type CompanyPnlReport, type OrderFilter } from './pnl';
import { coversMonth, resolvePeriod } from './period';

export { resolvePeriod, type Period } from './period';
export type { CompanyPnlReport, OrderFilter } from './pnl';

export interface ReportInput {
  from?: string | null;
  to?: string | null;
  country?: string | null;
  service?: string | null;
  salesId?: string | null;
}

const COUNTRY_RE = /^[A-Z]{2}$/;
const SERVICES = new Set(['retail', 'wholesale', 'shipping_only']);

function cleanFilter(i: ReportInput): OrderFilter {
  const f: OrderFilter = {};
  if (i.country) {
    if (!COUNTRY_RE.test(i.country)) throw badRequest('INVALID_COUNTRY', 'رمز البلد غير صالح');
    f.country = i.country;
  }
  if (i.service) {
    if (!SERVICES.has(i.service)) throw badRequest('INVALID_SERVICE', 'نوع الخدمة غير صالح');
    f.service = i.service;
  }
  if (i.salesId) {
    if (!isUuid(i.salesId)) throw badRequest('INVALID_EMPLOYEE', 'الموظف غير صالح');
    f.salesId = i.salesId;
  }
  return f;
}

/** Local-time zone names come from a validated setting; this guard keeps them out of SQL if that ever fails. */
function safeTz(tz: string): string {
  if (!/^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+)*$/.test(tz)) throw badRequest('INVALID_TIMEZONE', 'المنطقة الزمنية غير صالحة');
  return tz;
}

const isFinance = (ctx: Ctx) => !!ctx.actor && can(ctx.actor, 'reports.finance');
const f2 = (v: Dec | null) => (v === null ? null : fixed(v));

export interface Kpi {
  key: string;
  label: string;
  value: string | number | null;
  unit: 'count' | 'usd' | 'pct';
  /** which date / rule the figure is based on (spec §10: every KPI states its date) */
  basis: string;
  provisional?: boolean;
  href?: string;
  note?: string;
}

// ───────────────────────────────────────── dashboard ─────────────────────────────────────────
export async function dashboard(ctx: Ctx, input: ReportInput = {}) {
  const a = ctx.actor;
  if (!a) throw forbidden();
  const company = can(a, 'reports.view') || can(a, 'reports.finance');
  // purchasing / logistics: company-wide order counters (they see all orders) but never a money figure
  const operations = !company && can(a, 'dashboard.view') && can(a, 'orders.view_all');
  const mine = !company && !operations && can(a, 'orders.view_assigned');
  if (!company && !operations && !mine) throw forbidden();
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  const f = cleanFilter(input);
  if (mine) f.salesId = a.id;
  const tz = safeTz(p.tz);

  const mkW = (fn?: (w: Where) => void) => {
    const w = new Where();
    w.add('NOT o.is_draft');
    applyOrderFilter(w, f);
    scopeOrders(ctx, w, 'o');
    fn?.(w);
    return w;
  };
  const count = async (fn?: (w: Where) => void) => {
    const w = mkW(fn);
    return (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders o ${w.sql}`, w.params)).rows[0].n;
  };
  const active = "o.cancelled_at IS NULL AND o.derived_status NOT IN ('delivered','cancelled')";
  const [created, activeN, delivered, late, cancelled] = await Promise.all([
    count((w) => w.add('o.created_at >= ? AND o.created_at < ?', p.from, p.to)),
    count((w) => w.add(active)),
    count((w) => w.add('o.delivered_at >= ? AND o.delivered_at < ?', p.from, p.to)),
    count((w) => w.add(`${active} AND o.expected_at IS NOT NULL AND o.expected_at < ?`, ctx.now())),
    count((w) => w.add('o.cancelled_at >= ? AND o.cancelled_at < ?', p.from, p.to)),
  ]);
  const wDist = mkW((w) => w.add('o.created_at >= ? AND o.created_at < ?', p.from, p.to));
  const distribution = (await q.query<{ status: OrderStatus; n: number }>(`SELECT o.derived_status AS status, count(*)::int AS n FROM orders o ${wDist.sql} GROUP BY 1 ORDER BY 2 DESC`, wDist.params)).rows.map((r) => ({
    status: r.status,
    label: STATUS_LABEL_STAFF_AR[r.status] ?? r.status,
    count: r.n,
  }));
  const wc = mkW((w) => w.add('o.created_at >= ? AND o.created_at < ?', p.from, p.to));
  const wd = mkW((w) => w.add('o.delivered_at >= ? AND o.delivered_at < ?', p.from, p.to));
  const [tc, td] = await Promise.all([
    q.query<{ d: string; n: number }>(`SELECT to_char(o.created_at AT TIME ZONE '${tz}', 'YYYY-MM-DD') AS d, count(*)::int AS n FROM orders o ${wc.sql} GROUP BY 1`, wc.params),
    q.query<{ d: string; n: number }>(`SELECT to_char(o.delivered_at AT TIME ZONE '${tz}', 'YYYY-MM-DD') AS d, count(*)::int AS n FROM orders o ${wd.sql} GROUP BY 1`, wd.params),
  ]);
  const trendMap = new Map<string, { date: string; created: number; delivered: number }>();
  for (const r of tc.rows) trendMap.set(r.d, { date: r.d, created: r.n, delivered: 0 });
  for (const r of td.rows) (trendMap.get(r.d) ?? trendMap.set(r.d, { date: r.d, created: 0, delivered: 0 }).get(r.d)!).delivered = r.n;
  const trend = [...trendMap.values()].sort((x, y) => x.date.localeCompare(y.date));

  const shipments = company || (operations && can(a, 'shipments.view'))
    ? (
        await q.query<{ created: number; open: number; in_transit: number }>(
          `SELECT count(*) FILTER (WHERE created_at >= $1 AND created_at < $2)::int AS created,
                  count(*) FILTER (WHERE status IN ('draft','confirmed','departed','arrived'))::int AS open,
                  count(*) FILTER (WHERE status = 'departed')::int AS in_transit
             FROM shipments WHERE status <> 'cancelled'`,
          [p.from, p.to],
        )
      ).rows[0]
    : null;

  const qs = `from=${p.fromDate}&to=${p.toDate}`;
  const kpis: Kpi[] = [
    { key: 'orders_total', label: 'إجمالي الطلبات', value: created, unit: 'count', basis: 'تاريخ إنشاء الطلب ضمن الفترة (بدون المسودات)', href: `/app/orders?${qs}` },
    { key: 'orders_active', label: 'الطلبات النشطة', value: activeN, unit: 'count', basis: 'الحالة الحالية لحظة العرض (غير مسلّمة وغير ملغاة)', href: '/app/orders?scope=active' },
    { key: 'orders_delivered', label: 'الطلبات المسلّمة', value: delivered, unit: 'count', basis: 'تاريخ اكتمال تسليم الطلب ضمن الفترة', href: `/app/orders?status=delivered&${qs}` },
    { key: 'orders_late', label: 'الطلبات المتأخرة', value: late, unit: 'count', basis: 'نشطة وتجاوزت الموعد المتوقع للتسليم', href: '/app/orders?scope=late' },
    { key: 'orders_cancelled', label: 'الطلبات الملغاة', value: cancelled, unit: 'count', basis: 'تاريخ الإلغاء ضمن الفترة', href: `/app/orders?status=cancelled&${qs}` },
  ];
  if (shipments) {
    kpis.push({ key: 'shipments_created', label: 'الشحنات المنشأة', value: shipments.created, unit: 'count', basis: 'تاريخ إنشاء الشحنة ضمن الفترة', href: `/app/shipments?${qs}` });
    kpis.push({ key: 'shipments_open', label: 'شحنات قيد التنفيذ', value: shipments.open, unit: 'count', basis: 'الحالة الحالية (مسودة/مؤكدة/في الطريق/وصلت)', href: '/app/shipments?scope=open' });
  }

  let pnl: CompanyPnlReport | null = null;
  let balances: Record<string, string | null> | null = null;
  if (isFinance(ctx)) {
    pnl = await companyPnl(q, p, f);
    const prov = pnl.provisional;
    kpis.push(
      { key: 'sales', label: 'المبيعات المعترف بها', value: pnl.recognizedSalesUsd, unit: 'usd', basis: pnl.basis.sales, provisional: prov },
      { key: 'gross_profit', label: 'Gross Profit', value: pnl.grossProfitUsd, unit: 'usd', basis: 'المبيعات − تكلفة الشراء الفعلية للكميات المسلّمة', provisional: prov, note: pnl.grossProfitUsd === null ? 'تكلفة الشراء غير معروفة لبعض الطلبات' : undefined },
      { key: 'profit_after_direct', label: 'الربح بعد التكاليف المباشرة', value: pnl.profitAfterDirectUsd, unit: 'usd', basis: 'بعد مصاريف الطلبات والشحنات المعتمدة (تاريخ المصروف)', provisional: prov },
      { key: 'commissions', label: 'العمولات', value: pnl.commissionsUsd, unit: 'usd', basis: pnl.basis.commissions, provisional: prov },
      { key: 'net_profit', label: 'صافي الربح بعد المصاريف العامة', value: pnl.netProfitUsd, unit: 'usd', basis: 'بعد العمولات والمصاريف العامة المعتمدة', provisional: prov },
      { key: 'net_margin', label: 'هامش صافي الربح', value: pnl.netMarginPct, unit: 'pct', basis: 'صافي الربح ÷ المبيعات المعترف بها', provisional: prov },
    );
    balances = await asOfBalances(q, ctx, f);
    kpis.push(
      { key: 'uncollected', label: 'مبالغ غير محصّلة من العملاء', value: balances.uncollectedDeliveredUsd, unit: 'usd', basis: 'رصيد الطلبات المسلّمة بعد استبعاد نقد المندوبين (لحظة العرض)', href: '/app/reports/receivables' },
      { key: 'courier_balance', label: 'رصيد المندوبين غير المسوّى', value: balances.courierCashUsd, unit: 'usd', basis: 'قبض لم يُسوَّ مع المحاسب بعد (لحظة العرض)', href: '/app/finance/settlements' },
      { key: 'locked_capital', label: 'رأس المال المحجوز', value: balances.lockedCapitalUsd, unit: 'usd', basis: 'تكلفة البضائع المشتراة وغير المسلّمة (لحظة العرض)' },
    );
  }
  let tasks: { open: number; overdue: number } | null = null;
  try {
    tasks = await taskCounts(ctx);
  } catch {
    tasks = null;
  }
  return {
    scope: company ? ('company' as const) : operations ? ('operations' as const) : ('mine' as const),
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    filters: f,
    kpis,
    distribution,
    trend,
    pnl,
    tasks,
    generatedAt: ctx.now().toISOString(),
  };
}

/** Balances that describe "now", not a period. */
async function asOfBalances(q: ReturnType<typeof reader>, ctx: Ctx, f: OrderFilter) {
  // customers: delivered orders still owing money, excluding cash already in a courier's hands
  const w = new Where();
  w.add("o.derived_status = 'delivered' AND o.payment_status IN ('unpaid','partial') AND NOT o.is_draft");
  applyOrderFilter(w, f);
  const ids = (await q.query<{ id: string }>(`SELECT o.id FROM orders o ${w.sql} LIMIT 5000`, w.params)).rows.map((r) => r.id);
  const fin = await loadOrderFinance(q, ids);
  let uncollected = ZERO;
  for (const x of fin.values()) {
    const owed = x.balance.remaining.minus(x.paidPendingCcy);
    if (owed.gt(0)) uncollected = uncollected.plus(toUsd(owed, x.fxRate, 2));
  }
  const cash = (
    await q.query<{ usd: string }>(
      `SELECT COALESCE(SUM(p.usd_amount * (p.amount - s.settled) / p.amount), 0)::text AS usd
         FROM payments p
         CROSS JOIN LATERAL (SELECT COALESCE(SUM(si.amount), 0) AS settled FROM settlement_items si JOIN settlements st ON st.id = si.settlement_id WHERE si.payment_id = p.id AND st.status = 'posted') s
        WHERE p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.status IN ('pending','approved') AND p.reversed_at IS NULL AND p.received_by IS NOT NULL AND p.amount > s.settled`,
    )
  ).rows[0].usd;
  const lw = new Where();
  lw.add('NOT o.is_draft');
  applyOrderFilter(lw, f);
  const locked = (
    await q.query<{ usd: string }>(
      `WITH b AS (
         SELECT pi.order_item_id, SUM(pi.qty) AS qty, SUM(pi.qty * pi.unit_cost / p.fx_rate) AS cost
           FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE NOT pi.cancelled AND p.status <> 'cancelled' GROUP BY pi.order_item_id),
       d AS (SELECT order_item_id, SUM(qty_delivered) AS q FROM delivery_items GROUP BY order_item_id)
       SELECT COALESCE(SUM(b.cost * GREATEST(b.qty - COALESCE(d.q, 0), 0) / b.qty), 0)::text AS usd
         FROM b JOIN order_items oi ON oi.id = b.order_item_id JOIN orders o ON o.id = oi.order_id LEFT JOIN d ON d.order_item_id = b.order_item_id ${lw.sql}`,
      lw.params,
    )
  ).rows[0].usd;
  void ctx;
  return { uncollectedDeliveredUsd: fixed(uncollected), courierCashUsd: fixed(D(cash)), lockedCapitalUsd: fixed(D(locked)) };
}

// ───────────────────────────────────────── company P&L ─────────────────────────────────────────
export async function companyPnlReport(ctx: Ctx, input: ReportInput = {}) {
  assertCan(ctx, 'reports.finance');
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  return companyPnl(q, p, cleanFilter(input));
}

// ───────────────────────────────────────── shipments ─────────────────────────────────────────
export interface ShipmentReportInput extends ReportInput {
  status?: string;
  financialStatus?: string;
  costMethod?: string;
  shippingMethod?: string;
  page?: number;
  pageSize?: number;
}

/**
 * Shipment profitability (operational report). Each order's money is split across the shipments it travels in, so the rows can be
 * summed without duplication — but this report is independent of the company P&L and the two must never be added together.
 */
export async function shipmentsReport(ctx: Ctx, input: ShipmentReportInput = {}) {
  assertCan(ctx, 'reports.finance');
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  const w = new Where();
  w.add("s.status <> 'cancelled'");
  w.add('COALESCE(s.departed_at, s.created_at) >= ? AND COALESCE(s.departed_at, s.created_at) < ?', p.from, p.to);
  if (input.country) w.add('s.origin_country = ?', input.country);
  if (input.shippingMethod) w.add('s.shipping_method = ?', input.shippingMethod);
  if (input.status) w.add('s.status = ?', input.status);
  if (input.financialStatus) w.add('s.financial_status = ?', input.financialStatus);
  if (input.costMethod) w.add('s.cost_method = ?', input.costMethod);
  const base = (
    await q.query<any>(
      `SELECT s.id, s.ref, s.origin_country, s.shipping_method, s.status, s.financial_status, s.cost_method, s.departed_at, s.received_at, s.created_at,
              EXTRACT(EPOCH FROM (s.received_at - s.departed_at)) / 86400.0 AS transit_days
         FROM shipments s ${w.sql} ORDER BY COALESCE(s.departed_at, s.created_at) DESC, s.id LIMIT 500`,
      w.params,
    )
  ).rows;
  const fin = await loadShipmentFinance(q, base.map((r) => r.id));
  const rows = base.map((r) => {
    const x = fin.get(r.id)!.profit;
    return {
      id: r.id as string,
      ref: r.ref as string,
      originCountry: r.origin_country as string,
      shippingMethod: r.shipping_method as string,
      status: r.status as string,
      financialStatus: r.financial_status as string,
      costMethod: r.cost_method as string,
      departedAt: r.departed_at as Date | null,
      transitDays: r.transit_days === null ? null : Number(Number(r.transit_days).toFixed(1)),
      orders: x.orderCount,
      qty: x.itemQty,
      salesUsd: fixed(x.salesUsd),
      purchaseUsd: f2(x.purchaseUsd),
      grossProfitUsd: f2(x.grossProfitUsd),
      individualExpensesUsd: fixed(x.individualExpensesUsd),
      sharedExpensesUsd: fixed(x.sharedExpensesUsd),
      profitBeforeCommissionUsd: f2(x.profitBeforeCommissionUsd),
      commissionsUsd: fixed(x.commissionsUsd),
      profitAfterCommissionUsd: f2(x.profitAfterCommissionUsd),
      marginPct: f2(x.marginAfterCommissionPct),
      provisional: x.provisional,
    };
  });
  const sumOf = (list: typeof rows, k: 'salesUsd' | 'individualExpensesUsd' | 'sharedExpensesUsd' | 'commissionsUsd') => list.reduce((acc, r) => acc.plus(r[k]), ZERO);
  const nullableSum = (list: typeof rows, k: 'purchaseUsd' | 'grossProfitUsd' | 'profitBeforeCommissionUsd' | 'profitAfterCommissionUsd') =>
    list.some((r) => r[k] === null) ? null : list.reduce((acc, r) => acc.plus(r[k]!), ZERO);
  const totalsOf = (list: typeof rows) => {
    const sales = sumOf(list, 'salesUsd');
    const after = nullableSum(list, 'profitAfterCommissionUsd');
    return {
      shipments: list.length,
      salesUsd: fixed(sales),
      purchaseUsd: f2(nullableSum(list, 'purchaseUsd')),
      grossProfitUsd: f2(nullableSum(list, 'grossProfitUsd')),
      individualExpensesUsd: fixed(sumOf(list, 'individualExpensesUsd')),
      sharedExpensesUsd: fixed(sumOf(list, 'sharedExpensesUsd')),
      profitBeforeCommissionUsd: f2(nullableSum(list, 'profitBeforeCommissionUsd')),
      commissionsUsd: fixed(sumOf(list, 'commissionsUsd')),
      profitAfterCommissionUsd: f2(after),
      marginPct: after === null ? null : f2(pct(after, sales)),
      provisional: list.some((r) => r.provisional),
    };
  };
  // origin × speed comparison
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.originCountry}|${r.shippingMethod}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  const comparison = [...groups.entries()].map(([k, list]) => {
    const [country, method] = k.split('|');
    const transit = list.map((r) => r.transitDays).filter((d): d is number => d !== null);
    return { originCountry: country, shippingMethod: method, avgTransitDays: transit.length ? Number((transit.reduce((a, b) => a + b, 0) / transit.length).toFixed(1)) : null, ...totalsOf(list) };
  });
  const pg = pageOf(input);
  return {
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    basis: 'تاريخ المغادرة (أو الإنشاء إن لم تغادر بعد). تقرير تشغيلي مستقل: لا يُجمع مع ربح الشركة.',
    truncated: base.length === 500,
    totals: totalsOf(rows),
    comparison,
    ...paged(rows.slice(pg.offset, pg.offset + pg.limit), rows.length, pg),
  };
}

// ───────────────────────────────────────── employees ─────────────────────────────────────────
export async function employeesReport(ctx: Ctx, input: ReportInput = {}) {
  const a = ctx.actor;
  if (!a) throw forbidden();
  const all = can(a, 'reports.view') || can(a, 'reports.finance');
  if (!all && !can(a, 'orders.view_assigned')) throw forbidden();
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  const f = cleanFilter(input);
  const onlyId = all ? f.salesId ?? null : a.id;
  const money = isFinance(ctx) || !all; // staff may see their own money; viewers without finance may not see company staff GP
  const ow = new Where();
  ow.add('NOT o.is_draft AND o.sales_id IS NOT NULL');
  if (onlyId) ow.add('o.sales_id = ?', onlyId);
  if (f.country) ow.add('o.purchase_country = ?', f.country);
  if (f.service) ow.add('o.service_type = ?', f.service);

  const counts = (
    await q.query<any>(
      `SELECT o.sales_id,
              count(*) FILTER (WHERE o.created_at >= $${ow.params.length + 1} AND o.created_at < $${ow.params.length + 2})::int AS created,
              count(*) FILTER (WHERE o.created_at >= $${ow.params.length + 1} AND o.created_at < $${ow.params.length + 2} AND o.cancelled_at IS NOT NULL)::int AS cancelled,
              count(*) FILTER (WHERE o.delivered_at >= $${ow.params.length + 1} AND o.delivered_at < $${ow.params.length + 2})::int AS delivered
         FROM orders o ${ow.sql} GROUP BY o.sales_id`,
      [...ow.params, p.from, p.to],
    )
  ).rows;
  const rec = await recognizedByDelivery(q, p, { country: f.country, service: f.service, salesId: onlyId });
  const bySales = new Map<string, { sales: Dec; cost: Dec | null; orders: number }>();
  for (const o of rec.perOrder.values()) {
    if (!o.salesId) continue;
    const e = bySales.get(o.salesId) ?? { sales: ZERO, cost: ZERO as Dec | null, orders: 0 };
    e.sales = e.sales.plus(o.salesUsd);
    e.cost = e.cost === null || o.costUsd === null ? null : e.cost.plus(o.costUsd);
    e.orders++;
    bySales.set(o.salesId, e);
  }
  const ratings = new Map(
    (
      await q.query<{ sales_id: string; avg: string; n: number }>(
        `SELECT o.sales_id, AVG(f.rating)::numeric(4,2)::text AS avg, count(*)::int AS n FROM feedback f JOIN orders o ON o.id = f.order_id
          WHERE f.submitted_at >= $1 AND f.submitted_at < $2 AND f.rating IS NOT NULL AND o.sales_id IS NOT NULL GROUP BY o.sales_id`,
        [p.from, p.to],
      )
    ).rows.map((r) => [r.sales_id, r]),
  );
  const tasks = new Map(
    (
      await q.query<any>(
        `SELECT assignee_id,
                count(*) FILTER (WHERE status = 'done' AND completed_at >= $1 AND completed_at < $2)::int AS done,
                count(*) FILTER (WHERE status = 'done' AND completed_at >= $1 AND completed_at < $2 AND (due_at IS NULL OR completed_at <= due_at))::int AS on_time,
                count(*) FILTER (WHERE status IN ('open','in_progress') AND due_at < $3)::int AS overdue
           FROM tasks WHERE assignee_id IS NOT NULL GROUP BY assignee_id`,
        [p.from, p.to, ctx.now()],
      )
    ).rows.map((r) => [r.assignee_id, r]),
  );
  // commissions: months fully covered by the period (stored run or live estimate)
  const commission = new Map<string, { total: Dec; final: boolean }>();
  if (money && !f.country && !f.service) {
    for (const m of p.months) {
      if (!coversMonth(p, m)) continue;
      const c = await monthCommission(q, m);
      for (const [emp, v] of c.byEmployee) {
        const e = commission.get(emp) ?? { total: ZERO, final: true };
        e.total = e.total.plus(v);
        e.final = e.final && c.final;
        commission.set(emp, e);
      }
    }
  }
  const ids = [...new Set([...counts.map((c) => c.sales_id as string), ...bySales.keys()])];
  const names = new Map((await q.query<{ id: string; full_name: string }>('SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])', [ids])).rows.map((u) => [u.id, u.full_name]));
  const rows = ids
    .map((id) => {
      const c = counts.find((x) => x.sales_id === id) ?? { created: 0, cancelled: 0, delivered: 0 };
      const r = bySales.get(id);
      const gp = r && r.cost !== null ? r.sales.minus(r.cost) : null;
      const t = tasks.get(id);
      const closed = (t?.done ?? 0) + (t?.overdue ?? 0);
      const cm = commission.get(id);
      return {
        employeeId: id,
        name: names.get(id) ?? '—',
        ordersCreated: c.created as number,
        ordersDelivered: c.delivered as number,
        ordersCancelled: c.cancelled as number,
        cancelRatePct: c.created ? fixed(D(c.cancelled).div(c.created).mul(100), 1) : null,
        salesUsd: money ? fixed(r?.sales ?? ZERO) : null,
        grossProfitUsd: money ? (r ? f2(gp) : '0.00') : null,
        avgGrossProfitPerOrderUsd: money && gp !== null && r && r.orders ? fixed(gp.div(r.orders)) : null,
        commissionUsd: money && cm ? fixed(cm.total) : null,
        commissionFinal: cm ? cm.final : null,
        followUpTasksDone: t?.done ?? 0,
        followUpCompliancePct: closed ? fixed(D(t?.on_time ?? 0).div(closed).mul(100), 1) : null,
        overdueTasks: t?.overdue ?? 0,
        avgRating: ratings.get(id)?.avg ?? null,
        ratingsCount: ratings.get(id)?.n ?? 0,
      };
    })
    .sort((x, y) => y.ordersCreated - x.ordersCreated || x.name.localeCompare(y.name, 'ar'));
  return {
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    basis: {
      orders: 'تاريخ إنشاء الطلب',
      sales: 'تاريخ تسليم الكميات',
      commission: 'شهر كشف العمولات للأشهر المغطاة بالكامل (محفوظ أو تقديري)',
      ratings: 'تاريخ إرسال التقييم',
      tasks: 'تاريخ إنجاز المهمة؛ الالتزام = المنجزة في موعدها ÷ (المنجزة + المتأخرة المفتوحة)',
    },
    provisional: rec.unknownCostOrders > 0 || [...commission.values()].some((c) => !c.final),
    rows,
  };
}

// ───────────────────────────────────────── customers ─────────────────────────────────────────
export async function customersReport(ctx: Ctx, input: ReportInput = {}) {
  assertCan(ctx, ['reports.view', 'reports.finance']);
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  const f = cleanFilter(input);
  const w = new Where();
  w.add('NOT o.is_draft AND o.cancelled_at IS NULL');
  applyOrderFilter(w, f);
  const act = (
    await q.query<{ customer_id: string; first_at: Date; classification: string }>(
      `WITH first AS (SELECT o.customer_id, MIN(o.created_at) AS first_at FROM orders o WHERE NOT o.is_draft AND o.cancelled_at IS NULL GROUP BY 1)
       SELECT DISTINCT o.customer_id, fi.first_at, c.classification
         FROM orders o JOIN first fi ON fi.customer_id = o.customer_id JOIN customers c ON c.id = o.customer_id
         ${w.sql} AND o.created_at >= $${w.params.length + 1} AND o.created_at < $${w.params.length + 2}`,
      [...w.params, p.from, p.to],
    )
  ).rows;
  const isNew = (r: { first_at: Date }) => r.first_at >= p.from && r.first_at < p.to;
  const newN = act.filter(isNew).length;
  const byClass: Record<string, number> = {};
  for (const r of act) byClass[r.classification] = (byClass[r.classification] ?? 0) + 1;
  const rating = (
    await q.query<{ avg: string | null; n: number; d1: number; d2: number; d3: number; d4: number; d5: number }>(
      `SELECT AVG(rating)::numeric(4,2)::text AS avg, count(*)::int AS n,
              count(*) FILTER (WHERE rating = 1)::int AS d1, count(*) FILTER (WHERE rating = 2)::int AS d2, count(*) FILTER (WHERE rating = 3)::int AS d3,
              count(*) FILTER (WHERE rating = 4)::int AS d4, count(*) FILTER (WHERE rating = 5)::int AS d5
         FROM feedback WHERE submitted_at >= $1 AND submitted_at < $2 AND rating IS NOT NULL`,
      [p.from, p.to],
    )
  ).rows[0];
  let top: { customerId: string; name: string; orders: number; salesUsd: string }[] | null = null;
  if (isFinance(ctx)) {
    const rec = await recognizedByDelivery(q, p, f);
    const ids = [...rec.perOrder.keys()];
    const owners = ids.length ? (await q.query<{ id: string; customer_id: string; full_name: string }>('SELECT o.id, o.customer_id, c.full_name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ANY($1::uuid[])', [ids])).rows : [];
    const agg = new Map<string, { name: string; orders: number; sales: Dec }>();
    for (const o of owners) {
      const e = agg.get(o.customer_id) ?? { name: o.full_name, orders: 0, sales: ZERO };
      e.orders++;
      e.sales = e.sales.plus(rec.perOrder.get(o.id)!.salesUsd);
      agg.set(o.customer_id, e);
    }
    top = [...agg.entries()].map(([customerId, e]) => ({ customerId, name: e.name, orders: e.orders, salesUsd: fixed(e.sales) })).sort((x, y) => Number(y.salesUsd) - Number(x.salesUsd)).slice(0, 20);
  }
  return {
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    basis: 'العميل الجديد = أول طلب له (غير ملغى) داخل الفترة؛ المتكرر = له طلب سابق قبل الفترة. المبيعات حسب تاريخ التسليم.',
    activeCustomers: act.length,
    newCustomers: newN,
    repeatCustomers: act.length - newN,
    repeatRatePct: act.length ? fixed(D(act.length - newN).div(act.length).mul(100), 1) : null,
    byClassification: byClass,
    ratings: { average: rating.avg, count: rating.n, distribution: { 1: rating.d1, 2: rating.d2, 3: rating.d3, 4: rating.d4, 5: rating.d5 } },
    topCustomers: top,
  };
}

// ───────────────────────────────────────── expenses ─────────────────────────────────────────
export async function expensesReport(ctx: Ctx, input: ReportInput = {}) {
  assertCan(ctx, 'reports.finance');
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  const rows = (
    await q.query<any>(
      `SELECT ec.key, ec.name_ar AS name, e.owner_type,
              COALESCE(SUM(e.usd_amount) FILTER (WHERE e.status = 'approved'), 0)::text AS approved_usd,
              count(*) FILTER (WHERE e.status = 'approved')::int AS approved_count,
              COALESCE(SUM(e.usd_amount) FILTER (WHERE e.status = 'pending'), 0)::text AS pending_usd,
              count(*) FILTER (WHERE e.status = 'pending')::int AS pending_count,
              count(*) FILTER (WHERE e.status = 'approved' AND e.kind = 'adjustment')::int AS adjustments
         FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id
        WHERE e.expense_date >= $1 AND e.expense_date < $2 AND e.status <> 'void'
        GROUP BY ec.key, ec.name_ar, e.owner_type
        ORDER BY COALESCE(SUM(e.usd_amount) FILTER (WHERE e.status = 'approved'), 0) DESC, ec.name_ar`,
      [p.from, p.to],
    )
  ).rows.map((r) => ({
    category: r.key as string,
    categoryName: r.name as string,
    owner: r.owner_type as 'order' | 'shipment' | 'general',
    approvedUsd: fixed(r.approved_usd),
    approvedCount: r.approved_count as number,
    pendingUsd: fixed(r.pending_usd),
    pendingCount: r.pending_count as number,
    adjustments: r.adjustments as number,
  }));
  const tot = (k: 'approvedUsd' | 'pendingUsd', owner?: string) => fixed(rows.filter((r) => !owner || r.owner === owner).reduce((a, r) => a.plus(r[k]), ZERO));
  return {
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    basis: 'تاريخ المصروف. المعتمد وحده يدخل في الأرباح؛ المعلّق يُعرض منفصلاً. التعديلات تظهر بقيمها الموقّعة داخل فئتها.',
    rows,
    totals: { approvedUsd: tot('approvedUsd'), pendingUsd: tot('pendingUsd'), byOwner: { order: tot('approvedUsd', 'order'), shipment: tot('approvedUsd', 'shipment'), general: tot('approvedUsd', 'general') } },
  };
}

// ───────────────────────────────────────── cash flow ─────────────────────────────────────────
export async function cashFlowReport(ctx: Ctx, input: ReportInput = {}) {
  assertCan(ctx, 'reports.finance');
  const q = reader(ctx);
  const p = await resolvePeriod(q, input, ctx.now());
  const tz = safeTz(p.tz);
  const fmt = p.days <= 62 ? 'YYYY-MM-DD' : 'YYYY-MM';
  const bucket = (col: string) => `to_char(${col} AT TIME ZONE '${tz}', '${fmt}')`;
  const range = [p.from, p.to];
  const [cust, sett, sup, exp, comm] = await Promise.all([
    q.query<{ b: string; usd: string }>(
      `SELECT ${bucket('paid_at')} AS b, SUM(usd_amount * effect_sign)::text AS usd FROM payments
        WHERE status = 'approved' AND kind <> 'delivery_collection' AND paid_at >= $1 AND paid_at < $2 GROUP BY 1`,
      range,
    ),
    q.query<{ b: string; usd: string }>(
      `SELECT ${bucket('st.settled_at')} AS b, SUM(si.usd_amount)::text AS usd FROM settlement_items si JOIN settlements st ON st.id = si.settlement_id
        WHERE st.status = 'posted' AND st.settled_at >= $1 AND st.settled_at < $2 GROUP BY 1`,
      range,
    ),
    // paid to suppliers, plus what was bought with no supplier (paid on the spot, so it is out on the purchase date)
    q.query<{ b: string; usd: string }>(
      `SELECT b, SUM(usd)::text AS usd FROM (
         SELECT ${bucket('paid_at')} AS b, usd_amount * effect_sign AS usd FROM supplier_payments WHERE paid_at >= $1 AND paid_at < $2
         UNION ALL
         SELECT ${bucket('p.purchase_date')}, ROUND(pi.qty * pi.unit_cost / p.fx_rate, 2) FROM purchases p JOIN purchase_items pi ON pi.purchase_id = p.id AND NOT pi.cancelled
          WHERE p.supplier_id IS NULL AND p.status <> 'cancelled' AND p.purchase_date >= $1 AND p.purchase_date < $2) x GROUP BY b`,
      range,
    ),
    q.query<{ b: string; usd: string }>(`SELECT ${bucket('expense_date')} AS b, SUM(usd_amount)::text AS usd FROM expenses WHERE status = 'approved' AND expense_date >= $1 AND expense_date < $2 GROUP BY 1`, range),
    q.query<{ b: string; usd: string }>(`SELECT ${bucket('paid_at')} AS b, SUM(total_usd)::text AS usd FROM commission_run_employees WHERE paid_at >= $1 AND paid_at < $2 GROUP BY 1`, range),
  ]);
  const series = new Map<string, { bucket: string; customerReceipts: Dec; courierSettlements: Dec; supplierPayments: Dec; expenses: Dec; commissionPayouts: Dec }>();
  const row = (b: string) => series.get(b) ?? series.set(b, { bucket: b, customerReceipts: ZERO, courierSettlements: ZERO, supplierPayments: ZERO, expenses: ZERO, commissionPayouts: ZERO }).get(b)!;
  for (const r of cust.rows) row(r.b).customerReceipts = D(r.usd);
  for (const r of sett.rows) row(r.b).courierSettlements = D(r.usd);
  for (const r of sup.rows) row(r.b).supplierPayments = D(r.usd);
  for (const r of exp.rows) row(r.b).expenses = D(r.usd);
  for (const r of comm.rows) row(r.b).commissionPayouts = D(r.usd);
  const lines = [...series.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)).map((r) => ({
    bucket: r.bucket,
    customerReceiptsUsd: fixed(r.customerReceipts),
    courierSettlementsUsd: fixed(r.courierSettlements),
    inflowUsd: fixed(r.customerReceipts.plus(r.courierSettlements)),
    supplierPaymentsUsd: fixed(r.supplierPayments),
    expensesUsd: fixed(r.expenses),
    commissionPayoutsUsd: fixed(r.commissionPayouts),
    outflowUsd: fixed(r.supplierPayments.plus(r.expenses).plus(r.commissionPayouts)),
    netUsd: fixed(r.customerReceipts.plus(r.courierSettlements).minus(r.supplierPayments).minus(r.expenses).minus(r.commissionPayouts)),
  }));
  const T = (k: keyof (typeof lines)[number]) => lines.reduce((a, l) => a.plus(l[k] as string), ZERO);
  const pending = (await q.query<{ n: number; usd: string }>("SELECT count(*)::int AS n, COALESCE(SUM(usd_amount), 0)::text AS usd FROM payments WHERE status = 'pending' AND kind <> 'delivery_collection' AND entry_kind = 'payment' AND paid_at >= $1 AND paid_at < $2", range)).rows[0];
  return {
    period: { from: p.fromDate, to: p.toDate, timezone: p.tz },
    bucketFormat: fmt,
    basis: 'تاريخ القبض/الدفع الفعلي: دفعات العملاء المعتمدة، وتسويات المندوبين (تاريخ التسوية وليس تاريخ التسليم)، ودفعات الموردين والمشتريات بلا مورد (بتاريخ الشراء)، والمصاريف المعتمدة، وعمولات مدفوعة.',
    lines,
    totals: {
      inflowUsd: fixed(T('inflowUsd')), outflowUsd: fixed(T('outflowUsd')), netUsd: fixed(T('netUsd')),
      customerReceiptsUsd: fixed(T('customerReceiptsUsd')), courierSettlementsUsd: fixed(T('courierSettlementsUsd')),
      supplierPaymentsUsd: fixed(T('supplierPaymentsUsd')), expensesUsd: fixed(T('expensesUsd')), commissionPayoutsUsd: fixed(T('commissionPayoutsUsd')),
    },
    notIncluded: { pendingCustomerPayments: { count: pending.n, usd: fixed(pending.usd) } },
  };
}

// ───────────────────────────────────────── receivables / payables ─────────────────────────────────────────
export async function receivablesReport(ctx: Ctx, input: { limit?: number } = {}) {
  assertCan(ctx, 'reports.finance');
  const q = reader(ctx);
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 200), 1), 1000);
  const ids = (
    await q.query<{ id: string }>(
      "SELECT o.id FROM orders o WHERE NOT o.is_draft AND o.cancelled_at IS NULL AND o.payment_status IN ('unpaid','partial') AND o.derived_status NOT IN ('draft','cancelled') ORDER BY o.created_at LIMIT 5000",
    )
  ).rows.map((r) => r.id);
  const fin = await loadOrderFinance(q, ids);
  const meta = new Map(
    (await q.query<any>('SELECT o.id, o.ref, o.derived_status, o.delivered_at, c.full_name, c.phone FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ANY($1::uuid[])', [ids])).rows.map((r) => [r.id, r]),
  );
  const customers = [...fin.values()]
    .map((x) => {
      const m = meta.get(x.orderId);
      const owed = x.balance.remaining.minus(x.paidPendingCcy);
      return { orderId: x.orderId, orderRef: m.ref as string, customer: m.full_name as string, phone: m.phone as string, status: m.derived_status as string, delivered: m.derived_status === 'delivered', deliveredAt: m.delivered_at as Date | null, currency: x.currency, remainingCcy: fixed(x.balance.remaining), pendingCcy: fixed(x.paidPendingCcy), owedCcy: fixed(owed.isNeg() ? ZERO : owed), owedUsd: toUsd(owed.isNeg() ? ZERO : owed, x.fxRate, 2) };
    })
    .filter((r) => r.owedUsd.gt(0))
    .sort((a, b) => b.owedUsd.comparedTo(a.owedUsd));
  const sum = (list: typeof customers) => list.reduce((a, r) => a.plus(r.owedUsd), ZERO);
  // money already recorded from customers (not by a courier) that accounting has not approved yet: excluded from "owed", shown here so it never vanishes
  const pendingApproval = (
    await q.query<{ usd: string; n: number }>(
      `SELECT COALESCE(SUM(usd_amount * effect_sign), 0)::text AS usd, count(*)::int AS n FROM payments
        WHERE status = 'pending' AND entry_kind = 'payment' AND kind <> 'delivery_collection' AND reversed_at IS NULL`,
    )
  ).rows[0];
  const suppliers = (
    await q.query<any>(
      `SELECT s.id, s.name,
              COALESCE((SELECT SUM(ROUND(pi.qty * pi.unit_cost / p.fx_rate, 2)) FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE p.supplier_id = s.id AND NOT pi.cancelled AND p.status <> 'cancelled'), 0) AS purchased,
              COALESCE((SELECT SUM(sp.usd_amount * sp.effect_sign) FROM supplier_payments sp WHERE sp.supplier_id = s.id), 0) AS paid
         FROM suppliers s ORDER BY s.name`,
    )
  ).rows
    .map((r) => ({ supplierId: r.id as string, name: r.name as string, purchasedUsd: fixed(r.purchased), paidUsd: fixed(r.paid), balanceUsd: D(r.purchased).minus(D(r.paid)) }))
    .filter((r) => !r.balanceUsd.isZero());
  const couriers = (
    await q.query<any>(
      `SELECT p.received_by AS courier_id, u.full_name, SUM(p.usd_amount * (p.amount - s.settled) / p.amount)::text AS usd, count(*)::int AS n, MIN(p.paid_at) AS oldest
         FROM payments p JOIN users u ON u.id = p.received_by
         CROSS JOIN LATERAL (SELECT COALESCE(SUM(si.amount), 0) AS settled FROM settlement_items si JOIN settlements st ON st.id = si.settlement_id WHERE si.payment_id = p.id AND st.status = 'posted') s
        WHERE p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.status IN ('pending','approved') AND p.reversed_at IS NULL AND p.amount > s.settled
        GROUP BY p.received_by, u.full_name ORDER BY u.full_name`,
    )
  ).rows.map((r) => ({ courierId: r.courier_id as string, name: r.full_name as string, outstandingUsd: fixed(r.usd), collections: r.n as number, oldest: r.oldest as Date }));
  return {
    basis: 'أرصدة لحظة العرض. ذمم العملاء = المتبقي على الطلب بعد استبعاد المدفوعات المسجّلة التي لم تُعتمد بعد: ما قبضه المندوب ولم يُسوَّ يظهر ضمن ذمم المندوبين، وبقية المدفوعات المعلّقة تظهر في «بانتظار الاعتماد».',
    customers: {
      totalUsd: fixed(sum(customers)),
      pendingApproval: { count: pendingApproval.n, usd: fixed(pendingApproval.usd) },
      deliveredUsd: fixed(sum(customers.filter((c) => c.delivered))),
      inProgressUsd: fixed(sum(customers.filter((c) => !c.delivered))),
      rows: customers.slice(0, limit).map((r) => ({ ...r, owedUsd: fixed(r.owedUsd) })),
      truncated: customers.length > limit,
    },
    suppliers: { totalUsd: fixed(suppliers.reduce((a, r) => a.plus(r.balanceUsd), ZERO)), rows: suppliers.map((r) => ({ ...r, balanceUsd: fixed(r.balanceUsd) })) },
    couriers: { totalUsd: fixed(couriers.reduce((a, r) => a.plus(r.outstandingUsd), ZERO)), rows: couriers },
  };
}

export { commissionsInPeriod };
