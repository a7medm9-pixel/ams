import type { Metadata } from 'next';
import { TeamView } from '@/views/team';

export const metadata: Metadata = { title: 'الفريق والصلاحيات' };

export default function Page() {
  return <TeamView />;
}
