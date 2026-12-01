import Decimal from 'decimal.js';
import { STATUS_LABEL_AR, type OrderStatus } from '@/lib/order-status';
import { audit, can, inTx, reader, type Ctx } from '../ctx';
import { forbidden } from '../errors';
import { formatNumber } from '../exports/pdf';
import { collect, drawText, mm, newDoc, textWidth, wrapText, type Doc } from '../pdf/doc';
import { loadSettings } from '../settings';
import { getOrder } from './service';

/**
 * Customer statement for ONE order (spec §19, phase 3 "الفواتير"): what the customer buys, what was agreed on top of it, what was paid
 * and what is still due (or held as credit).
 *
 * What is on the page is exactly what `orders.view_prices` already exposes for the order — selling prices, APPROVED adjustments and
 * APPROVED payments. Purchase prices, shipping/expense costs, profit and commissions are never read here, so there is nothing to leak.
 * The page says it is an operational statement; the footer text is a setting because tax-invoice rules differ by country and the
 * business has not chosen a legal format yet (docs/DECISIONS.md). Every print is audited.
 */

const KIND_AR: Record<string, string> = { discount: 'خصم', surcharge: 'رسوم إضافية', shipping_fee: 'رسوم شحن', other: 'تعديل آخر' };
const PAYMENT_KIND_AR: Record<string, string> = { deposit: 'عربون', later: 'دفعة', delivery_collection: 'تحصيل عند التسليم', refund: 'استرداد' };
const METHOD_AR: Record<string, string> = { cash: 'نقداً', bank_transfer: 'حوالة بنكية', exchange_office: 'مكتب صرافة', mobile_wallet: 'محفظة إلكترونية', card: 'بطاقة', other: 'أخرى' };

export interface StatementResult {
  buffer: Buffer;
  filename: string;
  contentType: 'application/pdf';
}

function stamp(d: Date, tz: string, withTime = false): string {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')}${withTime ? ` ${g('hour')}:${g('minute')}` : ''}`;
}

const num = (v: string | number | null | undefined, dp = 2) => formatNumber(v == null ? 0 : Number(v), dp);

export interface StatementLine {
  name: string;
  qty: number;
  unit: string;
  total: string;
  note: string | null;
}

export interface StatementModel {
  company: string;
  tagline: string;
  footer: string;
  paymentInstructions: string;
  tz: string;
  primary: string;
  accent: string;
  ref: string;
  status: string;
  createdAt: Date;
  currency: string;
  customerName: string | null;
  customerPhone: string | null;
  lines: StatementLine[];
  adjustments: { label: string; reason: string; signed: string }[];
  itemsTotal: string;
  adjustmentsTotal: string;
  netValue: string;
  paid: string;
  remaining: string;
  credit: string;
  payments: { date: Date; label: string; method: string; amount: string; reference: string | null }[];
  customerNotes: string | null;
}

