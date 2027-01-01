import { z } from 'zod';
import { DEFAULT_CUSTOMER_POLICY } from './policy-text';

/**
 * Typed settings registry. Defaults live here; overrides live in the `settings` table and are editable
 * from /app/settings — no code change needed (spec: commercial policies must not be hard-coded).
 */
export type SettingType = 'string' | 'text' | 'number' | 'boolean' | 'list' | 'json' | 'enum';
export interface SettingDef<T = unknown> {
  key: string;
  group: string;
  label: string;
  description?: string;
  type: SettingType;
  default: T;
  schema: z.ZodType<T>;
  options?: string[]; // enum
  sensitive?: boolean;
}

function def<T>(d: Omit<SettingDef<T>, 'default'> & { default: T }): SettingDef<T> {
  return d;
}

const str = z.string().max(500);
const SY_GOVERNORATES = [
  'دمشق', 'ريف دمشق', 'حلب', 'حمص', 'حماة', 'اللاذقية', 'طرطوس', 'إدلب', 'دير الزور', 'الرقة', 'الحسكة', 'درعا', 'السويداء', 'القنيطرة',
];

export const SETTING_DEFS = [
  // ── customer statement / invoice ──
  def({
    key: 'invoice.footer_text', group: 'كشف حساب الطلب (PDF)', label: 'نص أسفل كشف الحساب',
    description: 'يُطبع أسفل كل صفحة. الافتراضي ينص على أن الوثيقة تشغيلية وليست فاتورة ضريبية؛ غيّره بما يوافق أنظمتكم المحلية.',
    type: 'text', default: 'وثيقة تشغيلية لبيان حساب الطلب — ليست فاتورة ضريبية.', schema: z.string().max(300),
  }),
  def({
    key: 'invoice.payment_instructions', group: 'كشف حساب الطلب (PDF)', label: 'تعليمات الدفع (اختياري)',
    description: 'تظهر عند وجود رصيد مستحق على العميل، مثل طريقة التحويل أو مواعيد الدفع.',
    type: 'text', default: '', schema: z.string().max(500),
  }),

  // ── company / brand ──
  def({ key: 'company.name', group: 'الشركة والهوية', label: 'اسم الشركة', type: 'string', default: 'AS GROUP', schema: str.min(1) }),
  def({ key: 'company.tagline', group: 'الشركة والهوية', label: 'العبارة التسويقية', type: 'string', default: 'طلباتك أقرب إليك', schema: str }),
  def({ key: 'company.whatsapp_number', group: 'الشركة والهوية', label: 'رقم واتساب الرسمي (بصيغة دولية بدون +)', description: 'مثال: 963933000000 — يُعتمد لزر التواصل في البوابة', type: 'string', default: '', schema: z.string().regex(/^\d{8,15}$/).or(z.literal('')) }),
  def({ key: 'company.support_text', group: 'الشركة والهوية', label: 'نص الدعم في البوابة', type: 'text', description: 'يظهر في الصفحة الرئيسية وصفحة التتبع. اجعله عاماً (لا يذكر واتساب) ما لم يُضبط رقم واتساب الرسمي، لأن زر واتساب لا يظهر بدون الرقم.', default: 'للاستفسار عن طلبك تواصل معنا واذكر رقم الطلب.', schema: z.string().max(1000) }),
  def({ key: 'brand.primary', group: 'الشركة والهوية', label: 'اللون الأساسي (كحلي)', type: 'string', default: '#10243B', schema: z.string().regex(/^#[0-9a-fA-F]{6}$/) }),
  def({ key: 'brand.accent', group: 'الشركة والهوية', label: 'لون التمييز (ذهبي)', type: 'string', default: '#C6A469', schema: z.string().regex(/^#[0-9a-fA-F]{6}$/) }),
  def({ key: 'locale.default_timezone', group: 'الشركة والهوية', label: 'المنطقة الزمنية الافتراضية للموظفين الجدد', type: 'enum', options: ['Asia/Damascus', 'Asia/Dubai', 'Asia/Shanghai'], default: 'Asia/Damascus', schema: z.enum(['Asia/Damascus', 'Asia/Dubai', 'Asia/Shanghai']) }),

  // ── orders ──
  def({ key: 'orders.sources', group: 'الطلبات', label: 'مصادر الطلب', type: 'list', default: ['whatsapp', 'instagram', 'facebook', 'phone', 'walk_in', 'website', 'other'], schema: z.array(z.string().min(1).max(40)).min(1) }),
  def({ key: 'orders.purchase_countries', group: 'الطلبات', label: 'بلدان الشراء (رمز ISO)', type: 'list', default: ['AE', 'CN', 'US', 'TR'], schema: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1) }),
  def({ key: 'orders.governorates', group: 'الطلبات', label: 'المحافظات', type: 'list', default: SY_GOVERNORATES, schema: z.array(z.string().min(1).max(60)).min(1) }),
  def({ key: 'orders.default_deposit_ratio', group: 'الطلبات', label: 'نسبة العربون المقترحة (غير ملزمة)', description: 'العربون مرن؛ هذه نسبة مقترحة فقط (0.3333 = الثلث)', type: 'number', default: 0.3333, schema: z.number().min(0).max(1) }),
  def({ key: 'orders.require_deposit_to_confirm', group: 'الطلبات', label: 'انتظار تأكيد العربون قبل الشراء', description: 'إذا أُوقف، ينتقل الطلب إلى المشتريات فور موافقة الزبون، ويبقى تأكيد استلام العربون عند حامل الصندوق. إذا فُعّل، ينتظر الطلب اعتماد العربون.', type: 'boolean', default: false, schema: z.boolean() }),
  def({ key: 'orders.sales_discount_limit_pct', group: 'الطلبات', label: 'حد الخصم الذي يمكن للمبيعات تطبيقه دون اعتماد (% من قيمة الطلب)', type: 'number', default: 0, schema: z.number().min(0).max(100) }),
  def({ key: 'orders.allow_edit_after_purchase', group: 'الطلبات', label: 'السماح بتعديل كميات/أسعار البنود بعد الشراء', type: 'boolean', default: false, schema: z.boolean() }),

  // ── the customer's approval before the order goes ahead ──
  def({
    key: 'orders.require_customer_consent', group: 'موافقة الزبون والسياسة', label: 'اشتراط موافقة الزبون قبل تأكيد الطلب', type: 'boolean', default: true, schema: z.boolean(),
    description: 'يفتح الزبون رابط طلبه، يراجع المنتجات والأسعار، يقرأ السياسة ويوافق. لا يُؤكَّد الطلب ولا يُشترى قبل ذلك إلا باستثناء من الإدارة مع السبب، وأي تغيير لاحق في المنتجات أو الكميات أو الأسعار يحتاج موافقة جديدة.',
  }),
  def({
    key: 'orders.customer_policy', group: 'موافقة الزبون والسياسة', label: 'نص سياسة الطلب والاسترجاع', type: 'text', default: DEFAULT_CUSTOMER_POLICY, schema: z.string().trim().min(20).max(20000),
    description: 'النص الذي يقرأه الزبون ويوافق عليه. ابدأ العنوان برقم وقوس مثل «1)» والنقطة بنجمة «*». تعديله يسري على الموافقات الجديدة فقط، ويبقى مع كل موافقة سابقة النص الذي وافق عليه الزبون.',
  }),

  // ── finance ──
  def({ key: 'finance.currencies', group: 'المالية', label: 'العملات المفعّلة', type: 'list', default: ['USD', 'AED', 'SYP', 'CNY'], schema: z.array(z.string().regex(/^[A-Z]{3}$/)).min(1) }),
  def({ key: 'finance.payment_methods', group: 'المالية', label: 'طرق الدفع', type: 'list', default: ['cash', 'bank_transfer', 'exchange_office', 'mobile_wallet', 'card', 'other'], schema: z.array(z.string().min(1).max(40)).min(1) }),
  def({ key: 'finance.segregation_of_duties', group: 'المالية', label: 'الفصل بين الصلاحيات: لا يعتمد الموظف دفعة/مصروفاً سجّله بنفسه', description: 'يُنصح بتفعيله قبل التشغيل الحقيقي', type: 'boolean', default: false, schema: z.boolean() }),
  def({ key: 'finance.allocation_basis', group: 'المالية', label: 'أساس توزيع خصم/مصروف طلب على أجزائه', description: 'لا يُستخدم لتوزيع شحن الإمارات المشترك على الطلبات', type: 'enum', options: ['sell_value', 'quantity'], default: 'sell_value', schema: z.enum(['sell_value', 'quantity']) }),
  def({ key: 'finance.volumetric_divisor', group: 'المالية', label: 'قاسم الوزن الحجمي (سم³/كغ)', type: 'number', default: 5000, schema: z.number().min(1000).max(10000) }),
  def({ key: 'finance.auto_approve_collection_on_settlement', group: 'المالية', label: 'اعتماد القبض تلقائياً عند اكتمال تسويته', type: 'boolean', default: true, schema: z.boolean() }),
  def({ key: 'finance.usd_decimals', group: 'المالية', label: 'عدد خانات الدولار العشرية', type: 'number', default: 2, schema: z.number().int().min(2).max(4), sensitive: true }),

  // ── logistics ──
  def({
    key: 'logistics.default_cost_method_by_country', group: 'اللوجستيات', label: 'طريقة احتساب تكلفة الشحنة الافتراضية حسب بلد المنشأ',
    description: 'grouped = تكاليف مشتركة بين الطلبات داخل الشحنة؛ individual = تكاليف كل طلب مستقلة. يمكن تغييرها لكل شحنة عند إنشائها.',
    type: 'json', default: { AE: 'grouped', CN: 'individual' } as Record<string, 'grouped' | 'individual' | 'mixed'>,
    schema: z.record(z.string().regex(/^[A-Z]{2}$/), z.enum(['grouped', 'individual', 'mixed'])),
  }),
  def({ key: 'logistics.carriers', group: 'اللوجستيات', label: 'شركات الشحن / الناقلين (اقتراحات للإدخال)', type: 'list', default: [] as string[], schema: z.array(z.string().min(1).max(80)) }),
  def({
    key: 'logistics.delivery_failure_reasons', group: 'اللوجستيات', label: 'أسباب فشل التوصيل / الإرجاع (قائمة اقتراحات للمندوب)',
    description: 'تظهر للمندوب عند تسجيل فشل أو إرجاع؛ يمكنه أيضاً كتابة سبب آخر.',
    type: 'list', default: ['العميل غير متواجد', 'لا يردّ على الهاتف', 'العنوان غير واضح', 'طلب التأجيل', 'رفض الاستلام', 'المبلغ غير جاهز', 'تعذّر الوصول إلى العنوان'], schema: z.array(z.string().min(1).max(120)).max(30),
  }),

  // ── labels ──
  def({ key: 'labels.width_mm', group: 'ملصقات الطرود', label: 'عرض الملصق (مم)', description: 'المقاس الشائع للطابعات الحرارية: 100×150 مم', type: 'number', default: 100, schema: z.number().min(50).max(210) }),
  def({ key: 'labels.height_mm', group: 'ملصقات الطرود', label: 'ارتفاع الملصق (مم)', type: 'number', default: 150, schema: z.number().min(50).max(297) }),
  def({
    key: 'labels.allow_customer_info', group: 'ملصقات الطرود', label: 'السماح بطباعة اسم العميل وهاتفه على الملصق',
    description: 'مغلق افتراضياً. حتى عند تفعيله لا تُطبع بيانات العميل إلا لمن يملك صلاحية «طباعة اسم العميل وهاتفه على الملصق» ومع ذكر سبب تشغيلي يُسجَّل في سجل التدقيق.',
    type: 'boolean', default: false, schema: z.boolean(), sensitive: true,
  }),
  def({ key: 'labels.footer_text', group: 'ملصقات الطرود', label: 'نص أسفل الملصق (اختياري)', type: 'string', default: '', schema: z.string().max(80) }),

  // ── tracking ──
  def({ key: 'tracking.eta_window_days_fast', group: 'التتبع والمواعيد', label: 'نافذة الوصول التقديرية — شحن سريع (± أيام)', type: 'number', default: 3, schema: z.number().int().min(0).max(60) }),
  def({ key: 'tracking.eta_window_days_slow', group: 'التتبع والمواعيد', label: 'نافذة الوصول التقديرية — شحن بطيء (± أيام)', type: 'number', default: 10, schema: z.number().int().min(0).max(120) }),
  def({
    key: 'tracking.show_item_names',
    group: 'التتبع والمواعيد',
    label: 'إظهار أسماء المنتجات في صفحة التتبع العامة',
    type: 'boolean',
    default: false,
    schema: z.boolean(),
    description: 'معطّل افتراضياً: الرابط العام يعرض «منتج ١، منتج ٢…» مع الكميات وحالة التسليم فقط، وتظهر الأسماء للعميل في «طلباتي» بعد التحقق برمز الهاتف.',
  }),
  def({
    key: 'tracking.show_item_photos',
    group: 'التتبع والمواعيد',
    label: 'إظهار صور البضاعة للعميل في صفحة التتبع',
    type: 'boolean',
    default: true,
    schema: z.boolean(),
    description: 'صور القطع التي يلتقطها المستودع عند الاستلام (الإمارات / الصين). كل صورة مرتبطة ببند طلب واحد فلا يرى العميل إلا بضاعته، ويمكن إخفاء صورة بعينها عن العميل.',
  }),
  def({ key: 'tracking.show_governorate', group: 'التتبع والمواعيد', label: 'إظهار المحافظة في صفحة التتبع العامة', type: 'boolean', default: false, schema: z.boolean() }),
  def({ key: 'tracking.feedback_link_days', group: 'التتبع والمواعيد', label: 'صلاحية رابط التقييم (أيام)', type: 'number', default: 30, schema: z.number().int().min(1).max(365) }),

  // ── customer portal ──
  def({
    key: 'portal.display_timezone', group: 'بوابة العملاء', label: 'المنطقة الزمنية لأوقات صفحة التتبع',
    description: 'تُعرض بها أوقات الأحداث للعميل في صفحة التتبع وصفحة «طلباتي».', type: 'enum', options: ['Asia/Damascus', 'Asia/Dubai', 'Asia/Shanghai'], default: 'Asia/Damascus', schema: z.enum(['Asia/Damascus', 'Asia/Dubai', 'Asia/Shanghai']),
  }),
  def({ key: 'portal.otp_ttl_minutes', group: 'بوابة العملاء', label: 'صلاحية رمز التحقق (دقائق)', type: 'number', default: 5, schema: z.number().int().min(1).max(30) }),
  def({ key: 'portal.otp_max_attempts', group: 'بوابة العملاء', label: 'عدد محاولات إدخال الرمز قبل إبطاله', type: 'number', default: 5, schema: z.number().int().min(3).max(10) }),
  def({ key: 'portal.otp_resend_seconds', group: 'بوابة العملاء', label: 'الحد الأدنى بين طلبين للرمز (ثوانٍ)', type: 'number', default: 60, schema: z.number().int().min(30).max(600) }),
  def({ key: 'portal.otp_max_per_hour', group: 'بوابة العملاء', label: 'الحد الأقصى لطلبات الرمز لرقم واحد في الساعة', type: 'number', default: 5, schema: z.number().int().min(1).max(20) }),
  def({ key: 'portal.session_hours', group: 'بوابة العملاء', label: 'مدة جلسة العميل بعد التحقق (ساعات)', type: 'number', default: 12, schema: z.number().min(1).max(168) }),
  def({
    key: 'portal.low_rating_threshold', group: 'بوابة العملاء', label: 'تقييم يُنشئ شكوى تلقائياً (≤)',
    description: 'أي تقييم أقل من أو يساوي هذه القيمة يفتح «استثناء شكوى» لمتابعته. 0 = تعطيل.', type: 'number', default: 2, schema: z.number().int().min(0).max(4),
  }),

  // ── security ──
  def({ key: 'security.session_hours', group: 'الأمان', label: 'مدة الجلسة (ساعات)', type: 'number', default: 12, schema: z.number().min(1).max(168) }),
  def({ key: 'security.max_failed_logins', group: 'الأمان', label: 'عدد محاولات الدخول الفاشلة قبل القفل', type: 'number', default: 5, schema: z.number().int().min(3).max(20) }),
  def({ key: 'security.lock_minutes', group: 'الأمان', label: 'مدة قفل الحساب (دقائق)', type: 'number', default: 15, schema: z.number().int().min(1).max(1440) }),
  def({ key: 'security.password_min_length', group: 'الأمان', label: 'الحد الأدنى لطول كلمة المرور', type: 'number', default: 10, schema: z.number().int().min(8).max(64) }),
  def({ key: 'security.require_2fa_roles', group: 'الأمان', label: 'أدوار تتطلب المصادقة الثنائية (TOTP)', type: 'list', default: ['admin'], schema: z.array(z.string()) }),
  def({
    key: 'security.trusted_device_days', group: 'الأمان', label: 'مدة تذكّر الجهاز بعد رمز التحقق (أيام)',
    description: 'من يختار «لا تطلب الرمز على هذا الجهاز» يدخل بكلمة المرور وحدها طوال هذه المدة. 0 = يُطلب الرمز عند كل دخول.', type: 'number', default: 30, schema: z.number().int().min(0).max(90),
  }),
  def({ key: 'uploads.max_mb', group: 'الأمان', label: 'الحد الأقصى لحجم المرفق (MB)', type: 'number', default: 10, schema: z.number().min(1).max(50) }),

  // ── notifications ──
  def({ key: 'notifications.auto_whatsapp', group: 'الإشعارات', label: 'إرسال إشعارات واتساب تلقائية (يتطلب تهيئة WhatsApp Business API)', type: 'boolean', default: false, schema: z.boolean() }),
  def({ key: 'notifications.events', group: 'الإشعارات', label: 'مراحل التتبع التي يُجهَّز لها إشعار للعميل', description: 'مفاتيح مراحل التتبع: received, awaiting_deposit, confirmed, purchased, origin_received, international_transit, destination_received, out_for_delivery, delivered', type: 'list', default: ['confirmed', 'purchased', 'international_transit', 'destination_received', 'out_for_delivery', 'delivered'], schema: z.array(z.string()) }),

  // ── tasks ──
  def({ key: 'tasks.due_hours_urgent', group: 'المهام', label: 'مهلة المهمة التلقائية العاجلة (ساعات من لحظة إنشائها)', description: 'تصبح المهمة «متأخرة» بعد انقضاء المهلة. تنطبق على المهام التي تولّدها القواعد؛ المهام اليدوية لها تاريخ استحقاق يحدده من أنشأها.', type: 'number', default: 4, schema: z.number().min(0).max(720) }),
  def({ key: 'tasks.due_hours_high', group: 'المهام', label: 'مهلة المهمة التلقائية ذات الأولوية المرتفعة (ساعات)', type: 'number', default: 24, schema: z.number().min(0).max(720) }),
  def({ key: 'tasks.due_hours_normal', group: 'المهام', label: 'مهلة المهمة التلقائية ذات الأولوية العادية (ساعات)', type: 'number', default: 48, schema: z.number().min(0).max(720) }),
  def({ key: 'tasks.due_hours_low', group: 'المهام', label: 'مهلة المهمة التلقائية ذات الأولوية المنخفضة (ساعات)', type: 'number', default: 72, schema: z.number().min(0).max(720) }),

  // ── commissions ──
  def({ key: 'commissions.default_method_note', group: 'العمولات', label: 'ملاحظة سياسة الاحتساب', description: 'طريقة الاحتساب (على كامل الربح أو تصاعدية) تُعتمد من الإدارة داخل سياسة العمولات', type: 'text', default: '', schema: z.string().max(1000) }),
] as const;

export type SettingKey = (typeof SETTING_DEFS)[number]['key'];
export const SETTING_BY_KEY = new Map<string, SettingDef<any>>(SETTING_DEFS.map((d) => [d.key, d as SettingDef<any>]));
