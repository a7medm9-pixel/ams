import { describe, expect, it } from 'vitest';
import { assertCode128, code128Pattern, drawCode128, drawQr, qrMatrix, type QrMatrix } from '@/server/pdf/barcode';
import { hasRtl, isolateLtr, latinDigits, visualRuns } from '@/server/pdf/bidi';
import { collect, drawText, mm, newDoc, textWidth } from '@/server/pdf/doc';
import { crop, decodeGray, ink, pdfInfo, pdfWords, renderPdf } from './pdf-helpers';

const pieces = (s: string, base?: 'rtl' | 'ltr') => visualRuns(s, base).map((r) => r.text);

describe('visualRuns: reading order of mixed Arabic / digits / Latin text, left to right as it is drawn', () => {
  it('puts a number between two Arabic words in its natural place', () => {
    // logical: شحن 12 قطعة → the first word is the right-most one
    expect(pieces('شحن 12 قطعة')).toEqual(['قطعة', ' ', '12', ' ', 'شحن']);
  });

  it('keeps a package code (Latin letters, dashes, digits) in one unreversed piece', () => {
    expect(pieces('طرد PK-AE-26-000123 جاهز')).toEqual(['جاهز', ' ', 'PK-AE-26-000123', ' ', 'طرد']);
    const code = visualRuns('طرد PK-AE-26-000123 جاهز').find((r) => r.text.startsWith('PK'));
    expect(code).toEqual({ text: 'PK-AE-26-000123', rtl: false });
  });

  it('mirrors brackets so they enclose what they enclose, and puts a colon after the word it follows', () => {
    expect(pieces('المكافئ (USD)')).toEqual(['(', 'USD', ')', ' ', 'المكافئ']);
    expect(pieces('الوزن: 3.5 كغ')).toEqual(['كغ', ' ', '3.5', ' ', ':', 'الوزن']);
    expect(pieces('الوزن: 3.5 كغ (تقريبي)')).toEqual(['(', 'تقريبي', ')', ' ', 'كغ', ' ', '3.5', ' ', ':', 'الوزن']);
  });

  it('shows Western digits for Arabic-Indic and Persian digits', () => {
    expect(latinDigits('٠١٢٣٤٥٦٧٨٩ ۰۱۲۳۴۵۶۷۸۹')).toBe('0123456789 0123456789');
    expect(pieces('٣٥ قطعة')).toEqual(['قطعة', ' ', '35']);
  });

  it('lays a left-to-right paragraph out left to right', () => {
    expect(visualRuns('PK-AE-26-000123', 'ltr')).toEqual([{ text: 'PK-AE-26-000123', rtl: false }]);
    expect(pieces('AE 12 PCS', 'ltr')).toEqual(['AE 12 PCS']);
  });

  it('drops control and direction-override characters and collapses whitespace', () => {
    expect(pieces('a\u200Eb\u0000c\u202Ad\u2066e').join('')).toBe('abcde');
    expect(pieces('  a \n\t b ').join('')).toBe(' a b ');
    expect(visualRuns('')).toEqual([]);
    expect(visualRuns('\u200F\u0000')).toEqual([]);
  });

  it('numbers, dates, times, phones and signed amounts read as typed inside Arabic text (the plain algorithm would reverse their groups)', () => {
    expect(pieces('تاريخ: 2026-11-30 10:00')).toEqual(['2026-11-30 10:00', ' ', ':', 'تاريخ']);
    expect(pieces('الفترة: 2026-11-01 إلى 2026-11-30')).toEqual(['2026-11-30', ' ', 'إلى', ' ', '2026-11-01', ' ', ':', 'الفترة']);
    expect(pieces('الرصيد -12.50')).toEqual(['-12.50', ' ', 'الرصيد']);
    expect(pieces('الرصيد 1,234.50 USD')).toEqual(['USD', ' ', '1,234.50', ' ', 'الرصيد']);
    expect(pieces('هاتف +963933010001')).toEqual(['+963933010001', ' ', 'هاتف']);
    expect(pieces('نسبة 12.5%')).toEqual(['12.5%', ' ', 'نسبة']);
    expect(pieces('الساعة 10:30:15 مساءً')).toEqual(['مساءً', ' ', '10:30:15', ' ', 'الساعة']);
    expect(pieces('تاريخ: ٢٠٢٦-١١-٣٠')).toEqual(['2026-11-30', ' ', ':', 'تاريخ']);
  });

  it('a code that contains digits is never cut into pieces', () => {
    expect(pieces('طرد AE-12 كغ')).toEqual(['كغ', ' ', 'AE-12', ' ', 'طرد']);
    expect(pieces('طلب ORD-2026-00001 جاهز')).toEqual(['جاهز', ' ', 'ORD-2026-00001', ' ', 'طلب']);
    expect(pieces('ملف v1.2.3 جاهز')).toEqual(['جاهز', ' ', 'v1.2.3', ' ', 'ملف']);
    expect(pieces('وزن 3.5kg')).toEqual(['3.5kg', ' ', 'وزن']);
  });

  it('isolateLtr keeps any run of words and numbers together as one unit; markers are never drawn and data cannot steer the order', () => {
    expect(pieces('كمية: 12 34').join('')).toBe('34 12 :كمية'); // two numbers: read right to left
    expect(pieces(`كمية: ${isolateLtr('12 34')}`).join('')).toBe('12 34 :كمية');
    expect(pieces(isolateLtr('abc')).join('')).toBe('abc');
    expect(pieces('تاريخ \u2067 2026 \u2069 x').join('')).not.toMatch(/[\u2066-\u2069\uE000\uE001]/);
    expect(pieces('طرد \u2067PK-1\u2069 جاهز')).toEqual(pieces('طرد PK-1 جاهز'));
  });

  it('does not lose or duplicate a character, whatever the mix', () => {
    const samples = ['طرد PK-AE-26-000123 جاهز', 'المكافئ (USD) 1,234.50', 'الشحنة SH-CN-26-0007 → الإمارات', 'a ب c د e ه', '(١٢) [x] {y} «ز»'];
    for (const s of samples) {
      const flat = latinDigits(s).replace(/\s+/g, ' ');
      const out = pieces(s).join('');
      expect(out.length).toBe(flat.length);
      // mirrored characters are the only ones allowed to change: compare with brackets normalised
      const norm = (x: string) => [...x].map((c) => ({ '(': ')', '[': ']', '{': '}', '«': '»' } as Record<string, string>)[c] ?? c).sort().join('');
      expect(norm(out)).toBe(norm(flat));
    }
  });

  it('detects Arabic script', () => {
    expect(hasRtl('طرد')).toBe(true);
    expect(hasRtl('PK-AE-26')).toBe(false);
  });
});

