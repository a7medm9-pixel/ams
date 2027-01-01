# فهرس مسارات الـ API

يُولَّد تلقائياً من جدول المسارات (`npm run openapi`). الوصف الكامل للمدخلات في `docs/openapi.json` (OpenAPI 3.1).

### system

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/health` | فحص صحة الخدمة وقاعدة البيانات (لأدوات المراقبة) | public | — |
| POST | `/api/v1/internal/tick` | تشغيل المهام الدورية (قواعد المهام، إشعارات التتبع، الطابور، التنظيف) — يتطلب CRON_SECRET | public | — |
| GET | `/api/v1/search` | بحث شامل: الطلبات والعملاء والطرود (كلٌّ حسب صلاحية المستخدم ونطاقه) | staff | — |
| GET | `/api/v1/system/status` | حالة النظام للمدير: النسخ الاحتياطي، آخر تشغيل للمهام، طابور الرسائل، تنبيهات التهيئة | staff | `settings.manage` |

### portal

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/public/config` | هوية الشركة وحالة خدمة رمز التحقق (لصفحات الدخول والتتبع) | public | — |
| GET | `/api/v1/public/track/:token` | تتبع طلب برمز التتبع السري | public | — |
| POST | `/api/v1/public/track/:token/review` | عرض تفاصيل الطلب والسياسة للزبون قبل موافقته (بعد إدخال آخر 4 أرقام من هاتفه) | public | — |
| POST | `/api/v1/public/track/:token/decision` | موافقة الزبون على الطلب والسياسة، أو طلبه تعديلاً | public | — |
| POST | `/api/v1/public/otp/request` | طلب رمز تحقق إلى واتساب العميل (لا يكشف وجود الحساب) | public | — |
| POST | `/api/v1/public/otp/verify` | التحقق من الرمز وبدء جلسة العميل | public | — |
| GET | `/api/v1/public/my-orders` | طلبات العميل المسجّل (بعد التحقق برمز الهاتف) | customer | — |
| POST | `/api/v1/public/logout` | إنهاء جلسة العميل | public | — |
| GET | `/api/v1/public/feedback/:token` | نموذج تقييم الطلب بعد التسليم | public | — |
| POST | `/api/v1/public/feedback/:token` | إرسال تقييم الطلب | public | — |

### auth

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| POST | `/api/v1/auth/login` | تسجيل دخول الموظف (يضبط كوكي الجلسة) | public | — |
| POST | `/api/v1/auth/logout` | تسجيل الخروج | public | — |
| GET | `/api/v1/auth/me` | المستخدم الحالي وصلاحياته وإعدادات العرض | staff_setup | — |
| GET | `/api/v1/config` | إعدادات العرض للشاشات | staff | — |
| POST | `/api/v1/auth/2fa/begin` | بدء تفعيل المصادقة الثنائية (يعيد السر ورابط otpauth) | staff_setup | — |
| POST | `/api/v1/auth/2fa/confirm` | تأكيد التفعيل برمز من التطبيق (يعيد رموز الاسترداد مرة واحدة) | staff_setup | — |
| POST | `/api/v1/auth/2fa/verify` | إكمال الدخول برمز المصادقة الثنائية أو رمز استرداد (مع خيار تذكّر الجهاز) | staff_setup | — |
| POST | `/api/v1/auth/password` | تغيير كلمة المرور (ينهي بقية الجلسات) | staff_setup | — |
| POST | `/api/v1/auth/reset-password` | تعيين كلمة مرور جديدة برابط الاستعادة الذي أصدرته الإدارة | public | — |

