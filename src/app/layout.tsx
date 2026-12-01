import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { ConfirmProvider } from '@/ui/modal';
import { ToastProvider } from '@/ui/toast';
import { PwaRegister } from './_portal/pwa-register';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'AS GROUP — طلباتك أقرب إليك', template: '%s | AS GROUP' },
  description: 'AS GROUP: شراء وشحن وتوصيل طلباتك من الإمارات والصين إلى سوريا. تتبّع طلبك برمز التتبع.',
  applicationName: 'AS GROUP',
  manifest: '/manifest.webmanifest',
  icons: { apple: '/apple-touch-icon.png' }, // the favicon comes from app/icon.svg (placeholder until the official logo is supplied)
};
export const viewport: Viewport = { themeColor: '#10243B', width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ar" dir="rtl">
      <head>
        <link rel="preload" href="/fonts/cairo-400.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="preload" href="/fonts/cairo-700.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body>
        <ToastProvider>
          <ConfirmProvider>{children}</ConfirmProvider>
        </ToastProvider>
        <PwaRegister />
      </body>
    </html>
  );
}
