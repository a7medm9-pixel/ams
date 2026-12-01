import type { z } from 'zod';
import type { AuthResult } from '../auth/service';
import type { Ctx } from '../ctx';
import type { CustomerSession } from '../portal';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * public      — no session (login, tracking page, customer OTP …)
 * staff       — a staff session with 2FA satisfied and no pending password change
 * staff_setup — a staff session that may still need 2FA or a password change (me, 2FA enrolment, change password, logout)
 * customer    — a customer-portal session (phone + OTP)
 */
export type AuthMode = 'public' | 'staff' | 'staff_setup' | 'customer';

/** A response with custom status / headers / cookies. Plain return values become `{ ok: true, data }` with 200. */
export class Reply {
  constructor(
    public data: unknown,
    public init: { status?: number; headers?: Record<string, string>; cookies?: string[] } = {},
  ) {}
}

/** A file download (PDF label sheet, CSV/XLSX/PDF export, attachment). */
export class Binary {
  constructor(
    public buffer: Buffer | Uint8Array,
    public contentType: string,
    public filename: string,
    public disposition: 'attachment' | 'inline' = 'attachment',
    public headers: Record<string, string> = {},
  ) {}
}

export interface RouteCtx<I> {
  /** acting staff user (null for public/customer routes: use `customer` there) */
  ctx: Ctx;
  input: I;
  req: Request;
  url: URL;
  ip: string;
  now: Date;
  session: AuthResult | null;
  /** the raw staff session token (needed by 2FA / password flows to mark or keep the current session) */
  token: string | null;
  customer: CustomerSession | null;
}

export interface Route<S extends z.ZodType = z.ZodType> {
  method: Method;
  /** relative to /api/v1, `:name` marks a path parameter */
  path: string;
  tag: string;
  summary: string;
  auth: AuthMode;
  /** the caller must hold at least ONE of these (the service enforces the precise rule again) */
  perm?: string[];
  /** merged path params + query string + JSON body, validated; reads strip unknown keys, writes reject them */
  input?: S;
  /** default json; `multipart` handlers read the form data themselves (upload endpoints) */
  body?: 'json' | 'multipart';
  /** accept an `Idempotency-Key` header (copied into `input.idempotencyKey`) */
  idempotent?: boolean;
  rate?: { bucket: string; limit: number; windowSec: number; by: 'ip' | 'user' };
  /** HTTP status on success (default 200) */
  success?: number;
  /** documentation only: the handler returns a Binary */
  binary?: boolean;
  handler: (rc: RouteCtx<z.output<S>>) => Promise<unknown>;
}

export type AnyRoute = Route<any>;

/** Typed helper so each handler sees its parsed input type. */
export function route<S extends z.ZodType>(r: Route<S>): AnyRoute {
  return r as AnyRoute;
}
