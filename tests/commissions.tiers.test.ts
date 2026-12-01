import { beforeAll, describe, expect, it } from 'vitest';
import { approvePolicy, generateRun, retirePolicy, savePolicy, getRun } from '@/server/finance/commissions';
import { REFERENCE_TIERS } from '@/server/finance/commission';
import { world, type World } from './helpers';
import { deliverFully, mkOrder, mkSupplier, buy } from './flow-helpers';

/**
 * Spec §20: commission boundaries 500 / 700 / 1000 in BOTH calculation methods, driven through the real service
 * (orders → delivery → monthly statement), with "estimate" shown whenever the policy is not approved.
 * Each employee has one order per month; the delivery date is moved into the target month so one database can cover six cases.
 */
let w: World;
let whole: string;
let marginal: string;

const GP: Record<string, [string, string]> = {
  '2025-01': ['500.00', '500.01'],
  '2025-02': ['700.00', '700.01'],
  '2025-03': ['1000.00', '1000.01'],
};
const WHOLE: Record<string, [string, string]> = { '2025-01': ['75.00', '90.00'], '2025-02': ['126.00', '147.00'], '2025-03': ['210.00', '240.00'] };
const MARGINAL: Record<string, [string, string]> = { '2025-01': ['75.00', '75.00'], '2025-02': ['111.00', '111.00'], '2025-03': ['174.00', '174.00'] };

const policy = (name: string, calcMethod: 'whole' | 'marginal') =>
  savePolicy(w.accountant, { name, effectiveFrom: '2020-01-01', calcMethod, eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 }).then((r) => r.id);

async function emp(month: string, who: 'sales' | 'sales2', policyId?: string) {
  const r = await generateRun(w.accountant, { month, policyId });
  return { run: r, e: r.employees.find((x) => x.employeeId === w.ids[who])! };
}

beforeAll(async () => {
  w = await world();
  const supplier = await mkSupplier(w);
  for (const [month, [a, b]] of Object.entries(GP)) {
    for (const [who, gp] of [['sales', a], ['sales2', b]] as const) {
      const sell = (Number(gp) + 100).toFixed(2); // purchase cost 100 → Gross Profit exactly `gp`
      const o = await deliverFully(w, { sell, cost: '100', supplierId: supplier, by: w[who] });
      await w.db.query('UPDATE orders SET delivered_at = $2 WHERE id = $1', [o.orderId, `${month}-15T09:00:00Z`]);
    }
  }
  whole = await policy('طريقة كامل الربح', 'whole');
  marginal = await policy('شرائح تصاعدية', 'marginal');
}, 180_000);

describe('tier boundaries are "more than", in both methods', () => {
  it('with unapproved (draft) policies every statement is an estimate — both methods can be compared before management decides', async () => {
    for (const [month, [a, b]] of Object.entries(GP)) {
      const w1 = await emp(month, 'sales', whole);
      const w2 = await emp(month, 'sales2', whole);
      expect(w1.run.status).toBe('estimate');
      expect(w1.run.policyApproved).toBe(false);
      expect(w1.e.salesGpUsd).toBe(a);
      expect(w2.e.salesGpUsd).toBe(b);
      expect([w1.e.salesCommissionUsd, w2.e.salesCommissionUsd], `whole ${month}`).toEqual(WHOLE[month]);

      const m1 = await emp(month, 'sales', marginal);
      const m2 = await emp(month, 'sales2', marginal);
      expect(m1.run.status).toBe('estimate');
      expect([m1.e.salesCommissionUsd, m2.e.salesCommissionUsd], `marginal ${month}`).toEqual(MARGINAL[month]);
    }
  });

  it('exactly at the boundary the lower rate still applies (500 → 15%, 700 → 18%, 1000 → 21%); one cent above moves to the next rate', async () => {
    const rate = async (month: string, who: 'sales' | 'sales2') => (await emp(month, who, whole)).e.effectiveRate;
    expect(await rate('2025-01', 'sales')).toBe('0.150000');
    expect(await rate('2025-01', 'sales2')).toBe('0.180000');
    expect(await rate('2025-02', 'sales')).toBe('0.180000');
    expect(await rate('2025-02', 'sales2')).toBe('0.210000');
    expect(await rate('2025-03', 'sales')).toBe('0.210000');
    expect(await rate('2025-03', 'sales2')).toBe('0.240000');
  });

  it('the whole-profit policy once approved yields final-able statements ("calculated"); the line attribution adds up exactly', async () => {
    await approvePolicy(w.admin, whole);
    for (const [month] of Object.entries(GP)) {
      const r = await generateRun(w.accountant, { month }); // picks the approved policy in force
      expect(r.status).toBe('calculated');
      expect(r.policy.calcMethod).toBe('whole');
      const d = await getRun(w.admin, r.id);
      for (const e of d.employees) {
        const lines = d.lines.filter((l) => l.employee_id === e.employee_id && l.kind === 'sales');
        const total = lines.reduce((s, l) => s + Number(l.amount_usd), 0);
        expect(total.toFixed(2)).toBe(e.sales_commission_usd);
      }
      expect(r.employees.map((e) => e.salesCommissionUsd)).toEqual(WHOLE[month]);
    }
  });

  it('switching management\'s decision to the progressive method: retire the old policy, approve the new one, recalculate', async () => {
    await retirePolicy(w.admin, whole, 'الإدارة اعتمدت الشرائح التصاعدية');
    await approvePolicy(w.admin, marginal);
    for (const [month] of Object.entries(GP)) {
      const r = await generateRun(w.accountant, { month });
      expect(r.status).toBe('calculated');
      expect(r.policy.calcMethod).toBe('marginal');
      expect(r.employees.map((e) => e.salesCommissionUsd), `marginal ${month}`).toEqual(MARGINAL[month]);
    }
    // a retired policy can no longer be chosen for new statements
    await expect(generateRun(w.accountant, { month: '2025-01', policyId: whole })).rejects.toMatchObject({ code: 'POLICY_RETIRED' });
  });
});