### customers

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/customers` | قائمة العملاء (بحث/تصنيف/ترتيب/ترقيم) | staff | `customers.view` |
| POST | `/api/v1/customers` | إضافة عميل | staff | `customers.edit` |
| GET | `/api/v1/customers/duplicates` | عملاء محتمل تكرارهم (للدمج) | staff | `customers.merge` |
| GET | `/api/v1/customers/:id` | ملف العميل مع عناوينه وطلباته | staff | `customers.view` |
| PATCH | `/api/v1/customers/:id` | تعديل عميل (مع رقم النسخة لمنع الكتابة فوق تعديل آخر) | staff | `customers.edit` |
| POST | `/api/v1/customers/:id/addresses` | إضافة عنوان لعميل | staff | `customers.edit` |
| PUT | `/api/v1/customers/:id/addresses/:addressId` | تعديل عنوان | staff | `customers.edit` |
| DELETE | `/api/v1/customers/:id/addresses/:addressId` | حذف عنوان غير مستخدم | staff | `customers.edit` |
| POST | `/api/v1/customers/:id/merge` | دمج هذا العميل في عميل آخر (يُحفظ السجل المصدر للتدقيق) | staff | `customers.merge` |

### orders

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/orders` | قائمة الطلبات (فلاتر الحالة/الدفع/المبيعات/التاريخ) | staff | `orders.view_all` `orders.view_assigned` |
| POST | `/api/v1/orders` | إنشاء طلب (عميل موجود أو جديد) مع بنوده — مسودة أو مُرسَل، ومع العربون المدفوع وإيصاله إن وُجد | staff | `orders.create` |
| GET | `/api/v1/orders/:id` | تفاصيل الطلب: البنود، الحالة المشتقة، الدفعات، الخط الزمني (حسب الصلاحية) | staff | `orders.view_all` `orders.view_assigned` |
| PATCH | `/api/v1/orders/:id` | تعديل بيانات الطلب | staff | `orders.edit` |
| POST | `/api/v1/orders/:id/submit` | إرسال المسودة (تثبيت رقم الطلب وسعر الصرف) | staff | `orders.edit` |
| POST | `/api/v1/orders/:id/confirm` | تأكيد الطلب يدوياً (موافقة الزبون على الرابط تؤكّده تلقائياً؛ والعربون المعتمد مطلوب فقط إذا فُعّل إعداده) | staff | `orders.confirm` |
| GET | `/api/v1/orders/:id/consents` | سجل موافقات الزبون على الطلب: ما عُرض عليه، ونص السياسة، والوقت | staff | `orders.view_prices` |
| POST | `/api/v1/orders/:id/consents/waive` | المتابعة دون موافقة الزبون على الرابط (استثناء بسبب مكتوب) | staff | `orders.confirm_without_consent` |
| POST | `/api/v1/orders/:id/cancel` | إلغاء الطلب بسبب | staff | `orders.cancel` |
| GET | `/api/v1/orders/:id/delete-preview` | ما الذي يُحذف مع الطلب، وما الذي يبقى لأن طلبات أخرى تشترك فيه، وأثره على الصناديق (لا يغيّر شيئاً) | staff | `orders.delete` |
| POST | `/api/v1/orders/:id/delete` | حذف الطلب نهائياً مع كل ما يتبعه وحده (بعد نسخة احتياطية، وبكتابة رقم الطلب) | staff | `orders.delete` |
| POST | `/api/v1/orders/:id/reassign` | نقل الطلب إلى موظف مبيعات آخر (يؤثر على العمولة) | staff | `orders.reassign` |
| POST | `/api/v1/orders/:id/pause` | إيقاف/استئناف الطلب مؤقتاً | staff | `orders.edit` |
| POST | `/api/v1/orders/:id/dispute` | حالة النزاع (none/open/resolved) | staff | `exceptions.manage` |
| POST | `/api/v1/orders/:id/approve-accounting` | اعتماد المحاسب لمالية الطلب | staff | `orders.approve_accounting` |
| GET | `/api/v1/orders/:id/statement` | كشف حساب الطلب للعميل PDF (بنود، تعديلات معتمدة، دفعات معتمدة، المتبقي) — بلا تكاليف ولا أرباح | staff | `orders.view_prices` |
| GET | `/api/v1/orders/:id/tracking-link` | رابط التتبع العام للطلب | staff | `orders.view_all` `orders.view_assigned` |
| POST | `/api/v1/orders/:id/tracking-link/regenerate` | إبطال رابط التتبع وإصدار رابط جديد | staff | `orders.edit` |
| POST | `/api/v1/orders/:id/items` | إضافة بند إلى طلب | staff | `orders.edit` |
| PATCH | `/api/v1/order-items/:id` | تعديل بند (الاسم/الكمية/السعر/التكلفة المقدّرة) | staff | `orders.edit` |
| DELETE | `/api/v1/order-items/:id` | حذف بند من مسودة | staff | `orders.edit` |
| POST | `/api/v1/order-items/:id/cancel-qty` | إلغاء كمية من بند (فقط ما لم يُشترَ/يُستلم) | staff | `orders.cancel` |
| POST | `/api/v1/orders/:id/adjustments` | اقتراح تعديل مالي (خصم/رسوم/شحن) بدل تعديل المبالغ | staff | `orders.adjust` |
| POST | `/api/v1/adjustments/:id/decide` | اعتماد أو رفض تعديل مالي | staff | `orders.approve_adjustment` |
| POST | `/api/v1/orders/:id/notifications` | تجهيز رسالة واتساب للعميل من قالب (رابط wa.me — لا يُسجَّل الإرسال قبل تأكيد الموظف) | staff | `notifications.send` |

