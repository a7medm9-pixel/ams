import type { Metadata } from 'next';
import { getPublicConfig } from '@/server/portal/config';
import { MyOrdersClient } from './client';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'طلباتي', robots: { index: false, follow: false, nocache: true }, referrer: 'no-referrer' };

export default async function MyOrdersPage() {
  const cfg = await getPublicConfig();
  return <MyOrdersClient cfg={cfg} />;
}
