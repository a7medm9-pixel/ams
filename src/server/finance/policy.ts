import type { Queryable } from '../db';

export interface PolicyRow {
  id: string;
  name: string;
  version: number;
  effective_from: string;
  effective_to: string | null;
  calc_method: 'whole' | 'marginal';
  eligibility: 'delivered' | 'collected' | 'accountant_approved';
  tiers: { above: number; rate: number }[];
  delivery_individual_usd: string;
  delivery_wholesale_max_usd: string;
  /** China-warehouse orders: shipping, customs and delivery are deducted before the commission */
  deduct_cn_costs: boolean;
  status: 'draft' | 'approved' | 'retired';
}

/**
 * The commission policy in force on `date` (YYYY-MM-DD): the newest APPROVED one. When none is approved the newest draft is returned
 * with approved=false, so figures can still be shown — but only ever labelled as an estimate.
 */
export async function activeCommissionPolicy(q: Queryable, date: string): Promise<{ policy: PolicyRow; approved: boolean } | null> {
  const cols = `id, name, version, effective_from::text, effective_to::text, calc_method, eligibility, tiers, delivery_individual_usd::text, delivery_wholesale_max_usd::text, deduct_cn_costs, status`;
  const approved = (
    await q.query<PolicyRow>(
      `SELECT ${cols} FROM commission_policies WHERE status = 'approved' AND effective_from <= $1::date AND (effective_to IS NULL OR effective_to >= $1::date) ORDER BY effective_from DESC, version DESC LIMIT 1`,
      [date],
    )
  ).rows[0];
  if (approved) return { policy: approved, approved: true };
  const draft = (await q.query<PolicyRow>(`SELECT ${cols} FROM commission_policies WHERE status = 'draft' ORDER BY effective_from DESC, version DESC LIMIT 1`)).rows[0];
  return draft ? { policy: draft, approved: false } : null;
}
