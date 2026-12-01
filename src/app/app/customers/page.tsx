import type { Metadata } from 'next';
import { CustomersListView } from '@/views/customers';

export const metadata: Metadata = { title: 'العملاء' };
export default function Page() {
  return <CustomersListView />;
}
