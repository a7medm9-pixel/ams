'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ApiError, qs, request, type Primitive, type Query } from './api';

export interface ApiState<T> {
  data: T | undefined;
  error: ApiError | null;
  loading: boolean;
  /** true while reloading with data already on screen (keeps the table stable instead of flashing a skeleton) */
  refreshing: boolean;
  reload: () => void;
  setData: (fn: (d: T | undefined) => T | undefined) => void;
}

const toApiError = (e: unknown) => (e instanceof ApiError ? e : new ApiError(0, 'ERROR', e instanceof Error ? e.message : 'حدث خطأ غير متوقع'));

/** GET with loading / error / stale-response protection. `path === null` skips the request. */
export function useApi<T = any>(path: string | null, query?: Query, o: { refreshMs?: number } = {}): ApiState<T> {
  const key = path ? path + qs(query) : null;
  const [state, setState] = useState<{ data?: T; error: ApiError | null; loading: boolean }>({ error: null, loading: !!key });
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  const keyRef = useRef(key);

  useEffect(() => {
    if (!key) {
      setState({ error: null, loading: false });
      return;
    }
    const id = ++seq.current;
    const ctl = new AbortController();
    const changed = keyRef.current !== key;
    keyRef.current = key;
    setState((s) => ({ data: changed ? undefined : s.data, error: null, loading: true }));
    const [p, q] = [key.split('?')[0], key.includes('?') ? Object.fromEntries(new URLSearchParams(key.split('?')[1])) : undefined];
    request<T>('GET', p, { query: q, signal: ctl.signal })
      .then((data) => {
        if (id === seq.current) setState({ data, error: null, loading: false });
      })
      .catch((e) => {
        if (ctl.signal.aborted || id !== seq.current) return;
        setState((s) => ({ data: s.data, error: toApiError(e), loading: false }));
      });
    return () => ctl.abort();
  }, [key, tick]);

  useEffect(() => {
    if (!o.refreshMs || !key) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') setTick((n) => n + 1);
    }, o.refreshMs);
    return () => clearInterval(t);
  }, [o.refreshMs, key]);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  const setData = useCallback((fn: (d: T | undefined) => T | undefined) => setState((s) => ({ ...s, data: fn(s.data) })), []);
  return { data: state.data, error: state.error, loading: state.loading && state.data === undefined, refreshing: state.loading && state.data !== undefined, reload, setData };
}

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Filters, sorting and page number live in the URL: reload, back button and "share this view" all work. */
export function useUrlParams() {
  const sp = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const spStr = sp.toString();
  const get = useCallback((k: string) => new URLSearchParams(spStr).get(k) ?? '', [spStr]);
  const set = useCallback(
    (patch: Record<string, Primitive>, o: { keepPage?: boolean } = {}) => {
      const next = new URLSearchParams(spStr);
      for (const [k, v] of Object.entries(patch)) {
        if (v === '' || v === null || v === undefined || v === false) next.delete(k);
        else next.set(k, String(v));
      }
      if (!o.keepPage && !('page' in patch)) next.delete('page');
      const s = next.toString();
      router.replace(s ? `${pathname}?${s}` : pathname, { scroll: false });
    },
    [spStr, pathname, router],
  );
  const query = useMemo(() => Object.fromEntries(new URLSearchParams(spStr).entries()) as Record<string, string>, [spStr]);
  return { get, set, query };
}

/** Local state for a modal-style flow: open(payload) / close(). */
export function useDisclosure<T = true>() {
  const [value, setValue] = useState<T | null>(null);
  return { value, isOpen: value !== null, open: (v: T = true as T) => setValue(v), close: () => setValue(null) };
}

/** Runs an async action with pending/error state (used by buttons and forms). */
export function useAction<A extends any[], R>(fn: (...a: A) => Promise<R>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useCallback(
    async (...a: A): Promise<R | undefined> => {
      setPending(true);
      setError(null);
      try {
        return await fn(...a);
      } catch (e) {
        setError(e);
        return undefined;
      } finally {
        setPending(false);
      }
    },
    [fn],
  );
  return { run, pending, error, reset: () => setError(null) };
}

export function useOnClickOutside(ref: React.RefObject<HTMLElement | null>, handler: () => void, active = true) {
  useEffect(() => {
    if (!active) return;
    const h = (e: MouseEvent | TouchEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) handler();
    };
    document.addEventListener('mousedown', h);
    document.addEventListener('touchstart', h);
    return () => {
      document.removeEventListener('mousedown', h);
      document.removeEventListener('touchstart', h);
    };
  }, [ref, handler, active]);
}
