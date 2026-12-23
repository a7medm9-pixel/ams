import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CountryCode } from 'libphonenumber-js';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { pageOf, requireFx } from '../common';
import { sha256Hex } from '../crypto';
import type { Queryable, Tx } from '../db';
import { config } from '../env';
import { badRequest, conflict, notFound, unprocessable } from '../errors';
import { insertPayment } from '../finance/payments';
import { recordExpense } from '../finance/expenses';
import { createOrder, visibleOrder } from '../orders/service';
import { refreshOrder } from '../orders/status';
import { normalizePhone } from '../phone';
import { loadSettings, getSetting } from '../settings';
import { normCountry, normCurrency, normService, normShipping, normText, parseDateStr, parseDecimalStr, parseTable } from './parse';

/**
 * Data import (spec §18). No column names are assumed: the file is read as-is, headers are suggested for mapping and the user
 * confirms. Everything goes through a dry run (validate) with an error report BEFORE anything is written, and the commit is
 * atomic. Rows are matched by legacy reference / content hash, so importing the same file twice never duplicates anything.
 * Nothing is invented: a missing cost stays unknown, a missing payment stays missing.
 */
export type ImportKind = 'orders' | 'payments' | 'expenses' | 'followup';
export const IMPORT_KINDS: ImportKind[] = ['orders', 'payments', 'expenses', 'followup'];

export interface FieldDef {
  key: string;
  label: string;
  required?: boolean;
  synonyms: string[];
}
export const IMPORT_FIELDS: Record<ImportKind, FieldDef[]> = {
  orders: [
    { key: 'legacyRef', label: 'رقم الطلب في النظام القديم', required: true, synonyms: ['رقم الطلب', 'رقم الطلبية', 'رقم', 'order', 'order no', 'order number', 'ref', 'id', 'الطلب'] },
    { key: 'customerName', label: 'اسم العميل', required: true, synonyms: ['اسم العميل', 'العميل', 'الزبون', 'اسم الزبون', 'customer', 'customer name', 'name', 'الاسم'] },
    { key: 'phone', label: 'رقم الهاتف', required: true, synonyms: ['الهاتف', 'رقم الهاتف', 'موبايل', 'الموبايل', 'جوال', 'رقم الجوال', 'phone', 'mobile', 'tel', 'whatsapp', 'واتساب', 'رقم الواتس', 'رقم العميل'] },
    { key: 'itemName', label: 'المنتج', required: true, synonyms: ['المنتج', 'اسم المنتج', 'الصنف', 'البند', 'الوصف', 'البضاعة', 'item', 'product', 'description'] },
    { key: 'qty', label: 'الكمية', synonyms: ['الكمية', 'العدد', 'qty', 'quantity', 'count'] },
    { key: 'sellUnitPrice', label: 'سعر البيع للوحدة', required: true, synonyms: ['سعر البيع', 'سعر الوحدة', 'السعر', 'سعر المبيع', 'price', 'sell price', 'unit price', 'selling price'] },
    { key: 'buyUnitPrice', label: 'سعر الشراء (تكلفة مخططة)', synonyms: ['سعر الشراء', 'التكلفة', 'سعر التكلفة', 'الشراء', 'cost', 'buy price', 'purchase price'] },
    { key: 'currency', label: 'العملة', synonyms: ['العملة', 'currency', 'ccy'] },
    { key: 'purchaseCountry', label: 'بلد الشراء', synonyms: ['بلد الشراء', 'الدولة', 'المنشأ', 'البلد', 'country', 'origin'] },
    { key: 'shippingMethod', label: 'طريقة الشحن', synonyms: ['طريقة الشحن', 'نوع الشحن', 'shipping', 'shipping method', 'method'] },
    { key: 'serviceType', label: 'نوع الخدمة', synonyms: ['نوع الخدمة', 'الخدمة', 'service'] },
    { key: 'salesName', label: 'الموظف', synonyms: ['الموظف', 'المبيعات', 'اسم الموظف', 'موظف المبيعات', 'employee', 'sales', 'salesperson', 'seller', 'البائع'] },
    { key: 'createdAt', label: 'تاريخ الطلب', synonyms: ['تاريخ الطلب', 'التاريخ', 'تاريخ', 'date', 'order date', 'created'] },
    { key: 'depositRequired', label: 'العربون المطلوب', synonyms: ['العربون', 'الدفعة المقدمة', 'deposit'] },
    { key: 'governorate', label: 'المحافظة', synonyms: ['المحافظة', 'governorate', 'city', 'المدينة'] },
    { key: 'address', label: 'العنوان', synonyms: ['العنوان', 'address'] },
    { key: 'legacyStatus', label: 'الحالة السابقة (تُحفظ كملاحظة)', synonyms: ['الحالة', 'حالة الطلب', 'status'] },
    { key: 'notes', label: 'ملاحظات', synonyms: ['ملاحظات', 'ملاحظة', 'notes', 'note'] },
  ],
  payments: [
    { key: 'orderRef', label: 'رقم الطلب', required: true, synonyms: ['رقم الطلب', 'الطلب', 'order', 'order no', 'order ref', 'رقم الطلبية'] },
    { key: 'amount', label: 'المبلغ', required: true, synonyms: ['المبلغ', 'amount', 'الدفعة', 'المدفوع', 'القيمة'] },
    { key: 'paidAt', label: 'تاريخ الدفع', required: true, synonyms: ['تاريخ الدفع', 'التاريخ', 'تاريخ', 'date', 'paid at'] },
    { key: 'currency', label: 'العملة', synonyms: ['العملة', 'currency'] },
    { key: 'kind', label: 'نوع الدفعة (عربون/دفعة)', synonyms: ['نوع الدفعة', 'النوع', 'type', 'kind'] },
    { key: 'method', label: 'طريقة الدفع', synonyms: ['طريقة الدفع', 'الطريقة', 'method', 'payment method'] },
    { key: 'reference', label: 'مرجع الحوالة', synonyms: ['المرجع', 'رقم الحوالة', 'reference', 'ref no', 'رقم العملية'] },
    { key: 'legacyRef', label: 'رقم الدفعة في النظام القديم', synonyms: ['رقم الدفعة', 'payment id', 'payment no', 'رقم السند', 'السند'] },
    { key: 'note', label: 'ملاحظات', synonyms: ['ملاحظات', 'ملاحظة', 'notes', 'note', 'البيان'] },
  ],
  expenses: [
    { key: 'expenseDate', label: 'تاريخ المصروف', required: true, synonyms: ['تاريخ المصروف', 'التاريخ', 'تاريخ', 'date'] },
    { key: 'category', label: 'فئة المصروف', required: true, synonyms: ['الفئة', 'فئة المصروف', 'نوع المصروف', 'البند', 'category', 'type'] },
    { key: 'amount', label: 'المبلغ', required: true, synonyms: ['المبلغ', 'amount', 'القيمة', 'التكلفة'] },
    { key: 'currency', label: 'العملة', synonyms: ['العملة', 'currency'] },
    { key: 'description', label: 'البيان', synonyms: ['البيان', 'الوصف', 'description', 'details', 'ملاحظات'] },
    { key: 'orderRef', label: 'رقم الطلب (إن كان المصروف لطلب)', synonyms: ['رقم الطلب', 'الطلب', 'order'] },
    { key: 'shipmentRef', label: 'رقم الشحنة (إن كان المصروف لشحنة)', synonyms: ['رقم الشحنة', 'الشحنة', 'shipment'] },
    { key: 'paidTo', label: 'المستفيد', synonyms: ['المستفيد', 'المدفوع له', 'paid to', 'supplier', 'المورد'] },
    { key: 'method', label: 'طريقة الدفع', synonyms: ['طريقة الدفع', 'method'] },
    { key: 'legacyRef', label: 'رقم السجل في النظام القديم', synonyms: ['رقم المصروف', 'id', 'رقم السند', 'السند'] },
  ],
  followup: [
    { key: 'orderRef', label: 'رقم الطلب', required: true, synonyms: ['رقم الطلب', 'الطلب', 'order'] },
    { key: 'note', label: 'نص المتابعة', required: true, synonyms: ['المتابعة', 'ملاحظة', 'ملاحظات', 'note', 'notes', 'التعليق', 'النص'] },
    { key: 'date', label: 'تاريخ المتابعة', synonyms: ['تاريخ المتابعة', 'التاريخ', 'تاريخ', 'date'] },
    { key: 'employee', label: 'الموظف', synonyms: ['الموظف', 'المتابع', 'employee', 'by'] },
  ],
};

