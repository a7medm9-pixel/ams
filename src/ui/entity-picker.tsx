'use client';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { api, errMessage } from './api';
import { TextInput } from './forms';
import { fmtDate } from './format';
import { useDebounced } from './hooks';
import { Icon } from './icons';
import { StatusBadge, cx } from './kit';
import { ORDER_STATUS, SHIPMENT_STATUS, countryName } from './labels';

export interface Picked {
  id: string;
  ref: string;
  sub?: string | null;
}
interface Option extends Picked {
  /** second line: what it contains */
  detail?: string | null;
  date?: string | null;
  status?: string | null;
}

const PAGE = 20;

/**
 * Selector for a record that has a reference number. One press opens the whole list, newest first; typing narrows it.
 * It only shows what the list endpoint returns for the signed-in user, so it can never widen visibility.
 */
function EntityPicker({
  endpoint, value, onChange, map, statuses, trigger, placeholder, label, empty, query,
}: {
  endpoint: string;
  value: Picked | null;
  onChange: (v: Picked | null) => void;
  map: (row: any) => Option;
  statuses: React.ComponentProps<typeof StatusBadge>['map'];
  /** text of the closed field */
  trigger: string;
  /** text inside the search box */
  placeholder: string;
  label: string;
  empty: string;
  query?: Record<string, string | number | boolean | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 250);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ rows: Option[]; total: number }>({ rows: [], total: 0 });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const panel = useRef<HTMLDivElement>(null);
  const listId = useId();
  const extra = JSON.stringify(query ?? {});

  useEffect(() => {
    if (!open) return;
    let live = true;
    setBusy(true);
    setErr(null);
    api
      .get<{ rows: any[]; total: number }>(endpoint, { ...(JSON.parse(extra) as Record<string, string>), q: dq || undefined, page, pageSize: PAGE })
      .then((r) => {
        if (!live) return;
        const rows = r.rows.map(map);
        // a record added meanwhile shifts the pages: never list the same one twice
        setData((d) => ({ rows: page === 1 ? rows : [...d.rows, ...rows.filter((x) => !d.rows.some((y) => y.id === x.id))], total: r.total }));
        if (page === 1) {
          setActive(-1);
          panel.current?.querySelector('.pick-list')?.scrollTo({ top: 0 }); // new results are read from the first one
        }
      })
      .catch((e) => live && setErr(errMessage(e)))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
    // map is a stable inline function in callers; the query string is what matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, dq, page, endpoint, extra]);

  const show = () => {
    setQ('');
    setPage(1);
    setData({ rows: [], total: 0 });
    setOpen(true);
    requestAnimationFrame(() => {
      panel.current?.scrollIntoView({ block: 'start' });
      // on a phone the keyboard would cover the list: it opens only when the search box is pressed
      if (window.matchMedia('(pointer: fine)').matches) panel.current?.querySelector('input')?.focus({ preventScroll: true });
    });
  };
  const pick = (r: Option) => {
    onChange({ id: r.id, ref: r.ref, sub: r.sub });
    setOpen(false);
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation(); // closes the list, not the dialog around it (data-own-escape)
      setOpen(false);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = Math.min(Math.max(active + (e.key === 'ArrowDown' ? 1 : -1), 0), data.rows.length - 1);
      setActive(n);
      panel.current?.querySelectorAll('[role=option]')[n]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
      e.preventDefault(); // never submits the form around it
      const r = data.rows[active] ?? (data.rows.length === 1 && !busy ? data.rows[0] : undefined);
      if (r) pick(r);
    }
  };

  if (value) {
    return (
      <div className="picked">
        <div>
          <strong className="ref">{value.ref}</strong>
          {value.sub && <span className="muted"> — {value.sub}</span>}
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { onChange(null); show(); }}>
          <Icon name="edit" size={14} /> تغيير
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <button type="button" className="select pick-trigger" onClick={show} aria-haspopup="listbox" aria-expanded={false} aria-label={label}>
        {trigger}
      </button>
    );
  }
  return (
    <div ref={panel} className="pick-panel" data-own-escape onKeyDown={keys}>
      <div className="pick-search">
        <TextInput
          value={q}
          onChange={(v) => {
            setQ(v);
            setPage(1);
          }}
          placeholder={placeholder}
          aria-label={label}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          autoComplete="off"
        />
        <button type="button" className="btn btn-ghost btn-icon" aria-label="إغلاق القائمة" onClick={() => setOpen(false)}>
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="pick-list" role="listbox" id={listId} aria-busy={busy}>
        {data.rows.map((r, i) => (
          <button type="button" key={r.id} role="option" aria-selected={i === active} className={cx('pick-row', i === active && 'on')} onClick={() => pick(r)}>
            <span className="pick-top">
              <span className="ref">{r.ref}</span>
              <StatusBadge map={statuses} value={r.status} />
            </span>
            {r.sub && <strong>{r.sub}</strong>}
            {(r.detail || r.date) && (
              <span className="small muted">
                {r.detail}
                {r.detail && r.date ? ' · ' : ''}
                {r.date ? fmtDate(r.date) : ''}
              </span>
            )}
          </button>
        ))}
        {err ? (
          <p className="pick-note" style={{ color: 'var(--red-ink)' }} role="alert">{err}</p>
        ) : busy ? (
          <p className="pick-note">جارٍ البحث…</p>
        ) : data.rows.length === 0 ? (
          <p className="pick-note">{dq ? 'لا توجد نتائج مطابقة. جرّب كلمة أخرى.' : empty}</p>
        ) : data.rows.length < data.total ? (
          <button type="button" className="btn btn-ghost btn-sm" style={{ width: '100%' }} onClick={() => setPage((p) => p + 1)}>
            عرض المزيد ({data.total - data.rows.length})
          </button>
        ) : null}
      </div>
    </div>
  );
}

