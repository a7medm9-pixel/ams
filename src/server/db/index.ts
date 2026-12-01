import pg from 'pg';
import { config } from '../env';

export type Row = Record<string, any>;
export interface QueryResult<T = Row> {
  rows: T[];
  rowCount: number;
}
export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Multi-statement SQL without parameters (migrations, DDL). */
  exec(sql: string): Promise<void>;
}
export interface Tx extends Queryable {
  readonly inTx: true;
}
export interface Db extends Queryable {
  readonly driver: 'pg' | 'pglite';
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** PGlite only: physical dump of the data directory (used by backups). */
  dumpDataDir?(): Promise<Uint8Array>;
}

// ───────────────────────── node-postgres ─────────────────────────
export function createPgDb(url: string, opts: { max?: number } = {}): Db {
  pg.types.setTypeParser(20, (v: string) => parseInt(v, 10)); // int8 -> number (counts, ids)
  pg.types.setTypeParser(1082, (v: string) => v); // date -> 'YYYY-MM-DD' (no timezone surprises)
  const pool = new pg.Pool({
    connectionString: url,
    max: opts.max ?? Number(process.env.DB_POOL_MAX ?? 10),
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 60_000,
    // results must never depend on the server's or the host's time zone setting: every connection works in UTC, set as a start-up
    // parameter (business days are computed explicitly in the configured display time zone — see server/dates.ts).
    // Behind PgBouncer add `ignore_startup_parameters = options` (see docs/DEPLOYMENT.md).
    options: '-c timezone=UTC',
  });
  pool.on('error', (e) => console.error('[ams] idle pg client error', e.message));
  const wrap = (c: { query: (sql: string, params?: any[]) => Promise<any> }): Queryable => ({
    async query<T = Row>(sql: string, params: unknown[] = []) {
      const r = await c.query(sql, params as any[]);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? r.rows.length };
    },
    async exec(sql: string) {
      await c.query(sql);
    },
  });

  return {
    driver: 'pg',
    ...wrap(pool),
    async tx<T>(fn: (tx: Tx) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ ...wrap(client), inTx: true });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* connection already broken */
        }
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

// ───────────────────────── PGlite (embedded PostgreSQL — dev / demo / tests) ─────────────────────────
export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir && !dataDir.includes('://')) {
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.mkdirSync(path.dirname(path.resolve(dataDir)), { recursive: true });
  }
  const parsers = { 1082: (v: string) => v };
  const lite = dataDir ? await PGlite.create(dataDir, { parsers }) : await PGlite.create({ parsers });

  const wrap = (c: any): Queryable => ({
    async query<T = Row>(sql: string, params: unknown[] = []) {
      const r = await c.query(sql, params);
      const rows = r.rows as T[];
      return { rows, rowCount: rows.length > 0 ? rows.length : (r.affectedRows ?? 0) };
    },
    async exec(sql: string) {
      await c.exec(sql);
    },
  });

  return {
    driver: 'pglite',
    ...wrap(lite),
    tx: (fn) => lite.transaction((t: any) => fn({ ...wrap(t), inTx: true })),
    async close() {
      await lite.close();
    },
    async dumpDataDir() {
      const f = await lite.dumpDataDir('gzip');
      return new Uint8Array(await f.arrayBuffer());
    },
  };
}

// ───────────────────────── process-wide singleton ─────────────────────────
const g = globalThis as unknown as { __amsDb?: Promise<Db> };

export function getDb(): Promise<Db> {
  if (!g.__amsDb) {
    g.__amsDb = config.databaseUrl
      ? Promise.resolve(createPgDb(config.databaseUrl))
      : createPgliteDb(config.pgliteDir);
    g.__amsDb.catch(() => {
      g.__amsDb = undefined;
    });
  }
  return g.__amsDb;
}

/** Tests / scripts can inject their own database. */
export function setDb(db: Db | null) {
  g.__amsDb = db ? Promise.resolve(db) : undefined;
}

export interface AuditContext {
  actorId?: string | null;
  actorName?: string | null;
  ip?: string | null;
  requestId?: string | null;
  reason?: string | null;
}

/** Transaction-local settings read by the audit triggers (migration 0006). */
export async function setAuditContext(tx: Queryable, c: AuditContext) {
  await tx.query(
    `SELECT set_config('app.actor_id', $1, true), set_config('app.actor_name', $2, true),
            set_config('app.ip', $3, true), set_config('app.request_id', $4, true), set_config('app.reason', $5, true)`,
    [c.actorId ?? '', c.actorName ?? '', c.ip ?? '', c.requestId ?? '', c.reason ?? ''],
  );
}