/**
 * Header → field suggestions (the user always confirms or corrects them in the mapping step).
 * Two passes, so a header that exactly names one field is never taken by another field that merely shares a word with it
 * («بلد الشراء» is the purchase country, not the purchase price): 1) exact synonym matches for every field, 2) partial matches
 * for the fields still free, the longest overlapping synonym winning.
 */
export function suggestMapping(kind: ImportKind, headers: string[]): Record<string, string | null> {
  const norm = headers.map((h) => ({ h, n: normText(h) }));
  const fields = IMPORT_FIELDS[kind].map((f) => ({ key: f.key, syn: f.synonyms.map(normText) }));
  const used = new Set<string>();
  const out: Record<string, string | null> = {};
  for (const f of fields) out[f.key] = null;
  for (const f of fields) {
    const hit = norm.find((x) => !used.has(x.h) && f.syn.includes(x.n));
    if (hit) {
      out[f.key] = hit.h;
      used.add(hit.h);
    }
  }
  for (const f of fields) {
    if (out[f.key]) continue;
    let best: { h: string; score: number } | null = null;
    for (const x of norm) {
      if (used.has(x.h) || x.n.length < 3) continue;
      for (const sy of f.syn) {
        if (sy.length < 3 || !(x.n.includes(sy) || sy.includes(x.n))) continue;
        const score = Math.min(sy.length, x.n.length);
        if (!best || score > best.score) best = { h: x.h, score };
      }
    }
    if (best) {
      out[f.key] = best.h;
      used.add(best.h);
    }
  }
  return out;
}

const OptionsSchema = z
  .object({
    defaultCurrency: z.string().regex(/^[A-Z]{3}$/).default('USD'),
    defaultServiceType: z.enum(['retail', 'wholesale', 'shipping_only']).default('retail'),
    defaultShipping: z.enum(['fast', 'slow']).default('fast'),
    defaultCountry: z.string().regex(/^[A-Z]{2}$/).nullable().default(null),
    defaultPaymentKind: z.enum(['deposit', 'later']).default('later'),
    dateOrder: z.enum(['dmy', 'mdy']).default('dmy'),
    phoneRegion: z.string().regex(/^[A-Z]{2}$/).default('SY'),
    /** payments/expenses are recorded as pending unless this is on AND the importer may approve (and segregation of duties allows it) */
    approve: z.boolean().default(false),
  })
  .strict();
export type ImportOptions = z.infer<typeof OptionsSchema>;
const optsOf = (raw: unknown): ImportOptions => OptionsSchema.parse(raw ?? {});

type Mapping = Record<string, string | null>;
interface DbRow {
  id: number;
  row_no: number;
  raw: Record<string, string>;
}
export interface RowResult {
  id: number;
  status: 'valid' | 'invalid' | 'duplicate';
  mapped: any;
  error: string | null;
  warnings: string[];
}

const get = (r: DbRow, m: Mapping, k: string) => {
  const h = m[k];
  return h ? String(r.raw[h] ?? '').trim() : '';
};
const hash = (...parts: unknown[]) => createHash('sha1').update(parts.map((p) => String(p ?? '')).join('|')).digest('hex').slice(0, 20);
const tooFar = (iso: string) => new Date(iso.length === 10 ? `${iso}T00:00:00Z` : `${iso}:00Z`).getTime() > Date.now() + 36 * 3600_000;
const done = (r: DbRow, errors: string[], warnings: string[], mapped: any, duplicate = false): RowResult => ({
  id: r.id,
  status: errors.length ? 'invalid' : duplicate ? 'duplicate' : 'valid',
  mapped: errors.length ? null : mapped,
  error: errors.length ? errors.join('؛ ') : null,
  warnings,
});

interface Env {
  currencies: string[];
  countries: string[];
  methods: string[];
}
async function loadEnv(q: Queryable): Promise<Env> {
  const s = await loadSettings(q);
  return { currencies: s.get<string[]>('finance.currencies'), countries: s.get<string[]>('orders.purchase_countries'), methods: s.get<string[]>('finance.payment_methods') };
}

async function fxOk(q: Queryable, currency: string, iso: string, memo: Map<string, boolean>) {
  const k = `${currency}|${iso.slice(0, 10)}`;
  if (!memo.has(k)) memo.set(k, await requireFx(q, currency, new Date(iso.length === 10 ? `${iso}T12:00:00Z` : `${iso}:00Z`)).then(() => true, () => false));
  return memo.get(k)!;
}

async function ordersByRef(q: Queryable, refs: string[]) {
  const m = new Map<string, any>();
  if (!refs.length) return m;
  const rows = (await q.query<any>('SELECT id, ref, legacy_ref, is_draft, cancelled_at, currency FROM orders WHERE legacy_ref = ANY($1::text[]) OR ref = ANY($1::text[])', [refs])).rows;
  for (const r of rows) {
    if (r.legacy_ref) m.set(r.legacy_ref, r);
    m.set(r.ref, r);
  }
  return m;
}

