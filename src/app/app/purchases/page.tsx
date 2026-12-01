import type { Metadata } from 'next';
import { PurchasesView } from '@/views/purchases';

export const metadata: Metadata = { title: 'المشتريات' };
export default function Page() {
  return <PurchasesView />;
}
