import { purchaseTooLow } from '@/lib/commission-basis';
import { D, ZERO, round, type Dec } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Queryable } from '../db';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { isUuid, nextRef } from '../common';
import { getSetting } from '../settings';
import { attributeCommission, computeCommission, validateTiers, type CommissionMethod, type Tier } from './commission';
import { loadCommissionCosts, loadOrderFinance, loadOrderSlices, UNASSIGNED, type CommissionCosts, type OrderFinance } from './loaders';
import type { Slice } from './engine';
import { activeCommissionPolicy, type PolicyRow } from './policy';

/**
 * Team commissions (spec §9).
 *  - Sales commission is charged on the employee's MONTHLY qualified Gross Profit, never on net profit. The purchase side of that
 *    profit is the price the employee entered from the supplier's website (falling back to the actual cost when none was entered).
 *  - Orders shipped from the UAE warehouse are charged on that profit as it is (their cost is per carton, never per order). For orders
 *    shipped from the China warehouse the order's own shipping, customs and delivery expenses are deducted first (policy: deduct_cn_costs).
 *  - The tier method (whole vs marginal) and the eligibility rule come from an editable policy. A policy must be approved by
 *    management before a run can be finalised; until then every figure is labelled "estimate".
 *  - Each commission line is attributed to exactly one (order item, shipment) slice, so a shipment shows its share ONCE and
 *    the company total is the sum of the run — they are never added together.
 */

export const POLICY_STATUS_AR = { draft: 'مسودة', approved: 'معتمدة', retired: 'متقاعدة' } as const;
export const RUN_STATUS_AR = {
  estimate: 'تقديري — السياسة غير معتمدة',
  calculated: 'محتسب بانتظار الاعتماد',
  approved: 'معتمد',
  paid: 'مدفوع',
  void: 'ملغى',
} as const;
export const ELIGIBILITY_AR = { delivered: 'عند التسليم', collected: 'عند التحصيل الكامل', accountant_approved: 'عند اعتماد المحاسب' } as const;
export const METHOD_AR = { whole: 'نسبة الشريحة على كامل الربح', marginal: 'شرائح تصاعدية هامشية' } as const;

type Eligibility = keyof typeof ELIGIBILITY_AR;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

// ───────────────────────────────────────── policies ─────────────────────────────────────────
export interface PolicyInput {
  id?: string;
  name: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  calcMethod: CommissionMethod;
  eligibility: Eligibility;
  tiers: Tier[];
  deliveryIndividualUsd: string | number;
  deliveryWholesaleMaxUsd: string | number;
  /** deduct shipping, customs and delivery from the profit of China-warehouse orders (default: yes) */
  deductCnCosts?: boolean;
  notes?: string | null;
}

const policyView = (p: any) => ({
  id: p.id as string,
  name: p.name as string,
  version: p.version as number,
  effectiveFrom: p.effective_from as string,
  effectiveTo: (p.effective_to ?? null) as string | null,
  calcMethod: p.calc_method as CommissionMethod,
  calcMethodLabel: METHOD_AR[p.calc_method as CommissionMethod],
  eligibility: p.eligibility as Eligibility,
  eligibilityLabel: ELIGIBILITY_AR[p.eligibility as Eligibility],
  tiers: p.tiers as Tier[],
  deliveryIndividualUsd: String(p.delivery_individual_usd),
  deliveryWholesaleMaxUsd: String(p.delivery_wholesale_max_usd),
  deductCnCosts: !!p.deduct_cn_costs,
  status: p.status as keyof typeof POLICY_STATUS_AR,
  statusLabel: POLICY_STATUS_AR[p.status as keyof typeof POLICY_STATUS_AR],
  approvedAt: p.approved_at ?? null,
  approvedByName: p.approved_by_name ?? null,
  notes: p.notes ?? null,
  createdAt: p.created_at,
});

const POLICY_SELECT = `SELECT p.id, p.name, p.version, p.effective_from::text, p.effective_to::text, p.calc_method, p.eligibility, p.tiers,
        p.delivery_individual_usd::text, p.delivery_wholesale_max_usd::text, p.deduct_cn_costs, p.status, p.approved_at, p.notes, p.created_at, p.created_by, u.full_name AS approved_by_name
   FROM commission_policies p LEFT JOIN users u ON u.id = p.approved_by`;

function validatePolicy(input: PolicyInput) {
  const name = input.name?.trim();
  if (!name) throw badRequest('NAME_REQUIRED', 'اسم السياسة مطلوب');
  if (!DATE_RE.test(input.effectiveFrom ?? '')) throw badRequest('INVALID_DATE', 'تاريخ سريان السياسة غير صالح');
  if (input.effectiveTo && (!DATE_RE.test(input.effectiveTo) || input.effectiveTo < input.effectiveFrom)) throw badRequest('INVALID_DATE', 'تاريخ انتهاء السياسة يجب أن يلي تاريخ البدء');
  if (!['whole', 'marginal'].includes(input.calcMethod)) throw badRequest('INVALID_METHOD', 'طريقة الاحتساب غير صالحة');
  if (!(input.eligibility in ELIGIBILITY_AR)) throw badRequest('INVALID_ELIGIBILITY', 'شرط الاستحقاق غير صالح');
  const tiers = (input.tiers ?? []).map((t) => ({ above: Number(t.above), rate: Number(t.rate) }));
  if (tiers.some((t) => !Number.isFinite(t.above) || !Number.isFinite(t.rate))) throw badRequest('INVALID_TIERS', 'قيم الشرائح غير صالحة');
  const terr = validateTiers(tiers);
  if (terr) throw badRequest('INVALID_TIERS', terr);
  const di = D(input.deliveryIndividualUsd);
  const dw = D(input.deliveryWholesaleMaxUsd);
  if (di.isNaN() || di.isNeg() || dw.isNaN() || dw.isNeg()) throw badRequest('INVALID_AMOUNT', 'مبالغ عمولة التوصيل غير صالحة');
  return { name, tiers: tiers.sort((a, b) => a.above - b.above), di, dw };
}

export async function savePolicy(ctx: Ctx, input: PolicyInput) {
  assertCan(ctx, 'commissions.manage');
  const v = validatePolicy(input);
  return inTx(ctx, async (tx, c) => {
    if (input.id) {
      if (!isUuid(input.id)) throw notFound('السياسة');
      const cur = (await tx.query<{ status: string }>('SELECT status FROM commission_policies WHERE id = $1 FOR UPDATE', [input.id])).rows[0];
      if (!cur) throw notFound('السياسة');
      if (cur.status !== 'draft') throw conflict('POLICY_LOCKED', 'لا يمكن تعديل سياسة معتمدة. أنشئ منها نسخة جديدة وعدّلها.');
      await tx.query(
        `UPDATE commission_policies SET name = $2, effective_from = $3::date, effective_to = $4::date, calc_method = $5, eligibility = $6, tiers = $7::jsonb,
                delivery_individual_usd = $8, delivery_wholesale_max_usd = $9, notes = $10, deduct_cn_costs = COALESCE($11, deduct_cn_costs), updated_at = now() WHERE id = $1`,
        [input.id, v.name, input.effectiveFrom, input.effectiveTo || null, input.calcMethod, input.eligibility, JSON.stringify(v.tiers), v.di.toString(), v.dw.toString(), input.notes?.trim() || null, input.deductCnCosts ?? null],
      );
      return { id: input.id };
    }
    const version = (await tx.query<{ v: number }>('SELECT COALESCE(MAX(version), 0)::int + 1 AS v FROM commission_policies WHERE name = $1', [v.name])).rows[0].v;
    const r = await tx.query<{ id: string }>(
      `INSERT INTO commission_policies(name, version, effective_from, effective_to, calc_method, eligibility, tiers, delivery_individual_usd, delivery_wholesale_max_usd, notes, created_by, deduct_cn_costs)
       VALUES ($1,$2,$3::date,$4::date,$5,$6,$7::jsonb,$8,$9,$10,$11,$12) RETURNING id`,
      [v.name, version, input.effectiveFrom, input.effectiveTo || null, input.calcMethod, input.eligibility, JSON.stringify(v.tiers), v.di.toString(), v.dw.toString(), input.notes?.trim() || null, c.actor!.id, input.deductCnCosts ?? true],
    );
    return { id: r.rows[0].id };
  });
}