// ───────────────────────────────────── per-kind validation (dry run) ─────────────────────────────────────
async function validateOrders(q: Queryable, m: Mapping, o: ImportOptions, rows: DbRow[], caps: Caps): Promise<RowResult[]> {
  const env = await loadEnv(q);
  const users = (await q.query<{ id: string; full_name: string; username: string }>('SELECT id, full_name, username FROM users WHERE is_active')).rows;
  const byName = new Map<string, string>();
  for (const u of users) {
    byName.set(normText(u.full_name), u.id);
    byName.set(normText(u.username), u.id);
  }
  const parsed = rows.map((r) => {
    const g = (k: string) => get(r, m, k);
    const errors: string[] = [];
    const warnings: string[] = [];
    const legacyRef = g('legacyRef');
    if (!legacyRef) errors.push('رقم الطلب فارغ');
    else if (legacyRef.length > 100) errors.push('رقم الطلب طويل جداً');
    const customerName = g('customerName');
    if (!customerName) errors.push('اسم العميل فارغ');
    const phone = normalizePhone(g('phone'), o.phoneRegion as CountryCode);
    if (!phone) errors.push(g('phone') ? 'رقم الهاتف غير صالح' : 'رقم الهاتف فارغ');
    const itemName = g('itemName');
    if (!itemName) errors.push('اسم المنتج فارغ');
    let qty = 1;
    if (m.qty) {
      const qq = parseDecimalStr(g('qty'));
      if (qq === null || !/^\d+$/.test(qq) || +qq <= 0 || +qq > 100000) errors.push('الكمية يجب أن تكون عدداً صحيحاً موجباً');
      else qty = +qq;
    }
    const sell = parseDecimalStr(g('sellUnitPrice'));
    if (sell === null || sell.startsWith('-')) errors.push(g('sellUnitPrice') ? 'سعر البيع غير صالح' : 'سعر البيع فارغ');
    let buy: string | null = null;
    if (g('buyUnitPrice')) {
      buy = parseDecimalStr(g('buyUnitPrice'));
      if (buy === null || buy.startsWith('-')) errors.push('سعر الشراء غير صالح');
      else if (!caps.canViewCosts) errors.push('لا تملك صلاحية إدخال أسعار الشراء — ألغِ ربط هذا العمود أو اطلب الصلاحية');
    }
    const currency = g('currency') ? normCurrency(g('currency')) : o.defaultCurrency;
    if (!currency || !env.currencies.includes(currency)) errors.push(`العملة «${g('currency')}» غير معروفة أو غير مفعّلة`);
    let country: string | null = o.defaultCountry;
    if (g('purchaseCountry')) {
      country = normCountry(g('purchaseCountry'));
      if (!country || !env.countries.includes(country)) errors.push(`بلد الشراء «${g('purchaseCountry')}» غير معروف أو غير مفعّل`);
    }
    let shipping: 'fast' | 'slow' | null = o.defaultShipping;
    if (g('shippingMethod')) {
      shipping = normShipping(g('shippingMethod'));
      if (!shipping) errors.push(`طريقة الشحن «${g('shippingMethod')}» غير مفهومة (سريع/بطيء)`);
    }
    let service: 'retail' | 'wholesale' | 'shipping_only' | null = o.defaultServiceType;
    if (g('serviceType')) {
      service = normService(g('serviceType'));
      if (!service) errors.push(`نوع الخدمة «${g('serviceType')}» غير مفهوم`);
    }
    let salesId: string | null = null;
    if (g('salesName')) {
      salesId = byName.get(normText(g('salesName'))) ?? null;
      if (!salesId) warnings.push(`الموظف «${g('salesName')}» غير موجود في النظام — يُسجَّل الطلب دون موظف محدد`);
    }
    let createdAt: string | null = null;
    if (g('createdAt')) {
      createdAt = parseDateStr(g('createdAt'), o.dateOrder);
      if (!createdAt) errors.push('تاريخ الطلب غير مفهوم');
      else if (tooFar(createdAt)) errors.push('تاريخ الطلب في المستقبل');
    }
    let deposit: string | null = null;
    if (g('depositRequired')) {
      deposit = parseDecimalStr(g('depositRequired'));
      if (deposit === null || deposit.startsWith('-')) errors.push('العربون غير صالح');
    }
    const mapped = {
      legacyRef, customerName, phone, itemName, qty, sell, buy, currency, country, shipping, service, salesId, createdAt, deposit,
      governorate: g('governorate').slice(0, 80) || null, address: g('address').slice(0, 300) || null, notes: g('notes').slice(0, 500) || null, legacyStatus: g('legacyStatus').slice(0, 80) || null,
    };
    return { r, errors, warnings, mapped };
  });

  // rows of one order must agree on the order-level fields
  const groups = new Map<string, typeof parsed>();
  for (const p of parsed) if (p.mapped.legacyRef) (groups.get(p.mapped.legacyRef) ?? groups.set(p.mapped.legacyRef, []).get(p.mapped.legacyRef)!).push(p);
  for (const list of groups.values()) {
    const h = list[0].mapped;
    if (list[0].errors.length) continue; // the first line is already wrong: the other lines are reported as "linked to that error"
    for (const p of list.slice(1)) {
      for (const [k, label] of [['phone', 'الهاتف'], ['currency', 'العملة'], ['country', 'بلد الشراء'], ['shipping', 'طريقة الشحن'], ['service', 'نوع الخدمة']] as const) {
        if ((p.mapped as any)[k] !== (h as any)[k]) p.errors.push(`${label} يختلف عن أول صف لنفس رقم الطلب`);
      }
    }
  }
  const existing = new Set((await q.query<{ legacy_ref: string }>('SELECT legacy_ref FROM orders WHERE legacy_ref = ANY($1::text[])', [[...groups.keys()]])).rows.map((x) => x.legacy_ref));
  const out = new Map<number, RowResult>();
  for (const [ref, list] of groups) {
    const bad = list.find((p) => p.errors.length);
    for (const p of list) {
      if (bad && !p.errors.length) p.errors.push(`مرتبط بخطأ في صف ${bad.r.row_no} من الطلب نفسه — لا يُستورد طلب ناقص`);
      out.set(p.r.id, done(p.r, p.errors, p.warnings, p.mapped, existing.has(ref)));
    }
  }
  return rows.map((r) => out.get(r.id) ?? done(r, parsed.find((p) => p.r.id === r.id)!.errors, [], null));
}

