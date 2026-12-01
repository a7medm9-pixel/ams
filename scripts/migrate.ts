import './load-env';
import { getDb } from '../src/server/db';
import { migrate } from '../src/server/db/migrate';

async function main() {
  const db = await getDb();
  const ran = await migrate(db);
  console.log(ran.length ? `Applied ${ran.length} migration(s):\n  ${ran.join('\n  ')}` : 'Database is up to date.');
  await db.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
