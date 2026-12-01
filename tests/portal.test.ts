import { beforeAll, describe, expect, it } from 'vitest';
import { deriveFeedbackToken, deriveTrackingToken, formatTrackingToken } from '@/server/crypto';
import {
  customerSession,
  endCustomerSession,
  getFeedbackForm,
  getOtpProvider,
  myOrders,
  otpStatus,
  requestOtp,
  setOtpProvider,
  submitFeedback,
  trackByToken,
  verifyOtp,
  type OtpProvider,
} from '@/server/portal';
import { setSetting } from '@/server/settings';
import { world, type World } from './helpers';
import { buy, deliverFully, mkOrder, mkSupplier, receive } from './flow-helpers';

let w: World;
let supplier: string;
let seqIp = 0;
const ip = () => `10.0.0.${++seqIp}`;
const one = async <T = any>(sql: string, p: unknown[] = []) => (await w.db.query<T>(sql, p)).rows[0];
const tokenOf = (orderId: string, v = 1) => formatTrackingToken(deriveTrackingToken(orderId, v));
const phoneOf = async (customerId: string) => (await one<{ phone: string }>('SELECT phone FROM customers WHERE id = $1', [customerId])).phone;

function fakeOtp() {
  const sent: { to: string; code: string }[] = [];
  const st = { mode: 'ok' as 'ok' | 'fail' };
  const provider: OtpProvider = {
    name: 'fake',
    configured: () => true,
    async send(to, code) {
      sent.push({ to, code });
      return st.mode === 'ok' ? { ok: true, providerRef: 'fake-1' } : { ok: false, error: 'provider down', retryable: true };
    },
  };
  return { provider, sent, st };
}

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
}, 120_000);