/** An approved policy is never edited: changing it means a new draft version that management approves afterwards. */
export async function newPolicyVersion(ctx: Ctx, id: string) {
  assertCan(ctx, 'commissions.manage');
  if (!isUuid(id)) throw notFound('السياسة');
  return inTx(ctx, async (tx, c) => {
    const p = (await tx.query<any>(`${POLICY_SELECT} WHERE p.id = $1`, [id])).rows[0];
    if (!p) throw notFound('السياسة');
    const version = (await tx.query<{ v: number }>('SELECT COALESCE(MAX(version), 0)::int + 1 AS v FROM commission_policies WHERE name = $1', [p.name])).rows[0].v;
    const today = c.now().toISOString().slice(0, 10);
    const r = await tx.query<{ id: string }>(
      `INSERT INTO commission_policies(name, version, effective_from, calc_method, eligibility, tiers, delivery_individual_usd, delivery_wholesale_max_usd, notes, created_by, deduct_cn_costs)
       VALUES ($1,$2,$3::date,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) RETURNING id`,
      [p.name, version, today, p.calc_method, p.eligibility, JSON.stringify(p.tiers), p.delivery_individual_usd, p.delivery_wholesale_max_usd, p.notes, c.actor!.id, p.deduct_cn_costs],
    );
    return { id: r.rows[0].id, version };
  });
}

