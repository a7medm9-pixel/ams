import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { authenticate, type AuthResult } from '../auth/service';
import { clearCookieHeader, customerCookieName, parseCookies, sessionCookieName } from '../auth/cookies';
import { makeCtx } from '../ctx';
import { getDb, type Db } from '../db';
import { config } from '../env';
import { AppError, mapDbError } from '../errors';
import { customerSession, type CustomerSession } from '../portal';
import { clientIp, enforce } from '../ratelimit';
import { Binary, Reply, type AnyRoute, type Method } from './core';
import { ROUTES } from './routes';

// Validation messages in Arabic (the UI shows them as-is).
z.config(z.locales.ar());

export const API_PREFIX = '/api/v1';
const MAX_JSON_BYTES = 1_000_000;
const MUTATING = new Set<Method | string>(['POST', 'PUT', 'PATCH', 'DELETE']);
const OPEN_BODY = new Set<Method | string>(['POST', 'PUT', 'PATCH', 'DELETE']);

interface Compiled {
  route: AnyRoute;
  re: RegExp;
  keys: string[];
  /** more static segments = more specific (so /customers/duplicates beats /customers/:id) */
  weight: number;
}

function compile(r: AnyRoute): Compiled {
  const keys: string[] = [];
  const parts = r.path.split('/').filter(Boolean);
  const src = parts
    .map((p) => {
      if (p.startsWith(':')) {
        keys.push(p.slice(1));
        return '([^/]+)';
      }
      return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { route: r, re: new RegExp(`^/${src}/?$`), keys, weight: parts.filter((p) => !p.startsWith(':')).length };
}

let table: Compiled[] | null = null;
const routes = (): Compiled[] => (table ??= ROUTES.map(compile).sort((a, b) => b.weight - a.weight));

/** Checked once at start-up by the test-suite: no two routes may share a method + path. */
export function duplicateRoutes(): string[] {
  const seen = new Set<string>();
  const dup: string[] = [];
  for (const r of ROUTES) {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) dup.push(k);
    seen.add(k);
  }
  return dup;
}

// ───────────────────────────────────── responses ─────────────────────────────────────
interface Out {
  status: number;
  requestId: string;
  headers?: Record<string, string>;
  cookies?: string[];
}

function baseHeaders(o: Out): Headers {
  const h = new Headers({
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-request-id': o.requestId,
    'referrer-policy': 'no-referrer',
  });
  for (const [k, v] of Object.entries(o.headers ?? {})) h.set(k, v);
  for (const c of o.cookies ?? []) h.append('set-cookie', c);
  return h;
}

function jsonResponse(payload: unknown, o: Out): Response {
  const h = baseHeaders(o);
  h.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(payload), { status: o.status, headers: h });
}

const asciiName = (n: string) => n.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');

function binaryResponse(b: Binary, o: Out): Response {
  const h = baseHeaders(o);
  h.set('content-type', b.contentType);
  h.set('content-disposition', `${b.disposition}; filename="${asciiName(b.filename)}"; filename*=UTF-8''${encodeURIComponent(b.filename)}`);
  h.set('content-length', String(b.buffer.length));
  for (const [k, v] of Object.entries(b.headers)) h.set(k, v);
  return new Response(b.buffer as unknown as BodyInit, { status: o.status, headers: h });
}

function errorResponse(e: unknown, requestId: string, cookies: string[] = []): Response {
  let err: AppError | null = null;
  if (e instanceof AppError) err = e;
  else if (e instanceof z.ZodError) {
    const issues = e.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code }));
    const first = issues[0];
    err = new AppError('VALIDATION_ERROR', first ? `بيانات غير صالحة${first.path ? ` (${first.path})` : ''}: ${first.message}` : 'بيانات غير صالحة', 400, issues);
  } else err = mapDbError(e);

  if (!err) {
    // Unknown failure: log the cause server-side with the request id, tell the user only the id.
    console.error(`[ams] unhandled error (request ${requestId})`, e);
    err = new AppError('INTERNAL', `حدث خطأ غير متوقع. رقم المرجع: ${requestId.slice(0, 8)}`, 500);
  }
  const headers: Record<string, string> = {};
  if (err.status === 429) {
    const ra = (err.details as { retryAfterSec?: number } | undefined)?.retryAfterSec;
    if (ra) headers['retry-after'] = String(ra);
  }
  return jsonResponse({ ok: false, error: { code: err.code, message: err.message, details: err.details ?? null, requestId } }, { status: err.status, requestId, headers, cookies });
}

