import type { Queryable } from './db';
import { AppError } from './errors';

export interface HitResult {
  allowed: boolean;
  count: number;
  retryAfterSec: number;
}

/** Fixed-window counter, atomic in the database so it works across processes. */
export async function hit(q: Queryable, bucket: string, limit: number, windowSec: number, now = new Date()): Promise<HitResult> {
  const r = (
    await q.query<{ count: number; window_start: Date }>(
      `INSERT INTO rate_limits(bucket, window_start, count) VALUES ($1, $2::timestamptz, 1)
       ON CONFLICT (bucket) DO UPDATE SET
         window_start = CASE WHEN rate_limits.window_start <= $2::timestamptz - ($3::double precision * interval '1 second') THEN $2::timestamptz ELSE rate_limits.window_start END,
         count        = CASE WHEN rate_limits.window_start <= $2::timestamptz - ($3::double precision * interval '1 second') THEN 1 ELSE rate_limits.count + 1 END
       RETURNING count, window_start`,
      [bucket, now, windowSec],
    )
  ).rows[0];
  const elapsed = (now.getTime() - new Date(r.window_start).getTime()) / 1000;
  return { allowed: r.count <= limit, count: r.count, retryAfterSec: Math.max(1, Math.ceil(windowSec - elapsed)) };
}

export async function enforce(q: Queryable, bucket: string, limit: number, windowSec: number, now = new Date()) {
  const r = await hit(q, bucket, limit, windowSec, now);
  if (!r.allowed) {
    throw new AppError('RATE_LIMITED', 'محاولات كثيرة. يرجى المحاولة لاحقاً.', 429, { retryAfterSec: r.retryAfterSec });
  }
}

export async function purgeRateLimits(q: Queryable, olderThanSec = 86400) {
  await q.query(`DELETE FROM rate_limits WHERE window_start < now() - ($1::double precision * interval '1 second')`, [olderThanSec]);
}

/**
 * Client IP (proxy headers are trusted only when TRUST_PROXY=1, i.e. behind your own reverse proxy).
 * `header`: the header the host itself sets with the visitor's address. Hosts that ADD to X-Forwarded-For instead of replacing it
 * (Render) leave the visitor's own, forgeable value in first place, so there this header is read instead.
 */
export function clientIp(headers: Headers, trustProxy: boolean, header: string): string {
  if (trustProxy) {
    const own = header && headers.get(header);
    if (own) return own.trim();
    const xff = headers.get('x-forwarded-for');
    if (xff) return xff.split(',')[0].trim();
    const real = headers.get('x-real-ip');
    if (real) return real.trim();
  }
  return 'unknown';
}
