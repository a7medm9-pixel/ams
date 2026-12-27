import type { Queryable } from '../db';
import { ALL_PERMISSION_KEYS, PERMISSIONS, ROLE_PRESETS } from '../rbac/catalog';
import { DEFAULT_TIERS } from '../finance/commission';

/** Default expense categories (editable from the admin UI). suggested_owner only pre-fills the form — the user decides. */
export const EXPENSE_CATEGORIES: { key: string; name: string; owner: 'order' | 'shipment' | 'general'; /** deducted from the commission basis of China orders */ deduct?: boolean }[] = [
  { key: 'intl_shipping', name: 'شحن دولي', owner: 'shipment', deduct: true },
  { key: 'customs', name: 'جمارك وتخليص', owner: 'shipment', deduct: true },
  { key: 'origin_handling', name: 'مناولة وتحميل في بلد المنشأ', owner: 'shipment' },
  { key: 'packaging', name: 'تغليف وتعبئة', owner: 'shipment' },
  { key: 'domestic_shipping', name: 'شحن محلي من المورد إلى المستودع', owner: 'order', deduct: true },
  { key: 'supplier_fees', name: 'رسوم المورد/المنصة', owner: 'order' },
  { key: 'transfer_fees', name: 'عمولات تحويل وصرف', owner: 'order' },
  { key: 'local_delivery', name: 'أجور توصيل محلي', owner: 'order', deduct: true },
  { key: 'goods_loss', name: 'خسارة بضاعة (فقدان/تلف)', owner: 'order' },
  { key: 'storage', name: 'تخزين', owner: 'shipment' },
  { key: 'salaries', name: 'رواتب', owner: 'general' },
  { key: 'rent', name: 'إيجارات', owner: 'general' },
  { key: 'advertising', name: 'إعلانات وتسويق', owner: 'general' },
  { key: 'software', name: 'اشتراكات وبرمجيات', owner: 'general' },
  { key: 'other', name: 'أخرى', owner: 'general' },
];

export const TASK_RULES: { key: string; name: string; description: string; params: Record<string, unknown>; role: string | null; priority: string }[] = [
  { key: 'draft_stale', name: 'مسودة طلب لم تُؤكَّد', description: 'مسودة مضى عليها أكثر من المدة المحددة دون تأكيد', params: { hours: 24 }, role: 'sales', priority: 'normal' },
  { key: 'deposit_overdue', name: 'عربون متأخر', description: 'طلب بانتظار العربون لأكثر من المدة المحددة', params: { hours: 48 }, role: 'sales', priority: 'high' },
  { key: 'consent_pending', name: 'طلب ينتظر موافقة الزبون', description: 'طلب لم يوافق عليه الزبون بعد، أو تغيّر بعد موافقته، لأكثر من المدة المحددة', params: { hours: 24 }, role: 'sales', priority: 'normal' },
  { key: 'consent_changes', name: 'الزبون طلب تعديلاً على الطلب', description: 'كتب الزبون ملاحظة على رابط الموافقة بدلاً من الموافقة', params: {}, role: 'sales', priority: 'high' },
  { key: 'ready_to_purchase', name: 'طلب جاهز للشراء', description: 'طلب مؤكد ولم يُسجَّل له شراء (0 = فور التأكيد)', params: { hours: 0 }, role: 'purchasing', priority: 'high' },
  { key: 'supplier_late', name: 'تأخر وصول طلب من المورد', description: 'مشتريات تجاوزت تاريخ الوصول المتوقع', params: { graceDays: 0 }, role: 'purchasing', priority: 'high' },
  { key: 'package_unassigned', name: 'طرد بلا شحنة', description: 'طرد في المستودع ولم يُضَف إلى شحنة', params: { days: 3 }, role: 'logistics', priority: 'normal' },
  { key: 'package_needs_matching', name: 'طرد يحتاج مطابقة', description: 'طرد استُلم دون ربطه بطلب', params: {}, role: 'warehouse', priority: 'high' },
  { key: 'shipment_eta_passed', name: 'شحنة تجاوزت الوصول المتوقع', description: 'شحنة لم تصل رغم تجاوز تاريخ الوصول المتوقع', params: { graceDays: 1 }, role: 'logistics', priority: 'high' },
  { key: 'ready_not_assigned', name: 'طلب جاهز للتسليم دون إسناد', description: 'طرود جاهزة للتسليم ولم تُسند لمندوب', params: { hours: 24 }, role: 'logistics', priority: 'high' },
  { key: 'balance_after_delivery', name: 'رصيد مستحق بعد التسليم', description: 'طلب مُسلَّم وبقي عليه مبلغ غير مدفوع', params: { days: 2 }, role: 'accountant', priority: 'high' },
  { key: 'payment_pending_approval', name: 'دفعات بانتظار الاعتماد', description: 'دفعات مسجلة ولم تُعتمد', params: { hours: 24 }, role: 'accountant', priority: 'normal' },
  { key: 'box_payment_unconfirmed', name: 'دفعة زبون لم يؤكّد الصندوق استلامها', description: 'دفعة سُجّلت على صندوق ولم يجب حامله بعد المدة المحددة، أو أجاب أنها لم تصل', params: { hours: 24 }, role: 'accountant', priority: 'high' },
  { key: 'courier_unsettled', name: 'مبالغ مندوب غير مسوّاة', description: 'مبالغ محصّلة لدى مندوب لم تُسوَّ مع المحاسب', params: { days: 2 }, role: 'accountant', priority: 'high' },
  { key: 'cash_send_unconfirmed', name: 'مبلغ مرسل للكاشير لم يؤكَّد استلامه', description: 'مبلغ أرسلته الإدارة لحامل صندوق ولم يؤكّد استلامه بعد المدة المحددة، أو أبلغ عن مشكلة فيه', params: { hours: 24 }, role: 'accountant', priority: 'high' },
  { key: 'shipment_unclosed', name: 'شحنة مستلمة بلا إغلاق مالي', description: 'شحنة استُلمت ولم تُغلق ماليًا', params: { days: 7 }, role: 'accountant', priority: 'normal' },
  { key: 'open_exception', name: 'حالة استثنائية مفتوحة', description: 'استثناء مفتوح لأكثر من المدة المحددة', params: { hours: 24 }, role: 'sales', priority: 'urgent' },
  { key: 'failed_delivery', name: 'محاولة تسليم فاشلة', description: 'تسليم فشل ويحتاج إعادة جدولة', params: {}, role: 'logistics', priority: 'high' },
  { key: 'feedback_request', name: 'طلب تقييم من العميل', description: 'طلب مُسلَّم بانتظار إرسال رابط التقييم', params: { days: 1 }, role: 'sales', priority: 'low' },
];

