import { sha256Hex } from './crypto';
import { inTx, type Ctx } from './ctx';
import type { Tx } from './db';
import { conflict } from './errors';

/**
 * Makes a mutation safely retryable: the first call with a key performs the work and stores its result in the
 * SAME transaction; any repeat returns the stored result without re-running (no duplicate events/messages/payments).
 * Reusing a key with a different payload is rejected.
 */
export async function withIdempotency<T>(
  ctx: Ctx,
  opts: { scope: string; key?: string | null; payload?: unknown },
  fn: (tx: Tx, c: Ctx) => Promise<T>,
): Promise<T & { idempotentReplay?: boolean }> {
  if (!opts.key) return fn0(ctx, fn);
  const hash = sha256Hex(JSON.stringify(opts.payload ?? null));
  return inTx(ctx, async (tx, c) => {
    const ins = await tx.query(
      `INSERT INTO idempotency_keys(scope, key, request_hash, status_code) VALUES ($1,$2,$3,0)
       ON CONFLICT (scope, key) DO NOTHING RETURNING key`,
      [opts.scope, opts.key, hash],
    );
    if (ins.rowCount === 0) {
      const row = (
        await tx.query<{ request_hash: string; response: T | null; status_code: number }>(
          'SELECT request_hash, response, status_code FROM idempotency_keys WHERE scope = $1 AND key = $2',
          [opts.scope, opts.key],
        )
      ).rows[0];
      if (row.request_hash !== hash) throw conflict('IDEMPOTENCY_KEY_REUSED', 'مفتاح التكرار مستخدم مسبقاً مع بيانات مختلفة');
      return { ...(row.response as T), idempotentReplay: true } as T & { idempotentReplay?: boolean };
    }
    const result = await fn(tx, c);
    await tx.query('UPDATE idempotency_keys SET status_code = 200, response = $3::jsonb WHERE scope = $1 AND key = $2', [
      opts.scope,
      opts.key,
      JSON.stringify(result ?? null),
    ]);
    return result as T & { idempotentReplay?: boolean };
  });
}

const fn0 = <T,>(ctx: Ctx, fn: (tx: Tx, c: Ctx) => Promise<T>) => inTx(ctx, fn) as Promise<T & { idempotentReplay?: boolean }>;
