import type { Metadata } from 'next';
import { OrderDetailView } from '@/views/order-detail';

export const metadata: Metadata = { title: 'تفاصيل الطلب' };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OrderDetailView id={id} />;
}
