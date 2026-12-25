# النشر

> **صدق التقرير:** بُنيت صورة Docker وشُغِّلت مع PostgreSQL 16 حقيقي (عدا طبقة تثبيت `postgresql-client-16`، راجع `STATUS.md` §4)، لكن `docker compose up` كاملاً لم يُشغَّل. شغّل `docker compose config` ثم تجربة كاملة على خادم تجريبي قبل الاعتماد عليه.

> **على Render:** الخطوات الكاملة للنظام الحقيقي في [`RENDER.md`](RENDER.md) (ملف `render.production.yaml`).

## المتطلبات

| | |
|---|---|
| خادم | Linux بـ 2 vCPU و2–4GB RAM كحد أدنى لشركة واحدة؛ قرص للمرفقات والنسخ الاحتياطية |
| Docker | Engine 24+ مع Compose v2 (الطريق الموصى به) — أو Node 20.9+/22 وPostgreSQL 16 يدوياً |
| نطاق وTLS | اسم نطاق وشهادة (Caddy تلقائية، أو nginx + certbot) — **HTTPS إلزامي**؛ الكوكيات الآمنة (`__Host-`) وHSTS تعمل تحته |
| بيئات | افصل dev / staging / production (قواعد وأسرار ونطاقات منفصلة). **لا تربط بيانات أو أموال أو خدمات الشركة الحقيقية قبل اعتماد الإدارة وإعداد الأسرار** |

## 1) Docker Compose (الموصى به)

```bash
git clone <repo> ams && cd ams
cp .env.example .env
#   POSTGRES_PASSWORD   = openssl rand -hex 24                (أحرف وأرقام فقط)
#   APP_SECRET          = openssl rand -base64 48
#   APP_URL             = https://ams.example.com
#   BACKUP_ENCRYPTION_KEY = openssl rand -base64 36           ← احفظه خارج الخادم الآن
docker compose config >/dev/null && echo OK     # يتحقق من المتغيّرات الإلزامية
docker compose up -d --build
docker compose exec web npm run admin:create    # أول مدير (كلمة مرور عشوائية تُعرض مرة واحدة)
```

- `web` يستمع على `127.0.0.1:3000` فقط؛ **الوكيل العكسي** هو ما يواجه الإنترنت (أمثلة: `deploy/Caddyfile.example`، `deploy/nginx.conf.example`).
- `AUTO_MIGRATE=1` في compose: يُطبّق web (وworker) الترحيلات والبيانات الأساسية عند الإقلاع. التشغيل المتزامن آمن (قفل استشاري، مُختبَر).
- `worker` ينفّذ المهام الدورية والنسخ الاحتياطي (راجع `OPERATIONS.md`). لا تُشغّل التطبيق بلا worker في الإنتاج: طابور الرسائل والمهام الذكية والنسخ تعتمد عليه (أو استبدله بـ`POST /api/v1/internal/tick` من مجدوِل خارجي — دون النسخ الاحتياطي).
- ضع `BACKUP_HOST_DIR` على قرص/مسار **مختلف** عن بيانات القاعدة وزامنه خارج الخادم.

### تخزين الملفات الدائم (Cloudflare R2)

بدون إعداد تُحفظ الملفات المرفوعة (الإيصالات وصور الطرود والقطع) في `STORAGE_DIR` على قرص الخادم. على استضافة بلا قرص دائم (مثل Render) استخدم حاوية R2:

1. Cloudflare ← R2 ← أنشئ حاوية (Bucket) **خاصة** (لا تفعّل الوصول العام).
2. R2 ← Manage API tokens ← أنشئ مفتاحاً بصلاحية **Object Read & Write** على هذه الحاوية فقط.
3. اضبط في متغيّرات الخادم: `S3_ENDPOINT` (رابط S3 API للحاوية، مثل `https://<account-id>.r2.cloudflarestorage.com/<bucket>`)، `S3_ACCESS_KEY_ID`، `S3_SECRET_ACCESS_KEY`.
4. افتح الإعدادات ← حالة النظام: يجب أن يظهر «تخزين الملفات والصور: سحابي دائم — يعمل».

