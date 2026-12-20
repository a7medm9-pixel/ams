import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ORDER_REF_HINT, TRACKING_CODE_LENGTH, codeFromInput, groupCode, looksLikeOrderRef } from '@/lib/tracking-code';
import { getPublicConfig } from '@/server/portal/config';
import { PortalShell } from '../_portal/shell';
import { TrackForm } from '../_portal/track-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'تتبّع الطلب', robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default async function TrackPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const raw = Array.isArray(sp.code) ? sp.code[0] : sp.code;
  let error = '';
  if (raw) {
    const code = codeFromInput(raw.slice(0, 200));
    if (code.length === TRACKING_CODE_LENGTH) redirect(`/track/${groupCode(code)}`);
    error = looksLikeOrderRef(raw.slice(0, 200)) ? ORDER_REF_HINT : 'رمز التتبع غير مكتمل. انسخه كاملاً من الرسالة التي وصلتك.';
  }
  const cfg = await getPublicConfig();
  return (
    <PortalShell cfg={cfg}>
      <h1>تتبّع طلبك</h1>
      <p className="lead">أدخل رمز التتبع الذي وصلك مع تأكيد الطلب.</p>
      <TrackForm initialError={error} />
    </PortalShell>
  );
}