### purchasing

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/suppliers` | الموردون | staff | `purchases.view` `suppliers.manage` |
| GET | `/api/v1/suppliers/balances` | أرصدة الموردين (المشتريات − المدفوعات) بالدولار | staff | `purchases.pay_supplier` `reports.finance` |
| POST | `/api/v1/suppliers` | إضافة مورد | staff | `suppliers.manage` |
| PUT | `/api/v1/suppliers/:id` | تعديل مورد | staff | `suppliers.manage` |
| GET | `/api/v1/purchases` | قائمة المشتريات | staff | `purchases.view` |
| GET | `/api/v1/purchases/queue` | قائمة "المطلوب شراؤه": بنود الطلبات المؤكدة التي لم تُشترَ بعد | staff | `purchases.record` |
| POST | `/api/v1/purchases` | تسجيل عملية شراء لبنود طلبات مؤكدة (تُثبَّت عملتها وسعر صرفها، والمورد اختياري؛ السعر لكل بند أو إجمالي أو خصم، وبلا سعر يؤخذ سعر الموقع) | staff | `purchases.record` |
| GET | `/api/v1/purchases/:id` | تفاصيل عملية شراء | staff | `purchases.view` |
| PATCH | `/api/v1/purchases/:id` | تعديل بيانات عملية الشراء غير المالية | staff | `purchases.record` |
| POST | `/api/v1/purchases/:id/ship` | وضع علامة "شُحن من المورد" مع رقم التتبع | staff | `purchases.record` |
| POST | `/api/v1/purchases/:id/cancel` | إبطال عملية شراء أو بند منها (بسبب) | staff | `purchases.record` |
| POST | `/api/v1/purchase-items/:id/correct-cost` | تصحيح تكلفة بند مشتريات (قيد تعديل موثّق بسبب) | staff | `purchases.pay_supplier` |
| POST | `/api/v1/supplier-payments` | تسجيل دفعة لمورد (سجل مالي لا يُعدَّل — العكس بقيد مستقل) | staff | `purchases.pay_supplier` |
| POST | `/api/v1/supplier-payments/:id/reverse` | عكس دفعة مورد (قيد معاكس بسبب) | staff | `purchases.pay_supplier` |

### warehouse

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/warehouses` | المستودعات | staff | — |
| GET | `/api/v1/warehouses/summary` | موجودات كل مستودع الآن (عدد الطرود والقطع والمطابقة والتالف) — بلا تكاليف ولا بيانات عملاء | staff | `warehouse.view` `warehouse.view_all` `warehouse.manage` `shipments.view` `warehouse.scan` `warehouse.receive` |
| GET | `/api/v1/inventory/movements` | سجل حركة المخزون: من نقل أي طرد ومن أين إلى أين ومتى | staff | `warehouse.view` `warehouse.view_all` `shipments.view` `warehouse.scan` |
| POST | `/api/v1/warehouses` | إضافة مستودع | staff | `warehouse.manage` |
| PUT | `/api/v1/warehouses/:id` | تعديل مستودع | staff | `warehouse.manage` |
| GET | `/api/v1/packages` | الطرود (فلاتر المستودع/الحالة/الشحنة/بانتظار الربط) | staff | `warehouse.view` `warehouse.view_all` `shipments.view` `warehouse.scan` |
| GET | `/api/v1/packages/expected` | المشتريات المنتظر وصولها لمستودع المنشأ (بنود متبقية فقط — بلا تكاليف ولا بيانات عملاء) | staff | `warehouse.receive` `warehouse.view_all` |
| GET | `/api/v1/packages/find` | بحث/مسح: يجد طرداً برمزه المطبوع أو رقم تتبع المورد | staff | `warehouse.view` `warehouse.view_all` `shipments.view` `warehouse.scan` |
| POST | `/api/v1/packages/receive` | استلام طرد في مستودع المصدر (يولّد رمز الطرد؛ التكرار محمي بمفتاح) | staff | `warehouse.receive` |
| POST | `/api/v1/packages/transition` | تحريك طرود إلى حالة تالية (مسح جماعي) مع سجل حركة المخزون | staff | `warehouse.move` `warehouse.scan` `shipments.manage` |
| POST | `/api/v1/packages/labels` | ملصقات PDF بباركود حقيقي (Code 128 + QR) لعدة طرود | staff | `packages.label` |
| GET | `/api/v1/packages/:id` | تفاصيل الطرد: المحتويات، الحركات، حامل الطرد الحالي | staff | `warehouse.view` `warehouse.view_all` `shipments.view` `warehouse.scan` |
| GET | `/api/v1/packages/:id/label` | ملصق PDF لطرد واحد (بدون بيانات العميل) | staff | `packages.label` |
| PATCH | `/api/v1/packages/:id` | تعديل قياسات الطرد/ملاحظاته (تُحسب الأبعاد الحجمية تلقائياً) | staff | `warehouse.receive` `warehouse.move` |
| POST | `/api/v1/packages/:id/match` | ربط طرد مستلم بلا بيانات (بحاجة لمطابقة) ببنود الطلبات | staff | `warehouse.receive` |
| POST | `/api/v1/packages/:id/cancel` | إلغاء طرد لم يغادر (إدخال خاطئ) | staff | `warehouse.manage` |
| POST | `/api/v1/package-items/:id/confirm-loss` | تأكيد فقدان كمية من بند طرد (يُسجَّل خسارة موثّقة) | staff | `warehouse.manage` `exceptions.manage` |
| POST | `/api/v1/package-items/:id/mark-found` | العثور على كمية كانت مفقودة | staff | `warehouse.move` `warehouse.manage` `exceptions.manage` |
| GET | `/api/v1/receiving/expected` | بنود الطلبات المنتظر وصولها (بلا تكاليف ولا بيانات عملاء) — بحث برقم الطلب أو تتبع المورد أو اسم المنتج | staff | `warehouse.receive` `warehouse.view_all` |
| POST | `/api/v1/receiving/receive` | استلام بنود طلبات في المستودع (قبل تعبئتها في كرتونة) | staff | `warehouse.receive` |
| GET | `/api/v1/order-items/:id/photos` | صور بند طلب (الملتقطة عند الاستلام في مستودع المنشأ) | staff | `orders.view_all` `orders.view_assigned` `warehouse.view` `warehouse.view_all` `warehouse.receive` `warehouse.move` `warehouse.manage` |
| GET | `/api/v1/orders/:id/item-photos` | صور بضاعة الطلب لكل البنود التي يراها المستخدم | staff | `orders.view_all` `orders.view_assigned` `warehouse.view` `warehouse.view_all` `warehouse.receive` `warehouse.move` `warehouse.manage` |
| POST | `/api/v1/order-items/:id/photos` | إضافة صور لبند مستلم (تظهر للعميل في التتبع) | staff | `warehouse.receive` `warehouse.manage` |
| PATCH | `/api/v1/item-photos/:id` | إظهار صورة للعميل أو إخفاؤها عنه | staff | `warehouse.receive` `warehouse.manage` |
| DELETE | `/api/v1/item-photos/:id` | حذف صورة بند (تختفي عن الموظفين والعميل) | staff | `warehouse.receive` `warehouse.manage` |
| GET | `/api/v1/receiving/stock` | البضاعة المستلمة بانتظار التعبئة في كرتونة | staff | `warehouse.receive` `warehouse.move` `warehouse.view` `warehouse.view_all` |
| POST | `/api/v1/receiving/pack` | تعبئة كرتونة من البضاعة المستلمة (من طلب واحد أو عدة طلبات) | staff | `warehouse.receive` `warehouse.move` |
| POST | `/api/v1/receiving/void` | إلغاء استلام كمية سُجّلت بالخطأ (غير المعبّأ فقط؛ تعود «بانتظار الوصول») | staff | `warehouse.manage` |
| POST | `/api/v1/packages/:id/unpack` | فك كرتونة لم تغادر: تعود محتوياتها إلى «بانتظار التعبئة» | staff | `warehouse.receive` `warehouse.manage` |

