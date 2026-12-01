import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgDb, createPgliteDb, type Db } from '@/server/db';
import { migrate } from '@/server/db/migrate';
import { seedBase } from '@/server/seed/base';
import {
  BackupError,
  createBackup,
  decryptFile,
  encryptFile,
  latestBackup,
  packDir,
  pruneBackups,
  readBackupStatus,
  recordBackupStatus,
  requirePassphrase,
  restoreBackup,
  unpackDir,
  verifyBackup,
} from '@/server/ops/backup';

const KEY = 'correct horse battery staple 2026';
let tmp: string;

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-bktest-'));
});
afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

async function writeTree(root: string) {
  await fsp.mkdir(path.join(root, '2026/11'), { recursive: true });
  await fsp.writeFile(path.join(root, '2026/11/receipt.pdf'), Buffer.from('%PDF-1.4 fake receipt bytes'));
  await fsp.writeFile(path.join(root, '2026/11/photo.jpg'), randomBytes(5000));
  await fsp.writeFile(path.join(root, 'empty.bin'), '');
  await fsp.writeFile(path.join(root, 'اسم عربي.png'), randomBytes(64));
}

describe('backup — encryption', () => {
  it('rejects short keys', () => {
    expect(() => requirePassphrase('short')).toThrow(BackupError);
    expect(() => requirePassphrase(undefined)).toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(requirePassphrase(KEY)).toBe(KEY);
  });

  it('round trip; wrong key, flipped byte, truncation and foreign files are all refused', async () => {
    const plain = path.join(tmp, 'p.bin');
    const enc = path.join(tmp, 'p.enc');
    const out = path.join(tmp, 'p.out');
    const data = randomBytes(300_000);
    await fsp.writeFile(plain, data);
    await encryptFile(plain, enc, KEY);
    const raw = await fsp.readFile(enc);
    expect(raw.includes(data.subarray(1000, 1032))).toBe(false); // really encrypted

    await decryptFile(enc, out, KEY);
    expect((await fsp.readFile(out)).equals(data)).toBe(true);

    await expect(decryptFile(enc, path.join(tmp, 'x1'), KEY + 'x')).rejects.toMatchObject({ code: 'BAD_KEY_OR_TAMPERED' });
    const flipped = Buffer.from(raw);
    flipped[flipped.length >> 1] ^= 0x01;
    await fsp.writeFile(path.join(tmp, 'flip.enc'), flipped);
    await expect(decryptFile(path.join(tmp, 'flip.enc'), path.join(tmp, 'x2'), KEY)).rejects.toMatchObject({ code: 'BAD_KEY_OR_TAMPERED' });
    await fsp.writeFile(path.join(tmp, 'trunc.enc'), raw.subarray(0, raw.length - 40));
    await expect(decryptFile(path.join(tmp, 'trunc.enc'), path.join(tmp, 'x3'), KEY)).rejects.toBeInstanceOf(BackupError);
    await fsp.writeFile(path.join(tmp, 'foreign.enc'), randomBytes(500));
    await expect(decryptFile(path.join(tmp, 'foreign.enc'), path.join(tmp, 'x4'), KEY)).rejects.toMatchObject({ code: 'NOT_A_BACKUP' });
    // nothing decrypted is left behind after a failure
    await expect(fsp.stat(path.join(tmp, 'x2'))).rejects.toThrow();
  });
});