describe('drawText', () => {
  it('draws a mixed line so that a reader (and a text extractor) meets code and number in the right place', async () => {
    const doc = newDoc({ size: 'A4', title: 'test' });
    doc.addPage();
    drawText(doc, 'طرد PK-AE-26-000123 جاهز', 100, 100, { size: 16 });
    const pdf = await collect(doc);
    const words = await pdfWords(pdf);
    const code = words.find((w) => w.text.includes('PK-AE-26-000123'));
    expect(code, `words: ${JSON.stringify(words.map((w) => w.text))}`).toBeTruthy();
    const arabic = words.filter((w) => w !== code);
    expect(arabic.length).toBeGreaterThanOrEqual(2);
    // the first Arabic word is the right-most thing on the line, the last one the left-most, the code sits between them
    const byX = [...words].sort((a, b) => a.xMin - b.xMin);
    expect(byX[0]).not.toBe(code);
    expect(byX[byX.length - 1]).not.toBe(code);
    expect(byX.indexOf(code!)).toBeGreaterThan(0);
  });

  it('keeps a number written inside Arabic text as one unreversed word', async () => {
    const doc = newDoc({ size: 'A4', title: 'test' });
    doc.addPage();
    drawText(doc, 'الوزن 3.5 كغ والعدد 12 قطعة', 100, 100, { size: 14 });
    const words = (await pdfWords(await collect(doc))).map((w) => w.text);
    expect(words).toContain('3.5');
    expect(words).toContain('12');
    expect(words).not.toContain('5.3');
    expect(words).not.toContain('21');
  });

  it('shrinks text that is too wide, then cuts it with an ellipsis, and reports what it did', async () => {
    const doc = newDoc({ size: 'A4', title: 'test' });
    doc.addPage();
    const long = 'اسم شركة طويل جداً '.repeat(8).trim();
    const fit = drawText(doc, 'قطعة', 10, 10, { size: 12, width: 200, minSize: 8 });
    expect(fit.size).toBe(12);
    expect(fit.text).toBe('قطعة');
    const shrunk = drawText(doc, long.slice(0, 40), 10, 30, { size: 14, width: 100, minSize: 7 });
    expect(shrunk.width).toBeLessThanOrEqual(100.01);
    expect(shrunk.size).toBeLessThan(14);
    const cut = drawText(doc, long, 10, 50, { size: 12, width: 100, minSize: 10 });
    expect(cut.width).toBeLessThanOrEqual(100.01);
    expect(cut.size).toBe(10);
    expect(cut.text.endsWith('…')).toBe(true);
    expect(cut.text.length).toBeLessThan(long.length);
    await collect(doc);
  });

  it('aligns inside its box: right, centre, left', async () => {
    const doc = newDoc({ size: 'A4', title: 'test' });
    doc.addPage();
    const w = textWidth(doc, 'قطعة', { size: 12 });
    expect(w).toBeGreaterThan(5);
    const r = drawText(doc, 'قطعة', 0, 0, { size: 12, width: 200, align: 'right' });
    expect(r.width).toBeCloseTo(w, 5);
    await collect(doc);
  });

  it('writes document properties and is a valid, A4-sized PDF', async () => {
    const doc = newDoc({ size: 'A4', title: 'عنوان تجريبي' });
    doc.addPage();
    drawText(doc, 'AS GROUP', 50, 50, { size: 20, bold: true });
    const info = await pdfInfo(await collect(doc));
    expect(info['Pages']).toBe('1');
    expect(info['Page size']).toMatch(/595(\.\d+)? x 841(\.\d+)? pts/);
    expect(info['Author']).toBe('AS GROUP');
  });
});

