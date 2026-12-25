import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';
import { normalizeCode } from '@/lib/tracking-code';
import { config, subKey } from './env';

export const sha256Hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const hmacHex = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** URL-safe random token (default 32 bytes = 256 bits). */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

// ───────── Crockford base32 (no I L O U) — used for human-friendly tracking codes ─────────
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function crockford32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

export { normalizeCode };

// ───────── password hashing (scrypt, memory-hard, no native deps) ─────────
const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );

/**
 * What people mean when a password is pasted from a chat or typed on an Arabic keyboard: without the spaces around it and the
 * invisible direction marks that come along with a copy, and with Latin digits.
 */
export function tidyPassword(password: string): string {
  return password
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

export async function hashPassword(raw: string): Promise<string> {
  const password = tidyPassword(raw);
  const N = config.isTest ? 2 ** 12 : 2 ** 15;
  const r = 8;
  const p = 1;
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 32, { N, r, p, maxmem: 128 * N * r * 2 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** As typed first (passwords stored before tidying), then tidied. */
export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (await matches(password, stored)) return true;
  const tidy = tidyPassword(password);
  return tidy !== password && matches(tidy, stored);
}

async function matches(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) return false;
  const [scheme, nS, rS, pS, saltB64, keyB64] = stored.split('$');
  if (scheme !== 'scrypt') return false;
  const N = Number(nS);
  const r = Number(rS);
  const p = Number(pS);
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password, salt, expected.length, { N, r, p, maxmem: 128 * N * r * 2 });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// ───────── AES-256-GCM for secrets at rest (TOTP seeds) ─────────
export function encryptSecret(plain: string, purpose = 'secrets'): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subKey(purpose), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
}

export function decryptSecret(blob: string, purpose = 'secrets'): string {
  const [v, iv, tag, ct] = blob.split('.');
  if (v !== 'v1') throw new Error('Unsupported secret format');
  const decipher = createDecipheriv('aes-256-gcm', subKey(purpose), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
}

// ───────── tracking token (HMAC-derived, 128-bit) ─────────
/**
 * Public tracking code: HMAC-SHA256(orderId, version) truncated to 128 bits, Crockford-base32 (26 chars).
 * Only SHA-256(token) is stored for lookup; the token can be re-derived by authorised staff, and rotating
 * `version` invalidates old links.
 */
export function deriveTrackingToken(orderId: string, version: number): string {
  const mac = createHmac('sha256', subKey('tracking-token')).update(`${orderId}:${version}`).digest();
  return crockford32(mac.subarray(0, 16));
}
export const trackingTokenHash = (token: string) => sha256Hex(normalizeCode(token));
/** Customer feedback link token (re-derivable, only its hash is stored). */
export function deriveFeedbackToken(orderId: string): string {
  return crockford32(createHmac('sha256', subKey('feedback-token')).update(orderId).digest().subarray(0, 16));
}
export const formatTrackingToken = (t: string) => t.match(/.{1,5}/g)!.join('-');

/** Short numeric OTP (6 digits) */
export function randomOtp(): string {
  const n = randomBytes(4).readUInt32BE(0) % 1_000_000;
  return n.toString().padStart(6, '0');
}
export const otpHash = (phone: string, code: string) => hmacHex(subKey('otp'), `${phone}:${code}`);

/** HMAC signature for short-lived signed download URLs */
export const signValue = (value: string) => hmacHex(subKey('signed-urls'), value);
