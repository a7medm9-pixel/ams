import { z } from 'zod';
import {
  beginTotpEnrollment, changeOwnPassword, confirmTotpEnrollment, consumePasswordReset, login, logout, verifySessionMfa,
} from '../../auth/service';
import { clearCookieHeader, deviceCookieName, parseCookies, sessionCookieName, setCookieHeader } from '../../auth/cookies';
import { unauthorized } from '../../errors';
import { enforce } from '../../ratelimit';
import { qrSvg } from '../../pdf/barcode';
import { buildMe, uiConfig, UI_SETTING_KEYS } from '../../auth/me';
import { Reply, route, type AnyRoute } from '../core';
import { body, str } from '../schema';

export { UI_SETTING_KEYS };

export const authRoutes: AnyRoute[] = [
  route({
    method: 'POST', path: '/auth/login', tag: 'auth', summary: 'تسجيل دخول الموظف (يضبط كوكي الجلسة)', auth: 'public',
    input: body({ username: str(64).min(1), password: z.string().min(1).max(256) }),
    rate: { bucket: 'auth-login', limit: 30, windowSec: 600, by: 'ip' },
    handler: async ({ ctx, input, req }) => {
      const jar = parseCookies(req.headers.get('cookie'));
      const r = await login(ctx, input, jar[deviceCookieName()]);
      // a previous session on this browser is closed (no stale sessions pile up)
      await logout(ctx.db, jar[sessionCookieName()]);
      const next = r.mustChangePassword ? 'change_password' : r.mfaRequired ? (r.mfaEnrolled ? 'mfa' : 'enroll_mfa') : 'app';
      return new Reply(
        { user: r.user, next, mfaRequired: r.mfaRequired, mfaEnrolled: r.mfaEnrolled, mustChangePassword: r.mustChangePassword, expiresAt: r.expiresAt },
        { cookies: [setCookieHeader(sessionCookieName(), r.token, r.expiresAt)] },
      );
    },
  }),

  route({
    method: 'POST', path: '/auth/logout', tag: 'auth', summary: 'تسجيل الخروج', auth: 'public',
    handler: async ({ ctx, req }) => {
      await logout(ctx.db, parseCookies(req.headers.get('cookie'))[sessionCookieName()]);
      return new Reply({ loggedOut: true }, { cookies: [clearCookieHeader(sessionCookieName())] });
    },
  }),

  route({
    method: 'GET', path: '/auth/me', tag: 'auth', summary: 'المستخدم الحالي وصلاحياته وإعدادات العرض', auth: 'staff_setup',
    handler: async ({ ctx, session }) => buildMe(ctx.db, session!),
  }),

  route({
    method: 'GET', path: '/config', tag: 'auth', summary: 'إعدادات العرض للشاشات', auth: 'staff',
    handler: async ({ ctx }) => uiConfig(ctx.db),
  }),

  route({
    method: 'POST', path: '/auth/2fa/begin', tag: 'auth', summary: 'بدء تفعيل المصادقة الثنائية (يعيد السر ورابط otpauth)', auth: 'staff_setup',
    rate: { bucket: 'auth-2fa-begin', limit: 20, windowSec: 3600, by: 'user' },
    handler: async ({ ctx }) => {
      const r = await beginTotpEnrollment(ctx);
      return { ...r, qrSvg: qrSvg(r.uri, { eclevel: 'M', px: 208 }) };
    },
  }),

  route({
    method: 'POST', path: '/auth/2fa/confirm', tag: 'auth', summary: 'تأكيد التفعيل برمز من التطبيق (يعيد رموز الاسترداد مرة واحدة)', auth: 'staff_setup',
    input: body({ code: z.string().trim().min(6).max(12) }),
    rate: { bucket: 'auth-2fa-confirm', limit: 10, windowSec: 600, by: 'user' },
    handler: async ({ ctx, input, token }) => confirmTotpEnrollment(ctx, token!, input.code),
  }),

  route({
    method: 'POST', path: '/auth/2fa/verify', tag: 'auth', summary: 'إكمال الدخول برمز المصادقة الثنائية أو رمز استرداد (مع خيار تذكّر الجهاز)', auth: 'staff_setup',
    input: body({ code: z.string().trim().min(6).max(16), trustDevice: z.boolean().optional() }),
    rate: { bucket: 'auth-2fa-verify', limit: 10, windowSec: 600, by: 'user' },
    handler: async ({ ctx, input, token }) => {
      const d = await verifySessionMfa(ctx, token!, input.code, input.trustDevice);
      return new Reply({ verified: true, trustedUntil: d?.expiresAt ?? null }, d ? { cookies: [setCookieHeader(deviceCookieName(), d.deviceToken, d.expiresAt)] } : {});
    },
  }),

  route({
    method: 'POST', path: '/auth/password', tag: 'auth', summary: 'تغيير كلمة المرور (ينهي بقية الجلسات)', auth: 'staff_setup',
    input: body({ current: z.string().min(1).max(256), next: z.string().min(1).max(256) }),
    rate: { bucket: 'auth-password', limit: 10, windowSec: 600, by: 'user' },
    handler: async ({ ctx, input, token }) => {
      if (!token) throw unauthorized();
      await changeOwnPassword(ctx, token, input);
      return { changed: true };
    },
  }),

  route({
    method: 'POST', path: '/auth/reset-password', tag: 'auth', summary: 'تعيين كلمة مرور جديدة برابط الاستعادة الذي أصدرته الإدارة', auth: 'public',
    input: body({ token: z.string().min(20).max(200), password: z.string().min(1).max(256) }),
    rate: { bucket: 'auth-reset', limit: 10, windowSec: 3600, by: 'ip' },
    handler: async ({ ctx, input, now }) => {
      await enforce(ctx.db, `auth-reset-tok:${input.token.slice(0, 12)}`, 10, 3600, now);
      await consumePasswordReset(ctx.db, input, now);
      return { changed: true };
    },
  }),
];
