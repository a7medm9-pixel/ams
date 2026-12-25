import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { getStaffMe } from '@/server/session';
import { SessionProvider } from '@/ui/session';
import { STAFF_APP } from '@/lib/staff-app';
import { Shell } from '@/ui/shell';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = STAFF_APP;

export default async function StaffLayout({ children }: { children: ReactNode }) {
  const me = await getStaffMe();
  if (!me) redirect('/login');
  if (!me.security.ready) redirect('/login');
  return (
    <SessionProvider me={me}>
      <Shell>{children}</Shell>
    </SessionProvider>
  );
}
