import './load-env';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { getDb } from '../src/server/db';
import { migrate } from '../src/server/db/migrate';
import { seedBase } from '../src/server/seed/base';
import { createInitialAdmin } from '../src/server/team/service';

/**
 * Creates the first administrator.
 *  - No fixed/default password ever exists. If you do not supply one, a random one is generated and shown ONCE.
 *  - The account must change its password at first login and (by policy) enrol 2FA.
 *  Usage:  npm run admin:create -- --username admin --name "Full Name"      (password prompted, or generated)
 *          ADMIN_BOOTSTRAP_USERNAME=admin ADMIN_BOOTSTRAP_NAME="..." npm run admin:create
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const db = await getDb();
  await migrate(db);
  await seedBase(db);
  let username = arg('username') ?? process.env.ADMIN_BOOTSTRAP_USERNAME;
  let name = arg('name') ?? process.env.ADMIN_BOOTSTRAP_NAME;
  let password = process.env.ADMIN_BOOTSTRAP_PASSWORD;
  let generated = false;
  if (!username || !name) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    username ||= (await rl.question('اسم المستخدم (3 أحرف أو أكثر، إنجليزي صغير): ')).trim();
    name ||= (await rl.question('الاسم الكامل: ')).trim();
    if (!password) {
      const p = (await rl.question('كلمة المرور (اتركها فارغة لتوليد كلمة مرور عشوائية): ')).trim();
      if (p) password = p;
    }
    rl.close();
  }
  if (!password) {
    password = randomBytes(12).toString('base64url') + '7a';
    generated = true;
  }
  const u = await createInitialAdmin(db, { username: username!, fullName: name!, password });
  console.log(`\n✔ تم إنشاء المدير: ${u.username}`);
  if (generated) {
    console.log(`  كلمة المرور المؤقتة (تُعرض مرة واحدة فقط): ${password}`);
  }
  console.log('  سيُطلب تغيير كلمة المرور وتفعيل المصادقة الثنائية عند أول دخول.\n');
  await db.close();
}
main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
