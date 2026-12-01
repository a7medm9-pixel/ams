import { isolateLtr } from '../pdf/bidi';
import { collect, drawText, newDoc, textWidth, wrapText } from '../pdf/doc';
import type { Cell, ExportTable } from './index';

/**
 * PDF export of a table (spec §10): the same rows, columns and notes as the CSV / XLSX of the same export, laid out as a printable
 * right-to-left table — first column on the right, header repeated on every page, page numbers, period / basis / "provisional" notes
 * printed under the title where they are seen first.
 *
 * A PDF is for reading and printing, so very long cells are cut with an ellipsis and the number of rows is limited
 * (`MAX_PDF_ROWS`); both facts are stated on the page. The complete data is always in the CSV / XLSX export.
 */
export const MAX_PDF_ROWS = 2000;

export interface PdfOptions {
  /** IANA time zone used to print dates and the "generated at" stamp */
  tz: string;
  company: string;
  now: Date;
  navy?: string;
  zebra?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
function stamp(d: Date, tz: string, withTime = true): string {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(d)) if (p.type !== 'literal') o[p.type] = p.value;
  return `${o.year}-${o.month}-${o.day}${withTime ? ` ${pad(Number(o.hour))}:${o.minute}` : ''}`;
}

const group = (intPart: string) => intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export function formatNumber(v: number, decimals: number | null): string {
  if (!Number.isFinite(v)) return '';
  const s = decimals === null ? String(v) : v.toFixed(decimals);
  const neg = s.startsWith('-');
  const [i, f] = (neg ? s.slice(1) : s).split('.');
  return `${neg ? '-' : ''}${group(i)}${f ? `.${f}` : ''}`;
}

function cellText(v: Cell, col: number, t: ExportTable, tz: string): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : stamp(v, tz);
  if (typeof v === 'boolean') return v ? 'نعم' : 'لا';
  if (typeof v === 'number') return formatNumber(v, t.money?.includes(col) ? 2 : t.counts?.includes(col) ? 0 : null);
  return v;
}

// page geometry (points)
const MARGIN = 26;
const ROW_H = 15.5;
const HEAD_H = 19;
const TITLE_BLOCK = 46;
const NOTE_LINE = 10.5;
const FOOT_H = 20;