type PickerProps = { value: Picked | null; onChange: (v: Picked | null) => void; label?: string };

const more = (names: string[], total: number) => (total > names.length ? `${names.join('، ')} و${total - names.length} غيرها` : names.join('، '));

/** Any order the user may see: by customer, number or what was ordered. */
export function OrderPicker({ value, onChange, label = 'اختيار الطلب' }: PickerProps) {
  return (
    <EntityPicker
      endpoint="/orders"
      value={value}
      onChange={onChange}
      map={(r) => ({ id: r.id, ref: r.ref, sub: r.customer?.name ?? null, detail: more(r.itemNames ?? [], r.itemsCount ?? 0), date: r.createdAt, status: r.status })}
      statuses={ORDER_STATUS}
      trigger="اضغط لاختيار الطلب"
      placeholder="اسم الزبون، رقم الطلب، أو القطعة"
      empty="لا توجد طلبات"
      label={label}
    />
  );
}

/** A shipment: by its number, the carrier, a parcel, or whose goods it carries. `costable` leaves out those that take no more expenses. */
export function ShipmentPicker({ value, onChange, label = 'اختيار الشحنة', costable }: PickerProps & { costable?: boolean }) {
  return (
    <EntityPicker
      endpoint="/shipments"
      value={value}
      onChange={onChange}
      map={(r) => ({ id: r.id, ref: r.ref, sub: `${countryName(r.origin_country)} ← ${countryName(r.destination_country)}`, detail: more(r.carries ?? [], r.orders ?? 0), date: r.created_at, status: r.status })}
      statuses={SHIPMENT_STATUS}
      trigger="اضغط لاختيار الشحنة"
      placeholder="رقم الشحنة، اسم زبون، أو رقم طلب فيها"
      empty={costable ? 'لا توجد شحنات مفتوحة' : 'لا توجد شحنات'}
      label={label}
      query={costable ? { scope: 'costable' } : undefined}
    />
  );
}