// ───────────────────────────────────── request parsing ─────────────────────────────────────
/** Cross-site request forgery: cookies are SameSite=Lax and mutations are JSON-only, and on top of that we verify the origin. */
export function sameOrigin(req: Request): boolean {
  const sfs = req.headers.get('sec-fetch-site');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  const origin = req.headers.get('origin');
  if (!origin) return true; // non-browser client (curl, server-to-server): browsers always send Origin on cross-origin writes
  if (origin === 'null') return false;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.origin === new URL(config.appUrl).origin) return true;
  // behind a reverse proxy the public host may differ from APP_URL: accept the request's own host (the attacker cannot forge Host)
  const host = (config.trustProxy ? req.headers.get('x-forwarded-host') : null) ?? req.headers.get('host') ?? new URL(req.url).host;
  return o.host === host;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > MAX_JSON_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'حجم الطلب كبير جداً', 413);
  const text = await req.text();
  if (text.length > MAX_JSON_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'حجم الطلب كبير جداً', 413);
  if (!text.trim()) return {};
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.startsWith('application/json')) throw new AppError('UNSUPPORTED_MEDIA_TYPE', 'يجب إرسال البيانات بصيغة JSON (application/json)', 415);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new AppError('INVALID_JSON', 'JSON غير صالح', 400);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new AppError('INVALID_BODY', 'يجب أن يكون الجسم كائن JSON', 400);
  return v as Record<string, unknown>;
}

function queryOf(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) if (v !== '') out[k] = v; // empty form fields mean "no filter"
  return out;
}

const IDEM = /^[A-Za-z0-9_\-:.]{8,100}$/;

// ───────────────────────────────────── the dispatcher ─────────────────────────────────────
export interface HandleOptions {
  db?: Db;
  now?: () => Date;
}