async function validatePayments(q: Queryable, m: Mapping, o: ImportOptions, rows: DbRow[]): Promise<RowResult[]> {
  const env = await loadEnv(q);
  const orders = await ordersByRef(q, [...new Set(rows.map((r) => get(r, m, 'orderRef')).filter(Boolean))]);
  const fx = new Map<string, boolean>();
  const occ = new Map<string, number>();
  const pre = rows.map((r) => {
    const g = (k: string) => get(r, m, k);
    const errors: string[] = [];
    const ord = orders.get(g('orderRef'));
    if (!g('orderRef')) errors.push('رقم الطلب فارغ');
    else if (!ord) errors.push(`الطلب «${g('orderRef')}» غير موجود — استورد الطلبات أولاً`);
    else if (ord.is_draft) errors.push('الطلب مسودة');
    else if (ord.cancelled_at) errors.push('الطلب ملغي');
    const amount = parseDecimalStr(g('amount'));
    if (amount === null || amount.startsWith('-') || +amount === 0) errors.push(g('amount') ? 'المبلغ غير صالح (يجب أن يكون موجباً)' : 'المبلغ فارغ');
    const currency = g('currency') ? normCurrency(g('currency')) : o.defaultCurrency;
    if (!currency || !env.currencies.includes(currency)) errors.push(`العملة «${g('currency')}» غير معروفة أو غير مفعّلة`);
    const paidAt = g('paidAt') ? parseDateStr(g('paidAt'), o.dateOrder) : null;
    if (!paidAt) errors.push(g('paidAt') ? 'تاريخ الدفع غير مفهوم' : 'تاريخ الدفع فارغ (لا يُخترع تاريخ)');
    else if (tooFar(paidAt)) errors.push('تاريخ الدفع في المستقبل');
    let kind: 'deposit' | 'later' = o.defaultPaymentKind;
    if (g('kind')) {
      const n = normText(g('kind'));
      if (['deposit', 'عربون', 'دفعهمقدمه', 'مقدم'].includes(n)) kind = 'deposit';
      else if (['later', 'دفعه', 'دفعهلاحقه', 'تسديد', 'payment', 'دفع'].includes(n)) kind = 'later';
      else if (['refund', 'استرداد', 'ارجاع', 'مرتجع'].includes(n)) errors.push('الاسترداد لا يُستورد — سجّله يدوياً من شاشة الدفعات');
      else errors.push(`نوع الدفعة «${g('kind')}» غير مفهوم`);
    }
    let method = 'cash';
    if (g('method')) {
      const n = normText(g('method'));
      const map: Record<string, string> = { نقد: 'cash', نقدا: 'cash', كاش: 'cash', cash: 'cash', حواله: 'bank_transfer', تحويل: 'bank_transfer', تحويلبنكي: 'bank_transfer', banktransfer: 'bank_transfer', bank_transfer: 'bank_transfer', مكتبصرافه: 'exchange_office', exchangeoffice: 'exchange_office', exchange_office: 'exchange_office', محفظه: 'mobile_wallet', mobilewallet: 'mobile_wallet', بطاقه: 'card', card: 'card', اخرى: 'other', other: 'other' };
      method = map[n] ?? map[g('method').toLowerCase()] ?? '';
      if (!method || !env.methods.includes(method)) errors.push(`طريقة الدفع «${g('method')}» غير معرّفة`);
    }
    const reference = g('reference').slice(0, 120) || null;
    return { r, errors, ord, amount, currency, paidAt, kind, method, reference, note: g('note').slice(0, 300) || null, given: g('legacyRef') };
  });
  const out: RowResult[] = [];
  const keys: string[] = [];
  const staged = pre.map((p) => {
    let key = '';
    if (!p.errors.length) {
      key = p.given ? `imp:pay:${p.given}` : `imp:pay:${hash(p.ord.id, p.amount, p.currency, p.paidAt, p.reference)}`;
      const n = (occ.get(key) ?? 0) + 1;
      occ.set(key, n);
      if (n > 1 && !p.given) key += `#${n}`; // two identical lines in one file are two payments
      else if (n > 1) p.errors.push('رقم الدفعة مكرر داخل الملف');
      keys.push(key);
    }
    return { p, key };
  });
  const existing = new Set(keys.length ? (await q.query<{ legacy_ref: string }>('SELECT legacy_ref FROM payments WHERE legacy_ref = ANY($1::text[])', [keys])).rows.map((x) => x.legacy_ref) : []);
  for (const { p, key } of staged) {
    if (!p.errors.length && !(await fxOk(q, p.currency!, p.paidAt!, fx))) p.errors.push(`لا يوجد سعر صرف للعملة ${p.currency} بتاريخ ${p.paidAt!.slice(0, 10)}`);
    out.push(done(p.r, p.errors, [], p.errors.length ? null : { orderId: p.ord.id, orderRef: p.ord.ref, amount: p.amount, currency: p.currency, paidAt: p.paidAt, kind: p.kind, method: p.method, reference: p.reference, note: p.note, legacyRef: key }, existing.has(key)));
  }
  return out;
}

