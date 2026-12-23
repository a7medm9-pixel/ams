import { REFERENCE_TIERS } from '@/server/finance/commission';
import { beforeAll, describe, expect, it } from 'vitest';
import { approvePolicy, approveRun, generateRun } from '@/server/finance/commissions';
import { recordPayment } from '@/server/finance/payments';
import { approveExpense, recordExpense } from '@/server/finance/expenses';
import { setSetting } from '@/server/settings';
import { closeShipment } from '@/server/logistics/shipments';
import { createDelivery, recordOutcome } from '@/server/logistics/deliveries';
import { createOrder } from '@/server/orders/service';
import { paySupplier } from '@/server/purchasing/service';
import { cashFlowReport, companyPnlReport, customersReport, dashboard, employeesReport, expensesReport, receivablesReport, resolvePeriod, shipmentsReport } from '@/server/reports';
import { recognizedByDelivery } from '@/server/reports/pnl';
import { makeUser, ctxOf, world, type World } from './helpers';
import { buy, categoryId, deliverFully, expense, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

let w: World;
let supplier: string;
let month: string;
let uaeShipment: string;
let cnShipment: string;
const uaeOrders: Awaited<ReturnType<typeof mkOrder>>[] = [];
let cnOrder: Awaited<ReturnType<typeof mkOrder>>;
let policyId: string;

const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0];

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
  month = (await one<{ m: string }>("SELECT to_char(now() AT TIME ZONE 'Asia/Damascus', 'YYYY-MM') AS m")).m;
  policyId = (await one<{ id: string }>('SELECT id FROM commission_policies LIMIT 1')).id;
  // the specification's tiered example, computed on the gross profit of every order: still a valid policy
  await w.db.query('UPDATE commission_policies SET tiers = $1::jsonb, deduct_cn_costs = false', [JSON.stringify(REFERENCE_TIERS)]);

  // UAE grouped shipment of the specification (§7.3): sales 445, purchase 285, GP 160, shared costs 90
  const spec = [['40', '65'], ['100', '140'], ['25', '45'], ['70', '110'], ['50', '85']];
  for (const [i, [, sell]] of spec.entries()) uaeOrders.push(await mkOrder(w, { name: `عميل الإمارات ${i + 1}`, items: [{ qty: 1, sell }], deposit: '10', country: 'AE' }));
  await buy(w, supplier, uaeOrders.map((o, i) => ({ itemId: o.itemIds[0], qty: 1, cost: spec[i][0] })));
  const pkgs: string[] = [];
  for (const o of uaeOrders) pkgs.push((await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }])).id);
  uaeShipment = (await shipAndReceive(w, { origin: 'AE', packageIds: pkgs, originWh: w.wh.ae })).id;
  await expense(w, w.logistics, { key: 'intl_shipping', amount: '75', owner: 'shipment', shipmentId: uaeShipment });
  await expense(w, w.logistics, { key: 'customs', amount: '10', owner: 'shipment', shipmentId: uaeShipment });
  await expense(w, w.logistics, { key: 'packaging', amount: '5', owner: 'shipment', shipmentId: uaeShipment });
  for (const [i, o] of uaeOrders.entries()) {
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pkgs[i], orderItemId: o.itemIds[0], qty: 1 }] });
    await recordOutcome(w.courier, d.id, { allDelivered: true });
  }

  // China individual order of the specification (§7.4) sold by another employee: GP 800, own costs 479
  cnOrder = await mkOrder(w, { name: 'عميل الصين', items: [{ qty: 1, sell: '1800', name: 'ماكينة' }], deposit: '600', country: 'CN', method: 'slow', by: w.sales2 });
  await buy(w, supplier, [{ itemId: cnOrder.itemIds[0], qty: 1, cost: '1000' }]);
  const pk = await receive(w, w.wh.cn, [{ itemId: cnOrder.itemIds[0], qty: 1 }], { method: 'slow', weightKg: '40' });
  cnShipment = (await shipAndReceive(w, { origin: 'CN', packageIds: [pk.id], originWh: w.wh.cn, method: 'slow' })).id;
  await expense(w, w.logistics, { key: 'intl_shipping', amount: '195', owner: 'shipment', shipmentId: cnShipment });
  await expense(w, w.logistics, { key: 'customs', amount: '150', owner: 'shipment', shipmentId: cnShipment });
  await expense(w, w.accountant, { key: 'transfer_fees', amount: '54', owner: 'order', orderId: cnOrder.orderId, sliceShipmentId: cnShipment });
  await expense(w, w.accountant, { key: 'domestic_shipping', amount: '80', owner: 'order', orderId: cnOrder.orderId, sliceShipmentId: cnShipment });
  const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: cnOrder.itemIds[0], qty: 1 }] });
  await recordOutcome(w.courier, d.id, { allDelivered: true });
}, 180_000);