export async function handle(req: Request, opts: HandleOptions = {}): Promise<Response> {
  const requestId = randomUUID();
  const url = new URL(req.url);
  const cookiesOut: string[] = [];
  try {
    let path = url.pathname;
    if (path.startsWith(API_PREFIX)) path = path.slice(API_PREFIX.length);
    if (!path.startsWith('/')) path = '/' + path;
    const method = req.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders({ status: 204, requestId, headers: { allow: 'GET, POST, PUT, PATCH, DELETE' } }) });
    }

    // 1) route lookup
    let hit: { c: Compiled; params: Record<string, string> } | null = null;
    const allowed = new Set<string>();
    for (const c of routes()) {
      const m = c.re.exec(path);
      if (!m) continue;
      allowed.add(c.route.method);
      if (c.route.method !== method || hit) continue;
      const params: Record<string, string> = {};
      for (let i = 0; i < c.keys.length; i++) {
        try {
          params[c.keys[i]] = decodeURIComponent(m[i + 1]);
        } catch {
          throw new AppError('BAD_PATH', 'مسار غير صالح', 400);
        }
      }
      hit = { c, params };
    }
    if (!hit) {
      if (allowed.size) {
        const r = errorResponse(new AppError('METHOD_NOT_ALLOWED', 'الطريقة غير مسموحة لهذا المسار', 405), requestId);
        r.headers.set('allow', [...allowed].join(', '));
        return r;
      }
      throw new AppError('NOT_FOUND', 'المسار غير موجود', 404);
    }
    const { route } = hit.c;

    // 2) CSRF (every state-changing request, authenticated or not)
    if (MUTATING.has(method) && !sameOrigin(req)) {
      throw new AppError('CSRF_REJECTED', 'تم رفض الطلب: مصدر غير موثوق', 403);
    }

    const db = opts.db ?? (await getDb());
    const now = opts.now?.() ?? new Date();
    const ip = clientIp(req.headers, config.trustProxy, config.clientIpHeader);
    const userAgent = (req.headers.get('user-agent') ?? '').slice(0, 300);
    const cookies = parseCookies(req.headers.get('cookie'));

    // 3) authentication
    const token = cookies[sessionCookieName()] ?? null;
    let session: AuthResult | null = null;
    let customer: CustomerSession | null = null;
    if (route.auth === 'staff' || route.auth === 'staff_setup') {
      session = await authenticate(db, token, now);
      if (!session) {
        if (token) cookiesOut.push(clearCookieHeader(sessionCookieName()));
        throw new AppError('UNAUTHENTICATED', 'يجب تسجيل الدخول', 401);
      }
      if (route.auth === 'staff') {
        if (session.mustChangePassword) throw new AppError('PASSWORD_CHANGE_REQUIRED', 'يجب تغيير كلمة المرور المؤقتة أولاً', 403);
        if (session.mfaRequired && !session.actor.mfaVerified) {
          throw new AppError('MFA_REQUIRED', session.mfaEnrolled ? 'أدخل رمز المصادقة الثنائية لإكمال الدخول' : 'يجب تفعيل المصادقة الثنائية أولاً', 403, { enrolled: session.mfaEnrolled });
        }
      }
    } else if (route.auth === 'customer') {
      customer = await customerSession(db, cookies[customerCookieName()] ?? null, now);
      if (!customer) throw new AppError('UNAUTHENTICATED', 'يجب تسجيل الدخول برقم هاتفك', 401);
    }

    // 4) rate limit (database-backed, shared by all processes)
    const rate = route.rate ?? (session ? { bucket: 'api', limit: 900, windowSec: 60, by: 'user' as const } : { bucket: 'api-public', limit: 240, windowSec: 60, by: 'ip' as const });
    const who = rate.by === 'user' && session ? session.actor.id : ip;
    await enforce(db, `${rate.bucket}:${who}`, rate.limit, rate.windowSec, now);

    // 5) coarse permission check (services repeat the precise one)
    if (route.perm && session && !route.perm.some((p) => session!.actor.permissions.has(p))) {
      throw new AppError('FORBIDDEN', 'ليست لديك صلاحية لتنفيذ هذا الإجراء', 403);
    }

    // 6) input
    const raw: Record<string, unknown> = {};
    Object.assign(raw, queryOf(url));
    if (OPEN_BODY.has(method) && route.body !== 'multipart') Object.assign(raw, await readBody(req));
    if (route.idempotent) {
      const k = req.headers.get('idempotency-key');
      if (k) {
        if (!IDEM.test(k)) throw new AppError('INVALID_IDEMPOTENCY_KEY', 'مفتاح التكرار غير صالح (8–100 حرفاً: أحرف وأرقام و _ - : .)', 400);
        if (raw.idempotencyKey === undefined) raw.idempotencyKey = k;
      }
    }
    Object.assign(raw, hit.params); // path parameters always win
    const input = route.input ? route.input.parse(raw) : {};

    // 7) run
    const ctx = makeCtx(db, session?.actor ?? null, { ip, userAgent, requestId, now: opts.now ?? (() => new Date()) });
    const out = await route.handler({ ctx, input, req, url, ip, now, session, token, customer });

    if (out instanceof Binary) return binaryResponse(out, { status: 200, requestId, cookies: cookiesOut });
    if (out instanceof Reply) {
      const status = out.init.status ?? route.success ?? 200;
      const all = [...cookiesOut, ...(out.init.cookies ?? [])];
      if (status === 204) return new Response(null, { status, headers: baseHeaders({ status, requestId, headers: out.init.headers, cookies: all }) });
      return jsonResponse({ ok: true, data: out.data ?? null }, { status, requestId, headers: out.init.headers, cookies: all });
    }
    return jsonResponse({ ok: true, data: out ?? null }, { status: route.success ?? 200, requestId, cookies: cookiesOut });
  } catch (e) {
    return errorResponse(e, requestId, cookiesOut);
  }
}
