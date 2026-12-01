/**
 * Browser-side client for /api/v1. Every screen talks to the same JSON API that external tools could use
 * (nothing in the UI reads the database directly except the server-rendered gates and the public tracking page).
 */
export type Primitive = string | number | boolean | null | undefined;
export type Query = Record<string, Primitive | readonly Primitive[]>;

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: any,
    public requestId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function qs(q?: Query): string {
  if (!q) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      const arr = v.filter((x) => x !== undefined && x !== null && x !== '');
      if (arr.length) p.set(k, arr.join(','));
    } else p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** A fresh idempotency key: send the SAME key when retrying the same user action so a double click or a dropped connection never creates twice. */
export function newKey(prefix = 'ui'): string {
  const rnd =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${rnd}`.slice(0, 100);
}

interface Opts {
  query?: Query;
  body?: unknown;
  /** idempotency key for money / stock-moving actions (see newKey) */
  idem?: string;
  signal?: AbortSignal;
}

let redirecting = false;
function toLogin(step?: string) {
  if (typeof window === 'undefined' || redirecting) return;
  if (window.location.pathname.startsWith('/login')) return;
  redirecting = true;
  const next = encodeURIComponent(window.location.pathname + window.location.search);
  window.location.assign(`/login?next=${next}${step ? `&step=${step}` : ''}`);
}

/** Shared by every JSON call: turns the {ok,data}/{ok:false,error} envelope into a value or an ApiError (and sends a signed-out user to /login). */
async function unwrap<T>(res: Response, path: string): Promise<T> {
  const ct = res.headers.get('content-type') ?? '';
  const json = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (res.ok && json?.ok) return json.data as T;
  if (res.ok && !json) return undefined as T;
  const err = json?.error;
  const e = new ApiError(res.status, err?.code ?? 'ERROR', err?.message ?? 'حدث خطأ غير متوقع', err?.details, err?.requestId);
  if (res.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/public/')) toLogin();
  if (e.code === 'PASSWORD_CHANGE_REQUIRED') toLogin('password');
  if (e.code === 'MFA_REQUIRED') toLogin(e.details?.enrolled ? 'mfa' : 'enroll');
  throw e;
}

const networkError = () => new ApiError(0, 'NETWORK', 'تعذّر الاتصال بالخادم. تحقّق من الاتصال بالإنترنت ثم أعد المحاولة.');

export async function request<T = any>(method: string, path: string, o: Opts = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (o.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.body);
  }
  if (o.idem) headers['idempotency-key'] = o.idem;
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}${qs(o.query)}`, { method, headers, body, credentials: 'same-origin', cache: 'no-store', signal: o.signal });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw networkError();
  }
  return unwrap<T>(res, path);
}

/** multipart upload of one file (the browser sets the boundary; same envelope and error handling as every other call) */
export async function upload<T = any>(path: string, file: Blob, o: { query?: Query; field?: string; filename?: string; fields?: Record<string, string>; signal?: AbortSignal } = {}): Promise<T> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o.fields ?? {})) fd.append(k, v);
  fd.append(o.field ?? 'file', file, o.filename ?? (file as File).name ?? 'file');
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}${qs(o.query)}`, { method: 'POST', headers: { accept: 'application/json' }, body: fd, credentials: 'same-origin', cache: 'no-store', signal: o.signal });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw networkError();
  }
  return unwrap<T>(res, path);
}

export const api = {
  get: <T = any>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', path, { query, signal }),
  post: <T = any>(path: string, body?: unknown, o: Pick<Opts, 'idem' | 'query'> = {}) => request<T>('POST', path, { body: body ?? {}, ...o }),
  put: <T = any>(path: string, body?: unknown, o: Pick<Opts, 'idem'> = {}) => request<T>('PUT', path, { body: body ?? {}, ...o }),
  patch: <T = any>(path: string, body?: unknown, o: Pick<Opts, 'idem'> = {}) => request<T>('PATCH', path, { body: body ?? {}, ...o }),
  del: <T = any>(path: string, body?: unknown) => request<T>('DELETE', path, { body: body ?? {} }),
  upload,
};

export const errMessage = (e: unknown): string =>
  e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'حدث خطأ غير متوقع';

/** Field-level messages from a 400 validation error → { field: message } (the API reports Zod issues in details). */
export function fieldErrors(e: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!(e instanceof ApiError)) return out;
  const d = e.details;
  const list: any[] = Array.isArray(d) ? d : Array.isArray(d?.issues) ? d.issues : Array.isArray(d?.fields) ? d.fields : [];
  for (const i of list) {
    const key = Array.isArray(i.path) ? i.path.join('.') : String(i.path ?? i.field ?? '');
    if (key && !out[key]) out[key] = i.message ?? 'قيمة غير صالحة';
  }
  if (!list.length && d && typeof d === 'object' && !Array.isArray(d)) {
    for (const [k, v] of Object.entries(d)) if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** Downloads a GET endpoint (CSV/XLSX/PDF) using the browser's own download handling. */
export function downloadUrl(path: string, query?: Query): string {
  return `/api/v1${path}${qs(query)}`;
}

/** POST that returns a file (e.g. label PDF): returns a blob URL. */
export async function postBlob(path: string, body: unknown): Promise<{ url: string; filename: string; headers: Headers }> {
  const res = await fetch(`/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    throw new ApiError(res.status, j?.error?.code ?? 'ERROR', j?.error?.message ?? 'تعذّر إنشاء الملف', j?.error?.details, j?.error?.requestId);
  }
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') ?? '';
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
  return { url: URL.createObjectURL(blob), filename: m ? decodeURIComponent(m[1]) : 'file', headers: res.headers };
}
