import { STAGE_LABEL_AR, STATUS_LABEL_AR, type ConsentState, type OrderStatus } from '@/lib/order-status';
import { fixed } from '@/lib/money';
import { audit, makeCtx } from '../ctx';
import { cleanPhoneInput, normalizePhone } from '../phone';
import {
  deriveFeedbackToken,
  deriveTrackingToken,
  formatTrackingToken,
  normalizeCode,
  otpHash,
  randomOtp,
  randomToken,
  safeEqual,
  sha256Hex,
} from '../crypto';
import type { Db, Queryable } from '../db';
import { AppError, badRequest, conflict, notFound } from '../errors';
import { loadOrderFinance } from '../finance/loaders';
import { consentOf, currentPolicy, insertConsent, seenHash, type OrderTermsView } from '../orders/consent';
import { confirmApproved } from '../orders/service';
import { publicItemPhotos, type PublicItemPhoto } from '../logistics/item-photos';
import { enforce } from '../ratelimit';
import { loadSettings } from '../settings';

/**
 * Customer portal (spec §13): public tracking by secret code, phone + OTP login for "my orders", and the post-delivery rating.
 * Nothing here needs a staff account, so every entry point is rate limited and returns ONLY the fields in the public DTOs
 * (no costs, profits, internal notes, staff names or other customers' data).
 */
export interface PortalEnv {
  ip?: string;
  userAgent?: string;
  now?: Date;
}
const ipOf = (e: PortalEnv) => e.ip || 'unknown';
const nowOf = (e: PortalEnv) => e.now ?? new Date();
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export const maskPhone = (e164: string) => (e164.length > 6 ? `${e164.slice(0, 4)}${'•'.repeat(e164.length - 7)}${e164.slice(-3)}` : '••••');

export const PAYMENT_LABEL_PUBLIC_AR: Record<string, string> = {
  unpaid: 'بانتظار الدفع',
  partial: 'تم استلام دفعة — المتبقي يُسدَّد عند التسليم',
  paid: 'مدفوع بالكامل',
  overpaid: 'مدفوع بالكامل (يوجد رصيد دائن لصالحك)',
};

// ───────────────────────────────────── public tracking ─────────────────────────────────────
export interface PublicTimelineEntry {
  statusKey: string;
  label: string;
  qtyReached: number | null;
  qtyTotal: number | null;
  partial: boolean;
  at: string;
  firstAt: string;
  note: string | null;
  /** written by a person (a public update) rather than produced by the order's own progress */
  manual: boolean;
}
export interface PublicOrder {
  ref: string;
  status: OrderStatus;
  statusLabel: string;
  createdAt: string;
  eta: { from: string | null; to: string | null; at: string | null };
  deliveredAt: string | null;
  paymentStatus: string;
  paymentLabel: string;
  governorate: string | null;
  items: PortalItem[];
  /** false when product names are withheld from the public link (they are shown in "my orders" after phone verification) */
  itemNamesShown: boolean;
  timeline: PublicTimelineEntry[];
  /** photos of the goods taken when they were received at the origin warehouse (this order's lines only; empty when switched off) */
  photos: PublicItemPhoto[];
  feedback: { submitted: boolean; expired: boolean; url: string | null } | null;
  /** the customer still has to review and approve the order on this link (details only after the last 4 digits of their phone) */
  approval: { needed: boolean; state: ConsentState; confirmed: boolean; approvedAt: string | null };
}

export interface PortalItem {
  /** null on the public link unless `tracking.show_item_names` is on (the page then shows "منتج 1، منتج 2…") */
  name: string | null;
  qty: number;
  cancelled: number;
  returned: number;
  delivered: number;
}

/** Quantities per order line (no prices, costs, links or supplier data), for one or more orders. */
async function loadPortalItems(q: Queryable, orderIds: string[], withNames: boolean): Promise<Map<string, PortalItem[]>> {
  const out = new Map<string, PortalItem[]>();
  if (!orderIds.length) return out;
  const rows = (
    await q.query<any>(
      `SELECT oi.order_id, oi.name, oi.qty, oi.qty_cancelled, oi.qty_returned,
              COALESCE((SELECT SUM(di.qty_delivered) FROM delivery_items di WHERE di.order_item_id = oi.id), 0)::int AS delivered
         FROM order_items oi WHERE oi.order_id = ANY($1::uuid[]) ORDER BY oi.order_id, oi.position, oi.created_at`,
      [orderIds],
    )
  ).rows;
  for (const i of rows) {
    const item: PortalItem = { name: withNames ? i.name : null, qty: i.qty, cancelled: i.qty_cancelled, returned: i.qty_returned, delivered: i.delivered };
    out.set(i.order_id, [...(out.get(i.order_id) ?? []), item]);
  }
  return out;
}

