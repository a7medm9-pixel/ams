# واجهة الـ API

الواجهة JSON على `/api/v1`. الفهرس الكامل للمسارات (222 مساراً بطريقتها وصلاحياتها): [`API-ROUTES.md`](API-ROUTES.md)، والمواصفة الآلية OpenAPI 3.1: [`openapi.json`](openapi.json). كلاهما يُولَّد من جدول المسارات نفسه (`npm run docs`) فلا يتخلف عن الكود.

## الاتفاقيات

| الموضوع | القاعدة |
|---|---|
| **الغلاف** | نجاح: `{ "ok": true, "data": … }` — خطأ: `{ "ok": false, "error": { "code", "message", "details", "requestId" } }`. `message` بالعربية جاهزة للعرض؛ `code` ثابت للبرمجة؛ `requestId` يُعاد أيضاً في الترويسة `x-request-id` ويُسجَّل في الخادم. |
| **الأخطاء** | 400 `VALIDATION_ERROR` (تفاصيل الحقول في `details`) · 401 `UNAUTHENTICATED` · 403 ممنوع · **404 لسجل خارج نطاق المستخدم** (لا يُكشف وجوده) · 409 `VERSION_CONFLICT` / `DUPLICATE` · 422 مخالفة قاعدة عمل · 429 تجاوز الحد (مع `retry-after`) · 500 `INTERNAL` (رقم مرجع فقط، التفاصيل في سجل الخادم). |
| **المصادقة** | جلسة بكوكي `HttpOnly; SameSite=Lax` (`__Host-ams_session` عند HTTPS). لا توجد مفاتيح في المتصفح. الموظف يحتاج 2FA حسب سياسة دوره؛ حساب بكلمة مرور مؤقتة لا يصل إلا لمسارات تغييرها. بوابة العميل بجلسة منفصلة (`ams_cust`) بعد OTP. |
| **CSRF** | الكوكي `SameSite=Lax` + الكتابة JSON فقط + فحص `Origin` / `Sec-Fetch-Site` على كل تعديل. |
| **الأموال** | تُرسَل وتُعاد **نصوصاً عشرية** (`"1479.00"`) لا أرقاماً عائمة. العملة الأصلية وسعر الصرف المثبَّت وقت العملية يُحفظان مع كل سجل. |
| **التزامن** | السجلات المُحرَّرة من أكثر من موظف تحمل `version`؛ أرسل `expectedVersion` عند التعديل، وإن تغيّر السجل يُعاد 409 `VERSION_CONFLICT` مع `currentVersion` بدل الكتابة فوق عمل الآخر بصمت. |
| **عدم التكرار** | عشرة مسارات مالية/لوجستية قد تُعاد بسبب انقطاع الشبكة تقبل الترويسة `Idempotency-Key`: `POST` على `/payments` و`/expenses` و`/expenses/:id/adjust` و`/settlements` و`/purchases` و`/supplier-payments` و`/deliveries` و`/deliveries/:id/outcome` و`/packages/receive` و`/packages/transition`. تكرار نفس المفتاح يُعيد النتيجة الأولى ولا يُنشئ سجلاً ثانياً. (التحديث الجماعي للشحنات غير مكرِّر لسبب آخر: تُتجاهل الانتقالات التي تحققت أصلاً فلا أحداث ولا رسائل مكررة.) |
| **الترقيم** | `page` و`pageSize` (حتى 200) و`sort` و`dir`؛ الاستجابة `{ rows, total, page, pageSize }`. |
| **الحدود** | حدود معدّل مخزَّنة في قاعدة البيانات (تعمل مع عدة نسخ من التطبيق): الدخول 30/10 دقائق للعنوان إضافة إلى قفل الحساب مؤقتاً بعد محاولات فاشلة، 2FA، استعادة كلمة المرور، تخمين رمز التتبع، وطلب/تحقق OTP لكل هاتف وعنوان. عنوان IP يُقرأ من `X-Forwarded-For` **فقط** عند `TRUST_PROXY=1`. |
| **التنزيل** | الملفات تُقدَّم بـ `Content-Disposition` و`nosniff` و`CSP: sandbox`؛ المرفقات عبر `GET /attachments/:id` (بجلسة وصلاحية رؤية السجل المرتبط) أو رابط موقَّع قصير العمر (5 دقائق). |
| **التصدير** | `GET /exports/:dataset` بصيغ xlsx/csv/pdf، يحترم الفلاتر والصلاحيات، ويحمي من حقن الصيغ (CSV formula injection). |

## المجموعات

`system` (صحة، بحث، حالة النظام، tick) · `portal` (تتبع، OTP، طلباتي، تقييم — بلا حساب موظف) · `auth` · `customers` · `orders` · `purchasing` · `warehouse` · `shipments` · `deliveries` · `finance` (دفعات، مصاريف، تسويات، صرف) · `commissions` · `tasks` · `exceptions` · `notifications` · `reports` · `exports` · `imports` · `team` · `settings` · `audit` · `files`.

## نقاط عامة (بلا جلسة موظف)

| المسار | الغرض | الحماية |
|---|---|---|
| `GET /health` | فحص صحة الخدمة والقاعدة للمراقبة | حد معدّل لكل عنوان |
| `GET /public/config` | هوية الشركة وحالة خدمة OTP لصفحات الدخول والتتبع | بيانات غير حساسة فقط |
| `GET /public/track/:token` | التتبع برمز سري | 128-بت، حد معدّل للتخمين، استجابة DTO عامة لا تحوي هاتفاً ولا مبالغ ولا تكاليف ولا أسماء موظفين |
| `POST /public/otp/request` · `/verify` · `GET /public/my-orders` | «طلباتي» بعد تحقق OTP | لا يُعاد نجاح إرسال إلا إذا أكد المزوّد؛ بدون مزوّد مهيّأ تُعاد حالة «غير مهيّأ» |
| `GET/POST /public/feedback/:token` | تقييم الخدمة | رمز مشتق خاص بالطلب |
| `POST /internal/tick` | مشغّل خارجي للمهام الدورية | غير موجود (404) ما لم يُضبط `CRON_SECRET`؛ مقارنة ثابتة الزمن |

## أمثلة

```bash
# الدخول (الكوكي يُحفظ)
curl -c jar -H 'content-type: application/json' -d '{"username":"owner","password":"…"}' https://ams.example.com/api/v1/auth/login

# دفعة بمفتاح عدم تكرار — إعادة الإرسال لا تُنشئ دفعة ثانية
curl -b jar -H 'content-type: application/json' -H 'Idempotency-Key: 5c1e…' \
  -d '{"orderId":"…","kind":"deposit","amount":"100","currency":"USD","method":"cash"}' \
  https://ams.example.com/api/v1/payments

# تتبع عام
curl https://ams.example.com/api/v1/public/track/ABCDE-FGHJK-MNPQR-STVWX-YZ012
```

الأسماء الدقيقة للحقول والقيود في `openapi.json` (مصدرها مخططات Zod المستخدمة فعلياً للتحقق، فلا اختلاف بين الوثيقة والتنفيذ).