describe('company P&L — recognised at delivery, every figure with its basis', () => {
  it('combines both acceptance examples: GP 960, direct costs 569, commissions as ESTIMATE → provisional with reasons', async () => {
    const r = await companyPnlReport(w.admin, {});
    expect(r.period.from).toBe(`${month}-01`);
    expect(r).toMatchObject({
      ordersDelivered: 6,
      recognizedSalesUsd: '2245.00',
      recognizedPurchaseUsd: '1285.00',
      grossProfitUsd: '960.00',
      directExpensesUsd: '569.00',
      profitAfterDirectUsd: '391.00',
      generalExpensesUsd: '0.00',
      pendingExpenses: { count: 0, usd: '0.00' },
    });
    // 24 (sales, GP 160 → 15%) + 168 (sales2, GP 800 → above 700 → 21%) + 6 (six individual deliveries × 1$)
    expect(r.commissionsUsd).toBe('198.00');
    expect(r.profitAfterCommissionUsd).toBe('193.00');
    expect(r.netProfitUsd).toBe('193.00');
    expect(r.netMarginPct).toBe('8.60');
    expect(r.grossMarginPct).toBe('42.76');
    expect(r.provisional).toBe(true);
    const codes = r.reasons.map((x) => x.code);
    expect(codes).toContain('COMMISSIONS_ESTIMATE');
    expect(codes).toContain('OPEN_SHIPMENTS');
    expect(r.reasons.find((x) => x.code === 'OPEN_SHIPMENTS')!.count).toBe(2);
    expect(r.basis.sales).toContain('تسليم');
    expect(r.commissionMonths).toEqual([{ month, source: 'estimate', status: 'estimate', totalUsd: '198.00', final: false }]);
  });

  it('reported figures become final only when the policy and statement are approved and the shipments are closed', async () => {
    await approvePolicy(w.admin, policyId);
    const run = await generateRun(w.accountant, { month });
    await approveRun(w.admin, run.id);
    let r = await companyPnlReport(w.admin, {});
    expect(r.commissionsUsd).toBe('198.00'); // the stored run now provides the same figure the estimate predicted
    expect(r.commissionMonths[0]).toMatchObject({ source: 'run', status: 'approved', final: true });
    expect(r.reasons.map((x) => x.code)).toEqual(['OPEN_SHIPMENTS']);

    await closeShipment(w.admin, uaeShipment, { acknowledgeWarnings: true });
    await closeShipment(w.admin, cnShipment, { acknowledgeWarnings: true });
    r = await companyPnlReport(w.admin, {});
    expect(r.reasons).toEqual([]);
    expect(r.provisional).toBe(false);
    expect(r.netProfitUsd).toBe('193.00');
  });

  it('a general expense lowers only the net line, an unapproved expense is listed separately and never counted', async () => {
    await expense(w, w.accountant, { key: 'rent', amount: '40', owner: 'general' });
    // with segregation of duties switched on, even the accountant's own entry waits for someone else's approval
    await setSetting(w.admin, 'finance.segregation_of_duties', true, 'اختبار');
    const pend = await recordExpense(w.accountant, { categoryId: await categoryId(w, 'advertising'), ownerType: 'general', amount: '7', currency: 'USD' });
    expect(pend.status).toBe('pending');
    const r = await companyPnlReport(w.admin, {});
    expect(r).toMatchObject({ generalExpensesUsd: '40.00', profitAfterCommissionUsd: '193.00', netProfitUsd: '153.00', netMarginPct: '6.82', provisional: true });
    expect(r.pendingExpenses).toEqual({ count: 1, usd: '7.00' });
    expect(r.reasons.map((x) => x.code)).toEqual(['PENDING_EXPENSES']);
    // approved by a different person → counted exactly once
    await approveExpense(w.admin, pend.id);
    await setSetting(w.admin, 'finance.segregation_of_duties', false, 'اختبار');
    const r2 = await companyPnlReport(w.admin, {});
    expect(r2).toMatchObject({ generalExpensesUsd: '47.00', netProfitUsd: '146.00', netMarginPct: '6.50', provisional: false });
    expect(r2.pendingExpenses).toEqual({ count: 0, usd: '0.00' });
  });

  it('filters: a country keeps its own shared and order costs (China = 321 net before commission); employee/service cut what cannot be attributed', async () => {
    const cn = await companyPnlReport(w.admin, { country: 'CN' });
    expect(cn).toMatchObject({ recognizedSalesUsd: '1800.00', grossProfitUsd: '800.00', directExpensesUsd: '479.00', profitAfterDirectUsd: '321.00' });
    expect(cn.commissionsUsd).toBeNull();
    expect(cn.netProfitUsd).toBeNull();
    expect(cn.generalExpensesUsd).toBeNull();
    expect(cn.reasons.map((x) => x.code)).toEqual(expect.arrayContaining(['COMMISSIONS_NOT_ATTRIBUTABLE', 'GENERAL_NOT_ATTRIBUTABLE']));
    const ae = await companyPnlReport(w.admin, { country: 'AE' });
    expect(ae).toMatchObject({ recognizedSalesUsd: '445.00', grossProfitUsd: '160.00', directExpensesUsd: '90.00', profitAfterDirectUsd: '70.00' });

    const mine = await companyPnlReport(w.admin, { salesId: w.ids.sales });
    expect(mine).toMatchObject({ recognizedSalesUsd: '445.00', grossProfitUsd: '160.00', commissionsUsd: '24.00' });
    expect(mine.directExpensesUsd).toBeNull(); // shared shipping cost is never split between employees
    expect(mine.profitAfterDirectUsd).toBeNull();
    expect(mine.netProfitUsd).toBeNull();
    expect(mine.reasons.map((x) => x.code)).toContain('SHARED_COSTS_NOT_ATTRIBUTABLE');

    expect((await companyPnlReport(w.admin, { service: 'retail' })).recognizedSalesUsd).toBe('2245.00');
    expect((await companyPnlReport(w.admin, { service: 'wholesale' })).recognizedSalesUsd).toBe('0.00');
  });

  it('validates the period and the filters; other months are empty; a partial month never silently carries a monthly commission', async () => {
    await expect(companyPnlReport(w.admin, { from: '2026-13-01' })).rejects.toMatchObject({ code: 'INVALID_DATE' });
    await expect(companyPnlReport(w.admin, { from: 'yesterday' })).rejects.toMatchObject({ code: 'INVALID_DATE' });
    await expect(companyPnlReport(w.admin, { from: '2026-02-30', to: '2026-03-01' })).rejects.toMatchObject({ code: 'INVALID_DATE' });
    await expect(companyPnlReport(w.admin, { from: '2026-05-02', to: '2026-05-01' })).rejects.toMatchObject({ code: 'INVALID_PERIOD' });
    await expect(companyPnlReport(w.admin, { from: '2020-01-01', to: '2026-01-01' })).rejects.toMatchObject({ code: 'PERIOD_TOO_LONG' });
    await expect(companyPnlReport(w.admin, { country: 'uae' })).rejects.toMatchObject({ code: 'INVALID_COUNTRY' });
    await expect(companyPnlReport(w.admin, { service: 'x' })).rejects.toMatchObject({ code: 'INVALID_SERVICE' });
    await expect(companyPnlReport(w.admin, { salesId: 'not-a-uuid' })).rejects.toMatchObject({ code: 'INVALID_EMPLOYEE' });

    const old = await companyPnlReport(w.admin, { from: '2025-01-01', to: '2025-01-15' });
    expect(old).toMatchObject({ recognizedSalesUsd: '0.00', ordersDelivered: 0, recognizedPurchaseUsd: '0.00', grossProfitUsd: '0.00' });
    expect(old.reasons.map((x) => x.code)).toContain('COMMISSIONS_PARTIAL_MONTH');
    expect(old.provisional).toBe(true);
    // multi-month periods list every month they touch
    const p = await resolvePeriod(w.db, { from: '2025-11-20', to: '2026-02-03' }, new Date());
    expect(p.months).toEqual(['2025-11', '2025-12', '2026-01', '2026-02']);
    expect(p.days).toBe(76);
  });
});

