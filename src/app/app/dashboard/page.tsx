import type { Metadata } from 'next';
import { DashboardView } from '@/views/dashboard';

export const metadata: Metadata = { title: 'لوحة المؤشرات' };
export default function Page() {
  return <DashboardView />;
}