async function validateExpenses(q: Queryable, m: Mapping, o: ImportOptions, rows: DbRow[]): Promise<RowResult[]> {
  const env = await loadEnv(q);
  const cats = (await q.query<{ id: string; key: string; name_ar: string }>('SELECT id, key, name_ar FROM expense_categories WHERE is_active')).rows;
  const catBy = new Map<string, string>();
  for (const c of cats) {
    catBy.set(normText(c.key), c.id);
    catBy.set(normText(c.name_ar), c.id);
  }
  const orders = await ordersByRef(q, [...new Set(rows.map((r) => get(r, m, 'orderRef')).filter(Boolean))]);
  const shRefs = [...new Set(rows.map((r) => get(r, m, 'shipmentRef')).filter(Boolean))];
  const shipments = new Map<string, any>();
  if (shRefs.length) for (const s of (await q.query<any>('SELECT id, ref, financial_status, status FROM shipments WHERE ref = ANY($1::text[])', [shRefs])).rows) shipments.set(s.ref, s);
  const fx = new Map<string, boolean>();
  const occ = new Map<string, number>();
  const staged = rows.map((r) => {
    const g = (k: string) => get(r, m, k);
    const errors: string[] = [];
    const date = g('expenseDate') ? parseDateStr(g('expenseDate'), o.dateOrder) : null;
    if (!date) errors.push(g('expenseDate') ? 'تاريخ المصروف غير مفهوم' : 'تاريخ المصروف فارغ (لا يُخترع تاريخ)');
    else if (tooFar(date)) errors.push('تاريخ المصروف في المستقبل');
    const categoryId = catBy.get(normText(g('category')));
    if (!categoryId) errors.push(g('category') ? `فئة المصروف «${g('category')}» غير معرّفة — أضفها من الإعدادات أو صحّح الاسم` : 'فئة المصروف فارغة');
    const amount = parseDecimalStr(g('amount'));
    if (amount === null || amount.startsWith('-') || +amount === 0) errors.push(g('amount') ? 'المبلغ غير صالح (يجب أن يكون موجباً)' : 'المبلغ فارغ');
    const currency = g('currency') ? normCurrency(g('currency')) : o.defaultCurrency;
    if (!currency || !env.currencies.includes(currency)) errors.push(`العملة «${g('currency')}» غير معروفة أو غير مفعّلة`);
    let ownerType: 'order' | 'shipment' | 'general' = 'general';
    let orderId: string | null = null;
    let shipmentId: string | null = null;
    if (g('orderRef') && g('shipmentRef')) errors.push('المصروف يرتبط بطلب أو بشحنة وليس بكليهما');
    else if (g('orderRef')) {
      const ord = orders.get(g('orderRef'));
      if (!ord) errors.push(`الطلب «${g('orderRef')}» غير موجود`);
      else {
        ownerType = 'order';
        orderId = ord.id;
      }
    } else if (g('shipmentRef')) {
      const sh = shipments.get(g('shipmentRef'));
      if (!sh) errors.push(`الشحنة «${g('shipmentRef')}» غير موجودة`);
      else if (sh.financial_status === 'closed') errors.push('الشحنة مغلقة مالياً');
      else if (sh.status === 'cancelled') errors.push('الشحنة ملغاة');
      else {
        ownerType = 'shipment';
        shipmentId = sh.id;
      }
    }
    let method: string | null = null;
    if (g('method')) {
      method = g('method').toLowerCase().replace(/\s+/g, '_');
      if (!env.methods.includes(method)) method = null;
    }
    const given = g('legacyRef');
    return { r, errors, date, categoryId, amount, currency, ownerType, orderId, shipmentId, method, description: g('description').slice(0, 300) || null, paidTo: g('paidTo').slice(0, 120) || null, given };
  });
  const keys: string[] = [];
  const keyOf = new Map<number, string>();
  for (const p of staged) {
    if (p.errors.length) continue;
    let key = p.given ? `imp:exp:${p.given}` : `imp:exp:${hash(p.date, p.categoryId, p.amount, p.currency, p.orderId, p.shipmentId, p.description)}`;
    const n = (occ.get(key) ?? 0) + 1;
    occ.set(key, n);
    if (n > 1 && !p.given) key += `#${n}`;
    else if (n > 1) p.errors.push('رقم السجل مكرر داخل الملف');
    keyOf.set(p.r.id, key);
    keys.push(key);
  }
  const existing = new Set(keys.length ? (await q.query<{ legacy_ref: string }>('SELECT legacy_ref FROM expenses WHERE legacy_ref = ANY($1::text[])', [keys])).rows.map((x) => x.legacy_ref) : []);
  const out: RowResult[] = [];
  for (const p of staged) {
    if (!p.errors.length && !(await fxOk(q, p.currency!, p.date!, fx))) p.errors.push(`لا يوجد سعر صرف للعملة ${p.currency} بتاريخ ${p.date!.slice(0, 10)}`);
    const key = keyOf.get(p.r.id) ?? '';
    out.push(done(p.r, p.errors, [], { expenseDate: p.date, categoryId: p.categoryId, amount: p.amount, currency: p.currency, ownerType: p.ownerType, orderId: p.orderId, shipmentId: p.shipmentId, method: p.method, description: p.description, paidTo: p.paidTo, legacyRef: key }, existing.has(key)));
  }
  return out;
}

async function validateFollowup(q: Queryable, m: Mapping, o: ImportOptions, rows: DbRow[]): Promise<RowResult[]> {
  const orders = await ordersByRef(q, [...new Set(rows.map((r) => get(r, m, 'orderRef')).filter(Boolean))]);
  const occ = new Map<string, number>();
  const staged = rows.map((r) => {
    const g = (k: string) => get(r, m, k);
    const errors: string[] = [];
    const warnings: string[] = [];
    const ord = orders.get(g('orderRef'));
    if (!g('orderRef')) errors.push('رقم الطلب فارغ');
    else if (!ord) errors.push(`الطلب «${g('orderRef')}» غير موجود — استورد الطلبات أولاً`);
    const note = g('note').slice(0, 1000);
    if (!note) errors.push('نص المتابعة فارغ');
    let date: string | null = null;
    if (g('date')) {
      date = parseDateStr(g('date'), o.dateOrder);
      if (!date) errors.push('تاريخ المتابعة غير مفهوم');
      else if (tooFar(date)) errors.push('تاريخ المتابعة في المستقبل');
    } else warnings.push('لا يوجد تاريخ للمتابعة — يُسجَّل بتاريخ الاستيراد');
    const employee = g('employee').slice(0, 80) || null;
    let key = '';
    if (!errors.length) {
      key = `imp:fu:${hash(ord.id, date, note, employee)}`;
      const n = (occ.get(key) ?? 0) + 1;
      occ.set(key, n);
      if (n > 1) key += `#${n}`;
    }
    return { r, errors, warnings, ord, note, date, employee, key };
  });
  const keys = staged.filter((s) => s.key).map((s) => s.key);
  const existing = new Set(keys.length ? (await q.query<{ dedupe_key: string }>('SELECT dedupe_key FROM tracking_events WHERE dedupe_key = ANY($1::text[])', [keys])).rows.map((x) => x.dedupe_key) : []);
  return staged.map((s) => done(s.r, s.errors, s.warnings, { orderId: s.ord?.id, note: s.note, date: s.date, employee: s.employee, dedupeKey: s.key }, !!s.key && existing.has(s.key)));
}

interface Caps {
  canViewCosts: boolean;
}
async function runValidation(q: Queryable, imp: { kind: ImportKind; mapping: Mapping; options: unknown }, rows: DbRow[], caps: Caps) {
  const o = optsOf(imp.options);
  switch (imp.kind) {
    case 'orders':
      return validateOrders(q, imp.mapping, o, rows, caps);
    case 'payments':
      return validatePayments(q, imp.mapping, o, rows);
    case 'expenses':
      return validateExpenses(q, imp.mapping, o, rows);
    case 'followup':
      return validateFollowup(q, imp.mapping, o, rows);
  }
}

