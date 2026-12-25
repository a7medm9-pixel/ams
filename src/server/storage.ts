import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AwsClient } from 'aws4fetch';
import { config } from './env';

/**
 * Where uploaded files (receipts, package and item photos …) are kept.
 *
 * - **object storage** (Cloudflare R2 or any S3-compatible service) when S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY
 *   are set: files survive restarts and redeploys. The bucket stays private; files are still served only through the app
 *   (access check or short-lived signed link), never by a public bucket URL.
 * - **local disk** (STORAGE_DIR) otherwise — fine for development and a server with a persistent disk.
 *
 * Reading falls back to the local disk, so files stored before object storage was switched on keep working while they exist.
 */
export interface FileStore {
  readonly mode: 'disk' | 'object';
  put(key: string, data: Buffer, mime: string): Promise<void>;
  /** null when the file does not exist */
  get(key: string): Promise<Buffer | null>;
  del(key: string): Promise<void>;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,200}$/;
function checkKey(key: string) {
  if (!KEY_RE.test(key) || key.includes('..')) throw new Error('invalid storage key');
}

export function diskStore(dir = config.storageDir): FileStore {
  const root = path.resolve(dir);
  const full = (key: string) => {
    checkKey(key);
    const f = path.join(root, key);
    if (!f.startsWith(root + path.sep)) throw new Error('invalid storage key');
    return f;
  };
  return {
    mode: 'disk',
    async put(key, data) {
      const f = full(key);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, data, { flag: 'wx', mode: 0o600 });
    },
    async get(key) {
      try {
        return await fs.readFile(full(key));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
    async del(key) {
      await fs.rm(full(key), { force: true });
    },
  };
}

export interface ObjectStoreConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  /** for tests: a stand-in for fetch */
  fetch?: typeof fetch;
}

/**
 * Reads the object-storage settings from the environment. S3_ENDPOINT may be the account endpoint
 * (https://<account>.r2.cloudflarestorage.com) or the bucket URL Cloudflare shows (…/<bucket>), then S3_BUCKET can be left out.
 */
export function objectStoreConfigFromEnv(env: Record<string, string | undefined> = process.env): ObjectStoreConfig | null {
  const raw = env.S3_ENDPOINT?.trim();
  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  if (!raw || !accessKeyId || !secretAccessKey) return null;
  const u = new URL(raw);
  const fromPath = u.pathname.split('/').filter(Boolean)[0];
  const bucket = env.S3_BUCKET?.trim() || fromPath;
  if (!bucket) throw new Error('S3_BUCKET is not set (and S3_ENDPOINT does not name a bucket)');
  return { endpoint: `${u.protocol}//${u.host}`, bucket, accessKeyId, secretAccessKey, region: env.S3_REGION?.trim() || 'auto' };
}

export interface StoredObject {
  key: string;
  size: number;
}
export interface ObjectStore extends FileStore {
  get(key: string, timeoutMs?: number): Promise<Buffer | null>;
  /** proves the keys and the bucket work (lists at most one object) */
  check(): Promise<void>;
  /** every object whose key starts with `prefix`, in key order */
  list(prefix: string): Promise<StoredObject[]>;
}

const xmlText = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e]!);
const xmlTag = (xml: string, tag: string) => {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? xmlText(m[1]) : null;
};

