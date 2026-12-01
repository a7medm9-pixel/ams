import { z } from 'zod';
import { uuidRe } from '../common';

/**
 * Shared input building blocks. Every request body / query string is validated with Zod before a service runs
 * (the services re-validate business rules; this layer guarantees shapes and rejects unknown fields).
 */
export const id = z.string().regex(uuidRe, 'معرّف غير صالح');
export const idNull = id.nullable();

/** Money / quantity as the client sends it: a JSON number or a decimal string (never a locale-formatted value). */
export const money = z.union([z.number().finite(), z.string().regex(/^-?\d{1,15}(\.\d{1,8})?$/, 'مبلغ غير صالح')]);
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاريخ غير صالح (YYYY-MM-DD)');
export const instant = z
  .string()
  .max(40)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'تاريخ/وقت غير صالح');
export const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'شهر غير صالح (YYYY-MM)');
export const currency = z.string().regex(/^[A-Z]{3}$/, 'رمز عملة غير صالح');
export const country = z.string().regex(/^[A-Z]{2}$/, 'رمز دولة غير صالح');
export const str = (max = 500) => z.string().trim().max(max);
export const reason = z.string().trim().min(3, 'السبب مطلوب (3 أحرف على الأقل)').max(1000);
export const note = z.string().trim().max(2000);
export const version = z.number().int().min(0);
export const shippingMethod = z.enum(['fast', 'slow']);
export const serviceType = z.enum(['retail', 'wholesale', 'shipping_only']);
export const priority = z.enum(['low', 'normal', 'high', 'urgent']);
export const idempotencyKey = z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_\-:.]+$/, 'مفتاح تكرار غير صالح');

// ── query-string types (values arrive as strings) ──
export const qInt = z.coerce.number().int();
export const qBool = z.union([z.boolean(), z.stringbool()]);
export const csv = z
  .string()
  .max(4000)
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean));
export const idList = z.array(id).min(1).max(500);

export const pageQuery = {
  page: qInt.min(1).max(100000).optional(),
  pageSize: qInt.min(1).max(200).optional(),
  sort: z.string().max(40).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
};

/** Mutating requests reject unknown keys (a typo must not be silently ignored); reads ignore extras such as cache-busters. */
export const body = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);
export const query = <T extends z.ZodRawShape>(shape: T) => z.object(shape);

export const none = z.strictObject({});
export const byId = z.strictObject({ id });
