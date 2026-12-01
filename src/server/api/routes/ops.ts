import { z } from 'zod';
import {
  listExceptions, openException, reopenException, resolveException, EXCEPTION_TYPES, type ExceptionType,
} from '../../ops/exceptions';
import {
  cancelNotification, confirmSent, listNotifications, listTemplates, retryNotification, updateTemplate, whatsappStatus,
} from '../../ops/notifications';
import {
  assignTask, completeTask, createTask, dismissTask, ensureFreshTasks, getTaskEvents, listRules, listTasks, reopenTask, runRulesNow, snoozeTask, startTask,
  taskCounts, updateRule,
} from '../../ops/tasks';
import { route, type AnyRoute } from '../core';
import { body, id, instant, note, pageQuery, priority, qBool, query, reason, str } from '../schema';

const exceptionType = z.enum(Object.keys(EXCEPTION_TYPES) as [ExceptionType, ...ExceptionType[]]);

export const opsRoutes: AnyRoute[] = [
  // ── tasks ──
  route({
    method: 'GET', path: '/tasks', tag: 'tasks', summary: 'المهام (مهامي أو الكل حسب الصلاحية)', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: query({
      status: str(20).optional(), scope: z.enum(['mine', 'all']).optional(), priority: priority.optional(), orderId: id.optional(), ruleKey: str(60).optional(),
      overdue: qBool.optional(), includeSnoozed: qBool.optional(), ...pageQuery,
    }),
    // lazily re-evaluates the automatic rules (throttled to once every couple of minutes) so the list is fresh even when the background worker is not running
    handler: async ({ ctx, input }) => { await ensureFreshTasks(ctx.db).catch(() => null); return listTasks(ctx, input); },
  }),
  route({
    method: 'GET', path: '/tasks/counts', tag: 'tasks', summary: 'عدد المهام المفتوحة والمتأخرة (شارة القائمة)', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    handler: async ({ ctx }) => { await ensureFreshTasks(ctx.db).catch(() => null); return taskCounts(ctx); },
  }),
  route({
    method: 'POST', path: '/tasks', tag: 'tasks', summary: 'إنشاء مهمة يدوية وإسنادها إلى موظف أو دور', auth: 'staff', perm: ['tasks.manage'], success: 201,
    input: body({
      title: str(200).min(2), description: str(2000).nullable().optional(), priority: priority.optional(), dueAt: instant.nullable().optional(),
      assigneeId: id.nullable().optional(), assigneeRole: str(40).nullable().optional(), orderId: id.nullable().optional(),
      shipmentId: id.nullable().optional(), customerId: id.nullable().optional(),
    }),
    handler: async ({ ctx, input }) => createTask(ctx, input),
  }),
  route({
    method: 'POST', path: '/tasks/run-rules', tag: 'tasks', summary: 'تشغيل قواعد المهام الآن', auth: 'staff', perm: ['tasks.manage'],
    handler: async ({ ctx }) => runRulesNow(ctx),
  }),
  route({
    method: 'GET', path: '/tasks/rules', tag: 'tasks', summary: 'قواعد المهام التلقائية ومعاملاتها', auth: 'staff', perm: ['tasks.manage', 'settings.manage'],
    handler: async ({ ctx }) => listRules(ctx),
  }),
  route({
    method: 'PATCH', path: '/tasks/rules/:key', tag: 'tasks', summary: 'تعديل قاعدة مهام (تفعيل/معاملات/دور مسؤول/أولوية)', auth: 'staff', perm: ['tasks.manage', 'settings.manage'],
    input: body({
      key: str(60), enabled: z.boolean().optional(), params: z.record(z.string(), z.number().min(0).max(3650)).optional(),
      assigneeRole: str(40).nullable().optional(), priority: priority.optional(),
    }),
    handler: async ({ ctx, input }) => { const { key, ...patch } = input; return updateRule(ctx, key, patch); },
  }),
  route({
    method: 'GET', path: '/tasks/:id/events', tag: 'tasks', summary: 'سجل أحداث المهمة', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: query({ id }), handler: async ({ ctx, input }) => getTaskEvents(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/tasks/:id/start', tag: 'tasks', summary: 'بدء العمل على مهمة', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: body({ id }), handler: async ({ ctx, input }) => startTask(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/tasks/:id/complete', tag: 'tasks', summary: 'إنجاز مهمة', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: body({ id, note: note.nullable().optional() }), handler: async ({ ctx, input }) => completeTask(ctx, input.id, input.note),
  }),
  route({
    method: 'POST', path: '/tasks/:id/dismiss', tag: 'tasks', summary: 'إهمال مهمة بسبب', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => dismissTask(ctx, input.id, input.reason),
  }),
  route({
    method: 'POST', path: '/tasks/:id/reopen', tag: 'tasks', summary: 'إعادة فتح مهمة', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: body({ id }), handler: async ({ ctx, input }) => reopenTask(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/tasks/:id/snooze', tag: 'tasks', summary: 'تأجيل مهمة حتى وقت محدد بسبب', auth: 'staff', perm: ['tasks.view_own', 'tasks.view_all', 'tasks.manage'],
    input: body({ id, until: instant, reason }), handler: async ({ ctx, input }) => snoozeTask(ctx, input.id, input.until, input.reason),
  }),
  route({
    method: 'POST', path: '/tasks/:id/assign', tag: 'tasks', summary: 'إسناد مهمة إلى موظف/دور', auth: 'staff', perm: ['tasks.manage'],
    input: body({ id, assigneeId: id.nullable(), role: str(40).nullable().optional() }), handler: async ({ ctx, input }) => assignTask(ctx, input.id, input.assigneeId, input.role),
  }),

  // ── exceptions (shortage / damage / delay / complaint …) ──
  route({
    method: 'GET', path: '/exceptions', tag: 'exceptions', summary: 'الاستثناءات والمشاكل المفتوحة على الطلبات', auth: 'staff', perm: ['exceptions.manage', 'orders.view_all', 'orders.view_assigned'],
    input: query({ status: str(20).optional(), type: exceptionType.optional(), orderId: id.optional(), q: str(100).optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => listExceptions(ctx, input),
  }),
  route({
    method: 'GET', path: '/exceptions/types', tag: 'exceptions', summary: 'أنواع الاستثناءات', auth: 'staff', handler: async () => EXCEPTION_TYPES,
  }),
  route({
    method: 'POST', path: '/exceptions', tag: 'exceptions', summary: 'فتح استثناء على طلب', auth: 'staff', perm: ['exceptions.manage'], success: 201,
    input: body({
      orderId: id, type: exceptionType, description: str(2000).min(3), orderItemId: id.nullable().optional(), packageId: id.nullable().optional(),
      shipmentId: id.nullable().optional(), qty: z.number().int().min(1).nullable().optional(), priority: priority.optional(),
    }),
    handler: async ({ ctx, input }) => openException(ctx, input),
  }),
  route({
    method: 'POST', path: '/exceptions/:id/resolve', tag: 'exceptions', summary: 'معالجة أو إهمال استثناء مع وصف الحل', auth: 'staff', perm: ['exceptions.manage'],
    input: body({ id, resolution: str(2000).min(3), dismiss: z.boolean().optional() }),
    handler: async ({ ctx, input }) => resolveException(ctx, input.id, { resolution: input.resolution, dismiss: input.dismiss }),
  }),
  route({
    method: 'POST', path: '/exceptions/:id/reopen', tag: 'exceptions', summary: 'إعادة فتح استثناء بسبب', auth: 'staff', perm: ['exceptions.manage'],
    input: body({ id, reason }), handler: async ({ ctx, input }) => reopenException(ctx, input.id, input.reason),
  }),

  // ── customer notifications (WhatsApp) ──
  route({
    method: 'GET', path: '/notifications', tag: 'notifications', summary: 'سجل رسائل العملاء (مجهّزة/مرسلة/فاشلة) مع رابط wa.me للإرسال اليدوي', auth: 'staff', perm: ['notifications.view', 'notifications.send'],
    input: query({ status: str(30).optional(), orderId: id.optional(), q: str(100).optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => listNotifications(ctx, input),
  }),
  route({
    method: 'GET', path: '/notifications/status', tag: 'notifications', summary: 'حالة مزود واتساب الآلي (هل هو مهيّأ؟)', auth: 'staff', perm: ['notifications.view', 'settings.manage'],
    handler: async ({ ctx }) => whatsappStatus(ctx),
  }),
  route({
    method: 'GET', path: '/notification-templates', tag: 'notifications', summary: 'قوالب رسائل واتساب', auth: 'staff', perm: ['notifications.view', 'notifications.send', 'settings.manage'],
    handler: async ({ ctx }) => listTemplates(ctx),
  }),
  route({
    method: 'PATCH', path: '/notification-templates/:key', tag: 'notifications', summary: 'تعديل نص قالب أو تفعيله', auth: 'staff', perm: ['settings.manage'],
    input: body({ key: str(60), bodyAr: str(1000).optional(), enabled: z.boolean().optional() }),
    handler: async ({ ctx, input }) => { const { key, ...patch } = input; return updateTemplate(ctx, key, patch); },
  }),
  route({
    method: 'POST', path: '/notifications/:id/confirm-sent', tag: 'notifications', summary: 'تأكيد الموظف أنه أرسل الرسالة فعلاً من واتساب الخاص به', auth: 'staff', perm: ['notifications.send'],
    input: body({ id }), handler: async ({ ctx, input }) => confirmSent(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/notifications/:id/retry', tag: 'notifications', summary: 'إعادة محاولة رسالة آلية فاشلة (يتطلب مزوداً مهيّأً)', auth: 'staff', perm: ['notifications.send'],
    input: body({ id }), handler: async ({ ctx, input }) => retryNotification(ctx, input.id),
  }),
  route({
    method: 'POST', path: '/notifications/:id/cancel', tag: 'notifications', summary: 'إلغاء رسالة لم تُرسَل', auth: 'staff', perm: ['notifications.send'],
    input: body({ id }), handler: async ({ ctx, input }) => cancelNotification(ctx, input.id),
  }),
];
