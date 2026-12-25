import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { APP_VERSION } from '@/lib/version';
import { createPgDb, createPgliteDb, type Db, type Queryable } from '../db';

/**
 * Encrypted backups (spec §17).
 *
 * One file = AES-256-GCM( container ), the key derived from BACKUP_ENCRYPTION_KEY with scrypt and a random salt.
 * The container holds a JSON manifest and two parts:
 *   database — `pg_dump --format=custom` for PostgreSQL (the supported production engine), or the PGlite data directory (dev/demo)
 *   files    — the private attachment storage (receipts, package photos, delivery proof)
 * Everything is hashed (SHA-256) in the manifest, the GCM tag authenticates the whole file, and a restore is only applied after the
 * tag and every hash have been verified. A backup that was never restored is not a backup: `verifyBackup` restores it into a scratch
 * database and checks it (run it regularly — the worker does so after every backup when a scratch server is configured).
 */
const MAGIC = Buffer.from('AMSBK\x01');
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
export const BACKUP_PREFIX = 'ams-backup-';
export const BACKUP_EXT = '.amsbak';

/** tables whose row counts are recorded in the manifest and compared after a restore test */
const COUNT_TABLES = ['users', 'customers', 'orders', 'order_items', 'payments', 'expenses', 'packages', 'shipments', 'deliveries', 'settlements', 'attachments', 'audit_logs', 'settings'];

export interface BackupManifest {
  format: 1;
  createdAt: string;
  appVersion: string;
  driver: 'pg' | 'pglite';
  migrations: string[];
  countsBefore: Record<string, number>;
  countsAfter: Record<string, number>;
  files: number;
  parts: { name: 'database' | 'files'; size: number; sha256: string }[];
}

export class BackupError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'BackupError';
  }
}

// ───────────────────────────── helpers ─────────────────────────────

/** ends a write stream (optionally with a last chunk) and resolves once everything is flushed to disk */
const endStream = (ws: fs.WriteStream, last?: Buffer) =>
  new Promise<void>((res, rej) => {
    ws.once('error', rej);
    ws.once('finish', () => res());
    if (last) ws.end(last);
    else ws.end();
  });
const sha256File = async (file: string) => {
  const h = createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
};

const deriveKey = (passphrase: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => scrypt(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))));

export function requirePassphrase(p: string | undefined | null): string {
  if (!p || p.length < 16) throw new BackupError('NO_KEY', 'BACKUP_ENCRYPTION_KEY مطلوب (16 حرفاً على الأقل؛ يُنصح بـ 32+). احفظه خارج الخادم — بدونه لا يمكن فتح النسخ.');
  return p;
}

/** libpq environment for a connection URL — the password never appears on a command line */
export function pgEnv(url: string): NodeJS.ProcessEnv {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = { ...process.env, PGHOST: decodeURIComponent(u.hostname), PGPORT: u.port || '5432', PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')) };
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const ssl = u.searchParams.get('sslmode');
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => {
      if (err.length < 4000) err += d.toString();
    });
    p.on('error', (e) => reject(new BackupError('TOOL_MISSING', `تعذّر تشغيل ${cmd}: ${e.message}. ثبّت postgresql-client (الإصدار نفسه أو الأحدث من خادم القاعدة).`)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new BackupError('TOOL_FAILED', `${cmd} فشل (${code}): ${err.trim().slice(0, 600)}`))));
  });
}

// ───────────────────────────── file archive (attachments) ─────────────────────────────
async function* walk(dir: string, rel = ''): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(dir, r);
    else if (e.isFile()) yield r; // symbolic links and special files are never followed
  }
}

/** [u32 pathLen][path][u64 size][bytes] … [u32 0] */
export async function packDir(dir: string, dest: string): Promise<number> {
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  const write = (b: Buffer) => new Promise<void>((res, rej) => out.write(b, (e) => (e ? rej(e) : res())));
  let n = 0;
  for await (const rel of walk(dir)) {
    const full = path.join(dir, rel);
    const st = await fsp.stat(full);
    const name = Buffer.from(rel, 'utf8');
    const head = Buffer.alloc(4 + name.length + 8);
    head.writeUInt32BE(name.length, 0);
    name.copy(head, 4);
    head.writeBigUInt64BE(BigInt(st.size), 4 + name.length);
    await write(head);
    await new Promise<void>((res, rej) => {
      const rs = fs.createReadStream(full);
      rs.on('error', rej);
      rs.on('end', res);
      rs.pipe(out, { end: false });
    });
    n++;
  }
  await write(Buffer.alloc(4)); // end marker
  await endStream(out);
  return n;
}

