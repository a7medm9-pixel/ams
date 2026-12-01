'use client';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';

type Kind = 'ok' | 'err' | 'info';
interface T {
  id: number;
  kind: Kind;
  text: string;
}
interface Api {
  ok: (t: string) => void;
  err: (t: string) => void;
  info: (t: string) => void;
}
const Ctx = createContext<Api | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<T[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((l) => l.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (kind: Kind, text: string) => {
      const id = ++seq.current;
      setItems((l) => [...l.slice(-3), { id, kind, text }]);
      setTimeout(() => dismiss(id), kind === 'err' ? 8000 : 4500);
    },
    [dismiss],
  );
  const api = useMemo<Api>(() => ({ ok: (t) => push('ok', t), err: (t) => push('err', t), info: (t) => push('info', t) }), [push]);
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.kind === 'info' ? '' : t.kind}`}>
            <Icon name={t.kind === 'ok' ? 'ok' : t.kind === 'err' ? 'alert' : 'info'} />
            <span>{t.text}</span>
            <button type="button" onClick={() => dismiss(t.id)} aria-label="إغلاق">
              ×
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useToast(): Api {
  const v = useContext(Ctx);
  if (!v) throw new Error('useToast must be used inside <ToastProvider>');
  return v;
}
