import type { Metadata } from 'next';
import { PackagesView } from '@/views/packages';

export const metadata: Metadata = { title: 'الطرود' };
export default function Page() {
  return <PackagesView />;
}
