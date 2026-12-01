import type { Metadata } from 'next';
import { getPublicConfig } from '@/server/portal/config';
import { PortalShell } from '../_portal/shell';
import { ResetForm } from './form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'تعيين كلمة مرور جديدة', robots: { index: false, follow: false, nocache: true }, referrer: 'no-referrer' };

export default async function ResetPasswordPage() {
  const cfg = await getPublicConfig();
  return (
    <PortalShell cfg={cfg}>
      <ResetForm />
    </PortalShell>
  );
}
