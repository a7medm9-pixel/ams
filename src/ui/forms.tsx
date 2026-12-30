'use client';
import { cloneElement, isValidElement, useEffect, useId, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { ApiError, errMessage, fieldErrors } from './api';
import { normalizeNumberInput } from './format';
import { Spinner, cx } from './kit';
import { Modal } from './modal';
import { useToast } from './toast';

export interface Opt {
  value: string;
  label: string;
  disabled?: boolean;
}

// ───────── controls ─────────
export function Field({ label, hint, error, required, children, htmlFor, className }: { label?: ReactNode; hint?: ReactNode; error?: string; required?: boolean; children: ReactNode; htmlFor?: string; className?: string }) {
  // a single control child gets an id automatically so its <label> is programmatically associated (screen readers, getByLabel)
  const auto = useId();
  let id = htmlFor;
  let body = children;
  if (!id && isValidElement(children) && typeof children.type !== 'symbol') {
    const existing = (children.props as { id?: string }).id;
    id = existing ?? auto;
    if (!existing) body = cloneElement(children as ReactElement<{ id?: string }>, { id });
  }
  return (
    <div className={cx('field', className)}>
      {label && (
        <label htmlFor={id}>
          {label}
          {required && <span className="req" aria-hidden="true">*</span>}
        </label>
      )}
      {body}
      {hint && !error && <span className="hint">{hint}</span>}
      {error && <span className="err" role="alert">{error}</span>}
    </div>
  );
}

type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & { value: string; onChange: (v: string) => void; invalid?: boolean; ltr?: boolean; num?: boolean };
export function TextInput({ value, onChange, invalid, ltr, num, className, ...rest }: InputProps) {
  return <input className={cx('input', ltr && 'ltr-input', num && 'num-input', className)} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid || undefined} {...rest} />;
}
/** Decimal input: accepts Arabic digits / separators, keeps a plain "1234.50" string for the API. */
export function NumberInput({ value, onChange, invalid, className, ...rest }: Omit<InputProps, 'num' | 'ltr'>) {
  return <input className={cx('input num-input', className)} inputMode="decimal" autoComplete="off" value={value} onChange={(e) => onChange(normalizeNumberInput(e.target.value))} aria-invalid={invalid || undefined} {...rest} />;
}
export function Select({ value, onChange, options, placeholder, invalid, className, ...rest }: Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value'> & { value: string; onChange: (v: string) => void; options: Opt[]; placeholder?: string; invalid?: boolean }) {
  return (
    <select className={cx('select', className)} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid || undefined} {...rest}>
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value} disabled={o.disabled}>
          {o.label}
        </option>
      ))}
    </select>
  );
}
export function Textarea({ value, onChange, invalid, className, ...rest }: Omit<React.ComponentProps<'textarea'>, 'onChange' | 'value'> & { value: string; onChange: (v: string) => void; invalid?: boolean }) {
  return <textarea className={cx('textarea', className)} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid || undefined} {...rest} />;
}
export function Checkbox({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}
/** Tells the browser whose password a "new password" form is about, so that it updates the saved one instead of saving it without a name. */
export function AccountName({ username }: { username: string }) {
  return <input className="sr-only" type="text" name="username" autoComplete="username" value={username} readOnly tabIndex={-1} aria-hidden="true" />;
}
export function DateInput(props: Omit<InputProps, 'type' | 'ltr' | 'num'>) {
  return <TextInput type="date" ltr {...props} />;
}
export function MoneyInput({ id, amount, currency, onAmount, onCurrency, currencies, invalid, disabled }: { id?: string; amount: string; currency: string; onAmount: (v: string) => void; onCurrency: (v: string) => void; currencies: string[]; invalid?: boolean; disabled?: boolean }) {
  return (
    <div className="input-group">
      <NumberInput id={id} value={amount} onChange={onAmount} invalid={invalid} placeholder="0.00" disabled={disabled} />
      <Select value={currency} onChange={onCurrency} options={currencies.map((c) => ({ value: c, label: c }))} style={{ width: 96 }} aria-label="العملة" disabled={disabled} />
    </div>
  );
}

// ───────── declarative form (used by action dialogs) ─────────
export type FieldDef<V extends Record<string, any> = Record<string, any>> = {
  name: string;
  label: string;
  type?: 'text' | 'number' | 'textarea' | 'select' | 'date' | 'checkbox' | 'phone' | 'password' | 'money' | 'datetime';
  required?: boolean;
  options?: Opt[];
  placeholder?: string;
  hint?: ReactNode;
  ltr?: boolean;
  span?: 1 | 2;
  rows?: number;
  /** show only when this returns true */
  when?: (v: V) => boolean;
  /** money fields: name of the currency field and the allowed currencies */
  currencyName?: string;
  currencies?: string[];
  maxLength?: number;
  disabled?: boolean;
  /** password fields: 'current-password' lets the browser fill the saved one (default: a new password) */
  autoComplete?: string;
};

export function FormModal<V extends Record<string, any>>({
  open, title, description, fields, initial, submitLabel = 'حفظ', danger, size = 'md', onClose, onSubmit, children, footerExtra, validate,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  fields: FieldDef<V>[];
  initial: V;
  submitLabel?: string;
  danger?: boolean;
  size?: 'md' | 'wide';
  onClose: () => void;
  /** throw (or reject) to keep the dialog open and show the message */
  onSubmit: (values: V) => Promise<unknown> | void;
  children?: (v: V, set: (patch: Partial<V>) => void) => ReactNode;
  footerExtra?: ReactNode;
  validate?: (v: V) => string | null;
}) {
  const [values, setValues] = useState<V>(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const uid = useId();
  useEffect(() => {
    if (open) {
      setValues(initial);
      setError(null);
      setFe({});
    }
    // re-initialise each time the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const set = (patch: Partial<V>) => setValues((v) => ({ ...v, ...patch }));
  const visible = fields.filter((f) => !f.when || f.when(values));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const miss: Record<string, string> = {};
    for (const f of visible) {
      const v = values[f.name];
      if (f.required && (v === undefined || v === null || String(v).trim() === '') && f.type !== 'checkbox') miss[f.name] = 'هذا الحقل مطلوب';
    }
    if (Object.keys(miss).length) return setFe(miss);
    const custom = validate?.(values);
    if (custom) return setError(custom);
    setFe({});
    setPending(true);
    try {
      const out = { ...values } as Record<string, any>;
      for (const f of visible) if (typeof out[f.name] === 'string') out[f.name] = (out[f.name] as string).trim();
      await onSubmit(out as V);
      onClose();
    } catch (err) {
      setError(errMessage(err));
      if (err instanceof ApiError) setFe(fieldErrors(err));
    } finally {
      setPending(false);
    }
  }

  const formId = `form-${uid}`;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size={size}
      persistent={pending}
      footer={
        <>
          <button type="submit" form={formId} className={`btn ${danger ? 'btn-danger-solid' : 'btn-primary'}`} disabled={pending}>
            {pending && <Spinner size={16} />} {submitLabel}
          </button>
          <button type="button" className="btn" onClick={onClose} disabled={pending}>
            إلغاء
          </button>
          {footerExtra}
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate>
        {description && <div className="muted" style={{ marginBottom: '.9rem' }}>{description}</div>}
        {error && <div className="form-error" role="alert" style={{ marginBottom: '.9rem' }}>{error}</div>}
        <div className="form-grid">
          {visible.map((f) => (
            <FieldRenderer key={f.name} def={f} values={values} set={set} error={fe[f.name]} id={`${formId}-${f.name}`} />
          ))}
        </div>
        {children?.(values, set)}
      </form>
    </Modal>
  );
}

function FieldRenderer<V extends Record<string, any>>({ def: f, values, set, error, id }: { def: FieldDef<V>; values: V; set: (p: Partial<V>) => void; error?: string; id: string }) {
  const v = values[f.name] ?? '';
  const common = { id, invalid: !!error, placeholder: f.placeholder, disabled: f.disabled, maxLength: f.maxLength };
  let control: ReactNode;
  switch (f.type) {
    case 'textarea':
      control = <Textarea {...common} value={v} rows={f.rows ?? 3} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'select':
      control = <Select id={id} invalid={!!error} disabled={f.disabled} value={v} options={f.options ?? []} placeholder={f.required ? '— اختر —' : '— بدون —'} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'number':
      control = <NumberInput {...common} value={String(v)} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'date':
      control = <DateInput {...common} value={v} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'datetime':
      control = <TextInput {...common} type="datetime-local" ltr value={v} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'phone':
      control = <TextInput {...common} type="tel" ltr value={v} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'password':
      control = <TextInput {...common} type="password" ltr autoComplete={f.autoComplete ?? 'new-password'} value={v} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
      break;
    case 'checkbox':
      control = <Checkbox checked={!!values[f.name]} disabled={f.disabled} onChange={(x) => set({ [f.name]: x } as Partial<V>)} label={f.label} />;
      return (
        <div className={cx('field', f.span === 2 && 'span-2')}>
          {control}
          {f.hint && <span className="hint">{f.hint}</span>}
        </div>
      );
    case 'money':
      control = (
        <MoneyInput
          id={id}
          amount={String(v)}
          currency={values[f.currencyName ?? 'currency'] ?? (f.currencies?.[0] ?? 'USD')}
          currencies={f.currencies ?? ['USD']}
          invalid={!!error}
          disabled={f.disabled}
          onAmount={(x) => set({ [f.name]: x } as Partial<V>)}
          onCurrency={(x) => set({ [f.currencyName ?? 'currency']: x } as Partial<V>)}
        />
      );
      break;
    default:
      control = <TextInput {...common} ltr={f.ltr} value={v} onChange={(x) => set({ [f.name]: x } as Partial<V>)} />;
  }
  return (
    <Field label={f.label} required={f.required} hint={f.hint} error={error} htmlFor={id} className={f.span === 2 || f.type === 'textarea' ? 'span-2' : undefined}>
      {control}
    </Field>
  );
}

/** Small helper to run a mutation with toast feedback and a reload afterwards. */
export function useMutation() {
  const toast = useToast();
  return useMemo(
    () => ({
      async run<T>(fn: () => Promise<T>, o: { ok?: string; after?: (r: T) => void } = {}): Promise<T | undefined> {
        try {
          const r = await fn();
          if (o.ok) toast.ok(o.ok);
          o.after?.(r);
          return r;
        } catch (e) {
          toast.err(errMessage(e));
          return undefined;
        }
      },
    }),
    [toast],
  );
}
