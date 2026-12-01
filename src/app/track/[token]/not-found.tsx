import Link from 'next/link';
import { getPublicConfig } from '@/server/portal/config';
import { PortalShell, SupportButton } from '../../_portal/shell';
import { TrackForm } from '../../_portal/track-form';

export const dynamic = 'force-dynamic';

export default async function TrackNotFound() {
  const cfg = await getPublicConfig();
  return (
    <PortalShell cfg={cfg}>
      <h1>لم نعثر على طلب بهذا الرمز</h1>
      <p className="lead">تأكّد من نسخ الرمز كاملاً من رسالة واتساب، أو جرّب مرة أخرى. قد يكون الرابط قد أُبطل وأُرسل لك رابط جديد.</p>
      <TrackForm />
      <div className="portal-links">
        <Link href="/my-orders">طلباتي</Link>
        <SupportButton cfg={cfg} className="plain" />
      </div>
    </PortalShell>
  );
}
