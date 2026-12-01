import type { Metadata } from 'next';
import { DeliveriesView } from '@/views/deliveries';

export const metadata: Metadata = { title: 'التوصيل' };
export default function Page() {
  return <DeliveriesView />;
}
