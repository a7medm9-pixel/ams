import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPgDb, createPgliteDb, type Db } from '@/server/db';
import { migrate } from '@/server/db/migrate';
import { seedBase } from '@/server/seed/base';
import { hashPassword } from '@/server/crypto';
import { makeCtx, type Ctx } from '@/server/ctx';
import { loadActor } from '@/server/rbac';

/**
 * Fresh database with all migrations and the base seed applied.
 * Default: embedded PostgreSQL (PGlite, in memory). With TEST_DATABASE_URL set (a maintenance connection such as
 * postgres://user@host:5432/postgres) every call creates a private database on that real PostgreSQL server instead and
 * drops it when the Db is closed — the same suite then runs against the production engine (`npm run test:pg`).
 */
export async function testDb(): Promise<Db> {
  const base = process.env.TEST_DATABASE_URL;
  const db = base ? await createRealPgDb(base) : await createPgliteDb();
  await migrate(db);
  await seedBase(db);
  // the customer's approval has its own suite (consent.test.ts), which switches the rule on; the other flows confirm orders directly
  await db.query("INSERT INTO settings(key, value) VALUES ('orders.require_customer_consent', 'false'::jsonb)");
  return db;
}

async function createRealPgDb(base: string): Promise<Db> {
  const name = `ams_t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(base);
  url.pathname = `/${name}`;
  const db = createPgDb(url.toString(), { max: 4 });
  const close = db.close.bind(db);
  return {
    ...db,
    async close() {
      await close();
      const a = new pg.Client({ connectionString: base });
      await a.connect();
      try {
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.end();
      }
    },
  };
}

export const PASSWORD = 'Test-pass-12345';

export async function makeUser(db: Db, username: string, roles: string[], extra: { fullName?: string; permissions?: string[] } = {}) {
  const hash = await hashPassword(PASSWORD);
  const u = (
    await db.query<{ id: string }>(
      `INSERT INTO users(username, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id`,
      [username, extra.fullName ?? username, hash],
    )
  ).rows[0];
  for (const r of roles) {
    await db.query(`INSERT INTO user_roles(user_id, role_id) SELECT $1, id FROM roles WHERE key = $2`, [u.id, r]);
  }
  for (const p of extra.permissions ?? []) {
    await db.query(`INSERT INTO user_permission_overrides(user_id, permission_key, effect) VALUES ($1,$2,'allow')`, [u.id, p]);
  }
  return u.id;
}

export async function ctxOf(db: Db, userId: string, opts: { now?: () => Date } = {}): Promise<Ctx> {
  const actor = await loadActor(db, userId, true);
  if (!actor) throw new Error('inactive test user');
  return makeCtx(db, actor, { ip: '127.0.0.1', ...opts });
}

export interface World {
  db: Db;
  admin: Ctx;
  sales: Ctx;
  sales2: Ctx;
  purchasing: Ctx;
  warehouse: Ctx;
  logistics: Ctx;
  courier: Ctx;
  courier2: Ctx;
  accountant: Ctx;
  ids: Record<string, string>;
  wh: { ae: string; cn: string; sy: string };
}

/** Standard cast of users (one per role) used by the integration tests. */
export async function world(): Promise<World> {
  const db = await testDb();
  const ids: Record<string, string> = {};
  const cast: [string, string[]][] = [
    ['admin', ['admin']], ['sales', ['sales']], ['sales2', ['sales']], ['purchasing', ['purchasing']], ['warehouse', ['warehouse']],
    ['logistics', ['logistics']], ['courier', ['delivery']], ['courier2', ['delivery']], ['accountant', ['accountant']],
  ];
  for (const [u, roles] of cast) ids[u] = await makeUser(db, u, roles);
  const wh = Object.fromEntries(
    (await db.query<{ code: string; id: string }>('SELECT code, id FROM warehouses')).rows.map((r) => [r.code.replace('WH-', '').toLowerCase(), r.id]),
  ) as World['wh'];
  // warehouse staff only touch the warehouses they are assigned to
  for (const id of Object.values(wh)) await db.query("INSERT INTO user_scopes(user_id, scope_type, scope_id) VALUES ($1,'warehouse',$2)", [ids.warehouse, id]);
  const c = async (u: string) => ctxOf(db, ids[u]);
  return {
    db, ids, wh,
    admin: await c('admin'), sales: await c('sales'), sales2: await c('sales2'), purchasing: await c('purchasing'),
    warehouse: await c('warehouse'), logistics: await c('logistics'), courier: await c('courier'), courier2: await c('courier2'),
    accountant: await c('accountant'),
  };
}
