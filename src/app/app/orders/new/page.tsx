import type { Metadata } from 'next';
import { OrderNewView } from '@/views/order-new';

export const metadata: Metadata = { title: 'طلب جديد' };
export default function Page() {
  return <OrderNewView />;
}