### shipments

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/shipments` | الشحنات (فلاتر الحالة/المالية/طريقة التكلفة/المنشأ/التاريخ) | staff | `shipments.view` `shipments.manage` |
| GET | `/api/v1/shipments/open` | الشحنات المفتوحة (مسودة/مؤكدة) لإضافة طرود إليها | staff | `shipments.manage` |
| POST | `/api/v1/shipments` | إنشاء شحنة (مجمّعة أو فردية) مع طرودها | staff | `shipments.manage` |
| POST | `/api/v1/shipments/bulk` | إجراء جماعي على عدة شحنات (تأكيد/مغادرة/وصول/استلام/جمارك/طلب إغلاق) | staff | `shipments.manage` `warehouse.receive` |
| GET | `/api/v1/shipments/:id` | تفاصيل الشحنة: الطرود، المصاريف، التكاليف، قائمة الإغلاق (حسب الصلاحية) | staff | `shipments.view` `shipments.manage` |
| PATCH | `/api/v1/shipments/:id` | تعديل بيانات الشحنة (طريقة التكلفة تُقفل بعد أول مصروف) | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/packages` | إضافة طرود إلى الشحنة | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/packages/remove` | إزالة طرود من الشحنة | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/confirm` | تأكيد الشحنة | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/depart` | مغادرة الشحنة (تتحرك طرودها إلى الشحن الدولي) | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/customs` | حالة الجمارك: pending أو cleared | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/arrive` | وصول الشحنة إلى بلد الوجهة | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/receive` | استلام الشحنة في مستودع الوجهة (كامل أو جزئي مع تسجيل النواقص) | staff | `shipments.manage` `warehouse.receive` |
| POST | `/api/v1/shipments/:id/cancel` | إلغاء الشحنة (قبل المغادرة) بسبب | staff | `shipments.manage` |
| POST | `/api/v1/shipments/:id/request-closure` | طلب الإغلاق المالي (أو سحب الطلب) — الإغلاق نفسه للإدارة فقط | staff | `shipments.manage` `shipments.expenses` `shipments.close` |
| GET | `/api/v1/shipments/:id/close-checklist` | قائمة فحص الإغلاق المالي (مانعة/تحذيرية) | staff | `shipments.close` `shipments.view_finance` |
| POST | `/api/v1/shipments/:id/close` | الإغلاق المالي (يحفظ لقطة نهائية ويقفل السجلات) | staff | `shipments.close` |
| POST | `/api/v1/shipments/:id/reopen` | إعادة فتح شحنة مغلقة ماليًا (صلاحية خاصة + سبب + تدقيق) | staff | `shipments.reopen` |
| GET | `/api/v1/financial-closures/:id` | اللقطة المالية المحفوظة عند الإغلاق | staff | `shipments.close` `shipments.view_finance` |