describe('backup — attachment archive', () => {
  it('packs and unpacks every file byte-for-byte (empty files and Arabic names included)', async () => {
    const src = path.join(tmp, 'src1');
    await writeTree(src);
    const arc = path.join(tmp, 'a1.part');
    expect(await packDir(src, arc)).toBe(4);
    const dst = path.join(tmp, 'dst1');
    expect(await unpackDir(arc, dst)).toBe(4);
    for (const rel of ['2026/11/receipt.pdf', '2026/11/photo.jpg', 'empty.bin', 'اسم عربي.png']) {
      expect((await fsp.readFile(path.join(dst, rel))).equals(await fsp.readFile(path.join(src, rel)))).toBe(true);
    }
  });

  it('an empty or missing storage directory is a valid (empty) archive', async () => {
    const arc = path.join(tmp, 'a-empty.part');
    expect(await packDir(path.join(tmp, 'does-not-exist'), arc)).toBe(0);
    expect(await unpackDir(arc, path.join(tmp, 'dst-empty'))).toBe(0);
  });

  it('refuses archives that try to write outside the target (../ and absolute paths)', async () => {
    for (const evil of ['../escape.txt', 'a/../../escape.txt', '/tmp/escape-abs.txt']) {
      const name = Buffer.from(evil);
      const body = Buffer.from('pwned');
      const head = Buffer.alloc(4 + name.length + 8);
      head.writeUInt32BE(name.length, 0);
      name.copy(head, 4);
      head.writeBigUInt64BE(BigInt(body.length), 4 + name.length);
      const arc = path.join(tmp, `evil-${randomBytes(3).toString('hex')}.part`);
      await fsp.writeFile(arc, Buffer.concat([head, body, Buffer.alloc(4)]));
      const dst = path.join(tmp, `dst-evil-${randomBytes(3).toString('hex')}`);
      await expect(unpackDir(arc, dst)).rejects.toMatchObject({ code: 'CORRUPT' });
      await expect(fsp.stat(path.join(tmp, 'escape.txt'))).rejects.toThrow();
      await expect(fsp.stat('/tmp/escape-abs.txt')).rejects.toThrow();
    }
  });

  it('does not write through a symbolic link planted in the target', async () => {
    const src = path.join(tmp, 'src-sl');
    await fsp.mkdir(src, { recursive: true });
    await fsp.writeFile(path.join(src, 'f.txt'), 'new content');
    const arc = path.join(tmp, 'sl.part');
    await packDir(src, arc);
    const dst = path.join(tmp, 'dst-sl');
    await fsp.mkdir(dst);
    const victim = path.join(tmp, 'victim.txt');
    await fsp.writeFile(victim, 'untouched');
    await fsp.symlink(victim, path.join(dst, 'f.txt'));
    await unpackDir(arc, dst);
    expect(await fsp.readFile(victim, 'utf8')).toBe('untouched');
    expect(await fsp.readFile(path.join(dst, 'f.txt'), 'utf8')).toBe('new content');
  });
});

