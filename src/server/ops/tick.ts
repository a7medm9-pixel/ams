import type { Db } from '../db';
import { confirmApprovedOrders } from '../orders/service';
import { purgeRateLimits } from '../ratelimit';
import { processQueue, processTrackingEvents } from './notifications';
import { runTaskRules } from './tasks';

export interface TickResult {
  at: string;
  tasks: { created: number; closed: number };
  tracking: { created: number; mode: string };
  queue: unknown;
  purged: Record<string, number>;
}

/**
 * Periodic background work, safe to run from several places at once (every step is idempotent):
 *  • orders the customer approved that could not go on at that moment,
 *  • task rules (auto-create / auto-close tasks),
 *  • customer tracking notifications for new order events (WhatsApp API queue, or "prepared" for manual wa.me sending),
 *  • the outgoing notification queue (retries with back-off — success is recorded only after the provider answers),
 *  • housekeeping of expired sessions, OTP challenges, reset links, idempotency keys and rate-limit counters.
 * Triggered by `npm run worker` (Docker service) or by an external scheduler calling POST /api/v1/internal/tick.
 */
export async function tick(db: Db, now = new Date()): Promise<TickResult> {
  await confirmApprovedOrders(db, now); // before the rules: they tell purchasing what is ready
  const rules = await runTaskRules(db, now);
  const tracking = await processTrackingEvents(db, now);
  const queue = await processQueue(db, now);
  await purgeRateLimits(db);
  const purged = await housekeeping(db, now);
  return { at: now.toISOString(), tasks: { created: rules.created, closed: rules.closed }, tracking, queue, purged };
}

/** Removes only expired technical rows. Business records, the audit log and login history are never touched. */
export async function housekeeping(db: Db, now = new Date()): Promise<Record<string, number>> {
  const days = (n: number) => new Date(now.getTime() - n * 86_400_000);
  const del = async (name: string, sql: string, params: unknown[]) => [name, (await db.query(sql, params)).rowCount ?? 0] as const;
  const results = await Promise.all([
    del('sessions', 'DELETE FROM sessions WHERE expires_at < $1 OR (revoked_at IS NOT NULL AND revoked_at < $1)', [days(30)]),
    del('trusted_devices', 'DELETE FROM trusted_devices WHERE created_at < $1', [days(90)]), // the longest period the setting allows
    del('customer_sessions', 'DELETE FROM customer_sessions WHERE expires_at < $1 OR (revoked_at IS NOT NULL AND revoked_at < $1)', [days(7)]),
    del('otp_challenges', 'DELETE FROM otp_challenges WHERE created_at < $1', [days(2)]),
    del('password_resets', 'DELETE FROM password_resets WHERE expires_at < $1', [days(7)]),
    del('idempotency_keys', 'DELETE FROM idempotency_keys WHERE created_at < $1', [days(60)]),
  ]);
  return Object.fromEntries(results);
}
