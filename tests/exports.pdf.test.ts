import { beforeAll, describe, expect, it } from 'vitest';
import { DATASETS, EXPORT_FORMATS, exportCatalog, runExport, type ExportTable } from '@/server/exports';
import { formatNumber, MAX_PDF_ROWS, toPdf } from '@/server/exports/pdf';
import { mkOrder } from './flow-helpers';
import { world, type World } from './helpers';
import { pdfInfo, pdfWords, type Word } from './pdf-helpers';

// "now" is deliberately on another day than the dates used in the rows, so a date in the title block cannot be mistaken for a cell
const OPTS = { tz: 'Asia/Damascus', company: 'AS GROUP', now: new Date('2026-12-15T07:00:00Z') };
/** letters of a word, sorted and without punctuation: poppler may return Arabic words in either direction, with a trailing colon etc. */
const canon = (s: string) => [...s.replace(/[:؛،.…—\-()]/g, '')].sort().join('');
const find = (words: Word[], text: string) => words.filter((x) => canon(x.text) === canon(text));

const table = (n: number, extra: Partial<ExportTable> = {}): ExportTable => ({
  title: 'اختبار التصدير',
  headers: ['المرجع', 'العميل', 'المبلغ', 'الكمية'],
  rows: Array.from({ length: n }, (_, i) => [`ORD-${i + 1}`, `عميل ${i + 1}`, (i + 1) * 10.5, i + 1]),
  money: [2],
  counts: [3],
  ...extra,
});

describe('number formatting', () => {
  it('groups thousands, keeps the sign in front, and respects the decimals of the column', () => {
    expect(formatNumber(1234.5, 2)).toBe('1,234.50');
    expect(formatNumber(-1234567.891, 2)).toBe('-1,234,567.89');
    expect(formatNumber(0, 2)).toBe('0.00');
    expect(formatNumber(12, 0)).toBe('12');
    expect(formatNumber(1234, null)).toBe('1,234');
    expect(formatNumber(0.5, null)).toBe('0.5');
    expect(formatNumber(Number.NaN, 2)).toBe('');
  });
});