async function feedbackInfo(q: Queryable, orderId: string, now: Date) {
  const fb = (await q.query<{ submitted_at: Date | null; expires_at: Date }>('SELECT submitted_at, expires_at FROM feedback WHERE order_id = $1', [orderId])).rows[0];
  if (!fb) return null;
  const expired = new Date(fb.expires_at) <= now;
  const submitted = !!fb.submitted_at;
  return { submitted, expired, url: !submitted && !expired ? `/feedback/${formatTrackingToken(deriveFeedbackToken(orderId))}` : null };
}

/** The customer-facing view of one order, found by its secret tracking code. Public events only. */
export async function trackByToken(db: Db, rawToken: string, env: PortalEnv = {}): Promise<PublicOrder> {
  const now = nowOf(env);
  await enforce(db, `portal:track:${ipOf(env)}`, 60, 60, now);
  const norm = normalizeCode(String(rawToken ?? ''));
  const o =
    norm.length === 26
      ? (
          await db.query<any>(
            `SELECT id, ref, derived_status, payment_status, created_at, confirmed_at, expected_at, eta_from, eta_to, delivered_at, delivery_governorate
               FROM orders WHERE tracking_token_hash = $1 AND NOT is_draft`,
            [sha256Hex(norm)],
          )
        ).rows[0]
      : undefined;
  if (!o) {
    await enforce(db, `portal:track-miss:${ipOf(env)}`, 15, 600, now); // unguessable codes, but probing is still throttled
    throw notFound('الطلب');
  }
  const s = await loadSettings(db);
  const consent = await consentOf(db, o.id);
  const showNames = s.get<boolean>('tracking.show_item_names');
  const items = (await loadPortalItems(db, [o.id], showNames)).get(o.id) ?? [];
  const events = (
    await db.query<any>(
      `SELECT status_key, qty_reached, qty_total, title, note, occurred_at, source
         FROM tracking_events WHERE order_id = $1 AND visibility = 'public' ORDER BY occurred_at, id`,
      [o.id],
    )
  ).rows;

  // System events are written once per (stage, units reached): the customer sees ONE row per stage with the latest count.
  const stages = new Map<string, PublicTimelineEntry>();
  const extra: PublicTimelineEntry[] = [];
  for (const e of events) {
    const label = (STAGE_LABEL_AR as Record<string, string>)[e.status_key] ?? e.title ?? e.status_key;
    const partial = e.qty_total != null && e.qty_reached != null && e.qty_total > 1 && e.qty_reached < e.qty_total;
    const row: PublicTimelineEntry = { statusKey: e.status_key, label, qtyReached: e.qty_reached, qtyTotal: e.qty_total, partial, at: iso(e.occurred_at)!, firstAt: iso(e.occurred_at)!, note: e.note ?? null, manual: e.source !== 'system' };
    if (e.source === 'system') {
      const prev = stages.get(e.status_key);
      if (!prev) stages.set(e.status_key, row);
      else if ((row.qtyReached ?? 0) >= (prev.qtyReached ?? 0)) stages.set(e.status_key, { ...row, firstAt: prev.firstAt });
    } else extra.push(row);
  }
  const timeline = [...stages.values(), ...extra].sort((a, b) => a.firstAt.localeCompare(b.firstAt));
  const status = o.derived_status as OrderStatus;
  const closed = status === 'delivered' || status === 'cancelled';
  return {
    ref: o.ref,
    status,
    statusLabel: STATUS_LABEL_AR[status] ?? status,
    createdAt: iso(o.created_at)!,
    eta: closed ? { from: null, to: null, at: null } : { from: iso(o.eta_from), to: iso(o.eta_to), at: iso(o.expected_at) },
    deliveredAt: iso(o.delivered_at),
    paymentStatus: o.payment_status,
    paymentLabel: PAYMENT_LABEL_PUBLIC_AR[o.payment_status] ?? '',
    governorate: s.get<boolean>('tracking.show_governorate') ? (o.delivery_governorate ?? null) : null,
    items,
    itemNamesShown: showNames,
    timeline,
    photos: s.get<boolean>('tracking.show_item_photos') ? await publicItemPhotos(db, o.id, now.getTime()) : [],
    feedback: await feedbackInfo(db, o.id, now),
    approval: { needed: consent.needed, state: consent.state, confirmed: !!o.confirmed_at, approvedAt: consent.state === 'approved' ? consent.at : null },
  };
}

