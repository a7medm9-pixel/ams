/**
 * Display formatting. Numbers use Latin digits (clear in invoices/reports and matches the numbering printed on labels);
 * text is Arabic. Money arrives from the API as exact decimal strings and is only formatted here for display.
 */
let TZ = 'Asia/Dubai';
export const setDisplayTimezone = (tz: string | undefined | null) => {
  if (tz) TZ = tz;
};
export const displayTimezone = () => TZ;

const nfCache = new Map<number, Intl.NumberFormat>();
function nf(dp: number) {
  let f = nfCache.get(dp);
  if (!f) nfCache.set(dp, (f = new Intl.NumberFormat('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })));
  return f;
}

export function fmtNum(v: number | string | null | undefined, dp = 0): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return '—';
  return nf(dp).format(n);
}

/** whole numbers stay whole, fractions keep up to `max` digits (quantities, kg) */
export function fmtQty(v: number | string | null | undefined, max = 3): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: max }).format(n);
}

const CUR_DP: Record<string, number> = { SYP: 0, JPY: 0 };
export const currencyDp = (cur: string) => CUR_DP[cur] ?? 2;

/** "$1,234.50" for USD, "3,672.50 AED" for the rest. null → em dash (an unknown figure is never shown as zero). */
export function fmtMoney(v: number | string | null | undefined, cur = 'USD', o: { dp?: number; sign?: boolean } = {}): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const dp = o.dp ?? currencyDp(cur);
  const abs = nf(dp).format(Math.abs(n));
  const sign = n < 0 ? '-' : o.sign && n > 0 ? '+' : '';
  return cur === 'USD' ? `${sign}$${abs}` : `${sign}${abs} ${cur}`;
}

export function fmtPct(v: number | string | null | undefined, dp = 2): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? `${nf(dp).format(n)}%` : '—';
}

const dtf = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...opts });
const dayRe = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 30/11/2026 — a plain date string (YYYY-MM-DD) is shown as is, a timestamp in the company time zone */
export function fmtDate(v: string | Date | null | undefined): string {
  if (!v) return '—';
  if (typeof v === 'string') {
    const m = dayRe.exec(v);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  const d = typeof v === 'string' ? new Date(v) : v;
  if (Number.isNaN(d.getTime())) return '—';
  return dtf({ day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
}

export function fmtDateTime(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const d = typeof v === 'string' ? new Date(v) : v;
  if (Number.isNaN(d.getTime())) return '—';
  return dtf({ day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(',', '');
}

export function fmtTime(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const d = typeof v === 'string' ? new Date(v) : v;
  return Number.isNaN(d.getTime()) ? '—' : dtf({ hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
}

const rtf = new Intl.RelativeTimeFormat('ar-u-nu-latn', { numeric: 'auto' });
export function timeAgo(v: string | Date | null | undefined, now = Date.now()): string {
  if (!v) return '—';
  const t = (typeof v === 'string' ? new Date(v) : v).getTime();
  if (Number.isNaN(t)) return '—';
  const s = Math.round((t - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return 'الآن';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 30) return rtf.format(Math.round(s / 86400), 'day');
  return fmtDate(typeof v === 'string' ? v : v.toISOString());
}

/** today's date (YYYY-MM-DD) in the company time zone */
export function todayStr(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return p;
}
export const monthStr = (offsetMonths = 0): string => {
  const [y, m] = todayStr().split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + offsetMonths, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
export const lastDayOfMonth = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/** Formats a number the user typed (accepting Arabic-Indic digits and the Arabic decimal separator) as a plain decimal string for the API. */
export function normalizeNumberInput(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٫,]/g, '.')
    .replace(/[٬\s]/g, '')
    .trim();
}

export const initials = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '؟';

/** "2026-12-05" (a date input) → ISO instant at noon UTC, so the calendar day survives any display timezone. */
export const dayToInstant = (d: string): string | null => (d ? new Date(`${d}T12:00:00Z`).toISOString() : null);
/** ISO instant → "YYYY-MM-DD" for a date input. */
export const instantToDay = (v: string | Date | null | undefined): string => (v ? new Date(v).toISOString().slice(0, 10) : '');