describe('profit is never invented', () => {
  it('an order whose purchase cost is unknown is deferred with a warning — it is not counted as zero cost', async () => {
    const supplier = await mkSupplier(w, 'مورد ثانٍ');
    void supplier;
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '999' }] });
    // synthetic state: delivered but no purchase has been recorded for it
    await w.db.query('UPDATE orders SET delivered_at = $2 WHERE id = $1', [o.orderId, '2025-02-20T09:00:00Z']);
    const r = await generateRun(w.accountant, { month: '2025-02' });
    expect(r.warnings.map((x) => x.code)).toContain('COST_UNKNOWN');
    // the 999$ sale did not inflate the employee's profit
    expect(r.employees.find((e) => e.employeeId === w.ids.sales)!.salesGpUsd).toBe('700.00');
    // once the cost becomes known the order is picked up by the next statement (no loss)
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '900' }]);
    const again = await generateRun(w.accountant, { month: '2025-02' });
    expect(again.employees.find((e) => e.employeeId === w.ids.sales)!.salesGpUsd).toBe('799.00');
    expect(again.warnings.map((x) => x.code)).not.toContain('COST_UNKNOWN');
  });

  it('months in the future cannot be calculated', async () => {
    await expect(generateRun(w.accountant, { month: '2099-01' })).rejects.toMatchObject({ code: 'MONTH_IN_FUTURE' });
    await expect(generateRun(w.accountant, { month: '2025-13' })).rejects.toMatchObject({ code: 'INVALID_MONTH' });
  });
});

describe('policy window', () => {
  it('an order delivered earlier in the month but before the policy takes effect stays out — and the statement says so', async () => {
    const supplier = await mkSupplier(w, 'مورد نافذة السياسة');
    const early = await deliverFully(w, { sell: '300', cost: '100', supplierId: supplier, by: w.sales });
    const late = await deliverFully(w, { sell: '400', cost: '100', supplierId: supplier, by: w.sales });
    await w.db.query('UPDATE orders SET delivered_at = $2 WHERE id = $1', [early.orderId, '2025-04-05T09:00:00Z']);
    await w.db.query('UPDATE orders SET delivered_at = $2 WHERE id = $1', [late.orderId, '2025-04-20T09:00:00Z']);
    const mid = await savePolicy(w.accountant, {
      name: 'سياسة تبدأ في منتصف الشهر', effectiveFrom: '2025-04-10', calcMethod: 'whole', eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6,
    }).then((r) => r.id);
    const r = await generateRun(w.accountant, { month: '2025-04', policyId: mid });
    expect(r.employees.find((x) => x.employeeId === w.ids.sales)!.salesGpUsd).toBe('300.00'); // only the 20 April order (400 − 100)
    const warn = r.warnings.find((x) => x.code === 'BEFORE_POLICY_START');
    expect(warn?.message).toContain('2025-04-10');
    expect(warn?.message).toMatch(/: 1\./);
    // a policy that already covered the whole month has nothing to warn about
    const full = await savePolicy(w.accountant, {
      name: 'سياسة تغطي الشهر كله', effectiveFrom: '2025-04-01', calcMethod: 'whole', eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6,
    }).then((x) => x.id);
    const r2 = await generateRun(w.accountant, { month: '2025-04', policyId: full });
    expect(r2.warnings.map((x) => x.code)).not.toContain('BEFORE_POLICY_START');
    expect(r2.employees.find((x) => x.employeeId === w.ids.sales)!.salesGpUsd).toBe('500.00'); // 200 + 300
  });
});
