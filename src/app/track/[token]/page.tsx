import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { config } from '@/server/env';
import { AppError } from '@/server/errors';
import { getDb } from '@/server/db';
import { getPublicConfig } from '@/server/portal/config';
import { trackByToken, type PublicOrder } from '@/server/portal';
import { clientIp } from '@/server/ratelimit';
import { LightShell, SupportButton } from '../../_portal/shell';
import { ApprovalFlow } from './approval';
import { TrackingView } from './view';

export const dynamic = 'force-dynamic';
// the code in the address is a secret: never indexed, never sent on as a referrer, never cached (also set as HTTP headers in next.config.ts)
export const metadata: Metadata = { title: 'تتبّع الطلب', robots: { index: false, follow: false, nocache: true }, referrer: 'no-referrer' };

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export default async function TrackResultPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const cfg = await getPublicConfig();
  const ip = clientIp(await headers(), config.trustProxy, config.clientIpHeader);
  let order: PublicOrder;
  try {
    order = await trackByToken(await getDb(), safeDecode(token).slice(0, 120), { ip });
  } catch (e) {
    if (e instanceof AppError && e.status === 404) notFound();
    if (e instanceof AppError && e.status === 429) {
      return (
        <LightShell cfg={cfg}>
          <div className="empty" role="alert">
            <b>محاولات كثيرة</b>
            انتظر قليلاً ثم أعد تحميل الصفحة.
          </div>
        </LightShell>
      );
    }
    throw e;
  }
  return (
    <LightShell cfg={cfg}>
      <div className="stack">
        {order.approval.needed && (
          <ApprovalFlow token={safeDecode(token)} orderRef={order.ref} state={order.approval.state} confirmed={order.approval.confirmed} />
        )}
        {/* before the order is confirmed the page is only about the approval; afterwards tracking stays visible below it */}
        {(!order.approval.needed || order.approval.confirmed) && <TrackingView order={order} cfg={cfg} />}
        {order.approval.needed && !order.approval.confirmed && (
          <SupportButton cfg={cfg} text={`مرحباً، أستفسر عن طلبي ${order.ref}`} />
        )}
      </div>
    </LightShell>
  );
}