export async function toPdf(t: ExportTable, o: PdfOptions): Promise<Buffer> {
  const wide = t.headers.length > 11;
  const doc = newDoc({ size: wide ? 'A3' : 'A4', landscape: true, margin: 0, title: t.title });
  doc.addPage();
  const PW = doc.page.width;
  const PH = doc.page.height;
  const avail = PW - 2 * MARGIN;
  const navy = o.navy ?? '#10243B';
  const zebra = o.zebra ?? '#F4F6F9';

  const rows = t.rows.slice(0, MAX_PDF_ROWS);
  const cut = t.rows.length > rows.length;
  const text = rows.map((r) => t.headers.map((_, c) => cellText(r[c], c, t, o.tz)));

  // column widths: as wide as the content wants (sampled), then fitted to the page
  const SAMPLE = 250;
  let widths = t.headers.map((h, c) => {
    let w = textWidth(doc, h, { size: 8.5, bold: true });
    for (let r = 0; r < Math.min(text.length, SAMPLE); r++) w = Math.max(w, textWidth(doc, text[r][c], { size: 8 }));
    return Math.min(230, Math.max(34, w + 10));
  });
  const sum = widths.reduce((a, b) => a + b, 0);
  const k = sum > avail ? avail / sum : Math.min(1.6, avail / sum);
  widths = widths.map((w) => w * k);

  // the notes (period, basis, provisional flags …) go right under the title, wrapped to the page width
  const notes = (t.notes ?? []).flatMap((n) => wrapText(doc, n, avail, { size: 8 }));
  if (cut) notes.push(...wrapText(doc, `يعرض ملف PDF أول ${MAX_PDF_ROWS} صفاً من أصل ${t.rows.length}. الملف الكامل متاح بصيغة Excel أو CSV.`, avail, { size: 8 }));
  const firstTop = MARGIN + TITLE_BLOCK + (notes.length ? notes.length * NOTE_LINE + 6 : 0);
  const otherTop = MARGIN;
  const bottom = PH - MARGIN - FOOT_H;
  const capacity = (top: number) => Math.max(1, Math.floor((bottom - top - HEAD_H) / ROW_H));
  const pages = Math.max(1, 1 + Math.ceil(Math.max(0, text.length - capacity(firstTop)) / capacity(otherTop)));

  let anyCut = false;
  const header = (top: number) => {
    doc.rect(MARGIN, top, avail, HEAD_H).fill(navy);
    let right = PW - MARGIN;
    t.headers.forEach((h, c) => {
      const w = widths[c];
      drawText(doc, h, right - w + 3, top + 12.8, { size: 8.5, bold: true, color: '#FFFFFF', width: w - 6, align: 'right', minSize: 6, baseline: true });
      right -= w;
    });
  };
  const footer = (page: number) => {
    const y = PH - MARGIN + 4;
    doc.moveTo(MARGIN, y - 8).lineTo(PW - MARGIN, y - 8).lineWidth(0.4).stroke('#999999');
    drawText(doc, `صفحة ${page} من ${pages}`, PW - MARGIN - 160, y, { size: 7.5, width: 160, align: 'right', color: '#333333', baseline: true });
    drawText(doc, `${o.company} · ${stamp(o.now, o.tz)}`, MARGIN, y, { size: 7.5, width: 300, align: 'left', color: '#333333', baseline: true, dir: 'ltr' });
  };

  let page = 1;
  let top = firstTop;
  // title block
  drawText(doc, t.title, MARGIN, MARGIN + 17, { size: 16, bold: true, color: navy, width: avail, align: 'right', baseline: true, minSize: 10 });
  drawText(doc, `${o.company} — تاريخ الإنشاء: ${isolateLtr(stamp(o.now, o.tz))} — عدد الصفوف: ${t.rows.length}`, MARGIN, MARGIN + 33, { size: 8.5, color: '#333333', width: avail, align: 'right', baseline: true, minSize: 6 });
  notes.forEach((n, i) => drawText(doc, n, MARGIN, MARGIN + TITLE_BLOCK + 8 + i * NOTE_LINE, { size: 8, color: '#222222', width: avail, align: 'right', baseline: true, minSize: 6 }));
  header(top);
  let y = top + HEAD_H;
  let onPage = 0;
  for (let r = 0; r < text.length; r++) {
    if (y + ROW_H > bottom) {
      footer(page);
      doc.addPage();
      page++;
      top = otherTop;
      header(top);
      y = top + HEAD_H;
      onPage = 0;
    }
    if (onPage % 2 === 1) doc.rect(MARGIN, y, avail, ROW_H).fill(zebra);
    let right = PW - MARGIN;
    text[r].forEach((s, c) => {
      const w = widths[c];
      const res = drawText(doc, s, right - w + 3, y + 10.8, { size: 8, width: w - 6, align: 'right', minSize: 6, baseline: true, color: '#000000' });
      if (res.text !== s) anyCut = true;
      right -= w;
    });
    y += ROW_H;
    onPage++;
  }
  if (!text.length) drawText(doc, 'لا توجد بيانات ضمن المرشّحات المحددة', MARGIN, y + 12, { size: 9, width: avail, align: 'center', baseline: true });
  else {
    doc.moveTo(MARGIN, y).lineTo(PW - MARGIN, y).lineWidth(0.6).stroke(navy);
    if (anyCut) drawText(doc, 'الخلايا المختصرة بعلامة (…) كاملة في ملف Excel أو CSV.', MARGIN, y + 11, { size: 7.5, color: '#333333', width: avail, align: 'right', baseline: true });
  }
  footer(page);
  return collect(doc);
}