describe('public tracking by secret code', () => {
  it('shows only customer-safe fields; internal events and money details never appear', async () => {
    const o = await mkOrder(w, { name: 'سعاد الحلبي', items: [{ qty: 3, sell: '40', name: 'سماعة بلوتوث' }], deposit: '30' });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 3, cost: '17.77' }]);
    await w.db.query("INSERT INTO tracking_events(order_id, status_key, visibility, title, note, source) VALUES ($1,'note','internal','x','ملاحظة داخلية سرية','staff')", [o.orderId]);
    await w.db.query("INSERT INTO tracking_events(order_id, status_key, visibility, title, note, source) VALUES ($1,'note','public','تحديث','سيصلك الطلب عبر المندوب','staff')", [o.orderId]);

    const t = await trackByToken(w.db, tokenOf(o.orderId), { ip: ip() });
    expect(t.ref).toBe(o.ref);
    expect(t.status).toBe('purchased');
    expect(t.statusLabel).toBe('تم شراء منتجاتك');
    // product names stay behind phone verification by default (§4): the public link shows quantities only
    expect(t.items).toEqual([{ name: null, qty: 3, cancelled: 0, returned: 0, delivered: 0 }]);
    expect(t.itemNamesShown).toBe(false);
    expect(JSON.stringify(t)).not.toContain('سماعة بلوتوث');
    expect(t.paymentStatus).toBe('partial');
    expect(t.governorate).toBeNull(); // hidden unless the setting is on
    expect(t.timeline.map((x) => x.statusKey)).toEqual(expect.arrayContaining(['received', 'confirmed', 'purchased']));
    expect(t.timeline.some((x) => x.note === 'سيصلك الطلب عبر المندوب')).toBe(true);
    const json = JSON.stringify(t);
    expect(json).not.toContain('ملاحظة داخلية سرية');
    expect(json).not.toContain('17.77');
    expect(json).not.toContain(await phoneOf(o.customerId));
    expect(json).not.toContain('سعاد');
    expect(json).not.toMatch(/cost|profit|commission|supplier|phone|sales|internal|margin/i);

    await setSetting(w.admin, 'tracking.show_item_names', true, 'اختبار');
    const named = await trackByToken(w.db, tokenOf(o.orderId), { ip: ip() });
    expect(named.items).toEqual([{ name: 'سماعة بلوتوث', qty: 3, cancelled: 0, returned: 0, delivered: 0 }]);
    expect(named.itemNamesShown).toBe(true);
    await setSetting(w.admin, 'tracking.show_item_names', false, 'اختبار');

    await setSetting(w.admin, 'tracking.show_governorate', true, 'اختبار');
    expect((await trackByToken(w.db, tokenOf(o.orderId), { ip: ip() })).governorate).toBe('دمشق');
    await setSetting(w.admin, 'tracking.show_governorate', false, 'اختبار');
  });

  it('accepts the code in any case / separators / look-alike letters, and rejects wrong codes, drafts and rotated links', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
    const good = tokenOf(o.orderId);
    expect((await trackByToken(w.db, good.toLowerCase().replace(/-/g, ' '), { ip: ip() })).ref).toBe(o.ref);
    await expect(trackByToken(w.db, 'ABCDE-FGHJK-MNPQR-STVWX-YZ012-3', { ip: ip() })).rejects.toMatchObject({ status: 404 });
    await expect(trackByToken(w.db, '', { ip: ip() })).rejects.toMatchObject({ status: 404 });
    await expect(trackByToken(w.db, "x' OR '1'='1", { ip: ip() })).rejects.toMatchObject({ status: 404 });
    // a draft order is not trackable
    await w.db.query('UPDATE orders SET is_draft = true WHERE id = $1', [o.orderId]);
    await expect(trackByToken(w.db, good, { ip: ip() })).rejects.toMatchObject({ status: 404 });
    await w.db.query('UPDATE orders SET is_draft = false WHERE id = $1', [o.orderId]);
    // rotating the version invalidates the old link
    const v2 = deriveTrackingToken(o.orderId, 2);
    const { trackingTokenHash } = await import('@/server/crypto');
    await w.db.query('UPDATE orders SET tracking_token_version = 2, tracking_token_hash = $2 WHERE id = $1', [o.orderId, trackingTokenHash(v2)]);
    await expect(trackByToken(w.db, good, { ip: ip() })).rejects.toMatchObject({ status: 404 });
    expect((await trackByToken(w.db, formatTrackingToken(v2), { ip: ip() })).ref).toBe(o.ref);
  });

  it('probing is throttled per IP', async () => {
    const attacker = ip();
    for (let i = 0; i < 15; i++) await expect(trackByToken(w.db, `AAAAA-BBBBB-CCCCC-DDDDD-E${i}`, { ip: attacker })).rejects.toMatchObject({ status: 404 });
    await expect(trackByToken(w.db, 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE-F', { ip: attacker })).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    // another visitor is not affected
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
    expect((await trackByToken(w.db, tokenOf(o.orderId), { ip: ip() })).ref).toBe(o.ref);
  });

  it('partial arrival: one row per stage with the latest count; "partial" turns off when everything arrived', async () => {
    const o = await mkOrder(w, { items: [{ qty: 3, sell: '25' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 3, cost: '10' }]);
    await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    let t = await trackByToken(w.db, tokenOf(o.orderId), { ip: ip() });
    let row = t.timeline.filter((x) => x.statusKey === 'origin_received');
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ qtyReached: 1, qtyTotal: 3, partial: true, label: 'وصل إلى مستودعنا' });
    await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 2 }]);
    t = await trackByToken(w.db, tokenOf(o.orderId), { ip: ip() });
    row = t.timeline.filter((x) => x.statusKey === 'origin_received');
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ qtyReached: 3, qtyTotal: 3, partial: false });
    expect(row[0].firstAt <= row[0].at).toBe(true);
    // chronological order
    const times = t.timeline.map((x) => x.firstAt);
    expect([...times].sort()).toEqual(times);
  });

  it('a delivered order exposes no ETA, the delivered date and the feedback link; payment wording is customer-safe', async () => {
    const x = await deliverFully(w, { sell: '60', cost: '20', supplierId: supplier, deposit: '60' });
    const t = await trackByToken(w.db, tokenOf(x.orderId), { ip: ip() });
    expect(t.status).toBe('delivered');
    expect(t.eta).toEqual({ from: null, to: null, at: null });
    expect(t.deliveredAt).not.toBeNull();
    expect(t.paymentLabel).toBe('مدفوع بالكامل');
    expect(t.items[0]).toMatchObject({ qty: 1, delivered: 1 });
    expect(t.feedback).toMatchObject({ submitted: false, expired: false });
    expect(t.feedback!.url).toBe(`/feedback/${formatTrackingToken(deriveFeedbackToken(x.orderId))}`);
  });
});