export function objectStore(c: ObjectStoreConfig): ObjectStore {
  const aws = new AwsClient({ accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, service: 's3', region: c.region ?? 'auto', retries: 3 });
  const doFetch = c.fetch ?? fetch;
  const base = `${c.endpoint.replace(/\/$/, '')}/${encodeURIComponent(c.bucket)}`;
  const url = (key: string) => {
    checkKey(key);
    return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  };
  const send = async (u: string, init: RequestInit, timeoutMs = 30_000) => {
    const req = await aws.sign(u, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return doFetch(req);
  };
  const fail = async (what: string, res: Response) => {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
    return new Error(`object storage ${what} failed: HTTP ${res.status}${code ? ` ${code}` : ''}`);
  };
  return {
    mode: 'object',
    async put(key, data, mime) {
      const res = await send(url(key), { method: 'PUT', body: new Uint8Array(data), headers: { 'content-type': mime, 'content-length': String(data.length), 'x-amz-content-sha256': createHash('sha256').update(data).digest('hex') } }, 30_000 + Math.ceil(data.length / 500)); // large files: allow for 500 KB/s
      if (!res.ok) throw await fail('upload', res);
      await res.arrayBuffer().catch(() => undefined);
    },
    async get(key, timeoutMs) {
      const res = await send(url(key), { method: 'GET' }, timeoutMs);
      if (res.status === 404) {
        await res.arrayBuffer().catch(() => undefined);
        return null;
      }
      if (!res.ok) throw await fail('read', res);
      return Buffer.from(await res.arrayBuffer());
    },
    async del(key) {
      const res = await send(url(key), { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw await fail('delete', res);
      await res.arrayBuffer().catch(() => undefined);
    },
    async check() {
      const res = await send(`${base}?list-type=2&max-keys=1`, { method: 'GET' });
      if (!res.ok) throw await fail('check', res);
      await res.arrayBuffer().catch(() => undefined);
    },
    async list(prefix) {
      const out: StoredObject[] = [];
      let token: string | null = null;
      do {
        const q: string = `list-type=2&prefix=${encodeURIComponent(prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
        const res = await send(`${base}?${q}`, { method: 'GET' });
        if (!res.ok) throw await fail('list', res);
        const xml = await res.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = xmlTag(m[1], 'Key');
          if (key) out.push({ key, size: Number(xmlTag(m[1], 'Size') ?? 0) });
        }
        token = xmlTag(xml, 'IsTruncated') === 'true' ? xmlTag(xml, 'NextContinuationToken') : null;
      } while (token);
      return out;
    },
  };
}

/** object storage first, then the local disk for files kept there before */
function withDiskFallback(primary: FileStore, disk: FileStore): FileStore {
  return {
    mode: primary.mode,
    put: (k, d, m) => primary.put(k, d, m),
    async get(k) {
      return (await primary.get(k)) ?? (await disk.get(k).catch(() => null));
    },
    async del(k) {
      await primary.del(k);
      await disk.del(k).catch(() => undefined);
    },
  };
}

let cached: { sig: string; store: FileStore; object: ReturnType<typeof objectStore> | null } | null = null;
function current() {
  const oc = objectStoreConfigFromEnv();
  const sig = JSON.stringify([oc?.endpoint, oc?.bucket, oc?.accessKeyId, oc?.secretAccessKey?.length, config.storageDir]);
  if (!cached || cached.sig !== sig) {
    const object = oc ? objectStore(oc) : null;
    cached = { sig, object, store: object ? withDiskFallback(object, diskStore()) : diskStore() };
  }
  return cached;
}

export const fileStore = (): FileStore => current().store;

export interface StorageStatus {
  mode: 'disk' | 'object';
  bucket: string | null;
  host: string | null;
  ok: boolean;
  error: string | null;
}

/** for the system status page: which storage is used, and whether object storage answers with these keys */
export async function storageStatus(): Promise<StorageStatus> {
  let oc: ObjectStoreConfig | null;
  try {
    oc = objectStoreConfigFromEnv();
  } catch (e) {
    return { mode: 'object', bucket: null, host: null, ok: false, error: (e as Error).message };
  }
  if (!oc) return { mode: 'disk', bucket: null, host: null, ok: true, error: null };
  try {
    await current().object!.check();
    return { mode: 'object', bucket: oc.bucket, host: new URL(oc.endpoint).host, ok: true, error: null };
  } catch (e) {
    return { mode: 'object', bucket: oc.bucket, host: new URL(oc.endpoint).host, ok: false, error: (e as Error).message };
  }
}