// ───────────────────────────────────── lifecycle ─────────────────────────────────────
async function loadImport(q: Queryable, id: string, lock = false) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw notFound('عملية الاستيراد');
  const r = (await q.query<any>(`SELECT * FROM imports WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!r) throw notFound('عملية الاستيراد');
  return r as { id: string; kind: ImportKind; filename: string | null; status: string; headers: string[]; mapping: Mapping | null; options: any; stats: any; created_at: Date; committed_at: Date | null };
}

async function loadRows(q: Queryable, id: string): Promise<DbRow[]> {
  return (await q.query<DbRow>('SELECT id, row_no, raw FROM import_rows WHERE import_id = $1 ORDER BY row_no', [id])).rows;
}

async function saveResults(tx: Queryable, results: RowResult[]) {
  for (let i = 0; i < results.length; i += 400) {
    const chunk = results.slice(i, i + 400);
    const params: unknown[] = [];
    const vals = chunk.map((r, j) => {
      params.push(r.id, r.status, r.mapped ? JSON.stringify({ ...r.mapped, _warnings: r.warnings }) : r.warnings.length ? JSON.stringify({ _warnings: r.warnings }) : null, r.error);
      const b = j * 4;
      return `($${b + 1}::bigint, $${b + 2}::text, $${b + 3}::jsonb, $${b + 4}::text)`;
    });
    await tx.query(
      `UPDATE import_rows ir SET status = v.status, mapped = v.mapped, error = v.error FROM (VALUES ${vals.join(',')}) AS v(id, status, mapped, error) WHERE ir.id = v.id`,
      params,
    );
  }
}

const statsOf = async (q: Queryable, id: string) => {
  const rows = (await q.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM import_rows WHERE import_id = $1 GROUP BY status', [id])).rows;
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n])) as Record<string, number>;
  const warnings = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM import_rows WHERE import_id = $1 AND jsonb_array_length(COALESCE(mapped->'_warnings', '[]'::jsonb)) > 0", [id])).rows[0].n;
  return { total: rows.reduce((a, r) => a + r.n, 0), valid: by.valid ?? 0, invalid: by.invalid ?? 0, duplicate: by.duplicate ?? 0, imported: by.imported ?? 0, warnings };
};

const requiredFor = (kind: ImportKind) => IMPORT_FIELDS[kind].filter((f) => f.required);

/** Step 1 — upload: reads the file, stores the raw rows and proposes a column mapping. Nothing is created yet. */
export async function createImport(ctx: Ctx, input: { kind: ImportKind; filename?: string | null; buffer: Buffer; sheet?: string | null }) {
  assertCan(ctx, 'imports.manage');
  if (!IMPORT_KINDS.includes(input.kind)) throw badRequest('INVALID_KIND', 'نوع الاستيراد غير معروف');
  if (input.buffer.length > config.maxUploadBytes) throw badRequest('FILE_TOO_LARGE', `حجم الملف يتجاوز ${Math.round(config.maxUploadBytes / 1048576)}MB`);
  const t = await parseTable(input.buffer, { sheet: input.sheet });
  const suggested = suggestMapping(input.kind, t.headers);
  const sha = sha256Hex(input.buffer);
  return inTx(ctx, async (tx, c) => {
    const imp = (
      await tx.query<{ id: string }>(
        `INSERT INTO imports(kind, filename, file_sha256, status, headers, mapping, options, created_by) VALUES ($1,$2,$3,'uploaded',$4::jsonb,$5::jsonb,$6::jsonb,$7) RETURNING id`,
        [input.kind, (input.filename ?? '').slice(0, 200) || null, sha, JSON.stringify(t.headers), JSON.stringify(suggested), JSON.stringify(optsOf({})), c.actor!.id],
      )
    ).rows[0];
    for (let i = 0; i < t.rows.length; i += 500) {
      const chunk = t.rows.slice(i, i + 500);
      const params: unknown[] = [];
      const vals = chunk.map((r, j) => {
        params.push(imp.id, i + j + 1, JSON.stringify(r));
        return `($${j * 3 + 1}::uuid, $${j * 3 + 2}::int, $${j * 3 + 3}::jsonb)`;
      });
      await tx.query(`INSERT INTO import_rows(import_id, row_no, raw) VALUES ${vals.join(',')}`, params);
    }
    const prev = (await tx.query<{ committed_at: Date }>("SELECT committed_at FROM imports WHERE file_sha256 = $1 AND status = 'committed' AND id <> $2 ORDER BY committed_at DESC LIMIT 1", [sha, imp.id])).rows[0];
    await audit(c, { action: 'import.create', entityType: 'imports', entityId: imp.id, after: { kind: input.kind, filename: input.filename, rows: t.rows.length } });
    return {
      id: imp.id,
      kind: input.kind,
      format: t.format,
      sheet: t.sheet,
      sheets: t.sheets,
      headers: t.headers,
      rowCount: t.rows.length,
      sample: t.rows.slice(0, 5),
      fields: IMPORT_FIELDS[input.kind],
      suggestedMapping: suggested,
      previouslyCommittedAt: prev?.committed_at ?? null,
    };
  });
}

/** Step 2 — the user's confirmed mapping and options. Resets any earlier validation. */
export async function setImportMapping(ctx: Ctx, id: string, input: { mapping: Mapping; options?: unknown }) {
  assertCan(ctx, 'imports.manage');
  return inTx(ctx, async (tx, c) => {
    const imp = await loadImport(tx, id, true);
    if (imp.status === 'committed') throw conflict('ALREADY_COMMITTED', 'تم اعتماد هذا الاستيراد مسبقاً');
    const allowed = new Set(IMPORT_FIELDS[imp.kind].map((f) => f.key));
    const mapping: Mapping = {};
    for (const [k, h] of Object.entries(input.mapping ?? {})) {
      if (!allowed.has(k)) throw badRequest('UNKNOWN_FIELD', `حقل غير معروف: ${k}`);
      if (h && !imp.headers.includes(h)) throw badRequest('UNKNOWN_HEADER', `العمود «${h}» غير موجود في الملف`);
      mapping[k] = h || null;
    }
    const missing = requiredFor(imp.kind).filter((f) => !mapping[f.key]);
    if (missing.length) throw unprocessable('MISSING_REQUIRED_MAPPING', `اربط الحقول المطلوبة: ${missing.map((f) => f.label).join('، ')}`, { fields: missing.map((f) => f.key) });
    let options: ImportOptions;
    try {
      options = optsOf({ ...(imp.options ?? {}), ...((input.options as object) ?? {}) });
    } catch (e: any) {
      throw badRequest('INVALID_OPTIONS', 'خيارات الاستيراد غير صالحة', e?.issues);
    }
    if (options.approve && !can(c.actor, imp.kind === 'payments' ? 'payments.approve' : 'expenses.approve')) throw badRequest('APPROVE_NOT_ALLOWED', 'اعتماد السجلات عند الاستيراد يتطلب صلاحية الاعتماد');
    await tx.query("UPDATE import_rows SET status = 'pending', mapped = NULL, error = NULL, entity_type = NULL, entity_id = NULL WHERE import_id = $1", [id]);
    await tx.query("UPDATE imports SET mapping = $2::jsonb, options = $3::jsonb, status = 'mapped', stats = NULL WHERE id = $1", [id, JSON.stringify(mapping), JSON.stringify(options)]);
    return { id, status: 'mapped' as const, mapping, options };
  });
}

/** Step 3 — dry run. Writes only the per-row verdicts; the error report is available immediately. */
export async function validateImport(ctx: Ctx, id: string) {
  assertCan(ctx, 'imports.manage');
  return inTx(ctx, async (tx) => {
    const imp = await loadImport(tx, id, true);
    if (imp.status === 'committed') throw conflict('ALREADY_COMMITTED', 'تم اعتماد هذا الاستيراد مسبقاً');
    if (!['mapped', 'validated', 'failed'].includes(imp.status) || !imp.mapping) throw conflict('NOT_MAPPED', 'أكمل ربط الأعمدة أولاً');
    const results = await runValidation(tx, imp as any, await loadRows(tx, id), { canViewCosts: can(ctx.actor, 'orders.view_costs') });
    await saveResults(tx, results);
    const stats = await statsOf(tx, id);
    await tx.query("UPDATE imports SET status = 'validated', stats = $2::jsonb WHERE id = $1", [id, JSON.stringify(stats)]);
    return { id, status: 'validated' as const, stats, canCommit: stats.invalid === 0 && stats.valid > 0 };
  });
}

export async function getImport(ctx: Ctx, id: string) {
  assertCan(ctx, 'imports.manage');
  const imp = await loadImport(reader(ctx), id);
  return { id: imp.id, kind: imp.kind, filename: imp.filename, status: imp.status, headers: imp.headers, mapping: imp.mapping, options: imp.options, stats: imp.stats, fields: IMPORT_FIELDS[imp.kind], createdAt: imp.created_at, committedAt: imp.committed_at };
}

export async function listImports(ctx: Ctx, f: { page?: number; pageSize?: number } = {}) {
  assertCan(ctx, 'imports.manage');
  const p = pageOf(f, 20, 100);
  const q = reader(ctx);
  const rows = (
    await q.query<any>(
      `SELECT i.id, i.kind, i.filename, i.status, i.stats, i.created_at, i.committed_at, u.full_name AS created_by_name
         FROM imports i LEFT JOIN users u ON u.id = i.created_by ORDER BY i.created_at DESC LIMIT $1 OFFSET $2`,
      [p.limit, p.offset],
    )
  ).rows;
  const total = (await q.query<{ n: number }>('SELECT count(*)::int AS n FROM imports')).rows[0].n;
  return { rows, total, page: p.page, pageSize: p.pageSize, pages: Math.max(1, Math.ceil(total / p.pageSize)) };
}

export async function listImportRows(ctx: Ctx, id: string, f: { status?: string; page?: number; pageSize?: number } = {}) {
  assertCan(ctx, 'imports.manage');
  const q = reader(ctx);
  await loadImport(q, id);
  const p = pageOf(f, 50, 200);
  const where = f.status ? 'AND status = $2' : '';
  const params: unknown[] = f.status ? [id, f.status] : [id];
  const rows = (await q.query<any>(`SELECT row_no, raw, mapped, status, error, entity_type, entity_id FROM import_rows WHERE import_id = $1 ${where} ORDER BY row_no LIMIT ${p.limit} OFFSET ${p.offset}`, params)).rows;
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM import_rows WHERE import_id = $1 ${where}`, params)).rows[0].n;
  return { rows, total, page: p.page, pageSize: p.pageSize, pages: Math.max(1, Math.ceil(total / p.pageSize)) };
}