### deliveries

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/deliveries` | التوصيلات (المندوب يرى توصيلاته فقط) | staff | `deliveries.view_all` `deliveries.assign` `deliveries.view_own` |
| GET | `/api/v1/deliveries/deliverable` | الطرود الجاهزة للتسليم في مستودعات الوجهة | staff | `deliveries.assign` |
| GET | `/api/v1/couriers` | المندوبون | staff | `deliveries.assign` `deliveries.view_all` |
| POST | `/api/v1/deliveries/preview` | معاينة المبلغ المستحق عند التسليم قبل إسناد التوصيلة | staff | `deliveries.assign` |
| POST | `/api/v1/deliveries` | إسناد توصيلة إلى مندوب | staff | `deliveries.assign` |
| GET | `/api/v1/deliveries/:id` | تفاصيل التوصيلة والمحاولات والتحصيلات | staff | `deliveries.view_all` `deliveries.assign` `deliveries.view_own` |
| POST | `/api/v1/deliveries/:id/out` | خروج المندوب بالطرود للتوصيل | staff | `deliveries.update_own` `deliveries.assign` |
| POST | `/api/v1/deliveries/:id/outcome` | تسجيل نتيجة التوصيل: تسليم كامل/جزئي/فشل/مرتجع + التحصيل النقدي (يبقى معلّقاً حتى التسوية) | staff | `deliveries.update_own` `deliveries.assign` |
| POST | `/api/v1/deliveries/:id/reschedule` | إعادة جدولة توصيلة فاشلة/جزئية | staff | `deliveries.assign` |
| POST | `/api/v1/deliveries/:id/reassign` | تغيير المندوب | staff | `deliveries.assign` |
| POST | `/api/v1/deliveries/:id/cancel` | إلغاء توصيلة بسبب | staff | `deliveries.assign` |
| POST | `/api/v1/deliveries/:id/commission` | تحديد عمولة التوصيل (للجملة: بالسقف المسموح) | staff | `deliveries.set_commission` |

### finance

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/payments` | دفعات العملاء (الحالة/النوع/الطريقة/التاريخ) | staff | `payments.view` |
| POST | `/api/v1/payments` | تسجيل دفعة عميل (تُقفل عملتها وسعر صرفها وقت التسجيل؛ التكرار محمي بمفتاح) | staff | `payments.record` |
| GET | `/api/v1/payments/boxes` | الصناديق التي قد تصل إليها دفعة الزبون (الاسم وحامل الصندوق فقط، دون أرصدة) | staff | `payments.record` |
| GET | `/api/v1/box-payments` | دفعات زبائن تنتظر تأكيد حامل الصندوق (حامل الصندوق يرى صندوقه فقط) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/box-payments/:id/confirm` | حامل الصندوق يؤكّد استلام الدفعة: تُعتمد وتدخل رصيد الصندوق (مرة واحدة) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/box-payments/:id/missing` | حامل الصندوق يبلّغ أن الدفعة لم تصل أو وصل مبلغ مختلف (تبقى معلّقة) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/payments/:id/approve` | اعتماد دفعة (فصل المهام: لا يعتمد من سجّلها) | staff | `payments.approve` |
| POST | `/api/v1/payments/:id/reject` | رفض دفعة بسبب، أو سحب من سجّلها لها قبل أن يؤكّدها الصندوق | staff | `payments.approve` `payments.record` |
| POST | `/api/v1/payments/:id/reverse` | عكس دفعة معتمدة بقيد معاكس (لا يُحذف السجل) | staff | `payments.reverse` |
| GET | `/api/v1/expenses` | المصاريف (مالك واحد لكل مصروف: طلب/شحنة/عام) | staff | `expenses.view` `shipments.expenses` |
| POST | `/api/v1/expenses` | تسجيل مصروف على مالك واحد فقط — يمنع احتساب المصروف مرتين | staff | `expenses.record` `shipments.expenses` |
| PATCH | `/api/v1/expenses/:id` | تعديل مصروف قيد الانتظار (المعتمد يُصحَّح بقيد تعديل) | staff | `expenses.record` `expenses.approve` `shipments.expenses` |
| POST | `/api/v1/expenses/:id/approve` | اعتماد مصروف | staff | `expenses.approve` |
| POST | `/api/v1/expenses/:id/void` | إلغاء مصروف بسبب | staff | `expenses.record` `expenses.approve` `shipments.expenses` |
| POST | `/api/v1/expenses/:id/adjust` | قيد تعديل على مصروف معتمد (موجب أو سالب) بدل تعديل الأصل | staff | `expenses.record` |
| GET | `/api/v1/expense-categories` | فئات المصاريف | staff | — |
| POST | `/api/v1/expense-categories` | إضافة/تعديل فئة مصاريف | staff | `settings.manage` |
| GET | `/api/v1/fx-rates` | سجل أسعار الصرف (وحدات العملة لكل 1 دولار) | staff | — |
| GET | `/api/v1/fx-rates/current` | الأسعار الحالية لكل عملة | staff | — |
| POST | `/api/v1/fx-rates` | إضافة سعر صرف جديد (لا يغيّر الأرقام السابقة؛ تغيّر >25% يحتاج تأكيداً) | staff | `fx.manage` |
| GET | `/api/v1/courier-balances` | أرصدة المناديب: المحصَّل − المسوّى (المندوب يرى رصيده فقط) | staff | `settlements.manage` `deliveries.view_all` `deliveries.view_own` |
| GET | `/api/v1/couriers/:id/open-collections` | التحصيلات المفتوحة لمندوب (غير مسوّاة) | staff | `settlements.manage` `deliveries.view_all` `deliveries.view_own` |
| GET | `/api/v1/settlements` | التسويات مع المناديب | staff | `settlements.manage` `deliveries.view_all` |
| POST | `/api/v1/settlements` | تسوية نقدية مع مندوب: استلام مبلغ مقابل تحصيلات محددة (جزئي مسموح) | staff | `settlements.manage` |
| GET | `/api/v1/settlements/:id` | تفاصيل تسوية | staff | `settlements.manage` `deliveries.view_all` |
| POST | `/api/v1/settlements/:id/void` | إلغاء تسوية بقيد معاكس | staff | `settlements.manage` |
| GET | `/api/v1/cashboxes` | الصناديق النقدية وأرصدتها (المندوب يرى صندوقه فقط) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cashboxes` | إنشاء صندوق (مع رصيد افتتاحي) — ما يقبضه حامله عند التسليم يدخل الصندوق تلقائياً | staff | `cashbox.manage` |
| PUT | `/api/v1/cashboxes/:id` | تعديل صندوق (الاسم/الحامل/الإيقاف) | staff | `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/opening` | المبلغ الموجود في الصندوق عند بدء استخدامه بعملة معيّنة (مرة واحدة لكل عملة) | staff | `cashbox.manage` |
| GET | `/api/v1/cashboxes/:id` | كشف الصندوق: الرصيد وكل حركة دخلت أو خرجت | staff | `cashbox.use` `cashbox.manage` |
| GET | `/api/v1/cashboxes/:id/closing-preview` | ما يجب أن يكون في الصندوق الآن (قبل الجرد والتسكير) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/close` | تسكير الصندوق: جرد المبلغ الفعلي، تسجيل الفرق، وتأكيد تحصيلات المندوب | staff | `cashbox.use` `cashbox.manage` |
| GET | `/api/v1/cashboxes/:id/closings` | سجل تسكيرات الصندوق | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/movements` | سحب شخصي / تسليم للإدارة (تدوير رأس المال) / إيداع — ليست مصاريف | staff | `cashbox.use` `cashbox.manage` |
| GET | `/api/v1/cashboxes/:id/transfer-targets` | الصناديق التي يمكن التحويل إليها | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/transfers` | تحويل نقد من هذا الصندوق إلى صندوق آخر (حركتان مرتبطتان، ليست مصروفاً ولا دخلاً) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/exchanges` | تصريف عملة داخل الصندوق نفسه (خرج مبلغ بعملة ودخل بدله مبلغ بعملة أخرى) — ليس مصروفاً ولا دخلاً | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cash-movements/:id/void` | إلغاء حركة صندوق أُدخلت خطأً (قبل التسكير فقط) | staff | `cashbox.manage` |
| GET | `/api/v1/cash-sends` | المبالغ التي أرسلتها الإدارة لحاملي الصناديق (المندوب يرى ما أُرسل إليه فقط) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/sends` | إرسال مبلغ لحامل الصندوق خارج الطلبات — لا يدخل الرصيد قبل أن يؤكّد استلامه | staff | `cashbox.manage` |
| POST | `/api/v1/cash-sends/:id/confirm` | حامل الصندوق يؤكّد استلام المبلغ فيدخل رصيده (مرة واحدة) | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cash-sends/:id/problem` | حامل الصندوق يبلّغ أن المبلغ لم يصل أو وصل مختلفاً | staff | `cashbox.use` `cashbox.manage` |
| POST | `/api/v1/cash-sends/:id/cancel` | إلغاء مبلغ مرسل لم يؤكَّد استلامه | staff | `cashbox.manage` |
| POST | `/api/v1/cashboxes/:id/expenses` | مصروف مدفوع نقداً من الصندوق (يسجّله حامل الصندوق ويعتمده المحاسب) | staff | `cashbox.use` `cashbox.manage` |

### commissions

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/commission-rate` | نسبة عمولة المبيعات السارية (كما تظهر في الإعدادات) | staff | `commissions.manage` `commissions.approve` `commissions.view_all` |
| GET | `/api/v1/commission-rate/now` | النسبة التي تُطبَّق على ربح الطلب الجديد (تظهر لمن يدخل الطلب) | staff | `commissions.view_own` |
| POST | `/api/v1/commission-rate` | تعديل نسبة عمولة المبيعات من بداية شهر (نسخة سياسة جديدة معتمدة) — تتطلب أيضاً commissions.approve | staff | `commissions.manage` |
| GET | `/api/v1/commission-policies` | سياسات العمولة (قابلة للتعديل دون تغيير الكود) | staff | `commissions.manage` `commissions.approve` `commissions.view_all` |
| POST | `/api/v1/commission-policies` | إنشاء/تعديل مسودة سياسة (شرائح، طريقة الاحتساب، شرط الاستحقاق، عمولة التوصيل) | staff | `commissions.manage` |
| POST | `/api/v1/commission-policies/simulate` | مقارنة طريقتي الاحتساب لربح شهري معيّن قبل اعتماد السياسة | staff | `commissions.manage` `commissions.approve` `commissions.view_all` |
| GET | `/api/v1/commission-policies/:id` | تفاصيل سياسة | staff | `commissions.manage` `commissions.approve` `commissions.view_all` |
| POST | `/api/v1/commission-policies/:id/new-version` | نسخة جديدة من سياسة معتمدة للتعديل | staff | `commissions.manage` |
| POST | `/api/v1/commission-policies/:id/approve` | اعتماد سياسة (فصل المهام عن معدّها) | staff | `commissions.approve` |
| POST | `/api/v1/commission-policies/:id/retire` | تقاعد سياسة بسبب | staff | `commissions.approve` |
| GET | `/api/v1/commission-runs` | كشوف العمولات الشهرية | staff | `commissions.manage` `commissions.approve` `commissions.view_all` |
| GET | `/api/v1/commission-runs/preview` | كشف عمولات حي لشهر (لا يُخزَّن) | staff | `commissions.manage` `commissions.approve` `commissions.view_all` |
| POST | `/api/v1/commission-runs` | توليد كشف عمولات شهري | staff | `commissions.manage` |
| GET | `/api/v1/commission-runs/:id` | تفاصيل كشف عمولات (الإدارة: الكل — الموظف: بنوده هو فقط في كشف معتمد) | staff | `commissions.manage` `commissions.approve` `commissions.view_all` `commissions.view_own` |
| POST | `/api/v1/commission-runs/:id/approve` | اعتماد الكشف | staff | `commissions.approve` |
| POST | `/api/v1/commission-runs/:id/pay` | تسجيل الصرف (كل الموظفين أو بعضهم) | staff | `commissions.approve` |
| POST | `/api/v1/commission-runs/:id/void` | إلغاء كشف بسبب | staff | `commissions.approve` |
| GET | `/api/v1/me/commissions` | عمولاتي (الشهر الحالي المباشر + الكشوف المعتمدة) | staff | `commissions.view_own` |

