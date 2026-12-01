'use client';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Field, TextInput } from './forms';
import { useDebounced, useOnClickOutside } from './hooks';
import { Icon } from './icons';
import { Phone } from './kit';

export interface CustomerLite { id: string; full_name: string; phone: string | null; classification?: string; order_count?: number }

/** Search-as-you-type customer selector. Only ever shows what /customers returns for the caller (scoped server-side). */
export function CustomerPicker({ value, onChange, invalid, autoFocus, id }: { value: CustomerLite | null; onChange: (c: CustomerLite | null) => void; invalid?: boolean; autoFocus?: boolean; id?: string }) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 250);
  const [rows, setRows] = useState<CustomerLite[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOnClickOutside(box, () => setOpen(false), open);

  useEffect(() => {
    if (dq.trim().length < 2) {
      setRows([]);
      return;
    }
    let live = true;
    setBusy(true);
    api
      .get<{ rows: CustomerLite[] }>('/customers', { q: dq.trim(), pageSize: 8 })
      .then((r) => live && setRows(r.rows))
      .catch(() => live && setRows([]))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [dq]);

  if (value) {
    return (
      <div className="picked">
        <div>
          <strong>{value.full_name}</strong> <Phone v={value.phone} />
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onChange(null)}>
          <Icon name="x" size={14} /> تغيير
        </button>
      </div>
    );
  }
  return (
    <div ref={box} className="relative">
      <TextInput
        id={id}
        value={q}
        onChange={(v) => {
          setQ(v);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder="ابحث باسم العميل أو رقم هاتفه (حرفان على الأقل)"
        invalid={invalid}
        autoFocus={autoFocus}
        aria-label="بحث عن عميل"
        role="combobox"
        aria-expanded={open}
      />
      {open && dq.trim().length >= 2 && (
        <div className="menu" style={{ insetInlineStart: 0, insetInlineEnd: 0, maxHeight: 280, overflow: 'auto', position: 'absolute', top: '100%', marginTop: 4, width: '100%' }} role="listbox">
          {busy && <div className="small muted" style={{ padding: '.5rem .7rem' }}>جارٍ البحث…</div>}
          {!busy && rows.length === 0 && <div className="small muted" style={{ padding: '.5rem .7rem' }}>لا يوجد عميل مطابق</div>}
          {rows.map((c) => (
            <button
              type="button"
              key={c.id}
              role="option"
              aria-selected={false}
              onClick={() => {
                onChange(c);
                setOpen(false);
                setQ('');
              }}
            >
              <span style={{ fontWeight: 600 }}>{c.full_name}</span> <Phone v={c.phone} />
              {c.order_count ? <span className="small muted"> · {c.order_count} طلب</span> : null}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
export { Field };