/** Rows that will NOT be imported (errors and duplicates), each with the original cells, ready to be downloaded as CSV. */
export async function importErrorRows(ctx: Ctx, id: string) {
  assertCan(ctx, 'imports.manage');
  const q = reader(ctx);
  const imp = await loadImport(q, id);
  const rows = (await q.query<any>("SELECT row_no, raw, status, error FROM import_rows WHERE import_id = $1 AND status IN ('invalid','duplicate','skipped') ORDER BY row_no", [id])).rows;
  const label: Record<string, string> = { invalid: 'خطأ', duplicate: 'مكرر (موجود مسبقاً)', skipped: 'متجاوَز' };
  return {
    headers: ['رقم الصف', 'الحالة', 'السبب', ...imp.headers],
    rows: rows.map((r) => [r.row_no, label[r.status] ?? r.status, r.error ?? (r.status === 'duplicate' ? 'سبق استيراد هذا السجل' : ''), ...imp.headers.map((h) => (r.raw as Record<string, string>)[h] ?? '')] as (string | number)[]),
  };
}

// ───────────────────────────────────── commit ─────────────────────────────────────
async function commitOrders(tx: Tx, c: Ctx, importId: string, rows: any[]) {
  const groups = new Map<string, any[]>();
  for (const r of rows) (groups.get(r.mapped.legacyRef) ?? groups.set(r.mapped.legacyRef, []).get(r.mapped.legacyRef)!).push(r);
  let n = 0;
  for (const list of groups.values()) {
    const h = list[0].mapped;
    const cust = (await tx.query<{ id: string }>('SELECT id FROM customers WHERE phone = $1 AND merged_into_id IS NULL', [h.phone])).rows[0];
    const notes = [`مستورد من النظام السابق (الدفعة ${importId.slice(0, 8)})`, h.legacyStatus ? `الحالة السابقة: ${h.legacyStatus}` : null, h.notes].filter(Boolean).join(' — ');
    const created = await createOrder(c, {
      ...(cust ? { customerId: cust.id } : { newCustomer: { fullName: h.customerName, phone: h.phone, source: 'import' } }),
      serviceType: h.service,
      purchaseCountry: h.country,
      shippingMethod: h.shipping,
      currency: h.currency,
      depositRequired: h.deposit ?? '0',
      governorate: h.governorate,
      address: h.address,
      salesId: h.salesId,
      internalNotes: notes,
      items: list.map((r) => ({ name: r.mapped.itemName, qty: r.mapped.qty, sellUnitPrice: r.mapped.sell, buyUnitPrice: r.mapped.buy })),
      submit: true,
      legacyRef: h.legacyRef,
    }, { imported: true });
    if (h.createdAt) await tx.query('UPDATE orders SET created_at = $2 WHERE id = $1', [created.id, h.createdAt]);
    await tx.query("UPDATE import_rows SET status = 'imported', entity_type = 'order', entity_id = $2 WHERE id = ANY($1::bigint[])", [list.map((r) => r.id), created.id]);
    n++;
  }
  return n;
}

