import { STATUS_LABEL_STAFF_AR, type OrderStatus } from '@/lib/order-status';

export type Tone = 'gray' | 'blue' | 'green' | 'amber' | 'red' | 'violet' | 'gold';
export interface L {
  label: string;
  tone: Tone;
}
type Map_ = Record<string, L>;

const m = (pairs: Record<string, [string, Tone]>): Map_ =>
  Object.fromEntries(Object.entries(pairs).map(([k, [label, tone]]) => [k, { label, tone }]));

export const ORDER_STATUS: Map_ = {
  ...m({
    draft: ['مسودة', 'gray'],
    received: ['مستلم', 'blue'],
    awaiting_deposit: ['بانتظار الدفعة', 'amber'],
    confirmed: ['مؤكد', 'blue'],
    purchased: ['تم الشراء', 'blue'],
    supplier_transit: ['في الطريق إلى المستودع', 'blue'],
    origin_received: ['وصل مستودع المنشأ', 'violet'],
    preparing: ['قيد التجهيز للشحن', 'violet'],
    international_transit: ['في الشحن الدولي', 'violet'],
    customs: ['قيد التخليص', 'amber'],
    destination_received: ['وصل مستودع دمشق', 'violet'],
    ready_for_delivery: ['جاهز للتسليم', 'gold'],
    out_for_delivery: ['خرج للتوصيل', 'gold'],
    delivered: ['تم التسليم', 'green'],
    cancelled: ['ملغي', 'red'],
  }),
};
// keep the single source of wording in lib/order-status (labels there are the contract with the API and exports)
for (const k of Object.keys(ORDER_STATUS)) ORDER_STATUS[k].label = STATUS_LABEL_STAFF_AR[k as OrderStatus] ?? ORDER_STATUS[k].label;

