import { beforeAll, describe, expect, it } from 'vitest';
import { loadShipmentFinance } from '@/server/finance/loaders';
import {
  approvePolicy, approveRun, generateRun, getRun, listPolicies, listRuns, markRunPaid, myCommissions, previewRun, retirePolicy, savePolicy, simulate, voidRun,
} from '@/server/finance/commissions';
import { DEFAULT_TIERS, REFERENCE_TIERS } from '@/server/finance/commission';
import { setSetting } from '@/server/settings';
import { proposeAdjustment } from '@/server/orders/service';
import { createDelivery, recordOutcome } from '@/server/logistics/deliveries';
import { world, type World } from './helpers';
import { buy, expense, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

let w: World;
let month: string;
let shipmentId: string;
const orders: Awaited<ReturnType<typeof mkOrder>>[] = [];
let runId: string;
let seededPolicyId: string;

const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0];

beforeAll(async () => {
  w = await world();
  const supplier = await mkSupplier(w);
  month = (await one<{ m: string }>("SELECT to_char(now() AT TIME ZONE 'Asia/Damascus', 'YYYY-MM') AS m")).m;
  seededPolicyId = (await one<{ id: string }>('SELECT id FROM commission_policies LIMIT 1')).id;
  expect((await one('SELECT tiers, deduct_cn_costs FROM commission_policies')).tiers).toEqual(DEFAULT_TIERS); // a new system starts at 20% for every tier
  // the specification's tiered example, computed on the gross profit of every order: still a valid policy
  await w.db.query('UPDATE commission_policies SET tiers = $1::jsonb, deduct_cn_costs = false', [JSON.stringify(REFERENCE_TIERS)]);

  // the five UAE orders of the specification (§7.3): purchase 285, sale 445, Gross Profit 160
  const spec = [['40', '65'], ['100', '140'], ['25', '45'], ['70', '110'], ['50', '85']];
  for (const [i, [, sell]] of spec.entries()) orders.push(await mkOrder(w, { name: `عميل الإمارات ${i + 1}`, items: [{ qty: 1, sell }], deposit: '10', country: 'AE' }));
  await buy(w, supplier, orders.map((o, i) => ({ itemId: o.itemIds[0], qty: 1, cost: spec[i][0] })));
  const pkgs: string[] = [];
  for (const o of orders) pkgs.push((await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }])).id);
  shipmentId = (await shipAndReceive(w, { origin: 'AE', packageIds: pkgs, originWh: w.wh.ae })).id;
  await expense(w, w.logistics, { key: 'intl_shipping', amount: '75', owner: 'shipment', shipmentId });
  await expense(w, w.logistics, { key: 'customs', amount: '10', owner: 'shipment', shipmentId });
  await expense(w, w.logistics, { key: 'packaging', amount: '5', owner: 'shipment', shipmentId });
  for (const [i, o] of orders.entries()) {
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pkgs[i], orderItemId: o.itemIds[0], qty: 1 }] });
    await recordOutcome(w.courier, d.id, { allDelivered: true });
  }
}, 120_000);