async function commitPayments(tx: Tx, c: Ctx, o: ImportOptions, rows: any[]) {
  assertCan(c, 'payments.record');
  const sod = await getSetting<boolean>(tx, 'finance.segregation_of_duties');
  const status = o.approve && can(c.actor, 'payments.approve') && !sod ? 'approved' : 'pending';
  const touched = new Set<string>();
  for (const r of rows) {
    const m = r.mapped;
    const order = await visibleOrder(c, m.orderId, { lock: true });
    const p = await insertPayment(tx, c, order, { orderId: order.id, kind: m.kind, amount: m.amount, currency: m.currency, method: m.method, reference: m.reference, paidAt: new Date(m.paidAt.length === 10 ? `${m.paidAt}T12:00:00Z` : `${m.paidAt}:00Z`), note: m.note, legacyRef: m.legacyRef }, status);
    await tx.query("UPDATE import_rows SET status = 'imported', entity_type = 'payment', entity_id = $2 WHERE id = $1", [r.id, p.id]);
    touched.add(order.id);
  }
  for (const id of touched) await refreshOrder(tx, id, { actorId: c.actor!.id, now: c.now() });
  return rows.length;
}

async function commitExpenses(tx: Tx, c: Ctx, o: ImportOptions, rows: any[]) {
  for (const r of rows) {
    const m = r.mapped;
    const e = await recordExpense(c, {
      categoryId: m.categoryId,
      ownerType: m.ownerType,
      orderId: m.orderId ?? undefined,
      shipmentId: m.shipmentId ?? undefined,
      amount: m.amount,
      currency: m.currency,
      expenseDate: new Date(m.expenseDate.length === 10 ? `${m.expenseDate}T12:00:00Z` : `${m.expenseDate}:00Z`),
      paidTo: m.paidTo,
      method: m.method,
      description: m.description,
      legacyRef: m.legacyRef,
      forcePending: !o.approve,
    });
    await tx.query("UPDATE import_rows SET status = 'imported', entity_type = 'expense', entity_id = $2 WHERE id = $1", [r.id, e.id]);
  }
  return rows.length;
}

async function commitFollowup(tx: Tx, c: Ctx, rows: any[]) {
  let n = 0;
  for (const r of rows) {
    const m = r.mapped;
    const note = m.employee ? `${m.employee}: ${m.note}` : m.note;
    const ev = await tx.query<{ id: number }>(
      `INSERT INTO tracking_events(order_id, status_key, visibility, title, note, occurred_at, source, actor_id, dedupe_key)
       VALUES ($1,'followup','internal','متابعة (مستوردة)',$2,$3,'import',$4,$5) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [m.orderId, note, m.date ? new Date(m.date.length === 10 ? `${m.date}T12:00:00Z` : `${m.date}:00Z`) : c.now(), c.actor!.id, m.dedupeKey],
    );
    await tx.query("UPDATE import_rows SET status = $2 WHERE id = $1", [r.id, ev.rowCount ? 'imported' : 'duplicate']);
    if (ev.rowCount) n++;
  }
  return n;
}

/**
 * Step 4 — atomic commit. Re-validates inside the transaction (the data may have changed since the dry run), refuses to
 * proceed over errors unless `skipInvalid` is set, skips duplicates, and either imports everything or nothing.
 */
export async function commitImport(ctx: Ctx, id: string, input: { skipInvalid?: boolean } = {}) {
  assertCan(ctx, 'imports.manage');
  const c0: Ctx = { ...ctx, reason: `استيراد دفعة ${String(id).slice(0, 8)}` };
  try {
    return await inTx(c0, async (tx, c) => {
      const imp = await loadImport(tx, id, true);
      if (imp.status === 'committed') throw conflict('ALREADY_COMMITTED', 'تم اعتماد هذا الاستيراد مسبقاً — لن يُكرَّر');
      if (imp.status !== 'validated') throw conflict('NOT_VALIDATED', 'شغّل التحقق التجريبي (المعاينة) قبل الاعتماد');
      const o = optsOf(imp.options);
      const results = await runValidation(tx, imp as any, await loadRows(tx, id), { canViewCosts: can(c.actor, 'orders.view_costs') });
      await saveResults(tx, results);
      const pre = await statsOf(tx, id);
      if (pre.invalid > 0 && !input.skipInvalid) throw unprocessable('IMPORT_HAS_ERRORS', `يوجد ${pre.invalid} صف فيه أخطاء. صحّح الملف أو اعتمد الصفوف السليمة فقط.`, pre);
      if (pre.valid === 0) throw unprocessable('NOTHING_TO_IMPORT', pre.duplicate ? 'كل الصفوف مستوردة مسبقاً' : 'لا توجد صفوف صالحة للاستيراد', pre);
      const valid = (await tx.query<any>("SELECT id, row_no, mapped FROM import_rows WHERE import_id = $1 AND status = 'valid' ORDER BY row_no", [id])).rows;
      let created = 0;
      if (imp.kind === 'orders') created = await commitOrders(tx, c, id, valid);
      else if (imp.kind === 'payments') created = await commitPayments(tx, c, o, valid);
      else if (imp.kind === 'expenses') created = await commitExpenses(tx, c, o, valid);
      else created = await commitFollowup(tx, c, valid);
      const stats = { ...(await statsOf(tx, id)), created };
      await tx.query("UPDATE imports SET status = 'committed', committed_at = $2, committed_by = $3, stats = $4::jsonb WHERE id = $1", [id, c.now(), c.actor!.id, JSON.stringify(stats)]);
      await audit(c, { action: 'import.commit', entityType: 'imports', entityId: id, after: { kind: imp.kind, ...stats } });
      return { id, status: 'committed' as const, created, stats };
    });
  } catch (e: any) {
    if (!['ALREADY_COMMITTED', 'NOT_VALIDATED', 'IMPORT_HAS_ERRORS', 'NOTHING_TO_IMPORT', 'FORBIDDEN', 'NOT_FOUND'].includes(e?.code)) {
      await ctx.db.query("UPDATE imports SET status = 'failed', stats = COALESCE(stats, '{}'::jsonb) || $2::jsonb WHERE id = $1 AND status <> 'committed'", [id, JSON.stringify({ lastError: String(e?.message ?? e).slice(0, 300) })]).catch(() => {});
    }
    throw e;
  }
}