// ───────────────────────────────────── the customer's approval of the order ─────────────────────────────────────
export interface OrderReview {
  order: OrderTermsView;
  policy: string;
  /** fingerprint of exactly what is shown here; it must come back with the answer */
  seen: string;
  state: ConsentState;
  /** the customer's own last correction request, if that is where the order stands */
  myNote: string | null;
}

/**
 * The order's products, prices and address are shown on the secret link only to someone who also knows the last 4 digits of the customer's
 * phone (a forwarded link alone is not enough). Attempts are counted per order BEFORE checking, so four digits cannot be guessed.
 */
async function verifiedOrder(db: Db, rawToken: string, last4: unknown, env: PortalEnv) {
  const now = nowOf(env);
  await enforce(db, `portal:review:${ipOf(env)}`, 30, 60, now);
  const norm = normalizeCode(String(rawToken ?? ''));
  const o =
    norm.length === 26
      ? (
          await db.query<{ id: string; phone: string; whatsapp_phone: string | null }>(
            `SELECT o.id, c.phone, c.whatsapp_phone FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.tracking_token_hash = $1 AND NOT o.is_draft`,
            [sha256Hex(norm)],
          )
        ).rows[0]
      : undefined;
  if (!o) {
    await enforce(db, `portal:track-miss:${ipOf(env)}`, 15, 600, now);
    throw notFound('الطلب');
  }
  await enforce(db, `portal:last4:${o.id}`, 10, 900, now);
  await enforce(db, `portal:last4-day:${o.id}`, 40, 86_400, now);
  const given = cleanPhoneInput(String(last4 ?? '')).replace(/\D/g, '');
  const known = [o.phone, o.whatsapp_phone].filter((p): p is string => !!p).map((p) => p.slice(-4));
  if (given.length !== 4 || !known.some((k) => safeEqual(k, given))) throw badRequest('WRONG_DIGITS', 'الأرقام غير مطابقة لرقم الهاتف المسجّل على الطلب. أدخل آخر 4 أرقام من هاتفك.');
  return o.id;
}

export async function reviewOrder(db: Db, rawToken: string, input: { last4: unknown }, env: PortalEnv = {}): Promise<OrderReview> {
  const id = await verifiedOrder(db, rawToken, input?.last4, env);
  const [info, policy] = [await consentOf(db, id), await currentPolicy(db)];
  if (!info.needed) throw conflict('NOTHING_TO_APPROVE', 'هذا الطلب لا يحتاج موافقة حالياً. أعد تحميل الصفحة.');
  return { order: info.view, policy: policy.text, seen: seenHash(info.view, policy.hash), state: info.state, myNote: info.state === 'changes' ? info.note : null };
}