export const PAYMENT_STATUS = m({ unpaid: ['غير مدفوع', 'red'], partial: ['مدفوع جزئياً', 'amber'], paid: ['مدفوع بالكامل', 'green'], overpaid: ['مدفوع بزيادة', 'violet'] });
export const DISPUTE_STATUS = m({ none: ['بلا نزاع', 'gray'], open: ['نزاع مفتوح', 'red'], resolved: ['نزاع محلول', 'green'] });
export const APPROVAL = m({ pending: ['بانتظار الاعتماد', 'amber'], approved: ['معتمد', 'green'], rejected: ['مرفوض', 'red'], void: ['ملغى', 'gray'] });
export const PACKAGE_STATUS = m({
  origin_received: ['وصل مستودع المنشأ', 'blue'],
  preparing: ['قيد التجهيز', 'violet'],
  international_transit: ['في الشحن الدولي', 'violet'],
  customs: ['قيد التخليص', 'amber'],
  destination_received: ['وصل مستودع الوجهة', 'violet'],
  ready_for_delivery: ['جاهز للتسليم', 'gold'],
  out_for_delivery: ['خرج للتوصيل', 'gold'],
  delivered: ['تم التسليم', 'green'],
  returned: ['مرتجع', 'amber'],
  lost: ['مفقود', 'red'],
  cancelled: ['ملغي', 'gray'],
});
export const SHIPMENT_STATUS = m({
  draft: ['مسودة', 'gray'], confirmed: ['مؤكدة', 'blue'], departed: ['في الطريق', 'violet'], arrived: ['وصلت', 'gold'], received: ['مستلمة', 'green'], cancelled: ['ملغاة', 'red'],
});
export const SHIPMENT_FIN = m({ open: ['مفتوحة ماليًا', 'blue'], pending_settlement: ['بانتظار الإغلاق', 'amber'], closed: ['مغلقة ماليًا', 'green'] });
export const COST_METHOD = m({ grouped: ['تكلفة مجمّعة', 'violet'], individual: ['تكلفة مستقلة', 'blue'], mixed: ['مختلطة', 'amber'] });
export const CUSTOMS = m({ not_required: ['لا يتطلب', 'gray'], pending: ['قيد التخليص', 'amber'], cleared: ['تم التخليص', 'green'] });
export const RECEIPT = m({ pending: ['بانتظار الاستلام', 'amber'], received: ['مستلمة', 'green'], partial: ['استلام جزئي', 'amber'], missing: ['ناقصة', 'red'] });
export const PURCHASE_STATUS = m({ ordered: ['تم الطلب', 'blue'], shipped: ['شحنه المورد', 'violet'], partially_received: ['استلام جزئي', 'amber'], received: ['مستلم', 'green'], cancelled: ['ملغي', 'red'] });
export const DELIVERY_STATUS = m({ assigned: ['مُسندة', 'blue'], out: ['خرجت للتوصيل', 'gold'], delivered: ['تم التسليم', 'green'], partial: ['تسليم جزئي', 'amber'], failed: ['فشل التوصيل', 'red'], returned: ['مرتجعة', 'amber'], cancelled: ['ملغاة', 'gray'] });
export const EXPENSE_STATUS = m({ pending: ['بانتظار الاعتماد', 'amber'], approved: ['معتمد', 'green'], void: ['ملغى', 'gray'] });
export const SETTLEMENT_STATUS = m({ posted: ['مرحّلة', 'green'], void: ['ملغاة', 'gray'] });
export const TASK_STATUS = m({ open: ['مفتوحة', 'blue'], in_progress: ['قيد العمل', 'violet'], done: ['منجزة', 'green'], dismissed: ['مهملة', 'gray'] });
export const PRIORITY = m({ low: ['منخفضة', 'gray'], normal: ['عادية', 'blue'], high: ['مرتفعة', 'amber'], urgent: ['عاجلة', 'red'] });
export const EXCEPTION_STATUS = m({ open: ['مفتوح', 'red'], resolved: ['تمت المعالجة', 'green'], dismissed: ['مُهمل', 'gray'] });
export const NOTIFY_STATUS = m({
  prepared: ['مجهّزة (لم تُرسل)', 'amber'], queued: ['في الطابور', 'blue'], sent: ['أُرسلت', 'green'], delivered: ['وصلت', 'green'], read: ['قُرئت', 'green'],
  failed: ['فشلت', 'red'], not_configured: ['المزود غير مهيّأ', 'gray'], cancelled: ['ملغاة', 'gray'],
});
export const ADJUSTMENT_STATUS = m({ pending: ['بانتظار الاعتماد', 'amber'], approved: ['معتمد', 'green'], rejected: ['مرفوض', 'red'] });
export const COMMISSION_RUN_STATUS = m({ estimate: ['تقدير', 'gray'], calculated: ['محسوب', 'blue'], approved: ['معتمد', 'gold'], paid: ['مصروف', 'green'], void: ['ملغى', 'gray'] });
export const POLICY_STATUS = m({ draft: ['مسودة', 'gray'], approved: ['معتمدة', 'green'], retired: ['متقاعدة', 'gray'] });
export const IMPORT_STATUS = m({ uploaded: ['مرفوع', 'gray'], mapped: ['تم الربط', 'blue'], validated: ['تم التحقق', 'violet'], committed: ['مُعتمد', 'green'], failed: ['فشل', 'red'] });
export const IMPORT_ROW = m({ pending: ['بانتظار التحقق', 'gray'], valid: ['صالح', 'green'], invalid: ['خطأ', 'red'], duplicate: ['مكرر', 'amber'], imported: ['استُورد', 'green'], skipped: ['تم تخطيه', 'gray'] });
export const ACTIVE = m({ true: ['مفعّل', 'green'], false: ['معطّل', 'gray'] });

