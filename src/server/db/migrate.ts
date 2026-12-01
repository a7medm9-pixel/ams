import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../crypto';
import type { Db } from './index';

export const MIGRATIONS_DIR = path.join(/* turbopackIgnore: true */ process.cwd(), 'migrations');

/** Applies pending SQL migrations in order, each in its own transaction, and refuses edited history. */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  // several processes may start at once (web + worker with AUTO_MIGRATE=1): everything below runs under one advisory lock
  await db.tx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727274)');
    await tx.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
  });
  const applied = new Map<string, string>(
    (await db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map(
      (r) => [r.name, r.checksum],
    ),
  );
  const files = (await fs.readdir(/* turbopackIgnore: true */ dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const ran: string[] = [];
  for (const f of files) {
    const sql = await fs.readFile(/* turbopackIgnore: true */ path.join(dir, f), 'utf8');
    const checksum = sha256Hex(sql);
    if (applied.has(f)) {
      if (applied.get(f) !== checksum) throw new Error(`Migration ${f} was modified after it was applied`);
      continue;
    }
    const didRun = await db.tx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(727274)');
      // another process may have applied it while this one waited for the lock
      const done = (await tx.query<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE name = $1', [f])).rows[0];
      if (done) {
        if (done.checksum !== checksum) throw new Error(`Migration ${f} was modified after it was applied`);
        return false;
      }
      await tx.exec(sql);
      await tx.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [f, checksum]);
      return true;
    });
    if (didRun) ran.push(f);
  }
  return ran;
}