describe('spec §10 — no profit is counted twice between reports', () => {
  it('shipments report: orders split correctly; its commissions are the sales commissions only; company adds delivery commissions once', async () => {
    const r = await shipmentsReport(w.admin, {});
    expect(r.total).toBe(2);
    expect(r.totals).toMatchObject({
      shipments: 2,
      salesUsd: '2245.00',
      purchaseUsd: '1285.00',
      grossProfitUsd: '960.00',
      sharedExpensesUsd: '435.00', // 90 (UAE) + 345 (China shipping + customs)
      individualExpensesUsd: '134.00', // the two China order costs, attributed to their slice once
      profitBeforeCommissionUsd: '391.00',
      commissionsUsd: '192.00', // 24 + 168 — delivery commissions are not shipment costs
      profitAfterCommissionUsd: '199.00',
    });
    const uae = r.rows.find((x) => x.id === uaeShipment)!;
    expect(uae).toMatchObject({ orders: 5, qty: 5, grossProfitUsd: '160.00', profitBeforeCommissionUsd: '70.00', commissionsUsd: '24.00', profitAfterCommissionUsd: '46.00', marginPct: '10.34', costMethod: 'grouped', provisional: false });
    const cn = r.rows.find((x) => x.id === cnShipment)!;
    expect(cn).toMatchObject({ orders: 1, grossProfitUsd: '800.00', profitBeforeCommissionUsd: '321.00', commissionsUsd: '168.00', profitAfterCommissionUsd: '153.00', costMethod: 'individual' });

    const company = await companyPnlReport(w.admin, {});
    // company profit before commission == shipments' profit before commission; commissions differ by exactly the delivery commissions
    expect(company.profitAfterDirectUsd).toBe(r.totals.profitBeforeCommissionUsd);
    expect((Number(company.commissionsUsd) - Number(r.totals.commissionsUsd)).toFixed(2)).toBe('6.00');
  });

  it('origin × speed comparison and filters of the shipment report', async () => {
    const r = await shipmentsReport(w.admin, {});
    expect(r.comparison.map((c) => `${c.originCountry}|${c.shippingMethod}`).sort()).toEqual(['AE|fast', 'CN|slow']);
    expect(r.comparison.find((c) => c.originCountry === 'AE')).toMatchObject({ shipments: 1, salesUsd: '445.00', marginPct: '10.34' });
    expect((await shipmentsReport(w.admin, { country: 'CN' })).rows.map((x) => x.id)).toEqual([cnShipment]);
    expect((await shipmentsReport(w.admin, { shippingMethod: 'fast' })).rows.map((x) => x.id)).toEqual([uaeShipment]);
    expect((await shipmentsReport(w.admin, { costMethod: 'individual' })).rows.map((x) => x.id)).toEqual([cnShipment]);
    expect((await shipmentsReport(w.admin, { financialStatus: 'open' })).total).toBe(0);
    expect((await shipmentsReport(w.admin, { from: '2025-01-01', to: '2025-01-31' })).total).toBe(0);
    expect((await shipmentsReport(w.accountant, {})).total).toBe(2);
  });

  it('employee report: commission per employee from the approved statement; delivery commission belongs to the courier, not to sales', async () => {
    const r = await employeesReport(w.admin, {});
    const sales = r.rows.find((x) => x.employeeId === w.ids.sales)!;
    const sales2 = r.rows.find((x) => x.employeeId === w.ids.sales2)!;
    expect(sales).toMatchObject({ ordersCreated: 5, ordersDelivered: 5, ordersCancelled: 0, cancelRatePct: '0.0', salesUsd: '445.00', grossProfitUsd: '160.00', avgGrossProfitPerOrderUsd: '32.00', commissionUsd: '24.00', commissionFinal: true });
    expect(sales2).toMatchObject({ ordersCreated: 1, ordersDelivered: 1, salesUsd: '1800.00', grossProfitUsd: '800.00', avgGrossProfitPerOrderUsd: '800.00', commissionUsd: '168.00' });
    expect(r.rows.map((x) => x.employeeId)).not.toContain(w.ids.courier);
    expect(r.provisional).toBe(false);
    // staff see only themselves; the money of colleagues stays hidden
    const mine = await employeesReport(w.sales, {});
    expect(mine.rows.map((x) => x.employeeId)).toEqual([w.ids.sales]);
    // a viewer allowed to see operations but not finance gets counts and ratings, no money
    const viewerId = await makeUser(w.db, 'viewer', ['sales'], { permissions: ['reports.view'] });
    const viewer = await ctxOf(w.db, viewerId);
    const v = await employeesReport(viewer, {});
    expect(v.rows.find((x) => x.employeeId === w.ids.sales)).toMatchObject({ ordersCreated: 5, salesUsd: null, grossProfitUsd: null, commissionUsd: null });
    await expect(employeesReport(w.courier, {})).rejects.toMatchObject({ status: 403 });
  });
});