/** The customer approves the order and the policy, or asks for a correction. Accepted only for exactly what was on their screen. */
export async function decideOrder(
  db: Db,
  rawToken: string,
  input: { last4: unknown; decision: 'approve' | 'changes'; seen: string; policyAccepted?: boolean; note?: string },
  env: PortalEnv = {},
) {
  const now = nowOf(env);
  const id = await verifiedOrder(db, rawToken, input?.last4, env);
  const note = cleanComment(input.note);
  if (input.decision === 'approve' && input.policyAccepted !== true) throw badRequest('POLICY_NOT_ACCEPTED', 'ضع إشارة على أنك قرأت سياسة الطلب والاسترجاع ووافقت عليها.');
  if (input.decision === 'changes' && note.length < 3) throw badRequest('NOTE_REQUIRED', 'اكتب ما الذي تريد تعديله.');
  if (note.length > 1000) throw badRequest('COMMENT_TOO_LONG', 'الملاحظة طويلة (الحد الأقصى 1000 حرف)');
  return db.tx(async (tx) => {
    await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [id]); // staff edits of this order wait: the answer always matches one state
    const info = await consentOf(tx, id);
    if (!info.needed) throw conflict('NOTHING_TO_APPROVE', 'هذا الطلب لا يحتاج موافقة حالياً. أعد تحميل الصفحة.');
    const policy = await currentPolicy(tx);
    if (!safeEqual(String(input.seen ?? ''), seenHash(info.view, policy.hash))) throw conflict('ORDER_CHANGED', 'تغيّرت تفاصيل الطلب أو السياسة قبل إرسال جوابك. راجعها من جديد ثم أجب.');
    const kind = input.decision === 'approve' ? ('approved' as const) : ('changes' as const);
    await insertConsent(tx, id, info, { kind, note: note || null, ip: env.ip, userAgent: env.userAgent, at: now });
    await audit(makeCtx(db, null, { ip: env.ip, userAgent: env.userAgent, now: () => now, tx }), { action: kind === 'approved' ? 'portal.order_approved' : 'portal.order_changes', entityType: 'orders', entityId: id, after: { termsHash: info.termsHash, policyHash: policy.hash } });
    if (kind === 'approved') await confirmApproved(tx, id, now); // straight to purchasing
    const fin = (await loadOrderFinance(tx, [id])).get(id)!;
    const due = fin.depositRequired.minus(fin.paidApprovedCcy).minus(fin.paidPendingCcy); // a payment still being confirmed is not asked for again
    const confirmed = !!(await tx.query<{ confirmed_at: Date | null }>('SELECT confirmed_at FROM orders WHERE id = $1', [id])).rows[0].confirmed_at;
    return { state: kind, confirmed, depositDue: due.gt(0) ? fixed(due) : null, currency: info.view.currency };
  });
}

// ───────────────────────────────────── OTP provider ─────────────────────────────────────
export interface OtpSendResult {
  ok: boolean;
  providerRef?: string;
  error?: string;
  retryable?: boolean;
}
export interface OtpProvider {
  readonly name: string;
  configured(): boolean;
  send(phoneE164: string, code: string): Promise<OtpSendResult>;
}

/**
 * WhatsApp Cloud API "authentication" template. Needs WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN and the name of an
 * approved authentication template in WHATSAPP_OTP_TEMPLATE; without all three the provider reports itself as not configured
 * and the portal says so — a code is NEVER shown on screen or pretended to be sent.
 * (Could not be exercised against the live service from the build environment.)
 */
