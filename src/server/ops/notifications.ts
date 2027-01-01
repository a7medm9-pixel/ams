import { D } from '@/lib/money';
import { STAGE_LABEL_AR } from '@/lib/order-status';
import { deriveFeedbackToken, formatTrackingToken, deriveTrackingToken } from '../crypto';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Db, Queryable } from '../db';
import { config } from '../env';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { contains, orderBy, pageOf, paged, Where, isUuid, type PageInput } from '../common';
import { loadOrderFinance } from '../finance/loaders';
import { visibleOrder, scopeOrders } from '../orders/service';
import { waDigits } from '../phone';
import { getSetting } from '../settings';

/**
 * Customer notifications over WhatsApp.
 *  - "whatsapp_link": the system PREPARES the text and a wa.me link; a staff member sends it from their own WhatsApp and then confirms.
 *    The status becomes "sent" only because a person confirmed it — the system cannot know it was delivered.
 *  - "whatsapp_api": automatic sending through a provider (WhatsApp Business Cloud API). Without credentials the row is stored as
 *    "not_configured" — success is never simulated.
 */
export const NOTIFICATION_STATUS_AR = {
  prepared: 'جاهزة للإرسال اليدوي',
  queued: 'في طابور الإرسال',
  sent: 'أُرسلت',
  delivered: 'وصلت',
  read: 'قُرئت',
  failed: 'فشل الإرسال',
  not_configured: 'غير مُرسَلة — مزود واتساب غير مهيّأ',
  cancelled: 'ملغاة',
} as const;

/** Tracking stage → template used for the automatic customer message. */
export const STAGE_TEMPLATE: Record<string, string> = {
  received: 'order_received',
  awaiting_deposit: 'deposit_request',
  confirmed: 'order_confirmed',
  purchased: 'order_purchased',
  origin_received: 'arrived_origin',
  international_transit: 'shipment_departed',
  destination_received: 'arrived_destination',
  out_for_delivery: 'out_for_delivery',
  delivered: 'delivered',
};

// ───────────────────────────────────────── provider ─────────────────────────────────────────
export interface SendResult {
  ok: boolean;
  messageId?: string;
  error?: string;
  retryable?: boolean;
}
export interface WhatsAppProvider {
  readonly name: string;
  configured(): boolean;
  send(toE164: string, body: string): Promise<SendResult>;
}