export const SERVICE_TYPE: Record<string, string> = { retail: 'مفرق', wholesale: 'جملة', shipping_only: 'شحن فقط' };
export const SHIPPING_METHOD: Record<string, string> = { fast: 'سريع', slow: 'عادي' };
export const SHIPPING_METHOD_LONG: Record<string, string> = { fast: 'شحن سريع (جوي)', slow: 'شحن عادي (بري/بحري)' };
export const PAYMENT_KIND: Record<string, string> = { deposit: 'عربون', later: 'دفعة لاحقة', delivery_collection: 'تحصيل عند التسليم', refund: 'استرداد' };
export const PAYMENT_METHOD: Record<string, string> = { cash: 'نقداً', bank_transfer: 'حوالة بنكية', exchange_office: 'مكتب صرافة/حوالات', mobile_wallet: 'محفظة إلكترونية', card: 'بطاقة', other: 'أخرى' };
export const OWNER_TYPE: Record<string, string> = { order: 'طلب', shipment: 'شحنة', general: 'عام' };
export const SOURCE: Record<string, string> = { whatsapp: 'واتساب', instagram: 'إنستغرام', facebook: 'فيسبوك', phone: 'اتصال هاتفي', walk_in: 'زيارة للمكتب', website: 'الموقع', other: 'أخرى', tiktok: 'تيك توك', telegram: 'تيليغرام' };
export const WAREHOUSE_KIND: Record<string, string> = { origin: 'مستودع منشأ', transit: 'مستودع عبور', destination: 'مستودع وجهة' };
export const ADJUSTMENT_KIND: Record<string, string> = { discount: 'خصم', surcharge: 'رسوم إضافية', shipping_fee: 'رسوم شحن', other: 'أخرى' };
export const MOVEMENT_TYPE: Record<string, string> = { receive: 'استلام', transfer: 'نقل', dispatch: 'إرسال', arrive: 'وصول', handover: 'تسليم لمندوب', deliver: 'تسليم للعميل', return: 'إرجاع', adjust: 'تسوية' };
export const EXCEPTION_TYPE: Record<string, string> = {
  supplier_delay: 'تأخر المورد', out_of_stock: 'نفاد المخزون', shortage: 'نقص كمية', damage: 'تلف', partial_arrival: 'وصول جزئي', delivery_failed: 'فشل توصيل', return: 'مرتجع', complaint: 'شكوى', other: 'أخرى',
};
export const CLASSIFICATION: Record<string, string> = { individual: 'فرد', wholesale: 'جملة', vip: 'مميّز' };
export const CONTACT_PREF: Record<string, string> = { whatsapp: 'واتساب', call: 'اتصال', sms: 'رسالة نصية' };
/** the warehouse an order ships from; it decides how the sales commission is computed */
export const SHIP_FROM: Record<string, string> = { AE: 'مستودع الإمارات', CN: 'مستودع الصين' };
export const COUNTRY: Record<string, string> = { AE: 'الإمارات', CN: 'الصين', SY: 'سوريا', US: 'أمريكا', TR: 'تركيا', SA: 'السعودية', EG: 'مصر', JO: 'الأردن', LB: 'لبنان', DE: 'ألمانيا', GB: 'بريطانيا', KR: 'كوريا', JP: 'اليابان', IN: 'الهند', HK: 'هونغ كونغ' };
export const CURRENCY: Record<string, string> = { USD: 'دولار أمريكي', AED: 'درهم إماراتي', SYP: 'ليرة سورية', CNY: 'يوان صيني', TRY: 'ليرة تركية', EUR: 'يورو', SAR: 'ريال سعودي' };
export const ROLE_LABEL: Record<string, string> = { admin: 'مدير النظام', sales: 'مبيعات', purchasing: 'مشتريات', warehouse: 'مستودع', logistics: 'لوجستيات', delivery: 'مندوب توصيل', accountant: 'محاسب' };
export const PAYMENT_ENTRY: Record<string, string> = { payment: 'دفعة', reversal: 'قيد عكسي' };