### tasks

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/tasks` | المهام (مهامي أو الكل حسب الصلاحية) | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| GET | `/api/v1/tasks/counts` | عدد المهام المفتوحة والمتأخرة (شارة القائمة) | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks` | إنشاء مهمة يدوية وإسنادها إلى موظف أو دور | staff | `tasks.manage` |
| POST | `/api/v1/tasks/run-rules` | تشغيل قواعد المهام الآن | staff | `tasks.manage` |
| GET | `/api/v1/tasks/rules` | قواعد المهام التلقائية ومعاملاتها | staff | `tasks.manage` `settings.manage` |
| PATCH | `/api/v1/tasks/rules/:key` | تعديل قاعدة مهام (تفعيل/معاملات/دور مسؤول/أولوية) | staff | `tasks.manage` `settings.manage` |
| GET | `/api/v1/tasks/:id/events` | سجل أحداث المهمة | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks/:id/start` | بدء العمل على مهمة | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks/:id/complete` | إنجاز مهمة | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks/:id/dismiss` | إهمال مهمة بسبب | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks/:id/reopen` | إعادة فتح مهمة | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks/:id/snooze` | تأجيل مهمة حتى وقت محدد بسبب | staff | `tasks.view_own` `tasks.view_all` `tasks.manage` |
| POST | `/api/v1/tasks/:id/assign` | إسناد مهمة إلى موظف/دور | staff | `tasks.manage` |

### exceptions

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/exceptions` | الاستثناءات والمشاكل المفتوحة على الطلبات | staff | `exceptions.manage` `orders.view_all` `orders.view_assigned` |
| GET | `/api/v1/exceptions/types` | أنواع الاستثناءات | staff | — |
| POST | `/api/v1/exceptions` | فتح استثناء على طلب | staff | `exceptions.manage` |
| POST | `/api/v1/exceptions/:id/resolve` | معالجة أو إهمال استثناء مع وصف الحل | staff | `exceptions.manage` |
| POST | `/api/v1/exceptions/:id/reopen` | إعادة فتح استثناء بسبب | staff | `exceptions.manage` |