export const whatsappTemplateOtpProvider: OtpProvider = {
  name: 'whatsapp_template',
  configured: () => !!(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_OTP_TEMPLATE),
  async send(to, code) {
    const url = `https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION ?? 'v21.0'}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: to.replace(/^\+/, ''),
          type: 'template',
          template: {
            name: process.env.WHATSAPP_OTP_TEMPLATE,
            language: { code: process.env.WHATSAPP_OTP_LANG ?? 'ar' },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: code }] },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
            ],
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const j: any = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, providerRef: j?.messages?.[0]?.id };
      return { ok: false, error: `${res.status}: ${String(j?.error?.message ?? 'رفض المزوّد الطلب').slice(0, 200)}`, retryable: res.status >= 500 || res.status === 429 };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? 'تعذّر الاتصال بالمزوّد').slice(0, 200), retryable: true };
    }
  },
};
let otpProvider: OtpProvider = whatsappTemplateOtpProvider;
export const getOtpProvider = () => otpProvider;
/** Test / alternative-provider hook (SMS gateways implement the same interface). Pass null to restore the default. */
export const setOtpProvider = (p: OtpProvider | null) => {
  otpProvider = p ?? whatsappTemplateOtpProvider;
};
export const otpStatus = () => ({ provider: otpProvider.name, configured: otpProvider.configured() });

// ───────────────────────────────────── OTP login ─────────────────────────────────────
export interface OtpRequested {
  status: 'sent_if_registered';
  expiresInSec: number;
  resendAfterSec: number;
}

/**
 * Sends a one-time code to the phone IF a customer with that number exists. The answer is identical for known and unknown
 * numbers (no account enumeration) and the code is never returned to the caller.
 */
export async function requestOtp(db: Db, input: { phone: string }, env: PortalEnv = {}): Promise<OtpRequested> {
  const now = nowOf(env);
  const phone = normalizePhone(String(input?.phone ?? ''));
  if (!phone) throw badRequest('INVALID_PHONE', 'رقم الهاتف غير صالح');
  const prov = getOtpProvider();
  if (!prov.configured()) {
    throw new AppError('OTP_NOT_CONFIGURED', 'خدمة رمز التحقق غير مفعّلة حالياً. يمكنك متابعة طلبك برمز التتبع الذي وصلك.', 503);
  }
  const s = await loadSettings(db);
  const ttl = s.get<number>('portal.otp_ttl_minutes');
  const resend = s.get<number>('portal.otp_resend_seconds');
  await enforce(db, `portal:otp-ip:${ipOf(env)}`, 10, 3600, now);
  await enforce(db, `portal:otp-phone:${phone}`, s.get<number>('portal.otp_max_per_hour'), 3600, now);
  await enforce(db, `portal:otp-cool:${phone}`, 1, resend, now); // same behaviour for known and unknown numbers
  const answer: OtpRequested = { status: 'sent_if_registered', expiresInSec: ttl * 60, resendAfterSec: resend };

  const known = (await db.query('SELECT 1 FROM customers WHERE phone = $1 AND merged_into_id IS NULL', [phone])).rowCount > 0;
  if (!known) return answer;

  const code = randomOtp();
  const id = await db.tx(async (tx) => {
    await tx.query('UPDATE otp_challenges SET consumed_at = $2 WHERE phone = $1 AND consumed_at IS NULL', [phone, now]); // only the newest code is valid
    return (
      await tx.query<{ id: string }>(
        'INSERT INTO otp_challenges(phone, code_hash, expires_at, ip, provider) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [phone, otpHash(phone, code), new Date(now.getTime() + ttl * 60_000), ipOf(env), prov.name],
      )
    ).rows[0].id;
  });
  const r = await prov.send(phone, code);
  if (!r.ok) {
    await db.query('UPDATE otp_challenges SET consumed_at = $2 WHERE id = $1', [id, now]); // an unsent code must not stay valid
    throw new AppError('OTP_SEND_FAILED', 'تعذّر إرسال رمز التحقق حالياً. حاول لاحقاً أو استخدم رمز التتبع.', 502);
  }
  return answer;
}

export interface CustomerSession {
  id: string;
  phone: string;
  expiresAt: Date;
}

/** Verifies the code; on success the challenge is consumed and a session token (only its hash is stored) is issued. */
export async function verifyOtp(db: Db, input: { phone: string; code: string }, env: PortalEnv = {}): Promise<{ token: string; expiresAt: Date; phone: string }> {
  const now = nowOf(env);
  const phone = normalizePhone(String(input?.phone ?? ''));
  const code = cleanPhoneInput(String(input?.code ?? '')).replace(/\+/g, '');
  if (!phone) throw badRequest('INVALID_PHONE', 'رقم الهاتف غير صالح');
  await enforce(db, `portal:otp-verify-ip:${ipOf(env)}`, 30, 3600, now);
  await enforce(db, `portal:otp-verify-phone:${phone}`, 15, 3600, now);
  const s = await loadSettings(db);
  const maxAttempts = s.get<number>('portal.otp_max_attempts');
  const hours = s.get<number>('portal.session_hours');

  const out = await db.tx(async (tx) => {
    const ch = (
      await tx.query<any>('SELECT id, code_hash, attempts FROM otp_challenges WHERE phone = $1 AND consumed_at IS NULL AND expires_at > $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE', [phone, now])
    ).rows[0];
    if (!ch) return { ok: false as const, left: 0 };
    if (/^\d{6}$/.test(code) && safeEqual(ch.code_hash, otpHash(phone, code))) {
      await tx.query('UPDATE otp_challenges SET consumed_at = $2 WHERE id = $1', [ch.id, now]);
      const token = randomToken(32);
      const expiresAt = new Date(now.getTime() + hours * 3600_000);
      const sid = (
        await tx.query<{ id: string }>('INSERT INTO customer_sessions(phone, token_hash, expires_at, ip) VALUES ($1,$2,$3,$4) RETURNING id', [phone, sha256Hex(token), expiresAt, ipOf(env)])
      ).rows[0].id;
      return { ok: true as const, token, expiresAt, sid };
    }
    const attempts = ch.attempts + 1;
    await tx.query('UPDATE otp_challenges SET attempts = $2::int, consumed_at = CASE WHEN $2::int >= $3::int THEN $4::timestamptz ELSE NULL END WHERE id = $1', [ch.id, attempts, maxAttempts, now]);
    return { ok: false as const, left: Math.max(maxAttempts - attempts, 0) };
  });
  if (!out.ok) {
    throw new AppError('OTP_INVALID', out.left > 0 ? `الرمز غير صحيح. تبقّى ${out.left} محاولة.` : 'الرمز غير صحيح أو منتهي الصلاحية. اطلب رمزاً جديداً.', 400, { attemptsLeft: out.left });
  }
  await audit(makeCtx(db, null, { ip: env.ip, now: () => now }), { action: 'portal.login', entityType: 'customer_session', entityId: out.sid, after: { phone: maskPhone(phone) } });
  return { token: out.token, expiresAt: out.expiresAt, phone };
}

export async function customerSession(q: Queryable, token: string | null | undefined, now = new Date()): Promise<CustomerSession | null> {
  if (!token || token.length < 20 || token.length > 200) return null;
  const r = (await q.query<any>('SELECT id, phone, expires_at FROM customer_sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2', [sha256Hex(token), now])).rows[0];
  return r ? { id: r.id, phone: r.phone, expiresAt: new Date(r.expires_at) } : null;
}

export async function endCustomerSession(q: Queryable, token: string | null | undefined, now = new Date()) {
  if (!token) return;
  await q.query('UPDATE customer_sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL', [sha256Hex(token), now]);
}

// ───────────────────────────────────── "my orders" ─────────────────────────────────────
export interface MyOrder {
  ref: string;
  status: OrderStatus;
  statusLabel: string;
  createdAt: string;
  eta: { from: string | null; to: string | null; at: string | null };
  deliveredAt: string | null;
  itemsCount: number;
  /** product names and quantities: the phone was verified, so the details withheld from the public link are shown here (§4) */
  items: PortalItem[];
  paymentStatus: string;
  paymentLabel: string;
  money: { currency: string; total: string; paid: string; remaining: string; credit: string } | null;
  trackUrl: string;
  feedbackUrl: string | null;
}

/** Orders of the authenticated phone number only. Amounts are shown here (and not on the public link) because the phone was verified. */
export async function myOrders(db: Db, session: Pick<CustomerSession, 'phone'>, env: PortalEnv = {}): Promise<{ customer: { name: string } | null; orders: MyOrder[] }> {
  const now = nowOf(env);
  const cust = (await db.query<any>('SELECT id, full_name FROM customers WHERE phone = $1 AND merged_into_id IS NULL', [session.phone])).rows[0];
  if (!cust) return { customer: null, orders: [] };
  const rows = (
    await db.query<any>(
      `SELECT o.id, o.ref, o.derived_status, o.payment_status, o.created_at, o.expected_at, o.eta_from, o.eta_to, o.delivered_at, o.tracking_token_version,
              (SELECT count(*) FROM order_items oi WHERE oi.order_id = o.id)::int AS items_count
         FROM orders o WHERE o.customer_id = $1 AND NOT o.is_draft ORDER BY o.created_at DESC LIMIT 100`,
      [cust.id],
    )
  ).rows;
  const fin = await loadOrderFinance(db, rows.map((r) => r.id));
  const itemsOf = await loadPortalItems(db, rows.map((r) => r.id), true);
  const orders: MyOrder[] = [];
  for (const r of rows) {
    const f = fin.get(r.id);
    const status = r.derived_status as OrderStatus;
    const closed = status === 'delivered' || status === 'cancelled';
    const fb = await feedbackInfo(db, r.id, now);
    orders.push({
      ref: r.ref,
      status,
      statusLabel: STATUS_LABEL_AR[status] ?? status,
      createdAt: iso(r.created_at)!,
      eta: closed ? { from: null, to: null, at: null } : { from: iso(r.eta_from), to: iso(r.eta_to), at: iso(r.expected_at) },
      deliveredAt: iso(r.delivered_at),
      itemsCount: r.items_count,
      items: itemsOf.get(r.id) ?? [],
      paymentStatus: r.payment_status,
      paymentLabel: PAYMENT_LABEL_PUBLIC_AR[r.payment_status] ?? '',
      money: f ? { currency: f.currency, total: fixed(f.netValueCcy), paid: fixed(f.paidApprovedCcy), remaining: fixed(f.balance.remaining), credit: fixed(f.balance.creditBalance) } : null,
      trackUrl: `/track/${formatTrackingToken(deriveTrackingToken(r.id, r.tracking_token_version))}`,
      feedbackUrl: fb?.url ?? null,
    });
  }
  return { customer: { name: cust.full_name }, orders };
}

// ───────────────────────────────────── feedback ─────────────────────────────────────
async function feedbackRow(q: Queryable, rawToken: string, env: PortalEnv) {
  const now = nowOf(env);
  await enforce(q, `portal:feedback-get:${ipOf(env)}`, 60, 60, now);
  const norm = normalizeCode(String(rawToken ?? ''));
  const row =
    norm.length === 26
      ? (
          await q.query<any>(
            `SELECT f.id, f.order_id, f.rating, f.comment, f.submitted_at, f.expires_at, o.ref FROM feedback f JOIN orders o ON o.id = f.order_id WHERE f.token_hash = $1`,
            [sha256Hex(norm)],
          )
        ).rows[0]
      : undefined;
  if (!row) {
    await enforce(q, `portal:feedback-miss:${ipOf(env)}`, 15, 600, now);
    throw notFound('رابط التقييم');
  }
  return row;
}

export async function getFeedbackForm(db: Db, rawToken: string, env: PortalEnv = {}) {
  const now = nowOf(env);
  const f = await feedbackRow(db, rawToken, env);
  return { orderRef: f.ref as string, submitted: !!f.submitted_at, expired: new Date(f.expires_at) <= now, rating: (f.rating as number | null) ?? null, comment: (f.comment as string | null) ?? null };
}

const cleanComment = (v: unknown) =>
  String(v ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();

/** One rating per delivered order (1–5) with an optional comment; low ratings open a complaint for follow-up. */
export async function submitFeedback(db: Db, rawToken: string, input: { rating: unknown; comment?: unknown }, env: PortalEnv = {}) {
  const now = nowOf(env);
  await enforce(db, `portal:feedback-post:${ipOf(env)}`, 20, 3600, now);
  const rating = typeof input?.rating === 'string' && /^\d+$/.test(input.rating) ? Number(input.rating) : input?.rating;
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) throw badRequest('INVALID_RATING', 'التقييم يجب أن يكون رقماً من 1 إلى 5');
  const comment = cleanComment(input?.comment);
  if (comment.length > 1000) throw badRequest('COMMENT_TOO_LONG', 'التعليق طويل (الحد الأقصى 1000 حرف)');
  const f = await feedbackRow(db, rawToken, env);
  if (f.submitted_at) throw conflict('ALREADY_SUBMITTED', 'تم إرسال التقييم مسبقاً. شكراً لك.');
  if (new Date(f.expires_at) <= now) throw new AppError('FEEDBACK_EXPIRED', 'انتهت صلاحية رابط التقييم.', 410);
  const s = await loadSettings(db);
  const threshold = s.get<number>('portal.low_rating_threshold');

  await db.tx(async (tx) => {
    const upd = await tx.query('UPDATE feedback SET rating = $2, comment = $3, submitted_at = $4 WHERE id = $1 AND submitted_at IS NULL', [f.id, rating, comment || null, now]);
    if (!upd.rowCount) throw conflict('ALREADY_SUBMITTED', 'تم إرسال التقييم مسبقاً. شكراً لك.');
    if (threshold > 0 && rating <= threshold) {
      await tx.query(
        `INSERT INTO exceptions(order_id, type, priority, description)
         SELECT $1, 'complaint', 'high', $2
          WHERE NOT EXISTS (SELECT 1 FROM exceptions WHERE order_id = $1 AND type = 'complaint' AND status = 'open')`,
        [f.order_id, `تقييم منخفض من العميل (${rating}/5)${comment ? `: ${comment.slice(0, 300)}` : ''}`],
      );
    }
    await audit(makeCtx(db, null, { ip: env.ip, now: () => now, tx }), { action: 'portal.feedback', entityType: 'feedback', entityId: f.id, after: { rating } });
  });
  return { ok: true as const };
}
