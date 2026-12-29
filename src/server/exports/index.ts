import ExcelJS from 'exceljs';
import { STATUS_LABEL_STAFF_AR, type OrderStatus } from '@/lib/order-status';
import { assertCan, audit, can, canAny, reader, type Ctx } from '../ctx';
import { listCustomers } from '../customers/service';
import { badRequest, forbidden } from '../errors';
import { listExpenses } from '../finance/expenses';
import { listPayments } from '../finance/payments';
import { FINANCIAL_STATUS_AR, listShipments } from '../logistics/shipments';
import { listOrders } from '../orders/service';
import {
  cashFlowReport,
  companyPnlReport,
  customersReport,
  employeesReport,
  expensesReport,
  receivablesReport,
  shipmentsReport,
  type ReportInput,
} from '../reports';
import { loadSettings } from '../settings';
import { toPdf } from './pdf';

/**
 * Exports (spec §10 / §18).
 *
 * Every dataset is built from the SAME service functions the screens use, so an export can never contain a row, a column or an
 * amount the user could not see on screen, and the active filters apply unchanged. Each export is audited.
 *
 * CSV: UTF-8 with BOM (Excel shows Arabic correctly), CRLF, RFC-4180 quoting, formula-injection protection.
 * XLSX: RTL sheet, frozen/styled header, real numbers and real dates (company time zone), same injection protection.
 */
export type Cell = string | number | boolean | Date | null;
export interface ExportTable {
  title: string;
  headers: string[];
  rows: Cell[][];
  /** money columns (2 decimals) */
  money?: number[];
  /** whole-number columns */
  counts?: number[];
  /** columns holding E.164 phone numbers (kept as plain text in XLSX; CSV still prefixes them) */
  phones?: number[];
  /** free-text lines written after the data (period, basis, provisional flags, truncation) */
  notes?: string[];
}
export type ExportFormat = 'csv' | 'xlsx' | 'pdf';
export const EXPORT_FORMATS: ExportFormat[] = ['csv', 'xlsx', 'pdf'];
export const MAX_EXPORT_ROWS = 50_000;

// ───────────────────────────── cell hygiene ─────────────────────────────
/** characters that are illegal in XML 1.0 (they would corrupt an .xlsx) or are invisible control codes */
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g;
/** a spreadsheet may read a text cell as a formula when it starts with = + - @ (optionally after blanks) or with TAB / CR */
const FORMULA_START = /^(?:[\t\r]|[\s\u00A0\uFEFF]*[=+\-@])/;
const E164 = /^\+\d{6,15}$/;

/**
 * Text that a spreadsheet could execute is prefixed with an apostrophe so it stays text. Numbers are written as numbers, so a negative
 * amount is never affected. `phone` (XLSX only, declared columns only) leaves a strict E.164 number alone: `+` followed by digits only
 * cannot call anything, and it keeps the number readable.
 */
export function sanitizeCell(v: Cell, o: { phone?: boolean } = {}): Cell {
  if (typeof v !== 'string') return v;
  const s = v.replace(ILLEGAL, '');
  if (o.phone && E164.test(s)) return s;
  return FORMULA_START.test(s) ? `'${s}` : s;
}

// ───────────────────────────── company time zone ─────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0');
/** Formats instants in the company time zone (the one reports use), so an exported time matches the screen. */
function localClock(tz: string) {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const parts = (d: Date) => {
    const o: Record<string, number> = {};
    for (const p of fmt.formatToParts(d)) if (p.type !== 'literal') o[p.type] = Number(p.value);
    return o;
  };
  return {
    text(d: Date) {
      const p = parts(d);
      return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
    },
    /** A Date whose UTC fields equal the local wall clock: Excel has no time zones, so this shows local time in a real date cell. */
    wall(d: Date) {
      const p = parts(d);
      return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute));
    },
  };
}

