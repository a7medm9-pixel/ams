import { z } from 'zod';
import { getAuditEntry, listAudit, listLoginEvents } from '../../audit';
import { createPasswordResetLink, resetUserTotp } from '../../auth/service';
import { can, canAny } from '../../ctx';
import { listCustomers } from '../../customers/service';
import {
  ATTACHMENT_ENTITIES, deleteAttachment, getAttachmentMeta, listAttachments, readAttachment, readAttachmentBySignature, saveAttachment, signAttachmentUrl,
} from '../../files';
import { config } from '../../env';
import { AppError, badRequest } from '../../errors';
import { listPackages } from '../../logistics/packages';
import { listOrders } from '../../orders/service';
import { getSystemStatus } from '../../ops/status';
import { PERMISSIONS } from '../../rbac/catalog';
import { listSettingsForAdmin, resetSetting, setSetting } from '../../settings';
import {
  adminSetPassword, createUser, deleteRole, getUser, listRoles, listUsers, saveRole, setUserActive, setUserOverrides, setUserRoles, setUserScopes, updateUser,
} from '../../team/service';
import { Binary, route, type AnyRoute } from '../core';
import { body, day, id, pageQuery, qBool, qInt, query, reason, str } from '../schema';

const roleKey = z.string().regex(/^[a-z][a-z0-9_]{1,30}$/, 'مفتاح الدور: أحرف إنجليزية صغيرة وأرقام و _');
const perm = z.string().regex(/^[a-z_]+\.[a-z_]+$/, 'صلاحية غير صالحة');

/** Files are served from our own origin: lock them down so an uploaded file can never run as a page. */
const downloadHeaders = { 'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin' };

