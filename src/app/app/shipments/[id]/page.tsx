import type { Metadata } from 'next';
import { ShipmentDetailView } from '@/views/shipments';

export const metadata: Metadata = { title: 'تفاصيل الشحنة' };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ShipmentDetailView id={id} />;
}