describe('expenses, cash flow and receivables', () => {
  it('expenses by category: approved vs pending, by owner; adjustments keep their sign', async () => {
    const r = await expensesReport(w.admin, {});
    const row = (k: string) => r.rows.find((x) => x.category === k)!;
    expect(row('intl_shipping')).toMatchObject({ approvedUsd: '270.00', approvedCount: 2, owner: 'shipment' });
    expect(row('customs').approvedUsd).toBe('160.00');
    expect(row('transfer_fees')).toMatchObject({ approvedUsd: '54.00', owner: 'order' });
    expect(row('rent')).toMatchObject({ approvedUsd: '40.00', owner: 'general' });
    expect(r.totals.byOwner).toEqual({ order: '134.00', shipment: '435.00', general: '47.00' });
    expect(r.totals.approvedUsd).toBe('616.00');
    expect(r.totals.pendingUsd).toBe('0.00');
    // a post-close adjustment (credit note) reduces the category total
    const customsExp = await one<{ id: string }>("SELECT e.id FROM expenses e JOIN expense_categories c ON c.id = e.category_id WHERE c.key = 'customs' AND e.amount = 150");
    await w.db.query(
      `INSERT INTO expenses(kind, adjusts_expense_id, category_id, owner_type, owner_shipment_id, amount, currency, fx_rate, usd_amount, status, reason, created_by, approved_by, approved_at)
       SELECT 'adjustment', id, category_id, owner_type, owner_shipment_id, -10, 'USD', 1, -10, 'approved', 'استرداد جزئي من شركة الشحن', created_by, created_by, now() FROM expenses WHERE id = $1`,
      [customsExp.id],
    );
    const r2 = await expensesReport(w.admin, {});
    expect(r2.rows.find((x) => x.category === 'customs')).toMatchObject({ approvedUsd: '150.00', adjustments: 1 });
    expect((await companyPnlReport(w.admin, {})).directExpensesUsd).toBe('559.00');
    await expect(expensesReport(w.sales, {})).rejects.toMatchObject({ status: 403 });
  });

  it('cash flow follows real cash dates: customer deposits in, expenses and supplier payments out; pending items are listed, not counted', async () => {
    await paySupplier(w.accountant, { supplierId: supplier, amount: '500', currency: 'USD', reference: 'TT-1' });
    await recordPayment(w.sales, { orderId: uaeOrders[0].orderId, kind: 'later', amount: '15', currency: 'USD' }); // pending approval
    const r = await cashFlowReport(w.admin, {});
    expect(r.bucketFormat).toBe('YYYY-MM-DD');
    expect(r.totals).toMatchObject({
      customerReceiptsUsd: '650.00', // 5 × 10 + 600 deposits
      courierSettlementsUsd: '0.00',
      supplierPaymentsUsd: '500.00',
      expensesUsd: '606.00', // 559 direct (after the credit note) + 47 general
      commissionPayoutsUsd: '0.00',
      inflowUsd: '650.00',
      outflowUsd: '1106.00',
      netUsd: '-456.00',
    });
    expect(r.notIncluded.pendingCustomerPayments).toEqual({ count: 1, usd: '15.00' });
    expect(r.lines.reduce((a, l) => a + Number(l.netUsd), 0)).toBeCloseTo(-456, 2);
    const wide = await cashFlowReport(w.admin, { from: `${Number(month.slice(0, 4)) - 1}-01-01`, to: `${month}-28` });
    expect(wide.bucketFormat).toBe('YYYY-MM'); // long periods are grouped by month
    await expect(cashFlowReport(w.sales, {})).rejects.toMatchObject({ status: 403 });
  });

  it('receivables: customers owe their unpaid balance, suppliers what is still unpaid, and courier cash is kept apart', async () => {
    const before = await receivablesReport(w.accountant);
    // UAE: (65+140+45+110+85) − 50 approved deposits = 395; China: 1800 − 600 = 1200; the 15 recorded earlier still waits for approval → not owed, listed apart
    expect(before.customers.deliveredUsd).toBe('1580.00');
    expect(before.customers.totalUsd).toBe('1580.00');
    expect(before.customers.pendingApproval).toEqual({ count: 1, usd: '15.00' });
    expect(before.suppliers.totalUsd).toBe('785.00'); // 1285 purchased − 500 paid
    expect(before.couriers.totalUsd).toBe('0.00');

    // the courier collects 50 on a new delivery: it moves from "customer owes" to "courier holds"
    const x = await deliverFully(w, { sell: '50', cost: '20', supplierId: supplier, collect: '50' });
    const after = await receivablesReport(w.accountant);
    expect(after.couriers.totalUsd).toBe('50.00');
    expect(after.couriers.rows[0]).toMatchObject({ courierId: w.ids.courier, outstandingUsd: '50.00', collections: 1 });
    expect(after.customers.rows.find((r) => r.orderId === x.orderId)).toBeUndefined(); // nothing owed by that customer any more
    expect(after.customers.totalUsd).toBe('1580.00');
    expect(after.suppliers.totalUsd).toBe('805.00'); // + the 20 purchase of the new order
    await expect(receivablesReport(w.sales)).rejects.toMatchObject({ status: 403 });
  });
});

