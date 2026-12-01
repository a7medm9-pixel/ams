'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { type Query } from './api';
import { ExportMenu } from './export-menu';
import { Select, TextInput, type Opt } from './forms';
import { useApi, useDebounced, useUrlParams } from './hooks';
import { Icon } from './icons';
import { Empty, ErrorState, Pager, Skeleton, cx } from './kit';
import { useSession } from './session';

export interface Col<T> {
  key: string;
  header: ReactNode;
  cell: (row: T, i: number) => ReactNode;
  /** server-side sort key (the API whitelists them) */
  sort?: string;
  align?: 'end' | 'center';
  /** shown as the card title on phones */
  primary?: boolean;
  hideOnMobile?: boolean;
  /** plain-text label used on phones (defaults to header) */
  label?: string;
  width?: number | string;
  nowrap?: boolean;
}

export type FilterDef =
  | { type: 'select'; name: string; label: string; options: Opt[]; all?: string }
  | { type: 'text'; name: string; label: string; placeholder?: string }
  | { type: 'date'; name: string; label: string }
  | { type: 'check'; name: string; label: string };

export interface Paged<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
}

interface Props<T> {
  path: string;
  columns: Col<T>[];
  rowKey: (r: T) => string;
  filters?: FilterDef[];
  fixedQuery?: Query;
  search?: string | false;
  rowHref?: (r: T) => string;
  onRowClick?: (r: T) => void;
  defaultSort?: { sort: string; dir: 'asc' | 'desc' };
  pageSize?: number;
  toolbar?: ReactNode;
  /** dataset key of /exports/:dataset — shows the export menu to users who may export */
  exportDataset?: string;
  emptyTitle?: string;
  emptyHint?: ReactNode;
  emptyAction?: ReactNode;
  /** adapt endpoints that do not return the standard paged envelope */
  adapt?: (data: any) => Paged<T>;
  refreshKey?: number;
  onLoaded?: (data: any) => void;
  footer?: (rows: T[], data: any) => ReactNode;
  /** namespace for URL parameters when two tables share a page */
  prefix?: string;
  rowClass?: (r: T) => string | undefined;
  /** keep filters in component state instead of the URL (tables inside dialogs) */
  local?: boolean;
  /** adds a checkbox column; the selected row keys live in the parent so bulk actions can use them */
  selection?: { selected: ReadonlySet<string>; onChange: (next: Set<string>) => void };
}