الملفات القديمة على القرص تبقى مقروءة ما دامت موجودة؛ الجديدة تذهب إلى R2.

## 2) التثبيت اليدوي (بدون Docker)

```bash
node -v                                  # 20.9+ (22 موصى به)
npm ci && npm run build
export NODE_ENV=production APP_URL=https://… APP_SECRET=… DATABASE_URL=postgres://…
export STORAGE_DIR=/var/lib/ams/files BACKUP_DIR=/var/backups/ams BACKUP_ENCRYPTION_KEY=… BACKUP_VERIFY_URL=postgres://…/postgres
npm run db:migrate && npm run db:seed && npm run admin:create
npm run start        # العملية 1
npm run worker       # العملية 2 (systemd/pm2/supervisor مع إعادة تشغيل تلقائي)
sudo apt-get install postgresql-client-16   # pg_dump/pg_restore للنسخ الاحتياطي (الإصدار ≥ إصدار الخادم)
```

أنشئ دور PostgreSQL مخصصاً للتطبيق بصلاحيات على قاعدته فقط (وليس superuser). `BACKUP_VERIFY_URL` يحتاج دوراً مسموحاً له `CREATE DATABASE` (لقاعدة مؤقتة تُحذف)، ويفضَّل دور منفصل للنسخ.

## 3) الوكيل العكسي و`TRUST_PROXY`

- فعّل `TRUST_PROXY=1` **فقط** عندما يكون التطبيق خلف وكيلك أنت. عندها يُقرأ أول عنوان في `X-Forwarded-For` (لحدود المعدّل وسجل الدخول وسجل العمليات). **يجب أن يستبدل الوكيل الترويسة بالعنوان الحقيقي للمتصل** (`proxy_set_header X-Forwarded-For $remote_addr;` في nginx؛ Caddy يفعل ذلك افتراضياً). إن مرّرها كما وصلته أمكن للمهاجم تزييف عنوانه وتجاوز الحدود.
- خلف Cloudflare أو CDN آخر: اضبط الوكيل على قراءة العنوان الحقيقي (real_ip) ثم أعد كتابة الترويسة بالقيمة الموثوقة، أو سمِّ الترويسة التي يضع فيها المضيف العنوان الحقيقي في `CLIENT_IP_HEADER` (على Render تُستخدم `cf-connecting-ip` تلقائياً).
- بدون `TRUST_PROXY` يُسجَّل العنوان «unknown» وتتشارك كل الطلبات سلّة حدّ واحدة — آمن لكنه أقل فائدة (تنبّه حالة النظام لذلك في الإنتاج).
- بحجم رفع 10MB اضبط `client_max_body_size` (nginx) أو `request_body max_size` (Caddy) على 12MB.
- خلف PgBouncer أضف `ignore_startup_parameters = options` (الجلسات تُفتح بـUTC عبر معامل بدء).

## 4) الأمان — ما هو مفعّل وما يخصّك

مفعّل في الكود: HSTS وCSP وnosniff وframe-deny · كوكي جلسة `HttpOnly; Secure; SameSite=Lax` بالبادئة `__Host-` · فحص Origin للكتابة · حدود معدّل في القاعدة (دخول، 2FA، OTP، تخمين الرمز) · قفل حساب مؤقت · 2FA (TOTP) · scrypt · صفحات التتبع `noindex/no-store/no-referrer` · مرفقات خاصة بفحص المحتوى وروابط موقّعة قصيرة · سجلات بلا أسرار · الأخطاء الداخلية تُظهر رقم مرجع فقط.

