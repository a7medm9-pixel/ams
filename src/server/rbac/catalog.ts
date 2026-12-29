/** Permission catalogue + default role presets (spec §11). Roles are customisable from the admin UI; "deny by default". */
export interface PermissionDef {
  key: string;
  module: string;
  label: string;
  sensitive?: boolean;
}

export const PERMISSIONS: PermissionDef[] = [
  // orders
  { key: 'orders.view_all', module: 'الطلبات', label: 'عرض جميع الطلبات' },
  { key: 'orders.view_assigned', module: 'الطلبات', label: 'عرض الطلبات المسندة له فقط' },
  { key: 'orders.create', module: 'الطلبات', label: 'إنشاء الطلبات' },
  { key: 'orders.edit', module: 'الطلبات', label: 'تعديل الطلبات ضمن نطاق الرؤية' },
  { key: 'orders.confirm', module: 'الطلبات', label: 'تأكيد الطلبات' },
  { key: 'orders.confirm_without_deposit', module: 'الطلبات', label: 'تأكيد طلب دون عربون (استثناء)', sensitive: true },
  { key: 'orders.confirm_without_consent', module: 'الطلبات', label: 'المتابعة دون موافقة الزبون على الرابط (استثناء)', sensitive: true },
  { key: 'orders.cancel', module: 'الطلبات', label: 'إلغاء الطلبات أو بنودها' },
  { key: 'orders.delete', module: 'الطلبات', label: 'حذف الطلبات نهائياً مع كل ما يتبعها', sensitive: true },
  { key: 'orders.reassign', module: 'الطلبات', label: 'تغيير موظف المبيعات المسؤول' },
  { key: 'orders.adjust', module: 'الطلبات', label: 'اقتراح خصم أو تعديل سعر' },
  { key: 'orders.approve_adjustment', module: 'الطلبات', label: 'اعتماد الخصومات والتعديلات', sensitive: true },
  { key: 'orders.view_prices', module: 'الطلبات', label: 'عرض أسعار البيع والمبالغ والمدفوعات' },
  { key: 'orders.view_costs', module: 'الطلبات', label: 'عرض تكلفة الشراء', sensitive: true },
  { key: 'orders.view_profit', module: 'الطلبات', label: 'عرض الأرباح', sensitive: true },
  { key: 'orders.approve_accounting', module: 'الطلبات', label: 'الاعتماد المحاسبي للطلب' },
  // customers
  { key: 'customers.view', module: 'العملاء', label: 'عرض العملاء' },
  { key: 'customers.edit', module: 'العملاء', label: 'إضافة وتعديل العملاء' },
  { key: 'customers.merge', module: 'العملاء', label: 'دمج العملاء المكررين', sensitive: true },
  { key: 'customers.view_internal', module: 'العملاء', label: 'عرض التصنيف والملاحظات الداخلية' },
  // purchasing
  { key: 'purchases.view', module: 'المشتريات', label: 'عرض المشتريات والموردين' },
  { key: 'purchases.record', module: 'المشتريات', label: 'تسجيل عمليات الشراء' },
  { key: 'purchases.pay_supplier', module: 'المشتريات', label: 'تسجيل دفعات الموردين', sensitive: true },
  { key: 'suppliers.manage', module: 'المشتريات', label: 'إدارة الموردين' },
  // warehouse
  { key: 'warehouse.view', module: 'المستودعات', label: 'عرض المستودعات المسندة والطرود' },
  { key: 'warehouse.view_all', module: 'المستودعات', label: 'عرض كل المستودعات' },
  { key: 'warehouse.receive', module: 'المستودعات', label: 'استلام الطرود' },
  { key: 'warehouse.scan', module: 'المستودعات', label: 'مسح الطرود' },
  { key: 'warehouse.move', module: 'المستودعات', label: 'حركات المخزون' },
  { key: 'warehouse.manage', module: 'المستودعات', label: 'إدارة المستودعات' },
  { key: 'packages.label', module: 'المستودعات', label: 'طباعة ملصقات الطرود' },
  { key: 'packages.label_customer', module: 'المستودعات', label: 'طباعة اسم العميل وهاتفه على الملصق (حاجة تشغيلية، يتطلب تفعيل الإعداد)', sensitive: true },
  // shipments
  { key: 'shipments.view', module: 'الشحنات', label: 'عرض الشحنات' },
  { key: 'shipments.manage', module: 'الشحنات', label: 'إنشاء الشحنات وتحديثها' },
  { key: 'shipments.expenses', module: 'الشحنات', label: 'تسجيل مصاريف النقل' },
  { key: 'shipments.view_finance', module: 'الشحنات', label: 'عرض ربحية الشحنات', sensitive: true },
  { key: 'shipments.close', module: 'الشحنات', label: 'الإغلاق المالي للشحنة', sensitive: true },
  { key: 'shipments.reopen', module: 'الشحنات', label: 'إعادة فتح شحنة مغلقة', sensitive: true },
  // deliveries
  { key: 'deliveries.view_all', module: 'التوصيل', label: 'عرض كل التوصيلات وأرصدة المندوبين' },
  { key: 'deliveries.assign', module: 'التوصيل', label: 'إسناد التوصيل إلى المندوبين' },
  { key: 'deliveries.view_own', module: 'التوصيل', label: 'عرض توصيلاته المسندة' },
  { key: 'deliveries.update_own', module: 'التوصيل', label: 'تسجيل التسليم والقبض لتوصيلاته' },
  { key: 'deliveries.set_commission', module: 'التوصيل', label: 'تحديد عمولة التوصيل' },
  // finance
  { key: 'payments.view', module: 'المالية', label: 'عرض الدفعات' },
  { key: 'payments.record', module: 'المالية', label: 'تسجيل دفعات العملاء' },
  { key: 'payments.approve', module: 'المالية', label: 'اعتماد الدفعات', sensitive: true },
  { key: 'payments.reverse', module: 'المالية', label: 'عكس دفعة (قيد عكسي)', sensitive: true },
  { key: 'expenses.view', module: 'المالية', label: 'عرض المصاريف' },
  { key: 'expenses.record', module: 'المالية', label: 'تسجيل المصاريف' },
  { key: 'expenses.approve', module: 'المالية', label: 'اعتماد المصاريف والتعديلات', sensitive: true },
  { key: 'settlements.manage', module: 'المالية', label: 'تسوية المندوبين', sensitive: true },
  { key: 'cashbox.use', module: 'المالية', label: 'صندوقه: مصاريف من الصندوق، تسليم مبالغ، تسكير يومي' },
  { key: 'cashbox.manage', module: 'المالية', label: 'إدارة الصناديق وتسكيرها والسحوبات الشخصية', sensitive: true },
  { key: 'commissions.view_own', module: 'المالية', label: 'عرض عمولاته الشخصية' },
  { key: 'commissions.view_all', module: 'المالية', label: 'عرض عمولات الجميع', sensitive: true },
  { key: 'commissions.manage', module: 'المالية', label: 'احتساب العمولات وإدارة السياسات', sensitive: true },
  { key: 'commissions.approve', module: 'المالية', label: 'اعتماد وصرف العمولات', sensitive: true },
  { key: 'fx.manage', module: 'المالية', label: 'إدارة أسعار الصرف' },
  // tasks / ops
  { key: 'tasks.view_own', module: 'المهام', label: 'عرض مهامه' },
  { key: 'tasks.view_all', module: 'المهام', label: 'عرض كل المهام' },
  { key: 'tasks.manage', module: 'المهام', label: 'إنشاء المهام وإسنادها وضبط قواعدها' },
  { key: 'exceptions.manage', module: 'المهام', label: 'فتح ومعالجة الحالات الاستثنائية' },
  { key: 'notifications.view', module: 'الإشعارات', label: 'عرض سجل الإشعارات' },
  { key: 'notifications.send', module: 'الإشعارات', label: 'إرسال إشعارات واتساب للعملاء' },
  // admin
  { key: 'dashboard.view', module: 'الإدارة', label: 'لوحة المؤشرات التشغيلية' },
  { key: 'dashboard.finance', module: 'الإدارة', label: 'مؤشرات الأرباح والمالية', sensitive: true },
  { key: 'reports.view', module: 'الإدارة', label: 'التقارير التشغيلية' },
  { key: 'reports.finance', module: 'الإدارة', label: 'التقارير المالية', sensitive: true },
  { key: 'exports.run', module: 'الإدارة', label: 'التصدير (Excel/CSV/PDF)' },
  { key: 'imports.manage', module: 'الإدارة', label: 'استيراد البيانات' },
  { key: 'team.manage', module: 'الإدارة', label: 'إدارة الموظفين والحسابات', sensitive: true },
  { key: 'roles.manage', module: 'الإدارة', label: 'إدارة الأدوار والصلاحيات', sensitive: true },
  { key: 'settings.manage', module: 'الإدارة', label: 'إدارة الإعدادات والسياسات', sensitive: true },
  { key: 'audit.view', module: 'الإدارة', label: 'عرض سجل العمليات', sensitive: true },
];

