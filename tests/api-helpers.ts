import { handle } from '@/server/api/dispatch';
import { totp } from '@/server/auth/totp';
import type { Db } from '@/server/db';
import { PASSWORD, type World } from './helpers';

export interface ApiResult<T = any> {
  status: number;
  /** parsed JSON body (null for binary downloads) */
  json: { ok: boolean; data?: T; error?: { code: string; message: string; details?: any; requestId: string } } & Record<string, any>;
  data: T;
  headers: Headers;
  buffer: Buffer;
  setCookies: string[];
}

const ORIGIN = 'http://localhost:3000';
// tests pick the client address through X-Forwarded-For, exactly like a deployment behind its own reverse proxy
process.env.TRUST_PROXY = '1';

/** A tiny browser: keeps cookies between calls, sends same-origin headers like a real page does. */
export class Client {
  jar = new Map<string, string>();
  /** set once this browser has enrolled an authenticator (roles that require 2FA, e.g. admin by default) */
  totpSecret: string | null = null;
  constructor(public db: Db, public ip = '10.0.0.1') {}

  cookieHeader() {
    return [...this.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
  }

  async call<T = any>(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; raw?: BodyInit; contentType?: string | null; query?: Record<string, string | number | boolean | undefined> } = {}): Promise<ApiResult<T>> {
    const qs = opts.query ? '?' + new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : '';
    const headers: Record<string, string> = { 'sec-fetch-site': 'same-origin', origin: ORIGIN, 'user-agent': 'vitest', 'x-forwarded-for': this.ip, ...(opts.headers ?? {}) };
    const ck = this.cookieHeader();
    if (ck) headers.cookie = ck;
    let body: BodyInit | undefined;
    if (opts.raw !== undefined) body = opts.raw;
    else if (opts.body !== undefined) body = JSON.stringify(opts.body);
    if (body !== undefined && opts.contentType !== null) headers['content-type'] = opts.contentType ?? 'application/json';
    const res = await handle(new Request(`${ORIGIN}/api/v1${path}${qs}`, { method, headers, body }), { db: this.db });
    const buffer = Buffer.from(await res.arrayBuffer());
    const setCookies = res.headers.getSetCookie();
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = decodeURIComponent(pair.slice(i + 1));
      if (/Max-Age=0/i.test(sc) || value === '') this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const ct = res.headers.get('content-type') ?? '';
    const json = ct.includes('application/json') ? JSON.parse(buffer.toString('utf8')) : null;
    return { status: res.status, json, data: json?.data, headers: res.headers, buffer, setCookies };
  }

  get = <T = any>(path: string, query?: Record<string, string | number | boolean | undefined>) => this.call<T>('GET', path, { query });
  post = <T = any>(path: string, body?: unknown, headers?: Record<string, string>) => this.call<T>('POST', path, { body: body ?? {}, headers });
  put = <T = any>(path: string, body?: unknown) => this.call<T>('PUT', path, { body: body ?? {} });
  patch = <T = any>(path: string, body?: unknown) => this.call<T>('PATCH', path, { body: body ?? {} });
  del = <T = any>(path: string, body?: unknown) => this.call<T>('DELETE', path, { body: body ?? {} });

  /** multipart upload like a browser <input type=file> would send it */
  upload<T = any>(path: string, file: { name: string; data: Buffer | Uint8Array; type?: string } | null, query?: Record<string, string | number | boolean | undefined>, field = 'file') {
    const form = new FormData();
    if (file) form.set(field, new File([file.data as BlobPart], file.name, { type: file.type ?? 'application/octet-stream' }));
    return this.call<T>('POST', path, { raw: form, contentType: null, query });
  }

  async login(username: string, password = PASSWORD) {
    return this.post('/auth/login', { username, password });
  }
}

/** One logged-in browser per seeded role (the cast of the `world()` fixture). */
export async function clients(w: World, names: string[] = ['admin', 'sales', 'sales2', 'purchasing', 'warehouse', 'logistics', 'courier', 'courier2', 'accountant']) {
  const out: Record<string, Client> = {};
  let n = 0;
  for (const name of names) {
    const c = new Client(w.db, `10.0.1.${++n}`);
    const r = await c.login(name);
    if (r.status !== 200) throw new Error(`login ${name} failed: ${JSON.stringify(r.json)}`);
    // roles that require 2FA (admin by default) go through the real enrolment flow, exactly as a person would
    if (r.data.next === 'enroll_mfa') {
      const b = await c.post('/auth/2fa/begin');
      c.totpSecret = b.data.secret;
      const ok = await c.post('/auth/2fa/confirm', { code: totp(b.data.secret) });
      if (ok.status !== 200) throw new Error(`2FA enrolment of ${name} failed: ${JSON.stringify(ok.json)}`);
    } else if (r.data.next !== 'app') throw new Error(`login ${name}: unexpected next step ${r.data.next}`);
    out[name] = c;
  }
  return out;
}

export const anon = (w: World) => new Client(w.db, '10.9.9.9');

/** Asserts a successful call and returns its data; on failure the error body is part of the assertion message. */
export function ok<T = any>(r: ApiResult<T>, status = 200): T {
  if (r.status !== status) {
    const body = r.json ? JSON.stringify(r.json.error ?? r.json).slice(0, 600) : `${r.buffer.length} bytes`;
    throw new Error(`expected HTTP ${status} but got ${r.status}: ${body}`);
  }
  return r.data;
}