export async function unpackDir(src: string, destDir: string): Promise<number> {
  const root = path.resolve(destDir);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const fd = await fsp.open(src, 'r');
  let pos = 0;
  let n = 0;
  const readExact = async (len: number) => {
    const b = Buffer.alloc(len);
    const { bytesRead } = await fd.read(b, 0, len, pos);
    if (bytesRead !== len) throw new BackupError('CORRUPT', 'أرشيف الملفات مقطوع');
    pos += len;
    return b;
  };
  try {
    for (;;) {
      const len = (await readExact(4)).readUInt32BE(0);
      if (len === 0) break;
      if (len > 4096) throw new BackupError('CORRUPT', 'اسم ملف غير معقول في الأرشيف');
      const rel = (await readExact(len)).toString('utf8');
      const size = Number((await readExact(8)).readBigUInt64BE(0));
      // never trust names from the archive: no absolute paths, no `..`, nothing outside the target directory
      const target = path.resolve(root, rel);
      if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || !target.startsWith(root + path.sep)) throw new BackupError('CORRUPT', `مسار غير آمن في الأرشيف: ${rel.slice(0, 80)}`);
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      // an existing entry is replaced, never written through (a planted symbolic link must not redirect the write)
      await fsp.rm(target, { force: true, recursive: false }).catch(() => undefined);
      if (size === 0) await fsp.writeFile(target, '', { mode: 0o600, flag: 'wx' });
      else await pipeline(fs.createReadStream(src, { start: pos, end: pos + size - 1 }), fs.createWriteStream(target, { mode: 0o600, flags: 'wx' }));
      pos += size;
      n++;
    }
  } finally {
    await fd.close();
  }
  return n;
}

// ───────────────────────────── encryption ─────────────────────────────
export async function encryptFile(plain: string, out: string, passphrase: string) {
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv);
  const ws = fs.createWriteStream(out, { mode: 0o600 });
  ws.write(Buffer.concat([MAGIC, salt, iv]));
  await pipeline(fs.createReadStream(plain), cipher, ws, { end: false });
  await endStream(ws, cipher.getAuthTag());
}

/** Decrypts to `plainOut`. The authentication tag is checked BEFORE the caller may use anything (wrong key or any changed byte → error). */
export async function decryptFile(file: string, plainOut: string, passphrase: string) {
  const st = await fsp.stat(file);
  const headLen = MAGIC.length + SALT_LEN + IV_LEN;
  if (st.size < headLen + TAG_LEN) throw new BackupError('NOT_A_BACKUP', 'الملف ليس نسخة احتياطية صالحة');
  const fd = await fsp.open(file, 'r');
  let head: Buffer;
  let tag: Buffer;
  try {
    head = Buffer.alloc(headLen);
    await fd.read(head, 0, headLen, 0);
    tag = Buffer.alloc(TAG_LEN);
    await fd.read(tag, 0, TAG_LEN, st.size - TAG_LEN);
  } finally {
    await fd.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError('NOT_A_BACKUP', 'الملف ليس نسخة احتياطية من هذا النظام');
  const salt = head.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = head.subarray(MAGIC.length + SALT_LEN);
  const decipher = createDecipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv);
  decipher.setAuthTag(tag);
  try {
    await pipeline(fs.createReadStream(file, { start: headLen, end: st.size - TAG_LEN - 1 }), decipher, fs.createWriteStream(plainOut, { mode: 0o600 }));
  } catch {
    await fsp.rm(plainOut, { force: true });
    throw new BackupError('BAD_KEY_OR_TAMPERED', 'تعذّر فتح النسخة: المفتاح خاطئ أو أن الملف تالف/معدَّل.');
  }
}

// ───────────────────────────── create ─────────────────────────────
async function counts(db: Pick<Queryable, 'query'>): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of COUNT_TABLES) out[t] = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
  return out;
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');

export interface CreateBackupOpts {
  db: Db;
  dir: string;
  passphrase: string;
  storageDir: string;
  databaseUrl?: string;
  now?: Date;
}

