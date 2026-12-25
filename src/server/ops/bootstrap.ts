import type { Db } from '../db';
import { migrate } from '../db/migrate';
import { seedBase } from '../seed/base';
import { createInitialAdmin } from '../team/service';

export class BootstrapError extends Error {}

export type AdminOutcome = 'created' | 'exists' | 'missing';

/**
 * Start-up preparation of a REAL (production) installation on a host without a command line: applies the migrations and the base data,
 * and creates the first administrator from ADMIN_BOOTSTRAP_USERNAME / _NAME / _PASSWORD while the system has no administrator yet.
 * Afterwards these values are ignored (they can never reset an existing account). The password must be changed at the first sign-in.
 * It refuses to run with DEMO_PASSWORD: invented data must never reach a real system.
 */
export async function prepareProduction(db: Db, env: Record<string, string | undefined> = process.env): Promise<{ admin: AdminOutcome }> {
  if (env.DEMO_PASSWORD) throw new BootstrapError('DEMO_PASSWORD مضبوط على نظام حقيقي. احذفه: البيانات التجريبية ممنوعة هنا.');
  if (!/^https:\/\/[^/]+/.test(env.APP_URL ?? '')) throw new BootstrapError('APP_URL يجب أن يكون عنوان الموقع ويبدأ بـ https://');
  await migrate(db);
  await seedBase(db);
  const admins = await db.query("SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.key = 'admin' LIMIT 1");
  if (admins.rowCount) return { admin: 'exists' };
  const username = env.ADMIN_BOOTSTRAP_USERNAME?.trim();
  const password = env.ADMIN_BOOTSTRAP_PASSWORD;
  if (!username || !password) return { admin: 'missing' };
  await createInitialAdmin(db, { username, fullName: env.ADMIN_BOOTSTRAP_NAME?.trim() || username, password });
  return { admin: 'created' };
}
