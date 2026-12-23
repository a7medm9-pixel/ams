import { D, sum } from '@/lib/money';
import type { ConsentState } from '@/lib/order-status';
import { sha256Hex } from '../crypto';
import type { Queryable } from '../db';
import { conflict, notFound, unprocessable } from '../errors';
import { loadSettings } from '../settings';

/**
 * The customer's agreement to an order (products, prices, policy) before it goes ahead.
 *  - What counts as "the order changed" is `terms_hash`: products, quantities, unit prices, approved fees/discounts, currency and shipping speed.
 *    Address, notes and the deposit are shown and kept in the evidence, but correcting them does not void an approval.
 *  - `seen` covers everything on the customer's screen including the policy text: an approval is accepted only for exactly what they saw.
 * Nothing in the view may reveal the website price, the cost, the profit, internal notes, staff names or product links.
 */
export interface OrderTermsView {
  ref: string;
  customerName: string;
  currency: string;
  items: { name: string; qty: number; unitPrice: string; total: string }[];
  adjustments: { kind: string; amount: string }[];
  total: string;
  deposit: string;
  shippingMethod: string;
  serviceType: string;
  governorate: string | null;
  address: string | null;
  notes: string | null;
}
export interface ConsentInfo {
  state: ConsentState;
  /** the customer still has to answer on the link */
  needed: boolean;
  /** an approval or a management exception covers the order exactly as it is now */
  valid: boolean;
  at: string | null;
  note: string | null;
  byName: string | null;
  termsHash: string;
  view: OrderTermsView;
}

const dp2 = (v: Parameters<typeof D>[0]) => D(v).toFixed(2);

export async function loadConsentInfo(q: Queryable, orderIds: string[]): Promise<Map<string, ConsentInfo>> {
  const out = new Map<string, ConsentInfo>();
  if (!orderIds.length) return out;
  const orders = (
    await q.query<any>(
      `SELECT o.id, o.ref, o.currency, o.deposit_required::text, o.shipping_method, o.service_type, o.delivery_governorate, o.delivery_address, o.customer_notes,
              o.is_draft, o.confirmed_at, o.cancelled_at, o.derived_status, c.full_name
         FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ANY($1::uuid[])`,
      [orderIds],
    )
  ).rows;
  const items = (
    await q.query<any>(
      'SELECT id, order_id, name, qty, qty_cancelled, sell_unit_price::text FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, position, created_at, id',
      [orderIds],
    )
  ).rows;
  const adjs = (
    await q.query<any>("SELECT id, order_id, kind, amount::text FROM order_adjustments WHERE order_id = ANY($1::uuid[]) AND status = 'approved' ORDER BY order_id, created_at, id", [orderIds])
  ).rows;
  const last = new Map(
    (
      await q.query<any>(
        `SELECT DISTINCT ON (oc.order_id) oc.order_id, oc.kind, oc.terms_hash, oc.note, oc.created_at, u.full_name AS by_name
           FROM order_consents oc LEFT JOIN users u ON u.id = oc.actor_id WHERE oc.order_id = ANY($1::uuid[]) ORDER BY oc.order_id, oc.id DESC`,
        [orderIds],
      )
    ).rows.map((r) => [r.order_id as string, r]),
  );
  const required = (await loadSettings(q)).get<boolean>('orders.require_customer_consent');

  for (const o of orders) {
    const its = items.filter((i) => i.order_id === o.id && i.qty > i.qty_cancelled).map((i) => ({ id: i.id as string, name: i.name as string, qty: (i.qty - i.qty_cancelled) as number, unit: dp4(i.sell_unit_price) }));
    const ads = adjs.filter((a) => a.order_id === o.id).map((a) => ({ kind: a.kind as string, amount: dp4(a.amount) }));
    const total = sum(its.map((i) => D(i.unit).mul(i.qty))).plus(sum(ads.map((a) => (a.kind === 'discount' ? D(a.amount).neg() : D(a.amount)))));
    const termsHash = sha256Hex(JSON.stringify({ c: o.currency, s: o.shipping_method, i: its.map((i) => [i.id, i.name, i.qty, i.unit]), a: ads.map((a) => [a.kind, a.amount]).sort() }));
    const l = last.get(o.id);
    const state: ConsentState = !l ? 'none' : l.kind === 'changes' ? 'changes' : l.terms_hash !== termsHash ? 'stale' : l.kind;
    const valid = state === 'approved' || state === 'waived';
    const open = !o.is_draft && !o.cancelled_at && !['delivered', 'cancelled'].includes(o.derived_status) && its.length > 0 && total.gt(0);
    out.set(o.id, {
      state,
      valid,
      // a confirmed order is asked again only when an earlier answer exists (orders confirmed before this feature are left alone)
      needed: required && open && !valid && (!o.confirmed_at || !!l),
      at: l ? new Date(l.created_at).toISOString() : null,
      note: l?.note ?? null,
      byName: l?.by_name ?? null,
      termsHash,
      view: {
        ref: o.ref, customerName: o.full_name, currency: o.currency,
        items: its.map((i) => ({ name: i.name, qty: i.qty, unitPrice: dp2(i.unit), total: dp2(D(i.unit).mul(i.qty)) })),
        adjustments: ads.map((a) => ({ kind: a.kind, amount: dp2(a.kind === 'discount' ? D(a.amount).neg() : a.amount) })),
        total: dp2(total), deposit: dp2(o.deposit_required), shippingMethod: o.shipping_method, serviceType: o.service_type,
        governorate: o.delivery_governorate ?? null, address: o.delivery_address ?? null, notes: o.customer_notes ?? null,
      },
    });
  }
  return out;
}
const dp4 = (v: Parameters<typeof D>[0]) => D(v).toFixed(4);