export const label = (map: Record<string, string>, k: string | null | undefined) => (k ? (map[k] ?? k) : '—');
export const countryName = (c: string | null | undefined) => (c ? COUNTRY[c] ?? c : '—');
export const flag = (c: string | null | undefined) => (c && /^[A-Z]{2}$/.test(c) ? String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65)) : '');
export const optionsOf = (map: Record<string, string>, keys?: string[]) => (keys ?? Object.keys(map)).map((k) => ({ value: k, label: map[k] ?? k }));
export const optionsOfL = (map: Map_) => Object.entries(map).map(([value, v]) => ({ value, label: v.label }));

// ───────── audit trail (spec §17): the codes are stable; the wording is for staff ─────────
export const AUDIT_ENTITY: Record<string, string> = {
  users: 'مستخدم', roles: 'دور', role_permissions: 'صلاحيات دور', user_roles: 'أدوار مستخدم', user_permission_overrides: 'استثناءات صلاحيات', user_scopes: 'نطاق بيانات مستخدم',
  settings: 'إعداد', customers: 'عميل', customer_addresses: 'عنوان عميل', orders: 'طلب', order_items: 'بند طلب', order_adjustments: 'خصم/رسوم على طلب', exceptions: 'استثناء',
  suppliers: 'مورد', purchases: 'عملية شراء', purchase_items: 'بند شراء', warehouses: 'مستودع', packages: 'طرد', package_items: 'محتوى طرد', shipments: 'شحنة', shipment_packages: 'طرد ضمن شحنة',
  deliveries: 'توصيل', delivery_items: 'بند توصيل', payments: 'دفعة', supplier_payments: 'دفعة لمورد', expenses: 'مصروف', expense_categories: 'فئة مصاريف', settlements: 'تسوية مندوب', settlement_items: 'بند تسوية',
  fx_rates: 'سعر صرف', commission_policies: 'سياسة عمولة', commission_runs: 'دورة عمولات', commission_run_employees: 'عمولة موظف', financial_closures: 'إقفال مالي',
  task_rules: 'قاعدة مهام', notification_templates: 'قالب رسالة', notifications: 'رسالة عميل', imports: 'استيراد بيانات', export: 'تصدير', customer_session: 'جلسة عميل', feedback: 'تقييم عميل',
};
export const AUDIT_ACTION: Record<string, string> = {
  insert: 'إضافة سجل', update: 'تعديل سجل', delete: 'حذف سجل',
  'commission_policy.approve': 'اعتماد سياسة عمولة', 'commission_policy.end_previous': 'إنهاء سياسة عمولة سابقة', 'commission_policy.retire': 'إيقاف سياسة عمولة',
  'commission_run.approve': 'اعتماد دورة عمولات', 'commission_run.pay': 'صرف عمولات', 'commission_run.void': 'إلغاء دورة عمولات',
  'customer.merge': 'دمج عملاء', 'delivery.assign': 'إسناد توصيل', 'delivery.cancel': 'إلغاء توصيل', 'delivery.out': 'خروج للتوصيل', 'delivery.outcome': 'تسجيل نتيجة توصيل',
  'delivery.reassign': 'إعادة إسناد توصيل', 'delivery.reschedule': 'إعادة جدولة توصيل', 'delivery.set_commission': 'تحديد عمولة توصيل',
  'exception.open': 'فتح استثناء', 'exception.reopen': 'إعادة فتح استثناء', 'expense.adjust': 'تعديل مصروف', 'expense.void': 'إلغاء مصروف',
  'expense_category.create': 'إنشاء فئة مصاريف', 'expense_category.update': 'تعديل فئة مصاريف', 'export.run': 'تصدير بيانات', 'fx.set': 'تحديد سعر صرف',
  'import.commit': 'اعتماد استيراد', 'import.create': 'رفع ملف استيراد', 'notification.confirm_sent': 'تأكيد إرسال رسالة', 'notification_template.update': 'تعديل قالب رسالة',
  'order.cancel': 'إلغاء طلب', 'order.delete': 'حذف طلب نهائياً', 'order.confirm_without_deposit': 'تأكيد طلب دون عربون', 'order.dispute': 'تسجيل نزاع على طلب', 'order.item_cancel': 'إلغاء بند من طلب',
  'order.reassign': 'نقل طلب إلى موظف آخر', 'order.regenerate_tracking': 'تجديد رابط التتبع', 'order.statement_print': 'طباعة كشف حساب طلب', 'package.cancel': 'إلغاء طرد', 'package.confirm_loss': 'تأكيد فقد طرد',
  'package.mark_found': 'تسجيل العثور على طرد', 'payment.reverse': 'عكس دفعة', 'payment.box_receive': 'تأكيد استلام دفعة في الصندوق', 'payment.box_missing': 'دفعة لم تصل إلى الصندوق', 'portal.feedback': 'تقييم من العميل', 'portal.login': 'دخول عميل إلى البوابة',
  'purchase.cancel': 'إلغاء عملية شراء', 'purchase.correct_cost': 'تصحيح تكلفة شراء', 'role.save': 'حفظ دور', 'setting.change': 'تعديل إعداد', 'setting.reset': 'إعادة إعداد إلى الافتراضي',
  'settlement.create': 'تسوية مع مندوب', 'settlement.void': 'إلغاء تسوية', 'shipment.arrive': 'تسجيل وصول شحنة', 'shipment.cancel': 'إلغاء شحنة', 'shipment.close': 'إغلاق شحنة',
  'shipment.confirm': 'تأكيد شحنة', 'shipment.create': 'إنشاء شحنة', 'shipment.depart': 'تسجيل مغادرة شحنة', 'shipment.receive': 'استلام شحنة', 'shipment.remove_packages': 'إخراج طرود من شحنة',
  'shipment.reopen': 'إعادة فتح شحنة', 'supplier_payment.reverse': 'عكس دفعة لمورد', 'task_rule.update': 'تعديل قاعدة مهام', 'user.admin_set_password': 'تعيين كلمة مرور مؤقتة لمستخدم',
  'user.create': 'إنشاء مستخدم', 'user.reset_2fa': 'تصفير التحقق بخطوتين', 'user.trust_device': 'تذكّر جهاز بعد رمز التحقق', 'user.reset_link': 'إنشاء رابط إعادة تعيين كلمة المرور', 'user.set_overrides': 'تعديل استثناءات صلاحيات',
  'user.set_roles': 'تعديل أدوار مستخدم', 'user.set_scopes': 'تعديل نطاق بيانات مستخدم',
};
/** filter groups for the audit screen: one choice = a comma-separated list of exact actions / prefixes ending with "." (the API accepts both) */
export const AUDIT_ACTION_GROUPS: { value: string; label: string }[] = [
  { value: 'payment.,supplier_payment.,expense.,expense_category.,settlement.,fx.,commission_policy.,commission_run.', label: 'المال: دفعات، مصاريف، تسويات، عمولات' },
  { value: 'order.,purchase.,customer.,exception.', label: 'الطلبات والمشتريات والعملاء' },
  { value: 'package.,shipment.,delivery.', label: 'الطرود والشحنات والتوصيل' },
  { value: 'setting.,task_rule.,notification_template.,import.', label: 'الإعدادات والقواعد والاستيراد' },
  { value: 'user.,role.', label: 'المستخدمون والأدوار والصلاحيات' },
  { value: 'notification.,portal.,export.', label: 'الرسائل والبوابة والتصدير' },
  { value: 'insert', label: 'إضافة سجلات (تلقائي)' },
  { value: 'update', label: 'تعديل سجلات (تلقائي)' },
  { value: 'delete', label: 'حذف سجلات (تلقائي)' },
];
export const LOGIN_REASON: Record<string, string> = {
  unknown_user: 'اسم مستخدم غير موجود', bad_password: 'كلمة مرور خاطئة', bad_2fa: 'رمز تحقق خاطئ', locked: 'الحساب مقفل مؤقتاً', locked_now: 'أُقفل الحساب بعد محاولات فاشلة', inactive: 'حساب معطّل',
};
