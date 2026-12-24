import type { Db } from '../db';
import { handle } from '../api/dispatch';
import { makeCtx } from '../ctx';
import { loadActor } from '../rbac';
import { createInitialAdmin, createUser, generatePassword, setUserScopes } from '../team/service';
import { closeShipment } from '../logistics/shipments';
import { cancelOrder, decideAdjustment } from '../orders/service';
import { decideOrder, reviewOrder } from '../portal';
import { createTask } from '../ops/tasks';
import { tick } from '../ops/tick';

/**
 * DEMO DATA — for trials, training and development only. Never run it against a real company database.
 *
 * Everything goes through the same public API the screens use (one logged-in "browser" per demo user), so the
 * result is exactly what real staff would have produced: real order numbers, payments awaiting approval, purchases,
 * labelled packages, a grouped UAE shipment, an individually-costed China shipment, deliveries, cash held by couriers,
 * a courier settlement and a financially closed shipment.
 *
 * Nothing is fabricated about the company: names are invented, phone numbers are the reserved-looking 0944 55 5xxx range,
 * and no external service is ever "simulated" (no OTP, no WhatsApp sending).
 * Passwords are random, returned once, and every demo user must change theirs at the first login.
 */

type J = any;

export interface DemoCredential {
  username: string;
  fullName: string;
  role: string;
  password: string;
}
export interface DemoResult {
  credentials: DemoCredential[];
  stats: Record<string, number>;
  warnings: string[];
}
export interface DemoOptions {
  log?: (msg: string) => void;
  /** when false the demo users are NOT forced to change their password at first login (never use outside throw-away dev data) */
  forcePasswordChange?: boolean;
}

// ───────────────────────────── in-process browser ─────────────────────────────
const ORIGIN = () => process.env.APP_URL?.replace(/\/$/, '') || 'http://localhost:3000';

class ApiFail extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

