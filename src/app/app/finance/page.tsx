import type { Metadata } from 'next';
import { FinanceView } from '@/views/finance';

export const metadata: Metadata = { title: 'المالية' };

/** /app/finance → the view redirects to the first tab the signed-in user may open */
export default function Page() {
  return <FinanceView tab="" />;
}