describe('OTP login and "my orders"', () => {
  it('without a configured provider the service says so — no code is generated, shown or pretended sent', async () => {
    expect(otpStatus()).toEqual({ provider: 'whatsapp_template', configured: false });
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
    await expect(requestOtp(w.db, { phone: await phoneOf(o.customerId) }, { ip: ip() })).rejects.toMatchObject({ code: 'OTP_NOT_CONFIGURED', status: 503 });
    expect((await one<{ n: number }>('SELECT count(*)::int AS n FROM otp_challenges')).n).toBe(0);
    await expect(requestOtp(w.db, { phone: 'abc' }, { ip: ip() })).rejects.toMatchObject({ code: 'INVALID_PHONE' });
  });

  it('known and unknown numbers get the same answer; the code only goes to the provider, never back to the caller', async () => {
    const fake = fakeOtp();
    setOtpProvider(fake.provider);
    try {
      expect(getOtpProvider().name).toBe('fake');
      const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
      const phone = await phoneOf(o.customerId);
      const a = await requestOtp(w.db, { phone }, { ip: ip() });
      const b = await requestOtp(w.db, { phone: '+963944000999' }, { ip: ip() });
      expect(a).toEqual(b);
      expect(a).toEqual({ status: 'sent_if_registered', expiresInSec: 300, resendAfterSec: 60 });
      expect(JSON.stringify(a)).not.toMatch(/\d{6}/);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0].to).toBe(phone);
      expect(fake.sent[0].code).toMatch(/^\d{6}$/);
      // only the hash is stored
      const ch = await one<{ code_hash: string }>('SELECT code_hash FROM otp_challenges WHERE phone = $1', [phone]);
      expect(ch.code_hash).not.toContain(fake.sent[0].code);
      expect((await one<{ n: number }>('SELECT count(*)::int AS n FROM otp_challenges WHERE phone = $1', ['+963944000999'])).n).toBe(0);
      // resend cooldown behaves the same for both
      await expect(requestOtp(w.db, { phone }, { ip: ip() })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      await expect(requestOtp(w.db, { phone: '+963944000999' }, { ip: ip() })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    } finally {
      setOtpProvider(null);
    }
  });

  it('wrong codes burn attempts and lock the challenge; a new request invalidates the previous code; expiry is enforced', async () => {
    const fake = fakeOtp();
    setOtpProvider(fake.provider);
    try {
      const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
      const phone = await phoneOf(o.customerId);
      const t0 = new Date('2030-01-01T10:00:00Z');
      const at = (sec: number) => ({ ip: ip(), now: new Date(t0.getTime() + sec * 1000) });

      await requestOtp(w.db, { phone }, at(0));
      const first = fake.sent.at(-1)!.code;
      await expect(verifyOtp(w.db, { phone, code: first === '000000' ? '111111' : '000000' }, at(5))).rejects.toMatchObject({ code: 'OTP_INVALID', details: { attemptsLeft: 4 } });
      // a second code replaces the first
      await requestOtp(w.db, { phone }, at(70));
      const second = fake.sent.at(-1)!.code;
      if (second !== first) await expect(verifyOtp(w.db, { phone, code: first }, at(75))).rejects.toMatchObject({ code: 'OTP_INVALID' });
      // 5 wrong guesses lock it: even the right code no longer works
      const wrong = second === '123456' ? '654321' : '123456';
      for (let i = 0; i < 5; i++) await expect(verifyOtp(w.db, { phone, code: wrong }, at(80 + i))).rejects.toMatchObject({ code: 'OTP_INVALID' });
      await expect(verifyOtp(w.db, { phone, code: second }, at(90))).rejects.toMatchObject({ code: 'OTP_INVALID', details: { attemptsLeft: 0 } });

      // expiry (5 minutes)
      await requestOtp(w.db, { phone }, at(200));
      const third = fake.sent.at(-1)!.code;
      await expect(verifyOtp(w.db, { phone, code: third }, at(200 + 301))).rejects.toMatchObject({ code: 'OTP_INVALID' });
      // malformed codes are rejected without touching the database
      await expect(verifyOtp(w.db, { phone, code: '12ab' }, at(600))).rejects.toMatchObject({ code: 'OTP_INVALID' });
    } finally {
      setOtpProvider(null);
    }
  });

  it('a provider failure invalidates the unsent code and reports the failure honestly', async () => {
    const fake = fakeOtp();
    fake.st.mode = 'fail';
    setOtpProvider(fake.provider);
    try {
      const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
      const phone = await phoneOf(o.customerId);
      await expect(requestOtp(w.db, { phone }, { ip: ip() })).rejects.toMatchObject({ code: 'OTP_SEND_FAILED', status: 502 });
      await expect(verifyOtp(w.db, { phone, code: fake.sent[0].code }, { ip: ip() })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    } finally {
      setOtpProvider(null);
    }
  });

  it('a verified phone gets a session (stored hashed, expiring, revocable) and sees only its own orders with their balances', async () => {
    const fake = fakeOtp();
    setOtpProvider(fake.provider);
    try {
      const a = await mkOrder(w, { name: 'رنا', items: [{ qty: 1, sell: '100' }], deposit: '30' });
      const b = await mkOrder(w, { name: 'غيرها', items: [{ qty: 1, sell: '77' }] });
      const phone = await phoneOf(a.customerId);
      const t0 = new Date('2031-05-05T08:00:00Z');
      await requestOtp(w.db, { phone }, { ip: ip(), now: t0 });
      const s = await verifyOtp(w.db, { phone, code: fake.sent.at(-1)!.code }, { ip: ip(), now: new Date(t0.getTime() + 20_000) });
      expect(s.token.length).toBeGreaterThan(30);
      expect(s.expiresAt.getTime()).toBe(t0.getTime() + 20_000 + 12 * 3600_000);
      const stored = await one<{ token_hash: string }>('SELECT token_hash FROM customer_sessions ORDER BY created_at DESC LIMIT 1');
      expect(stored.token_hash).not.toBe(s.token);

      const sess = await customerSession(w.db, s.token, new Date(t0.getTime() + 3600_000));
      expect(sess).toMatchObject({ phone });
      expect(await customerSession(w.db, s.token, new Date(t0.getTime() + 13 * 3600_000))).toBeNull(); // expired
      expect(await customerSession(w.db, 'x'.repeat(40), t0)).toBeNull();
      expect(await customerSession(w.db, null, t0)).toBeNull();

      const mine = await myOrders(w.db, sess!, { now: t0 });
      expect(mine.customer).toEqual({ name: 'رنا' });
      expect(mine.orders.map((x) => x.ref)).toEqual([a.ref]);
      expect(mine.orders[0]).toMatchObject({ itemsCount: 1, status: 'confirmed', paymentStatus: 'partial', money: { currency: 'USD', total: '100.00', paid: '30.00', remaining: '70.00', credit: '0.00' } });
      expect(mine.orders[0].trackUrl).toBe(`/track/${tokenOf(a.orderId)}`);
      // after verification the customer sees the product names withheld from the public link (no prices per line, no costs)
      expect(mine.orders[0].items).toEqual([{ name: expect.any(String), qty: 1, cancelled: 0, returned: 0, delivered: 0 }]);
      expect(mine.orders[0].items[0].name).toBeTruthy();
      expect(JSON.stringify(mine)).not.toContain(b.ref);

      await endCustomerSession(w.db, s.token);
      expect(await customerSession(w.db, s.token, new Date(t0.getTime() + 3600_000))).toBeNull();
      const audit = await one<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'portal.login'");
      expect(audit.n).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(await w.db.query("SELECT after FROM audit_logs WHERE action = 'portal.login'"))).not.toContain(phone);
    } finally {
      setOtpProvider(null);
    }
  });
});

