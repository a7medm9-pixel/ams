import type { Metadata } from 'next';
import Link from 'next/link';
import { getPublicConfig } from '@/server/portal/config';
import { PortalShell, SupportButton } from './_portal/shell';
import { TrackForm } from './_portal/track-form';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: { absolute: 'AS GROUP — طلباتك أقرب إليك' } };

export default async function HomePage() {
  const cfg = await getPublicConfig();
  return (
    <PortalShell cfg={cfg}>
      <h1>{cfg.name}</h1>
      <p className="lead">{cfg.tagline}</p>
      <TrackForm />
      <div className="portal-links">
        <Link href="/my-orders">طلباتي</Link>
        {cfg.whatsappNumber && <span aria-hidden="true">·</span>}
        <SupportButton cfg={cfg} className="plain" />
      </div>
      {cfg.supportText && <p className="portal-note">{cfg.supportText}</p>}
    </PortalShell>
  );
}
