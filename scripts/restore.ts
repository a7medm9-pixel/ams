import './load-env';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { restoreBackup } from '../src/server/ops/backup';
import { downloadOffsite, listOffsite, offsiteConfigFromEnv } from '../src/server/ops/backup-offsite';

/**
 * Restores an encrypted backup into a NEW empty database and a NEW (or empty) files directory.
 *   npm run db:restore -- --file backups/ams-backup-….amsbak --target-url postgres://user:pass@host:5432/ams_restored --files-dir /data/files
 *   npm run db:restore -- --file … --target-dir .data/pglite-restored --files-dir .data/files-restored          (embedded PGlite backups)
 *   npm run db:restore -- --list-offsite                           → the backups stored outside the server (S3_* or BACKUP_S3_*)
 *   npm run db:restore -- --offsite latest --target-url … --files-dir …   → downloads that backup (or give its file name) and restores it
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
  if (flag('list-offsite') || arg('offsite')) {
    const c = offsiteConfigFromEnv();
    if (!c) throw new Error('لا يوجد تخزين خارجي مُهيّأ (S3_* أو BACKUP_S3_*).');
    if (flag('list-offsite')) {
      const all = await listOffsite(c);
      for (const o of all) console.log(`${o.name}  ${(o.size / 1024 / 1024).toFixed(2)} MB`);
      console.log(`${all.length} نسخة`);
      return;
    }
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-off-'));
    try {
      return await restore(await downloadOffsite(c, arg('offsite')!, tmp));
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  }
  return restore(arg('file'));
}

async function restore(file: string | undefined) {
  const filesDir = arg('files-dir');
  const passphrase = process.env.BACKUP_ENCRYPTION_KEY;
  if (!file || !filesDir || !passphrase) {
    console.error('usage: BACKUP_ENCRYPTION_KEY=… npm run db:restore -- (--file <x.amsbak> | --offsite latest) --files-dir <dir> (--target-url <postgres url> | --target-dir <pglite dir>) [--force] [--allow-live]');
    process.exitCode = 2;
    return;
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
  process.exitCode = r.check.ok ? 0 : 1;
}
main().catch((e) => {
  console.error(`✘ ${(e as Error).message}`);
  process.exit(1);
});
