'use client';
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { Me } from '@/server/auth/me';
import { setDisplayTimezone } from './format';

interface Session {
  me: Me;
  user: Me['user'];
  cfg: Me['config'];
  perms: ReadonlySet<string>;
  can: (p: string) => boolean;
  canAny: (...p: string[]) => boolean;
  canAll: (...p: string[]) => boolean;
  /** configured list (e.g. currencies, sources) with a safe fallback */
  list: (key: keyof Me['config'], fallback?: string[]) => string[];
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ me, children }: { me: Me; children: ReactNode }) {
  const value = useMemo<Session>(() => {
    const perms = new Set(me.permissions);
    return {
      me,
      user: me.user,
      cfg: me.config,
      perms,
      can: (p) => perms.has(p),
      canAny: (...p) => p.some((x) => perms.has(x)),
      canAll: (...p) => p.every((x) => perms.has(x)),
      list: (key, fallback = []) => {
        const v = me.config[key];
        return Array.isArray(v) ? (v as string[]) : fallback;
      },
    };
  }, [me]);
  const tz = (me.config['locale.default_timezone'] as string) || me.user.timezone;
  useEffect(() => setDisplayTimezone(tz), [tz]);
  setDisplayTimezone(tz);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): Session {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession must be used inside <SessionProvider>');
  return v;
}