export async function consentOf(q: Queryable, orderId: string): Promise<ConsentInfo> {
  const i = (await loadConsentInfo(q, [orderId])).get(orderId);
  if (!i) throw notFound('الطلب');
  return i;
}

/** The policy as it stands now, and the fingerprint of everything the customer is looking at. */
export async function currentPolicy(q: Queryable) {
  const text = (await loadSettings(q)).get<string>('orders.customer_policy');
  return { text, hash: sha256Hex(text) };
}
export const seenHash = (view: OrderTermsView, policyHash: string) => sha256Hex(JSON.stringify([view, policyHash]));

export async function insertConsent(
  q: Queryable,
  orderId: string,
  info: ConsentInfo,
  r: { kind: 'approved' | 'changes' | 'waived'; note?: string | null; actorId?: string | null; ip?: string | null; userAgent?: string | null; at: Date },
) {
  const policy = await currentPolicy(q);
  await q.query(
    `INSERT INTO order_consents(order_id, kind, terms_hash, snapshot, policy_text, policy_hash, note, actor_id, ip, user_agent, created_at)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11)`,
    [orderId, r.kind, info.termsHash, JSON.stringify(info.view), policy.text, policy.hash, r.note ?? null, r.actorId ?? null, r.ip ?? null, r.userAgent?.slice(0, 300) ?? null, r.at],
  );
}

/** Gate of "confirm order": the customer's own approval of the order as it is now (or a management exception). */
export async function assertConsentToConfirm(q: Queryable, orderId: string) {
  const i = await consentOf(q, orderId);
  if (!i.needed) return;
  const why = {
    changes: 'الزبون طلب تعديلاً على الطلب. راجع ملاحظته ثم أعد إرسال الرابط له.',
    stale: 'تغيّر الطلب بعد موافقة الزبون. أعد إرسال الرابط له ليوافق من جديد.',
  } as Record<string, string>;
  throw unprocessable('CUSTOMER_CONSENT_REQUIRED', why[i.state] ?? 'لا يمكن تأكيد الطلب قبل موافقة الزبون. أرسل له رابط الموافقة، أو اطلب الاستثناء من الإدارة.');
}

/** Gate of "buy": goods are never bought on terms the customer has not seen (the order changed after their approval). */
export async function assertConsentToBuy(q: Queryable, orderIds: string[]) {
  for (const i of (await loadConsentInfo(q, orderIds)).values()) {
    if (i.needed) throw conflict('CUSTOMER_CONSENT_REQUIRED', `تغيّر الطلب ${i.view.ref} بعد موافقة الزبون ولم يوافق على التعديل بعد. لا يمكن الشراء قبل موافقته أو استثناء من الإدارة.`);
  }
}
