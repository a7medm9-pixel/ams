import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getStaffMe } from '@/server/session';
import { getDb } from '@/server/db';
import { getPublicConfig } from '@/server/portal/config';
import { loadSettings } from '@/server/settings';
import { safeNext } from '@/lib/safe-next';
import { STAFF_APP } from '@/lib/staff-app';
import { LoginFlow, type Step } from './flow';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { ...STAFF_APP, title: 'تسجيل الدخول', robots: { index: false, follow: false } };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const next = safeNext(sp.next);
  const me = await getStaffMe();
  let initial: Step = 'credentials';
  if (me) {
    if (me.security.ready) redirect(next);
    initial = me.security.mustChangePassword ? 'password' : me.security.mfaEnrolled ? 'mfa' : 'enroll';
  }
  const cfg = await getPublicConfig();
  const trustDays = (await loadSettings(await getDb())).get<number>('security.trusted_device_days');
  return <LoginFlow next={next} initialStep={initial} company={cfg.name} tagline={cfg.tagline} username={me?.user.username ?? ''} trustDays={trustDays} />;
}
