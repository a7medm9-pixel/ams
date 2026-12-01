import './load-env';
import { writeFileSync } from 'node:fs';
import { getDb } from '../src/server/db';
import { migrate } from '../src/server/db/migrate';
import { seedBase } from '../src/server/seed/base';
import { seedDemo } from '../src/server/seed/demo';

/**
 * Loads DEMO data (invented customers, orders, shipments, payments…) for trials and training.
 *  • Only into an EMPTY database (no orders). Refuses when NODE_ENV=production unless ALLOW_DEMO_SEED=1.
 *  • Demo users get RANDOM passwords, shown once here; each must change theirs at first login.
 *  • --out <file>   also writes the credentials as JSON (mode 600) — keep that file OUT of the repository.
 *  • --no-force-change  (throw-away dev databases only) keeps the generated passwords usable without the forced change.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== '1') {
    console.error('✖ رُفض التنفيذ: البيئة production. البيانات التجريبية لا تُحمَّل على نظام فعلي. (للتجارب فقط: ALLOW_DEMO_SEED=1)');
    process.exit(2);
  }
  const db = await getDb();
  await migrate(db);
  await seedBase(db);
  console.log('تحميل البيانات التجريبية…');
  const r = await seedDemo(db, { log: (m) => console.log(m), forcePasswordChange: !process.argv.includes('--no-force-change') });
  console.log('\n✔ اكتمل التحميل. الأعداد:', JSON.stringify(r.stats));
  if (r.warnings.length) console.log(`\n⚠ ${r.warnings.length} تحذير(ات):\n  - ` + r.warnings.join('\n  - '));
  console.log('\nحسابات الدخول التجريبية (تُعرض مرة واحدة — يُطلب تغيير كلمة المرور عند أول دخول):');
  for (const c of r.credentials) console.log(`  ${c.username.padEnd(14)} ${c.role.padEnd(11)} ${c.password}   ${c.fullName}`);
  const out = arg('out');
  if (out) {
    writeFileSync(out, JSON.stringify(r.credentials, null, 2), { mode: 0o600 });
    console.log(`\nحُفظت الحسابات في ${out} (صلاحية 600) — لا تُضفها إلى المستودع.`);
  }
  await db.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
