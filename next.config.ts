import type { NextConfig } from 'next';

const isProd = process.env.NODE_ENV === 'production';

// Content-Security-Policy. Next.js injects small inline bootstrap scripts, hence 'unsafe-inline' for scripts.
// (A nonce-based policy is listed as a hardening item in docs/DECISIONS.md.)
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const baseHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), payment=()' },
  ...(isProd
    ? [
        { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
        { key: 'Content-Security-Policy', value: csp },
      ]
    : []),
];

// Pages that carry secrets in the URL or private data: never indexed, never cached, no referrer leakage.
const privateHeaders = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' },
  { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
];

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // files read at run time (SQL migrations, PDF fonts) must travel with the server bundle
  outputFileTracingIncludes: { '/*': ['./migrations/**/*', './assets/fonts/**/*'] },
  serverExternalPackages: ['@electric-sql/pglite', 'pg', 'pdfkit', 'exceljs', 'bwip-js', 'fontkit', 'libphonenumber-js'],
  async headers() {
    return [
      { source: '/:path*', headers: baseHeaders },
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache, max-age=0' }] },
      { source: '/track/:path*', headers: privateHeaders },
      { source: '/my-orders/:path*', headers: privateHeaders },
      { source: '/my-orders', headers: privateHeaders },
      { source: '/feedback/:path*', headers: privateHeaders },
      { source: '/reset-password', headers: privateHeaders },
      { source: '/login', headers: privateHeaders },
      { source: '/app/:path*', headers: privateHeaders },
      { source: '/api/:path*', headers: privateHeaders },
    ];
  },
};

export default config;