export const adminRoutes: AnyRoute[] = [
  // ── global search box (each section appears only if the user may see it) ──
  route({
    method: 'GET', path: '/search', tag: 'system', summary: 'بحث شامل: الطلبات والعملاء والطرود (كلٌّ حسب صلاحية المستخدم ونطاقه)', auth: 'staff',
    input: query({ q: str(100).min(2) }),
    handler: async ({ ctx, input }) => {
      const a = ctx.actor!;
      const [orders, customers, packages] = await Promise.all([
        canAny(a, ['orders.view_all', 'orders.view_assigned']) ? listOrders(ctx, { q: input.q, pageSize: 6, includeDrafts: true }) : null,
        can(a, 'customers.view') ? listCustomers(ctx, { q: input.q, pageSize: 6 }) : null,
        canAny(a, ['warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan']) ? listPackages(ctx, { q: input.q, pageSize: 6 }) : null,
      ]);
      return { orders: orders?.rows ?? [], customers: customers?.rows ?? [], packages: packages?.rows ?? [] };
    },
  }),

  // ── team ──
  route({
    method: 'GET', path: '/users', tag: 'team', summary: 'الموظفون (دليل للاختيار؛ البيانات الحساسة لمن يملك team.manage)', auth: 'staff',
    input: query({ includeInactive: qBool.optional(), role: roleKey.optional() }), handler: async ({ ctx, input }) => listUsers(ctx, input),
  }),
  route({
    method: 'POST', path: '/users', tag: 'team', summary: 'إنشاء موظف (كلمة مرور مؤقتة تظهر مرة واحدة ويُجبَر على تغييرها)', auth: 'staff', perm: ['team.manage'], success: 201,
    input: body({ username: str(32).min(3), fullName: str(120).min(2), email: str(200).nullable().optional(), phone: str(30).nullable().optional(), roleKeys: z.array(roleKey).min(1).max(10), password: z.string().min(1).max(256).optional() }),
    handler: async ({ ctx, input }) => createUser(ctx, input),
  }),
  route({
    method: 'GET', path: '/users/:id', tag: 'team', summary: 'ملف موظف: أدواره واستثناءاته ونطاقه', auth: 'staff', perm: ['team.manage'],
    input: query({ id }), handler: async ({ ctx, input }) => getUser(ctx, input.id),
  }),
  route({
    method: 'PATCH', path: '/users/:id', tag: 'team', summary: 'تعديل بيانات موظف', auth: 'staff', perm: ['team.manage'],
    input: body({ id, fullName: str(120).min(2).optional(), email: str(200).nullable().optional(), phone: str(30).nullable().optional(), timezone: str(60).optional() }),
    handler: async ({ ctx, input }) => { const { id: uid, ...patch } = input; await updateUser(ctx, uid, patch); return { updated: true }; },
  }),
  route({
    method: 'PUT', path: '/users/:id/roles', tag: 'team', summary: 'تعيين أدوار الموظف (لا تُمنح صلاحية لا تملكها أنت)', auth: 'staff', perm: ['team.manage'],
    input: body({ id, roleKeys: z.array(roleKey).min(1).max(10) }), handler: async ({ ctx, input }) => { await setUserRoles(ctx, input.id, input.roleKeys); return { updated: true }; },
  }),
  route({
    method: 'PUT', path: '/users/:id/overrides', tag: 'team', summary: 'استثناءات صلاحيات فردية (سماح/منع — المنع يغلب)', auth: 'staff', perm: ['team.manage'],
    input: body({ id, overrides: z.array(z.strictObject({ permission: perm, effect: z.enum(['allow', 'deny']) })).max(100) }),
    handler: async ({ ctx, input }) => { await setUserOverrides(ctx, input.id, input.overrides); return { updated: true }; },
  }),
  route({
    method: 'PUT', path: '/users/:id/scopes', tag: 'team', summary: 'نطاق الموظف: مستودعات/شحنات محددة', auth: 'staff', perm: ['team.manage'],
    input: body({ id, scopes: z.array(z.strictObject({ type: z.enum(['warehouse', 'shipment']), id })).max(200) }),
    handler: async ({ ctx, input }) => { await setUserScopes(ctx, input.id, input.scopes); return { updated: true }; },
  }),
  route({
    method: 'POST', path: '/users/:id/active', tag: 'team', summary: 'تفعيل/تعطيل موظف (التعطيل ينهي جلساته؛ آخر مدير لا يُعطَّل)', auth: 'staff', perm: ['team.manage'],
    input: body({ id, active: z.boolean(), reason: str(500).optional() }), handler: async ({ ctx, input }) => { await setUserActive(ctx, input.id, input.active, input.reason); return { updated: true }; },
  }),
  route({
    method: 'POST', path: '/users/:id/password', tag: 'team', summary: 'تعيين كلمة مرور مؤقتة (تظهر مرة واحدة) وإنهاء جلساته', auth: 'staff', perm: ['team.manage'],
    input: body({ id, password: z.string().min(1).max(256).optional() }), handler: async ({ ctx, input }) => adminSetPassword(ctx, input.id, input.password),
  }),
  route({
    method: 'POST', path: '/users/:id/reset-link', tag: 'team', summary: 'رابط استعادة كلمة المرور صالح ساعة واحدة (يُسلَّم للموظف بأمان)', auth: 'staff', perm: ['team.manage'],
    input: body({ id }), handler: async ({ ctx, input }) => createPasswordResetLink(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/users/:id/reset-2fa', tag: 'team', summary: 'تصفير المصادقة الثنائية لموظف فقد جهازه (بسبب موثّق)', auth: 'staff', perm: ['team.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => { await resetUserTotp(ctx, input.id, input.reason); return { reset: true }; },
  }),

  // ── roles & permissions ──
  route({
    method: 'GET', path: '/roles', tag: 'team', summary: 'الأدوار وصلاحياتها', auth: 'staff', perm: ['roles.manage', 'team.manage'], handler: async ({ ctx }) => listRoles(ctx),
  }),
  route({
    method: 'POST', path: '/roles', tag: 'team', summary: 'إنشاء دور مخصّص', auth: 'staff', perm: ['roles.manage'], success: 201,
    input: body({ key: roleKey, name: str(80).min(2), description: str(300).optional(), permissions: z.array(perm).max(200) }),
    handler: async ({ ctx, input }) => saveRole(ctx, input),
  }),
  route({
    method: 'PUT', path: '/roles/:key', tag: 'team', summary: 'تعديل صلاحيات دور (يُنهي جلسات حامليه ليسري التغيير فوراً)', auth: 'staff', perm: ['roles.manage'],
    input: body({ key: roleKey, name: str(80).min(2), description: str(300).optional(), permissions: z.array(perm).max(200) }),
    handler: async ({ ctx, input }) => saveRole(ctx, input),
  }),
  route({
    method: 'DELETE', path: '/roles/:key', tag: 'team', summary: 'حذف دور مخصّص غير مُسنَد', auth: 'staff', perm: ['roles.manage'],
    input: body({ key: roleKey }), handler: async ({ ctx, input }) => { await deleteRole(ctx, input.key); return { deleted: true }; },
  }),
  route({
    method: 'GET', path: '/permissions', tag: 'team', summary: 'فهرس الصلاحيات المتاحة (للشاشات التي تعدّل الأدوار)', auth: 'staff', perm: ['roles.manage', 'team.manage'],
    handler: async () => PERMISSIONS,
  }),

  // ── settings (commercial policies live here — editable without touching code) ──
  route({
    method: 'GET', path: '/settings', tag: 'settings', summary: 'كل الإعدادات مع القيم الافتراضية وهل عُدّلت', auth: 'staff', perm: ['settings.manage'],
    handler: async ({ ctx }) => listSettingsForAdmin(ctx),
  }),
  route({
    method: 'PUT', path: '/settings/:key', tag: 'settings', summary: 'تعديل إعداد (يُتحقق من نوعه وقيمه ويُسجَّل القديم والجديد في سجل العمليات)', auth: 'staff', perm: ['settings.manage'],
    input: body({ key: str(80).min(3), value: z.unknown(), reason: str(500).optional() }),
    handler: async ({ ctx, input }) => ({ key: input.key, value: await setSetting(ctx, input.key, input.value, input.reason) }),
  }),
  route({
    method: 'DELETE', path: '/settings/:key', tag: 'settings', summary: 'إعادة الإعداد إلى قيمته الافتراضية', auth: 'staff', perm: ['settings.manage'],
    input: body({ key: str(80).min(3), reason: str(500).optional() }), handler: async ({ ctx, input }) => { await resetSetting(ctx, input.key, input.reason); return { reset: true }; },
  }),

  route({
    method: 'GET', path: '/system/status', tag: 'system', summary: 'حالة النظام للمدير: النسخ الاحتياطي، آخر تشغيل للمهام، طابور الرسائل، تنبيهات التهيئة', auth: 'staff', perm: ['settings.manage'],
    handler: async ({ ctx, now }) => getSystemStatus(ctx.db, now),
  }),

  // ── audit trail ──
  route({
    method: 'GET', path: '/audit', tag: 'audit', summary: 'سجل العمليات: من/ماذا/متى/لماذا (لا يمكن تعديله أو حذفه)', auth: 'staff', perm: ['audit.view'],
    input: query({
      q: str(100).optional(), entityType: str(60).optional(), entityId: str(80).optional(), actorId: id.optional(), action: str(400).optional(),
      from: day.optional(), to: day.optional(), ...pageQuery,
    }),
    handler: async ({ ctx, input }) => listAudit(ctx, input),
  }),
  route({
    method: 'GET', path: '/audit/logins', tag: 'audit', summary: 'سجل الدخول (ناجح/فاشل) مع العنوان والجهاز', auth: 'staff', perm: ['audit.view'],
    input: query({ q: str(100).optional(), userId: id.optional(), success: qBool.optional(), from: day.optional(), to: day.optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => listLoginEvents(ctx, input),
  }),
  route({
    method: 'GET', path: '/audit/:id', tag: 'audit', summary: 'تفاصيل قيد تدقيق (القيم قبل/بعد)', auth: 'staff', perm: ['audit.view'],
    input: query({ id: qInt.min(1) }), handler: async ({ ctx, input }) => getAuditEntry(ctx, input.id),
  }),

  // ── attachments (receipts, package photos, delivery proof) ──
  route({
    method: 'POST', path: '/attachments', tag: 'files', summary: 'رفع مرفق (JPG/PNG/WEBP/PDF؛ يُفحص المحتوى لا الامتداد)', auth: 'staff', success: 201, body: 'multipart',
    rate: { bucket: 'upload', limit: 60, windowSec: 600, by: 'user' },
    input: query({
      kind: z.enum(['receipt', 'invoice', 'package_photo', 'item_image', 'delivery_proof', 'document', 'other']).default('other'),
      entityType: z.enum(ATTACHMENT_ENTITIES).optional(), entityId: id.optional(),
    }),
    handler: async ({ ctx, input, req }) => {
      const declared = Number(req.headers.get('content-length') ?? 0);
      if (declared > config.maxUploadBytes + 1_048_576) throw badRequest('FILE_TOO_LARGE', `حجم الملف يتجاوز ${Math.round(config.maxUploadBytes / 1048576)}MB`);
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        throw badRequest('INVALID_FORM', 'يجب إرسال الملف بصيغة multipart/form-data');
      }
      const file = form.get('file');
      if (!(file instanceof File)) throw badRequest('FILE_REQUIRED', 'اختر ملفاً للرفع');
      const saved = await saveAttachment(ctx, { name: file.name, data: Buffer.from(await file.arrayBuffer()), kind: input.kind, entityType: input.entityType ?? null, entityId: input.entityId ?? null });
      return { ...saved, url: signAttachmentUrl(saved.id) };
    },
  }),
  route({
    method: 'GET', path: '/attachments', tag: 'files', summary: 'مرفقات سجلّ واحد (بشرط صلاحية رؤية السجل نفسه)', auth: 'staff',
    input: query({ entityType: z.enum(ATTACHMENT_ENTITIES), entityId: id }),
    handler: async ({ ctx, input }) => listAttachments(ctx, input.entityType, input.entityId),
  }),
  route({
    method: 'GET', path: '/attachments/:id', tag: 'files', summary: 'تنزيل مرفق (بشرط صلاحية رؤية الكيان المرتبط به)', auth: 'staff', binary: true,
    input: query({ id }),
    handler: async ({ ctx, input }) => {
      const r = await readAttachment(ctx, input.id);
      return new Binary(r.data, r.meta.mime, r.meta.original_name, 'inline', downloadHeaders);
    },
  }),
  route({
    method: 'GET', path: '/attachments/:id/url', tag: 'files', summary: 'رابط موقّع قصير العمر (5 دقائق) لعرض المرفق في <img>/<a>', auth: 'staff',
    input: query({ id }),
    handler: async ({ ctx, input }) => {
      await getAttachmentMeta(ctx, input.id); // same visibility rule as the download
      return { url: signAttachmentUrl(input.id), expiresInSec: 300 };
    },
  }),
  route({
    method: 'DELETE', path: '/attachments/:id', tag: 'files', summary: 'حذف مرفق (ناعم: يبقى أثره في التدقيق)', auth: 'staff',
    input: body({ id }), handler: async ({ ctx, input }) => { await deleteAttachment(ctx, input.id); return { deleted: true }; },
  }),
  route({
    method: 'GET', path: '/files/:id', tag: 'files', summary: 'تنزيل عبر رابط موقّع (exp + sig) بدون جلسة', auth: 'public', binary: true,
    input: query({ id, exp: z.string().regex(/^\d{9,12}$/), sig: z.string().regex(/^[0-9a-f]{64}$/) }),
    handler: async ({ ctx, input }) => {
      const r = await readAttachmentBySignature(input.id, input.exp, input.sig, ctx.db).catch(() => {
        throw new AppError('NOT_FOUND', 'الرابط غير صالح أو منتهي', 404);
      });
      return new Binary(r.data, r.meta.mime, r.meta.original_name, 'inline', downloadHeaders);
    },
  }),
];
