import type { Metadata } from 'next';
import { ReportsView } from '@/views/reports';

export const metadata: Metadata = { title: 'التقارير' };

/** /app/reports → the view sends the person to the first report their role may open */
export default function Page() {
  return <ReportsView report="" />;
}
