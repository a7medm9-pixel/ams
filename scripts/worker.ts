import './load-env';
import { getDb } from '../src/server/db';
import { migrate } from '../src/server/db/migrate';
import { seedBase } from '../src/server/seed/base';
import { backupConfigFromEnv, runScheduledBackup } from '../src/server/ops/backup-job';
import { tick } from '../src/server/ops/tick';

/**
 * Background worker (the `worker` service in docker-compose).
 *   every WORKER_INTERVAL_SEC (default 60, minimum 10): task rules, customer tracking notifications, the outgoing notification
 *   queue with retries, housekeeping of expired technical rows — and, when BACKUP_ENCRYPTION_KEY is set, the encrypted backup
 *   (daily by default) followed by a restore test.
 *   --once   run a single cycle and exit (useful for cron / tests)
 * One line of JSON per event on stdout. SIGTERM / SIGINT finish the current cycle, then exit.
 */
const log = (event: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...extra }));

async function main() {
  const once = process.argv.includes('--once');
  const interval = Math.max(10, Number(process.env.WORKER_INTERVAL_SEC) || 60) * 1000;
  const db = await getDb();
  if (process.env.AUTO_MIGRATE === '1') {
    const ran = await migrate(db);
    await seedBase(db);
    if (ran.length) log('migrated', { count: ran.length });
  }
  const bk = backupConfigFromEnv();
  log('worker_started', { intervalSec: interval / 1000, once, backups: bk.passphrase ? { dir: bk.dir, everyHours: bk.intervalHours, keepDays: bk.retentionDays, restoreTest: db.driver === 'pglite' || !!bk.scratchUrl } : 'disabled (BACKUP_ENCRYPTION_KEY not set)' });

  let stopping = false;
  let wake: (() => void) | null = null;
  const stop = (sig: string) => {
    if (stopping) return;
    stopping = true;
    log('stopping', { signal: sig });
    wake?.();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  let failures = 0;
  while (!stopping) {
    try {
      const r = await tick(db);
      failures = 0;
      const busy = r.tasks.created + r.tasks.closed + r.tracking.created;
      if (busy) log('tick', { tasks: r.tasks, tracking: r.tracking });
    } catch (e) {
      failures++;
      log('tick_failed', { error: (e as Error).message, consecutive: failures });
    }
    try {
      const b = await runScheduledBackup(db, bk);
      if (b.ran) log(b.status.ok ? 'backup_ok' : 'backup_failed', { ...b.status });
    } catch (e) {
      log('backup_error', { error: (e as Error).message });
    }
    if (once || stopping) break;
    // back off when the database keeps failing instead of hammering it
    const wait = Math.min(interval * 2 ** Math.min(failures, 4), 15 * 60_000);
    await new Promise<void>((res) => {
      // the timer must keep the process alive: the idle database connections close after a few seconds and would no longer do it
      const timer = setTimeout(res, wait);
      wake = () => {
        clearTimeout(timer);
        res();
      };
    });
    wake = null;
  }
  await db.close();
  log('worker_stopped');
  if (once && failures) process.exitCode = 1;
}
main().catch((e) => {
  console.error(JSON.stringify({ event: 'worker_crashed', error: (e as Error).message }));
  process.exit(1);
});
