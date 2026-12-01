import Decimal from 'decimal.js';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../errors';
import { canSeeWarehouse } from '../logistics/packages';
import { drawCode128, drawQr } from '../pdf/barcode';
import { collect, drawText, mm, newDoc, type Doc, type TextOpts } from '../pdf/doc';
import { loadSettings } from '../settings';

/**
 * Package labels (spec §5.3): one PDF page per package, sized to the label stock chosen in the settings.
 *
 * Content: company name (text, no invented logo), package number, a Code 128 barcode and a QR code that both carry exactly the package
 * number, destination, shipping type, piece count (+ weight / origin / shipment when known). The customer's name and phone are NOT
 * printed unless an operational need is stated, the user holds `packages.label_customer` AND the admin switched
 * `labels.allow_customer_info` on; every print is audited per package.
 *
 * The page is drawn in design units (mm) and scaled vertically to fit the stock (shrunk when short, grown up to 15 % when tall); widths
 * always follow the stock width.
 */

export const MAX_LABELS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LabelOptions {
  /** also print the customer's name and phone (needs the permission, the setting and a reason) */
  includeCustomer?: boolean;
  /** the operational need for printing customer data (required with includeCustomer; kept in the audit log) */
  reason?: string | null;
}

export interface LabelData {
  id: string;
  code: string;
  status: string;
  shippingMethod: 'fast' | 'slow';
  originCountry: string | null;
  destinationCountry: string;
  destinationWarehouse: string | null;
  /** pieces in the package; null while the contents are not matched to orders yet */
  units: number | null;
  weightKg: string | null;
  shipmentRef: string | null;
  /** a label for this package was printed before */
  reprint: boolean;
  /** null unless customer data was requested AND allowed */
  customers: { name: string; phone: string }[] | null;
}

const METHOD_AR: Record<string, string> = { fast: 'شحن سريع', slow: 'شحن بطيء' };

