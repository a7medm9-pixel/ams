import { z } from 'zod';
import { clearCookieHeader, customerCookieName, parseCookies, setCookieHeader } from '../../auth/cookies';
import { safeEqual } from '../../crypto';
import { config } from '../../env';
import { AppError } from '../../errors';
import { tick } from '../../ops/tick';
import { getPublicConfig } from '../../portal/config';
import { decideOrder, endCustomerSession, getFeedbackForm, myOrders, requestOtp, reviewOrder, submitFeedback, trackByToken, verifyOtp } from '../../portal';
import { APP_VERSION } from '@/lib/version';
import { Reply, route, type AnyRoute } from '../core';
import { body, query, str } from '../schema';

const tokenParam = str(120).min(6);

export const publicRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/health', tag: 'system', summary: 'فحص صحة الخدمة وقاعدة البيانات (لأدوات المراقبة)', auth: 'public',
    rate: { bucket: 'health', limit: 120, windowSec: 60, by: 'ip' },
    handler: async ({ ctx, now }) => {
      try {
        await ctx.db.query('SELECT 1');
      } catch {
        throw new AppError('DB_UNAVAILABLE', 'قاعدة البيانات غير متاحة', 503);
      }
      return { status: 'ok', version: APP_VERSION, time: now.toISOString() };
    },
  }),

  route({
    method: 'GET', path: '/public/config', tag: 'portal', summary: 'هوية الشركة وحالة خدمة رمز التحقق (لصفحات الدخول والتتبع)', auth: 'public',
    handler: async ({ ctx }) => getPublicConfig(ctx.db),
  }),

  // ── tracking / customer portal (no staff account; every field returned comes from the public DTOs) ──
  route({
    method: 'GET', path: '/public/track/:token', tag: 'portal', summary: 'تتبع طلب برمز التتبع السري', auth: 'public',
    input: query({ token: tokenParam }),
    handler: async ({ ctx, input, ip, now }) => trackByToken(ctx.db, input.token, { ip, now }),
  }),

  route({
    method: 'POST', path: '/public/track/:token/review', tag: 'portal', summary: 'عرض تفاصيل الطلب والسياسة للزبون قبل موافقته (بعد إدخال آخر 4 أرقام من هاتفه)', auth: 'public',
    input: body({ token: tokenParam, last4: str(10).min(1) }),
    handler: async ({ ctx, input, ip, now }) => reviewOrder(ctx.db, input.token, { last4: input.last4 }, { ip, now }),
  }),
  route({
    method: 'POST', path: '/public/track/:token/decision', tag: 'portal', summary: 'موافقة الزبون على الطلب والسياسة، أو طلبه تعديلاً', auth: 'public',
    input: body({ token: tokenParam, last4: str(10).min(1), decision: z.enum(['approve', 'changes']), seen: str(64).min(64), policyAccepted: z.boolean().optional(), note: z.string().trim().max(1000).optional() }),
    handler: async ({ ctx, input, ip, now }) => { const { token, ...answer } = input; return decideOrder(ctx.db, token, answer, { ip, userAgent: ctx.userAgent, now }); },
  }),

  route({
    method: 'POST', path: '/public/otp/request', tag: 'portal', summary: 'طلب رمز تحقق إلى واتساب العميل (لا يكشف وجود الحساب)', auth: 'public',
    input: body({ phone: str(30).min(5) }),
    handler: async ({ ctx, input, ip, now }) => requestOtp(ctx.db, input, { ip, now }),
  }),

  route({
    method: 'POST', path: '/public/otp/verify', tag: 'portal', summary: 'التحقق من الرمز وبدء جلسة العميل', auth: 'public',
    input: body({ phone: str(30).min(5), code: z.string().trim().min(4).max(10) }),
    handler: async ({ ctx, input, ip, now }) => {
      const r = await verifyOtp(ctx.db, input, { ip, now });
      return new Reply({ phone: r.phone, expiresAt: r.expiresAt }, { cookies: [setCookieHeader(customerCookieName(), r.token, r.expiresAt)] });
    },
  }),

  route({
    method: 'GET', path: '/public/my-orders', tag: 'portal', summary: 'طلبات العميل المسجّل (بعد التحقق برمز الهاتف)', auth: 'customer',
    handler: async ({ ctx, customer, ip, now }) => myOrders(ctx.db, customer!, { ip, now }),
  }),

  route({
    method: 'POST', path: '/public/logout', tag: 'portal', summary: 'إنهاء جلسة العميل', auth: 'public',
    handler: async ({ ctx, req, now }) => {
      await endCustomerSession(ctx.db, parseCookies(req.headers.get('cookie'))[customerCookieName()], now);
      return new Reply({ loggedOut: true }, { cookies: [clearCookieHeader(customerCookieName())] });
    },
  }),

  route({
    method: 'GET', path: '/public/feedback/:token', tag: 'portal', summary: 'نموذج تقييم الطلب بعد التسليم', auth: 'public',
    input: query({ token: tokenParam }),
    handler: async ({ ctx, input, ip, now }) => getFeedbackForm(ctx.db, input.token, { ip, now }),
  }),

  route({
    method: 'POST', path: '/public/feedback/:token', tag: 'portal', summary: 'إرسال تقييم الطلب', auth: 'public',
    input: body({ token: tokenParam, rating: z.number().int().min(1).max(5), comment: z.string().trim().max(1000).optional() }),
    handler: async ({ ctx, input, ip, now }) => submitFeedback(ctx.db, input.token, { rating: input.rating, comment: input.comment }, { ip, now }),
  }),

  // ── scheduler hook for deployments without the worker process ──
  route({
    method: 'POST', path: '/internal/tick', tag: 'system', summary: 'تشغيل المهام الدورية (قواعد المهام، إشعارات التتبع، الطابور، التنظيف) — يتطلب CRON_SECRET', auth: 'public',
    rate: { bucket: 'tick', limit: 30, windowSec: 60, by: 'ip' },
    handler: async ({ ctx, req, now }) => {
      const secret = config.cronSecret;
      if (!secret) throw new AppError('NOT_FOUND', 'المسار غير موجود', 404); // disabled unless CRON_SECRET is set
      const given = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!given || !safeEqual(given, secret)) throw new AppError('UNAUTHENTICATED', 'غير مصرّح', 401);
      return tick(ctx.db, now);
    },
  }),
];
