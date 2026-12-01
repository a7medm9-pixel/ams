import type { Metadata } from 'next';
import { TasksView } from '@/views/tasks';

export const metadata: Metadata = { title: 'المهام' };

export default function Page() {
  return <TasksView />;
}
