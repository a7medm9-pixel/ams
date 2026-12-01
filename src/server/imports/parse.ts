import ExcelJS from 'exceljs';
import { badRequest } from '../errors';

/** Spreadsheet / CSV reading and the value normalisers shared by imports (spec §18: no assumed column names or formats). */
export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_COLS = 60;

export interface ParsedTable {
  format: 'csv' | 'xlsx';
  sheet: string | null;
  sheets: string[];
  headers: string[];
  rows: Record<string, string>[];
}

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXT_INDIC = '۰۱۲۳۴۵۶۷۸۹';
export const digitsToLatin = (s: string) => s.replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d))).replace(/[۰-۹]/g, (d) => String(EXT_INDIC.indexOf(d)));

// ───────────────────────────── CSV ─────────────────────────────
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r\n|\n|\r/).find((l) => l.trim()) ?? '';
  let delim = ',';
  let best = -1;
  for (const d of [',', ';', '\t', '|']) {
    let n = 0;
    let q = false;
    for (const ch of firstLine) {
      if (ch === '"') q = !q;
      else if (!q && ch === d) n++;
    }
    if (n > best) {
      best = n;
      delim = d;
    }
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c.trim() !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) endCell();
    else if (ch === '\r') {
      if (src[i + 1] === '\n') i++;
      endRow();
    } else if (ch === '\n') endRow();
    else cell += ch;
    if (rows.length > MAX_IMPORT_ROWS + 5) break;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}

// ───────────────────────────── XLSX ─────────────────────────────
function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) {
    const iso = v.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 16);
  }
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(+v.toPrecision(15));
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'string') return v;
  const o = v as any;
  if (Array.isArray(o.richText)) return o.richText.map((r: any) => r.text ?? '').join('');
  if (o.formula !== undefined || o.sharedFormula !== undefined) return cellText(o.result ?? null);
  if (o.text !== undefined) return cellText(o.text);
  if (o.error) return '';
  return '';
}

async function readXlsx(buf: Buffer, sheet?: string | null) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as any);
  } catch {
    throw badRequest('INVALID_FILE', 'تعذّرت قراءة ملف Excel. تأكد أنه بصيغة xlsx سليمة.');
  }
  const sheets = wb.worksheets.map((s) => s.name);
  const ws = sheet ? wb.getWorksheet(sheet) : wb.worksheets.find((s) => s.actualRowCount >= 1);
  if (!ws) throw badRequest('SHEET_NOT_FOUND', sheet ? `الورقة «${sheet}» غير موجودة في الملف` : 'الملف لا يحتوي بيانات');
  const grid: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    if (grid.length > MAX_IMPORT_ROWS + 5) return;
    const vals = row.values as ExcelJS.CellValue[];
    const out: string[] = [];
    for (let c = 1; c < vals.length && c <= MAX_IMPORT_COLS + 1; c++) out.push(cellText(vals[c]).trim());
    if (out.some((x) => x !== '')) grid.push(out);
  });
  return { grid, sheet: ws.name, sheets };
}

/** Reads CSV or XLSX (detected from the content, not the file name). First row with 2+ filled cells is the header. */
export async function parseTable(buf: Buffer, opts: { sheet?: string | null } = {}): Promise<ParsedTable> {
  if (!buf.length) throw badRequest('EMPTY_FILE', 'الملف فارغ');
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) throw badRequest('LEGACY_XLS', 'صيغة xls القديمة غير مدعومة. احفظ الملف بصيغة xlsx أو csv ثم أعد الرفع.');
  let grid: string[][];
  let sheet: string | null = null;
  let sheets: string[] = [];
  if (isZip) {
    ({ grid, sheet, sheets } = await readXlsx(buf, opts.sheet));
  } else {
    if (buf.subarray(0, 8000).includes(0)) throw badRequest('INVALID_FILE', 'نوع الملف غير مدعوم. ارفع ملف xlsx أو csv.');
    grid = parseCsv(buf.toString('utf8')).map((r) => r.map((c) => c.trim()));
  }
  const hi = Math.max(0, grid.findIndex((r) => r.filter((c) => c !== '').length >= 2));
  const head = grid[hi];
  if (!head) throw badRequest('EMPTY_FILE', 'الملف لا يحتوي بيانات');
  if (head.length > MAX_IMPORT_COLS) throw badRequest('TOO_MANY_COLUMNS', `عدد الأعمدة يتجاوز ${MAX_IMPORT_COLS}`);
  const seen = new Map<string, number>();
  const headers = head.map((h, i) => {
    const base = h || `عمود ${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} (${n})`;
  });
  const body = grid.slice(hi + 1);
  if (body.length > MAX_IMPORT_ROWS) throw badRequest('TOO_MANY_ROWS', `عدد الصفوف يتجاوز الحد الأقصى (${MAX_IMPORT_ROWS}). قسّم الملف.`);
  if (!body.length) throw badRequest('NO_DATA_ROWS', 'لا توجد صفوف بيانات بعد صف العناوين');
  const rows = body.map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? '').trim()])));
  return { format: isZip ? 'xlsx' : 'csv', sheet, sheets, headers, rows };
}