describe('backup — PGlite (dev/demo engine): create → verify → restore', () => {
  let db: Db;
  let storage: string;
  let out: string;
  beforeAll(async () => {
    db = await createPgliteDb();
    await migrate(db);
    await seedBase(db);
    await db.query(`INSERT INTO customers(phone, full_name) VALUES ('+963911000001', 'عميل اختبار النسخ')`);
    storage = path.join(tmp, 'storage-lite');
    await writeTree(storage);
    out = path.join(tmp, 'out-lite');
  });
  afterAll(async () => db.close());

  it('creates an encrypted file that does not contain readable data', async () => {
    const r = await createBackup({ db, dir: out, passphrase: KEY, storageDir: storage });
    expect(path.basename(r.file)).toMatch(/^ams-backup-\d{8}-\d{6}Z\.amsbak$/);
    expect(r.manifest.driver).toBe('pglite');
    expect(r.manifest.files).toBe(4);
    expect(r.manifest.countsBefore.customers).toBe(1);
    const raw = await fsp.readFile(r.file);
    expect(raw.includes(Buffer.from('عميل اختبار النسخ'))).toBe(false);
    expect(raw.includes(Buffer.from('customers'))).toBe(false);
    expect((await fsp.readdir(out)).some((n) => n.endsWith('.partial'))).toBe(false);
    expect((await latestBackup(out))?.file).toBe(r.file);
  });

  it('the restore test passes, and fails with the wrong key', async () => {
    const f = (await latestBackup(out))!.file;
    const v = await verifyBackup({ file: f, passphrase: KEY });
    expect(v.check.problems).toEqual([]);
    expect(v.check.ok).toBe(true);
    expect(v.check.counts.customers).toBe(1);
    expect(v.check.files).toBe(4);
    await expect(verifyBackup({ file: f, passphrase: KEY + '!' })).rejects.toMatchObject({ code: 'BAD_KEY_OR_TAMPERED' });
  });

  it('restores into a new directory with the data and the files; refuses a non-empty target', async () => {
    const f = (await latestBackup(out))!.file;
    const dbDir = path.join(tmp, 'restored-pgdata');
    const filesDir = path.join(tmp, 'restored-files');
    const r = await restoreBackup({ file: f, passphrase: KEY, targetDir: dbDir, filesDir });
    expect(r.check.ok).toBe(true);
    const back = await createPgliteDb(dbDir);
    try {
      const c = await back.query<{ full_name: string }>('SELECT full_name FROM customers');
      expect(c.rows.map((x) => x.full_name)).toEqual(['عميل اختبار النسخ']);
      const roles = await back.query<{ n: number }>('SELECT count(*)::int AS n FROM roles');
      expect(roles.rows[0].n).toBeGreaterThan(5);
    } finally {
      await back.close();
    }
    expect((await fsp.readFile(path.join(filesDir, '2026/11/receipt.pdf'), 'utf8')).startsWith('%PDF')).toBe(true);
    await expect(restoreBackup({ file: f, passphrase: KEY, targetDir: dbDir, filesDir })).rejects.toMatchObject({ code: 'TARGET_NOT_EMPTY' });
  });

  it('a damaged backup is refused before anything is restored', async () => {
    const f = (await latestBackup(out))!.file;
    const raw = await fsp.readFile(f);
    raw[raw.length - 100] ^= 0xff;
    const bad = path.join(tmp, 'bad.amsbak');
    await fsp.writeFile(bad, raw);
    const dbDir = path.join(tmp, 'never-created-pgdata');
    await expect(restoreBackup({ file: bad, passphrase: KEY, targetDir: dbDir, filesDir: path.join(tmp, 'never-created-files') })).rejects.toBeInstanceOf(BackupError);
    await expect(fsp.stat(dbDir)).rejects.toThrow();
  });

  it('keeps the newest backup however old it is; prunes only older ones past the retention', async () => {
    const dir = path.join(tmp, 'prune');
    await fsp.mkdir(dir);
    const names = ['ams-backup-20260101-000000Z.amsbak', 'ams-backup-20260201-000000Z.amsbak', 'ams-backup-20260301-000000Z.amsbak'];
    for (const [i, n] of names.entries()) {
      await fsp.writeFile(path.join(dir, n), 'x');
      const t = new Date(Date.UTC(2026, i, 1));
      await fsp.utimes(path.join(dir, n), t, t);
    }
    await fsp.writeFile(path.join(dir, 'notes.txt'), 'not a backup');
    const removed = await pruneBackups(dir, 30, new Date(Date.UTC(2026, 5, 1)));
    expect(removed).toEqual(names.slice(0, 2));
    expect((await fsp.readdir(dir)).sort()).toEqual([names[2], 'notes.txt']);
    expect(await pruneBackups(dir, 1, new Date(Date.UTC(2027, 0, 1)))).toEqual([]); // the only backup is never deleted
  });

  it('records and reads the last backup status', async () => {
    expect(await readBackupStatus(db)).toBeNull();
    await recordBackupStatus(db, { at: '2026-11-30T00:00:00Z', ok: true, file: 'x.amsbak', bytes: 10, verified: true });
    expect(await readBackupStatus(db)).toMatchObject({ ok: true, verified: true });
    await recordBackupStatus(db, { at: '2026-12-01T00:00:00Z', ok: false, error: 'boom' });
    expect(await readBackupStatus(db)).toMatchObject({ ok: false, error: 'boom' });
  });
});

