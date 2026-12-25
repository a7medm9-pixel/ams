import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/** The background worker as a real process: it must stay alive between two cycles (it once ended by itself when nothing else kept it running). */
let dir: string;
let p: ChildProcess;
let out = '';
const until = async (ok: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return ok();
};
afterAll(async () => {
  p?.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true });
});

describe('the background worker process', () => {
  it('waits for the next cycle instead of ending, and stops at once when asked', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ams-worker-'));
    p = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/worker.ts'], {
      env: { ...process.env, DATABASE_URL: '', PGLITE_DIR: path.join(dir, 'pg'), APP_SECRET: 'x'.repeat(40), APP_URL: 'http://localhost:3000', AUTO_MIGRATE: '1', WORKER_INTERVAL_SEC: '60', BACKUP_ENCRYPTION_KEY: '' },
    });
    p.stdout!.on('data', (d) => (out += d));
    p.stderr!.on('data', (d) => (out += d));
    expect(await until(() => out.includes('worker_started') || p.exitCode !== null, 90_000), out).toBe(true);
    await until(() => p.exitCode !== null, 4_000); // well past the first cycle
    expect(p.exitCode, out).toBeNull();
    p.kill('SIGTERM');
    expect(await until(() => p.exitCode !== null, 15_000), out).toBe(true);
    expect(out).toContain('worker_stopped');
    expect(p.exitCode).toBe(0);
  }, 120_000);
});
