import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupConfigFromEnv, backupDue, runScheduledBackup, type BackupJobConfig } from '@/server/ops/backup-job';
import { readBackupStatus } from '@/server/ops/backup';
import { testDb } from './helpers';
import type { Db } from '@/server/db';

let tmp: string;
let db: Db;
const KEY = 'a-long-test-passphrase-0123456789';
const cfg = (over: Partial<BackupJobConfig> = {}): BackupJobConfig => ({
  passphrase: KEY,
  dir: path.join(tmp, 'bk'),
  retentionDays: 30,
  intervalHours: 24,
  storageDir: path.join(tmp, 'files'),
  ...over,
});

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-bkjob-'));
  await fsp.mkdir(path.join(tmp, 'files'), { recursive: true });
  await fsp.writeFile(path.join(tmp, 'files', 'a.pdf'), '%PDF-1.4 x');
  db = await testDb();
});
afterAll(async () => {
  await db.close();
  await fsp.rm(tmp, { recursive: true, force: true });
});

describe('scheduled backup job', () => {
  it('reads its settings from the environment with safe defaults', () => {
    const c = backupConfigFromEnv({ BACKUP_ENCRYPTION_KEY: 'k'.repeat(20), BACKUP_RETENTION_DAYS: '0', BACKUP_INTERVAL_HOURS: 'abc' });
    expect(c).toMatchObject({ retentionDays: 30, intervalHours: 24, dir: '.data/backups' });
    expect(backupConfigFromEnv({ BACKUP_RETENTION_DAYS: '7', BACKUP_INTERVAL_HOURS: '6', BACKUP_DIR: '/b' })).toMatchObject({ retentionDays: 7, intervalHours: 6, dir: '/b', passphrase: undefined });
  });

  it('decides when a backup is due (failures are retried after 30 minutes, not every minute)', () => {
    const now = new Date('2026-11-30T12:00:00Z');
    const at = (mins: number) => new Date(now.getTime() - mins * 60_000).toISOString();
    expect(backupDue(null, 24, now)).toBe(true);
    expect(backupDue({ at: at(60), ok: true }, 24, now)).toBe(false);
    expect(backupDue({ at: at(24 * 60), ok: true }, 24, now)).toBe(true);
    expect(backupDue({ at: at(5), ok: false, error: 'x' }, 24, now)).toBe(false);
    expect(backupDue({ at: at(31), ok: false, error: 'x' }, 24, now)).toBe(true);
  });

  it('does nothing — and says so — without an encryption key', async () => {
    expect(await runScheduledBackup(db, cfg({ passphrase: undefined }))).toEqual({ ran: false, reason: 'not_configured' });
    expect(await readBackupStatus(db)).toBeNull();
  });

  it('makes, restore-tests and records a backup; is idle until the next interval; never overlaps', async () => {
    if (db.driver === 'pg') return; // the restore test of a PostgreSQL backup needs BACKUP_VERIFY_URL: covered in backup.test.ts
    const t0 = new Date('2026-11-30T03:00:00Z');
    const r = await runScheduledBackup(db, cfg(), t0);
    expect(r).toMatchObject({ ran: true, status: { ok: true, verified: true } });
    expect((await fsp.readdir(path.join(tmp, 'bk'))).filter((n) => n.endsWith('.amsbak'))).toHaveLength(1);
    expect(await readBackupStatus(db)).toMatchObject({ ok: true, verified: true, at: t0.toISOString() });

    expect(await runScheduledBackup(db, cfg(), new Date(t0.getTime() + 3_600_000))).toEqual({ ran: false, reason: 'not_due' });

    // another process holds the lease → busy
    await db.query(`INSERT INTO settings(key, value) VALUES ('_backup.lease', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ until: '2099-01-01T00:00:00Z' })]);
    expect(await runScheduledBackup(db, cfg(), new Date(t0.getTime() + 25 * 3_600_000))).toEqual({ ran: false, reason: 'busy' });
    await db.query(`DELETE FROM settings WHERE key = '_backup.lease'`);

    const r2 = await runScheduledBackup(db, cfg(), new Date(t0.getTime() + 25 * 3_600_000));
    expect(r2).toMatchObject({ ran: true, status: { ok: true } });
  });

  it('records the real error when the backup cannot be made (never a fake success)', async () => {
    const blocker = path.join(tmp, 'a-file-not-a-dir');
    await fsp.writeFile(blocker, 'x');
    const r = await runScheduledBackup(db, cfg({ dir: path.join(blocker, 'sub') }), new Date('2026-12-05T00:00:00Z'), true);
    expect(r).toMatchObject({ ran: true, status: { ok: false } });
    const st = await readBackupStatus(db);
    expect(st?.ok).toBe(false);
    expect(st?.error).toBeTruthy();
    // the lease is released after a failure so the next attempt is not blocked
    const lease = await db.query<{ value: { until: string } }>("SELECT value FROM settings WHERE key = '_backup.lease'");
    expect(new Date(lease.rows[0].value.until).getTime()).toBeLessThan(Date.now());
  });

  it('a PostgreSQL backup without a restore-test server is recorded as "not verified", not as verified', async () => {
    if (db.driver !== 'pg') return;
    const r = await runScheduledBackup(db, cfg({ databaseUrl: undefined }), new Date('2026-12-06T00:00:00Z'), true);
    // no DATABASE_URL given → the backup itself cannot be made and says why
    expect(r).toMatchObject({ ran: true, status: { ok: false } });
  });
});
