import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createPgDb } from '@/server/db';
import { migrate } from '@/server/db/migrate';

// Two processes (web + worker) starting at the same moment with AUTO_MIGRATE=1 must not fail or apply a migration twice.
const BASE = process.env.TEST_DATABASE_URL;
describe.skipIf(!BASE)('migrations are safe when several processes start together (real PostgreSQL)', () => {
  it('four parallel migrate() calls on an empty database: every migration applied exactly once, no errors', async () => {
    const name = `ams_t_mig_${randomBytes(5).toString('hex')}`;
    const admin = new pg.Client({ connectionString: BASE });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(BASE!);
    u.pathname = `/${name}`;
    const dbs = [1, 2, 3, 4].map(() => createPgDb(u.toString(), { max: 2 }));
    try {
      const results = await Promise.all(dbs.map((d) => migrate(d)));
      const total = results.reduce((n, r) => n + r.length, 0);
      const rows = (await dbs[0].query<{ n: number }>('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
      expect(total).toBe(rows); // each file was applied by exactly one of the processes
      expect(rows).toBeGreaterThanOrEqual(8);
      expect(await migrate(dbs[0])).toEqual([]);
    } finally {
      await Promise.all(dbs.map((d) => d.close()));
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  }, 120_000);
});
