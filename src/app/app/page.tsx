import { redirect } from 'next/navigation';
import { getStaffMe } from '@/server/session';

/** The first page after signing in: the dashboard, or — for staff who cannot open it — the page of their own work. */
export default async function AppHome() {
  const me = await getStaffMe();
  const can = (...keys: string[]) => keys.some((k) => me?.permissions.includes(k));
  if (can('dashboard.view', 'dashboard.finance')) redirect('/app/dashboard');
  if (can('deliveries.view_own')) redirect('/app/my-deliveries');
  if (can('warehouse.view', 'warehouse.view_all', 'warehouse.scan', 'warehouse.receive')) redirect('/app/packages');
  if (can('cashbox.use', 'cashbox.manage')) redirect('/app/cashbox');
  if (can('tasks.view_own', 'tasks.view_all', 'tasks.manage')) redirect('/app/tasks');
  redirect('/app/dashboard');
}