let regionNames: Intl.DisplayNames | null = null;
/** Arabic country name from an ISO code (falls back to the code itself). */
export function countryName(code: string | null | undefined): string | null {
  if (!code) return null;
  try {
    regionNames ??= new Intl.DisplayNames(['ar'], { type: 'region' });
    const n = regionNames.of(code.toUpperCase());
    return n && n !== code.toUpperCase() ? n : code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

/** "2026-11-30 10:24" in the given IANA time zone. */
export function stamp(d: Date, tz: string): string {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}

/**
 * Reads what a label shows. Enforces: permission, package visibility (warehouse scope — an invisible package is simply "not found"),
 * and the customer-data rules. Nothing is written here.
 */
export async function loadLabelData(ctx: Ctx, packageIds: string[], opts: LabelOptions = {}): Promise<LabelData[]> {
  assertCan(ctx, 'packages.label');
  const ids = [...new Set(packageIds ?? [])];
  if (!ids.length) throw badRequest('PACKAGES_REQUIRED', 'اختر طرداً واحداً على الأقل');
  if (ids.length > MAX_LABELS) throw badRequest('TOO_MANY_LABELS', `الحد الأقصى ${MAX_LABELS} ملصقاً في الطباعة الواحدة`);
  if (ids.some((i) => typeof i !== 'string' || !UUID.test(i))) throw badRequest('INVALID_ID', 'معرّف طرد غير صالح');
  const q = reader(ctx);

  const wantCustomer = !!opts.includeCustomer;
  if (wantCustomer) {
    if (!can(ctx.actor, 'packages.label_customer')) throw forbidden('طباعة بيانات العميل على الملصق تتطلب صلاحية خاصة');
    if (!(await loadSettings(q)).get<boolean>('labels.allow_customer_info')) {
      throw new AppError('LABEL_CUSTOMER_DISABLED', 'طباعة بيانات العميل على الملصق غير مفعّلة في الإعدادات', 403);
    }
    if ((opts.reason ?? '').trim().length < 3) throw badRequest('REASON_REQUIRED', 'اذكر الحاجة التشغيلية لطباعة بيانات العميل على الملصق');
  }

  const rows = (
    await q.query<any>(
      `SELECT p.id, p.code, p.status, p.shipping_method, p.origin_country, p.destination_country, p.warehouse_id, p.weight_kg::text AS weight_kg, p.label_printed_at,
              (SELECT SUM(pi.qty)::int FROM package_items pi WHERE pi.package_id = p.id) AS units,
              s.ref AS shipment_ref, dw.name AS destination_warehouse
         FROM packages p
         LEFT JOIN shipment_packages sp ON sp.package_id = p.id AND sp.active
         LEFT JOIN shipments s ON s.id = sp.shipment_id
         LEFT JOIN warehouses dw ON dw.id = s.destination_warehouse_id
        WHERE p.id = ANY($1::uuid[])`,
      [ids],
    )
  ).rows;
  const byId = new Map<string, any>(rows.map((r) => [r.id, r]));

  const customers = new Map<string, { name: string; phone: string }[]>();
  if (wantCustomer) {
    const cs = (
      await q.query<{ package_id: string; full_name: string; phone: string }>(
        `SELECT DISTINCT pi.package_id, c.full_name, c.phone
           FROM package_items pi JOIN order_items oi ON oi.id = pi.order_item_id JOIN orders o ON o.id = oi.order_id JOIN customers c ON c.id = o.customer_id
          WHERE pi.package_id = ANY($1::uuid[]) ORDER BY pi.package_id, c.full_name`,
        [ids],
      )
    ).rows;
    for (const c of cs) customers.set(c.package_id, [...(customers.get(c.package_id) ?? []), { name: c.full_name, phone: c.phone }]);
  }

  return ids.map((id) => {
    const r = byId.get(id);
    if (!r || !(canSeeWarehouse(ctx, r.warehouse_id) || can(ctx.actor, 'shipments.view'))) throw notFound('الطرد');
    if (r.status === 'cancelled') throw unprocessable('PACKAGE_CANCELLED', `الطرد ${r.code} ملغى — لا تُطبع له ملصقات`);
    return {
      id: r.id,
      code: r.code,
      status: r.status,
      shippingMethod: r.shipping_method,
      originCountry: r.origin_country,
      destinationCountry: r.destination_country,
      destinationWarehouse: r.destination_warehouse ?? null,
      units: r.units ?? null,
      weightKg: r.weight_kg != null ? new Decimal(r.weight_kg).toDecimalPlaces(3).toString() : null,
      shipmentRef: r.shipment_ref ?? null,
      reprint: r.label_printed_at != null,
      customers: wantCustomer ? (customers.get(id) ?? []) : null,
    } satisfies LabelData;
  });
}

// ───────────────────────── drawing ─────────────────────────
interface Env {
  /** stock size in mm */
  W: number;
  H: number;
  company: string;
  footer: string;
  tz: string;
  now: Date;
  navy: string;
  gold: string;
}

/** Drawing surface. In "measure" mode nothing is drawn, so the same layout code tells how tall the content is. */
interface Painter {
  rect(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; lw?: number }): void;
  line(x1: number, y1: number, x2: number, y2: number, lw?: number): void;
  text(t: string, x: number, baseline: number, o: Omit<TextOpts, 'baseline' | 'width'> & { width?: number }): void;
  code128(text: string, x: number, y: number, w: number, h: number): void;
  qr(text: string, x: number, y: number, size: number): void;
}

const MEASURE: Painter = { rect() {}, line() {}, text() {}, code128() {}, qr() {} };

function painter(doc: Doc): Painter {
  return {
    rect(x, y, w, h, o) {
      doc.save();
      doc.rect(mm(x), mm(y), mm(w), mm(h));
      if (o.fill && o.stroke) doc.lineWidth(o.lw ?? 0.6).fillAndStroke(o.fill, o.stroke);
      else if (o.fill) doc.fill(o.fill);
      else doc.lineWidth(o.lw ?? 0.6).stroke(o.stroke ?? '#000000');
      doc.restore();
    },
    line(x1, y1, x2, y2, lw = 0.5) {
      doc.save();
      doc.lineWidth(lw).moveTo(mm(x1), mm(y1)).lineTo(mm(x2), mm(y2)).stroke('#000000');
      doc.restore();
    },
    text(t, x, baseline, o) {
      drawText(doc, t, mm(x), mm(baseline), { ...o, width: o.width !== undefined ? mm(o.width) : undefined, baseline: true });
    },
    code128: (text, x, y, w, h) => void drawCode128(doc, text, mm(x), mm(y), mm(w), mm(h)),
    qr: (text, x, y, size) => void drawQr(doc, text, mm(x), mm(y), mm(size)),
  };
}

const PT = 25.4 / 72; // one point in mm

/**
 * The label layout. All vertical sizes and font sizes are multiplied by `k` (< 1 when the stock is shorter than the design); returns the
 * y (mm) where the content ends, i.e. the height this layout needs.
 */
function layout(P: Painter, d: LabelData, e: Env, k: number): number {
  const { W, H } = e;
  const M = 4;
  const innerW = W - 2 * M;
  const fs = (pt: number, min = 6) => Math.max(min, pt * k);
  let y = 0;

  // header: company name in white on the brand colour, accent line under it
  const hb = 15 * k;
  P.rect(0, 0, W, hb, { fill: e.navy });
  const hs = fs(22, 12);
  P.text(e.company, 0, hb / 2 + 0.36 * hs * PT, { size: hs, bold: true, color: '#FFFFFF', width: W, align: 'center', minSize: 9 });
  P.rect(0, hb, W, 0.9 * k, { fill: e.gold });
  y = hb + 0.9 * k + 4 * k;

  // Code 128 (the human-readable number sits right under the bars)
  const bw = Math.min(innerW, 110);
  const bh = 22 * k;
  P.code128(d.code, (W - bw) / 2, y, bw, bh);
  y += bh + 0.5 * k;
  const cs = fs(19, 10);
  P.text(d.code, M, y + 0.78 * cs * PT, { size: cs, bold: true, dir: 'ltr', width: innerW, align: 'center', minSize: 8 });
  y += 8.5 * k + 2.5 * k;

  P.line(M, y, W - M, y);
  y += 3 * k;

  // QR on the left, the three key facts on the right (Arabic reads from the right)
  const qrS = Math.min(32 * k, innerW * 0.4);
  const fx = M + qrS + 3;
  const fw = W - M - fx;
  const field = (caption: string, value: string, x: number, top: number, w: number, o: { dir?: 'rtl' | 'ltr'; vsize?: number } = {}) => {
    P.text(caption, x, top + 2.6 * k, { size: fs(7.5, 6), color: '#333333', width: w, align: 'right', minSize: 5 });
    P.text(value, x, top + 8.4 * k, { size: fs(o.vsize ?? 13, 8), bold: true, width: w, align: 'right', dir: o.dir, minSize: 7 });
  };
  const FH = 10.5 * k;
  P.qr(d.code, M, y, qrS);
  const dest = [countryName(d.destinationCountry) ?? d.destinationCountry, d.destinationWarehouse].filter(Boolean).join(' — ');
  field('الوجهة', dest, fx, y, fw, { vsize: 14 });
  field('نوع الشحن', METHOD_AR[d.shippingMethod] ?? d.shippingMethod, fx, y + FH, fw, { vsize: 14 });
  field('عدد القطع', d.units != null ? `${d.units} قطعة` : 'غير محدد', fx, y + 2 * FH, fw, { vsize: 14 });
  y += Math.max(qrS, 3 * FH) + 3 * k;

  // secondary facts: two cells, then the shipment when the package is in one
  P.line(M, y, W - M, y);
  y += 1.5 * k;
  const half = (innerW - 4) / 2;
  field('المنشأ', countryName(d.originCountry) ?? '—', M + half + 4, y, half);
  field('الوزن', d.weightKg != null ? `${d.weightKg} كغ` : '—', M, y, half);
  y += FH + 1 * k;
  if (d.shipmentRef) {
    P.line(M, y, W - M, y, 0.3);
    y += 1 * k;
    field('الشحنة', d.shipmentRef, M, y, innerW, { dir: 'ltr' });
    y += FH + 1 * k;
  }

  // customer data: only when requested and allowed (see loadLabelData)
  if (d.customers) {
    const shown = d.customers.slice(0, 2);
    const extra = d.customers.length - shown.length;
    const lines = shown.length + (extra > 0 ? 1 : 0);
    const boxH = 5.5 * k + Math.max(1, lines) * 6.2 * k + 1.5 * k;
    y += 1 * k;
    P.rect(M, y, innerW, boxH, { stroke: '#000000', lw: 0.8 });
    P.text('العميل (بيانات تشغيلية)', M + 2, y + 3.4 * k, { size: fs(7.5, 6), color: '#333333', width: innerW - 4, align: 'right', minSize: 5 });
    let by = y + 5.5 * k + 4.3 * k;
    for (const c of shown) {
      const sz = fs(11, 8);
      P.text(c.phone, M + 2, by, { size: sz, bold: true, dir: 'ltr', width: 36, align: 'left', minSize: 7 });
      P.text(c.name, M + 2 + 38, by, { size: sz, bold: true, width: innerW - 4 - 38, align: 'right', minSize: 6.5 });
      by += 6.2 * k;
    }
    if (extra > 0) P.text(`+${extra} عملاء آخرون`, M + 2, by, { size: fs(8.5, 6.5), width: innerW - 4, align: 'right', minSize: 6 });
    if (!shown.length) P.text('لا توجد طلبات مرتبطة بالطرد', M + 2, by, { size: fs(8.5, 6.5), width: innerW - 4, align: 'right', minSize: 6 });
    y += boxH + 1 * k;
  }

  // footer, pinned near the bottom edge of the stock, clear of the printer's unprintable margin (its height is FOOTER_MM and is not scaled)
  const fy = Math.max(y + 7, H - 3.4);
  P.line(M, fy - 3.6, W - M, fy - 3.6, 0.3);
  const fw1 = innerW * 0.36;
  const fw3 = innerW * 0.24;
  P.text(stamp(e.now, e.tz), M, fy, { size: 7, dir: 'ltr', width: fw1, align: 'left', minSize: 5 });
  if (e.footer) P.text(e.footer, M + fw1, fy, { size: 7, width: innerW - fw1 - fw3, align: 'center', minSize: 5 });
  if (d.reprint) P.text('إعادة طباعة', W - M - fw3, fy, { size: 8, bold: true, width: fw3, align: 'right', minSize: 6 });
  return y;
}

const FOOTER_MM = 10;

export function drawLabel(doc: Doc, d: LabelData, e: Env) {
  // measure first, then shrink vertically when the design is taller than the stock (the footer keeps its own height)
  const content = layout(MEASURE, d, e, 1);
  // shorter stock → shrink; taller stock → grow a little (up to 15 %) so the page does not look empty
  const k = Math.min(1.15, (e.H - FOOTER_MM) / content);
  layout(painter(doc), d, e, k);
}

export interface LabelsResult {
  buffer: Buffer;
  filename: string;
  contentType: 'application/pdf';
  count: number;
}

/**
 * Renders the labels (one page each) and records the print: `label_printed_at` and one audit row per package (customer data prints
 * get their own action and keep the stated reason). Nothing is recorded when rendering fails.
 */
export async function renderLabelsPdf(ctx: Ctx, packageIds: string[], opts: LabelOptions = {}): Promise<LabelsResult> {
  const data = await loadLabelData(ctx, packageIds, opts);
  const s = await loadSettings(reader(ctx));
  const W = s.get<number>('labels.width_mm');
  const H = s.get<number>('labels.height_mm');
  const now = ctx.now();
  const env: Env = {
    W,
    H,
    company: s.get<string>('company.name'),
    footer: s.get<string>('labels.footer_text'),
    tz: s.get<string>('locale.default_timezone'),
    now,
    navy: s.get<string>('brand.primary'),
    gold: s.get<string>('brand.accent'),
  };
  const doc = newDoc({ size: [mm(W), mm(H)], title: data.length === 1 ? `ملصق الطرد ${data[0].code}` : `ملصقات الطرود (${data.length})` });
  for (const d of data) {
    doc.addPage();
    drawLabel(doc, d, env);
  }
  const buffer = await collect(doc);

  const withCustomer = !!opts.includeCustomer;
  await inTx(ctx, async (tx, c) => {
    await tx.query('UPDATE packages SET label_printed_at = $2 WHERE id = ANY($1::uuid[])', [data.map((d) => d.id), now]);
    for (const d of data) {
      await audit(c, {
        action: withCustomer ? 'package.label_print_customer' : 'package.label_print',
        entityType: 'packages',
        entityId: d.id,
        after: { code: d.code, reprint: d.reprint, customerData: withCustomer, size: `${W}x${H}` },
        reason: withCustomer ? (opts.reason ?? '').trim() : null,
      });
    }
  });

  const day = stamp(now, env.tz).replace(/[- :]/g, '').slice(0, 12);
  return {
    buffer,
    filename: data.length === 1 ? `label-${data[0].code}.pdf` : `labels-${data.length}-${day}.pdf`,
    contentType: 'application/pdf',
    count: data.length,
  };
}