// ───────────────────────────── normalisers ─────────────────────────────
/** Lower-case, strip diacritics/punctuation and unify Arabic letter variants (for header & value matching). */
export function normText(s: string): string {
  return digitsToLatin(String(s ?? ''))
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[ىئ]/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/[^a-z0-9؀-ۿ]+/g, '');
}

/** "1,234.50" / "1.234,50" / "١٢٣٤٫٥" / "$ 12" → "1234.50"; null when it is not a number. */
export function parseDecimalStr(raw: string): string | null {
  let s = digitsToLatin(String(raw ?? '')).replace(/[٫]/g, '.').replace(/[٬\s\u00A0']/g, '').replace(/[^\d.,\-+]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const neg = s.startsWith('-') || /^\(.*\)$/.test(String(raw).trim());
  s = s.replace(/[-+]/g, '');
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? '.' : ',';
    const thou = dec === '.' ? ',' : '.';
    s = s.split(thou).join('').replace(dec, '.');
  } else if (lastComma >= 0) {
    const parts = s.split(',');
    s = parts.length === 2 && parts[1].length !== 3 ? `${parts[0]}.${parts[1]}` : parts.join('');
  } else if (lastDot >= 0 && s.split('.').length > 2) s = s.split('.').join('');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return (neg ? '-' : '') + s;
}

export type DateOrder = 'dmy' | 'mdy';
/** Dates: ISO, d/m/y or m/d/y (per option), Excel serial numbers, Arabic digits. Returns 'YYYY-MM-DD[THH:mm]' or null. */
export function parseDateStr(raw: string, order: DateOrder = 'dmy'): string | null {
  const s = digitsToLatin(String(raw ?? '')).trim();
  if (!s) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const valid = (y: number, m: number, d: number) => {
    const dt = new Date(Date.UTC(y, m - 1, d));
    return y >= 1990 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };
  const time = (t?: string) => (t ? `T${pad(Number(t.slice(0, 2)))}:${t.slice(3, 5)}` : '');
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}:\d{2}))?/);
  if (m) return valid(+m[1], +m[2], +m[3]) ? `${m[1]}-${pad(+m[2])}-${pad(+m[3])}${time(m[4])}` : null;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ T](\d{1,2}:\d{2}))?$/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    let y = +m[3];
    if (m[3].length === 2) y += 2000;
    const [d, mo] = order === 'dmy' ? [a, b] : [b, a];
    return valid(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}${time(m[4])}` : null;
  }
  if (/^\d{5}(\.\d+)?$/.test(s) && +s > 30000 && +s < 80000) {
    const dt = new Date(Math.round((+s - 25569) * 86400_000));
    return dt.toISOString().slice(0, 10);
  }
  return null;
}

const CURRENCY_WORDS: Record<string, string> = {
  usd: 'USD', '$': 'USD', دولار: 'USD', دولارامريكي: 'USD', دولارات: 'USD',
  aed: 'AED', درهم: 'AED', دراهم: 'AED', درهمامارتي: 'AED',
  cny: 'CNY', rmb: 'CNY', يوان: 'CNY', ريمنبي: 'CNY',
  eur: 'EUR', يورو: 'EUR', try: 'TRY', ليرهتركيه: 'TRY', syp: 'SYP', ليرهسوريه: 'SYP', ليره: 'SYP',
};
export function normCurrency(raw: string): string | null {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  if (/^[A-Za-z]{3}$/.test(t)) return t.toUpperCase();
  return CURRENCY_WORDS[normText(t)] ?? CURRENCY_WORDS[t] ?? null;
}

const COUNTRY_WORDS: Record<string, string[]> = {
  AE: ['ae', 'uae', 'dubai', 'الامارات', 'امارات', 'دبي', 'ابوظبي', 'الشارقه'],
  CN: ['cn', 'china', 'الصين', 'صين', 'غوانزو', 'قوانغتشو', 'يوو', 'yiwu', 'شنزن'],
  US: ['us', 'usa', 'امريكا', 'الولاياتالمتحده'],
  TR: ['tr', 'turkey', 'تركيا', 'اسطنبول'],
};
export function normCountry(raw: string): string | null {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  const n = normText(t);
  for (const [code, words] of Object.entries(COUNTRY_WORDS)) if (words.some((w) => normText(w) === n)) return code;
  return null;
}

export function normShipping(raw: string): 'fast' | 'slow' | null {
  const n = normText(raw);
  if (!n) return null;
  if (['fast', 'express', 'air', 'سريع', 'جوي', 'طيران', 'سريعه'].some((w) => normText(w) === n)) return 'fast';
  if (['slow', 'sea', 'standard', 'بطيء', 'بحري', 'عادي', 'بطيئه'].some((w) => normText(w) === n)) return 'slow';
  return null;
}

export function normService(raw: string): 'retail' | 'wholesale' | 'shipping_only' | null {
  const n = normText(raw);
  if (!n) return null;
  if (['retail', 'مفرق', 'تجزيه', 'فردي', 'افراد'].some((w) => normText(w) === n)) return 'retail';
  if (['wholesale', 'جمله', 'جملي'].some((w) => normText(w) === n)) return 'wholesale';
  if (['shippingonly', 'shipping', 'شحنفقط', 'شحن', 'بضاعهالعميل'].some((w) => normText(w) === n)) return 'shipping_only';
  return null;
}
