import type { Metadata } from 'next';
import { OrdersListView } from '@/views/orders-list';

export const metadata: Metadata = { title: 'الطلبات' };
export default function Page() {
  return <OrdersListView />;
}
