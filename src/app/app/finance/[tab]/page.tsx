import type { Metadata } from 'next';
import { FinanceView } from '@/views/finance';

export const metadata: Metadata = { title: 'المالية' };

export default async function Page({ params }: { params: Promise<{ tab: string }> }) {
  const { tab } = await params;
  return <FinanceView tab={tab} />;
}