export async function createBackup(o: CreateBackupOpts): Promise<{ file: string; bytes: number; manifest: BackupManifest }> {
  const passphrase = requirePassphrase(o.passphrase);
  const now = o.now ?? new Date();
  await fsp.mkdir(o.dir, { recursive: true, mode: 0o700 });
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-bk-'));
  try {
    const before = await counts(o.db);
    const dbPart = path.join(tmp, 'database.part');
    if (o.db.driver === 'pg') {
      if (!o.databaseUrl) throw new BackupError('NO_URL', 'DATABASE_URL مطلوب لنسخ PostgreSQL');
      await run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${dbPart}`], pgEnv(o.databaseUrl));
    } else {
      if (!o.db.dumpDataDir) throw new BackupError('UNSUPPORTED', 'هذا المحرّك لا يدعم النسخ');
      await fsp.writeFile(dbPart, await o.db.dumpDataDir(), { mode: 0o600 });
    }
    const filesPart = path.join(tmp, 'files.part');
    const nFiles = await packDir(o.storageDir, filesPart);
    const after = await counts(o.db);
    const migrations = (await o.db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
    const parts: BackupManifest['parts'] = [];
    for (const [name, f] of [['database', dbPart], ['files', filesPart]] as const) parts.push({ name, size: (await fsp.stat(f)).size, sha256: await sha256File(f) });
    const manifest: BackupManifest = { format: 1, createdAt: now.toISOString(), appVersion: APP_VERSION, driver: o.db.driver, migrations, countsBefore: before, countsAfter: after, files: nFiles, parts };

    const head = Buffer.from(JSON.stringify(manifest), 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(head.length, 0);
    const container = path.join(tmp, 'container');
    const cs = fs.createWriteStream(container, { mode: 0o600 });
    cs.write(lenBuf);
    cs.write(head);
    for (const f of [dbPart, filesPart]) await pipeline(fs.createReadStream(f), cs, { end: false });
    await endStream(cs);

    const final = path.join(o.dir, `${BACKUP_PREFIX}${stamp(now)}${BACKUP_EXT}`);
    const partial = `${final}.partial`;
    await encryptFile(container, partial, passphrase);
    await fsp.rename(partial, final); // a half-written backup never carries the final name
    return { file: final, bytes: (await fsp.stat(final)).size, manifest };
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

/** keeps `keepDays` of history, but never deletes the newest backup */
export async function pruneBackups(dir: string, keepDays: number, now = new Date()): Promise<string[]> {
  let names: string[];
  try {
    names = (await fsp.readdir(dir)).filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith(BACKUP_EXT)).sort();
  } catch {
    return [];
  }
  const cutoff = now.getTime() - keepDays * 86_400_000;
  const removed: string[] = [];
  for (const n of names.slice(0, -1)) {
    const f = path.join(dir, n);
    if ((await fsp.stat(f)).mtimeMs < cutoff) {
      await fsp.rm(f);
      removed.push(n);
    }
  }
  return removed;
}

export async function latestBackup(dir: string): Promise<{ file: string; mtime: Date; bytes: number } | null> {
  try {
    const names = (await fsp.readdir(dir)).filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith(BACKUP_EXT)).sort();
    if (!names.length) return null;
    const file = path.join(dir, names[names.length - 1]);
    const st = await fsp.stat(file);
    return { file, mtime: st.mtime, bytes: st.size };
  } catch {
    return null;
  }
}

// ───────────────────────────── open / verify / restore ─────────────────────────────
export interface OpenedBackup {
  manifest: BackupManifest;
  databasePart: string;
  filesPart: string;
  cleanup: () => Promise<void>;
}

/** Decrypts, then checks the manifest and the hash of every part. Throws before anything is restored. */
export async function openBackup(file: string, passphrase: string): Promise<OpenedBackup> {
  requirePassphrase(passphrase);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-rs-'));
  const cleanup = () => fsp.rm(tmp, { recursive: true, force: true });
  try {
    const container = path.join(tmp, 'container');
    await decryptFile(file, container, passphrase);
    const fd = await fsp.open(container, 'r');
    let manifest: BackupManifest;
    let offset: number;
    try {
      const lenBuf = Buffer.alloc(4);
      await fd.read(lenBuf, 0, 4, 0);
      const len = lenBuf.readUInt32BE(0);
      if (len < 2 || len > 5_000_000) throw new BackupError('CORRUPT', 'ترويسة النسخة غير صالحة');
      const h = Buffer.alloc(len);
      await fd.read(h, 0, len, 4);
      manifest = JSON.parse(h.toString('utf8')) as BackupManifest;
      offset = 4 + len;
    } finally {
      await fd.close();
    }
    if (manifest.format !== 1) throw new BackupError('UNSUPPORTED', `صيغة نسخة غير مدعومة: ${manifest.format}`);
    const out: Record<string, string> = {};
    for (const part of manifest.parts) {
      const dest = path.join(tmp, `${part.name}.part`);
      await pipeline(fs.createReadStream(container, { start: offset, end: offset + part.size - 1 }), fs.createWriteStream(dest, { mode: 0o600 }));
      if ((await sha256File(dest)) !== part.sha256) throw new BackupError('CORRUPT', `بصمة الجزء «${part.name}» لا تطابق — النسخة تالفة.`);
      out[part.name] = dest;
      offset += part.size;
    }
    if (!out.database || !out.files) throw new BackupError('CORRUPT', 'أجزاء النسخة ناقصة');
    await fsp.rm(container);
    return { manifest, databasePart: out.database, filesPart: out.files, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

async function withAdmin<T>(adminUrl: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const withDatabase = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(name)}`;
  return u.toString();
};

export interface RestoreCheck {
  ok: boolean;
  problems: string[];
  counts: Record<string, number>;
  files: number;
}

/** compares a restored database with the manifest */
async function inspect(db: Pick<Queryable, 'query'>, m: BackupManifest, files: number): Promise<RestoreCheck> {
  const problems: string[] = [];
  const migs = (await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
  if (JSON.stringify(migs) !== JSON.stringify(m.migrations)) problems.push('قائمة ترحيلات القاعدة بعد الاسترجاع لا تطابق النسخة');
  const c = await counts(db);
  for (const t of COUNT_TABLES) {
    const lo = Math.min(m.countsBefore[t] ?? 0, m.countsAfter[t] ?? 0);
    const hi = Math.max(m.countsBefore[t] ?? 0, m.countsAfter[t] ?? 0);
    if (c[t] < lo || c[t] > hi) problems.push(`عدد صفوف ${t} بعد الاسترجاع (${c[t]}) خارج المتوقّع (${lo}–${hi})`);
  }
  if (files !== m.files) problems.push(`عدد الملفات المسترجعة (${files}) لا يطابق المسجَّل (${m.files})`);
  return { ok: problems.length === 0, problems, counts: c, files };
}

export interface VerifyOpts {
  file: string;
  passphrase: string;
  /** a connection (with CREATEDB) to a PostgreSQL server on which a scratch database may be created and dropped — pg backups only */
  scratchUrl?: string;
}

/** The "restore test": restores into a throw-away database and a throw-away directory, checks, and removes both. */
export async function verifyBackup(o: VerifyOpts): Promise<{ manifest: BackupManifest; check: RestoreCheck }> {
  const b = await openBackup(o.file, o.passphrase);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ams-vf-'));
  try {
    const files = await unpackDir(b.filesPart, path.join(dir, 'files'));
    if (b.manifest.driver === 'pglite') {
      const { PGlite } = await import('@electric-sql/pglite');
      const bytes = await fsp.readFile(b.databasePart);
      const lite = await PGlite.create({ loadDataDir: new Blob([new Uint8Array(bytes)]) });
      try {
        const q: Pick<Queryable, 'query'> = {
          query: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
            const r = await lite.query<T>(sql, params);
            return { rows: r.rows, rowCount: r.rows.length };
          },
        };
        return { manifest: b.manifest, check: await inspect(q, b.manifest, files) };
      } finally {
        await lite.close();
      }
    }
    if (!o.scratchUrl) throw new BackupError('NO_SCRATCH', 'اختبار الاسترجاع لنسخة PostgreSQL يحتاج --scratch-url (اتصال بخادم يسمح بإنشاء قاعدة مؤقتة).');
    const name = `ams_verify_${randomBytes(5).toString('hex')}`;
    await withAdmin(o.scratchUrl, (c) => c.query(`CREATE DATABASE ${ident(name)}`));
    const url = withDatabase(o.scratchUrl, name);
    try {
      await run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', `--dbname=${name}`, b.databasePart], pgEnv(url));
      const db = createPgDb(url, { max: 2 });
      try {
        return { manifest: b.manifest, check: await inspect(db, b.manifest, files) };
      } finally {
        await db.close();
      }
    } finally {
      await withAdmin(o.scratchUrl, (c) => c.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`));
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
    await b.cleanup();
  }
}

export interface RestoreOpts {
  file: string;
  passphrase: string;
  /** PostgreSQL target (pg backups). Must be an EMPTY database unless `force` */
  targetUrl?: string;
  /** PGlite target directory (pglite backups) */
  targetDir?: string;
  /** where the attachment files are restored (must be empty or missing unless `force`) */
  filesDir: string;
  force?: boolean;
  /** refuse to restore into the database the application is currently using unless this is true */
  liveUrl?: string;
  allowLive?: boolean;
}

export async function restoreBackup(o: RestoreOpts): Promise<{ manifest: BackupManifest; check: RestoreCheck }> {
  const b = await openBackup(o.file, o.passphrase);
  try {
    const filesDir = path.resolve(o.filesDir);
    const existing = await fsp.readdir(filesDir).catch(() => [] as string[]);
    if (existing.length && !o.force) throw new BackupError('TARGET_NOT_EMPTY', `مجلد الملفات الهدف غير فارغ (${filesDir}). استخدم مجلداً جديداً أو --force.`);
    let db: Db;
    if (b.manifest.driver === 'pg') {
      if (!o.targetUrl) throw new BackupError('NO_TARGET', 'حدّد --target-url لقاعدة PostgreSQL الهدف.');
      const same = o.liveUrl && new URL(o.liveUrl).host === new URL(o.targetUrl).host && new URL(o.liveUrl).pathname === new URL(o.targetUrl).pathname;
      if (same && !o.allowLive) throw new BackupError('TARGET_IS_LIVE', 'الهدف هو القاعدة الحيّة للتطبيق. أوقف التطبيق واستخدم --allow-live إن كنت تقصد استبدالها فعلاً.');
      const probe = createPgDb(o.targetUrl, { max: 1 });
      const tables = Number((await probe.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'")).rows[0].n);
      await probe.close();
      if (tables > 0 && !o.force) throw new BackupError('TARGET_NOT_EMPTY', `القاعدة الهدف ليست فارغة (${tables} جدولاً). استخدم قاعدة جديدة أو --force (يحذف ما فيها).`);
      const args = ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', `--dbname=${decodeURIComponent(new URL(o.targetUrl).pathname.slice(1))}`];
      if (tables > 0) args.push('--clean', '--if-exists');
      await run('pg_restore', [...args, b.databasePart], pgEnv(o.targetUrl));
      db = createPgDb(o.targetUrl, { max: 2 });
    } else {
      if (!o.targetDir) throw new BackupError('NO_TARGET', 'حدّد --target-dir لمجلد قاعدة PGlite الهدف.');
      const dir = path.resolve(o.targetDir);
      if ((await fsp.readdir(dir).catch(() => [] as string[])).length && !o.force) throw new BackupError('TARGET_NOT_EMPTY', `مجلد القاعدة الهدف غير فارغ (${dir}).`);
      const { PGlite } = await import('@electric-sql/pglite');
      const bytes = await fsp.readFile(b.databasePart);
      await fsp.mkdir(path.dirname(dir), { recursive: true });
      const lite = await PGlite.create(dir, { loadDataDir: new Blob([new Uint8Array(bytes)]) });
      await lite.close();
      db = await createPgliteDb(dir);
    }
    try {
      const files = await unpackDir(b.filesPart, filesDir);
      return { manifest: b.manifest, check: await inspect(db, b.manifest, files) };
    } finally {
      await db.close();
    }
  } finally {
    await b.cleanup();
  }
}

// ───────────────────────────── status (shown to administrators) ─────────────────────────────
export interface BackupStatus {
  at: string;
  ok: boolean;
  file?: string;
  bytes?: number;
  verified?: boolean | null;
  /** true: a copy was stored outside the server and read back; null: no outside storage is configured */
  offsite?: boolean | null;
  error?: string;
}

export async function recordBackupStatus(db: Db, s: BackupStatus) {
  await db.query(`INSERT INTO settings(key, value) VALUES ('_backup.last', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(s)]);
}

export async function readBackupStatus(db: Db): Promise<BackupStatus | null> {
  const r = (await db.query<{ value: BackupStatus }>("SELECT value FROM settings WHERE key = '_backup.last'")).rows[0];
  return r ? r.value : null;
}

