import pg from 'pg';

/** With TEST_DATABASE_URL (real PostgreSQL) every test file creates private `ams_t_*` databases; sweep leftovers before and after the run. */
async function sweep() {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) return;
  const c = new pg.Client({ connectionString: base });
  await c.connect();
  try {
    const { rows } = await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'ams\\_t\\_%'");
    for (const r of rows) await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`);
  } finally {
    await c.end();
  }
}

export async function setup() {
  await sweep();
}
export async function teardown() {
  await sweep();
}