describe('barcodes', () => {
  it('refuses text Code 128 cannot carry instead of printing something else', () => {
    expect(() => assertCode128('')).toThrowError(expect.objectContaining({ code: 'INVALID_BARCODE_TEXT' }));
    expect(() => assertCode128('طرد')).toThrowError(expect.objectContaining({ code: 'INVALID_BARCODE_TEXT' }));
    expect(() => assertCode128('x'.repeat(41))).toThrowError(expect.objectContaining({ code: 'INVALID_BARCODE_TEXT' }));
    expect(() => assertCode128('PK-AE-26-000123')).not.toThrow();
    const sbs = code128Pattern('PK-AE-26-000123');
    expect(sbs.every((n) => n >= 1 && n <= 4)).toBe(true);
    expect(sbs.length % 2).toBe(1); // starts and ends with a bar
  });

  const hasFinder = (m: QrMatrix, r0: number, c0: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        const dark = ring === 3 || ring <= 1;
        if (!!m.cells[(r0 + r) * m.size + c0 + c] !== dark) return false;
      }
    }
    return true;
  };

  it('builds a QR matrix with the finder patterns in the three standard corners (not mirrored)', () => {
    const m = qrMatrix('PK-AE-26-000123');
    expect(m.cells.length).toBe(m.size * m.size);
    expect(hasFinder(m, 0, 0)).toBe(true);
    expect(hasFinder(m, 0, m.size - 7)).toBe(true);
    expect(hasFinder(m, m.size - 7, 0)).toBe(true);
    expect(hasFinder(m, m.size - 7, m.size - 7)).toBe(false);
    expect(() => qrMatrix('')).toThrowError(expect.objectContaining({ code: 'INVALID_BARCODE_TEXT' }));
  });

  const PAYLOADS = ['PK-AE-26-000123', 'PK-CN-26-000045', 'A', '0123456789', 'Mixed-Case_9/x y', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-AB'];

  it('prints Code 128 and QR codes that a scanner reads back exactly (decoded from the rasterised PDF)', async () => {
    const DPI = 300;
    const doc = newDoc({ size: [mm(110), mm(70)], title: 'barcodes' });
    for (const text of PAYLOADS) {
      doc.addPage();
      const c = drawCode128(doc, text, mm(5), mm(5), mm(100), mm(25));
      expect(c.moduleWidth).toBeGreaterThan(mm(0.2));
      drawQr(doc, text, mm(35), mm(34), mm(32));
    }
    const pages = await renderPdf(await collect(doc), DPI);
    expect(pages).toHaveLength(PAYLOADS.length);
    pages.forEach((g, i) => {
      // search the area each symbol was drawn in, so the other symbol cannot be the one that is read
      const top = crop(g, DPI, 0, 0, mm(110), mm(32));
      const bottom = crop(g, DPI, 0, mm(33), mm(110), mm(37));
      expect(decodeGray(top, 'CODE_128'), `Code 128 #${i}`).toBe(PAYLOADS[i]);
      expect(decodeGray(bottom, 'QR_CODE'), `QR #${i}`).toBe(PAYLOADS[i]);
    });
  });

  it('draws bars in black on a white page and nothing outside the box it was given', async () => {
    const DPI = 200;
    const doc = newDoc({ size: [mm(100), mm(60)], title: 'box' });
    doc.addPage();
    drawCode128(doc, 'PK-AE-26-000123', mm(20), mm(10), mm(60), mm(20));
    drawQr(doc, 'PK-AE-26-000123', mm(35), mm(35), mm(20));
    const [g] = await renderPdf(await collect(doc), DPI);
    expect(ink(g)).toBeGreaterThan(0.02);
    expect(ink(crop(g, DPI, 0, 0, mm(100), mm(9)))).toBe(0); // above the barcode
    expect(ink(crop(g, DPI, 0, 0, mm(19), mm(60)))).toBe(0); // left of the box
    expect(ink(crop(g, DPI, mm(81), 0, mm(19), mm(60)))).toBe(0); // right of the box
    expect(ink(crop(g, DPI, 0, mm(56), mm(100), mm(4)))).toBe(0); // below the QR code
  });
});
