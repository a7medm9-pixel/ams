import './load-env';
import { restoreBackup } from '../src/server/ops/backup';

/**
 * Restores an encrypted backup into a NEW empty database and a NEW (or empty) files directory.
 *   npm run db:restore -- --file backups/ams-backup-….amsbak --target-url postgres://user:pass@host:5432/ams_restored --files-dir /data/files
 *   npm run db:restore -- --file … --target-dir .data/pglite-restored --files-dir .data/files-restored          (embedded PGlite backups)
 * Safety:
 *   • the backup is decrypted and every part is checked BEFORE anything is written; a wrong key or a damaged file changes nothing;
 *   • a non-empty target is refused unless --force; the application's live database is refused unless --allow-live
 *     (stop the application first, then restore, then start it again);
 *   • the key is read from BACKUP_ENCRYPTION_KEY (never from the command line).
 */
function arg(n: string) {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (n: string) => process.argv.includes(`--${n}`);

async function main() {
  const file = arg('file');
  const filesDir = arg('files-dir');
  const passphrase = process.env.BACKUP_ENCRYPTION_KEY;
  if (!file || !filesDir || !passphrase) {
    console.error('usage: BACKUP_ENCRYPTION_KEY=… npm run db:restore -- --file <x.amsbak> --files-dir <dir> (--target-url <postgres url> | --target-dir <pglite dir>) [--force] [--allow-live]');
    process.exit(2);
  }
  const r = await restoreBackup({
    file,
    passphrase,
    targetUrl: arg('target-url'),
    targetDir: arg('target-dir'),
    filesDir,
    force: flag('force'),
    allowLive: flag('allow-live'),
    liveUrl: process.env.DATABASE_URL || undefined,
  });
  console.log(`${r.check.ok ? '✔' : '✘'} الاسترجاع (نسخة ${r.manifest.createdAt}، الإصدار ${r.manifest.appVersion}): ${r.check.ok ? 'مكتمل ومطابق' : 'تمّ لكن مع ملاحظات'}`);
  console.log(`  الملفات المسترجعة: ${r.check.files}`);
  console.log('  ' + Object.entries(r.check.counts).filter(([, n]) => n > 0).map(([t, n]) => `${t}=${n}`).join(' '));
  for (const p of r.check.problems) console.log(`  ✘ ${p}`);
  console.log('الخطوة التالية: وجّه DATABASE_URL و STORAGE_DIR إلى الأهداف الجديدة، واستخدم نفس قيمة APP_SECRET القديمة (ليست جزءاً من النسخة؛ بدونها تتعذّر المصادقة الثنائية وتتغيّر رموز التتبع)، ثم شغّل التطبيق (يُطبَّق أي ترحيل أحدث تلقائياً إن كان AUTO_MIGRATE=1).');
  process.exit(r.check.ok ? 0 : 1);
}
main().catch((e) => {
  console.error(`✘ ${(e as Error).message}`);
  process.exit(1);
});