يخصّك أنت:
- **لا تُعرّض PostgreSQL** للإنترنت؛ شبكة داخلية فقط. في compose المنفذ غير منشور أصلاً.
- جدار حماية: 80/443 فقط (+ SSH مقيّد).
- حدّث نظام التشغيل والصورة دورياً؛ `npm audit --omit=dev` شهرياً. **مراجَع الآن:** يُبلغ npm عن ثغرة متوسطة في `uuid` عبر `exceljs`؛ الثغرة تخصّ `v3/v5/v6` عند تمرير `buf`، و`exceljs` يستخدم `v4()` بلا `buf` فهي **غير قابلة للاستغلال هنا**، وتُعاد المراجعة عند صدور إصدار `exceljs` مُحدَّث.
- النسخ الاحتياطية خارج الخادم ومفتاحها منفصل (`OPERATIONS.md`).
- راجع **قوانين حماية البيانات والاستضافة والتكاملات** في دول التشغيل (سوريا والإمارات والصين وغيرها) قبل الإطلاق الحقيقي (§17 من الوثيقة) — هذا قرار قانوني خارج نطاق الكود.
- **CSP:** تستخدم `'unsafe-inline'` للنصوص لأن Next.js يحقن سكربتات بدء صغيرة؛ سياسة nonce بدلاً منها مدرجة كتحسين مستقبلي في `DECISIONS.md`.

## 5) التكاملات الخارجية (اختيارية — النظام يعمل بدونها)

| الخدمة | المتغيّرات | بدونها |
|---|---|---|
| WhatsApp Business Cloud API (رسائل تتبع آلية) | `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN` | رسائل جاهزة بروابط wa.me يؤكد الموظف إرسالها يدوياً. لا يُسجَّل «أُرسلت» إلا بعد ردّ المزوّد |
| OTP لـ«طلباتي» عبر واتساب | الاثنان أعلاه + `WHATSAPP_OTP_TEMPLATE` (قالب مصادقة معتمد من Meta) + `WHATSAPP_OTP_LANG` | صفحة «طلباتي» تُظهر «الخدمة غير مهيّأة» ولا تدّعي إرسال رمز؛ التتبع بالرمز السري يعمل دائماً |

الرسائل التي تبدأها الشركة خارج نافذة 24 ساعة تحتاج **قوالب معتمدة لدى Meta**. إضافة مزوّد آخر = تنفيذ الواجهة `WhatsAppProvider` / `OtpProvider` (انظر `ARCHITECTURE.md`). ربط الناقلين وتقدير المواعيد من تاريخ الشحنات خارج هذه النسخة (`STATUS.md`).

## 6) قائمة ما قبل الإطلاق

- [ ] نطاق + HTTPS + وكيل عكسي يستبدل `X-Forwarded-For` + `TRUST_PROXY=1`
- [ ] `APP_SECRET` و`BACKUP_ENCRYPTION_KEY` و`POSTGRES_PASSWORD` مولَّدة وحُفظت نسخها خارج الخادم
- [ ] أول مدير أُنشئ ثم فُعِّل له 2FA؛ لا حسابات تجريبية (`db:seed:demo` لم يُشغَّل)
- [ ] «حالة النظام والنسخ الاحتياطي» بلا تنبيهات؛ نسخة أولى نجحت **وجُرِّبت استعادتها** (`OPERATIONS.md` §4)
- [ ] النسخ تُحفظ خارج الخادم («نسخة خارج الخادم: محفوظة» في حالة النظام) أو يُزامَن مجلدها إلى مكان خارجي
- [ ] الإعدادات: اسم الشركة، **رقم واتساب الرسمي**، العملات وأسعار الصرف، حدود الخصم، الفصل بين الصلاحيات مفعّل
- [ ] **قرارات الإدارة (§22):** سياسة العمولات معتمدة، سياسة الاعتراف المالي معتمدة من المحاسب، سياسة المرتجعات، مدد الوصول والتنبيهات — `DECISIONS.md`
- [ ] الشعار الرسمي ونطاقه (الحالي نص «AS GROUP» نائب) · ملفات Excel الفعلية استُوردت بمحاكاة وطُوبِقت مع المحاسب
- [ ] مزوّد واتساب/OTP إن لزم، وقوالب Meta معتمدة
- [ ] مراقبة خارجية على `/api/v1/health`
- [ ] مراجعة قانونية لحماية البيانات في دول التشغيل
