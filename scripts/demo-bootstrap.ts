import './load-env';
import { getDb } from '../src/server/db';
import { migrate } from '../src/server/db/migrate';
import { hashPassword } from '../src/server/crypto';
import { checkPasswordPolicy } from '../src/server/auth/service';
import { seedBase } from '../src/server/seed/base';
import { seedDemo } from '../src/server/seed/demo';

/**
 * One-time preparation of a hosted TRIAL environment (used by `scripts/render-start.sh`, see render.yaml):
 *  1. applies the migrations and the base data (idempotent);
 *  2. only when DEMO_PASSWORD is set AND the database has no orders yet: loads the invented demo data and gives every demo
 *     account that password (chosen by the person who deployed the trial, so they can sign in without reading any log).
 * Nothing happens on later starts: an existing database is never touched. Never set DEMO_PASSWORD on a real system.
 */
async function main() {
  const db = await getDb();
  await migrate(db);
  await seedBase(db);
  const password = process.env.DEMO_PASSWORD ?? '';
  if (!password) {
    console.log('[demo] DEMO_PASSWORD is not set — no demo data is loaded.');
    return db.close();
  }
  if ((await db.query('SELECT 1 FROM orders LIMIT 1')).rowCount) {
    console.log('[demo] the database already has orders — demo data is not loaded again.');
    return db.close();
  }
  const policyError = await checkPasswordPolicy(db, password).then(
    () => null,
    (e: Error) => e.message,
  );
  if (policyError) throw new Error(`DEMO_PASSWORD لا يحقق سياسة كلمات المرور: ${policyError}`);

  console.log('[demo] loading the demo data (invented customers, orders and shipments)…');
  const r = await seedDemo(db, { log: (m) => console.log(m), forcePasswordChange: false });
  const hash = await hashPassword(password);
  const users = r.credentials.map((c) => c.username);
  await db.query('UPDATE users SET password_hash = $1, must_change_password = false WHERE username = ANY($2::text[])', [hash, users]);
  console.log(`[demo] done: ${JSON.stringify(r.stats)}`);
  console.log(`[demo] accounts (password = DEMO_PASSWORD): ${users.join(', ')}`);
  await db.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
