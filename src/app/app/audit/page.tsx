import type { Metadata } from 'next';
import { AuditView } from '@/views/audit';

export const metadata: Metadata = { title: 'سجل العمليات' };

export default function Page() {
  return <AuditView />;
}
