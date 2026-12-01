import type { Metadata } from 'next';
import { MyDeliveriesView } from '@/views/deliveries';

export const metadata: Metadata = { title: 'توصيلاتي' };
export default function Page() {
  return <MyDeliveriesView />;
}
