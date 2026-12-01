import './load-env';
import { getDb } from '../src/server/db';
import { migrate } from '../src/server/db/migrate';
import { seedBase } from '../src/server/seed/base';

async function main() {
  const db = await getDb();
  await migrate(db);
  await seedBase(db);
  console.log('✔ تم تحميل البيانات الأساسية (الصلاحيات، الأدوار، فئات المصاريف، قواعد المهام، قوالب الرسائل، المستودعات الأساسية).');
  await db.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
