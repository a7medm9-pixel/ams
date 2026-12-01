import type { Metadata } from 'next';
import { ReportsView } from '@/views/reports';

export const metadata: Metadata = { title: 'التقارير' };

export default async function Page({ params }: { params: Promise<{ report: string }> }) {
  const { report } = await params;
  return <ReportsView report={report} />;
}
