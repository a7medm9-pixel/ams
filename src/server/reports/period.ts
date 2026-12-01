import type { Queryable } from '../db';
import { badRequest } from '../errors';
import { getSetting } from '../settings';

/**
 * A reporting period is a range of LOCAL calendar dates in the company time zone (setting `locale.default_timezone`),
 * converted to the half-open instant range [from, to). Every report states which date it filters on.
 */
export interface Period {
  from: Date;
  to: Date;
  fromDate: string;
  toDate: string;
  tz: string;
  days: number;
  /** YYYY-MM of every month the period touches */
  months: string[];
  today: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_DAYS = 1100;

function validDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

export const daysIn = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
export const firstDayOf = (month: string) => `${month}-01`;
export const lastDayOf = (month: string) => `${month}-${String(daysIn(month)).padStart(2, '0')}`;

export async function resolvePeriod(q: Queryable, input: { from?: string | null; to?: string | null }, now: Date): Promise<Period> {
  const tz = await getSetting<string>(q, 'locale.default_timezone');
  const today = (await q.query<{ d: string }>("SELECT to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM-DD') AS d", [now, tz])).rows[0].d;
  const fromDate = input.from?.trim() || `${today.slice(0, 7)}-01`;
  const toDate = input.to?.trim() || lastDayOf(today.slice(0, 7));
  if (!validDate(fromDate) || !validDate(toDate)) throw badRequest('INVALID_DATE', 'صيغة التاريخ يجب أن تكون YYYY-MM-DD');
  if (fromDate > toDate) throw badRequest('INVALID_PERIOD', 'تاريخ البداية بعد تاريخ النهاية');
  const w = (
    await q.query<{ lo: Date; hi: Date; days: number }>(
      `SELECT ($1::date)::timestamp AT TIME ZONE $3 AS lo, (($2::date) + 1)::timestamp AT TIME ZONE $3 AS hi, ($2::date - $1::date + 1)::int AS days`,
      [fromDate, toDate, tz],
    )
  ).rows[0];
  if (w.days > MAX_DAYS) throw badRequest('PERIOD_TOO_LONG', `أقصى مدى للتقرير ${MAX_DAYS} يوماً`);
  const months: string[] = [];
  let [y, m] = [+fromDate.slice(0, 4), +fromDate.slice(5, 7)];
  const [ey, em] = [+toDate.slice(0, 4), +toDate.slice(5, 7)];
  while (y < ey || (y === ey && m <= em)) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) [y, m] = [y + 1, 1];
  }
  return { from: w.lo, to: w.hi, fromDate, toDate, tz, days: w.days, months, today };
}

/**
 * Whether the period covers month `m` the way a monthly figure (commission) needs it:
 * from the 1st to the month's end — or, for the current month, to today ("so far").
 */
export function coversMonth(p: Period, m: string): boolean {
  if (p.fromDate > firstDayOf(m)) return false;
  if (p.toDate >= lastDayOf(m)) return true;
  return m === p.today.slice(0, 7) && p.toDate >= p.today;
}
