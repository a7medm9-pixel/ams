import type { Metadata } from 'next';
import { CustomerDetailView } from '@/views/customers';

export const metadata: Metadata = { title: 'ملف العميل' };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <CustomerDetailView id={id} />;
}