/** Loads everything the statement shows. The order is read through `getOrder`, so visibility and price permissions are the same as on the screen. */
export async function loadStatement(ctx: Ctx, orderId: string): Promise<StatementModel> {
  if (!can(ctx.actor!, 'orders.view_prices')) throw forbidden('كشف الحساب يتطلب صلاحية رؤية أسعار البيع');
  const q = reader(ctx);
  const d = await getOrder(ctx, orderId);
  if (!d.finance || d.finance.netValue == null) throw forbidden('كشف الحساب يتطلب صلاحية رؤية أسعار البيع');
  const s = await loadSettings(q);
  const payments = (
    await q.query<any>(
      `SELECT kind, entry_kind, method, reference, credited_amount, effect_sign, paid_at
         FROM payments WHERE order_id = $1 AND status = 'approved' ORDER BY paid_at, created_at`,
      [orderId],
    )
  ).rows;

  const lines: StatementLine[] = d.items.map((i: any) => {
    const net = Math.max(i.qty - i.qtyCancelled - i.qtyReturned, 0);
    const notes: string[] = [];
    if (i.qtyCancelled) notes.push(`ملغى ${i.qtyCancelled}`);
    if (i.qtyReturned) notes.push(`مرتجع ${i.qtyReturned}`);
    if (i.isCustomerOwned) notes.push('بضاعة العميل');
    return { name: i.name, qty: net, unit: num(i.sellUnitPrice), total: num(i.lineTotal), note: notes.length ? notes.join(' · ') : null };
  });

  const adjustments = d.adjustments
    .filter((a: any) => a.status === 'approved')
    .map((a: any) => ({ label: KIND_AR[a.kind] ?? a.kind, reason: a.reason as string, signed: `${a.kind === 'discount' ? '-' : ''}${num(a.amount)}` }));
  const adjSum = d.adjustments.filter((a: any) => a.status === 'approved').reduce((t: Decimal, a: any) => t.plus(a.kind === 'discount' ? new Decimal(a.amount).neg() : new Decimal(a.amount)), new Decimal(0));
  const itemsSum = d.items.reduce((t: Decimal, i: any) => t.plus(new Decimal(i.lineTotal ?? 0)), new Decimal(0));

  return {
    company: s.get<string>('company.name'),
    tagline: s.get<string>('company.tagline'),
    footer: s.get<string>('invoice.footer_text'),
    paymentInstructions: s.get<string>('invoice.payment_instructions'),
    tz: s.get<string>('locale.default_timezone'),
    primary: s.get<string>('brand.primary'),
    accent: s.get<string>('brand.accent'),
    ref: d.order.ref,
    status: STATUS_LABEL_AR[d.order.status as OrderStatus] ?? String(d.order.status),
    createdAt: new Date(d.order.createdAt),
    currency: d.order.currency,
    customerName: d.customer?.full_name ?? null,
    customerPhone: d.customer?.phone ?? null,
    lines,
    adjustments,
    itemsTotal: num(itemsSum.toString()),
    adjustmentsTotal: `${adjSum.isNegative() ? '-' : ''}${num(adjSum.abs().toString())}`,
    netValue: num(d.finance.netValue),
    paid: num(d.finance.paid),
    remaining: num(d.finance.remaining),
    credit: num(d.finance.creditBalance),
    payments: payments.map((p: any) => ({
      date: new Date(p.paid_at),
      label: p.entry_kind === 'reversal' ? `إلغاء ${PAYMENT_KIND_AR[p.kind] ?? p.kind}` : (PAYMENT_KIND_AR[p.kind] ?? p.kind),
      method: METHOD_AR[p.method] ?? p.method,
      amount: `${Number(p.effect_sign) < 0 ? '-' : ''}${num(p.credited_amount)}`,
      reference: p.reference ?? null,
    })),
    customerNotes: d.order.customerNotes ?? null,
  };
}

// ───────────────────────── drawing ─────────────────────────
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = mm(14);
const CW = PAGE_W - 2 * M;
const FOOT_Y = PAGE_H - mm(14);
const ROW = 20;

function header(doc: Doc, m: StatementModel, first: boolean, page: number) {
  const x = M;
  doc.rect(0, 0, PAGE_W, first ? mm(30) : mm(16)).fill(m.primary);
  drawText(doc, m.company, x, first ? mm(7) : mm(3.5), { size: first ? 18 : 12, bold: true, color: '#FFFFFF', width: CW, align: 'right', dir: 'rtl' });
  if (first) {
    drawText(doc, m.tagline, x, mm(15.5), { size: 9, color: m.accent, width: CW, align: 'right', dir: 'rtl' });
    drawText(doc, 'كشف حساب الطلب', x, mm(8), { size: 14, bold: true, color: '#FFFFFF', width: CW / 2, align: 'left', dir: 'rtl' });
    drawText(doc, m.ref, x, mm(16), { size: 11, color: m.accent, width: CW / 2, align: 'left', dir: 'ltr' });
  } else {
    drawText(doc, `كشف حساب الطلب ${m.ref}`, x, mm(4.5), { size: 9, color: '#FFFFFF', width: CW / 2, align: 'left', dir: 'ltr' });
  }
  drawText(doc, String(page), x, FOOT_Y + 8, { size: 8, color: '#666666', width: CW, align: 'center', dir: 'ltr' });
  return first ? mm(30) + 14 : mm(16) + 14;
}

function footer(doc: Doc, m: StatementModel, now: Date) {
  doc.moveTo(M, FOOT_Y - 2).lineTo(PAGE_W - M, FOOT_Y - 2).lineWidth(0.5).strokeColor('#BBBBBB').stroke();
  const lines = wrapText(doc, m.footer, CW, { size: 8 }).slice(0, 2);
  lines.forEach((t, i) => drawText(doc, t, M, FOOT_Y + 2 + i * 10, { size: 8, color: '#555555', width: CW, align: 'right', dir: 'rtl' }));
  drawText(doc, stamp(now, m.tz, true), M, FOOT_Y + 2, { size: 7, color: '#888888', width: CW, align: 'left', dir: 'ltr' });
}

