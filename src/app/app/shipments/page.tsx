import type { Metadata } from 'next';
import { ShipmentsListView } from '@/views/shipments';

export const metadata: Metadata = { title: 'الشحنات' };
export default function Page() {
  return <ShipmentsListView />;
}