describe('policy lifecycle', () => {
  it('the seeded policy is a draft: never usable for a final statement', async () => {
    const p = (await listPolicies(w.accountant)).find((x) => x.id === seededPolicyId)!;
    expect(p.status).toBe('draft');
    expect(p.tiers).toEqual(REFERENCE_TIERS);
    expect(p.calcMethod).toBe('whole');
  });

  it('only the commission roles manage policies; approved policies cannot be edited, only versioned', async () => {
    await expect(savePolicy(w.sales, { name: 'x', effectiveFrom: '2026-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 })).rejects.toMatchObject({ status: 403 });
    await expect(savePolicy(w.accountant, { name: 'x', effectiveFrom: '2026-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: [{ above: 100, rate: 0.1 }], deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 })).rejects.toMatchObject({ code: 'INVALID_TIERS' });
    await expect(savePolicy(w.accountant, { name: 'x', effectiveFrom: '2026-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: [{ above: 0, rate: 1.4 }], deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 })).rejects.toMatchObject({ code: 'INVALID_TIERS' });
    await expect(approvePolicy(w.sales, seededPolicyId)).rejects.toMatchObject({ status: 403 });
  });

  it('segregation of duties: the author of a policy cannot approve it when management enables the rule', async () => {
    const mine = await savePolicy(w.accountant, { name: 'سياسة اختبار الفصل', effectiveFrom: '2030-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 });
    await setSetting(w.admin, 'finance.segregation_of_duties', true);
    await expect(approvePolicy(w.accountant, mine.id)).rejects.toMatchObject({ status: 403 });
    await setSetting(w.admin, 'finance.segregation_of_duties', false);
    await retirePolicy(w.admin, mine.id, 'سياسة اختبار فقط');
    expect((await one('SELECT status FROM commission_policies WHERE id = $1', [mine.id])).status).toBe('retired');
  });

  it('simulate() shows both methods side by side, with strictly-greater-than tier boundaries', () => {
    expect(simulate(500, REFERENCE_TIERS)).toMatchObject({ whole: { amount: '75.00' }, marginal: { amount: '75.00' } });
    expect(simulate('500.01', REFERENCE_TIERS)).toMatchObject({ whole: { amount: '90.00' }, marginal: { amount: '75.00' } });
    expect(simulate(1000, REFERENCE_TIERS)).toMatchObject({ whole: { amount: '210.00' }, marginal: { amount: '174.00' } });
  });
});

describe('spec §20 — UAE shipment with commissions: GP 160 → 70 → 46, margin 10.34%', () => {
  it('without any approved policy the statement is an ESTIMATE and cannot be approved', async () => {
    const pv = await previewRun(w.accountant, month);
    expect(pv.status).toBe('estimate');
    expect(pv.policyApproved).toBe(false);
    expect(pv.warnings.map((x) => x.code)).toContain('POLICY_NOT_APPROVED');

    const r = await generateRun(w.accountant, { month });
    runId = r.id;
    expect(r.status).toBe('estimate');
    const sales = r.employees.find((e) => e.employeeId === w.ids.sales)!;
    expect(sales).toMatchObject({ ordersCount: 5, salesGpUsd: '160.00', salesCommissionUsd: '24.00', effectiveRate: '0.150000' });
    await expect(approveRun(w.admin, runId)).rejects.toMatchObject({ code: 'POLICY_NOT_APPROVED' });
    await expect(markRunPaid(w.admin, runId)).rejects.toMatchObject({ code: 'NOT_APPROVED' });
  });

  it('the shipment shows the 24$ commission once (provisional): profit 70 → 46, margin 10.34%', async () => {
    const f = (await loadShipmentFinance(w.db, [shipmentId])).get(shipmentId)!;
    expect(f.profit.grossProfitUsd!.toString()).toBe('160');
    expect(f.profit.profitBeforeCommissionUsd!.toString()).toBe('70');
    expect(f.profit.commissionsUsd.toString()).toBe('24');
    expect(f.profit.profitAfterCommissionUsd!.toString()).toBe('46');
    expect(f.profit.marginAfterCommissionPct!.toFixed(2)).toBe('10.34');
    expect(f.profit.provisional).toBe(true);
    // the commission lines are attributed to the five order slices: they add up to the employee's commission exactly
    const sum = await one<{ s: string; n: number }>("SELECT SUM(amount_usd)::text AS s, count(*)::int AS n FROM commission_lines WHERE run_id = $1 AND kind = 'sales'", [runId]);
    expect(Number(sum.s)).toBe(24);
    expect(sum.n).toBe(5);
  });

  it('approving the policy does not silently turn an old estimate into a final statement', async () => {
    await approvePolicy(w.admin, seededPolicyId);
    await expect(approveRun(w.admin, runId)).rejects.toMatchObject({ code: 'REGENERATE_REQUIRED' });
    const r = await generateRun(w.accountant, { month });
    expect(r.id).toBe(runId); // the same statement is recalculated, not duplicated
    expect(r.regenerated).toBe(true);
    expect(r.status).toBe('calculated');
    expect(r.warnings.map((x) => x.code)).not.toContain('POLICY_NOT_APPROVED');
    expect((await one("SELECT count(*)::int AS n FROM commission_runs WHERE period_month = $1 AND status <> 'void'", [month])).n).toBe(1);
  });

  it('delivery commissions are separate from sales commission and never enter the shipment profit', async () => {
    const run = await getRun(w.accountant, runId);
    const courier = run.employees.find((e) => e.employee_id === w.ids.courier)!;
    expect(courier.delivery_commission_usd).toBe('5.00'); // 5 individual deliveries × the policy's 1$
    expect(courier.sales_commission_usd).toBe('0.00');
    expect(run.totals.totalUsd).toBe('29.00');
    const f = (await loadShipmentFinance(w.db, [shipmentId])).get(shipmentId)!;
    expect(f.profit.commissionsUsd.toString()).toBe('24');
  });

  it('only the commission approver approves; the run is then frozen and cannot be recalculated', async () => {
    await expect(approveRun(w.sales, runId)).rejects.toMatchObject({ status: 403 });
    const a = await approveRun(w.admin, runId);
    expect(a).toMatchObject({ status: 'approved', alreadyApplied: false });
    expect((await approveRun(w.admin, runId)).alreadyApplied).toBe(true);
    await expect(generateRun(w.accountant, { month })).rejects.toMatchObject({ code: 'RUN_FROZEN' });
    // frozen lines cannot be touched even by direct SQL
    await expect(w.db.query("UPDATE commission_lines SET amount_usd = 1 WHERE run_id = $1", [runId])).rejects.toThrow(/frozen/i);
    // the delivery commission decided at run time is now fixed on the deliveries themselves
    expect((await one("SELECT count(*)::int AS n FROM deliveries WHERE commission_usd IS NULL AND status = 'delivered'")).n).toBe(0);
  });

  it('payout: only approved totals are paid, once; paying twice changes nothing', async () => {
    const p1 = await markRunPaid(w.admin, runId);
    expect(p1).toMatchObject({ status: 'paid', paid: 2 });
    const p2 = await markRunPaid(w.admin, runId);
    expect(p2.alreadyApplied).toBe(true);
    await expect(voidRun(w.admin, runId, 'محاولة إلغاء')).rejects.toMatchObject({ code: 'RUN_PAID' });
  });

  it('staff see only their own commission: foreign statements are not found, lists are management-only', async () => {
    await expect(listRuns(w.sales)).rejects.toMatchObject({ status: 403 });
    const mine = await getRun(w.sales, runId);
    expect(mine.employees.map((e) => e.employee_id)).toEqual([w.ids.sales]);
    expect(mine.lines.every((l) => l.employee_id === w.ids.sales)).toBe(true);
    expect(mine.totals.totalUsd).toBe('24.00');
    expect(mine.actions).toMatchObject({ approve: false, pay: false, regenerate: false });
    await expect(getRun(w.sales2, runId)).rejects.toMatchObject({ status: 404 }); // sales2 has no row in this run
    const my = await myCommissions(w.courier);
    expect(my.runs.map((r) => r.total_usd)).toEqual(['5.00']);
    await expect(myCommissions(w.warehouse)).rejects.toMatchObject({ status: 403 });
  });
});

describe('adjustments after an approved statement (returns / price corrections)', () => {
  it('a later discount on a settled order becomes a signed adjustment in the next statement, attributed to the same shipment once', async () => {
    // pretend the paid statement belongs to an earlier month so that the current month can be calculated again
    await w.db.query("UPDATE commission_runs SET period_month = '2025-01' WHERE id = $1", [runId]);
    const adj = await proposeAdjustment(w.admin, orders[1].orderId, { kind: 'discount', amount: 20, reason: 'تخفيض بعد التسليم بسبب عيب بسيط' });
    expect(adj.status).toBe('approved');

    const r = await generateRun(w.accountant, { month });
    expect(r.id).not.toBe(runId);
    const e = r.employees.find((x) => x.employeeId === w.ids.sales)!;
    // order 2 lost 20$ of profit; it was commissioned at the effective rate 15% → −3.00
    expect(e).toMatchObject({ salesGpUsd: '0.00', salesCommissionUsd: '0.00', adjustmentsUsd: '-3.00', totalUsd: '-3.00' });
    const line = await one<any>("SELECT base_usd::text, amount_usd::text, shipment_id FROM commission_lines WHERE run_id = $1 AND kind = 'adjustment'", [r.id]);
    expect(Number(line.base_usd)).toBe(-20);
    expect(Number(line.amount_usd)).toBe(-3);
    expect(line.shipment_id).toBe(shipmentId);

    // the shipment now carries 24 − 3 = 21 once, on a gross profit of 140
    const f = (await loadShipmentFinance(w.db, [shipmentId])).get(shipmentId)!;
    expect(f.profit.grossProfitUsd!.toString()).toBe('140');
    expect(f.profit.commissionsUsd.toString()).toBe('21');
    expect(f.profit.profitBeforeCommissionUsd!.toString()).toBe('50');
    expect(f.profit.profitAfterCommissionUsd!.toString()).toBe('29');

    // unchanged data produces no further adjustment (idempotent regeneration)
    const again = await generateRun(w.accountant, { month });
    expect(again.employees.find((x) => x.employeeId === w.ids.sales)!.adjustmentsUsd).toBe('-3.00');
    expect((await one("SELECT count(*)::int AS n FROM commission_lines WHERE run_id = $1 AND kind = 'adjustment'", [r.id])).n).toBe(1);

    // a negative total is shown as such and is never "paid"; voiding an unfinished statement frees the month again
    await approveRun(w.admin, r.id);
    expect(await markRunPaid(w.admin, r.id)).toMatchObject({ paid: 0 });
  });
});
