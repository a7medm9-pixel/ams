import { cache } from 'react';
import { cookies } from 'next/headers';
import { getDb } from './db';
import { authenticate } from './auth/service';
import { sessionCookieName } from './auth/cookies';
import { buildMe, type Me } from './auth/me';

/**
 * The signed-in staff member for the current request (server components / layouts), or null.
 * Same authentication as the API (token hash → session → actor), de-duplicated within one render.
 */
export const getStaffMe = cache(async (): Promise<Me | null> => {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (!token) return null;
  const db = await getDb();
  const session = await authenticate(db, token);
  if (!session) return null;
  return buildMe(db, session);
});
