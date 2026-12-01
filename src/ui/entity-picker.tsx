'use client';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { TextInput } from './forms';
import { useDebounced, useOnClickOutside } from './hooks';
import { Icon } from './icons';

export interface Picked {
  id: string;
  ref: string;
  sub?: string | null;
}

/**
 * Search-as-you-type selector for a record that has a reference number (orders, shipments…).
 * It only shows what the list endpoint returns for the signed-in user, so it can never widen visibility.
 */
export function EntityPicker({
  endpoint, value, onChange, map, placeholder, label, invalid, query,
}: {
  endpoint: string;
  value: Picked | null;
  onChange: (v: Picked | null) => void;
  map: (row: any) => Picked;
  placeholder: string;
  label: string;
  invalid?: boolean;
  query?: Record<string, string | number | boolean | undefined>;
}) {
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 250);
  const [rows, setRows] = useState<Picked[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOnClickOutside(box, () => setOpen(false), open);
  const extra = JSON.stringify(query ?? {});

  useEffect(() => {
    if (dq.trim().length < 2) {
      setRows([]);
      return;
    }
    let live = true;
    setBusy(true);
    api
      .get<{ rows: any[] }>(endpoint, { ...(JSON.parse(extra) as Record<string, string>), q: dq.trim(), pageSize: 8 })
      .then((r) => live && setRows(r.rows.map(map)))
      .catch(() => live && setRows([]))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
    // map is a stable inline function in callers; the query string is what matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dq, endpoint, extra]);

  if (value) {
    return (
      <div className="picked">
        <div>
          <strong className="ref">{value.ref}</strong>
          {value.sub && <span className="muted"> — {value.sub}</span>}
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
        value={q}
        onChange={(v) => {
          setQ(v);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder={placeholder}
        invalid={invalid}
        aria-label={label}
        role="combobox"
        aria-expanded={open}
      />
      {open && dq.trim().length >= 2 && (
        <div className="menu" style={{ insetInlineStart: 0, insetInlineEnd: 0, maxHeight: 260, overflow: 'auto', position: 'absolute', top: '100%', marginTop: 4, width: '100%' }} role="listbox">
          {busy && <div className="small muted" style={{ padding: '.5rem .7rem' }}>جارٍ البحث…</div>}
          {!busy && rows.length === 0 && <div className="small muted" style={{ padding: '.5rem .7rem' }}>لا توجد نتائج مطابقة</div>}
          {rows.map((r) => (
            <button
              type="button"
              key={r.id}
              role="option"
              aria-selected={false}
              onClick={() => {
                onChange(r);
                setOpen(false);
                setQ('');
              }}
            >
              <span className="ref">{r.ref}</span>
              {r.sub && <span className="small muted"> — {r.sub}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
