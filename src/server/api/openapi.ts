import { z } from 'zod';
import { APP_VERSION } from '@/lib/version';
import type { AnyRoute } from './core';
import { ROUTES } from './routes';

type Json = Record<string, any>;

const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z]+)/g, '{$1}');
const pathParams = (p: string) => [...p.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]);

function schemaOf(r: AnyRoute): Json | null {
  if (!r.input) return null;
  try {
    return z.toJSONSchema(r.input, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' }) as Json;
  } catch {
    return null;
  }
}

const ERROR_REF = { $ref: '#/components/schemas/Error' };
const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: ERROR_REF } } });

/** OpenAPI 3.1 description generated from the live route table — the contract cannot drift from the code. */
export function buildOpenApi(routes: AnyRoute[] = ROUTES): Json {
  const paths: Json = {};
  for (const r of routes) {
    const p = toOpenApiPath(r.path);
    const js = schemaOf(r);
    const props: Json = (js?.properties as Json) ?? {};
    const required: string[] = (js?.required as string[]) ?? [];
    const params: Json[] = [];
    for (const name of pathParams(r.path)) {
      params.push({ name, in: 'path', required: true, schema: props[name] ?? { type: 'string' } });
    }
    let requestBody: Json | undefined;
    if (r.method === 'GET') {
      for (const [name, schema] of Object.entries(props)) {
        if (pathParams(r.path).includes(name)) continue;
        params.push({ name, in: 'query', required: required.includes(name), schema });
      }
    } else if (r.body === 'multipart') {
      requestBody = {
        required: true,
        content: { 'multipart/form-data': { schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } } } },
      };
      for (const [name, schema] of Object.entries(props)) params.push({ name, in: 'query', required: required.includes(name), schema });
    } else if (js) {
      const bodyProps = Object.fromEntries(Object.entries(props).filter(([k]) => !pathParams(r.path).includes(k)));
      if (Object.keys(bodyProps).length) {
        requestBody = {
          required: required.some((k) => !pathParams(r.path).includes(k)),
          content: { 'application/json': { schema: { type: 'object', properties: bodyProps, required: required.filter((k) => !pathParams(r.path).includes(k)), additionalProperties: false } } },
        };
      }
    }
    const status = String(r.success ?? 200);
    const ok = r.binary
      ? { description: 'ملف', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }
      : { description: 'نجاح', content: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } } };
    const op: Json = {
      tags: [r.tag],
      summary: r.summary,
      operationId: `${r.method.toLowerCase()}_${r.path.replace(/[/:]+/g, '_').replace(/^_|_$/g, '')}`,
      ...(r.auth === 'public' ? { security: [] } : r.auth === 'customer' ? { security: [{ customerCookie: [] }] } : { security: [{ sessionCookie: [] }] }),
      ...(params.length ? { parameters: params } : {}),
      ...(requestBody ? { requestBody } : {}),
      'x-auth': r.auth,
      ...(r.perm ? { 'x-permissions-any-of': r.perm } : {}),
      ...(r.idempotent ? { 'x-idempotency-key-header': 'Idempotency-Key' } : {}),
      responses: {
        [status]: ok,
        '400': errorResponse('بيانات غير صالحة (VALIDATION_ERROR) أو خطأ في القاعدة التجارية'),
        ...(r.auth !== 'public' ? { '401': errorResponse('غير مسجّل الدخول'), '403': errorResponse('ممنوع: صلاحية ناقصة أو 2FA/تغيير كلمة المرور مطلوب') } : {}),
        '404': errorResponse('غير موجود (أو خارج نطاق المستخدم)'),
        '409': errorResponse('تعارض: نسخة قديمة / تكرار / حالة لا تسمح'),
        '422': errorResponse('مخالفة قاعدة مالية أو لوجستية'),
        '429': errorResponse('محاولات كثيرة'),
      },
    };
    (paths[p] ??= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'AS GROUP Management System API',
      version: APP_VERSION,
      description:
        'واجهة برمجية JSON تحت /api/v1. الجلسة بكوكي HttpOnly. كل الاستجابات: { ok: true, data } أو { ok: false, error: { code, message, details, requestId } }. ' +
        'الطلبات الكتابية تُقبل من نفس الأصل فقط وبصيغة application/json. حقل x-permissions-any-of يبيّن الصلاحيات المطلوبة (واحدة منها تكفي)، ' +
        'والخدمة تتحقق من القاعدة الدقيقة مرة أخرى. مفتاح التكرار: ترويسة Idempotency-Key.',
    },
    servers: [{ url: '/api/v1' }],
    tags: [...new Set(routes.map((r) => r.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        sessionCookie: { type: 'apiKey', in: 'cookie', name: 'ams_session' },
        customerCookie: { type: 'apiKey', in: 'cookie', name: 'ams_cust' },
      },
      schemas: {
        Envelope: { type: 'object', required: ['ok'], properties: { ok: { const: true }, data: {} } },
        Error: {
          type: 'object',
          required: ['ok', 'error'],
          properties: {
            ok: { const: false },
            error: {
              type: 'object',
              required: ['code', 'message', 'requestId'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, details: {}, requestId: { type: 'string', format: 'uuid' } },
            },
          },
        },
      },
    },
  };
}

/** Human-readable route index for docs/API.md. */
export function routeIndexMarkdown(routes: AnyRoute[] = ROUTES): string {
  const byTag = new Map<string, AnyRoute[]>();
  for (const r of routes) (byTag.get(r.tag) ?? byTag.set(r.tag, []).get(r.tag)!).push(r);
  const out: string[] = [];
  for (const [tag, list] of byTag) {
    out.push(`### ${tag}`, '', '| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |', '|---|---|---|---|---|');
    for (const r of list) out.push(`| ${r.method} | \`/api/v1${r.path}\` | ${r.summary.replace(/\|/g, '/')} | ${r.auth} | ${r.perm?.map((p) => `\`${p}\``).join(' ') ?? '—'} |`);
    out.push('');
  }
  return out.join('\n');
}