export const ALL_PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

export interface RolePreset {
  key: string;
  name: string;
  description: string;
  permissions: string[];
}

export const ROLE_PRESETS: RolePreset[] = [
  { key: 'admin', name: 'الإدارة', description: 'إدارة كاملة، اعتماد السياسات والإغلاق المالي، التقارير وسجل التدقيق', permissions: ALL_PERMISSION_KEYS },
  {
    key: 'sales',
    name: 'المبيعات',
    description: 'إنشاء ومتابعة الطلبات المسندة، التسعير المسموح، العملاء، العمولات الشخصية',
    permissions: [
      'dashboard.view', 'orders.view_assigned', 'orders.create', 'orders.edit', 'orders.confirm', 'orders.adjust', 'orders.view_prices',
      'customers.view', 'customers.edit', 'payments.view', 'payments.record', 'tasks.view_own',
      'notifications.view', 'notifications.send', 'commissions.view_own', 'exceptions.manage',
    ],
  },
  {
    key: 'purchasing',
    name: 'المشتريات',
    description: 'الطلبات الجاهزة للشراء، تكلفة الشراء والفواتير ومرجع المورد',
    permissions: [
      'dashboard.view', 'orders.view_all', 'orders.view_costs', 'purchases.view', 'purchases.record', 'suppliers.manage',
      'warehouse.view', 'tasks.view_own', 'exceptions.manage', 'notifications.view',
    ],
  },
  {
    key: 'warehouse',
    name: 'المستودع',
    description: 'استلام الطرود ومسحها وحركات المستودع، دون الأرباح',
    permissions: ['warehouse.view', 'warehouse.receive', 'warehouse.scan', 'warehouse.move', 'packages.label', 'tasks.view_own', 'exceptions.manage'],
  },
  {
    key: 'logistics',
    name: 'اللوجستيات',
    description: 'إنشاء الشحنات وتحديثها، ومصاريف النقل عند تفويضه',
    permissions: [
      'dashboard.view', 'orders.view_all', 'shipments.view', 'shipments.manage', 'shipments.expenses', 'warehouse.view',
      'warehouse.view_all', 'warehouse.scan', 'warehouse.move', 'packages.label', 'tasks.view_own', 'exceptions.manage',
      'notifications.view', 'deliveries.view_all', 'deliveries.assign',
    ],
  },
  {
    key: 'delivery',
    name: 'التوصيل',
    description: 'التوصيلات المسندة إليه، بيانات الاتصال والمبلغ المطلوب، إثبات التسليم والقبض',
    permissions: ['deliveries.view_own', 'deliveries.update_own', 'tasks.view_own', 'commissions.view_own', 'cashbox.use'],
  },
  {
    key: 'accountant',
    name: 'المحاسب',
    description: 'اعتماد الدفعات والمصاريف والتسويات والعمولات والتقارير المالية',
    permissions: [
      'dashboard.view', 'dashboard.finance', 'orders.view_all', 'orders.view_prices', 'orders.view_costs', 'orders.view_profit',
      'orders.approve_accounting', 'customers.view', 'customers.view_internal', 'purchases.view', 'purchases.pay_supplier',
      'payments.view', 'payments.record', 'payments.approve', 'payments.reverse', 'expenses.view', 'expenses.record',
      'expenses.approve', 'settlements.manage', 'cashbox.manage', 'commissions.view_all', 'commissions.manage', 'commissions.approve',
      'shipments.view', 'shipments.view_finance', 'shipments.expenses', 'deliveries.view_all', 'deliveries.set_commission',
      'fx.manage', 'reports.view', 'reports.finance', 'exports.run', 'imports.manage', 'tasks.view_own', 'warehouse.view_all',
      'notifications.view',
    ],
  },
];
