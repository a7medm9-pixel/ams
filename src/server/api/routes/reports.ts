import { z } from 'zod';
import { config } from '../../env';
import { badRequest } from '../../errors';
import {
  commitImport, createImport, getImport, IMPORT_FIELDS, IMPORT_KINDS, importErrorRows, listImportRows, listImports, setImportMapping, validateImport,
} from '../../imports';
import { EXPORT_FORMATS, exportCatalog, runExport, tableToCsv, type ExportFormat } from '../../exports';
import {
  cashFlowReport, companyPnlReport, customersReport, dashboard, employeesReport, expensesReport, receivablesReport, shipmentsReport,
} from '../../reports';
import { Binary, route, type AnyRoute } from '../core';
import { body, country, day, id, pageQuery, qInt, query, serviceType, str } from '../schema';

const period = { from: day.nullable().optional(), to: day.nullable().optional(), country: country.nullable().optional(), service: serviceType.nullable().optional(), salesId: id.nullable().optional() };

export const reportRoutes: AnyRoute[] = [
  route({
    method: 'GET', path: '/reports/dashboard', tag: 'reports', summary: 'لوحة المؤشرات: كل مؤشر يذكر أساس تاريخه وهل هو مؤقت', auth: 'staff', perm: ['dashboard.view', 'dashboard.finance'],
    input: query(period), handler: async ({ ctx, input }) => dashboard(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/pnl', tag: 'reports', summary: 'ربح الشركة: المبيعات − التكلفة − المصاريف المباشرة − العمولات − المصاريف العامة (الاعتراف عند التسليم)', auth: 'staff', perm: ['reports.finance'],
    input: query(period), handler: async ({ ctx, input }) => companyPnlReport(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/shipments', tag: 'reports', summary: 'تقرير الشحنات: تكلفة ورسوم وربح كل شحنة (التكاليف المجمّعة لا تُقسَّم على الطلبات)', auth: 'staff', perm: ['reports.finance'],
    input: query({ ...period, status: str(40).optional(), financialStatus: str(40).optional(), costMethod: str(20).optional(), shippingMethod: str(20).optional(), ...pageQuery }),
    handler: async ({ ctx, input }) => shipmentsReport(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/employees', tag: 'reports', summary: 'أداء الموظفين (مبيعات/ربح/عمولات)', auth: 'staff', perm: ['reports.finance', 'reports.view'],
    input: query(period), handler: async ({ ctx, input }) => employeesReport(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/customers', tag: 'reports', summary: 'تقرير العملاء', auth: 'staff', perm: ['reports.view', 'reports.finance'],
    input: query(period), handler: async ({ ctx, input }) => customersReport(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/expenses', tag: 'reports', summary: 'تقرير المصاريف حسب الفئة والمالك', auth: 'staff', perm: ['reports.finance'],
    input: query(period), handler: async ({ ctx, input }) => expensesReport(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/cashflow', tag: 'reports', summary: 'التدفق النقدي', auth: 'staff', perm: ['reports.finance'],
    input: query(period), handler: async ({ ctx, input }) => cashFlowReport(ctx, input),
  }),
  route({
    method: 'GET', path: '/reports/receivables', tag: 'reports', summary: 'الذمم المستحقة على العملاء', auth: 'staff', perm: ['reports.finance'],
    input: query({ limit: qInt.min(1).max(500).optional() }), handler: async ({ ctx, input }) => receivablesReport(ctx, input),
  }),

  // ── exports (same services and permissions as the screens; csv / xlsx / pdf) ──
  route({
    method: 'GET', path: '/exports', tag: 'exports', summary: 'مجموعات البيانات القابلة للتصدير لهذا المستخدم والصيغ المتاحة', auth: 'staff', perm: ['exports.run'],
    handler: async ({ ctx }) => ({ datasets: exportCatalog(ctx), formats: EXPORT_FORMATS }),
  }),
  route({
    method: 'GET', path: '/exports/:dataset', tag: 'exports', summary: 'تنزيل ملف تصدير بنفس فلاتر الشاشة (csv/xlsx/pdf) — يُسجَّل في سجل العمليات', auth: 'staff', perm: ['exports.run'], binary: true,
    rate: { bucket: 'export', limit: 30, windowSec: 600, by: 'user' },
    input: z.looseObject({ dataset: str(40).min(1), format: z.string().max(10).default('csv') }),
    handler: async ({ ctx, input }) => {
      const { dataset, format, ...filters } = input as Record<string, unknown> & { dataset: string; format: string };
      if (!EXPORT_FORMATS.includes(format as ExportFormat)) throw badRequest('INVALID_FORMAT', 'الصيغ المدعومة: csv أو xlsx أو pdf');
      const clean = Object.fromEntries(Object.entries(filters).filter(([, v]) => typeof v === 'string'));
      const r = await runExport(ctx, dataset, format as ExportFormat, clean);
      return new Binary(r.buffer, r.contentType, r.filename, 'attachment', { 'x-export-rows': String(r.rows) });
    },
  }),

  // ── imports (upload → map columns → validate (dry run) → commit; each step is explicit) ──
  route({
    method: 'GET', path: '/imports/meta', tag: 'imports', summary: 'أنواع الاستيراد وحقولها', auth: 'staff', perm: ['imports.manage'],
    handler: async () => ({ kinds: IMPORT_KINDS, fields: IMPORT_FIELDS }),
  }),
  route({
    method: 'GET', path: '/imports', tag: 'imports', summary: 'دفعات الاستيراد', auth: 'staff', perm: ['imports.manage'],
    input: query({ ...pageQuery }), handler: async ({ ctx, input }) => listImports(ctx, input),
  }),
  route({
    method: 'POST', path: '/imports', tag: 'imports', summary: 'رفع ملف Excel/CSV واقتراح ربط الأعمدة (لا يُنشأ شيء بعد)', auth: 'staff', perm: ['imports.manage'], success: 201, body: 'multipart',
    rate: { bucket: 'import-upload', limit: 20, windowSec: 600, by: 'user' },
    input: query({ kind: z.enum(['orders', 'payments', 'expenses', 'followup']), sheet: str(80).optional() }),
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
      if (file.size > config.maxUploadBytes) throw badRequest('FILE_TOO_LARGE', `حجم الملف يتجاوز ${Math.round(config.maxUploadBytes / 1048576)}MB`);
      return createImport(ctx, { kind: input.kind, filename: file.name, buffer: Buffer.from(await file.arrayBuffer()), sheet: input.sheet ?? null });
    },
  }),
  route({
    method: 'GET', path: '/imports/:id', tag: 'imports', summary: 'حالة دفعة استيراد والربط والإحصاءات', auth: 'staff', perm: ['imports.manage'],
    input: query({ id }), handler: async ({ ctx, input }) => getImport(ctx, input.id),
  }),
  route({
    method: 'PUT', path: '/imports/:id/mapping', tag: 'imports', summary: 'تأكيد ربط الأعمدة وخيارات الاستيراد (يعيد ضبط أي تحقق سابق)', auth: 'staff', perm: ['imports.manage'],
    input: body({ id, mapping: z.record(z.string(), z.string().nullable()), options: z.record(z.string(), z.unknown()).optional() }),
    handler: async ({ ctx, input }) => setImportMapping(ctx, input.id, { mapping: input.mapping, options: input.options }),
  }),
  route({
    method: 'POST', path: '/imports/:id/validate', tag: 'imports', summary: 'تحقق تجريبي: يبيّن الصالح/الخطأ/المكرر دون إنشاء أي سجل', auth: 'staff', perm: ['imports.manage'],
    input: body({ id }), handler: async ({ ctx, input }) => validateImport(ctx, input.id),
  }),
  route({
    method: 'GET', path: '/imports/:id/rows', tag: 'imports', summary: 'صفوف الدفعة ونتيجة التحقق لكل صف', auth: 'staff', perm: ['imports.manage'],
    input: query({ id, status: str(20).optional(), ...pageQuery }), handler: async ({ ctx, input }) => listImportRows(ctx, input.id, input),
  }),
  route({
    method: 'GET', path: '/imports/:id/errors', tag: 'imports', summary: 'تنزيل الصفوف المرفوضة/المكررة (CSV) مع سبب كل صف', auth: 'staff', perm: ['imports.manage'], binary: true,
    input: query({ id }),
    handler: async ({ ctx, input }) => {
      const e = await importErrorRows(ctx, input.id);
      return new Binary(tableToCsv(e.headers, e.rows), 'text/csv; charset=utf-8', `import-errors-${input.id.slice(0, 8)}.csv`);
    },
  }),
  route({
    method: 'POST', path: '/imports/:id/commit', tag: 'imports', summary: 'اعتماد الاستيراد (مرة واحدة فقط؛ إعادة رفع نفس الملف لا تكرر السجلات)', auth: 'staff', perm: ['imports.manage'],
    input: body({ id, skipInvalid: z.boolean().optional() }), handler: async ({ ctx, input }) => commitImport(ctx, input.id, { skipInvalid: input.skipInvalid }),
  }),
];

