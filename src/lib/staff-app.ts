import type { Metadata } from 'next';

/** The staff pages install as their own app: its icon opens /app, while the customers' app opens the public home page. */
export const STAFF_APP: Metadata = {
  manifest: '/staff.webmanifest',
  appleWebApp: { capable: true, title: 'AS GROUP', statusBarStyle: 'default' },
};