### notifications

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/notifications` | سجل رسائل العملاء (مجهّزة/مرسلة/فاشلة) مع رابط wa.me للإرسال اليدوي | staff | `notifications.view` `notifications.send` |
| GET | `/api/v1/notifications/status` | حالة مزود واتساب الآلي (هل هو مهيّأ؟) | staff | `notifications.view` `settings.manage` |
| GET | `/api/v1/notification-templates` | قوالب رسائل واتساب | staff | `notifications.view` `notifications.send` `settings.manage` |
| PATCH | `/api/v1/notification-templates/:key` | تعديل نص قالب أو تفعيله | staff | `settings.manage` |
| POST | `/api/v1/notifications/:id/confirm-sent` | تأكيد الموظف أنه أرسل الرسالة فعلاً من واتساب الخاص به | staff | `notifications.send` |
| POST | `/api/v1/notifications/:id/retry` | إعادة محاولة رسالة آلية فاشلة (يتطلب مزوداً مهيّأً) | staff | `notifications.send` |
| POST | `/api/v1/notifications/:id/cancel` | إلغاء رسالة لم تُرسَل | staff | `notifications.send` |

### reports

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/reports/dashboard` | لوحة المؤشرات: كل مؤشر يذكر أساس تاريخه وهل هو مؤقت | staff | `dashboard.view` `dashboard.finance` |
| GET | `/api/v1/reports/pnl` | ربح الشركة: المبيعات − التكلفة − المصاريف المباشرة − العمولات − المصاريف العامة (الاعتراف عند التسليم) | staff | `reports.finance` |
| GET | `/api/v1/reports/shipments` | تقرير الشحنات: تكلفة ورسوم وربح كل شحنة (التكاليف المجمّعة لا تُقسَّم على الطلبات) | staff | `reports.finance` |
| GET | `/api/v1/reports/employees` | أداء الموظفين (مبيعات/ربح/عمولات) | staff | `reports.finance` `reports.view` |
| GET | `/api/v1/reports/customers` | تقرير العملاء | staff | `reports.view` `reports.finance` |
| GET | `/api/v1/reports/expenses` | تقرير المصاريف حسب الفئة والمالك | staff | `reports.finance` |
| GET | `/api/v1/reports/cashflow` | التدفق النقدي | staff | `reports.finance` |
| GET | `/api/v1/reports/receivables` | الذمم المستحقة على العملاء | staff | `reports.finance` |