export async function approvePolicy(ctx: Ctx, id: string) {
  assertCan(ctx, 'commissions.approve');
  if (!isUuid(id)) throw notFound('السياسة');
  return inTx(ctx, async (tx, c) => {
    const p = (await tx.query<any>('SELECT id, name, version, effective_from::text, effective_to::text, status, created_by FROM commission_policies WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw notFound('السياسة');
    if (p.status === 'approved') return { id, alreadyApplied: true };
    if (p.status !== 'draft') throw conflict('INVALID_STATE', 'يمكن اعتماد المسودات فقط');
    if (p.created_by === c.actor!.id && (await getSetting<boolean>(tx, 'finance.segregation_of_duties'))) {
      throw forbidden('لا يمكنك اعتماد سياسة أنشأتها بنفسك (الفصل بين الصلاحيات مفعّل)');
    }
    const overlaps = (
      await tx.query<any>(
        `SELECT id, name, version, effective_from::text FROM commission_policies
          WHERE status = 'approved' AND id <> $1 AND effective_from <= COALESCE($3::date, 'infinity'::date) AND COALESCE(effective_to, 'infinity'::date) >= $2::date`,
        [id, p.effective_from, p.effective_to],
      )
    ).rows;
    const blocker = overlaps.find((o) => o.effective_from >= p.effective_from);
    if (blocker) throw conflict('POLICY_OVERLAP', `تتعارض مع السياسة المعتمدة «${blocker.name}» (إصدار ${blocker.version}) التي تبدأ في ${blocker.effective_from}`);
    for (const o of overlaps) {
      // the older approved policy simply ends the day before the new one starts (rates are untouched)
      await tx.query("UPDATE commission_policies SET effective_to = ($2::date - 1), updated_at = now() WHERE id = $1", [o.id, p.effective_from]);
      await audit(c, { action: 'commission_policy.end_previous', entityType: 'commission_policies', entityId: o.id, after: { effectiveTo: 'day before ' + p.effective_from } });
    }
    await tx.query("UPDATE commission_policies SET status = 'approved', approved_by = $2, approved_at = $3, updated_at = now() WHERE id = $1", [id, c.actor!.id, c.now()]);
    await audit(c, { action: 'commission_policy.approve', entityType: 'commission_policies', entityId: id, after: { name: p.name, version: p.version, effectiveFrom: p.effective_from } });
    return { id, alreadyApplied: false };
  });
}

export async function retirePolicy(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'commissions.approve');
  if (!reason?.trim() || reason.trim().length < 5) throw badRequest('REASON_REQUIRED', 'سبب الإيقاف مطلوب');
  if (!isUuid(id)) throw notFound('السياسة');
  return inTx(ctx, async (tx, c) => {
    const p = (await tx.query<{ status: string }>('SELECT status FROM commission_policies WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!p) throw notFound('السياسة');
    if (p.status === 'retired') return { id, alreadyApplied: true };
    await tx.query("UPDATE commission_policies SET status = 'retired', updated_at = now() WHERE id = $1", [id]);
    await audit(c, { action: 'commission_policy.retire', entityType: 'commission_policies', entityId: id, reason: reason.trim() });
    return { id, alreadyApplied: false };
  });
}

export async function listPolicies(ctx: Ctx) {
  assertCan(ctx, ['commissions.manage', 'commissions.approve', 'commissions.view_all']);
  const rows = (await reader(ctx).query<any>(`${POLICY_SELECT} ORDER BY p.effective_from DESC, p.version DESC, p.created_at DESC`)).rows;
  return rows.map(policyView);
}

export async function getPolicy(ctx: Ctx, id: string) {
  assertCan(ctx, ['commissions.manage', 'commissions.approve', 'commissions.view_all']);
  if (!isUuid(id)) throw notFound('السياسة');
  const p = (await reader(ctx).query<any>(`${POLICY_SELECT} WHERE p.id = $1`, [id])).rows[0];
  if (!p) throw notFound('السياسة');
  return policyView(p);
}

/** The one commission rate as the settings screen shows it: what applies this month, and a change already scheduled for a later one. */
export async function getCommissionRate(ctx: Ctx) {
  assertCan(ctx, ['commissions.manage', 'commissions.approve', 'commissions.view_all']);
  const q = reader(ctx);
  const month = await monthOf(ctx.now(), await getSetting<string>(q, 'locale.default_timezone'), q);
  const cur = await activeCommissionPolicy(q, lastDayOf(month));
  const next = (await q.query<any>(`${POLICY_SELECT} WHERE p.status = 'approved' AND p.effective_from > $1::date ORDER BY p.effective_from LIMIT 1`, [lastDayOf(month)])).rows[0];
  const frozen = (await q.query("SELECT 1 FROM commission_runs WHERE period_month >= $1 AND status IN ('approved','paid') LIMIT 1", [month])).rowCount > 0;
  const view = (p: { tiers: Tier[]; deduct_cn_costs: boolean; effective_from: string }) => ({
    // null = the policy in force has several rates (edited from the policies screen)
    rate: flatRate(p),
    tiers: p.tiers,
    deductCnCosts: p.deduct_cn_costs,
    effectiveFrom: p.effective_from,
  });
  return { month, current: cur ? { ...view(cur.policy), approved: cur.approved } : null, scheduled: next ? view(next) : null, currentMonthFrozen: frozen };
}

/**
 * Sets one rate for every profit level, from the first day of a month (statements are monthly: a rate never changes in the middle of one).
 * It goes through the ordinary policy versions, so statements already approved keep the policy they were computed with.
 */
export async function setCommissionRate(ctx: Ctx, input: { rate: number; deductCnCosts?: boolean; from?: 'this_month' | 'next_month' }) {
  assertCan(ctx, 'commissions.manage');
  assertCan(ctx, 'commissions.approve');
  if (!Number.isFinite(input.rate) || input.rate < 0 || input.rate > 1) throw badRequest('INVALID_RATE', 'النسبة يجب أن تكون بين 0 و100');
  return inTx(ctx, async (tx, c) => {
    const month = await monthOf(c.now(), await getSetting<string>(tx, 'locale.default_timezone'), tx);
    const from = input.from === 'next_month' ? nextMonthStart(month) : `${month}-01`;
    if ((await tx.query("SELECT 1 FROM commission_runs WHERE period_month >= $1 AND status IN ('approved','paid') LIMIT 1", [from.slice(0, 7)])).rowCount) {
      throw conflict('RUN_FROZEN', 'كشف هذا الشهر معتمد. طبّق النسبة الجديدة من بداية الشهر القادم.');
    }
    const base = (await activeCommissionPolicy(tx, lastDayOf(from.slice(0, 7))))?.policy;
    // approved policies that would start on or after this one are replaced by it
    for (const o of (await tx.query<{ id: string }>("SELECT id FROM commission_policies WHERE status = 'approved' AND effective_from >= $1::date FOR UPDATE", [from])).rows) {
      await retirePolicy(c, o.id, 'استُبدلت بتعديل نسبة العمولة من الإعدادات');
    }
    const p = await savePolicy(c, {
      name: base?.name ?? 'سياسة العمولة',
      effectiveFrom: from,
      calcMethod: 'whole',
      eligibility: base?.eligibility ?? 'delivered',
      tiers: [{ above: 0, rate: input.rate }],
      deliveryIndividualUsd: base?.delivery_individual_usd ?? 1,
      deliveryWholesaleMaxUsd: base?.delivery_wholesale_max_usd ?? 6,
      deductCnCosts: input.deductCnCosts ?? base?.deduct_cn_costs ?? true,
      notes: 'نسبة موحّدة محدَّدة من شاشة الإعدادات',
    });
    await approvePolicy(c, p.id);
    // statements prepared with the old rate must be computed again before anyone can approve them
    const stale = (await tx.query<{ id: string }>("UPDATE commission_runs SET status = 'estimate', updated_at = now() WHERE status = 'calculated' AND period_month >= $1 RETURNING id", [from.slice(0, 7)])).rows;
    if (stale.length) await tx.query("UPDATE commission_run_employees SET status = 'estimate' WHERE run_id = ANY($1::uuid[])", [stale.map((r) => r.id)]);
    return { id: p.id, rate: input.rate, effectiveFrom: from };
  });
}

/** Side-by-side result of both methods for a monthly profit figure, so management can compare before approving a policy. */
export function simulate(gp: string | number, tiers: Tier[]) {
  const err = validateTiers(tiers);
  if (err) throw badRequest('INVALID_TIERS', err);
  const whole = computeCommission(gp, tiers, 'whole');
  const marginal = computeCommission(gp, tiers, 'marginal');
  return {
    gp: D(gp).toFixed(2),
    whole: { amount: whole.amount.toFixed(2), rate: whole.rate.toString() },
    marginal: { amount: marginal.amount.toFixed(2), rate: marginal.rate.toFixed(6) },
  };
}

// ───────────────────────────────────────── run computation ─────────────────────────────────────────
export interface RunLine {
  employeeId: string;
  kind: 'sales' | 'delivery' | 'adjustment';
  orderId: string | null;
  orderItemId: string | null;
  shipmentId: string | null;
  deliveryId: string | null;
  baseUsd: Dec;
  amountUsd: Dec;
  note: string | null;
  eventAt: Date | null;
}
export interface RunEmployee {
  employeeId: string;
  name: string;
  ordersCount: number;
  deliveriesCount: number;
  salesGpUsd: Dec;
  salesCommissionUsd: Dec;
  effectiveRate: Dec | null;
  deliveryCommissionUsd: Dec;
  adjustmentsUsd: Dec;
  totalUsd: Dec;
}
export interface RunWarning {
  code: string;
  message: string;
  ref?: string;
}
export interface RunData {
  month: string;
  policy: ReturnType<typeof policyView>;
  policyApproved: boolean;
  employees: RunEmployee[];
  lines: RunLine[];
  warnings: RunWarning[];
}

const EVENT_SQL: Record<Eligibility, string> = {
  delivered: 'o.delivered_at',
  collected: "GREATEST(o.delivered_at, (SELECT MAX(p.approved_at) FROM payments p WHERE p.order_id = o.id AND p.status = 'approved' AND p.entry_kind = 'payment'))",
  accountant_approved: 'GREATEST(o.delivered_at, o.accounting_approved_at)',
};
const ELIGIBLE_SQL: Record<Eligibility, string> = {
  delivered: 'TRUE',
  collected: "o.payment_status IN ('paid','overpaid')",
  accountant_approved: 'o.accounting_approved_at IS NOT NULL',
};

const monthOf = (d: Date, tz: string, q: Queryable) =>
  q.query<{ m: string }>("SELECT to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM') AS m", [d, tz]).then((r) => r.rows[0].m);

function nextMonthStart(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}
const lastDayOf = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

interface BaseLine {
  itemId: string | null;
  shipmentId: string | null;
  gp: Dec;
}

/** The one rate a policy applies to every profit level; null when it has several (they are reached by the month's total, not by one order). */
export const flatRate = (p: Pick<PolicyRow, 'tiers'>): number | null => (new Set(p.tiers.map((t) => t.rate)).size === 1 ? p.tiers[0].rate : null);

/** The rate shown while an order is being entered, so whoever enters it sees the commission it brings. */
export async function commissionRateNow(ctx: Ctx) {
  assertCan(ctx, 'commissions.view_own');
  const cur = await policyOfMonthOf(reader(ctx), ctx.now());
  return { rate: cur ? flatRate(cur.policy) : null, deductCnCosts: !!cur?.policy.deduct_cn_costs };
}

/** The policy whose statement an order delivered at `at` falls into (statements are monthly). */
export async function policyOfMonthOf(q: Queryable, at: Date) {
  return activeCommissionPolicy(q, lastDayOf(await monthOf(at, await getSetting<string>(q, 'locale.default_timezone'), q)));
}

/** The profit an order brings to its employee: sale − website price, minus the order's own costs when they are given. */
export const commissionBase = (f: OrderFinance, costs?: CommissionCosts): Dec | null => (f.money.commissionGpUsd === null ? null : f.money.commissionGpUsd.minus(costs?.totalUsd ?? ZERO));

/**
 * The lines of an order's commission basis as they stand now: one per (item, shipment) slice, plus one per (order, shipment) for what does
 * not belong to an item — deducted costs, and a residual when the slices do not add up to the order.
 */
function baseLinesOf(f: OrderFinance, slices: Slice[], costs?: CommissionCosts): BaseLine[] {
  const out: BaseLine[] = [];
  let sum = ZERO;
  for (const s of slices) {
    if (s.commissionGpUsd === null) continue;
    out.push({ itemId: s.itemId, shipmentId: s.key === UNASSIGNED ? null : s.key, gp: s.commissionGpUsd });
    sum = sum.plus(s.commissionGpUsd);
  }
  const gp = f.money.commissionGpUsd ?? ZERO;
  const whole = new Map<string, Dec>([[UNASSIGNED, gp.minus(sum)]]);
  for (const [k, v] of costs?.byShipment ?? []) whole.set(k, (whole.get(k) ?? ZERO).minus(v));
  for (const [k, v] of whole) if (!v.isZero()) out.push({ itemId: null, shipmentId: k === UNASSIGNED ? null : k, gp: v });
  return out;
}

const m2 = (v: string | null | undefined) => (v === null || v === undefined ? v : D(v).toFixed(2));
const fixMoney = <T extends Record<string, any>>(row: T, keys: string[]): T => {
  const o: Record<string, any> = { ...row };
  for (const k of keys) if (k in o) o[k] = m2(o[k]);
  return o as T;
};

const blankEmployee = (employeeId: string): RunEmployee => ({
  employeeId, name: '', ordersCount: 0, deliveriesCount: 0, salesGpUsd: ZERO, salesCommissionUsd: ZERO, effectiveRate: null, deliveryCommissionUsd: ZERO, adjustmentsUsd: ZERO, totalUsd: ZERO,
});

/**
 * Pure data function: builds a month's commission statement without writing anything.
 * Orders/deliveries not yet claimed by another (non-void) run and whose qualifying event falls inside the policy window up to the end of the
 * month are included — so an order that could not be counted earlier (e.g. cost still unknown) is picked up by a later run instead of being lost.
 */
export async function computeRunData(
  q: Queryable,
  month: string,
  pol: { policy: PolicyRow; approved: boolean },
  opts: { onlyEmployee?: string | null; excludeRunId?: string | null } = {},
): Promise<RunData> {
  const policy = pol.policy;
  const tiers = policy.tiers as Tier[];
  const tz = await getSetting<string>(q, 'locale.default_timezone');
  const win = (
    await q.query<{ lo: Date; hi: Date }>(
      `SELECT ($1::date)::timestamp AT TIME ZONE $3 AS lo,
              LEAST(($2::date)::timestamp AT TIME ZONE $3, CASE WHEN $4::date IS NULL THEN 'infinity'::timestamptz ELSE (($4::date + 1)::timestamp AT TIME ZONE $3) END) AS hi`,
      [policy.effective_from, nextMonthStart(month), tz, policy.effective_to],
    )
  ).rows[0];
  const only = opts.onlyEmployee ?? null;
  const excl = opts.excludeRunId ?? null;
  const warnings: RunWarning[] = [];
  const lines: RunLine[] = [];
  const emps = new Map<string, RunEmployee>();
  const emp = (id: string) => {
    let e = emps.get(id);
    if (!e) emps.set(id, (e = blankEmployee(id)));
    return e;
  };

  // 1 ─ qualified orders (sales commission)
  const evt = EVENT_SQL[policy.eligibility];
  const orders = (
    await q.query<{ id: string; ref: string; sales_id: string; event_at: Date }>(
      `SELECT o.id, o.ref, o.sales_id, ${evt} AS event_at FROM orders o
        WHERE o.is_draft = false AND o.cancelled_at IS NULL AND o.sales_id IS NOT NULL AND o.delivered_at IS NOT NULL AND ${ELIGIBLE_SQL[policy.eligibility]}
          AND ${evt} >= $1 AND ${evt} < $2 AND ($3::uuid IS NULL OR o.sales_id = $3)
          AND NOT EXISTS (SELECT 1 FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id
                           WHERE cl.order_id = o.id AND cl.kind = 'sales' AND r.status <> 'void' AND ($4::uuid IS NULL OR r.id <> $4))
        ORDER BY ${evt}, o.ref`,
      [win.lo, win.hi, only, excl],
    )
  ).rows;
  // Orders whose qualifying event fell earlier in the same month but BEFORE this policy took effect are outside its window by design.
  // They are not silently dropped from the explanation: the statement says how many there are so management can pick a policy that covers them.
  {
    const early = (
      await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM orders o
          WHERE o.is_draft = false AND o.cancelled_at IS NULL AND o.sales_id IS NOT NULL AND o.delivered_at IS NOT NULL AND ${ELIGIBLE_SQL[policy.eligibility]}
            AND ${evt} >= (($4::text || '-01')::date)::timestamp AT TIME ZONE $5::text AND ${evt} < $1
            AND ($2::uuid IS NULL OR o.sales_id = $2)
            AND NOT EXISTS (SELECT 1 FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id
                             WHERE cl.order_id = o.id AND cl.kind = 'sales' AND r.status <> 'void' AND ($3::uuid IS NULL OR r.id <> $3))`,
        [win.lo, only, excl, month, tz],
      )
    ).rows[0].n;
    if (early > 0) {
      warnings.push({
        code: 'BEFORE_POLICY_START',
        message: `عدد الطلبات التي سُلِّمت في هذا الشهر قبل تاريخ سريان هذه السياسة (${policy.effective_from}) وتبقى خارج الكشف: ${early}. إن كان المقصود احتسابها فاعتمد سياسة تبدأ في تاريخ أسبق.`,
      });
    }
  }
  const fin = await loadOrderFinance(q, orders.map((o) => o.id));
  const slicesBy = await loadOrderSlices(q, orders.map((o) => o.id), fin);
  const costsBy = policy.deduct_cn_costs ? await loadCommissionCosts(q, orders.map((o) => o.id)) : new Map<string, CommissionCosts>();
  const groups = new Map<string, { gp: Dec; orders: Set<string>; drafts: RunLine[] }>();
  for (const o of orders) {
    const f = fin.get(o.id)!;
    const costs = costsBy.get(o.id);
    const base = commissionBase(f, costs);
    if (base === null) {
      warnings.push({ code: 'COST_UNKNOWN', ref: o.ref, message: `الطلب ${o.ref} مؤجَّل: لا سعر موقع ولا تكلفة شراء مكتملة لبعض بنوده. سيُدرج تلقائياً في أول كشف بعد إدخال أحدهما.` });
      continue;
    }
    if (f.money.itemsWithoutSitePrice > 0) {
      warnings.push({ code: 'SITE_PRICE_MISSING', ref: o.ref, message: `الطلب ${o.ref}: ${f.money.itemsWithoutSitePrice} بند بلا سعر موقع، فاحتُسب ربحه للعمولة على تكلفة الشراء الفعلية.` });
    }
    const low = f.money.items.filter((i) => i.hasSitePrice && i.qtyNet > 0 && purchaseTooLow(i.sellNetUsd.toNumber(), i.commissionCostUsd!.toNumber())).length;
    if (low) {
      warnings.push({ code: 'SITE_PRICE_LOW', ref: o.ref, message: `الطلب ${o.ref}: سعر الشراء المسجّل لـ ${low} بند قليل جداً مقارنة بسعر البيع، فتبدو العمولة كأنها من سعر البيع كله. راجع السعر وعملته قبل اعتماد الكشف.` });
    }
    if (costs?.sharedShipmentCost) {
      warnings.push({ code: 'CN_SHARED_COST', ref: o.ref, message: `الطلب ${o.ref} (مستودع الصين) في شحنة مشتركة مع طلبات أخرى، فلم تُخصم تكلفة الشحنة من عمولته. سجّل حصة الطلب كمصروف على الطلب نفسه لتُخصم.` });
    }
    if (costs && costs.pending > 0) {
      warnings.push({ code: 'CN_COST_PENDING', ref: o.ref, message: `الطلب ${o.ref} (مستودع الصين): ${costs.pending} مصروف شحن/جمارك/توصيل بانتظار الاعتماد ولم يُخصم بعد من ربح العمولة.` });
    } else if (costs && !costs.sharedShipmentCost && costs.totalUsd.isZero()) {
      warnings.push({ code: 'CN_COST_MISSING', ref: o.ref, message: `الطلب ${o.ref} (مستودع الصين) بلا مصاريف شحن أو جمارك أو توصيل مسجّلة، فاحتُسبت عمولته دون خصم. سجّل المصاريف قبل اعتماد الكشف.` });
    }
    const g = groups.get(o.sales_id) ?? { gp: ZERO, orders: new Set<string>(), drafts: [] };
    g.gp = g.gp.plus(base);
    g.orders.add(o.id);
    for (const b of baseLinesOf(f, slicesBy.get(o.id) ?? [], costs)) {
      const note = b.itemId === null && costs && !costs.totalUsd.isZero() ? 'خصم الشحن والجمارك والتوصيل' : null;
      g.drafts.push({ employeeId: o.sales_id, kind: 'sales', orderId: o.id, orderItemId: b.itemId, shipmentId: b.shipmentId, deliveryId: null, baseUsd: b.gp, amountUsd: ZERO, note, eventAt: o.event_at });
    }
    groups.set(o.sales_id, g);
  }
  for (const [empId, g] of groups) {
    const calc = computeCommission(g.gp, tiers, policy.calc_method);
    const amounts = g.drafts.length ? attributeCommission(calc.amount, g.drafts.map((d) => d.baseUsd)) : [];
    g.drafts.forEach((d, i) => {
      d.amountUsd = amounts[i];
      lines.push(d);
    });
    const e = emp(empId);
    e.ordersCount = g.orders.size;
    e.salesGpUsd = g.gp;
    e.salesCommissionUsd = calc.amount;
    e.effectiveRate = g.gp.gt(0) ? round(calc.rate, 8) : null; // whole: the exact tier rate; marginal: the blended rate
  }

  // 2 ─ delivery commissions
  const dl = (
    await q.query<{ id: string; ref: string; courier_id: string; kind: 'individual' | 'wholesale'; commission_usd: string | null; completed_at: Date }>(
      `SELECT d.id, d.ref, d.courier_id, d.kind, d.commission_usd::text, d.completed_at FROM deliveries d
        WHERE d.status IN ('delivered','partial') AND d.completed_at >= $1 AND d.completed_at < $2 AND ($3::uuid IS NULL OR d.courier_id = $3)
          AND NOT EXISTS (SELECT 1 FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id
                           WHERE cl.delivery_id = d.id AND cl.kind = 'delivery' AND r.status <> 'void' AND ($4::uuid IS NULL OR r.id <> $4))
        ORDER BY d.completed_at, d.ref`,
      [win.lo, win.hi, only, excl],
    )
  ).rows;
  for (const d of dl) {
    let amount: Dec | null = d.commission_usd === null ? null : D(d.commission_usd);
    let note: string | null = null;
    if (amount === null) {
      if (d.kind === 'individual') {
        amount = D(policy.delivery_individual_usd);
        note = pol.approved ? null : 'تقديري: السياسة غير معتمدة';
      } else {
        warnings.push({ code: 'WHOLESALE_COMMISSION_MISSING', ref: d.ref, message: `توصيلة الجملة ${d.ref} بلا عمولة محددة (لا قيمة ثابتة تُفترض). حدّدها ضمن سقف السياسة وستدخل أول كشف لاحق.` });
        continue;
      }
    }
    if (amount.isZero()) continue;
    lines.push({ employeeId: d.courier_id, kind: 'delivery', orderId: null, orderItemId: null, shipmentId: null, deliveryId: d.id, baseUsd: amount, amountUsd: amount, note, eventAt: d.completed_at });
    const e = emp(d.courier_id);
    e.deliveryCommissionUsd = e.deliveryCommissionUsd.plus(amount);
    e.deliveriesCount += 1;
  }

  // 3 ─ later changes to orders already settled in an approved/paid run (returns, cancellations, price corrections)
  const claimed = (
    await q.query<{ order_id: string; employee_id: string; order_item_id: string | null; shipment_id: string | null; claimed: string }>(
      `SELECT cl.order_id, cl.employee_id, cl.order_item_id, cl.shipment_id, SUM(cl.base_usd)::text AS claimed
         FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id
        WHERE cl.kind IN ('sales','adjustment') AND cl.order_id IS NOT NULL AND r.status IN ('approved','paid') AND r.period_month < $1
          AND ($2::uuid IS NULL OR cl.employee_id = $2)
        GROUP BY cl.order_id, cl.employee_id, cl.order_item_id, cl.shipment_id`,
      [month, only],
    )
  ).rows;
  if (claimed.length) {
    const ids = [...new Set(claimed.map((c) => c.order_id))];
    const f2 = await loadOrderFinance(q, ids);
    const s2 = await loadOrderSlices(q, ids, f2);
    const meta = new Map(
      (await q.query<{ id: string; ref: string; cancelled: boolean }>('SELECT id, ref, (cancelled_at IS NOT NULL OR is_draft) AS cancelled FROM orders WHERE id = ANY($1::uuid[])', [ids])).rows.map((r) => [r.id, r]),
    );
    const c2 = await loadCommissionCosts(q, ids);
    const rates = new Map<string, Dec>();
    const deducts = new Map<string, boolean>(); // the rule of the policy the order was settled with, not today's
    for (const r of (
      await q.query<{ order_id: string; employee_id: string; effective_rate: string | null; deduct_cn_costs: boolean }>(
        `SELECT DISTINCT ON (cl.order_id, cl.employee_id) cl.order_id, cl.employee_id, re.effective_rate::text, cp.deduct_cn_costs
           FROM commission_lines cl JOIN commission_runs r ON r.id = cl.run_id JOIN commission_policies cp ON cp.id = r.policy_id
           JOIN commission_run_employees re ON re.run_id = r.id AND re.employee_id = cl.employee_id
          WHERE cl.kind = 'sales' AND r.status IN ('approved','paid') AND r.period_month < $1 AND cl.order_id = ANY($2::uuid[])
          ORDER BY cl.order_id, cl.employee_id, r.period_month DESC`,
        [month, ids],
      )
    ).rows) {
      rates.set(`${r.order_id}|${r.employee_id}`, D(r.effective_rate ?? 0));
      deducts.set(`${r.order_id}|${r.employee_id}`, r.deduct_cn_costs);
    }
    const byOrder = new Map<string, typeof claimed>();
    for (const c of claimed) byOrder.set(c.order_id, [...(byOrder.get(c.order_id) ?? []), c]);
    for (const [orderId, cls] of byOrder) {
      const m = meta.get(orderId);
      const f = f2.get(orderId);
      const empId = cls[0].employee_id;
      if (f && f.money.commissionGpUsd === null && !m?.cancelled) {
        warnings.push({ code: 'COST_UNKNOWN', ref: m?.ref, message: `تعذّر مراجعة تسوية الطلب ${m?.ref} لأن تكلفته أصبحت غير معروفة.` });
        continue;
      }
      const costs = deducts.get(`${orderId}|${empId}`) ? c2.get(orderId) : undefined;
      const cur = new Map<string, BaseLine>();
      if (f && !m?.cancelled) for (const b of baseLinesOf(f, s2.get(orderId) ?? [], costs)) cur.set(`${b.itemId ?? '-'}|${b.shipmentId ?? UNASSIGNED}`, b);
      const done = new Map<string, Dec>();
      for (const c of cls) done.set(`${c.order_item_id ?? '-'}|${c.shipment_id ?? UNASSIGNED}`, D(c.claimed));
      const rate = rates.get(`${orderId}|${empId}`) ?? ZERO;
      for (const key of new Set([...cur.keys(), ...done.keys()])) {
        const delta = (cur.get(key)?.gp ?? ZERO).minus(done.get(key) ?? ZERO);
        if (delta.abs().lt('0.005')) continue;
        const [itemKey, shipKey] = key.split('|');
        const amount = round(delta.mul(rate), 2);
        lines.push({
          employeeId: empId, kind: 'adjustment', orderId, orderItemId: itemKey === '-' ? null : itemKey, shipmentId: shipKey === UNASSIGNED ? null : shipKey, deliveryId: null,
          baseUsd: delta, amountUsd: amount, note: `تسوية على الطلب ${m?.ref ?? ''} بعد اعتماد كشف سابق (مرتجع/إلغاء/مصروف/تصحيح) بنسبة ${rate.mul(100).toFixed(2)}%`, eventAt: null,
        });
        const e = emp(empId);
        e.adjustmentsUsd = e.adjustmentsUsd.plus(amount);
      }
    }
  }

  // 4 ─ totals + names
  const ids = [...emps.keys()];
  const names = new Map((ids.length ? (await q.query<{ id: string; full_name: string }>('SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])', [ids])).rows : []).map((u) => [u.id, u.full_name]));
  const employees = [...emps.values()]
    .map((e) => ({ ...e, name: names.get(e.employeeId) ?? '—', totalUsd: e.salesCommissionUsd.plus(e.deliveryCommissionUsd).plus(e.adjustmentsUsd) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  if (!pol.approved) warnings.unshift({ code: 'POLICY_NOT_APPROVED', message: 'سياسة العمولات المستخدمة غير معتمدة من الإدارة: كل الأرقام تقديرية ولا يمكن اعتماد الكشف.' });
  return { month, policy: policyView({ ...policy, tiers }), policyApproved: pol.approved, employees, lines, warnings };
}

const serializeEmployee = (e: RunEmployee) => ({
  employeeId: e.employeeId,
  name: e.name,
  ordersCount: e.ordersCount,
  deliveriesCount: e.deliveriesCount,
  salesGpUsd: e.salesGpUsd.toFixed(2),
  salesCommissionUsd: e.salesCommissionUsd.toFixed(2),
  effectiveRate: e.effectiveRate ? e.effectiveRate.toFixed(6) : null,
  deliveryCommissionUsd: e.deliveryCommissionUsd.toFixed(2),
  adjustmentsUsd: e.adjustmentsUsd.toFixed(2),
  totalUsd: e.totalUsd.toFixed(2),
});

async function pickPolicy(q: Queryable, month: string, policyId?: string | null) {
  if (policyId) {
    if (!isUuid(policyId)) throw notFound('السياسة');
    const row = (await q.query<any>(`${POLICY_SELECT} WHERE p.id = $1`, [policyId])).rows[0];
    if (!row) throw notFound('السياسة');
    if (row.status === 'retired') throw conflict('POLICY_RETIRED', 'هذه السياسة متقاعدة ولا تُستخدم لكشوف جديدة');
    return { policy: row as PolicyRow, approved: row.status === 'approved' };
  }
  const pol = await activeCommissionPolicy(q, lastDayOf(month));
  if (!pol) throw unprocessable('NO_POLICY', 'لا توجد سياسة عمولات. أنشئ سياسة (مسودة على الأقل) قبل احتساب الكشف.');
  return pol;
}

/**
 * Commission cost of one month for company reports (no permission check — callers gate access).
 *  - a stored (non-void) run  → its totals; `final` only when approved/paid
 *  - no run                   → a live estimate from the policy in force (never final), or `none` when there is no policy
 * Employee totals are returned so reports can filter by employee without recomputing.
 */
export async function monthCommission(q: Queryable, month: string) {
  const run = (await q.query<{ id: string; status: string; policy_was_approved: boolean }>("SELECT id, status, policy_was_approved FROM commission_runs WHERE period_month = $1 AND status <> 'void'", [month])).rows[0];
  const byEmployee = new Map<string, Dec>();
  if (run) {
    for (const r of (await q.query<{ employee_id: string; total: string }>('SELECT employee_id, total_usd::text AS total FROM commission_run_employees WHERE run_id = $1', [run.id])).rows) byEmployee.set(r.employee_id, D(r.total));
    return { source: 'run' as const, status: run.status, final: ['approved', 'paid'].includes(run.status), policyApproved: run.policy_was_approved, totalUsd: [...byEmployee.values()].reduce((a, v) => a.plus(v), ZERO), byEmployee };
  }
  let pol: Awaited<ReturnType<typeof pickPolicy>>;
  try {
    pol = await pickPolicy(q, month, null);
  } catch (e) {
    if ((e as { code?: string })?.code === 'NO_POLICY') return { source: 'none' as const, status: null, final: false, policyApproved: false, totalUsd: ZERO, byEmployee };
    throw e;
  }
  const data = await computeRunData(q, month, pol);
  for (const e of data.employees) byEmployee.set(e.employeeId, e.totalUsd);
  return { source: 'estimate' as const, status: 'estimate', final: false, policyApproved: pol.approved, totalUsd: data.employees.reduce((a, e) => a.plus(e.totalUsd), ZERO), byEmployee };
}

/** Read-only statement (nothing is stored). Management may preview any month; staff only see themselves. */
export async function previewRun(ctx: Ctx, month: string, policyId?: string | null) {
  assertCan(ctx, ['commissions.manage', 'commissions.approve', 'commissions.view_all']);
  if (!MONTH_RE.test(month)) throw badRequest('INVALID_MONTH', 'الشهر يجب أن يكون بصيغة YYYY-MM');
  const q = reader(ctx);
  const pol = await pickPolicy(q, month, policyId);
  const existing = (await q.query<{ id: string }>("SELECT id FROM commission_runs WHERE period_month = $1 AND status IN ('estimate','calculated')", [month])).rows[0];
  const data = await computeRunData(q, month, pol, { excludeRunId: existing?.id ?? null });
  return { ...serializeRun(data), live: true };
}

function serializeRun(d: RunData) {
  return {
    month: d.month,
    policy: d.policy,
    policyApproved: d.policyApproved,
    status: d.policyApproved ? 'calculated' : 'estimate',
    employees: d.employees.map(serializeEmployee),
    totals: totalsOf(d.employees),
    warnings: d.warnings,
    lineCount: d.lines.length,
  };
}
function totalsOf(es: RunEmployee[]) {
  const t = (f: (e: RunEmployee) => Dec) => es.reduce((a, e) => a.plus(f(e)), ZERO).toFixed(2);
  return { salesGpUsd: t((e) => e.salesGpUsd), salesCommissionUsd: t((e) => e.salesCommissionUsd), deliveryCommissionUsd: t((e) => e.deliveryCommissionUsd), adjustmentsUsd: t((e) => e.adjustmentsUsd), totalUsd: t((e) => e.totalUsd) };
}

// ───────────────────────────────────────── run lifecycle ─────────────────────────────────────────
export async function generateRun(ctx: Ctx, input: { month: string; policyId?: string | null; note?: string | null }) {
  assertCan(ctx, 'commissions.manage');
  if (!MONTH_RE.test(input.month ?? '')) throw badRequest('INVALID_MONTH', 'الشهر يجب أن يكون بصيغة YYYY-MM');
  return inTx(ctx, async (tx, c) => {
    const tz = await getSetting<string>(tx, 'locale.default_timezone');
    if (input.month > (await monthOf(c.now(), tz, tx))) throw badRequest('MONTH_IN_FUTURE', 'لا يمكن احتساب كشف لشهر لم يبدأ بعد');
    const existing = (await tx.query<any>("SELECT * FROM commission_runs WHERE period_month = $1 AND status <> 'void' FOR UPDATE", [input.month])).rows[0];
    if (existing && ['approved', 'paid'].includes(existing.status)) {
      throw conflict('RUN_FROZEN', 'كشف هذا الشهر معتمد ومجمَّد. للتصحيح: ألغِه بسبب موثق ثم أعد احتسابه، أو اترك التسويات للكشف التالي.');
    }
    if ((await tx.query("SELECT 1 FROM commission_runs WHERE period_month > $1 AND status IN ('approved','paid') LIMIT 1", [input.month])).rowCount) {
      throw conflict('LATER_RUN_FROZEN', 'يوجد كشف لاحق معتمد؛ لا يمكن إعادة احتساب شهر أقدم منه.');
    }
    const pol = await pickPolicy(tx, input.month, input.policyId);
    const data = await computeRunData(tx, input.month, pol, { excludeRunId: existing?.id ?? null });
    const status = pol.approved ? 'calculated' : 'estimate';
    let runId: string;
    let ref: string;
    if (existing) {
      runId = existing.id;
      ref = existing.ref;
      await tx.query('DELETE FROM commission_lines WHERE run_id = $1', [runId]);
      await tx.query('DELETE FROM commission_run_employees WHERE run_id = $1', [runId]);
      await tx.query(
        'UPDATE commission_runs SET policy_id = $2, policy_was_approved = $3, status = $4, generated_at = $5, generated_by = $6, note = $7, warnings = $8::jsonb, updated_at = now() WHERE id = $1',
        [runId, pol.policy.id, pol.approved, status, c.now(), c.actor!.id, input.note?.trim() || null, JSON.stringify(data.warnings)],
      );
    } else {
      ref = await nextRef(tx, 'COM', 'commission_run', c.now());
      runId = (
        await tx.query<{ id: string }>(
          `INSERT INTO commission_runs(ref, period_month, policy_id, policy_was_approved, status, generated_at, generated_by, note, warnings)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) RETURNING id`,
          [ref, input.month, pol.policy.id, pol.approved, status, c.now(), c.actor!.id, input.note?.trim() || null, JSON.stringify(data.warnings)],
        )
      ).rows[0].id;
    }
    for (const e of data.employees) {
      await tx.query(
        `INSERT INTO commission_run_employees(run_id, employee_id, sales_gp_usd, sales_commission_usd, effective_rate, delivery_commission_usd, adjustments_usd, total_usd, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [runId, e.employeeId, e.salesGpUsd.toString(), e.salesCommissionUsd.toString(), e.effectiveRate?.toString() ?? null, e.deliveryCommissionUsd.toString(), e.adjustmentsUsd.toString(), e.totalUsd.toString(), status],
      );
    }
    for (const l of data.lines) {
      await tx.query(
        `INSERT INTO commission_lines(run_id, employee_id, kind, order_id, order_item_id, shipment_id, delivery_id, base_usd, amount_usd, note, event_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [runId, l.employeeId, l.kind, l.orderId, l.orderItemId, l.shipmentId, l.deliveryId, l.baseUsd.toString(), l.amountUsd.toString(), l.note, l.eventAt],
      );
    }
    await audit(c, { action: existing ? 'commission_run.regenerate' : 'commission_run.generate', entityType: 'commission_runs', entityId: runId, after: { month: input.month, policyId: pol.policy.id, policyApproved: pol.approved, totals: totalsOf(data.employees) } });
    return { id: runId, ref, ...serializeRun(data), regenerated: !!existing };
  });
}

async function lockRun(tx: Queryable, id: string) {
  if (!isUuid(id)) throw notFound('الكشف');
  const r = (await tx.query<any>('SELECT * FROM commission_runs WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!r) throw notFound('الكشف');
  return r;
}

export async function approveRun(ctx: Ctx, id: string) {
  assertCan(ctx, 'commissions.approve');
  return inTx(ctx, async (tx, c) => {
    const r = await lockRun(tx, id);
    if (['approved', 'paid'].includes(r.status)) return { id, status: r.status as string, alreadyApplied: true };
    if (r.status === 'void') throw conflict('INVALID_STATE', 'الكشف ملغى');
    if (r.status === 'estimate') {
      if (r.policy_was_approved) throw conflict('REGENERATE_REQUIRED', 'تغيّرت نسبة العمولة بعد احتساب هذا الكشف. أعد احتسابه ليصبح قابلاً للاعتماد.');
      const pol = (await tx.query<{ status: string }>('SELECT status FROM commission_policies WHERE id = $1', [r.policy_id])).rows[0];
      if (pol?.status === 'approved') throw conflict('REGENERATE_REQUIRED', 'اعتُمدت السياسة بعد احتساب هذا الكشف. أعد احتسابه ليصبح قابلاً للاعتماد.');
      throw conflict('POLICY_NOT_APPROVED', 'لا يُعتمد كشف نهائي قبل موافقة الإدارة على سياسة العمولات المستخدمة.');
    }
    if (r.generated_by === c.actor!.id && (await getSetting<boolean>(tx, 'finance.segregation_of_duties'))) {
      throw forbidden('لا يمكنك اعتماد كشف احتسبتَه بنفسك (الفصل بين الصلاحيات مفعّل)');
    }
    // an employee's delivery commissions that were decided at run time become fixed on the deliveries themselves
    await tx.query(
      `UPDATE deliveries d SET commission_usd = cl.amount_usd, version = d.version + 1
         FROM commission_lines cl WHERE cl.run_id = $1 AND cl.kind = 'delivery' AND cl.delivery_id = d.id AND d.commission_usd IS NULL`,
      [id],
    );
    await tx.query("UPDATE commission_run_employees SET status = 'approved' WHERE run_id = $1", [id]);
    await tx.query("UPDATE commission_runs SET status = 'approved', approved_by = $2, approved_at = $3, updated_at = now() WHERE id = $1", [id, c.actor!.id, c.now()]);
    await audit(c, { action: 'commission_run.approve', entityType: 'commission_runs', entityId: id, after: { month: r.period_month } });
    return { id, status: 'approved', alreadyApplied: false };
  });
}

export async function markRunPaid(ctx: Ctx, id: string, opts: { employeeIds?: string[] } = {}) {
  assertCan(ctx, 'commissions.approve');
  return inTx(ctx, async (tx, c) => {
    const r = await lockRun(tx, id);
    if (r.status === 'paid') return { id, status: 'paid', paid: 0, alreadyApplied: true };
    if (r.status !== 'approved') throw conflict('NOT_APPROVED', 'يُصرف الكشف المعتمد فقط');
    const upd = await tx.query<{ employee_id: string }>(
      `UPDATE commission_run_employees SET status = 'paid', paid_at = $2, paid_by = $3
        WHERE run_id = $1 AND status = 'approved' AND total_usd > 0 AND ($4::uuid[] IS NULL OR employee_id = ANY($4::uuid[])) RETURNING employee_id`,
      [id, c.now(), c.actor!.id, opts.employeeIds?.length ? opts.employeeIds : null],
    );
    const left = (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM commission_run_employees WHERE run_id = $1 AND status = 'approved' AND total_usd > 0", [id])).rows[0].n;
    const status = left === 0 ? 'paid' : 'approved';
    if (status === 'paid') await tx.query("UPDATE commission_runs SET status = 'paid', paid_at = $2, updated_at = now() WHERE id = $1", [id, c.now()]);
    await audit(c, { action: 'commission_run.pay', entityType: 'commission_runs', entityId: id, after: { employees: upd.rows.map((x) => x.employee_id), complete: status === 'paid' } });
    return { id, status, paid: upd.rowCount ?? upd.rows.length, alreadyApplied: false };
  });
}

export async function voidRun(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'commissions.approve');
  if (!reason?.trim() || reason.trim().length < 5) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب (5 أحرف على الأقل)');
  return inTx(ctx, async (tx, c) => {
    const r = await lockRun(tx, id);
    if (r.status === 'void') return { id, alreadyApplied: true };
    if (r.status === 'paid') throw conflict('RUN_PAID', 'لا يُلغى كشف مصروف. سجّل تسوية في الكشف التالي.');
    await tx.query("UPDATE commission_runs SET status = 'void', note = COALESCE(note || ' | ', '') || $2, updated_at = now() WHERE id = $1", [id, `ملغى: ${reason.trim()}`]);
    await tx.query("UPDATE commission_run_employees SET status = 'estimate' WHERE run_id = $1", [id]);
    await audit(c, { action: 'commission_run.void', entityType: 'commission_runs', entityId: id, reason: reason.trim() });
    return { id, alreadyApplied: false };
  });
}

// ───────────────────────────────────────── reads ─────────────────────────────────────────
const runSelect = `SELECT r.id, r.ref, r.period_month, r.status, r.policy_was_approved, r.generated_at, r.approved_at, r.paid_at, r.note, r.warnings,
        p.name AS policy_name, p.version AS policy_version, p.calc_method, p.status AS policy_status, gu.full_name AS generated_by_name, au.full_name AS approved_by_name
   FROM commission_runs r JOIN commission_policies p ON p.id = r.policy_id LEFT JOIN users gu ON gu.id = r.generated_by LEFT JOIN users au ON au.id = r.approved_by`;

export async function listRuns(ctx: Ctx) {
  const a = ctx.actor;
  if (!a || (!can(a, 'commissions.view_all') && !can(a, 'commissions.manage') && !can(a, 'commissions.approve'))) throw forbidden();
  const rows = (
    await reader(ctx).query<any>(
      `SELECT x.*, (SELECT COALESCE(SUM(total_usd),0)::text FROM commission_run_employees WHERE run_id = x.id) AS total_usd,
              (SELECT count(*)::int FROM commission_run_employees WHERE run_id = x.id) AS employees
         FROM (${runSelect}) x ORDER BY x.period_month DESC, x.generated_at DESC`,
    )
  ).rows;
  return rows.map((r) => ({ ...fixMoney(r, ['total_usd']), statusLabel: RUN_STATUS_AR[r.status as keyof typeof RUN_STATUS_AR] }));
}

export async function getRun(ctx: Ctx, id: string) {
  const a = ctx.actor;
  if (!a) throw forbidden();
  if (!isUuid(id)) throw notFound('الكشف');
  const all = can(a, 'commissions.view_all') || can(a, 'commissions.manage') || can(a, 'commissions.approve');
  if (!all && !can(a, 'commissions.view_own')) throw forbidden();
  const q = reader(ctx);
  const run = (await q.query<any>(`${runSelect} WHERE r.id = $1`, [id])).rows[0];
  if (!run) throw notFound('الكشف');
  // an employee only ever sees a statement management has approved (what is still being prepared may change) and only their own lines
  if (!all && !['approved', 'paid'].includes(run.status)) throw notFound('الكشف');
  const mine = all ? '' : ' AND re.employee_id = $2';
  const params: unknown[] = all ? [id] : [id, a.id];
  const employees = (
    await q.query<any>(
      `SELECT re.employee_id, u.full_name AS name, re.sales_gp_usd::text, re.sales_commission_usd::text, re.effective_rate::text, re.delivery_commission_usd::text,
              re.adjustments_usd::text, re.total_usd::text, re.status, re.paid_at
         FROM commission_run_employees re JOIN users u ON u.id = re.employee_id WHERE re.run_id = $1${mine} ORDER BY u.full_name`,
      params,
    )
  ).rows;
  if (!all && !employees.length) throw notFound('الكشف');
  const MONEY_E = ['sales_gp_usd', 'sales_commission_usd', 'delivery_commission_usd', 'adjustments_usd', 'total_usd'];
  const lineMine = all ? '' : ' AND cl.employee_id = $2';
  const lines = (
    await q.query<any>(
      `SELECT cl.id, cl.employee_id, cl.kind, cl.order_id, o.ref AS order_ref, cl.order_item_id, cl.shipment_id, s.ref AS shipment_ref, cl.delivery_id, d.ref AS delivery_ref,
              cl.base_usd::text, cl.amount_usd::text, cl.note, cl.event_at
         FROM commission_lines cl LEFT JOIN orders o ON o.id = cl.order_id LEFT JOIN shipments s ON s.id = cl.shipment_id LEFT JOIN deliveries d ON d.id = cl.delivery_id
        WHERE cl.run_id = $1${lineMine} ORDER BY cl.employee_id, cl.kind, o.ref, s.ref`,
      params,
    )
  ).rows;
  const totals = {
    salesGpUsd: employees.reduce((s, e) => s.plus(e.sales_gp_usd), ZERO).toFixed(2),
    salesCommissionUsd: employees.reduce((s, e) => s.plus(e.sales_commission_usd), ZERO).toFixed(2),
    deliveryCommissionUsd: employees.reduce((s, e) => s.plus(e.delivery_commission_usd), ZERO).toFixed(2),
    adjustmentsUsd: employees.reduce((s, e) => s.plus(e.adjustments_usd), ZERO).toFixed(2),
    totalUsd: employees.reduce((s, e) => s.plus(e.total_usd), ZERO).toFixed(2),
  };
  return {
    run: { ...run, warnings: all ? run.warnings : [], statusLabel: RUN_STATUS_AR[run.status as keyof typeof RUN_STATUS_AR] },
    employees: employees.map((e) => fixMoney(e, MONEY_E)),
    lines: lines.map((l) => fixMoney(l, ['base_usd', 'amount_usd'])),
    totals,
    actions: {
      regenerate: can(a, 'commissions.manage') && ['estimate', 'calculated'].includes(run.status),
      approve: can(a, 'commissions.approve') && run.status === 'calculated',
      pay: can(a, 'commissions.approve') && run.status === 'approved',
      void: can(a, 'commissions.approve') && ['estimate', 'calculated', 'approved'].includes(run.status),
    },
  };
}

/** A staff member's own commissions: stored runs (labelled by their status) plus a live estimate for the current month. */
export async function myCommissions(ctx: Ctx) {
  const a = ctx.actor;
  if (!a || !can(a, 'commissions.view_own')) throw forbidden();
  const q = reader(ctx);
  const runs = (
    await q.query<any>(
      `SELECT r.id, r.ref, r.period_month, r.status, re.sales_gp_usd::text, re.sales_commission_usd::text, re.delivery_commission_usd::text, re.adjustments_usd::text, re.total_usd::text, re.status AS my_status
         FROM commission_run_employees re JOIN commission_runs r ON r.id = re.run_id WHERE re.employee_id = $1 AND r.status IN ('approved','paid') ORDER BY r.period_month DESC`,
      [a.id],
    )
  ).rows.map((r) => ({ ...fixMoney(r, ['sales_gp_usd', 'sales_commission_usd', 'delivery_commission_usd', 'adjustments_usd', 'total_usd']), statusLabel: RUN_STATUS_AR[r.status as keyof typeof RUN_STATUS_AR] }));
  const tz = await getSetting<string>(q, 'locale.default_timezone');
  const month = await monthOf(ctx.now(), tz, q);
  let live: ReturnType<typeof serializeEmployee> | null = null;
  const stored = runs.find((r) => r.period_month === month && ['approved', 'paid'].includes(r.status));
  if (!stored) {
    const pol = await activeCommissionPolicy(q, lastDayOf(month));
    if (pol) {
      const existing = (await q.query<{ id: string }>("SELECT id FROM commission_runs WHERE period_month = $1 AND status IN ('estimate','calculated')", [month])).rows[0];
      const data = await computeRunData(q, month, pol, { onlyEmployee: a.id, excludeRunId: existing?.id ?? null });
      const me = data.employees.find((e) => e.employeeId === a.id);
      live = me ? serializeEmployee(me) : null;
    }
  }
  return { month, runs, estimateThisMonth: live, note: 'التقدير الحالي غير نهائي ويتغير حتى اعتماد الإدارة للكشف.' };
}
