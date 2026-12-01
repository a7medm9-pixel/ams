import type { Queryable } from './db';
import { badRequest } from './errors';
import { getSetting } from './settings';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` that is a real calendar day (rejects 2026-02-31, which some parsers silently roll over). */
export function isCalendarDay(v: string): boolean {
  if (!DAY.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * List filters ("from … to …") are calendar days in the COMPANY time zone — the same one the reports use (spec §8) — not UTC midnight.
 * Returns the instants [lo, hi) to compare timestamptz columns with; either side is null when that bound was not given.
 */
export async function dayRange(q: Queryable, from?: string | null, to?: string | null): Promise<{ lo: Date | null; hi: Date | null }> {
  if (from && !isCalendarDay(from)) throw badRequest('INVALID_DATE', 'تاريخ البداية غير صالح (الصيغة YYYY-MM-DD)');
  if (to && !isCalendarDay(to)) throw badRequest('INVALID_DATE', 'تاريخ النهاية غير صالح (الصيغة YYYY-MM-DD)');
  if (!from && !to) return { lo: null, hi: null };
  const tz = await getSetting<string>(q, 'locale.default_timezone');
  const r = (
    await q.query<{ lo: Date | null; hi: Date | null }>(
      `SELECT CASE WHEN $1::date IS NULL THEN NULL ELSE ($1::date)::timestamp AT TIME ZONE $3::text END AS lo,
              CASE WHEN $2::date IS NULL THEN NULL ELSE (($2::date + 1)::timestamp AT TIME ZONE $3::text) END AS hi`,
      [from ?? null, to ?? null, tz],
    )
  ).rows[0];
  return { lo: r.lo, hi: r.hi };
}
