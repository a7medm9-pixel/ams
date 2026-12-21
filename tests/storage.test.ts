import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAttachment, saveAttachment } from '@/server/files';
import { diskStore, fileStore, objectStore, objectStoreConfigFromEnv, storageStatus } from '@/server/storage';
import { world, type World } from './helpers';

/**
 * Uploaded files go to object storage (Cloudflare R2 / S3) when it is configured, so they survive restarts and redeploys.
 * A small in-process stand-in for S3 checks what the app sends: signed requests, the right paths, and nothing public.
 */
const objects = new Map<string, { body: Buffer; type: string }>();
const seen: { method: string; url: string; auth: string; sha: string }[] = [];
let server: http.Server;
let endpoint = '';
let w: World;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 9)]);
const saved = { ...process.env };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const auth = String(req.headers.authorization ?? '');
      seen.push({ method: req.method!, url: req.url!, auth, sha: String(req.headers['x-amz-content-sha256'] ?? '') });
      if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=TESTKEY/')) {
        res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
        return;
      }
      const u = new URL(req.url!, 'http://x');
      if (!u.pathname.startsWith('/ams-files')) {
        res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>');
        return;
      }
      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        res.writeHead(200, { 'content-type': 'application/xml' }).end('<ListBucketResult></ListBucketResult>');
        return;
      }
      const key = decodeURIComponent(u.pathname.slice('/ams-files/'.length));
      if (req.method === 'PUT') {
        objects.set(key, { body: Buffer.concat(chunks), type: String(req.headers['content-type']) });
        res.writeHead(200).end();
      } else if (req.method === 'GET') {
        const o = objects.get(key);
        if (!o) res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
        else res.writeHead(200, { 'content-type': o.type }).end(o.body);
      } else if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204).end();
      } else res.writeHead(405).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  w = await world();
}, 120_000);

afterAll(async () => {
  process.env = saved;
  await new Promise((r) => server.close(r));
});

const useObjectStorage = (over: Record<string, string | undefined> = {}) => {
  Object.assign(process.env, { S3_ENDPOINT: `${endpoint}/ams-files`, S3_ACCESS_KEY_ID: 'TESTKEY', S3_SECRET_ACCESS_KEY: 'test-secret-value', S3_BUCKET: '' }, over);
};
const useDisk = () => {
  delete process.env.S3_ENDPOINT;
  delete process.env.S3_ACCESS_KEY_ID;
  delete process.env.S3_SECRET_ACCESS_KEY;
};

describe('file storage', () => {
  it('reads the settings: the bucket may be part of the endpoint Cloudflare shows', () => {
    expect(objectStoreConfigFromEnv({ S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com/as-group', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })).toMatchObject({
      endpoint: 'https://abc123.r2.cloudflarestorage.com', bucket: 'as-group', region: 'auto',
    });
    expect(objectStoreConfigFromEnv({ S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com', S3_BUCKET: 'b2', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })?.bucket).toBe('b2');
    expect(objectStoreConfigFromEnv({ S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com' })).toBeNull(); // no keys → local disk
    expect(() => objectStoreConfigFromEnv({ S3_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' })).toThrow(/S3_BUCKET/);
  });

  it('stores uploads in the bucket with signed requests, and serves them back through the app', async () => {
    useObjectStorage();
    expect(fileStore().mode).toBe('object');
    const up = await saveAttachment(w.warehouse, { name: 'item.png', data: PNG, kind: 'item_image' });
    const key = (await w.db.query<{ storage_key: string }>('SELECT storage_key FROM attachments WHERE id = $1', [up.id])).rows[0].storage_key;
    expect(objects.get(key)?.body.equals(PNG)).toBe(true);
    expect(objects.get(key)?.type).toBe('image/png');
    const put = seen.find((s) => s.method === 'PUT')!;
    expect(put.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=TESTKEY\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/);
    expect(put.sha).toMatch(/^[0-9a-f]{64}$/); // the body is signed too
    expect(JSON.stringify(seen)).not.toContain('test-secret-value');
    const back = await readAttachment(w.warehouse, up.id);
    expect(back.data.equals(PNG)).toBe(true);
    expect(await storageStatus()).toMatchObject({ mode: 'object', bucket: 'ams-files', ok: true });
  });

  it('keeps reading files saved on the disk before object storage was switched on', async () => {
    useDisk();
    const old = await saveAttachment(w.warehouse, { name: 'old.png', data: PNG });
    useObjectStorage();
    expect((await readAttachment(w.warehouse, old.id)).data.equals(PNG)).toBe(true);
  });

  it('reports wrong keys instead of pretending to work', async () => {
    useObjectStorage({ S3_ACCESS_KEY_ID: 'WRONG' });
    const st = await storageStatus();
    expect(st).toMatchObject({ mode: 'object', ok: false });
    expect(st.error).toContain('403');
    await expect(saveAttachment(w.warehouse, { name: 'x.png', data: PNG })).rejects.toThrow(/403/);
    useDisk();
    expect(await storageStatus()).toMatchObject({ mode: 'disk', ok: true });
  });

  it('never accepts a key that could leave the storage folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-st-'));
    const d = diskStore(dir);
    await expect(d.put('../evil.png', PNG, 'image/png')).rejects.toThrow(/invalid/);
    await expect(objectStore({ endpoint, bucket: 'ams-files', accessKeyId: 'TESTKEY', secretAccessKey: 's' }).get('a/../../b')).rejects.toThrow(/invalid/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
