import type { Metadata } from 'next';
import { CashboxView } from '@/views/cashbox';

export const metadata: Metadata = { title: 'الصندوق' };
export default function Page() {
  return <CashboxView />;
}