describe('PDF table layout', () => {
  it('is a valid landscape A4 PDF with every row and column, first column on the right', async () => {
    const pdf = await toPdf(table(5), OPTS);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const info = await pdfInfo(pdf);
    expect(info['Pages']).toBe('1');
    expect(info['Page size']).toMatch(/^84[12](\.\d+)? x 59[45](\.\d+)? pts/);
    const words = await pdfWords(pdf);
    for (let i = 1; i <= 5; i++) expect(words.some((x) => x.text === `ORD-${i}`), `row ${i}`).toBe(true);
    const x = (h: string) => find(words, h)[0].xMin;
    // right-to-left: the first header is the right-most
    expect(x('المرجع')).toBeGreaterThan(x('العميل'));
    expect(x('العميل')).toBeGreaterThan(x('المبلغ'));
    expect(x('المبلغ')).toBeGreaterThan(x('الكمية'));
    // money has two decimals and thousands separators, counts none
    expect(words.some((w) => w.text === '10.50')).toBe(true);
    expect(words.some((w) => w.text === '52.50')).toBe(true);
  });

  it('keeps the minus sign of a negative amount and the plus sign of a phone on their natural (left) side', async () => {
    const t: ExportTable = { title: 'x', headers: ['الهاتف', 'الرصيد'], rows: [['+963933010001', -1234.5], ['+971501234567', -0.5]], money: [1], phones: [0] };
    const words = await pdfWords(await toPdf(t, OPTS));
    expect(words.some((w) => w.text === '-1,234.50')).toBe(true);
    expect(words.some((w) => w.text === '-0.50')).toBe(true);
    expect(words.some((w) => w.text === '+963933010001')).toBe(true);
    expect(words.some((w) => w.text === '+971501234567')).toBe(true);
    expect(words.some((w) => /^[\d.,]+[-+]$/.test(w.text))).toBe(false);
  });

  it('prints dates in the company time zone, booleans as yes/no, and leaves null cells empty', async () => {
    const instant = new Date('2026-11-29T20:30:00Z'); // 23:30 in Damascus, 04:30 next day in Shanghai
    const t: ExportTable = { title: 'x', headers: ['التاريخ', 'مدفوع', 'ملاحظة'], rows: [[instant, true, null], [instant, false, null]] };
    const damascus = await pdfWords(await toPdf(t, OPTS));
    expect(damascus.filter((w) => w.text === '2026-11-29')).toHaveLength(2);
    expect(damascus.filter((w) => w.text === '23:30')).toHaveLength(2);
    expect(damascus.some((w) => canon(w.text) === canon('نعم'))).toBe(true);
    expect(damascus.some((w) => canon(w.text) === canon('لا'))).toBe(true);
    const shanghai = await pdfWords(await toPdf(t, { ...OPTS, tz: 'Asia/Shanghai' }));
    expect(shanghai.filter((w) => w.text === '2026-11-30')).toHaveLength(2);
    expect(shanghai.filter((w) => w.text === '04:30')).toHaveLength(2);
  });

  it('prints text that looks like a formula exactly as it is (a PDF has no formulas to neutralise)', async () => {
    const t: ExportTable = { title: 'x', headers: ['اسم'], rows: [['=HYPERLINK("http://x")'], ['+SUM(A1)'], ['@cmd']] };
    const words = await pdfWords(await toPdf(t, OPTS));
    expect(words.some((w) => w.text === '=HYPERLINK("http://x")')).toBe(true);
    expect(words.some((w) => w.text === '+SUM(A1)')).toBe(true);
    expect(words.some((w) => w.text.startsWith("'"))).toBe(false);
  });

  it('paginates: the header repeats on every page, rows are neither lost nor duplicated, page numbers count to the total', async () => {
    const pdf = await toPdf(table(130), OPTS);
    const pages = Number((await pdfInfo(pdf))['Pages']);
    expect(pages).toBeGreaterThan(2);
    const words = await pdfWords(pdf);
    for (let p = 1; p <= pages; p++) {
      const onPage = words.filter((w) => w.page === p);
      expect(find(onPage, 'المرجع'), `header on page ${p}`).toHaveLength(1);
      expect(onPage.some((w) => w.text === String(p)), `page number ${p}`).toBe(true);
      expect(onPage.some((w) => w.text === String(pages)), `total on page ${p}`).toBe(true);
    }
    const refs = words.filter((w) => /^ORD-\d+$/.test(w.text)).map((w) => w.text);
    expect(refs).toHaveLength(130);
    expect(new Set(refs).size).toBe(130);
    // the header sits at the same height on every page after the first
    const ys = Array.from({ length: pages - 1 }, (_, i) => find(words.filter((w) => w.page === i + 2), 'المرجع')[0].yMin);
    expect(new Set(ys.map((y) => Math.round(y))).size).toBe(1);
  });

  it('prints the notes (period, basis, provisional) under the title, before the first row', async () => {
    const t = table(3, { notes: ['الفترة: 2026-11-01 إلى 2026-11-30 — الأساس: تُحتسب المبيعات عند التسليم.', 'مؤقت: يتضمن الرقم شحنات لم تُغلق بعد.'] });
    const words = await pdfWords(await toPdf(t, OPTS));
    const provisional = find(words, 'مؤقت')[0];
    const basis = find(words, 'الأساس')[0];
    const firstRow = words.find((w) => w.text === 'ORD-1')!;
    const header = find(words, 'المرجع')[0];
    expect(provisional && basis).toBeTruthy();
    expect(provisional.yMin).toBeLessThan(header.yMin);
    expect(basis.yMin).toBeLessThan(header.yMin);
    expect(header.yMin).toBeLessThan(firstRow.yMin);
    expect(words.some((w) => w.text === '2026-11-01')).toBe(true);
    expect(words.some((w) => w.text === '2026-11-30')).toBe(true);
  });

  it('long notes wrap instead of running off the page', async () => {
    const long = 'تفسير طويل للأساس المحاسبي '.repeat(30);
    const words = await pdfWords(await toPdf(table(2, { notes: [long] }), OPTS));
    expect(Math.max(...words.map((w) => w.xMax))).toBeLessThanOrEqual(842);
    expect(Math.min(...words.map((w) => w.xMin))).toBeGreaterThanOrEqual(0);
  });

  it('cuts cells that cannot fit with an ellipsis and says where the full text is', async () => {
    const t: ExportTable = { title: 'x', headers: ['أ', 'ب'], rows: [['قصير', 'نص طويل جداً '.repeat(40)], ['قصير', 'نص']] };
    const words = await pdfWords(await toPdf(t, OPTS));
    expect(words.some((w) => w.text.includes('…'))).toBe(true);
    expect(find(words, 'المختصرة')).toHaveLength(1);
    expect(find(words, 'الخلايا')).toHaveLength(1);
  });

  it(`stops at ${MAX_PDF_ROWS} rows and says so (the complete data stays in Excel/CSV)`, async () => {
    const pdf = await toPdf(table(MAX_PDF_ROWS + 25), OPTS);
    const words = await pdfWords(pdf);
    const refs = new Set(words.filter((w) => /^ORD-\d+$/.test(w.text)).map((w) => w.text));
    expect(refs.size).toBe(MAX_PDF_ROWS);
    expect(refs.has(`ORD-${MAX_PDF_ROWS}`)).toBe(true);
    expect(refs.has(`ORD-${MAX_PDF_ROWS + 1}`)).toBe(false);
    expect(words.some((w) => w.page === 1 && w.text === String(MAX_PDF_ROWS))).toBe(true);
    expect(words.some((w) => w.page === 1 && w.text === String(MAX_PDF_ROWS + 25))).toBe(true);
  }, 120_000);

  it('uses A3 for wide tables so the columns stay readable', async () => {
    const headers = Array.from({ length: 14 }, (_, i) => `عمود ${i + 1}`);
    const t: ExportTable = { title: 'x', headers, rows: [headers.map((_, i) => `قيمة ${i + 1}`)] };
    expect((await pdfInfo(await toPdf(t, OPTS)))['Page size']).toMatch(/^1190(\.\d+)? x 84[12](\.\d+)? pts/);
  });

  it('an empty table is still a valid one-page file that says there is no data', async () => {
    const pdf = await toPdf(table(0), OPTS);
    expect((await pdfInfo(pdf))['Pages']).toBe('1');
    const words = await pdfWords(pdf);
    expect(find(words, 'المرجع')).toHaveLength(1);
    expect(words.some((w) => canon(w.text) === canon('بيانات'))).toBe(true);
  });

  it('survives awkward text: control characters, mixed scripts, huge numbers, very long unbroken strings', async () => {
    const t: ExportTable = {
      title: 'عنوان (USD) — 2026',
      headers: ['نص', 'رقم'],
      rows: [['a\u0000b\u200Fc\u202E d', 1e15], ['x'.repeat(500), -1e-7], ['\u200Fالعربية and English معاً 123', 12345678901.236]],
      money: [1],
    };
    const pdf = await toPdf(t, OPTS);
    expect(pdf.length).toBeGreaterThan(1000);
    const words = await pdfWords(pdf);
    expect(words.some((w) => w.text === '1,000,000,000,000,000.00')).toBe(true);
    expect(words.some((w) => w.text === '123')).toBe(true);
  });
});