describe('customers report', () => {
  it('new vs repeat customers use the first order date; ratings and classification are summarised; money only for finance roles', async () => {
    const first = await customersReport(w.admin, {});
    expect(first).toMatchObject({ newCustomers: 7, repeatCustomers: 0, activeCustomers: 7, repeatRatePct: '0.0' });
    expect(first.byClassification).toEqual({ individual: 7 });
    expect(first.topCustomers![0]).toMatchObject({ name: 'عميل الصين', salesUsd: '1800.00', orders: 1 });
    expect(first.ratings.count).toBe(0);

    // a customer whose first order is older than the period and who orders again inside it is a repeat customer
    await w.db.query("UPDATE orders SET created_at = now() - interval '90 days' WHERE id = $1", [cnOrder.orderId]);
    await createOrder(w.sales2, {
      customerId: cnOrder.customerId, serviceType: 'retail', purchaseCountry: 'CN', shippingMethod: 'slow', currency: 'USD', depositRequired: '0',
      governorate: 'دمشق', address: 'x', items: [{ name: 'قطعة', qty: 1, sellUnitPrice: '30', sitePrice: '20' }], submit: true,
    });
    const second = await customersReport(w.admin, {});
    expect(second).toMatchObject({ newCustomers: 6, repeatCustomers: 1, activeCustomers: 7, repeatRatePct: '14.3' });

    // ratings
    const done = await one<{ id: string }>("SELECT id FROM orders WHERE id = $1", [uaeOrders[0].orderId]);
    await w.db.query("UPDATE feedback SET rating = 5, submitted_at = now() WHERE order_id = $1", [done.id]);
    await w.db.query("UPDATE feedback SET rating = 3, submitted_at = now() WHERE order_id = $1", [uaeOrders[1].orderId]);
    const third = await customersReport(w.accountant, {});
    expect(third.ratings).toEqual({ average: '4.00', count: 2, distribution: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 1 } });
    const viewerId = await makeUser(w.db, 'viewer2', ['sales'], { permissions: ['reports.view'] });
    expect((await customersReport(await ctxOf(w.db, viewerId), {})).topCustomers).toBeNull();
    await expect(customersReport(w.sales, {})).rejects.toMatchObject({ status: 403 });
  });
});