describe('post-delivery feedback', () => {
  let delivered: Awaited<ReturnType<typeof deliverFully>>;
  const link = () => formatTrackingToken(deriveFeedbackToken(delivered.orderId));
  beforeAll(async () => {
    delivered = await deliverFully(w, { sell: '45', cost: '15', supplierId: supplier });
  });

  it('validates the rating, accepts one submission and shows it afterwards', async () => {
    const form = await getFeedbackForm(w.db, link(), { ip: ip() });
    expect(form).toMatchObject({ orderRef: delivered.ref, submitted: false, expired: false, rating: null });
    for (const bad of [0, 6, 3.5, 'abc', null, undefined, -1, NaN]) {
      await expect(submitFeedback(w.db, link(), { rating: bad }, { ip: ip() })).rejects.toMatchObject({ code: 'INVALID_RATING' });
    }
    await expect(submitFeedback(w.db, link(), { rating: 4, comment: 'x'.repeat(1001) }, { ip: ip() })).rejects.toMatchObject({ code: 'COMMENT_TOO_LONG' });
    await expect(submitFeedback(w.db, 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE-F', { rating: 4 }, { ip: ip() })).rejects.toMatchObject({ status: 404 });

    await submitFeedback(w.db, link(), { rating: '5', comment: '  شكراً لكم\u0000  ' }, { ip: ip() });
    const after = await getFeedbackForm(w.db, link(), { ip: ip() });
    expect(after).toMatchObject({ submitted: true, rating: 5, comment: 'شكراً لكم' });
    await expect(submitFeedback(w.db, link(), { rating: 1 }, { ip: ip() })).rejects.toMatchObject({ code: 'ALREADY_SUBMITTED', status: 409 });
    // a good rating opens no complaint, and the tracking page stops offering the link
    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM exceptions WHERE order_id = $1 AND type = 'complaint'", [delivered.orderId])).n).toBe(0);
    expect((await trackByToken(w.db, tokenOf(delivered.orderId), { ip: ip() })).feedback).toEqual({ submitted: true, expired: false, url: null });
  });

  it('a low rating opens one complaint for follow-up (configurable); an expired link is refused', async () => {
    const a = await deliverFully(w, { sell: '45', cost: '15', supplierId: supplier });
    const la = formatTrackingToken(deriveFeedbackToken(a.orderId));
    await submitFeedback(w.db, la, { rating: 1, comment: 'التغليف سيئ' }, { ip: ip() });
    const ex = await w.db.query("SELECT status, priority, description FROM exceptions WHERE order_id = $1 AND type = 'complaint'", [a.orderId]);
    expect(ex.rows).toHaveLength(1);
    expect(ex.rows[0]).toMatchObject({ status: 'open', priority: 'high' });
    expect(ex.rows[0].description).toContain('التغليف سيئ');

    await setSetting(w.admin, 'portal.low_rating_threshold', 0, 'اختبار');
    const b = await deliverFully(w, { sell: '45', cost: '15', supplierId: supplier });
    await submitFeedback(w.db, formatTrackingToken(deriveFeedbackToken(b.orderId)), { rating: 1 }, { ip: ip() });
    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM exceptions WHERE order_id = $1 AND type = 'complaint'", [b.orderId])).n).toBe(0);
    await setSetting(w.admin, 'portal.low_rating_threshold', 2, 'اختبار');

    const c = await deliverFully(w, { sell: '45', cost: '15', supplierId: supplier });
    await w.db.query("UPDATE feedback SET expires_at = now() - interval '1 day' WHERE order_id = $1", [c.orderId]);
    const lc = formatTrackingToken(deriveFeedbackToken(c.orderId));
    expect(await getFeedbackForm(w.db, lc, { ip: ip() })).toMatchObject({ expired: true });
    await expect(submitFeedback(w.db, lc, { rating: 5 }, { ip: ip() })).rejects.toMatchObject({ code: 'FEEDBACK_EXPIRED', status: 410 });
  });

  it('the rating link of an undelivered order does not exist', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '10' }] });
    await expect(getFeedbackForm(w.db, formatTrackingToken(deriveFeedbackToken(o.orderId)), { ip: ip() })).rejects.toMatchObject({ status: 404 });
  });
});
