import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/server/db';
import { backupConfigFromEnv, runScheduledBackup, storeOffsite, type BackupJobConfig } from '@/server/ops/backup-job';
import { BackupError, createBackup, readBackupStatus, verifyBackup } from '@/server/ops/backup';
import { backupTime, downloadOffsite, listOffsite, offsiteConfigFromEnv, pruneOffsite } from '@/server/ops/backup-offsite';
import type { ObjectStoreConfig } from '@/server/storage';
import { testDb } from './helpers';

/** Copies of the backups outside the server. A small in-process stand-in for S3 with real listing (pages of two). */
const objects = new Map<string, Buffer>();
let mode: 'ok' | 'deny' | 'corrupt' | 'no-delete' = 'ok';
let server: http.Server;
let endpoint = '';
let tmp: string;
let db: Db;
const KEY = 'a-long-test-passphrase-0123456789';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (mode === 'deny' || !String(req.headers.authorization).includes('Credential=TESTKEY/')) return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
      const u = new URL(req.url!, 'http://x');
      if (u.searchParams.get('list-type') === '2') {
        const from = u.searchParams.get('continuation-token') ?? '';
        const all = [...objects.keys()].filter((k) => k.startsWith(u.searchParams.get('prefix') ?? '') && k > from).sort();
        const page = all.slice(0, 2);
        const more = all.length > page.length;
        return void res.writeHead(200).end(
          `<ListBucketResult><IsTruncated>${more}</IsTruncated>${page.map((k) => `<Contents><Key>${esc(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('')}${more ? `<NextContinuationToken>${esc(page.at(-1)!)}</NextContinuationToken>` : ''}</ListBucketResult>`,
        );
      }
      const key = decodeURIComponent(u.pathname.split('/').slice(2).join('/'));
      if (req.method === 'PUT') {
        const body = Buffer.concat(chunks);
        if (mode === 'corrupt') body[body.length - 1] ^= 1;
        objects.set(key, body);
        return void res.writeHead(200).end();
      }
      if (req.method === 'DELETE') {
        if (mode === 'no-delete') return void res.writeHead(500).end();
        objects.delete(key);
        return void res.writeHead(204).end();
      }
      const o = objects.get(key);
      if (!o) return void res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
      res.writeHead(200).end(o);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-off-'));
  await fsp.mkdir(path.join(tmp, 'files'), { recursive: true });
  await fsp.writeFile(path.join(tmp, 'files', 'a.pdf'), '%PDF-1.4 x');
  db = await testDb();
}, 120_000);
afterAll(async () => {
  await db.close();
  await new Promise((r) => server.close(r));
  await fsp.rm(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  objects.clear();
  mode = 'ok';
});

const store = (): ObjectStoreConfig => ({ endpoint, bucket: 'bk', accessKeyId: 'TESTKEY', secretAccessKey: 'secret' });
const cfg = (over: Partial<BackupJobConfig> = {}): BackupJobConfig => ({ passphrase: KEY, dir: path.join(tmp, 'bk'), retentionDays: 30, intervalHours: 24, storageDir: path.join(tmp, 'files'), offsite: store(), ...over });
const name = (d: string) => `ams-backup-${d}-030000Z.amsbak`;

describe('backups outside the server', () => {
  it('reads its settings: a separate bucket, or the bucket of the uploaded files; half-filled settings are an error', () => {
    const files = { S3_ENDPOINT: 'https://a.example.com/files', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' };
    expect(offsiteConfigFromEnv({})).toBeNull();
    expect(offsiteConfigFromEnv(files)).toMatchObject({ bucket: 'files' });
    expect(offsiteConfigFromEnv({ ...files, BACKUP_S3_ENDPOINT: 'https://b.example.com/bk', BACKUP_S3_ACCESS_KEY_ID: 'k2', BACKUP_S3_SECRET_ACCESS_KEY: 's2' })).toMatchObject({ bucket: 'bk', accessKeyId: 'k2' });
    expect(() => offsiteConfigFromEnv({ ...files, BACKUP_S3_ENDPOINT: 'https://b.example.com/bk' })).toThrow(BackupError);
    // never thrown at the worker or the status page: reported as the reason why backups fail
    const c = backupConfigFromEnv({ ...files, BACKUP_S3_ENDPOINT: 'https://b.example.com/bk' });
    expect(c.offsite).toBeNull();
    expect(c.offsiteError).toContain('BACKUP_S3_');
  });

  it('knows the time of a backup from its name only', () => {
    expect(backupTime(name('20261224'))).toBe(Date.UTC(2026, 11, 24, 3));
    expect(backupTime('ams-backup-20261224-030000Z.amsbak.partial')).toBeNull();
    expect(backupTime('photo.jpg')).toBeNull();
  });

  it('the daily job stores an encrypted copy that can be downloaded and restored', async () => {
    if (db.driver === 'pg') return; // the PostgreSQL path (pg_dump) is covered in backup.test.ts
    const r = await runScheduledBackup(db, cfg(), new Date('2026-12-24T03:00:00Z'), true);
    expect(r).toMatchObject({ ran: true, status: { ok: true, verified: true, offsite: true } });
    expect([...objects.keys()]).toEqual([`backups/${name('20261224')}`]);
    expect([...objects.values()][0].includes(Buffer.from('%PDF'))).toBe(false); // encrypted before it leaves the server
    const file = await downloadOffsite(store(), 'latest', path.join(tmp, 'down'));
    expect((await verifyBackup({ file, passphrase: KEY })).check).toMatchObject({ ok: true, files: 1 });
    await expect(downloadOffsite(store(), name('20200101'), path.join(tmp, 'down'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a backup that could not be stored outside is recorded as failed, with the reason', async () => {
    if (db.driver === 'pg') return;
    mode = 'deny';
    expect(await runScheduledBackup(db, cfg(), new Date('2026-12-25T03:00:00Z'), true)).toMatchObject({ status: { ok: false, offsite: false } });
    expect((await readBackupStatus(db))?.error).toContain('AccessDenied');
    const incomplete = await runScheduledBackup(db, cfg({ offsite: null, offsiteError: 'ناقصة' }), new Date('2026-12-25T04:00:00Z'), true);
    expect(incomplete).toMatchObject({ status: { ok: false, offsite: false, error: expect.stringContaining('ناقصة') } });
    // no outside storage at all: the backup is fine, and the status says there is no outside copy
    expect(await runScheduledBackup(db, cfg({ offsite: null }), new Date('2026-12-25T05:00:00Z'), true)).toMatchObject({ status: { ok: true, offsite: null } });
  });

  it('a copy that comes back different does not count as stored', async () => {
    const file = path.join(tmp, name('20261226'));
    await fsp.writeFile(file, Buffer.alloc(2000, 7));
    mode = 'corrupt';
    expect(await storeOffsite(cfg(), file)).toMatchObject({ offsite: false, error: expect.stringContaining('لا تطابق') });
  });

  it('removes only old backups: never the newest one, never other files of the bucket', async () => {
    const now = new Date('2026-12-25T00:00:00Z');
    for (const d of ['20261001', '20261101', '20261201', '20261220', '20261224']) objects.set(`backups/${name(d)}`, Buffer.from('x'));
    objects.set('backups/notes.txt', Buffer.from('keep'));
    objects.set('2026/10/receipt.pdf', Buffer.from('keep'));
    expect((await listOffsite(store())).map((o) => o.name)).toEqual(['20261001', '20261101', '20261201', '20261220', '20261224'].map(name)); // three pages
    expect(await pruneOffsite(store(), 30, now)).toEqual([name('20261001'), name('20261101')]);
    expect(objects.has('backups/notes.txt') && objects.has('2026/10/receipt.pdf')).toBe(true);
    objects.clear();
    objects.set(`backups/${name('20200101')}`, Buffer.from('x'));
    expect(await pruneOffsite(store(), 30, now)).toEqual([]);
  });

  it('a clean-up that fails does not turn a stored backup into a failure', async () => {
    const file = path.join(tmp, name('20261227'));
    await fsp.writeFile(file, 'data');
    objects.set(`backups/${name('20200101')}`, Buffer.from('x'));
    mode = 'no-delete';
    expect(await storeOffsite(cfg(), file, new Date('2026-12-27T04:00:00Z'))).toEqual({ offsite: true, removed: [] });
  });

  it('createBackup names are understood by the outside storage', async () => {
    if (db.driver === 'pg') return;
    const b = await createBackup({ db, dir: path.join(tmp, 'n'), passphrase: KEY, storageDir: path.join(tmp, 'files'), now: new Date('2026-12-28T10:20:30.456Z') });
    expect(backupTime(path.basename(b.file))).toBe(Date.UTC(2026, 11, 28, 10, 20, 30));
  });
});
