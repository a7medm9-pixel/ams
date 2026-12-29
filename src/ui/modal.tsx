'use client';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons';

const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ open, onClose, title, children, footer, size = 'md', persistent }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; size?: 'md' | 'wide' | 'xl'; persistent?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const el = ref.current;
    const first = el?.querySelector<HTMLElement>('[data-autofocus], input:not([type=hidden]), select, textarea') ?? el?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      // a list opened inside the dialog closes itself first
      if (e.key === 'Escape' && (e.target as HTMLElement | null)?.closest?.('[data-own-escape]')) return;
      if (e.key === 'Escape' && !persistent) {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Tab' && el) {
        const f = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!f.length) return;
        const [a, b] = [f[0], f[f.length - 1]];
        if (e.shiftKey && document.activeElement === a) {
          e.preventDefault();
          b.focus();
        } else if (!e.shiftKey && document.activeElement === b) {
          e.preventDefault();
          a.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = prevOverflow;
      prev?.focus?.();
    };
  }, [open, onClose, persistent]);

  if (!open || !mounted) return null;
  return createPortal(
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !persistent) onClose();
      }}
    >
      <div ref={ref} className={`modal ${size === 'md' ? '' : size}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="modal-head">
          <h2 id={titleId} style={{ fontSize: '1.1rem' }}>{title}</h2>
          <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="إغلاق">
            <Icon name="x" size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

// ───────── confirm / reason prompts (promise based) ─────────
export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /** ask for a written reason (the API records it in the audit log) */
  reason?: { label?: string; min?: number; placeholder?: string };
}
type Resolve = (v: { ok: boolean; reason?: string }) => void;
interface Ctx {
  confirm: (o: ConfirmOptions) => Promise<boolean>;
  askReason: (o: Omit<ConfirmOptions, 'reason'> & { label?: string; min?: number; placeholder?: string }) => Promise<string | null>;
}
const C = createContext<Ctx | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<(ConfirmOptions & { resolve: Resolve }) | null>(null);
  const [text, setText] = useState('');
  const show = useCallback((o: ConfirmOptions) => new Promise<{ ok: boolean; reason?: string }>((resolve) => {
    setText('');
    setState({ ...o, resolve });
  }), []);
  const ctx = useMemo<Ctx>(
    () => ({
      confirm: async (o) => (await show(o)).ok,
      askReason: async ({ label, min, placeholder, ...o }) => {
        const r = await show({ ...o, reason: { label, min, placeholder } });
        return r.ok ? (r.reason ?? '') : null;
      },
    }),
    [show],
  );
  const min = state?.reason?.min ?? 3;
  const valid = !state?.reason || text.trim().length >= min;
  const close = (ok: boolean) => {
    state?.resolve({ ok, reason: text.trim() });
    setState(null);
  };
  return (
    <C.Provider value={ctx}>
      {children}
      <Modal
        open={!!state}
        onClose={() => close(false)}
        title={state?.title ?? ''}
        footer={
          <>
            <button type="button" className={`btn ${state?.danger ? 'btn-danger-solid' : 'btn-primary'}`} disabled={!valid} onClick={() => close(true)}>
              {state?.confirmLabel ?? 'تأكيد'}
            </button>
            <button type="button" className="btn" onClick={() => close(false)}>
              إلغاء
            </button>
          </>
        }
      >
        {state?.message && <div style={{ marginBottom: state.reason ? '.9rem' : 0 }}>{state.message}</div>}
        {state?.reason && (
          <div className="field">
            <label htmlFor="confirm-reason">
              {state.reason.label ?? 'السبب'}
              <span className="req">*</span>
            </label>
            <textarea id="confirm-reason" data-autofocus className="textarea" value={text} onChange={(e) => setText(e.target.value)} placeholder={state.reason.placeholder ?? 'اكتب السبب (يُحفظ في سجل العمليات)'} />
            {text.trim().length > 0 && !valid && <span className="err">اكتب {min} أحرف على الأقل</span>}
          </div>
        )}
      </Modal>
    </C.Provider>
  );
}

export function useConfirm(): Ctx {
  const v = useContext(C);
  if (!v) throw new Error('useConfirm must be used inside <ConfirmProvider>');
  return v;
}