export const NOTIFICATION_TEMPLATES: { key: string; name: string; event: string; body: string }[] = [
  { key: 'order_received', name: 'استلام الطلب', event: 'order.received', body: 'مرحباً {customer_name}، استلمنا طلبك رقم {order_ref}. يمكنك متابعة حالته من الرابط: {tracking_url}' },
  { key: 'order_approval', name: 'موافقة الزبون على الطلب', event: 'order.approval', body: 'مرحباً {customer_name}، جهّزنا طلبك رقم {order_ref}. افتح الرابط لتراجع المنتجات والأسعار وتقرأ سياسة الطلب والاسترجاع، ثم وافق لنبدأ بتنفيذه: {tracking_url}' },
  { key: 'deposit_request', name: 'طلب العربون', event: 'order.awaiting_deposit', body: 'مرحباً {customer_name}، لتأكيد طلبك {order_ref} نرجو دفع العربون ({deposit_amount}). رابط المتابعة: {tracking_url}' },
  { key: 'order_confirmed', name: 'تأكيد الطلب', event: 'order.confirmed', body: 'تم تأكيد طلبك {order_ref}. سنبدأ بتنفيذه ونوافيك بكل جديد: {tracking_url}' },
  { key: 'order_purchased', name: 'تم الشراء', event: 'order.purchased', body: 'تم شراء منتجات طلبك {order_ref}. تابع الحالة: {tracking_url}' },
  { key: 'arrived_origin', name: 'وصول إلى المستودع', event: 'order.origin_received', body: 'وصلت منتجات طلبك {order_ref} إلى مستودعنا. {tracking_url}' },
  { key: 'shipment_departed', name: 'مغادرة الشحنة', event: 'order.international_transit', body: 'غادرت منتجات طلبك {order_ref} نحو سوريا. {tracking_url}' },
  { key: 'arrived_destination', name: 'وصول إلى دمشق', event: 'order.destination_received', body: 'وصل طلبك {order_ref} إلى مستودع دمشق. سنتواصل معك لتحديد موعد التسليم. {tracking_url}' },
  { key: 'out_for_delivery', name: 'خرج للتوصيل', event: 'order.out_for_delivery', body: 'طلبك {order_ref} خرج للتوصيل. المبلغ المطلوب عند التسليم: {amount_due}. {tracking_url}' },
  { key: 'delivered', name: 'تم التسليم', event: 'order.delivered', body: 'تم تسليم طلبك {order_ref}. شكراً لثقتك بنا! يسعدنا تقييمك: {feedback_url}' },
  { key: 'delay_notice', name: 'إشعار تأخير', event: 'order.delay', body: 'نعتذر عن تأخر طلبك {order_ref}. الموعد المتوقع الجديد: {eta}. {tracking_url}' },
  { key: 'balance_reminder', name: 'تذكير بالرصيد', event: 'order.balance', body: 'تذكير: المتبقي على طلبك {order_ref} هو {remaining}. شكراً لك.' },
];

