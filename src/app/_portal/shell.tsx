import Link from 'next/link';
import type { ReactNode } from 'react';
import type { getPublicConfig } from '@/server/portal/config';

export type PublicCfg = Awaited<ReturnType<typeof getPublicConfig>>;

/** wa.me link from the official number in the settings (digits only). Returns null when no number is configured. */
export function waHref(number: string | null | undefined, text?: string): string | null {
  const digits = (number ?? '').replace(/\D/g, '');
  if (digits.length < 8) return null;
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

/** Text wordmark only — the official logo is not part of the specification, so none is invented. */
export function Wordmark({ name, href = '/' }: { name: string; href?: string }) {
  return (
    <Link href={href} className="wordmark" aria-label={`${name} — الصفحة الرئيسية`}>
      {name}
    </Link>
  );
}

export function SupportButton({ cfg, text, className = 'btn btn-lg wa-btn' }: { cfg: PublicCfg; text?: string; className?: string }) {
  const href = waHref(cfg.whatsappNumber, text);
  if (!href) return null;
  return (
    <a className={className} href={href} target="_blank" rel="noopener noreferrer">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 20.5l1.7-5.4A8.5 8.5 0 1 1 21 11.5Z" />
      </svg>
      تواصل معنا عبر واتساب
    </a>
  );
}

/** Dark landing layout (home, tracking form, login to "my orders"). */
export function PortalShell({ cfg, children }: { cfg: PublicCfg; children: ReactNode }) {
  return (
    <div className="portal">
      <header className="portal-top">
        <Wordmark name={cfg.name} />
      </header>
      <main className="portal-main" id="main">
        <div className="portal-card">{children}</div>
      </main>
      <footer className="portal-foot">
        <span>{cfg.name}</span> · <Link href="/login" className="plain">دخول الموظفين</Link>
      </footer>
    </div>
  );
}

/** Light layout for pages that show an order (readable outdoors, cheap to paint on slow phones). */
export function LightShell({ cfg, children }: { cfg: PublicCfg; children: ReactNode }) {
  return (
    <div className="light-page">
      <header className="light-top">
        <Wordmark name={cfg.name} />
        <Link href="/" className="plain-link">تتبّع طلب آخر</Link>
      </header>
      <main className="track-wrap" id="main">
        {children}
      </main>
    </div>
  );
}