class Browser {
  jar = new Map<string, string>();
  constructor(private db: Db, private ip: string, public label: string) {}

  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, query?: Record<string, string | number | boolean | undefined>): Promise<J> {
    const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : '';
    const h: Record<string, string> = { 'sec-fetch-site': 'same-origin', origin: ORIGIN(), 'user-agent': 'ams-demo-seed', 'x-forwarded-for': this.ip, ...headers };
    const ck = [...this.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
    if (ck) h.cookie = ck;
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await handle(new Request(`${ORIGIN()}/api/v1${path}${qs}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), { db: this.db });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = decodeURIComponent(pair.slice(i + 1));
      if (/Max-Age=0/i.test(sc) || value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const json = (res.headers.get('content-type') ?? '').includes('application/json') ? JSON.parse(await res.text()) : null;
    if (res.status >= 400 || (json && json.ok === false)) {
      const e = json?.error ?? {};
      throw new ApiFail(res.status, e.code ?? 'HTTP_' + res.status, `${this.label}: ${method} ${path} → ${res.status} ${e.code ?? ''} ${e.message ?? ''} ${e.details ? JSON.stringify(e.details).slice(0, 300) : ''}`);
    }
    return json?.data;
  }
  get = (p: string, q?: Record<string, string | number | boolean | undefined>) => this.call('GET', p, undefined, {}, q);
  post = (p: string, b: unknown = {}, key?: string) => this.call('POST', p, b, key ? { 'idempotency-key': key } : {});
}

// ───────────────────────────── scenario data ─────────────────────────────
interface Item { name: string; qty: number; sell: number; cost: number }
type Stage = 'none' | 'purchased' | 'late_purchase' | 'received' | 'shipped' | 'out' | 'delivered' | 'partial' | 'failed';
interface Lot { items: Item[]; stage: Stage; ship?: string; courier?: 0 | 1; cur?: 'USD' | 'SYP' }
type Pre = 'draft' | 'awaiting' | 'pending_dep' | 'confirmed' | 'cancelled' | 'cancelled_confirmed';
interface Sc {
  sales: 0 | 1;
  cust: number;
  cc: 'AE' | 'CN';
  method: 'fast' | 'slow';
  ago: number; // days since the order was created
  dd?: number; // days from creation to delivery (for delivered orders)
  pre: Pre;
  dep?: 'third' | 'full' | 'none';
  depCur?: 'USD' | 'SYP';
  lots: Lot[];
  note?: string;
}

const L = (stage: Stage, ship: string | undefined, ...items: Item[]): Lot => ({ items, stage, ship });
const I = (name: string, qty: number, sell: number, cost: number): Item => ({ name, qty, sell, cost });

// AE costs are AED, CN costs are CNY
const WATCH = (q = 1) => I('ساعة ذكية', q, 100, 240);
const BUDS = (q = 1) => I('سماعات لاسلكية', q, 45, 110);
const PERFUME = (q = 1) => I('عطر فاخر 100 مل', q, 80, 190);
const PHONE = (q = 1) => I('هاتف ذكي 128GB', q, 420, 1350);
const BAG = (q = 1) => I('حقيبة يد جلدية', q, 95, 260);
const ROBOT = (q = 1) => I('مكنسة روبوت', q, 260, 780);
const CHARGER = (q = 1) => I('شاحن سريع 65W', q, 25, 55);
const MAKEUP = (q = 1) => I('طقم مكياج', q, 60, 150);
const SHADES = (q = 1) => I('نظارة شمسية', q, 70, 180);
const BLENDER = (q = 1) => I('خلاط كهربائي', q, 50, 130);
const KIDS = (q = 1) => I('ملابس أطفال (طقم)', q, 35, 150);
const PHONEACC = (q = 1) => I('إكسسوارات هاتف', q, 15, 40);
const TOYS = (q = 1) => I('ألعاب تعليمية', q, 40, 160);
const KITCHEN = (q = 1) => I('أدوات مطبخ (طقم)', q, 55, 230);
const LED = (q = 1) => I('إضاءة ليد للمنزل', q, 30, 110);
const BACKPACK = (q = 1) => I('حقيبة ظهر', q, 38, 140);
const SHOES = (q = 1) => I('أحذية رياضية', q, 65, 280);
const CAM = (q = 1) => I('كاميرا مراقبة', q, 52, 200);
const DECOR = (q = 1) => I('ديكور منزلي', q, 45, 170);

const CUSTOMERS = [
  ['سامر العلي', 'دمشق', 'المزة — شارع الجلاء'], ['ليلى حداد', 'ريف دمشق', 'جرمانا'], ['محمد الخطيب', 'حلب', 'الفرقان'],
  ['رنا ديب', 'دمشق', 'أبو رمانة'], ['أحمد قنواتي', 'حمص', 'الحمرا'], ['هدى سليمان', 'اللاذقية', 'الزراعة'],
  ['خالد منصور', 'دمشق', 'المالكي'], ['نور الحلبي', 'ريف دمشق', 'دوما'], ['يوسف درويش', 'حماة', 'حي الشرقية'],
  ['دعاء الشامي', 'دمشق', 'الميدان'], ['عمر زيدان', 'طرطوس', 'الكورنيش'], ['ريم كحّالة', 'دمشق', 'كفرسوسة'],
  ['باسل نجار', 'حلب', 'الشهباء'], ['مرح عيسى', 'دمشق', 'باب توما'],
] as const;

/** Shipments: grouped (UAE: shared costs owned by the shipment) vs individual (China: costs owned by each order). */
interface ShipDef {
  cc: 'AE' | 'CN';
  method: 'fast' | 'slow';
  cost: 'grouped' | 'individual';
  status: 'draft' | 'confirmed' | 'departed' | 'arrived' | 'received';
  customs?: boolean;
  etaDays: number; // expected arrival relative to today (negative = already late)
  expenses?: [cat: string, amount: number, cur: 'AED' | 'USD' | 'CNY'][];
  close?: boolean;
  carrier: string;
}
const cn = (status: ShipDef['status'], etaDays: number, usd: number, method: 'fast' | 'slow' = 'slow'): ShipDef => ({
  cc: 'CN', method, cost: 'individual', status, customs: true, etaDays, carrier: method === 'fast' ? 'ناقل تجريبي — جوّي' : 'ناقل تجريبي — بحري',
  expenses: [['intl_shipping', usd, 'USD'], ['customs', 12, 'USD']],
});
const SHIPMENTS: Record<string, ShipDef> = {
  'AE-1': { cc: 'AE', method: 'fast', cost: 'grouped', status: 'received', etaDays: -9, carrier: 'ناقل تجريبي — برّي/جوّي', expenses: [['intl_shipping', 450, 'AED'], ['customs', 120, 'AED'], ['origin_handling', 80, 'AED']], close: true },
  'AE-2': { cc: 'AE', method: 'fast', cost: 'grouped', status: 'departed', etaDays: -2, carrier: 'ناقل تجريبي — برّي/جوّي', expenses: [['intl_shipping', 380, 'AED']] },
  'AE-3': { cc: 'AE', method: 'slow', cost: 'grouped', status: 'confirmed', etaDays: 12, carrier: 'ناقل تجريبي — بحري/برّي' },
  // China orders are independent: one shipment per order, its whole cost belongs to that single order (individual costing)
  'CN-A': cn('received', -12, 38), 'CN-B': cn('received', -6, 44), 'CN-C': cn('received', -5, 52), 'CN-D': cn('received', -5, 36), 'CN-E': cn('received', -7, 60),
  'CN-F': cn('departed', 6, 55, 'fast'), 'CN-G': cn('departed', 7, 41, 'fast'),
};

const SCENARIOS: Sc[] = [
  // ── drafts / awaiting deposit / deposit waiting for approval
  { sales: 0, cust: 0, cc: 'AE', method: 'fast', ago: 0, pre: 'draft', lots: [L('none', undefined, WATCH(), CHARGER(2))] },
  { sales: 1, cust: 3, cc: 'CN', method: 'slow', ago: 1, pre: 'draft', lots: [L('none', undefined, KIDS(3))] },
  { sales: 0, cust: 1, cc: 'AE', method: 'fast', ago: 1, pre: 'awaiting', lots: [L('none', undefined, PERFUME(2))] },
  { sales: 1, cust: 5, cc: 'AE', method: 'fast', ago: 6, pre: 'awaiting', lots: [L('none', undefined, BAG())], note: 'عربون متأخر' },
  { sales: 0, cust: 6, cc: 'CN', method: 'slow', ago: 2, pre: 'pending_dep', lots: [L('none', undefined, KITCHEN(2), LED(2))] },
  // ── confirmed, waiting to be purchased
  { sales: 1, cust: 7, cc: 'AE', method: 'fast', ago: 2, pre: 'confirmed', lots: [L('none', undefined, PHONE())] },
  { sales: 0, cust: 8, cc: 'AE', method: 'fast', ago: 3, pre: 'confirmed', lots: [L('none', undefined, SHADES(), MAKEUP())] },
  { sales: 1, cust: 9, cc: 'CN', method: 'slow', ago: 3, pre: 'confirmed', lots: [L('none', undefined, TOYS(2))] },
  // ── purchased, waiting for the supplier parcel
  { sales: 0, cust: 10, cc: 'AE', method: 'fast', ago: 5, pre: 'confirmed', lots: [L('purchased', undefined, BUDS(2))] },
  { sales: 1, cust: 11, cc: 'CN', method: 'slow', ago: 8, pre: 'confirmed', lots: [L('late_purchase', undefined, SHOES(), BACKPACK())], note: 'تأخر وصول من المورد' },
  // ── received at origin, not yet on a shipment
  { sales: 0, cust: 12, cc: 'AE', method: 'fast', ago: 7, pre: 'confirmed', lots: [L('received', undefined, ROBOT())] },
  { sales: 1, cust: 13, cc: 'AE', method: 'fast', ago: 7, pre: 'confirmed', lots: [L('received', undefined, BLENDER(), WATCH())] },
  // ── on a confirmed (not yet departed) UAE shipment
  { sales: 0, cust: 2, cc: 'AE', method: 'slow', ago: 9, pre: 'confirmed', lots: [L('shipped', 'AE-3', BAG(), PERFUME())] },
  { sales: 1, cust: 4, cc: 'AE', method: 'slow', ago: 9, pre: 'confirmed', lots: [L('shipped', 'AE-3', CHARGER(3))] },
  // ── in transit (grouped UAE shipment, ETA already passed)
  { sales: 0, cust: 0, cc: 'AE', method: 'fast', ago: 14, pre: 'confirmed', lots: [L('shipped', 'AE-2', PHONE(), CHARGER())] },
  { sales: 1, cust: 5, cc: 'AE', method: 'fast', ago: 14, pre: 'confirmed', dep: 'full', lots: [L('shipped', 'AE-2', ROBOT())] },
  { sales: 0, cust: 6, cc: 'AE', method: 'fast', ago: 13, pre: 'confirmed', lots: [L('shipped', 'AE-2', MAKEUP(2), SHADES())] },
  // ── UAE shipment AE-1: received, delivered, financially closed. One order is split across two shipments (partial).
  { sales: 0, cust: 1, cc: 'AE', method: 'fast', ago: 26, dd: 12, pre: 'confirmed', lots: [L('delivered', 'AE-1', WATCH(), BUDS())] },
  { sales: 1, cust: 3, cc: 'AE', method: 'fast', ago: 26, dd: 13, pre: 'confirmed', dep: 'full', lots: [L('delivered', 'AE-1', PERFUME(2))] },
  { sales: 0, cust: 7, cc: 'AE', method: 'fast', ago: 25, dd: 14, pre: 'confirmed', depCur: 'SYP', lots: [{ ...L('delivered', 'AE-1', PHONE()), courier: 1, cur: 'SYP' }] },
  { sales: 1, cust: 9, cc: 'AE', method: 'fast', ago: 25, dd: 12, pre: 'confirmed', lots: [{ ...L('delivered', 'AE-1', BLENDER(), CHARGER(2)), courier: 1 }] },
  { sales: 0, cust: 4, cc: 'AE', method: 'fast', ago: 24, dd: 11, pre: 'confirmed', lots: [L('delivered', 'AE-1', ROBOT(), SHADES())] },
  { sales: 1, cust: 10, cc: 'AE', method: 'fast', ago: 22, dd: 12, pre: 'confirmed', dep: 'full', lots: [{ ...L('delivered', 'AE-1', PHONE(), BUDS()), courier: 1 }] },
  {
    sales: 0, cust: 12, cc: 'AE', method: 'fast', ago: 20, pre: 'confirmed', note: 'طلب مقسّم: جزء سُلّم وجزء ما زال في الطريق',
    lots: [L('delivered', 'AE-1', BAG()), L('shipped', 'AE-2', SHADES(2))],
  },
  // ── China orders, each on its own shipment (individual costs): delivered / out for delivery / waiting for a courier / failed / partial
  { sales: 1, cust: 11, cc: 'CN', method: 'slow', ago: 27, dd: 22, pre: 'confirmed', lots: [{ ...L('delivered', 'CN-A', KIDS(4), PHONEACC(2)), courier: 0 }] },
  { sales: 0, cust: 13, cc: 'CN', method: 'slow', ago: 24, pre: 'confirmed', lots: [{ ...L('out', 'CN-B', DECOR(2), LED()), courier: 0 }] },
  { sales: 1, cust: 4, cc: 'CN', method: 'slow', ago: 24, pre: 'confirmed', lots: [L('shipped', 'CN-C', CAM(2))] },
  { sales: 0, cust: 2, cc: 'CN', method: 'slow', ago: 23, pre: 'confirmed', lots: [{ ...L('failed', 'CN-D', TOYS()), courier: 1 }], note: 'محاولة تسليم فاشلة' },
  { sales: 1, cust: 8, cc: 'CN', method: 'slow', ago: 23, dd: 19, pre: 'confirmed', lots: [{ ...L('partial', 'CN-E', KITCHEN(2)), courier: 0 }], note: 'تسليم جزئي' },
  // ── China orders still in transit
  { sales: 0, cust: 10, cc: 'CN', method: 'fast', ago: 11, pre: 'confirmed', lots: [L('shipped', 'CN-F', SHOES(2))] },
  { sales: 1, cust: 0, cc: 'CN', method: 'fast', ago: 10, pre: 'confirmed', lots: [L('shipped', 'CN-G', BACKPACK(), PHONEACC(3))] },
  // ── cancelled
  { sales: 0, cust: 5, cc: 'AE', method: 'fast', ago: 15, pre: 'cancelled', lots: [L('none', undefined, BAG())] },
  { sales: 1, cust: 6, cc: 'CN', method: 'slow', ago: 16, pre: 'cancelled_confirmed', lots: [L('none', undefined, LED(4))] },
];

// ───────────────────────────── the seeder ─────────────────────────────
export async function seedDemo(db: Db, opts: DemoOptions = {}): Promise<DemoResult> {
  const log = opts.log ?? (() => {});
  const warnings: string[] = [];
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => (stats[k] = (stats[k] ?? 0) + n);
  const prevTrust = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = '1'; // each demo "browser" gets its own client address, like real people behind a reverse proxy
  try {
    if ((await db.query('SELECT 1 FROM orders LIMIT 1')).rowCount > 0) {
      throw new Error('قاعدة البيانات تحتوي طلبات فعلية. البيانات التجريبية تُحمَّل في قاعدة فارغة فقط.');
    }
    const soft = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
      try {
        return await fn();
      } catch (e) {
        const m = `${what}: ${(e as Error).message}`;
        warnings.push(m);
        log('  ⚠ ' + m);
        return null;
      }
    };
    const run = Math.random().toString(36).slice(2, 8);
    let n = 0;
    const key = (p: string) => `demo-${run}-${p}-${++n}`;
    const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const rate = { AED: 3.6725, CNY: 7.2, SYP: 13000 } as const;

    // ── 1. users (random passwords; the first admin is only used to create them) ──
    log('• إنشاء المستخدمين التجريبيين');
    const credentials: DemoCredential[] = [];
    let admin = (await db.query<{ id: string; username: string }>(
      `SELECT u.id, u.username FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
        WHERE r.key = 'admin' AND u.is_active ORDER BY u.created_at LIMIT 1`,
    )).rows[0];
    if (!admin) {
      const password = generatePassword();
      const u = await createInitialAdmin(db, { username: 'admin', fullName: 'مدير النظام (تجريبي)', password });
      admin = { id: u.id, username: u.username };
      credentials.push({ username: u.username, fullName: 'مدير النظام (تجريبي)', role: 'admin', password });
    }
    const adminCtx = makeCtx(db, (await loadActor(db, admin.id, true))!, { ip: '127.0.0.1' });
    const wh = Object.fromEntries((await db.query<{ code: string; id: string }>('SELECT code, id FROM warehouses')).rows.map((r) => [r.code, r.id])) as Record<string, string>;
    const cast: { u: string; name: string; role: string; phone?: string; scopes?: string[] }[] = [
      { u: 'sales1', name: 'سلمى — مبيعات', role: 'sales' },
      { u: 'sales2', name: 'ماهر — مبيعات', role: 'sales' },
      { u: 'purchasing1', name: 'جود — مشتريات', role: 'purchasing' },
      { u: 'wh_origin', name: 'بشار — مستودع المنشأ (الإمارات والصين)', role: 'warehouse', scopes: ['WH-AE', 'WH-CN'] },
      { u: 'wh_damascus', name: 'هالة — مستودع دمشق', role: 'warehouse', scopes: ['WH-SY'] },
      { u: 'logistics1', name: 'غيث — لوجستيات', role: 'logistics' },
      { u: 'courier1', name: 'فادي — مندوب توصيل', role: 'delivery', phone: '0944 55 5801' },
      { u: 'courier2', name: 'وسيم — مندوب توصيل', role: 'delivery', phone: '0944 55 5802' },
      { u: 'accountant1', name: 'رند — محاسبة', role: 'accountant' },
    ];
    const ids: Record<string, string> = {};
    for (const c of cast) {
      const r = await createUser(adminCtx, { username: c.u, fullName: c.name, roleKeys: [c.role], phone: c.phone });
      ids[c.u] = r.id;
      credentials.push({ username: c.u, fullName: c.name, role: c.role, password: r.temporaryPassword! });
      if (c.scopes) await setUserScopes(adminCtx, r.id, c.scopes.map((code) => ({ type: 'warehouse' as const, id: wh[code] })));
      await db.query('UPDATE users SET must_change_password = false WHERE id = $1', [r.id]); // only for this script's own logins; restored below
    }
    const br: Record<string, Browser> = {};
    let ipn = 0;
    for (const c of cast) {
      const b = new Browser(db, `10.20.0.${++ipn}`, c.u);
      const pw = credentials.find((x) => x.username === c.u)!.password;
      const r = await b.post('/auth/login', { username: c.u, password: pw });
      if (r.next !== 'app') throw new Error(`دخول ${c.u}: خطوة غير متوقعة ${r.next}`);
      br[c.u] = b;
    }
    const sales = [br.sales1, br.sales2];
    const couriers = [br.courier1, br.courier2];
    const acc = br.accountant1;
    const logi = br.logistics1;

    // ── 2. reference data: FX, suppliers, commission policy ──
    log('• أسعار الصرف والموردون وسياسة العمولة');
    for (const [currency, r] of Object.entries(rate)) {
      await acc.post('/fx-rates', { currency, rate: r, source: 'بيانات تجريبية', note: 'سعر تجريبي — عدّله من شاشة المالية' });
    }
    const sup: Record<string, string> = {};
    for (const [k, s] of Object.entries({
      ae1: { name: 'مورد إلكترونيات — دبي (تجريبي)', country: 'AE' },
      ae2: { name: 'مورد أزياء وعطور — دبي (تجريبي)', country: 'AE' },
      cn1: { name: 'مورد جملة — قوانغتشو (تجريبي)', country: 'CN' },
    })) sup[k] = (await br.purchasing1.post('/suppliers', { ...s, platform: 'other' })).id;
    await soft('اعتماد سياسة العمولة', async () => {
      const pol = (await acc.get('/commission-policies')).find?.((p: J) => p.status === 'draft') ?? (await acc.get('/commission-policies'))[0];
      if (pol) {
        // the demo data is spread over the last weeks: let this (demo-approved) policy cover the previous and the current month,
        // so the statements show real sales lines instead of an empty page. A real company sets its own effective date.
        await db.query("UPDATE commission_policies SET effective_from = (date_trunc('month', now()) - interval '1 month')::date WHERE id = $1 AND status = 'draft'", [pol.id]);
        await acc.post(`/commission-policies/${pol.id}/approve`);
      }
    });
    const cat = Object.fromEntries((await db.query<{ key: string; id: string }>('SELECT key, id FROM expense_categories')).rows.map((r) => [r.key, r.id]));

    // ── 3. customers ──
    log('• العملاء');
    const cust: string[] = [];
    for (let i = 0; i < CUSTOMERS.length; i++) {
      const [fullName] = CUSTOMERS[i];
      const r = await sales[i % 2].post('/customers', { fullName, phone: `0944 55 5${String(i + 1).padStart(3, '0')}`, classification: i === 3 ? 'vip' : i === 8 ? 'wholesale' : 'individual', source: 'whatsapp' });
      cust.push(r.id);
      bump('customers');
    }

    // ── 4. orders → deposit → confirmation → purchase → receipt at origin ──
    log('• الطلبات والمشتريات واستلام الطرود');
    interface PL { def: Lot; itemIds: string[]; pkgId?: string; pkgCode?: string; deliveryId?: string }
    interface Placed { sc: Sc; id: string; ref: string; lots: PL[]; total: number }
    const placed: Placed[] = [];
    const supFor = (sc: Sc, i: number) => (sc.cc === 'CN' ? sup.cn1 : i % 2 ? sup.ae2 : sup.ae1);
    const curOf = (cc: 'AE' | 'CN') => (cc === 'AE' ? 'AED' : 'CNY');

    for (let si = 0; si < SCENARIOS.length; si++) {
      const sc = SCENARIOS[si];
      const s = sales[sc.sales];
      const [, gov, addr] = CUSTOMERS[sc.cust];
      const flat = sc.lots.flatMap((l) => l.items);
      const total = flat.reduce((a, i) => a + i.qty * i.sell, 0);
      const depositUsd = sc.dep === 'none' ? 0 : sc.dep === 'full' ? total : Math.round(total / 3);
      const created = await s.post('/orders', {
        customerId: cust[sc.cust], serviceType: 'retail', source: 'whatsapp', purchaseCountry: sc.cc, shippingMethod: sc.method, currency: 'USD',
        governorate: gov, address: addr, depositRequired: String(depositUsd || ''), internalNotes: sc.note,
        // the sales employee enters the website price in the site's currency (a little above what purchasing finally pays)
        items: flat.map((i) => ({ name: i.name, qty: i.qty, sellUnitPrice: String(i.sell), sitePrice: (i.cost * 1.05 * rate[curOf(sc.cc)]).toFixed(2), siteCurrency: curOf(sc.cc) })),
        submit: sc.pre !== 'draft',
      });
      bump(sc.pre === 'draft' ? 'orders_draft' : 'orders');
      const detail = await s.get(`/orders/${created.id}`);
      let k = 0;
      const lots: PL[] = sc.lots.map((def) => ({ def, itemIds: def.items.map(() => detail.items[k++].id as string) }));
      const P: Placed = { sc, id: created.id, ref: created.ref, lots, total };
      placed.push(P);
      if (sc.pre === 'draft' || sc.pre === 'awaiting') continue;

      if (sc.pre === 'cancelled') {
        await cancelOrder(adminCtx, P.id, 'العميل تراجع قبل دفع العربون'); // cancelling is an administrator-only permission
        continue;
      }
      if (depositUsd > 0) {
        const syp = sc.depCur === 'SYP';
        const pay = await s.post('/payments', {
          orderId: P.id, kind: 'deposit', amount: String(syp ? depositUsd * rate.SYP : depositUsd), currency: syp ? 'SYP' : 'USD',
          method: syp ? 'exchange_office' : si % 3 === 0 ? 'bank_transfer' : 'cash', reference: si % 3 === 0 ? `DEMO-TRX-${1000 + si}` : undefined,
        }, key('dep'));
        bump('payments');
        if (sc.pre === 'pending_dep') continue; // stays "waiting for accounting approval"
        await acc.post(`/payments/${pay.id}/approve`);
        if (sc.dep === 'full' && depositUsd < total) {
          const rest = await s.post('/payments', { orderId: P.id, kind: 'later', amount: String(total - depositUsd), currency: 'USD', method: 'cash' }, key('rest'));
          await acc.post(`/payments/${rest.id}/approve`);
        }
      }
      // the customer reviews and approves on the order link, exactly as in real use
      if (detail.consent?.needed) {
        const token = (await s.get(`/orders/${P.id}/tracking-link`)).token as string;
        const last4 = `5${String(sc.cust + 1).padStart(3, '0')}`; // same rule as the demo phone numbers above
        const env = { ip: `10.30.0.${(si % 250) + 1}`, now: new Date(Date.now() - sc.ago * 86_400_000) };
        const review = await reviewOrder(db, token, { last4 }, env);
        await decideOrder(db, token, { last4, decision: 'approve', seen: review.seen, policyAccepted: true }, env);
      }
      await s.post(`/orders/${P.id}/confirm`);
      if (sc.pre === 'cancelled_confirmed') {
        await cancelOrder(adminCtx, P.id, 'تعذّر توفير المنتج لدى المورد');
        continue;
      }
      if (sc.pre !== 'confirmed') continue;

      for (let li = 0; li < lots.length; li++) {
        const lot = lots[li];
        if (lot.def.stage === 'none') continue;
        const late = lot.def.stage === 'late_purchase';
        const trk = `DEMO-TRK-${String(si + 1).padStart(3, '0')}${li ? '-' + li : ''}`;
        await br.purchasing1.post('/purchases', {
          supplierId: supFor(sc, si + li), currency: curOf(sc.cc), purchaseDate: iso(Math.max(sc.ago - 1, 0)),
          supplierTrackingRef: trk,
          expectedArrivalAt: (lot.def.stage === 'purchased' || late) ? iso(late ? 3 : -3) : undefined,
          items: lot.def.items.map((it, j) => ({ orderItemId: lot.itemIds[j], qty: it.qty, unitCost: String(it.cost) })),
        }, key('buy'));
        bump('purchases');
        if (lot.def.stage === 'purchased' || late) continue;
        // the warehouse opens the supplier parcel and records the order lines inside it…
        const whId = wh[sc.cc === 'AE' ? 'WH-AE' : 'WH-CN'];
        const lines = lot.def.items.map((it, j) => ({ orderItemId: lot.itemIds[j], qty: it.qty }));
        await br.wh_origin.post('/receiving/receive', { warehouseId: whId, items: lines, supplierTrackingRef: trk }, key('rcv'));
        // …"received" lots stay waiting to be packed; the others are packed into a carton for their shipment
        if (lot.def.stage === 'received') continue;
        const pkg = await br.wh_origin.post('/receiving/pack', {
          warehouseId: whId, items: lines, weightKg: String((0.6 + lot.def.items.reduce((a, i) => a + i.qty, 0) * 0.45).toFixed(1)),
        }, key('pack'));
        lot.pkgId = pkg.id;
        lot.pkgCode = pkg.code;
        bump('packages');
      }
    }

    // ── 5. shipments (grouped UAE vs individual China costs) ──
    log('• الشحنات والمصاريف');
    const shipIds: Record<string, string> = {};
    for (const [code, def] of Object.entries(SHIPMENTS)) {
      const mine = placed.flatMap((p) => p.lots.filter((l) => l.def.ship === code && l.pkgId).map((l) => ({ p, l })));
      if (!mine.length) continue;
      const sh = await logi.post('/shipments', {
        shippingMethod: def.method, costMethod: def.cost, originCountry: def.cc, destinationCountry: 'SY', requiresCustoms: !!def.customs, carrier: def.carrier,
        originWarehouseId: wh[def.cc === 'AE' ? 'WH-AE' : 'WH-CN'], destinationWarehouseId: wh['WH-SY'], etaExpected: iso(-def.etaDays),
        packageIds: mine.map((m) => m.l.pkgId),
      });
      shipIds[code] = sh.id;
      bump('shipments');
      const exp = async (body: J) => {
        const r = await logi.post('/expenses', { ...body }, key('exp'));
        if (r.status !== 'approved') await acc.post(`/expenses/${r.id}/approve`);
        bump('expenses');
      };
      for (const [c, amount, currency] of def.expenses ?? []) {
        await exp({ categoryId: cat[c], ownerType: 'shipment', shipmentId: sh.id, amount: String(amount), currency, paidTo: 'ناقل تجريبي', method: 'cash', description: def.cost === 'individual' ? 'مصروف الشحنة المستقلة (يخص طلبها وحده)' : 'مصروف مشترك للشحنة (يُحسب مرة واحدة)' });
      }
      if (['confirmed', 'departed', 'arrived', 'received'].includes(def.status)) await logi.post(`/shipments/${sh.id}/confirm`);
      if (['departed', 'arrived', 'received'].includes(def.status)) await logi.post(`/shipments/${sh.id}/depart`);
      if (['arrived', 'received'].includes(def.status)) {
        await logi.post(`/shipments/${sh.id}/arrive`);
        if (def.customs) await logi.post(`/shipments/${sh.id}/customs`, { to: 'cleared' });
      }
      if (def.status === 'received') await logi.post(`/shipments/${sh.id}/receive`, { warehouseId: wh['WH-SY'], receiveAll: true });
    }

    // ── 6. deliveries, cash collected by couriers ──
    // courier1 holds «صندوق الشام»: what he collects goes into it and is confirmed when he closes it
    let boxId: string | null = null;
    await soft('صندوق الشام', async () => {
      boxId = (await acc.post('/cashboxes', { name: 'صندوق الشام', holderId: ids.courier1, notes: 'النقد الموجود مع مندوب دمشق', opening: [{ currency: 'USD', amount: '200' }] })).id;
      bump('cash_boxes');
    });
    log('• التوصيل وتحصيل المندوبين');
    const deliverable = placed.flatMap((p) => p.lots.filter((l) => ['out', 'delivered', 'partial', 'failed'].includes(l.def.stage)).map((l) => ({ p, l })));
    for (const { p, l } of deliverable) {
      const items = l.def.items.map((it, j) => ({ packageId: l.pkgId!, orderItemId: l.itemIds[j], qty: it.qty }));
      const prev = await logi.post('/deliveries/preview', { items });
      const cIdx = l.def.courier ?? 0;
      const d = await logi.post('/deliveries', { courierId: ids[cIdx ? 'courier2' : 'courier1'], items, scheduledFor: iso(-1) }, key('dlv'));
      l.deliveryId = d.id;
      bump('deliveries');
      const c = couriers[cIdx];
      await c.post(`/deliveries/${d.id}/out`);
      if (l.def.stage === 'out') continue;
      const due = Number(prev.amountDue ?? 0);
      const cur = l.def.cur ?? 'USD';
      const money = (usd: number) => String(cur === 'SYP' ? Math.round(usd * rate.SYP) : usd.toFixed(2));
      if (l.def.stage === 'failed') {
        await c.post(`/deliveries/${d.id}/outcome`, { allDelivered: false, reason: 'العميل غير متواجد في العنوان', nextAttemptAt: iso(-1), items: (await c.get(`/deliveries/${d.id}`)).items?.map((x: J) => ({ deliveryItemId: x.id, delivered: 0 })) }, key('out'));
        continue;
      }
      if (l.def.stage === 'partial') {
        const det = await c.get(`/deliveries/${d.id}`);
        const it = det.items[0];
        await c.post(`/deliveries/${d.id}/outcome`, {
          items: [{ deliveryItemId: it.id, delivered: 1, returned: 0, reason: 'العميل طلب تأجيل القطعة الثانية' }], collections: due > 0 ? [{ orderId: p.id, amount: money(due / 2), currency: cur }] : [], notes: 'سُلّمت قطعة واحدة والثانية تُسلَّم لاحقاً',
        }, key('out'));
        continue;
      }
      await c.post(`/deliveries/${d.id}/outcome`, { allDelivered: true, collections: due > 0 ? [{ orderId: p.id, amount: money(due), currency: cur }] : [] }, key('out'));
    }

    // ── 7. courier settlement (courier1 mostly settled, courier2 left open), supplier payments, adjustments, exceptions ──
    log('• تسوية المندوب والمدفوعات للموردين والاستثناءات');
    await soft('تسوية المندوب 2', async () => {
      const open = await acc.get(`/couriers/${ids.courier2}/open-collections`);
      const items = (open as J[]).slice(0, Math.max((open as J[]).length - 1, 0)).map((x) => ({ paymentId: x.id, amount: String(x.open_amount ?? x.amount) }));
      if (items.length) {
        await acc.post('/settlements', { courierId: ids.courier2, items, note: 'تسوية تجريبية' }, key('stl'));
        bump('settlements');
      }
    });
    await soft('حركة صندوق الشام وتسكيره', async () => {
      if (!boxId) return;
      const box = br.courier1;
      await box.post(`/cashboxes/${boxId}/expenses`, { categoryId: cat.other, amount: '12', currency: 'USD', paidTo: 'محطة وقود', description: 'بنزين للتوصيل' }, key('cbx'));
      await box.post(`/cashboxes/${boxId}/movements`, { kind: 'capital_transfer', amount: '100', currency: 'USD', recipient: 'الإدارة', note: 'لشراء بضاعة جديدة' }, key('mov'));
      await acc.post(`/cashboxes/${boxId}/movements`, { kind: 'owner_draw', amount: '30', currency: 'USD', recipient: 'الأهل', note: 'سحب شخصي' }, key('mov'));
      const sent = await acc.post(`/cashboxes/${boxId}/sends`, { amount: '150', currency: 'USD', method: 'مكتب حوالات', note: 'مبلغ من خارج الطلبات' }, key('snd'));
      await box.post(`/cash-sends/${sent.id}/confirm`, {});
      const pv = await box.get(`/cashboxes/${boxId}/closing-preview`);
      const counted = (pv.expected as J[]).filter((x) => Number(x.balance) !== 0).map((x) => ({ currency: x.currency, amount: x.balance }));
      await box.post(`/cashboxes/${boxId}/close`, { counted, note: 'تسكير تجريبي' }, key('cls'));
      // after the closing: today's activity so far
      await box.post(`/cashboxes/${boxId}/expenses`, { categoryId: cat.other, amount: '5', currency: 'USD', paidTo: 'مكتب', description: 'ضيافة' }, key('cbx'));
      bump('cash_closings');
      // sent and not confirmed yet: what the management sees when the cashier has not answered
      await acc.post(`/cashboxes/${boxId}/sends`, { amount: '400', currency: 'USD', method: 'مع مسافر إلى دمشق' }, key('snd'));
      bump('cash_sends', 2);
    });
    await soft('دفعات الموردين', async () => {
      await acc.post('/supplier-payments', { supplierId: sup.ae1, amount: '1500', currency: 'AED', method: 'bank_transfer', reference: 'DEMO-SUP-001', note: 'دفعة جزئية' }, key('sup'));
      await acc.post('/supplier-payments', { supplierId: sup.cn1, amount: '900', currency: 'CNY', method: 'bank_transfer', reference: 'DEMO-SUP-002' }, key('sup'));
      bump('supplier_payments', 2);
    });
    await soft('تعديل مالي (خصم)', async () => {
      const target = placed.find((p) => p.sc.pre === 'confirmed' && p.lots[0].def.stage === 'purchased');
      if (!target) return;
      const a = await sales[target.sc.sales].post(`/orders/${target.id}/adjustments`, { kind: 'discount', amount: '5', reason: 'خصم ولاء لعميل متكرر' });
      if (a?.id) await decideAdjustment(adminCtx, a.id, 'approved'); // approving adjustments is an administrator permission
    });
    await soft('استثناءات', async () => {
      const late = placed.find((p) => p.lots[0].def.stage === 'late_purchase');
      if (late) await br.purchasing1.post('/exceptions', { orderId: late.id, type: 'supplier_delay', description: 'المورد أبلغ عن تأخير 5 أيام في التجهيز', priority: 'high' });
      const failed = placed.find((p) => p.lots[0].def.stage === 'failed');
      if (failed) await logi.post('/exceptions', { orderId: failed.id, type: 'delivery_failed', description: 'العميل لم يرد على الاتصال — إعادة جدولة', priority: 'normal' });
      const split = placed.find((p) => p.lots.length > 1);
      if (split) {
        const ex = await sales[split.sc.sales].post('/exceptions', { orderId: split.id, type: 'partial_arrival', description: 'وصل جزء من الطلب وبقي الجزء الآخر في الشحنة التالية' });
        await sales[split.sc.sales].post(`/exceptions/${ex.id}/resolve`, { resolution: 'تم إبلاغ العميل بموعد الجزء الثاني' });
      }
      bump('exceptions', 3);
    });
    await soft('رسالة واتساب مجهّزة', async () => {
      const o = placed.find((p) => p.lots[0].def.stage === 'out');
      if (o) await sales[o.sc.sales].post(`/orders/${o.id}/notifications`, { templateKey: 'out_for_delivery' });
    });
    await soft('مصاريف عامة', async () => {
      for (const [c, amount, desc] of [['rent', 300, 'إيجار المكتب'], ['advertising', 80, 'إعلانات ممولة'], ['software', 30, 'اشتراكات برمجية']] as const) {
        await acc.post('/expenses', { categoryId: cat[c], ownerType: 'general', amount: String(amount), currency: 'USD', description: desc, method: 'bank_transfer' }, key('gen'));
        bump('expenses');
      }
    });
    await soft('مهمة يدوية', async () => {
      await createTask(adminCtx, { title: 'مراجعة أسعار الصرف الأسبوعية', description: 'تأكد من أن أسعار AED/CNY/SYP محدّثة قبل اعتماد دفعات الأسبوع', priority: 'normal', assigneeRole: 'accountant', dueAt: iso(-2) });
    });

    // ── 8. financial closure of the UAE shipment (admin-only action, done with the admin's own permissions) ──
    if (shipIds['AE-1']) {
      await soft('الإغلاق المالي للشحنة AE-1', async () => {
        await logi.post(`/shipments/${shipIds['AE-1']}/request-closure`, {});
        await closeShipment(adminCtx, shipIds['AE-1'], { note: 'إغلاق تجريبي', acknowledgeWarnings: true });
        bump('closed_shipments');
      });
    }

    // ── 9. history for the charts: spread creation / delivery dates over the last weeks ──
    log('• توزيع التواريخ للرسوم البيانية');
    for (const p of placed) {
      const created = iso(p.sc.ago + (p.sc.ago % 3) / 10);
      const delivered = p.lots.every((l) => l.def.stage === 'delivered') && p.sc.dd ? iso(Math.max(p.sc.ago - p.sc.dd, 0)) : null;
      await db.query(
        `UPDATE orders SET created_at = $2,
                           confirmed_at = CASE WHEN confirmed_at IS NULL THEN NULL ELSE LEAST($2::timestamptz + interval '1 day', now()) END,
                           delivered_at = CASE WHEN delivered_at IS NULL THEN NULL ELSE COALESCE($3::timestamptz, delivered_at) END
          WHERE id = $1`,
        [p.id, created, delivered],
      );
    }

    // ── 10. periodic job (task rules, customer-tracking messages) ──
    await soft('تشغيل المهام الدورية', async () => {
      const t = await tick(db);
      bump('tasks_created', t.tasks.created);
    });

    // ── 11. leave the demo users as real accounts: forced password change at first login, no live sessions ──
    const demoIds = Object.values(ids);
    if (opts.forcePasswordChange !== false) await db.query('UPDATE users SET must_change_password = true WHERE id = ANY($1::uuid[])', [demoIds]);
    await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = ANY($1::uuid[]) AND revoked_at IS NULL', [demoIds]);
    return { credentials, stats, warnings };
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrust;
  }
}
