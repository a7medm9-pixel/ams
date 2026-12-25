import './load-env';
import { getDb } from '../src/server/db';
import { prepareProduction } from '../src/server/ops/bootstrap';

/** Runs before the web server on a real installation (scripts/production-start.sh). Never prints a password. */
async function main() {
  const db = await getDb();
  try {
    if (db.driver !== 'pg') throw new Error('DATABASE_URL غير مضبوط: النظام الحقيقي يحتاج PostgreSQL.');
    const { admin } = await prepareProduction(db);
    if (admin === 'created') console.log('[start] تم إنشاء المدير الأول. احذف ADMIN_BOOTSTRAP_PASSWORD من إعدادات الاستضافة بعد أول دخول.');
    else if (admin === 'missing') console.warn('[start] لا يوجد مدير بعد: اضبط ADMIN_BOOTSTRAP_USERNAME و ADMIN_BOOTSTRAP_PASSWORD ثم أعد التشغيل.');
    else if (process.env.ADMIN_BOOTSTRAP_PASSWORD) console.warn('[start] المدير موجود: احذف ADMIN_BOOTSTRAP_PASSWORD من إعدادات الاستضافة، لم تعد له حاجة.');
  } finally {
    await db.close();
  }
}
main().catch((e) => {
  console.error(`[start] ✘ ${(e as Error).message}`);
  process.exit(1);
});
