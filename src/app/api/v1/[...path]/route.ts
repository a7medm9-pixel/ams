import { handle } from '@/server/api/dispatch';

// Every API request goes through one dispatcher (src/server/api/dispatch.ts): routing, CSRF, auth, 2FA gate,
// rate limiting, input validation and error mapping live there, so they cannot be forgotten by an individual endpoint.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const run = (req: Request) => handle(req);
export { run as GET, run as POST, run as PUT, run as PATCH, run as DELETE, run as OPTIONS };