// The production engine: real pg_dump / pg_restore against a PostgreSQL server (run with `npm run test:pg`).
const BASE = process.env.TEST_DATABASE_URL;
describe.skipIf(!BASE)('backup — real PostgreSQL (pg_dump / pg_restore)', () => {
  const names: string[] = [];
  const urlFor = (name: string) => {
    const u = new URL(BASE!);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const mkdb = async () => {
    const name = `ams_t_bk_${randomBytes(5).toString('hex')}`;
    const c = new pg.Client({ connectionString: BASE });
    await c.connect();
    await c.query(`CREATE DATABASE ${name}`);
    await c.end();
    names.push(name);
    return name;
  };
  afterAll(async () => {
    const c = new pg.Client({ connectionString: BASE });
    await c.connect();
    for (const n of names) await c.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`);
    await c.end();
  });

  it('backup → restore test → restore into an empty database gives the same data and files', async () => {
    const src = await mkdb();
    const db = createPgDb(urlFor(src), { max: 2 });
    const storage = path.join(tmp, 'storage-pg');
    await writeTree(storage);
    try {
      await migrate(db);
      await seedBase(db);
      await db.query(`INSERT INTO customers(phone, full_name) VALUES ('+963911000002', 'عميل PostgreSQL')`);
      const out = path.join(tmp, 'out-pg');
      const r = await createBackup({ db, dir: out, passphrase: KEY, storageDir: storage, databaseUrl: urlFor(src) });
      expect(r.manifest.driver).toBe('pg');
      expect((await fsp.readFile(r.file)).includes(Buffer.from('PGDMP'))).toBe(false); // the dump header is not visible

      // 1) the restore test (scratch database created and dropped by the function itself)
      const v = await verifyBackup({ file: r.file, passphrase: KEY, scratchUrl: BASE });
      expect(v.check.problems).toEqual([]);
      expect(v.check.counts.customers).toBe(1);
      const left = new pg.Client({ connectionString: BASE });
      await left.connect();
      const scratch = await left.query("SELECT datname FROM pg_database WHERE datname LIKE 'ams\\_verify\\_%'");
      await left.end();
      expect(scratch.rows).toEqual([]);

      // a PG backup cannot be verified without a scratch server
      await expect(verifyBackup({ file: r.file, passphrase: KEY })).rejects.toMatchObject({ code: 'NO_SCRATCH' });

      // 2) real restore into a fresh empty database
      const dst = await mkdb();
      const filesDir = path.join(tmp, 'restored-files-pg');
      const res = await restoreBackup({ file: r.file, passphrase: KEY, targetUrl: urlFor(dst), filesDir });
      expect(res.check.ok).toBe(true);
      const back = createPgDb(urlFor(dst), { max: 2 });
      try {
        expect((await back.query<{ full_name: string }>('SELECT full_name FROM customers')).rows[0].full_name).toBe('عميل PostgreSQL');
        // constraints/triggers survived: the audit trigger still exists and the schema still enforces uniqueness
        const trg = await back.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal");
        expect(trg.rows[0].n).toBeGreaterThan(0);
        await expect(back.query(`INSERT INTO customers(phone, full_name) VALUES ('+963911000002', 'dup')`)).rejects.toThrow();
      } finally {
        await back.close();
      }
      expect((await fsp.readFile(path.join(filesDir, '2026/11/receipt.pdf'), 'utf8')).startsWith('%PDF')).toBe(true);

      // 3) refuses to overwrite: a non-empty database, and the live database of the application
      await expect(restoreBackup({ file: r.file, passphrase: KEY, targetUrl: urlFor(dst), filesDir: path.join(tmp, 'f2') })).rejects.toMatchObject({ code: 'TARGET_NOT_EMPTY' });
      await expect(
        restoreBackup({ file: r.file, passphrase: KEY, targetUrl: urlFor(src), filesDir: path.join(tmp, 'f3'), force: true, liveUrl: urlFor(src) }),
      ).rejects.toMatchObject({ code: 'TARGET_IS_LIVE' });
    } finally {
      await db.close();
    }
  }, 120_000);

  it('a wrong key never reaches pg_restore (nothing is created)', async () => {
    const src = await mkdb();
    const db = createPgDb(urlFor(src), { max: 2 });
    try {
      await migrate(db);
      const r = await createBackup({ db, dir: path.join(tmp, 'out-pg2'), passphrase: KEY, storageDir: path.join(tmp, 'none'), databaseUrl: urlFor(src) });
      const dst = await mkdb();
      await expect(restoreBackup({ file: r.file, passphrase: KEY + 'z', targetUrl: urlFor(dst), filesDir: path.join(tmp, 'f4') })).rejects.toMatchObject({ code: 'BAD_KEY_OR_TAMPERED' });
      const probe = createPgDb(urlFor(dst), { max: 1 });
      const t = await probe.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'");
      await probe.close();
      expect(t.rows[0].n).toBe(0);
    } finally {
      await db.close();
    }
  }, 120_000);
});
