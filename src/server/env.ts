import { hkdfSync } from 'node:crypto';

const isTest = process.env.NODE_ENV === 'test' || !!process.env.VITEST;
const isProd = process.env.NODE_ENV === 'production';

let warned = false;

/** Master secret. Required (>= 32 chars) in production; a clearly-insecure dev fallback is used elsewhere. */
export function appSecret(): string {
  const s = process.env.APP_SECRET;
  if (s && s.length >= 32) return s;
  if (isProd) throw new Error('APP_SECRET must be set to at least 32 characters in production');
  if (!warned && !isTest) {
    warned = true;
    console.warn('[ams] APP_SECRET is not set — using an INSECURE development secret. Never do this in production.');
  }
  return 'dev-insecure-secret-do-not-use-in-production-0123456789abcdef';
}

const keyCache = new Map<string, Buffer>();
/** Purpose-bound sub-key (HKDF-SHA256) so one leaked derived key never exposes the others. */
export function subKey(purpose: string, length = 32): Buffer {
  const id = `${purpose}:${length}:${appSecret().length}`;
  let k = keyCache.get(id);
  if (!k) {
    k = Buffer.from(hkdfSync('sha256', appSecret(), 'ams-v1', purpose, length));
    keyCache.set(id, k);
  }
  return k;
}

export const config = {
  isProd,
  isTest,
  get appUrl() {
    return (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  },
  get trustProxy() {
    return process.env.TRUST_PROXY === '1';
  },
  /** the header with the visitor's real address, when the host has one. Render (which sets RENDER=true) sits behind Cloudflare. */
  get clientIpHeader() {
    return process.env.CLIENT_IP_HEADER ?? (process.env.RENDER ? 'cf-connecting-ip' : '');
  },
  get storageDir() {
    return process.env.STORAGE_DIR ?? '.data/files';
  },
  get maxUploadBytes() {
    return Number(process.env.MAX_UPLOAD_MB ?? 10) * 1024 * 1024;
  },
  get cronSecret() {
    return process.env.CRON_SECRET ?? '';
  },
  get databaseUrl() {
    return process.env.DATABASE_URL ?? '';
  },
  get pgliteDir() {
    return process.env.PGLITE_DIR ?? '.data/pglite';
  },
};
