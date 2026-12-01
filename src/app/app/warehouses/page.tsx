import type { Metadata } from 'next';
import { WarehousesView } from '@/views/warehouses';

export const metadata: Metadata = { title: 'المستودعات' };
export default function Page() {
  return <WarehousesView />;
}
