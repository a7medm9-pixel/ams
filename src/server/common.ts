import type { Queryable } from './db';
import { conflict, notFound, unprocessable } from './errors';

/** Gap-free yearly reference, e.g. ORD-2026-00042 (counter row is locked by the creating transaction). */
export async function nextRef(q: Queryable, prefix: string, counter: string, now = new Date()): Promise<string> {
  const year = now.getUTCFullYear();
  const n = (await q.query<{ n: number }>('SELECT next_counter($1,$2) AS n', [counter, year])).rows[0].n;
  return `${prefix}-${year}-${String(n).padStart(5, '0')}`;
}

const VERSIONED = new Set(['orders', 'customers', 'purchases', 'packages', 'shipments', 'deliveries']);

/** Row lock + optimistic-concurrency check. Pass the version the client last saw; mismatch → 409 VERSION_CONFLICT. */
export async function lockRow<T extends { version: number } = any>(q: Queryable, table: string, id: string, expectedVersion?: number | null): Promise<T> {
  if (!VERSIONED.has(table)) throw new Error(`lockRow: ${table} is not a versioned table`);
  const row = (await q.query<T>(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!row) throw notFound();
  if (expectedVersion != null && row.version !== expectedVersion) {
    throw conflict('VERSION_CONFLICT', 'تم تعديل هذا السجل من مستخدم آخر. أعد تحميل الصفحة ثم أعد المحاولة.', { currentVersion: row.version });
  }
  return row;
}

export async function bump(q: Queryable, table: string, id: string) {
  if (!VERSIONED.has(table)) throw new Error(`bump: ${table} is not a versioned table`);
  await q.query(`UPDATE ${table} SET version = version + 1 WHERE id = $1`, [id]);
}

/** Latest exchange rate (currency units per 1 USD) effective at `at`. USD is always 1. */
export async function fxAt(q: Queryable, currency: string, at: Date = new Date()): Promise<string | null> {
  if (currency === 'USD') return '1';
  const r = (
    await q.query<{ rate: string }>(
      'SELECT rate::text AS rate FROM fx_rates WHERE currency = $1 AND effective_at <= $2 ORDER BY effective_at DESC, created_at DESC LIMIT 1',
      [currency, at],
    )
  ).rows[0];
  return r?.rate ?? null;
}

export async function requireFx(q: Queryable, currency: string, at: Date = new Date()): Promise<string> {
  const r = await fxAt(q, currency, at);
  if (!r) throw unprocessable('FX_MISSING', `لا يوجد سعر صرف للعملة ${currency}. أضفه من المالية ← أسعار الصرف.`);
  return r;
}

export interface PageInput {
  page?: number;
  pageSize?: number;
}
export function pageOf(p: PageInput, def = 25, max = 200) {
  const pageSize = Math.min(Math.max(Math.floor(p.pageSize ?? def), 1), max);
  const page = Math.max(Math.floor(p.page ?? 1), 1);
  return { page, pageSize, limit: pageSize, offset: (page - 1) * pageSize };
}
export interface Paged<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
}
export const paged = <T,>(rows: T[], total: number, p: { page: number; pageSize: number }): Paged<T> => ({
  rows,
  total,
  page: p.page,
  pageSize: p.pageSize,
  pages: Math.max(Math.ceil(total / p.pageSize), 1),
});

/** Escapes LIKE wildcards in user search text. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => '\\' + m);
export const contains = (s: string) => `%${likeEscape(s.trim())}%`;

/**
 * Arabic is typed in several ways («أحمد» or «احمد», «حقيبة» or «حقيبه»): both sides of a search are brought to one form. Characters without a
 * counterpart in FOLD_TO (tatweel and the short vowels) are dropped.
 */
const FOLD_FROM = 'أإآٱىةؤئ٠١٢٣٤٥٦٧٨٩\u0640\u064B\u064C\u064D\u064E\u064F\u0650\u0651\u0652';
const FOLD_TO = 'اااايهوي0123456789';
export const foldSql = (col: string) => `translate(${col}, '${FOLD_FROM}', '${FOLD_TO}')`;
export const foldText = (s: string) =>
  [...s]
    .map((ch) => {
      const i = FOLD_FROM.indexOf(ch);
      return i < 0 ? ch : (FOLD_TO[i] ?? '');
    })
    .join('');
/** The words of a search as LIKE patterns, so «سامر حذاء» finds Samer's order that has shoes in it. */
export const searchWords = (q: string): string[] => foldText(q).trim().split(/\s+/).filter(Boolean).slice(0, 6).map(contains);

/** Whitelisted ORDER BY builder: never interpolate user input. */
export function orderBy(sort: string | undefined, dir: string | undefined, allowed: Record<string, string>, fallback: string): string {
  const col = (sort && allowed[sort]) || fallback;
  return `${col} ${String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`;
}

/** Simple positional-parameter collector for dynamic WHERE clauses. */
export class Where {
  private parts: string[] = [];
  readonly params: unknown[] = [];
  add(sql: string, ...vals: unknown[]) {
    let s = sql;
    for (const v of vals) {
      this.params.push(v);
      s = s.replace('?', `$${this.params.length}`);
    }
    this.parts.push(s);
    return this;
  }
  /** Adds a parameter and returns its placeholder (for repeated use within one clause). */
  p(v: unknown): string {
    this.params.push(v);
    return `$${this.params.length}`;
  }
  get sql() {
    return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : '';
  }
  get empty() {
    return this.parts.length === 0;
  }
}

export const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && uuidRe.test(s);

export function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
