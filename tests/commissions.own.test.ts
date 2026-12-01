import { beforeAll, describe, expect, it } from 'vitest';
import { approvePolicy, generateRun, savePolicy } from '@/server/finance/commissions';
import { REFERENCE_TIERS } from '@/server/finance/commission';
import { world, type World } from './helpers';
import { deliverFully, mkSupplier } from './flow-helpers';
import { clients, ok, type Client } from './api-helpers';

/**
 * A salesperson sees ONLY their own commission statement, and only once management has approved it:
 * never a colleague's lines, never the policy list, never another run — checked through the real HTTP layer.
 */
let w: World;
let c: Record<string, Client>;
let run1: string; // both salespeople have lines
let run2: string; // only `sales` has lines

beforeAll(async () => {
  w = await world();
  c = await clients(w, ['accountant', 'sales', 'sales2', 'purchasing']);
  const supplier = await mkSupplier(w);
  const mk = async (who: 'sales' | 'sales2', sell: string, month: string) => {
    const o = await deliverFully(w, { sell, cost: '100', supplierId: supplier, by: w[who] });
    await w.db.query('UPDATE orders SET delivered_at = $2 WHERE id = $1', [o.orderId, `${month}-12T09:00:00Z`]);
  };
  await mk('sales', '300', '2025-05'); // GP 200
  await mk('sales2', '400', '2025-05'); // GP 300
  await mk('sales', '350', '2025-06'); // GP 250
  const pol = await savePolicy(w.accountant, { name: 'سياسة الاختبار', effectiveFrom: '2020-01-01', calcMethod: 'whole', eligibility: 'delivered', tiers: REFERENCE_TIERS, deliveryIndividualUsd: 1, deliveryWholesaleMaxUsd: 6 });
  await approvePolicy(w.admin, pol.id);
  run1 = (await generateRun(w.accountant, { month: '2025-05' })).id;
  run2 = (await generateRun(w.accountant, { month: '2025-06' })).id;
}, 180_000);

describe('own commission statement', () => {
  it('a statement that management has not approved yet is invisible to the salesperson (404), and does not appear in their list', async () => {
    expect((await c.sales.get(`/commission-runs/${run1}`)).status).toBe(404);
    expect(ok(await c.sales.get('/me/commissions')).runs).toEqual([]);
  });

  it('after approval each salesperson opens their own statement only', async () => {
    ok(await c.accountant.post(`/commission-runs/${run1}/approve`));
    ok(await c.accountant.post(`/commission-runs/${run2}/approve`));

    const a = ok(await c.sales.get(`/commission-runs/${run1}`));
    expect(a.employees.map((e: any) => e.employee_id)).toEqual([w.ids.sales]);
    expect(a.lines.length).toBeGreaterThan(0);
    expect(a.lines.every((l: any) => l.employee_id === w.ids.sales)).toBe(true);
    expect(a.employees[0].sales_gp_usd).toBe('200.00');
    expect(a.employees[0].sales_commission_usd).toBe('30.00'); // 15% of 200
    expect(a.run.warnings).toEqual([]); // management-only notes are not shown
    expect(a.actions).toMatchObject({ regenerate: false, approve: false, pay: false, void: false });

    const b = ok(await c.sales2.get(`/commission-runs/${run1}`));
    expect(b.employees.map((e: any) => e.employee_id)).toEqual([w.ids.sales2]);
    expect(b.employees[0].sales_gp_usd).toBe('300.00');
    expect(b.employees[0].sales_commission_usd).toBe('45.00'); // 15% of 300

    const mine = ok(await c.sales.get('/me/commissions'));
    expect(mine.runs.map((r: any) => r.period_month).sort()).toEqual(['2025-05', '2025-06']);
  });

  it('a salesperson with no line in a statement gets "not found" — the statement is not even confirmed to exist', async () => {
    expect((await c.sales2.get(`/commission-runs/${run2}`)).status).toBe(404);
  });

  it('management-only routes stay closed to sales; roles without own-commission rights are refused outright', async () => {
    for (const path of ['/commission-runs', '/commission-policies', '/commission-runs/preview?month=2025-05']) {
      expect((await c.sales.get(path.split('?')[0], path.includes('?') ? { month: '2025-05' } : undefined)).status, path).toBe(403);
    }
    expect((await c.sales.post('/commission-runs', { month: '2025-05' })).status).toBe(403);
    expect((await c.sales.post(`/commission-runs/${run1}/approve`)).status).toBe(403);
    expect((await c.sales.post(`/commission-runs/${run1}/pay`, {})).status).toBe(403);
    expect((await c.purchasing.get(`/commission-runs/${run1}`)).status).toBe(403);
  });
});