export function DataTable<T>({
  path, columns, rowKey, filters = [], fixedQuery, search = 'بحث…', rowHref, onRowClick, defaultSort, pageSize = 25, toolbar, exportDataset,
  emptyTitle = 'لا توجد نتائج', emptyHint, emptyAction, adapt, refreshKey = 0, onLoaded, footer, prefix = '', rowClass, local, selection,
}: Props<T>) {
  const url = useUrlParams();
  const router = useRouter();
  const [localState, setLocalState] = useState<Record<string, string>>({});
  const k = (n: string) => `${prefix}${n}`;
  const get = (n: string) => (local ? (localState[k(n)] ?? '') : url.get(k(n)));
  const set = (patch: Record<string, string | number | boolean | null | undefined>, o?: { keepPage?: boolean }) => {
    const mapped = Object.fromEntries(Object.entries(patch).map(([a, b]) => [k(a), b]));
    if (local) {
      setLocalState((s) => {
        const next = { ...s };
        for (const [a, b] of Object.entries(mapped)) {
          if (b === '' || b === null || b === undefined || b === false) delete next[a];
          else next[a] = String(b);
        }
        if (!o?.keepPage && !('page' in patch)) delete next[k('page')];
        return next;
      });
    } else url.set(mapped, o);
  };

  const [q, setQ] = useState(get('q'));
  const dq = useDebounced(q, 350);
  const urlQ = get('q');
  useEffect(() => setQ(urlQ), [urlQ]);
  useEffect(() => {
    if (dq !== urlQ) set({ q: dq });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dq]);

  const sort = get('sort') || defaultSort?.sort || '';
  const dir = (get('dir') || defaultSort?.dir || 'desc') as 'asc' | 'desc';
  const page = Math.max(1, Number(get('page')) || 1);

  const filterQuery = useMemo(() => {
    const o: Record<string, string> = {};
    for (const f of filters) {
      const v = get(f.name);
      if (v) o[f.name] = v;
    }
    return o;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, url.query, localState]);

  const query: Query = { ...fixedQuery, ...filterQuery, q: urlQ || undefined, page, pageSize, sort: sort || undefined, dir: sort ? dir : undefined, _r: refreshKey || undefined };
  const { data, error, loading, refreshing, reload } = useApi<any>(path, query);
  const paged: Paged<T> | null = useMemo(() => {
    if (!data) return null;
    if (adapt) return adapt(data);
    if (Array.isArray(data)) return { rows: data, total: data.length, page: 1, pageSize: data.length || 1, pages: 1 };
    return data as Paged<T>;
  }, [data, adapt]);
  useEffect(() => {
    if (data) onLoaded?.(data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const session = useSession();
  const canExport = exportDataset && session.can('exports.run');
  const exportQuery: Query = { ...fixedQuery, ...filterQuery, q: urlQ || undefined, sort: sort || undefined, dir: sort ? dir : undefined };

  const toggleSort = (key: string) => {
    if (sort === key) set({ sort: key, dir: dir === 'asc' ? 'desc' : 'asc' }, { keepPage: true });
    else set({ sort: key, dir: 'asc' }, { keepPage: true });
  };
  const activeFilters = filters.filter((f) => get(f.name)).length + (urlQ ? 1 : 0);

  return (
    <div className="card card-flush">
      {(search !== false || filters.length > 0 || toolbar || canExport) && (
        <div className="table-toolbar">
          {search !== false && (
            <div className="search-box relative" style={{ flex: '1 1 220px' }}>
              <TextInput value={q} onChange={setQ} placeholder={search} aria-label="بحث" style={{ paddingInlineStart: '2.4rem' }} />
              <span style={{ position: 'absolute', insetInlineStart: '.8rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--faint)', pointerEvents: 'none' }}>
                <Icon name="search" size={18} />
              </span>
            </div>
          )}
          {filters.map((f) =>
            f.type === 'select' ? (
              <Select key={f.name} aria-label={f.label} value={get(f.name)} onChange={(v) => set({ [f.name]: v })} options={f.options} placeholder={f.all ?? f.label} />
            ) : f.type === 'text' ? (
              <TextInput key={f.name} aria-label={f.label} value={get(f.name)} placeholder={f.placeholder ?? f.label} onChange={(v) => set({ [f.name]: v })} />
            ) : f.type === 'date' ? (
              <label key={f.name} className="row-nowrap small muted" style={{ gap: '.4rem' }}>
                {f.label}
                <TextInput type="date" ltr value={get(f.name)} onChange={(v) => set({ [f.name]: v })} style={{ minWidth: 140 }} />
              </label>
            ) : (
              <label key={f.name} className="check">
                <input type="checkbox" checked={get(f.name) === '1'} onChange={(e) => set({ [f.name]: e.target.checked ? '1' : '' })} />
                {f.label}
              </label>
            ),
          )}
          {activeFilters > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                const patch: Record<string, string> = { q: '' };
                for (const f of filters) patch[f.name] = '';
                set(patch);
                setQ('');
              }}
            >
              <Icon name="x" size={14} /> مسح الفلاتر
            </button>
          )}
          <span className="grow" />
          {toolbar}
          {exportDataset && <ExportMenu dataset={exportDataset} query={exportQuery} />}
          <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={reload} aria-label="تحديث" title="تحديث">
            <Icon name="refresh" size={16} className={refreshing ? 'spin-icon' : undefined} />
          </button>
        </div>
      )}

      {error && !paged ? (
        <ErrorState error={error} onRetry={reload} />
      ) : loading || !paged ? (
        <div style={{ padding: '1rem' }} className="stack-sm" aria-busy="true">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} h={34} />
          ))}
        </div>
      ) : paged.rows.length === 0 ? (
        <Empty title={emptyTitle} hint={activeFilters ? 'جرّب تعديل الفلاتر أو مسحها' : emptyHint} action={emptyAction} />
      ) : (
        <>
          <div className="table-wrap" style={{ opacity: refreshing ? 0.6 : 1, transition: 'opacity .15s' }}>
            <table className="table stackable">
              <thead>
                <tr>
                  {selection && (
                    <th style={{ width: 36 }}>
                      <input
                        type="checkbox"
                        aria-label="تحديد كل صفوف هذه الصفحة"
                        checked={paged.rows.length > 0 && paged.rows.every((r) => selection.selected.has(rowKey(r)))}
                        onChange={(e) => {
                          const next = new Set(selection.selected);
                          for (const r of paged.rows) {
                            if (e.target.checked) next.add(rowKey(r));
                            else next.delete(rowKey(r));
                          }
                          selection.onChange(next);
                        }}
                      />
                    </th>
                  )}
                  {columns.map((c) => (
                    <th
                      key={c.key}
                      className={cx(c.sort && 'sortable', c.align)}
                      style={{ width: c.width }}
                      aria-sort={c.sort && sort === c.sort ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
                      onClick={c.sort ? () => toggleSort(c.sort!) : undefined}
                    >
                      {c.header}
                      {c.sort && <span className="sort">{sort === c.sort ? (dir === 'asc' ? '▲' : '▼') : '↕'}</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {paged.rows.map((r, i) => {
                  const href = rowHref?.(r);
                  const click = href || onRowClick;
                  return (
                    <tr
                      key={rowKey(r)}
                      className={cx(click && 'clickable', selection?.selected.has(rowKey(r)) && 'selected', rowClass?.(r))}
                      onClick={(e) => {
                        if ((e.target as HTMLElement).closest('a,button,input,select,label')) return;
                        if (onRowClick) onRowClick(r);
                        else if (href) router.push(href);
                      }}
                    >
                      {selection && (
                        <td className="sel" data-label="">
                          <input
                            type="checkbox"
                            aria-label={`تحديد الصف ${i + 1}`}
                            checked={selection.selected.has(rowKey(r))}
                            onChange={(e) => {
                              const next = new Set(selection.selected);
                              if (e.target.checked) next.add(rowKey(r));
                              else next.delete(rowKey(r));
                              selection.onChange(next);
                            }}
                          />
                        </td>
                      )}
                      {columns.map((c, ci) => {
                        const content = c.cell(r, i);
                        return (
                          <td
                            key={c.key}
                            data-label={typeof (c.label ?? c.header) === 'string' ? (c.label ?? (c.header as string)) : ''}
                            className={cx(c.align, c.primary && 'primary', c.hideOnMobile && 'hide-m', c.nowrap && 'nowrap')}
                          >
                            {href && ci === 0 ? (
                              <Link href={href} style={{ color: 'inherit', fontWeight: 700 }}>
                                {content}
                              </Link>
                            ) : (
                              content
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
              {footer && <tfoot>{footer(paged.rows, data)}</tfoot>}
            </table>
          </div>
          <Pager page={paged.page} pages={paged.pages} total={paged.total} pageSize={paged.pageSize} onPage={(p) => set({ page: p }, { keepPage: true })} />
        </>
      )}
    </div>
  );
}
