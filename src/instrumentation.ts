/**
 * Runs once when the server starts. With AUTO_MIGRATE=1 (the Docker setup) or with the embedded development database,
 * the schema is brought up to date and the base data (roles, settings, templates, categories) is seeded — both are idempotent.
 * No user account is ever created here: the first administrator is made with `npm run admin:create`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const auto = process.env.AUTO_MIGRATE;
  const embedded = !process.env.DATABASE_URL;
  if (auto === '0' || !(auto === '1' || embedded)) return;
  const [{ getDb }, { migrate }, { seedBase }] = await Promise.all([
    import('./server/db'),
    import('./server/db/migrate'),
    import('./server/seed/base'),
  ]);
  const db = await getDb();
  const ran = await migrate(db);
  await seedBase(db);
  if (ran.length) console.log(`[ams] applied ${ran.length} migration(s)`);
}