describe('dashboard', () => {
  it('management sees every KPI with its date basis; the figures equal the dedicated reports', async () => {
    const d = await dashboard(w.admin, {});
    expect(d.scope).toBe('company');
    const k = Object.fromEntries(d.kpis.map((x) => [x.key, x]));
    for (const x of d.kpis) expect(x.basis.length, x.key).toBeGreaterThan(5);
    const pnl = await companyPnlReport(w.admin, {});
    expect(k.sales.value).toBe(pnl.recognizedSalesUsd);
    expect(k.gross_profit.value).toBe(pnl.grossProfitUsd);
    expect(k.net_profit.value).toBe(pnl.netProfitUsd);
    expect(k.commissions.value).toBe(pnl.commissionsUsd);
    expect(k.sales.provisional).toBe(pnl.provisional);
    expect(k.courier_balance.value).toBe('50.00');
    expect(k.uncollected.value).toBe('1580.00');
    expect(Number(k.locked_capital.value)).toBe(0); // everything bought so far has been delivered
    // order counters match the database for the same period
    const created = await one<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE NOT is_draft AND created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus'");
    expect(k.orders_total.value).toBe(created.n);
    expect(k.orders_delivered.value).toBe(7);
    expect(d.distribution.reduce((a, x) => a + x.count, 0)).toBe(k.orders_total.value);
    expect(d.distribution.find((x) => x.status === 'delivered')!.label).toBe('تم التسليم');
    expect(d.trend.reduce((a, x) => a + x.delivered, 0)).toBe(7);
    expect(k.orders_total.href).toContain(`from=${month}-01`);
    expect(k.shipments_created.value).toBe(3);
  });

  it('capital locked in purchased-but-undelivered goods is computed from real purchase cost', async () => {
    const o = await mkOrder(w, { items: [{ qty: 4, sell: '25' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 4, cost: '10' }]);
    const k = (await dashboard(w.admin, {})).kpis.find((x) => x.key === 'locked_capital')!;
    expect(k.value).toBe('40.00');
  });

  it('staff without report permissions see only their own order counters; couriers and warehouse are refused', async () => {
    const mine = await dashboard(w.sales, {});
    expect(mine.scope).toBe('mine');
    expect(mine.pnl).toBeNull();
    expect(mine.kpis.map((x) => x.key)).toEqual(['orders_total', 'orders_active', 'orders_delivered', 'orders_late', 'orders_cancelled']);
    const own = await one<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE NOT is_draft AND sales_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus'", [w.ids.sales]);
    expect(mine.kpis[0].value).toBe(own.n);
    // a colleague's filter cannot be forced onto someone else's data
    const forced = await dashboard(w.sales, { salesId: w.ids.sales2 });
    expect(forced.kpis[0].value).toBe(own.n);
    await expect(dashboard(w.courier, {})).rejects.toMatchObject({ status: 403 });
    await expect(dashboard(w.warehouse, {})).rejects.toMatchObject({ status: 403 });
    const accountant = await dashboard(w.accountant, {});
    expect(accountant.pnl).not.toBeNull();
  });

  it('purchasing and logistics get company-wide order counters (and shipments for logistics) but never a money figure', async () => {
    const buyer = await dashboard(w.purchasing, {});
    expect(buyer.scope).toBe('operations');
    expect(buyer.pnl).toBeNull();
    expect(buyer.kpis.every((x) => x.unit === 'count')).toBe(true);
    expect(buyer.kpis.map((x) => x.key)).toEqual(['orders_total', 'orders_active', 'orders_delivered', 'orders_late', 'orders_cancelled']);
    const all = await one<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE NOT is_draft AND created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus'");
    expect(buyer.kpis[0].value).toBe(all.n);
    const mover = await dashboard(w.logistics, {});
    expect(mover.pnl).toBeNull();
    expect(mover.kpis.map((x) => x.key)).toEqual(expect.arrayContaining(['shipments_created', 'shipments_open']));
    expect(mover.kpis.every((x) => x.unit === 'count')).toBe(true);
  });

  it('country / service filters narrow the counters', async () => {
    const cn = await dashboard(w.admin, { country: 'CN' });
    expect(cn.kpis.find((x) => x.key === 'sales')!.value).toBe('1800.00');
    await expect(dashboard(w.admin, { country: 'zz9' })).rejects.toMatchObject({ code: 'INVALID_COUNTRY' });
  });
});

describe('recognition is exact across periods', () => {
  it('a partly delivered item recognises its exact total, once, split by delivery date', async () => {
    const o = await mkOrder(w, { items: [{ qty: 3, sell: '33.33' }] }); // 99.99
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 3, cost: '10.01' }]); // 30.03
    const pk = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 3 }]);
    await shipAndReceive(w, { origin: 'AE', packageIds: [pk.id], originWh: w.wh.ae, costMethod: 'individual' });
    const d1 = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 1 }] });
    await recordOutcome(w.courier, d1.id, { allDelivered: true });
    const d2 = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 2 }] });
    await recordOutcome(w.courier, d2.id, { allDelivered: true });
    // the first unit was handed over 40 days ago
    await w.db.query("UPDATE delivery_items SET outcome_at = now() - interval '40 days' WHERE delivery_id = $1", [d1.id]);

    const now = new Date();
    const early = await resolvePeriod(w.db, { from: new Date(now.getTime() - 60 * 86400_000).toISOString().slice(0, 10), to: new Date(now.getTime() - 30 * 86400_000).toISOString().slice(0, 10) }, now);
    const late = await resolvePeriod(w.db, { from: new Date(now.getTime() - 5 * 86400_000).toISOString().slice(0, 10), to: new Date(now.getTime() + 86400_000).toISOString().slice(0, 10) }, now);
    const a = (await recognizedByDelivery(w.db, early, {})).perOrder.get(o.orderId)!;
    const b = (await recognizedByDelivery(w.db, late, {})).perOrder.get(o.orderId)!;
    expect(a.salesUsd.toFixed(2)).toBe('33.33');
    expect(b.salesUsd.toFixed(2)).toBe('66.66');
    expect(a.salesUsd.plus(b.salesUsd).toFixed(2)).toBe('99.99');
    expect(a.costUsd!.plus(b.costUsd!).toFixed(2)).toBe('30.03');
    expect(a.costUsd!.toFixed(2)).toBe('10.01');
  });
});

