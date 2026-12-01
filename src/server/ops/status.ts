import type { Db } from '../db';
import { config } from '../env';
import { loadSettings } from '../settings';
import { APP_VERSION } from '@/lib/version';
import { backupConfigFromEnv } from './backup-job';
import { readBackupStatus, type BackupStatus } from './backup';
import { getWhatsAppProvider } from './notifications';

export interface SystemStatus {
  version: string;
  database: 'pg' | 'pglite';
  time: string;
  taskRulesLastRunAt: string | null;
  /** messages waiting for the provider — a growing, old backlog means the worker (or the cron hook) is not running */
  queue: { waiting: number; oldestAt: string | null };
  whatsapp: { mode: 'manual_links' | 'cloud_api'; providerConfigured: boolean };
  backup: {
    configured: boolean;
    intervalHours: number;
    retentionDays: number;
    restoreTestAvailable: boolean;
    last: BackupStatus | null;
  };
  security: { trustProxy: boolean; production: boolean; cronHook: boolean };
  /** plain-language things an administrator should fix (empty = nothing to report) */
  warnings: string[];
}

export async function getSystemStatus(db: Db, now = new Date()): Promise<SystemStatus> {
  const bk = backupConfigFromEnv();
  const last = await readBackupStatus(db);
  const t = (await db.query<{ value: string }>("SELECT value::text AS value FROM settings WHERE key = '_tasks.last_run'")).rows[0];
  const q = (await db.query<{ n: number; oldest: string | null }>("SELECT count(*)::int AS n, min(created_at) AS oldest FROM notifications WHERE status = 'queued'")).rows[0];
  const provider = getWhatsAppProvider();
  const restoreTestAvailable = db.driver === 'pglite' || !!bk.scratchUrl;

  const warnings: string[] = [];
  if (!bk.passphrase) warnings.push('النسخ الاحتياطي المشفّر غير مفعّل: اضبط مفتاح التشفير BACKUP_ENCRYPTION_KEY وشغّل عامل الخلفية.');
  else {
    if (!last) warnings.push('لم تُنفَّذ أي نسخة احتياطية بعد. تأكد أن عامل الخلفية يعمل أو شغّل أمر النسخ يدوياً.');
    else if (!last.ok) warnings.push(`آخر محاولة نسخ احتياطي فشلت: ${last.error ?? 'سبب غير معروف'}`);
    else if (now.getTime() - new Date(last.at).getTime() > bk.intervalHours * 2 * 3_600_000) warnings.push('آخر نسخة احتياطية ناجحة أقدم من ضعف الفترة المضبوطة — تحقق من عمل عامل الخلفية.');
    if (last?.ok && last.verified === null) warnings.push('آخر نسخة لم تُختبر بالاسترجاع: اضبط المتغيّر BACKUP_VERIFY_URL ليُجرى اختبار استرجاع تلقائي.');
  }
  if (q.n > 0 && q.oldest && now.getTime() - new Date(q.oldest).getTime() > 30 * 60_000) warnings.push(`هناك ${q.n} رسالة في طابور الإرسال منذ أكثر من 30 دقيقة — تحقق من عامل الخلفية ومن إعداد مزود واتساب.`);
  if (!(await loadSettings(db)).get<string>('company.whatsapp_number')) warnings.push('رقم واتساب الرسمي غير مضبوط: لا يظهر زر «تواصل معنا عبر واتساب» للعملاء في صفحات التتبع. اضبطه من الإعدادات ← الشركة والهوية.');
  if (config.isProd && !config.trustProxy) warnings.push('إعداد TRUST_PROXY غير مفعّل: عنوان IP في سجل العمليات وسجل الدخول لن يُسجَّل (فعّله فقط خلف وكيل عكسي موثوق).');
  if (config.isProd && !config.appUrl.startsWith('https://')) warnings.push('عنوان التطبيق APP_URL ليس HTTPS — روابط التتبع والاستعادة يجب أن تكون عبر HTTPS.');

  return {
    version: APP_VERSION,
    database: db.driver,
    time: now.toISOString(),
    taskRulesLastRunAt: t ? new Date(Number(JSON.parse(t.value))).toISOString() : null,
    queue: { waiting: q.n, oldestAt: q.oldest ? new Date(q.oldest).toISOString() : null },
    whatsapp: { mode: provider.configured() ? 'cloud_api' : 'manual_links', providerConfigured: provider.configured() },
    backup: { configured: !!bk.passphrase, intervalHours: bk.intervalHours, retentionDays: bk.retentionDays, restoreTestAvailable, last },
    security: { trustProxy: config.trustProxy, production: config.isProd, cronHook: !!config.cronSecret },
    warnings,
  };
}