/** WhatsApp Business Cloud API. Business-initiated messages outside a 24h window need pre-approved templates on the Meta side. */
export const cloudApiProvider: WhatsAppProvider = {
  name: 'whatsapp_cloud_api',
  configured: () => !!process.env.WHATSAPP_PHONE_NUMBER_ID && !!process.env.WHATSAPP_ACCESS_TOKEN,
  async send(to, body) {
    if (!this.configured()) return { ok: false, error: 'مزود واتساب غير مهيّأ' };
    try {
      const res = await fetch(`https://graph.facebook.com/v20.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: waDigits(to), type: 'text', text: { preview_url: true, body } }),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as any;
      if (res.ok && json?.messages?.[0]?.id) return { ok: true, messageId: json.messages[0].id };
      return { ok: false, error: String(json?.error?.message ?? `HTTP ${res.status}`).slice(0, 300), retryable: res.status >= 500 || res.status === 429 };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message.slice(0, 300) : 'خطأ شبكة', retryable: true };
    }
  },
};

let provider: WhatsAppProvider = cloudApiProvider;
export const getWhatsAppProvider = () => provider;
/** Test hook / alternative providers. */
export const setWhatsAppProvider = (p: WhatsAppProvider) => void (provider = p);

// ───────────────────────────────────────── rendering ─────────────────────────────────────────
export const waLink = (phoneE164: string, body: string) => `https://wa.me/${waDigits(phoneE164)}?text=${encodeURIComponent(body)}`;

export function renderTemplate(body: string, vars: Record<string, string | undefined>): string {
  return body.replace(/\{([a-z_]+)\}/g, (_, k: string) => vars[k] ?? '').replace(/[ \t]+\n/g, '\n').trim();
}

const fmtDate = (d: Date | string | null | undefined, tz: string) => (d ? new Intl.DateTimeFormat('ar-SY', { dateStyle: 'medium', timeZone: tz }).format(new Date(d)) : '');

async function loadVars(q: Queryable, orderId: string) {
  const o = (
    await q.query<any>(
      `SELECT o.id, o.ref, o.currency, o.deposit_required::text, o.tracking_token_version, o.eta_from, o.eta_to, o.expected_at, o.derived_status, c.id AS customer_id, c.full_name, c.phone
         FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
      [orderId],
    )
  ).rows[0];
  if (!o) throw notFound('الطلب');
  const tz = await getSetting<string>(q, 'locale.default_timezone');
  const fin = (await loadOrderFinance(q, [orderId])).get(orderId)!;
  const due = (
    await q.query<{ amount_due: string; amount_currency: string }>(
      `SELECT d.amount_due::text, d.amount_currency FROM deliveries d JOIN delivery_items di ON di.delivery_id = d.id JOIN order_items oi ON oi.id = di.order_item_id
        WHERE oi.order_id = $1 AND d.status IN ('assigned','out') ORDER BY d.created_at DESC LIMIT 1`,
      [orderId],
    )
  ).rows[0];
  const feedback = (await q.query('SELECT 1 FROM feedback WHERE order_id = $1', [orderId])).rowCount ? `${config.appUrl}/feedback/${formatTrackingToken(deriveFeedbackToken(orderId))}` : '';
  const money = (v: string | number, cur: string) => `${D(v).toFixed(2)} ${cur}`;
  const eta = o.eta_from && o.eta_to ? `${fmtDate(o.eta_from, tz)} – ${fmtDate(o.eta_to, tz)}` : fmtDate(o.expected_at, tz);
  return {
    customer: { id: o.customer_id as string, phone: o.phone as string, name: o.full_name as string },
    vars: {
      customer_name: o.full_name as string,
      order_ref: o.ref as string,
      tracking_url: `${config.appUrl}/track/${formatTrackingToken(deriveTrackingToken(o.id, o.tracking_token_version))}`,
      feedback_url: feedback,
      deposit_amount: money(o.deposit_required, o.currency),
      amount_due: due ? money(due.amount_due, due.amount_currency) : money(fin.balance.remaining.toString(), o.currency),
      remaining: money(fin.balance.remaining.toString(), o.currency),
      eta,
      status: STAGE_LABEL_AR[o.derived_status as keyof typeof STAGE_LABEL_AR] ?? '',
    } as Record<string, string>,
  };
}

// ───────────────────────────────────────── manual (wa.me) flow ─────────────────────────────────────────
/** Prepares a message for an order; the actor sends it from WhatsApp and then confirms. */
export async function prepareNotification(ctx: Ctx, orderId: string, templateKey: string, opts: { customBody?: string | null } = {}) {
  assertCan(ctx, 'notifications.send');
  if (!isUuid(orderId)) throw notFound('الطلب');
  return inTx(ctx, async (tx, c) => {
    await visibleOrder(c, orderId);
    const t = (await tx.query<{ key: string; body_ar: string; enabled: boolean }>('SELECT key, body_ar, enabled FROM notification_templates WHERE key = $1', [templateKey])).rows[0];
    if (!t || !t.enabled) throw notFound('قالب الرسالة');
    const { customer, vars } = await loadVars(tx, orderId);
    const body = opts.customBody?.trim() ? opts.customBody.trim() : renderTemplate(t.body_ar, vars);
    if (!body) throw badRequest('EMPTY_MESSAGE', 'نص الرسالة فارغ');
    const r = await tx.query<{ id: string }>(
      `INSERT INTO notifications(order_id, customer_id, channel, template_key, to_phone, body, status, prepared_by) VALUES ($1,$2,'whatsapp_link',$3,$4,$5,'prepared',$6) RETURNING id`,
      [orderId, customer.id, templateKey, customer.phone, body, c.actor!.id],
    );
    return { id: r.rows[0].id, body, phone: customer.phone, waUrl: waLink(customer.phone, body) };
  });
}

async function loadNotification(ctx: Ctx, tx: Queryable, id: string) {
  if (!isUuid(id)) throw notFound('الإشعار');
  const n = (await tx.query<any>('SELECT * FROM notifications WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!n) throw notFound('الإشعار');
  if (n.order_id) await visibleOrder(ctx, n.order_id);
  return n;
}

/** The staff member confirms they actually sent the prepared message. */
export async function confirmSent(ctx: Ctx, id: string) {
  assertCan(ctx, 'notifications.send');
  return inTx(ctx, async (tx, c) => {
    const n = await loadNotification(c, tx, id);
    if (['sent', 'delivered', 'read'].includes(n.status)) return { id, status: n.status as string, alreadyApplied: true };
    // a message the automatic channel could not send (not configured / failed) can still be sent by hand from the staff member's own WhatsApp
    if (!['prepared', 'not_configured', 'failed'].includes(n.status)) throw conflict('INVALID_STATE', 'لا يمكن تأكيد إرسال هذه الرسالة في حالتها الحالية');
    await tx.query("UPDATE notifications SET status = 'sent', confirmed_by = $2, sent_at = $3, next_attempt_at = NULL, updated_at = now() WHERE id = $1", [id, c.actor!.id, c.now()]);
    await audit(c, { action: 'notification.confirm_sent', entityType: 'notifications', entityId: id, after: { channel: n.channel, manual: true } });
    return { id, status: 'sent', alreadyApplied: false };
  });
}

/** Puts a failed / not-configured automatic message back in the provider queue (only possible once the provider is configured). */
export async function retryNotification(ctx: Ctx, id: string) {
  assertCan(ctx, 'notifications.send');
  if (!getWhatsAppProvider().configured()) throw unprocessable('PROVIDER_NOT_CONFIGURED', 'مزود واتساب غير مهيّأ — أرسل الرسالة يدوياً أو هيّئ المزود أولاً');
  return inTx(ctx, async (tx, c) => {
    const n = await loadNotification(c, tx, id);
    if (n.channel !== 'whatsapp_api') throw conflict('INVALID_STATE', 'إعادة المحاولة للرسائل التلقائية فقط');
    if (!['failed', 'not_configured'].includes(n.status)) throw conflict('INVALID_STATE', 'لا يمكن إعادة محاولة هذه الرسالة في حالتها الحالية');
    await tx.query("UPDATE notifications SET status = 'queued', attempts = 0, last_error = NULL, next_attempt_at = $2, provider = $3, updated_at = now() WHERE id = $1", [id, c.now(), getWhatsAppProvider().name]);
    return { id, status: 'queued' };
  });
}

export async function cancelNotification(ctx: Ctx, id: string) {
  assertCan(ctx, 'notifications.send');
  return inTx(ctx, async (tx, c) => {
    const n = await loadNotification(c, tx, id);
    if (n.status === 'cancelled') return { id, alreadyApplied: true };
    if (!['prepared', 'queued', 'not_configured', 'failed'].includes(n.status)) throw conflict('INVALID_STATE', 'لا يمكن إلغاء رسالة أُرسلت');
    await tx.query("UPDATE notifications SET status = 'cancelled', updated_at = now() WHERE id = $1", [id]);
    return { id, alreadyApplied: false };
  });
}

export interface NotificationFilters extends PageInput {
  status?: string;
  orderId?: string;
  q?: string;
  sort?: string;
  dir?: string;
}
export async function listNotifications(ctx: Ctx, f: NotificationFilters = {}) {
  const a = ctx.actor;
  if (!a || !(can(a, 'notifications.view') || can(a, 'notifications.send'))) throw forbidden();
  const pg = pageOf(f);
  const w = new Where();
  scopeOrders(ctx, w, 'o');
  if (f.status) w.add('n.status = ?', f.status);
  if (f.orderId) w.add('n.order_id = ?', f.orderId);
  if (f.q?.trim()) w.add('(o.ref ILIKE ? OR n.to_phone ILIKE ? OR n.body ILIKE ?)', contains(f.q), contains(f.q), contains(f.q));
  const from = 'FROM notifications n JOIN orders o ON o.id = n.order_id LEFT JOIN users u ON u.id = n.prepared_by';
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n ${from} ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { created: 'n.created_at' }, 'n.created_at');
  const rows = (
    await q.query<any>(
      `SELECT n.id, n.order_id, o.ref AS order_ref, n.channel, n.template_key, n.to_phone, n.body, n.status, n.provider, n.attempts, n.last_error, n.sent_at, n.created_at, u.full_name AS prepared_by_name
         ${from} ${w.sql} ORDER BY ${order}, n.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows.map((r) => ({ ...r, statusLabel: NOTIFICATION_STATUS_AR[r.status as keyof typeof NOTIFICATION_STATUS_AR], waUrl: ['prepared', 'not_configured', 'failed'].includes(r.status) ? waLink(r.to_phone, r.body) : null }));
  return paged(rows, total, pg);
}

export async function listTemplates(ctx: Ctx) {
  assertCan(ctx, ['notifications.view', 'notifications.send', 'settings.manage']);
  return (await reader(ctx).query<any>('SELECT key, name_ar, event_key, body_ar, body_en, enabled FROM notification_templates ORDER BY key')).rows;
}

export async function updateTemplate(ctx: Ctx, key: string, patch: { bodyAr?: string; enabled?: boolean }) {
  assertCan(ctx, 'settings.manage');
  if (patch.bodyAr !== undefined && (!patch.bodyAr.trim() || patch.bodyAr.length > 1000)) throw badRequest('INVALID_BODY', 'نص القالب غير صالح');
  return inTx(ctx, async (tx, c) => {
    const r = await tx.query('UPDATE notification_templates SET body_ar = COALESCE($2, body_ar), enabled = COALESCE($3, enabled), updated_at = now(), updated_by = $4 WHERE key = $1', [key, patch.bodyAr?.trim() ?? null, patch.enabled ?? null, c.actor!.id]);
    if (!r.rowCount) throw notFound('القالب');
    await audit(c, { action: 'notification_template.update', entityType: 'notification_templates', entityId: key, after: patch });
    return { key };
  });
}

// ───────────────────────────────────────── automatic flow ─────────────────────────────────────────
export interface AutoNotifyStats {
  created: number;
  mode: 'api_queued' | 'api_not_configured' | 'manual_prepared';
}

/**
 * Turns new PUBLIC tracking events into customer notifications — ONE message per (order, stage), however many partial
 * "n of m units reached" events the stage produces (`dedupe_key = stage:<order>:<stage>`). "delivered" is only announced
 * once the whole order is delivered.
 *  - auto sending ON + provider configured  → queued for the provider
 *  - auto sending ON + not configured       → stored as "not_configured" (visible, never reported as sent)
 *  - auto sending OFF                       → prepared for manual wa.me sending
 * Only events from the last `sinceHours` are considered, so switching automation on never floods customers with old news.
 */
export async function processTrackingEvents(db: Db, now = new Date(), sinceHours = 72): Promise<AutoNotifyStats> {
  return db.tx(async (tx) => {
    const auto = await getSetting<boolean>(tx, 'notifications.auto_whatsapp');
    const events = await getSetting<string[]>(tx, 'notifications.events');
    const configured = getWhatsAppProvider().configured();
    const mode: AutoNotifyStats['mode'] = auto ? (configured ? 'api_queued' : 'api_not_configured') : 'manual_prepared';
    const rows = (
      await tx.query<{ id: number; order_id: string; status_key: string }>(
        `SELECT DISTINCT ON (te.order_id, te.status_key) te.id, te.order_id, te.status_key
           FROM tracking_events te JOIN orders o ON o.id = te.order_id
          WHERE te.visibility = 'public' AND te.source = 'system' AND te.created_at > $1 AND te.status_key = ANY($2::text[])
            AND NOT o.is_draft AND o.cancelled_at IS NULL
            AND (te.status_key <> 'delivered' OR te.qty_reached = te.qty_total)
            -- the deposit entered with the order itself is not asked for again while it is being confirmed
            AND (te.status_key <> 'awaiting_deposit' OR o.deposit_required >
                 COALESCE((SELECT SUM(p.credited_amount * p.effect_sign) FROM payments p WHERE p.order_id = o.id AND p.status IN ('approved', 'pending')), 0))
            AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'stage:' || te.order_id::text || ':' || te.status_key)
          ORDER BY te.order_id, te.status_key, te.id`,
        [new Date(now.getTime() - sinceHours * 3600_000), events],
      )
    ).rows.sort((a, b) => a.id - b.id);
    let created = 0;
    for (const e of rows) {
      const tpl = STAGE_TEMPLATE[e.status_key];
      if (!tpl) continue;
      const t = (await tx.query<{ body_ar: string; enabled: boolean }>('SELECT body_ar, enabled FROM notification_templates WHERE key = $1', [tpl])).rows[0];
      if (!t?.enabled) continue;
      const { customer, vars } = await loadVars(tx, e.order_id);
      const status = auto ? (configured ? 'queued' : 'not_configured') : 'prepared';
      const channel = auto ? 'whatsapp_api' : 'whatsapp_link';
      const r = await tx.query(
        `INSERT INTO notifications(order_id, customer_id, channel, template_key, to_phone, body, status, provider, next_attempt_at, dedupe_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (dedupe_key) DO NOTHING`,
        [e.order_id, customer.id, channel, tpl, customer.phone, renderTemplate(t.body_ar, vars), status, auto ? getWhatsAppProvider().name : null, status === 'queued' ? now : null, `stage:${e.order_id}:${e.status_key}`],
      );
      created += r.rowCount ?? 0;
    }
    return { created, mode };
  });
}

const MAX_ATTEMPTS = 5;
/** Sends queued messages through the provider; a message is "sent" only when the provider accepted it. */
export async function processQueue(db: Db, now = new Date(), limit = 20) {
  const prov = getWhatsAppProvider();
  const ids = (
    await db.query<{ id: string }>(
      `SELECT id FROM notifications WHERE channel = 'whatsapp_api' AND status IN ('queued','failed') AND attempts < $2 AND (next_attempt_at IS NULL OR next_attempt_at <= $1) ORDER BY created_at LIMIT $3`,
      [now, MAX_ATTEMPTS, limit],
    )
  ).rows.map((r) => r.id);
  const out = { sent: 0, failed: 0, notConfigured: 0 };
  for (const id of ids) {
    await db.tx(async (tx) => {
      const n = (await tx.query<any>("SELECT * FROM notifications WHERE id = $1 AND status IN ('queued','failed') FOR UPDATE SKIP LOCKED", [id])).rows[0];
      if (!n) return;
      if (!prov.configured()) {
        await tx.query("UPDATE notifications SET status = 'not_configured', last_error = 'مزود واتساب غير مهيّأ', updated_at = now() WHERE id = $1", [id]);
        out.notConfigured++;
        return;
      }
      const r = await prov.send(n.to_phone, n.body);
      if (r.ok) {
        await tx.query("UPDATE notifications SET status = 'sent', provider = $2, provider_message_id = $3, attempts = attempts + 1, sent_at = $4, last_error = NULL, next_attempt_at = NULL, updated_at = now() WHERE id = $1", [id, prov.name, r.messageId ?? null, now]);
        out.sent++;
      } else {
        const attempts = n.attempts + 1;
        const final = attempts >= MAX_ATTEMPTS || r.retryable === false;
        await tx.query("UPDATE notifications SET status = 'failed', attempts = $2, last_error = $3, next_attempt_at = $4, updated_at = now() WHERE id = $1", [id, final ? MAX_ATTEMPTS : attempts, r.error ?? 'فشل', final ? null : new Date(now.getTime() + 2 ** attempts * 60_000)]);
        out.failed++;
      }
    });
  }
  return out;
}

/** What the admin screen shows about the automatic channel — honest about whether anything can really be sent. */
export async function whatsappStatus(ctx: Ctx) {
  assertCan(ctx, ['notifications.view', 'settings.manage']);
  const q = reader(ctx);
  return {
    provider: getWhatsAppProvider().name,
    configured: getWhatsAppProvider().configured(),
    autoEnabled: await getSetting<boolean>(q, 'notifications.auto_whatsapp'),
    events: await getSetting<string[]>(q, 'notifications.events'),
  };
}

export { unprocessable };