/** Draws one "label … value" pair on a row. */
function pair(doc: Doc, label: string, value: string, y: number, x: number, w: number, o: { bold?: boolean; color?: string; ltr?: boolean } = {}) {
  drawText(doc, label, x, y, { size: 9, color: '#666666', width: w, align: 'right', dir: 'rtl' });
  drawText(doc, value, x, y, { size: 10, bold: o.bold, color: o.color ?? '#111111', width: w - textWidth(doc, label, { size: 9, dir: 'rtl' }) - 8, align: 'right', dir: o.ltr ? 'ltr' : undefined, minSize: 7 });
}

export async function renderStatementPdf(ctx: Ctx, orderId: string): Promise<StatementResult> {
  const m = await loadStatement(ctx, orderId);
  const now = ctx.now();
  const doc = newDoc({ size: 'A4', margin: 0, title: `كشف حساب الطلب ${m.ref}` });
  let page = 0;
  let y = 0;
  const newPage = (first = false) => {
    if (page > 0) footer(doc, m, now);
    doc.addPage();
    page += 1;
    y = header(doc, m, first, page);
  };
  const need = (h: number) => {
    if (y + h > FOOT_Y - 12) newPage(false);
  };

  newPage(true);

  // customer / order block
  const half = (CW - 12) / 2;
  const right = M + half + 12;
  pair(doc, 'العميل', m.customerName ?? '—', y, right, half, { bold: true });
  pair(doc, 'التاريخ', stamp(m.createdAt, m.tz), y, M, half, { ltr: true });
  y += 17;
  if (m.customerPhone) pair(doc, 'الهاتف', m.customerPhone, y, right, half, { ltr: true });
  pair(doc, 'الحالة', m.status, y, M, half);
  y += 17;
  pair(doc, 'عملة الطلب', m.currency, y, right, half, { ltr: true });
  y += 24;

  // items table
  const cols = { name: CW * 0.5, qty: CW * 0.1, unit: CW * 0.2, total: CW * 0.2 };
  const tableHead = () => {
    doc.rect(M, y, CW, 20).fill('#EEF1F5');
    let cx = M + CW;
    const cell = (w: number, t: string, align: 'left' | 'right' | 'center') => {
      cx -= w;
      drawText(doc, t, cx + 4, y + 3, { size: 9, bold: true, color: m.primary, width: w - 8, align, dir: 'rtl' });
    };
    cell(cols.name, 'البند', 'right');
    cell(cols.qty, 'الكمية', 'center');
    cell(cols.unit, `سعر الوحدة (${m.currency})`, 'left');
    cell(cols.total, `الإجمالي (${m.currency})`, 'left');
    y += 22;
  };
  tableHead();
  for (const l of m.lines) {
    const nameLines = wrapText(doc, l.name, cols.name - 10, { size: 9.5 }).slice(0, 3);
    const h = Math.max(ROW, nameLines.length * 12 + (l.note ? 11 : 0) + 8);
    if (y + h > FOOT_Y - 12) {
      newPage(false);
      tableHead();
    }
    let cx = M + CW - cols.name;
    nameLines.forEach((t, i) => drawText(doc, t, cx + 4, y + 3 + i * 12, { size: 9.5, color: '#111111', width: cols.name - 8, align: 'right' }));
    if (l.note) drawText(doc, l.note, cx + 4, y + 3 + nameLines.length * 12, { size: 8, color: '#8A6D1D', width: cols.name - 8, align: 'right', dir: 'rtl' });
    cx -= cols.qty;
    drawText(doc, String(l.qty), cx + 4, y + 3, { size: 9.5, width: cols.qty - 8, align: 'center', dir: 'ltr' });
    cx -= cols.unit;
    drawText(doc, l.unit, cx + 4, y + 3, { size: 9.5, width: cols.unit - 8, align: 'left', dir: 'ltr' });
    cx -= cols.total;
    drawText(doc, l.total, cx + 4, y + 3, { size: 9.5, bold: true, width: cols.total - 8, align: 'left', dir: 'ltr' });
    y += h;
    doc.moveTo(M, y - 1).lineTo(PAGE_W - M, y - 1).lineWidth(0.4).strokeColor('#DDDDDD').stroke();
  }
  y += 8;

  // adjustments (approved only)
  if (m.adjustments.length) {
    need(24 + m.adjustments.length * 16);
    drawText(doc, 'تعديلات معتمدة على السعر', M, y, { size: 10, bold: true, color: m.primary, width: CW, align: 'right', dir: 'rtl' });
    y += 17;
    for (const a of m.adjustments) {
      need(16);
      drawText(doc, `${a.label} — ${a.reason}`, M + CW * 0.3, y, { size: 9, color: '#333333', width: CW * 0.7, align: 'right', dir: 'rtl', minSize: 7 });
      drawText(doc, a.signed, M, y, { size: 9.5, bold: true, width: CW * 0.28, align: 'left', dir: 'ltr' });
      y += 16;
    }
    y += 6;
  }

  // totals block
  const tw = CW * 0.52;
  const tx = M;
  const row = (label: string, value: string, o: { bold?: boolean; color?: string; fill?: string } = {}) => {
    need(22);
    if (o.fill) doc.rect(tx, y - 3, tw, 20).fill(o.fill);
    drawText(doc, label, tx + 6, y, { size: 10, bold: o.bold, color: o.color ?? '#333333', width: tw - 12, align: 'right', dir: 'rtl' });
    drawText(doc, `${value} ${m.currency}`, tx + 6, y, { size: 10.5, bold: true, color: o.color ?? '#111111', width: tw - 12 - textWidth(doc, label, { size: 10, bold: o.bold, dir: 'rtl' }) - 8, align: 'left', dir: 'ltr', minSize: 7 });
    y += 21;
  };
  need(120);
  row('مجموع البنود', m.itemsTotal);
  if (m.adjustments.length) row('مجموع التعديلات', m.adjustmentsTotal);
  row('قيمة الطلب', m.netValue, { bold: true, fill: '#EEF1F5', color: m.primary });
  row('المدفوع (معتمد)', m.paid);
  const due = new Decimal(m.remaining.replace(/,/g, ''));
  const credit = new Decimal(m.credit.replace(/,/g, ''));
  if (credit.gt(0)) row('رصيد دائن للعميل', m.credit, { bold: true, fill: '#E7F4EA', color: '#1B6B34' });
  else row('المتبقي على العميل', m.remaining, { bold: true, fill: due.gt(0) ? '#FBEFD9' : '#E7F4EA', color: due.gt(0) ? '#8A5A00' : '#1B6B34' });
  y += 6;

  if (due.gt(0) && !credit.gt(0) && m.paymentInstructions.trim()) {
    const lines = wrapText(doc, m.paymentInstructions, CW, { size: 9 }).slice(0, 6);
    need(18 + lines.length * 12);
    drawText(doc, 'تعليمات الدفع', M, y, { size: 10, bold: true, color: m.primary, width: CW, align: 'right', dir: 'rtl' });
    y += 15;
    for (const t of lines) {
      drawText(doc, t, M, y, { size: 9, color: '#333333', width: CW, align: 'right', dir: 'rtl' });
      y += 12;
    }
    y += 6;
  }

  // payments (approved only)
  if (m.payments.length) {
    need(40);
    drawText(doc, 'الدفعات المعتمدة', M, y, { size: 10, bold: true, color: m.primary, width: CW, align: 'right', dir: 'rtl' });
    y += 17;
    for (const p of m.payments) {
      need(16);
      drawText(doc, `${p.label} · ${p.method}${p.reference ? ` · ${p.reference}` : ''}`, M + CW * 0.3, y, { size: 9, color: '#333333', width: CW * 0.7, align: 'right', dir: 'rtl', minSize: 7 });
      drawText(doc, stamp(p.date, m.tz), M + CW * 0.12, y, { size: 8.5, color: '#666666', width: CW * 0.18, align: 'left', dir: 'ltr' });
      drawText(doc, p.amount, M, y, { size: 9.5, bold: true, width: CW * 0.12, align: 'left', dir: 'ltr', minSize: 6 });
      y += 16;
    }
    y += 6;
  }

  if (m.customerNotes) {
    const lines = wrapText(doc, m.customerNotes, CW, { size: 9 }).slice(0, 5);
    need(18 + lines.length * 12);
    drawText(doc, 'ملاحظات', M, y, { size: 10, bold: true, color: m.primary, width: CW, align: 'right', dir: 'rtl' });
    y += 15;
    for (const t of lines) {
      drawText(doc, t, M, y, { size: 9, color: '#333333', width: CW, align: 'right', dir: 'rtl' });
      y += 12;
    }
  }

  footer(doc, m, now);
  const buffer = await collect(doc);

  await inTx(ctx, async (_tx, c) => {
    await audit(c, { action: 'order.statement_print', entityType: 'orders', entityId: orderId, after: { ref: m.ref, pages: page, net: m.netValue, remaining: m.remaining } });
  });
  return { buffer, filename: `statement-${m.ref}.pdf`, contentType: 'application/pdf' };
}
