import { NextResponse, type NextRequest } from 'next/server';

/**
 * Optimistic gate for the staff area: no session cookie → straight to the login page (with the page to come back to).
 * The real check (token → session → user → permissions) happens in app/app/layout.tsx and again in every API call.
 */
export function proxy(req: NextRequest) {
  if (req.cookies.has('ams_session') || req.cookies.has('__Host-ams_session')) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = '/login';
  url.search = `?next=${encodeURIComponent(req.nextUrl.pathname + req.nextUrl.search)}`;
  return NextResponse.redirect(url);
}

export const config = { matcher: ['/app/:path*'] };