export const SYSTEM_WAREHOUSES = [
  { code: 'WH-AE', name: 'مستودع الإمارات', country: 'AE', city: 'دبي', kind: 'origin' },
  { code: 'WH-CN', name: 'مستودع الصين', country: 'CN', city: null, kind: 'origin' },
  { code: 'WH-SY', name: 'مستودع دمشق', country: 'SY', city: 'دمشق', kind: 'destination' },
] as const;

/**
 * Idempotent base data: permissions, system roles, expense categories, task rules, notification templates,
 * base warehouses and a DRAFT (unapproved) commission policy with the reference tiers.
 * No company data, no users, no secrets.
 */
export async function seedBase(q: Queryable) {
  for (const p of PERMISSIONS) {
    await q.query(
      `INSERT INTO permissions(key, module, label_ar, sensitive) VALUES ($1,$2,$3,$4)
       ON CONFLICT (key) DO UPDATE SET module = EXCLUDED.module, label_ar = EXCLUDED.label_ar, sensitive = EXCLUDED.sensitive`,
      [p.key, p.module, p.label, !!p.sensitive],
    );
  }
  for (const r of ROLE_PRESETS) {
    const row = (
      await q.query<{ id: string; created: boolean }>(
        `INSERT INTO roles(key, name_ar, description, is_system) VALUES ($1,$2,$3,true)
         ON CONFLICT (key) DO UPDATE SET is_system = true RETURNING id, (xmax = 0) AS created`,
        [r.key, r.name, r.description],
      )
    ).rows[0];
    // Presets are applied only when the role is first created; later customisation by admins is preserved.
    if (row.created) {
      const perms = r.key === 'admin' ? ALL_PERMISSION_KEYS : r.permissions;
      for (const k of perms) {
        await q.query('INSERT INTO role_permissions(role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING', [row.id, k]);
      }
    }
  }
  // The admin role always keeps every permission (new permissions added by upgrades are granted automatically).
  await q.query(
    `INSERT INTO role_permissions(role_id, permission_key)
     SELECT r.id, p.key FROM roles r CROSS JOIN permissions p WHERE r.key = 'admin' ON CONFLICT DO NOTHING`,
  );
  let i = 0;
  for (const c of EXPENSE_CATEGORIES) {
    await q.query(
      `INSERT INTO expense_categories(key, name_ar, suggested_owner, sort, deduct_from_commission) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (key) DO NOTHING`,
      [c.key, c.name, c.owner, i++, !!c.deduct],
    );
  }
  for (const t of TASK_RULES) {
    await q.query(
      `INSERT INTO task_rules(key, name_ar, description, params, assignee_role, priority) VALUES ($1,$2,$3,$4::jsonb,$5,$6)
       ON CONFLICT (key) DO NOTHING`,
      [t.key, t.name, t.description, JSON.stringify(t.params), t.role, t.priority],
    );
  }
  for (const n of NOTIFICATION_TEMPLATES) {
    await q.query(
      `INSERT INTO notification_templates(key, name_ar, event_key, body_ar) VALUES ($1,$2,$3,$4) ON CONFLICT (key) DO NOTHING`,
      [n.key, n.name, n.event, n.body],
    );
  }
  for (const w of SYSTEM_WAREHOUSES) {
    await q.query(
      `INSERT INTO warehouses(code, name, country, city, kind) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (code) DO NOTHING`,
      [w.code, w.name, w.country, w.city, w.kind],
    );
  }
  const hasPolicy = (await q.query('SELECT 1 FROM commission_policies LIMIT 1')).rowCount > 0;
  if (!hasPolicy) {
    await q.query(
      `INSERT INTO commission_policies(name, effective_from, calc_method, eligibility, tiers, status, notes, deduct_cn_costs)
       VALUES ($1, CURRENT_DATE, 'whole', 'delivered', $2::jsonb, 'draft', $3, true)`,
      [
        'سياسة العمولة المرجعية',
        JSON.stringify(DEFAULT_TIERS),
        'نسبة موحّدة 20% لكل الشرائح، وتُخصم تكاليف الشحن والجمارك والتوصيل لطلبات مستودع الصين. تبدأ مسودة وتحتاج اعتماد الإدارة قبل احتساب كشف نهائي منها؛ أي احتساب قبل الاعتماد يُوسَم «تقديري — غير معتمد».',
      ],
    );
  }
}