### exports

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/exports` | مجموعات البيانات القابلة للتصدير لهذا المستخدم والصيغ المتاحة | staff | `exports.run` |
| GET | `/api/v1/exports/:dataset` | تنزيل ملف تصدير بنفس فلاتر الشاشة (csv/xlsx/pdf) — يُسجَّل في سجل العمليات | staff | `exports.run` |

### imports

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/imports/meta` | أنواع الاستيراد وحقولها | staff | `imports.manage` |
| GET | `/api/v1/imports` | دفعات الاستيراد | staff | `imports.manage` |
| POST | `/api/v1/imports` | رفع ملف Excel/CSV واقتراح ربط الأعمدة (لا يُنشأ شيء بعد) | staff | `imports.manage` |
| GET | `/api/v1/imports/:id` | حالة دفعة استيراد والربط والإحصاءات | staff | `imports.manage` |
| PUT | `/api/v1/imports/:id/mapping` | تأكيد ربط الأعمدة وخيارات الاستيراد (يعيد ضبط أي تحقق سابق) | staff | `imports.manage` |
| POST | `/api/v1/imports/:id/validate` | تحقق تجريبي: يبيّن الصالح/الخطأ/المكرر دون إنشاء أي سجل | staff | `imports.manage` |
| GET | `/api/v1/imports/:id/rows` | صفوف الدفعة ونتيجة التحقق لكل صف | staff | `imports.manage` |
| GET | `/api/v1/imports/:id/errors` | تنزيل الصفوف المرفوضة/المكررة (CSV) مع سبب كل صف | staff | `imports.manage` |
| POST | `/api/v1/imports/:id/commit` | اعتماد الاستيراد (مرة واحدة فقط؛ إعادة رفع نفس الملف لا تكرر السجلات) | staff | `imports.manage` |

### team

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/users` | الموظفون (دليل للاختيار؛ البيانات الحساسة لمن يملك team.manage) | staff | — |
| POST | `/api/v1/users` | إنشاء موظف (كلمة مرور مؤقتة تظهر مرة واحدة ويُجبَر على تغييرها) | staff | `team.manage` |
| GET | `/api/v1/users/:id` | ملف موظف: أدواره واستثناءاته ونطاقه | staff | `team.manage` |
| PATCH | `/api/v1/users/:id` | تعديل بيانات موظف | staff | `team.manage` |
| PUT | `/api/v1/users/:id/roles` | تعيين أدوار الموظف (لا تُمنح صلاحية لا تملكها أنت) | staff | `team.manage` |
| PUT | `/api/v1/users/:id/overrides` | استثناءات صلاحيات فردية (سماح/منع — المنع يغلب) | staff | `team.manage` |
| PUT | `/api/v1/users/:id/scopes` | نطاق الموظف: مستودعات/شحنات محددة | staff | `team.manage` |
| POST | `/api/v1/users/:id/active` | تفعيل/تعطيل موظف (التعطيل ينهي جلساته؛ آخر مدير لا يُعطَّل) | staff | `team.manage` |
| POST | `/api/v1/users/:id/password` | تعيين كلمة مرور مؤقتة (تظهر مرة واحدة) وإنهاء جلساته | staff | `team.manage` |
| POST | `/api/v1/users/:id/reset-link` | رابط استعادة كلمة المرور صالح ساعة واحدة (يُسلَّم للموظف بأمان) | staff | `team.manage` |
| POST | `/api/v1/users/:id/reset-2fa` | تصفير المصادقة الثنائية لموظف فقد جهازه (بسبب موثّق) | staff | `team.manage` |
| GET | `/api/v1/roles` | الأدوار وصلاحياتها | staff | `roles.manage` `team.manage` |
| POST | `/api/v1/roles` | إنشاء دور مخصّص | staff | `roles.manage` |
| PUT | `/api/v1/roles/:key` | تعديل صلاحيات دور (يُنهي جلسات حامليه ليسري التغيير فوراً) | staff | `roles.manage` |
| DELETE | `/api/v1/roles/:key` | حذف دور مخصّص غير مُسنَد | staff | `roles.manage` |
| GET | `/api/v1/permissions` | فهرس الصلاحيات المتاحة (للشاشات التي تعدّل الأدوار) | staff | `roles.manage` `team.manage` |

### settings

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/settings` | كل الإعدادات مع القيم الافتراضية وهل عُدّلت | staff | `settings.manage` |
| PUT | `/api/v1/settings/:key` | تعديل إعداد (يُتحقق من نوعه وقيمه ويُسجَّل القديم والجديد في سجل العمليات) | staff | `settings.manage` |
| DELETE | `/api/v1/settings/:key` | إعادة الإعداد إلى قيمته الافتراضية | staff | `settings.manage` |

### audit

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| GET | `/api/v1/audit` | سجل العمليات: من/ماذا/متى/لماذا (لا يمكن تعديله أو حذفه) | staff | `audit.view` |
| GET | `/api/v1/audit/logins` | سجل الدخول (ناجح/فاشل) مع العنوان والجهاز | staff | `audit.view` |
| GET | `/api/v1/audit/:id` | تفاصيل قيد تدقيق (القيم قبل/بعد) | staff | `audit.view` |

### files

| الطريقة | المسار | الوصف | الدخول | الصلاحيات (إحداها) |
|---|---|---|---|---|
| POST | `/api/v1/attachments` | رفع مرفق (JPG/PNG/WEBP/PDF؛ يُفحص المحتوى لا الامتداد) | staff | — |
| GET | `/api/v1/attachments` | مرفقات سجلّ واحد (بشرط صلاحية رؤية السجل نفسه) | staff | — |
| GET | `/api/v1/attachments/:id` | تنزيل مرفق (بشرط صلاحية رؤية الكيان المرتبط به) | staff | — |
| GET | `/api/v1/attachments/:id/url` | رابط موقّع قصير العمر (5 دقائق) لعرض المرفق في <img>/<a> | staff | — |
| DELETE | `/api/v1/attachments/:id` | حذف مرفق (ناعم: يبقى أثره في التدقيق) | staff | — |
| GET | `/api/v1/files/:id` | تنزيل عبر رابط موقّع (exp + sig) بدون جلسة | public | — |
