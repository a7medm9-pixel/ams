import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { objectStore, objectStoreConfigFromEnv, type ObjectStoreConfig, type StoredObject } from '../storage';
import { BACKUP_EXT, BACKUP_PREFIX, BackupError } from './backup';

/**
 * The copy of each backup OUTSIDE the server (Cloudflare R2 or any S3-compatible service).
 *
 * A backup kept only on the server is lost together with it — and on hosts without a persistent disk (Render) it disappears with the
 * next restart. Backups are encrypted BEFORE they leave the server; the storage provider never sees readable data.
 *
 * Settings: BACKUP_S3_ENDPOINT / BACKUP_S3_BUCKET / BACKUP_S3_ACCESS_KEY_ID / BACKUP_S3_SECRET_ACCESS_KEY for a separate bucket;
 * otherwise the bucket of the uploaded files (S3_*) is used, under `backups/`.
 */
const FOLDER = 'backups/';
/** the file is held in memory while it is sent; refuse sizes that would endanger a small server instead of crashing it */
const MAX_BYTES = 200 * 1024 * 1024;
const NAME_RE = new RegExp(`^${BACKUP_PREFIX}(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})Z\\${BACKUP_EXT}$`);

export function offsiteConfigFromEnv(env: Record<string, string | undefined> = process.env): ObjectStoreConfig | null {
  const own = { S3_ENDPOINT: env.BACKUP_S3_ENDPOINT, S3_BUCKET: env.BACKUP_S3_BUCKET, S3_ACCESS_KEY_ID: env.BACKUP_S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY: env.BACKUP_S3_SECRET_ACCESS_KEY, S3_REGION: env.BACKUP_S3_REGION };
  if (Object.values(own).some((v) => v?.trim())) {
    const c = objectStoreConfigFromEnv(own);
    // half-filled settings must not silently send the backups somewhere else
    if (!c) throw new BackupError('OFFSITE_CONFIG', 'إعدادات BACKUP_S3_* ناقصة: يلزم BACKUP_S3_ENDPOINT وBACKUP_S3_ACCESS_KEY_ID وBACKUP_S3_SECRET_ACCESS_KEY.');
    return c;
  }
  return objectStoreConfigFromEnv(env);
}

/** when the backup was made, from its name (object stores only know the upload time) */
export function backupTime(name: string): number | null {
  const m = NAME_RE.exec(name);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

export async function listOffsite(c: ObjectStoreConfig): Promise<(StoredObject & { name: string; at: number })[]> {
  return (await objectStore(c).list(FOLDER))
    .map((o) => ({ ...o, name: o.key.slice(FOLDER.length), at: backupTime(o.key.slice(FOLDER.length)) }))
    .filter((o): o is StoredObject & { name: string; at: number } => o.at !== null)
    .sort((a, b) => a.at - b.at);
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Uploads one encrypted backup, then reads it back and compares it byte for byte: only then does it count as stored. */
export async function uploadOffsite(c: ObjectStoreConfig, file: string): Promise<{ key: string; bytes: number }> {
  const name = path.basename(file);
  if (backupTime(name) === null) throw new BackupError('NOT_A_BACKUP', `اسم الملف ليس اسم نسخة احتياطية: ${name}`);
  const { size } = await fsp.stat(file);
  if (size > MAX_BYTES) throw new BackupError('TOO_LARGE', `حجم النسخة (${Math.round(size / 1024 / 1024)} MB) أكبر من الحد المسموح للرفع (${MAX_BYTES / 1024 / 1024} MB).`);
  const store = objectStore(c);
  const key = FOLDER + name;
  const data = await fsp.readFile(file);
  const sum = sha256(data);
  await store.put(key, data, 'application/octet-stream');
  const back = await store.get(key, 30_000 + Math.ceil(size / 500));
  if (!back || back.length !== size || sha256(back) !== sum) throw new BackupError('OFFSITE_MISMATCH', 'النسخة المرفوعة خارج الخادم لا تطابق الأصل.');
  return { key, bytes: size };
}

/** keeps `keepDays` of history, but never deletes the newest backup; other files in the bucket are never touched */
export async function pruneOffsite(c: ObjectStoreConfig, keepDays: number, now = new Date()): Promise<string[]> {
  const cutoff = now.getTime() - keepDays * 86_400_000;
  const store = objectStore(c);
  const removed: string[] = [];
  for (const o of (await listOffsite(c)).slice(0, -1)) {
    if (o.at >= cutoff) continue;
    await store.del(o.key);
    removed.push(o.name);
  }
  return removed;
}

/** Downloads a backup (`latest` or its file name) into `dir` and returns the path. It is checked when it is opened (key, tag, hashes). */
export async function downloadOffsite(c: ObjectStoreConfig, which: string, dir: string): Promise<string> {
  const all = await listOffsite(c);
  const o = which === 'latest' ? all.at(-1) : all.find((x) => x.name === which);
  if (!o) throw new BackupError('NOT_FOUND', which === 'latest' ? 'لا توجد أي نسخة احتياطية خارج الخادم.' : `النسخة غير موجودة خارج الخادم: ${which}`);
  const data = await objectStore(c).get(o.key, 30_000 + Math.ceil(o.size / 500));
  if (!data) throw new BackupError('NOT_FOUND', `النسخة غير موجودة خارج الخادم: ${o.name}`);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, o.name);
  await fsp.writeFile(file, data, { mode: 0o600 });
  return file;
}
