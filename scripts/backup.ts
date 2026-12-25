import './load-env';
import { getDb } from '../src/server/db';
import { backupConfigFromEnv, storeOffsite } from '../src/server/ops/backup-job';
import { BackupError, createBackup, pruneBackups, recordBackupStatus, verifyBackup } from '../src/server/ops/backup';

/**
 * Makes one encrypted backup now (database + attached files) and, by default, tests that it can be restored.
 *   npm run db:backup                 → backup + restore test (+ retention clean-up)
 *   npm run db:backup -- --no-verify  → skip the restore test (not recommended)
 *   npm run db:backup -- --verify-only <file.amsbak>   → only run the restore test on an existing backup
 * When object storage is configured (S3_* or BACKUP_S3_*), the encrypted file is also stored there, outside the server.
 * Needs BACKUP_ENCRYPTION_KEY. Keep the key OUTSIDE the server and outside the backup folder: without it a backup cannot be opened.
 * PostgreSQL backups need pg_dump / pg_restore (postgresql-client) and, for the restore test, BACKUP_VERIFY_URL
 * (e.g. postgres://user:pass@host:5432/postgres — an account allowed to CREATE DATABASE; a temporary database is created and dropped).
 */
const flag = (n: string) => process.argv.includes(`--${n}`);

async function main() {
  const cfg = backupConfigFromEnv();
  if (!cfg.passphrase) throw new BackupError('NO_KEY', 'BACKUP_ENCRYPTION_KEY غير مضبوط.');
  const vo = process.argv.indexOf('--verify-only');
  if (vo >= 0) {
    const file = process.argv[vo + 1];
    if (!file) throw new Error('usage: --verify-only <file.amsbak>');
    const v = await verifyBackup({ file, passphrase: cfg.passphrase, scratchUrl: cfg.scratchUrl });
    report(v.check.ok, v.manifest.createdAt, v.check.problems, v.check.counts, v.check.files);
    process.exit(v.check.ok ? 0 : 1);
  }
  const db = await getDb();
  try {
    const b = await createBackup({ db, dir: cfg.dir, passphrase: cfg.passphrase, storageDir: cfg.storageDir, databaseUrl: cfg.databaseUrl });
    console.log(`✔ تم إنشاء النسخة: ${b.file} (${(b.bytes / 1024 / 1024).toFixed(2)} MB)`);
    let verified: boolean | null = null;
    if (!flag('no-verify')) {
      if (db.driver === 'pg' && !cfg.scratchUrl) {
        console.warn('⚠ لم يُجرَ اختبار الاسترجاع: اضبط BACKUP_VERIFY_URL (اتصال بخادم PostgreSQL يسمح بإنشاء قاعدة مؤقتة).');
      } else {
        const v = await verifyBackup({ file: b.file, passphrase: cfg.passphrase, scratchUrl: cfg.scratchUrl });
        verified = v.check.ok;
        report(v.check.ok, v.manifest.createdAt, v.check.problems, v.check.counts, v.check.files);
      }
    }
    let ok = verified !== false;
    let error = ok ? undefined : 'فشل اختبار الاسترجاع';
    let offsite: boolean | null = null;
    if (ok) {
      const o = await storeOffsite(cfg, b.file);
      offsite = o.offsite;
      if (o.error) [ok, error] = [false, o.error];
      console.log(o.offsite ? '✔ حُفظت نسخة خارج الخادم.' : o.error ? `✘ ${o.error}` : '⚠ لا يوجد تخزين خارجي مُهيّأ: النسخة على هذا الخادم فقط.');
      if (o.removed.length) console.log(`تم حذف ${o.removed.length} نسخة قديمة من التخزين الخارجي.`);
    }
    await recordBackupStatus(db, { at: new Date().toISOString(), ok, file: b.file.split('/').pop(), bytes: b.bytes, verified, offsite, ...(error ? { error } : {}) });
    if (ok) {
      const removed = await pruneBackups(cfg.dir, cfg.retentionDays);
      if (removed.length) console.log(`تم حذف ${removed.length} نسخة أقدم من ${cfg.retentionDays} يوماً.`);
    }
    process.exitCode = ok ? 0 : 1;
  } finally {
    await db.close();
  }
}

function report(ok: boolean, at: string, problems: string[], counts: Record<string, number>, files: number) {
  console.log(`${ok ? '✔' : '✘'} اختبار الاسترجاع (نسخة ${at}): ${ok ? 'نجح' : 'فشل'}`);
  console.log(`  الملفات: ${files} — ` + Object.entries(counts).filter(([, n]) => n > 0).map(([t, n]) => `${t}=${n}`).join(' '));
  for (const p of problems) console.log(`  ✘ ${p}`);
}

main().catch((e) => {
  console.error(`✘ ${(e as Error).message}`);
  process.exit(1);
});
