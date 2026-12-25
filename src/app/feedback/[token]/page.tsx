import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { config } from '@/server/env';
import { AppError } from '@/server/errors';
import { getDb } from '@/server/db';
import { getPublicConfig } from '@/server/portal/config';
import { getFeedbackForm } from '@/server/portal';
import { clientIp } from '@/server/ratelimit';
import { PortalShell } from '../../_portal/shell';
import { FeedbackForm } from './form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'قيّم طلبك', robots: { index: false, follow: false, nocache: true }, referrer: 'no-referrer' };

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export default async function FeedbackPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const cfg = await getPublicConfig();
  const ip = clientIp(await headers(), config.trustProxy, config.clientIpHeader);
  let form: Awaited<ReturnType<typeof getFeedbackForm>> | null = null;
  let problem: string | null = null;
  try {
    form = await getFeedbackForm(await getDb(), safeDecode(token).slice(0, 120), { ip });
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    problem = e.status === 404 ? 'رابط التقييم غير صحيح. تأكّد من نسخه كاملاً من الرسالة التي وصلتك.' : e.message;
  }
  return (
    <PortalShell cfg={cfg}>
      {form ? (
        <FeedbackForm token={safeDecode(token)} initial={form} />
      ) : (
        <div className="auth-card" style={{ margin: '0 auto', textAlign: 'center' }} role="alert">
          <h1>تعذّر فتح التقييم</h1>
          <p className="muted" style={{ margin: 0 }}>{problem}</p>
        </div>
      )}
    </PortalShell>
  );
}
