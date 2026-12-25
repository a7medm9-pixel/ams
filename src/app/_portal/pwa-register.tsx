'use client';
import { useEffect } from 'react';
import '@/ui/install-store'; // catches the browser's install offer, which can come before any screen is ready

/** Registers the tiny service worker (public/sw.js) in production only. It caches static assets and shows an offline page — no data. */
export function PwaRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator)) return;
    const go = () => navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
    if (document.readyState === 'complete') go();
    else window.addEventListener('load', go, { once: true });
  }, []);
  return null;
}