describe('PDF export through runExport: same rules as CSV and XLSX', () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
    await mkOrder(w, { name: 'خالد المحمد', items: [{ qty: 2, sell: '40' }] });
    await mkOrder(w, { name: 'سوزان العلي', country: 'CN', method: 'slow', items: [{ qty: 5, sell: '12' }], by: w.sales2 });
  });

  it('is a supported format, listed in the catalog', async () => {
    expect(EXPORT_FORMATS).toEqual(['csv', 'xlsx', 'pdf']);
    for (const c of exportCatalog(w.admin)) expect(c.formats).toContain('pdf');
  });

  it('returns a PDF with the right type, extension and row count; the rows are the screen rows', async () => {
    const pdf = await runExport(w.admin, 'orders', 'pdf');
    const csv = await runExport(w.admin, 'orders', 'csv');
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.filename).toMatch(/^orders-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(pdf.rows).toBe(csv.rows);
    expect(pdf.rows).toBe(2);
    expect(pdf.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    const refs = [...csv.buffer.toString('utf8').matchAll(/ORD-\d{4}-\d{5}/g)].map((m) => m[0]);
    expect(refs).toHaveLength(2);
    const words = await pdfWords(pdf.buffer);
    for (const r of refs) expect(words.some((x) => x.text === r), r).toBe(true);
  });

  it('applies the same filters as the other formats', async () => {
    const mine = await runExport(w.admin, 'orders', 'pdf', { salesId: w.ids.sales2 });
    expect(mine.rows).toBe(1);
    const none = await runExport(w.admin, 'orders', 'pdf', { status: 'delivered' });
    expect(none.rows).toBe(0);
  });

  it('every dataset can be produced as PDF by the admin, with the same number of rows as CSV', async () => {
    for (const d of DATASETS) {
      const pdf = await runExport(w.admin, d.key, 'pdf');
      const csv = await runExport(w.admin, d.key, 'csv');
      expect(pdf.rows, d.key).toBe(csv.rows);
      expect(Number((await pdfInfo(pdf.buffer))['Pages']), d.key).toBeGreaterThanOrEqual(1);
    }
  });

  it('for every role and dataset PDF is allowed exactly when CSV is, and refused with the same error otherwise', async () => {
    for (const who of ['admin', 'sales', 'sales2', 'purchasing', 'warehouse', 'logistics', 'courier', 'accountant'] as const) {
      const ctx = w[who];
      for (const d of DATASETS) {
        const outcome = async (fmt: 'csv' | 'pdf') => {
          try {
            return { ok: true, rows: (await runExport(ctx, d.key, fmt)).rows };
          } catch (e: any) {
            return { ok: false, code: e.code, status: e.status };
          }
        };
        expect(await outcome('pdf'), `${who} / ${d.key}`).toEqual(await outcome('csv'));
      }
    }
  });

  it('is audited with format "pdf", and an unknown format is still refused', async () => {
    await runExport(w.admin, 'customers', 'pdf');
    const last = (await w.db.query<any>("SELECT after FROM audit_logs WHERE action = 'export.run' ORDER BY id DESC LIMIT 1")).rows[0];
    expect(last.after).toMatchObject({ dataset: 'customers', format: 'pdf' });
    await expect(runExport(w.admin, 'orders', 'docx' as any)).rejects.toMatchObject({ code: 'INVALID_FORMAT', status: 400 });
  });
});