// ───────────────────────────── CSV ─────────────────────────────
/** UTF-8 with BOM, CRLF lines. Notes are written after a blank line, each prefixed with "# " so a parser can skip them. */
export function toCsv(t: ExportTable, tz = 'UTC'): Buffer {
  const clock = localClock(tz);
  const money = new Set(t.money);
  const text = (v: Cell, i: number): string => {
    if (v === null || v === undefined) return '';
    let s: string;
    if (v instanceof Date) s = Number.isNaN(v.getTime()) ? '' : clock.text(v);
    else if (typeof v === 'boolean') s = v ? 'نعم' : 'لا';
    else if (typeof v === 'number') s = !Number.isFinite(v) ? '' : money.has(i) ? v.toFixed(2) : String(v);
    else s = String(sanitizeCell(v));
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [t.headers.map((h, i) => text(h, i)).join(','), ...t.rows.map((r) => r.map((v, i) => text(v, i)).join(','))];
  if (t.notes?.length) {
    lines.push('');
    for (const n of t.notes) lines.push(text(`# ${n}`, -1));
  }
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
}

// ───────────────────────────── XLSX ─────────────────────────────
export async function toXlsx(t: ExportTable, tz = 'UTC'): Promise<Buffer> {
  const clock = localClock(tz);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AS GROUP';
  wb.created = new Date();
  const ws = wb.addWorksheet(t.title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' ') || 'Sheet1', {
    views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  const money = new Set(t.money);
  const counts = new Set(t.counts);
  const phones = new Set(t.phones);
  const dateCols = new Set<number>();
  t.rows.forEach((r) => r.forEach((v, i) => v instanceof Date && dateCols.add(i)));

  t.headers.forEach((h, i) => {
    const col = ws.getColumn(i + 1);
    const sample = t.rows.slice(0, 300).map((r) => (r[i] instanceof Date ? 16 : String(r[i] ?? '').length));
    col.width = Math.min(Math.max(h.length + 4, ...sample.map((n) => n + 3), 10), 48);
    if (money.has(i)) col.numFmt = '#,##0.00';
    else if (counts.has(i)) col.numFmt = '#,##0';
    else if (dateCols.has(i)) col.numFmt = 'yyyy-mm-dd hh:mm';
  });

  ws.addRow(t.headers.map((h) => sanitizeCell(h)));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10243B' } };
  head.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  head.numFmt = '@';

  for (const r of t.rows) {
    ws.addRow(
      r.map((v, i) => {
        if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : clock.wall(v);
        if (typeof v === 'number') return Number.isFinite(v) ? v : null;
        if (typeof v === 'boolean') return v ? 'نعم' : 'لا';
        return sanitizeCell(v, { phone: phones.has(i) });
      }),
    );
  }
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(t.headers.length, 1) } };
  if (t.notes?.length) {
    ws.addRow([]);
    for (const n of t.notes) {
      const row = ws.addRow([sanitizeCell(n)]);
      row.font = { italic: true, color: { argb: 'FF5B6675' } };
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ───────────────────────────── shared helpers ─────────────────────────────
type Filters = Record<string, any>;
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
/** instants stay Dates (rendered in company time), plain dates stay 'YYYY-MM-DD' text */
const when = (v: unknown): Cell => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? v : d;
  }
  return null;
};
const label = (map: Record<string, string>, k: unknown): string => (typeof k === 'string' ? map[k] ?? k : '');

const PAYMENT_STATUS_AR: Record<string, string> = { unpaid: 'غير مدفوع', partial: 'مدفوع جزئياً', paid: 'مدفوع', overpaid: 'مدفوع بزيادة' };
const SERVICE_AR: Record<string, string> = { retail: 'مفرق', wholesale: 'جملة', shipping_only: 'شحن فقط' };
const METHOD_AR: Record<string, string> = { fast: 'سريع', slow: 'بطيء' };
const COST_METHOD_AR: Record<string, string> = { grouped: 'مجمّعة', individual: 'مستقلة', mixed: 'مختلطة' };
const CLASS_AR: Record<string, string> = { individual: 'فرد', wholesale: 'جملة', vip: 'مميز' };
const PAY_KIND_AR: Record<string, string> = { deposit: 'عربون', later: 'دفعة', delivery_collection: 'تحصيل عند التسليم', refund: 'استرداد' };
const PAY_STATUS_AR: Record<string, string> = { pending: 'بانتظار الاعتماد', approved: 'معتمدة', rejected: 'مرفوضة' };
const ENTRY_AR: Record<string, string> = { payment: 'قيد أصلي', reversal: 'قيد عكسي' };
const EXP_STATUS_AR: Record<string, string> = { pending: 'بانتظار الاعتماد', approved: 'معتمد', void: 'ملغى' };
const EXP_KIND_AR: Record<string, string> = { expense: 'مصروف', adjustment: 'قيد تعديل' };
const OWNER_AR: Record<string, string> = { order: 'طلب', shipment: 'شحنة', general: 'عام' };

interface Page<T> {
  rows: T[];
  pages: number;
  total: number;
}
/** Walks a paged list until everything (or `max` rows) has been read; reports truncation so the file can say so. */
export async function collectPages<T>(fetchPage: (page: number) => Promise<Page<T>>, max = MAX_EXPORT_ROWS): Promise<{ rows: T[]; total: number; truncated: boolean }> {
  const out: T[] = [];
  let total = 0;
  for (let page = 1; ; page++) {
    const r = await fetchPage(page);
    total = r.total;
    out.push(...r.rows);
    if (page >= r.pages || out.length >= max || r.rows.length === 0) break;
  }
  return { rows: out.slice(0, max), total, truncated: total > max };
}
const collect = collectPages;
const truncNote = (total: number) => `تم اقتطاع النتائج عند ${MAX_EXPORT_ROWS} صف من أصل ${total}. ضيّق المرشّحات للحصول على الكل.`;
const truthy = (v: unknown) => v === true || v === 'true' || v === '1' || v === 1;

/** only whitelisted filter keys reach the services; `page`/`pageSize` are driven by the exporter itself */
function pick(f: Filters | undefined, keys: string[]): Filters {
  const out: Filters = {};
  for (const k of keys) {
    const v = f?.[k];
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

export interface Dataset {
  key: string;
  label: string;
  /** the user must hold at least one of these (the underlying service checks again) */
  needs: string[];
  filterKeys: string[];
  build(ctx: Ctx, f: Filters): Promise<ExportTable>;
}

const REPORT_KEYS = ['from', 'to', 'country', 'service', 'salesId'];

const pnlTable = (r: Awaited<ReturnType<typeof companyPnlReport>>): ExportTable => {
  const line = (name: string, v: string | null, basis: string): Cell[] => [name, num(v), v === null ? 'غير متاح (تكلفة أو نسبة غير معروفة)' : '', basis];
  return {
    title: 'ربح الشركة',
    headers: ['البند', 'القيمة (USD)', 'ملاحظة', 'أساس الاحتساب'],
    money: [1],
    rows: [
      line('المبيعات المعترف بها', r.recognizedSalesUsd, r.basis.sales),
      line('تكلفة الشراء', r.recognizedPurchaseUsd, r.basis.purchase),
      line('الربح الإجمالي', r.grossProfitUsd, 'المبيعات − تكلفة الشراء'),
      line('المصاريف المباشرة (طلب/شحنة)', r.directExpensesUsd, r.basis.directExpenses),
      line('الربح بعد المصاريف المباشرة', r.profitAfterDirectUsd, 'الربح الإجمالي − المصاريف المباشرة'),
      line('العمولات', r.commissionsUsd, r.basis.commissions),
      line('الربح بعد العمولات', r.profitAfterCommissionUsd, 'الربح بعد المصاريف المباشرة − العمولات'),
      line('المصاريف العامة', r.generalExpensesUsd, r.basis.generalExpenses),
      line('صافي الربح', r.netProfitUsd, 'الربح بعد العمولات − المصاريف العامة'),
      ['هامش صافي الربح %', num(r.netMarginPct), r.netMarginPct === null ? 'غير متاح' : '', 'صافي الربح ÷ المبيعات'],
      ['هامش الربح الإجمالي %', num(r.grossMarginPct), r.grossMarginPct === null ? 'غير متاح' : '', 'الربح الإجمالي ÷ المبيعات'],
    ],
    notes: [
      `الفترة: ${r.period.from} → ${r.period.to} (${r.period.timezone})`,
      `الطلبات المسلّمة في الفترة: ${r.ordersDelivered}`,
      r.provisional ? 'الأرقام مؤقتة: ' + r.reasons.map((x) => x.message).join(' | ') : 'الأرقام نهائية',
      ...(r.pendingExpenses.count ? [`مصاريف بانتظار الاعتماد وغير محسوبة: ${r.pendingExpenses.count} (${r.pendingExpenses.usd} USD)`] : []),
    ],
  };
};

export const DATASETS: Dataset[] = [
  {
    key: 'orders',
    label: 'الطلبات',
    needs: ['orders.view_all', 'orders.view_assigned'],
    filterKeys: ['q', 'status', 'paymentStatus', 'serviceType', 'salesId', 'customerId', 'country', 'shippingMethod', 'from', 'to', 'openExceptions', 'sort', 'dir'],
    async build(ctx, f) {
      const flt = pick(f, this.filterKeys);
      if ('openExceptions' in flt) flt.openExceptions = truthy(flt.openExceptions);
      const { rows, total, truncated } = await collect((page) => listOrders(ctx, { ...flt, page, pageSize: 200 }));
      const prices = can(ctx.actor, 'orders.view_prices');
      return {
        title: 'الطلبات',
        headers: ['رقم الطلب', 'العميل', 'الهاتف', 'الحالة', 'حالة الدفع', 'الخدمة', 'بلد الشراء', 'الشحن', 'العملة', ...(prices ? ['قيمة الطلب', 'المدفوع', 'المتبقي'] : []), 'الموظف', 'تاريخ الإنشاء', 'التسليم المتوقع'],
        money: prices ? [9, 10, 11] : [],
        phones: [2],
        rows: rows.map((r) => [
          r.ref,
          r.customer.name,
          r.customer.phone,
          STATUS_LABEL_STAFF_AR[r.status as OrderStatus] ?? r.status,
          label(PAYMENT_STATUS_AR, r.paymentStatus),
          label(SERVICE_AR, r.serviceType),
          r.purchaseCountry,
          label(METHOD_AR, r.shippingMethod),
          r.currency,
          ...(prices ? [num(r.netValue), num(r.paid), num(r.remaining)] : []),
          r.salesName,
          when(r.createdAt),
          when(r.expectedAt),
        ]),
        notes: truncated ? [truncNote(total)] : [],
      };
    },
  },
  {
    key: 'customers',
    label: 'العملاء',
    needs: ['customers.view'],
    filterKeys: ['q', 'classification', 'sort', 'dir'],
    async build(ctx, f) {
      const { rows, total, truncated } = await collect((page) => listCustomers(ctx, { ...pick(f, this.filterKeys), page, pageSize: 200 }));
      return {
        title: 'العملاء',
        headers: ['الاسم', 'الهاتف', 'التصنيف', 'عدد الطلبات', 'تاريخ الإضافة'],
        counts: [3],
        phones: [1],
        rows: rows.map((r: any) => [r.full_name, r.phone, r.classification ? label(CLASS_AR, r.classification) : null, r.order_count, when(r.created_at)]),
        notes: truncated ? [truncNote(total)] : [],
      };
    },
  },
  {
    key: 'payments',
    label: 'الدفعات',
    needs: ['payments.view'],
    filterKeys: ['q', 'orderId', 'status', 'kind', 'method', 'receivedBy', 'from', 'to', 'sort', 'dir'],
    async build(ctx, f) {
      const { rows, total, truncated } = await collect((page) => listPayments(ctx, { ...pick(f, this.filterKeys), page, pageSize: 200 }));
      return {
        title: 'الدفعات',
        headers: ['التاريخ', 'الطلب', 'العميل', 'النوع', 'القيد', 'المبلغ', 'العملة', 'المكافئ (USD)', 'الأثر على الرصيد (USD)', 'الطريقة', 'المرجع', 'الحالة', 'استلمها', 'ملاحظة'],
        money: [5, 7, 8],
        rows: rows.map((r: any) => {
          // the effect on the customer balance: refunds and reversal entries subtract (same rule as the generated column in the ledger)
          const sign = (r.kind === 'refund') !== (r.entry_kind === 'reversal') ? -1 : 1;
          const usd = num(r.usd_amount);
          return [when(r.paid_at), r.order_ref, r.customer_name, label(PAY_KIND_AR, r.kind), label(ENTRY_AR, r.entry_kind), num(r.amount), r.currency, usd, usd === null ? null : sign * usd, r.method, r.reference, label(PAY_STATUS_AR, r.status), r.received_by_name ?? r.created_by_name, r.note];
        }),
        notes: truncated ? [truncNote(total)] : [],
      };
    },
  },
  {
    key: 'expenses',
    label: 'المصاريف',
    needs: ['expenses.view', 'shipments.expenses'],
    filterKeys: ['q', 'ownerType', 'orderId', 'shipmentId', 'categoryId', 'status', 'from', 'to', 'sort', 'dir'],
    async build(ctx, f) {
      const { rows, total, truncated } = await collect((page) => listExpenses(ctx, { ...pick(f, this.filterKeys), page, pageSize: 200 }));
      return {
        title: 'المصاريف',
        headers: ['التاريخ', 'النوع', 'الفئة', 'تخص', 'المرجع', 'المبلغ', 'العملة', 'المكافئ (USD)', 'البيان', 'سبب التعديل', 'المستفيد', 'الحالة'],
        money: [5, 7],
        rows: rows.map((r: any) => [when(r.expense_date), label(EXP_KIND_AR, r.kind), r.category, label(OWNER_AR, r.owner_type), r.order_ref ?? r.shipment_ref ?? '', num(r.amount), r.currency, num(r.usd_amount), r.description, r.reason, r.paid_to, label(EXP_STATUS_AR, r.status)]),
        notes: [...(truncated ? [truncNote(total)] : []), 'قيود التعديل تظهر بقيمها الموقّعة (سالبة عند التخفيض).'],
      };
    },
  },
  {
    key: 'shipments',
    label: 'الشحنات',
    needs: ['shipments.view', 'shipments.manage'],
    filterKeys: ['q', 'status', 'financialStatus', 'method', 'costMethod', 'origin', 'from', 'to', 'sort', 'dir'],
    async build(ctx, f) {
      const { rows, total, truncated } = await collect((page) => listShipments(ctx, { ...pick(f, this.filterKeys), page, pageSize: 200 }));
      return {
        title: 'الشحنات',
        headers: ['الرقم', 'الحالة', 'الحالة المالية', 'بلد المنشأ', 'الشحن', 'توزيع التكاليف', 'الناقل', 'الطرود', 'الطلبات', 'الوزن (كغ)', 'المغادرة', 'الوصول المتوقع', 'الوصول', 'الاستلام'],
        counts: [7, 8],
        rows: rows.map((r: any) => [r.ref, r.statusLabel, r.financialLabel, r.origin_country, label(METHOD_AR, r.shipping_method), label(COST_METHOD_AR, r.cost_method), r.carrier, r.packages, r.orders, num(r.weight_kg), when(r.departed_at), when(r.eta_expected), when(r.arrived_at), when(r.received_at)]),
        notes: truncated ? [truncNote(total)] : [],
      };
    },
  },
  {
    key: 'report.pnl',
    label: 'تقرير: ربح الشركة',
    needs: ['reports.finance'],
    filterKeys: REPORT_KEYS,
    async build(ctx, f) {
      return pnlTable(await companyPnlReport(ctx, pick(f, this.filterKeys) as ReportInput));
    },
  },
  {
    key: 'report.shipments',
    label: 'تقرير: ربحية الشحنات',
    needs: ['reports.finance'],
    filterKeys: ['from', 'to', 'country', 'shippingMethod', 'status', 'financialStatus', 'costMethod'],
    async build(ctx, f) {
      const flt = pick(f, this.filterKeys);
      const first = await shipmentsReport(ctx, { ...flt, page: 1, pageSize: 200 });
      const rows = [...first.rows];
      for (let page = 2; page <= first.pages; page++) rows.push(...(await shipmentsReport(ctx, { ...flt, page, pageSize: 200 })).rows);
      const t = first.totals;
      return {
        title: 'ربحية الشحنات',
        headers: ['الشحنة', 'المنشأ', 'الشحن', 'توزيع التكاليف', 'الحالة المالية', 'الطلبات', 'القطع', 'المبيعات', 'المشتريات', 'الربح الإجمالي', 'تكاليف مشتركة', 'تكاليف فردية', 'الربح قبل العمولة', 'العمولات', 'الربح بعد العمولة', 'الهامش %', 'مؤقت'],
        counts: [5, 6],
        money: [7, 8, 9, 10, 11, 12, 13, 14, 15],
        rows: rows.map((r) => [r.ref, r.originCountry, label(METHOD_AR, r.shippingMethod), label(COST_METHOD_AR, r.costMethod), label(FINANCIAL_STATUS_AR, r.financialStatus), r.orders, r.qty, num(r.salesUsd), num(r.purchaseUsd), num(r.grossProfitUsd), num(r.sharedExpensesUsd), num(r.individualExpensesUsd), num(r.profitBeforeCommissionUsd), num(r.commissionsUsd), num(r.profitAfterCommissionUsd), num(r.marginPct), r.provisional]),
        notes: [
          `الفترة: ${first.period.from} → ${first.period.to} (${first.period.timezone})`,
          first.basis,
          `إجمالي ${t.shipments} شحنة: مبيعات ${t.salesUsd}، ربح بعد العمولة ${t.profitAfterCommissionUsd ?? 'غير متاح'}${t.provisional ? ' (مؤقت)' : ''}`,
          ...(first.truncated ? ['التقرير يعرض أحدث 500 شحنة فقط؛ ضيّق الفترة.'] : []),
        ],
      };
    },
  },
  {
    key: 'report.employees',
    label: 'تقرير: أداء الموظفين',
    needs: ['reports.view', 'reports.finance', 'orders.view_assigned'],
    filterKeys: REPORT_KEYS,
    async build(ctx, f) {
      const r = await employeesReport(ctx, pick(f, this.filterKeys) as ReportInput);
      return {
        title: 'أداء الموظفين',
        headers: ['الموظف', 'طلبات منشأة', 'طلبات مسلّمة', 'طلبات ملغاة', 'نسبة الإلغاء %', 'المبيعات (USD)', 'الربح الإجمالي (USD)', 'متوسط الربح للطلب (USD)', 'العمولة (USD)', 'مهام منجزة', 'الالتزام بالمتابعة %', 'مهام متأخرة', 'متوسط التقييم', 'عدد التقييمات'],
        counts: [1, 2, 3, 9, 11, 13],
        money: [5, 6, 7, 8],
        rows: r.rows.map((x) => [x.name, x.ordersCreated, x.ordersDelivered, x.ordersCancelled, num(x.cancelRatePct), num(x.salesUsd), num(x.grossProfitUsd), num(x.avgGrossProfitPerOrderUsd), num(x.commissionUsd), x.followUpTasksDone, num(x.followUpCompliancePct), x.overdueTasks, num(x.avgRating), x.ratingsCount]),
        notes: [
          `الفترة: ${r.period.from} → ${r.period.to} (${r.period.timezone})`,
          ...Object.values(r.basis),
          ...(r.provisional ? ['بعض الأرقام مؤقتة (تكلفة غير معروفة أو عمولات غير معتمدة)'] : []),
        ],
      };
    },
  },
  {
    key: 'report.customers',
    label: 'تقرير: العملاء الجدد والمتكررون',
    needs: ['reports.view', 'reports.finance'],
    filterKeys: REPORT_KEYS,
    async build(ctx, f) {
      const r = await customersReport(ctx, pick(f, this.filterKeys) as ReportInput);
      const rows: Cell[][] = [
        ['ملخص', 'عملاء نشطون في الفترة', r.activeCustomers, null, null],
        ['ملخص', 'عملاء جدد', r.newCustomers, null, null],
        ['ملخص', 'عملاء متكررون', r.repeatCustomers, null, null],
        ['ملخص', 'نسبة التكرار %', num(r.repeatRatePct), null, null],
        ...Object.entries(r.byClassification).map(([k, n]) => ['تصنيف النشطين', label(CLASS_AR, k), n, null, null] as Cell[]),
        ['التقييم', 'متوسط التقييم', num(r.ratings.average), null, null],
        ['التقييم', 'عدد التقييمات', r.ratings.count, null, null],
        ...([1, 2, 3, 4, 5] as const).map((s) => ['توزيع التقييم', `${s} نجوم`, (r.ratings.distribution as Record<number, number>)[s], null, null] as Cell[]),
        ...(r.topCustomers ?? []).map((c, i) => ['أفضل العملاء', `${i + 1}. ${c.name}`, null, c.orders, num(c.salesUsd)] as Cell[]),
      ];
      return {
        title: 'العملاء',
        headers: ['القسم', 'البند', 'القيمة', 'الطلبات المسلّمة', 'المبيعات (USD)'],
        money: [4],
        rows,
        notes: [`الفترة: ${r.period.from} → ${r.period.to} (${r.period.timezone})`, r.basis],
      };
    },
  },
  {
    key: 'report.expenses',
    label: 'تقرير: المصاريف حسب الفئة',
    needs: ['reports.finance'],
    filterKeys: ['from', 'to'],
    async build(ctx, f) {
      const r = await expensesReport(ctx, pick(f, this.filterKeys) as ReportInput);
      return {
        title: 'المصاريف حسب الفئة',
        headers: ['الفئة', 'تخص', 'معتمد (USD)', 'عدد المعتمد', 'معلّق (USD)', 'عدد المعلّق', 'قيود تعديل'],
        money: [2, 4],
        counts: [3, 5, 6],
        rows: r.rows.map((x) => [x.categoryName, label(OWNER_AR, x.owner), num(x.approvedUsd), x.approvedCount, num(x.pendingUsd), x.pendingCount, x.adjustments]),
        notes: [
          `الفترة: ${r.period.from} → ${r.period.to} (${r.period.timezone})`,
          r.basis,
          `إجمالي المعتمد ${r.totals.approvedUsd} USD (طلب ${r.totals.byOwner.order}، شحنة ${r.totals.byOwner.shipment}، عام ${r.totals.byOwner.general}) — المعلّق ${r.totals.pendingUsd} USD`,
        ],
      };
    },
  },
  {
    key: 'report.cashflow',
    label: 'تقرير: التدفق النقدي',
    needs: ['reports.finance'],
    filterKeys: ['from', 'to'],
    async build(ctx, f) {
      const r = await cashFlowReport(ctx, pick(f, this.filterKeys) as ReportInput);
      return {
        title: 'التدفق النقدي',
        headers: ['الفترة', 'دفعات العملاء', 'تسويات المندوبين', 'إجمالي الوارد', 'دفعات الموردين والمشتريات', 'المصاريف', 'عمولات مدفوعة', 'إجمالي الصادر', 'الصافي'],
        money: [1, 2, 3, 4, 5, 6, 7, 8],
        rows: r.lines.map((x) => [x.bucket, num(x.customerReceiptsUsd), num(x.courierSettlementsUsd), num(x.inflowUsd), num(x.supplierPaymentsUsd), num(x.expensesUsd), num(x.commissionPayoutsUsd), num(x.outflowUsd), num(x.netUsd)]),
        notes: [
          `الفترة: ${r.period.from} → ${r.period.to} (${r.period.timezone}) — كل المبالغ بالدولار`,
          r.basis,
          `الإجمالي: وارد ${r.totals.inflowUsd}، صادر ${r.totals.outflowUsd}، صافي ${r.totals.netUsd}`,
          `دفعات عملاء بانتظار الاعتماد وغير محسوبة: ${r.notIncluded.pendingCustomerPayments.count} (${r.notIncluded.pendingCustomerPayments.usd} USD)`,
        ],
      };
    },
  },
  {
    key: 'report.receivables',
    label: 'تقرير: الذمم (عملاء / موردون / مناديب)',
    needs: ['reports.finance'],
    filterKeys: [],
    async build(ctx) {
      const r = await receivablesReport(ctx, { limit: 1000 });
      const rows: Cell[][] = [
        ...r.customers.rows.map((x) => ['عميل', x.orderRef, x.customer, label(STATUS_LABEL_STAFF_AR as Record<string, string>, x.status), num(x.owedUsd)] as Cell[]),
        ...r.suppliers.rows.map((x) => ['مورد', '', x.name, 'رصيد مستحق للمورد', num(x.balanceUsd)] as Cell[]),
        ...r.couriers.rows.map((x) => ['مندوب', '', x.name, `${x.collections} تحصيل غير مُسوّى`, num(x.outstandingUsd)] as Cell[]),
      ];
      return {
        title: 'الذمم',
        headers: ['النوع', 'الطلب', 'الاسم', 'ملاحظة', 'المبلغ (USD)'],
        money: [4],
        rows,
        notes: [
          r.basis,
          `إجمالي ذمم العملاء ${r.customers.totalUsd} (مسلّم ${r.customers.deliveredUsd}، قيد التنفيذ ${r.customers.inProgressUsd}) — بانتظار الاعتماد ${r.customers.pendingApproval.count} دفعة (${r.customers.pendingApproval.usd} USD)`,
          `ذمم الموردين ${r.suppliers.totalUsd} — ذمم المناديب ${r.couriers.totalUsd}`,
          ...(r.customers.truncated ? ['عُرضت أكبر 1000 ذمة عميل فقط.'] : []),
        ],
      };
    },
  },
];

/** What this user may export (the screen shows only these). */
export function exportCatalog(ctx: Ctx) {
  if (!can(ctx.actor, 'exports.run')) return [];
  return DATASETS.filter((d) => canAny(ctx.actor, d.needs)).map((d) => ({ key: d.key, label: d.label, filters: d.filterKeys, formats: EXPORT_FORMATS }));
}

const safeFilters = (f: Filters | undefined) =>
  Object.fromEntries(
    Object.entries(f ?? {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .slice(0, 20)
      .map(([k, v]) => [k.slice(0, 40), typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 120)]),
  );

/** Builds the file. Requires `exports.run` plus whatever the underlying screen/report requires. */
export async function runExport(ctx: Ctx, dataset: string, format: ExportFormat, filters: Filters = {}) {
  assertCan(ctx, 'exports.run');
  const ds = DATASETS.find((d) => d.key === dataset);
  if (!ds) throw badRequest('UNKNOWN_DATASET', 'نوع التصدير غير معروف');
  if (!EXPORT_FORMATS.includes(format)) throw badRequest('INVALID_FORMAT', 'الصيغ المدعومة: csv أو xlsx أو pdf');
  if (!canAny(ctx.actor, ds.needs)) throw forbidden();
  const settings = await loadSettings(reader(ctx));
  const tz = settings.get<string>('locale.default_timezone');
  const table = await ds.build(ctx, filters ?? {});
  const now = ctx.now();
  const buffer =
    format === 'csv'
      ? toCsv(table, tz)
      : format === 'xlsx'
        ? await toXlsx(table, tz)
        : await toPdf(table, { tz, now, company: settings.get<string>('company.name'), navy: settings.get<string>('brand.primary') });
  await audit(ctx, { action: 'export.run', entityType: 'export', entityId: null, after: { dataset, format, rows: table.rows.length, filters: safeFilters(filters) } });
  return {
    filename: `${dataset.replace('.', '-')}-${now.toISOString().slice(0, 10)}.${format}`,
    contentType: CONTENT_TYPE[format],
    buffer,
    rows: table.rows.length,
  };
}

const CONTENT_TYPE: Record<ExportFormat, string> = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

/** CSV of an arbitrary table (the import error report). Same protection, same format. */
export function tableToCsv(headers: string[], rows: Cell[][]) {
  return toCsv({ title: 'export', headers, rows });
}