describe('permissions', () => {
  it('only the financial roles read financial reports', async () => {
    for (const fn of [companyPnlReport, shipmentsReport, expensesReport, cashFlowReport] as const) {
      await expect(fn(w.sales, {} as any)).rejects.toMatchObject({ status: 403 });
      await expect(fn(w.logistics, {} as any)).rejects.toMatchObject({ status: 403 });
      await expect(fn(w.courier, {} as any)).rejects.toMatchObject({ status: 403 });
      await expect(fn(w.accountant, {} as any)).resolves.toBeDefined();
    }
  });
});

// Runs last on purpose: it corrupts one order's cost data on purpose to prove that unknown never becomes zero.
describe('unknown cost is never treated as free', () => {
  it('when the purchase record of a delivered order is voided, its profit is unavailable and the report says why', async () => {
    const x = await deliverFully(w, { sell: '90', cost: '30', supplierId: supplier });
    const before = await companyPnlReport(w.admin, { country: 'AE' });
    expect(before.reasons.map((r) => r.code)).not.toContain('COST_UNKNOWN');
    const gpBefore = Number(before.grossProfitUsd);

    await w.db.query('UPDATE purchase_items SET cancelled = true WHERE order_item_id = $1', [x.itemIds[0]]);
    const after = await companyPnlReport(w.admin, { country: 'AE' });
    expect(after.recognizedSalesUsd).toBe((Number(before.recognizedSalesUsd)).toFixed(2));
    expect(after.recognizedPurchaseUsd).toBeNull();
    expect(after.grossProfitUsd).toBeNull();
    expect(after.netProfitUsd).toBeNull();
    expect(after.reasons.find((r) => r.code === 'COST_UNKNOWN')).toMatchObject({ count: 1 });
    expect(after.provisional).toBe(true);
    expect(gpBefore).toBeGreaterThan(0);

    const dash = await dashboard(w.admin, { country: 'AE' });
    const gp = dash.kpis.find((k) => k.key === 'gross_profit')!;
    expect(gp.value).toBeNull();
    expect(gp.provisional).toBe(true);
  });
});
