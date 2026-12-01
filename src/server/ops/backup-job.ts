import type { Db } from '../db';
import { config } from '../env';
import { createBackup, pruneBackups, readBackupStatus, recordBackupStatus, verifyBackup, type BackupStatus } from './backup';

export interface BackupJobConfig {
  /** BACKUP_ENCRYPTION_KEY — without it no backup is made (and the status says so honestly) */
  passphrase?: string;
  dir: string;
  retentionDays: number;
  intervalHours: number;
  /** PostgreSQL server on which the restore test may create a temporary database (usually the same server) */
  scratchUrl?: string;
  storageDir: string;
  databaseUrl?: string;
}

const num = (v: string | undefined, d: number, min: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? n : d;
};

export function backupConfigFromEnv(env: Record<string, string | undefined> = process.env): BackupJobConfig {
  return {
    passphrase: env.BACKUP_ENCRYPTION_KEY || undefined,
    dir: env.BACKUP_DIR || '.data/backups',
    retentionDays: num(env.BACKUP_RETENTION_DAYS, 30, 1),
    intervalHours: num(env.BACKUP_INTERVAL_HOURS, 24, 1),
    scratchUrl: env.BACKUP_VERIFY_URL || undefined,
    storageDir: config.storageDir,
    databaseUrl: config.databaseUrl || undefined,
  };
}

const RETRY_AFTER_FAILURE_MS = 30 * 60_000;
const LEASE_MS = 2 * 3_600_000;

/** Is a new backup due? (a failed attempt is retried after 30 minutes, not every minute) */
export function backupDue(last: BackupStatus | null, intervalHours: number, now: Date): boolean {
  if (!last) return true;
  const age = now.getTime() - new Date(last.at).getTime();
  return last.ok ? age >= intervalHours * 3_600_000 : age >= RETRY_AFTER_FAILURE_MS;
}

/** takes a short exclusive lease so that two workers (or a worker and a manual run) never back up at the same time */
async function acquireLease(db: Db, now: Date): Promise<boolean> {
  const until = new Date(now.getTime() + LEASE_MS).toISOString();
  const r = await db.query(
    `INSERT INTO settings(key, value) VALUES ('_backup.lease', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE (settings.value->>'until')::timestamptz < $2::timestamptz
     RETURNING key`,
    [JSON.stringify({ until }), now.toISOString()],
  );
  return (r.rowCount ?? 0) > 0;
}
async function releaseLease(db: Db) {
  await db.query(`UPDATE settings SET value = '{"until":"1970-01-01T00:00:00Z"}'::jsonb WHERE key = '_backup.lease'`);
}

export type BackupJobResult = { ran: false; reason: 'not_configured' | 'not_due' | 'busy' } | { ran: true; status: BackupStatus };

/**
 * One scheduled backup cycle: backup → restore test → retention. The outcome (success or the real error) is recorded in
 * `_backup.last`, which administrators see in the system status; nothing is reported as successful unless it really was.
 */
export async function runScheduledBackup(db: Db, cfg: BackupJobConfig, now = new Date(), force = false): Promise<BackupJobResult> {
  if (!cfg.passphrase) return { ran: false, reason: 'not_configured' };
  if (!force && !backupDue(await readBackupStatus(db), cfg.intervalHours, now)) return { ran: false, reason: 'not_due' };
  if (!(await acquireLease(db, now))) return { ran: false, reason: 'busy' };
  let status: BackupStatus;
  try {
    const b = await createBackup({ db, dir: cfg.dir, passphrase: cfg.passphrase, storageDir: cfg.storageDir, databaseUrl: cfg.databaseUrl, now });
    status = { at: now.toISOString(), ok: true, file: b.file.split('/').pop(), bytes: b.bytes, verified: null };
    // the restore test: a backup that was never restored is not trusted
    if (db.driver === 'pglite' || cfg.scratchUrl) {
      try {
        const v = await verifyBackup({ file: b.file, passphrase: cfg.passphrase, scratchUrl: cfg.scratchUrl });
        status.verified = v.check.ok;
        if (!v.check.ok) {
          status.ok = false;
          status.error = `فشل اختبار الاسترجاع: ${v.check.problems.join('؛ ')}`;
        }
      } catch (e) {
        status.verified = false;
        status.ok = false;
        status.error = `تعذّر اختبار الاسترجاع: ${(e as Error).message}`;
      }
    }
    if (status.ok) await pruneBackups(cfg.dir, cfg.retentionDays, now);
  } catch (e) {
    status = { at: now.toISOString(), ok: false, error: (e as Error).message };
  } finally {
    await releaseLease(db).catch(() => undefined);
  }
  await recordBackupStatus(db, status);
  return { ran: true, status };
}
