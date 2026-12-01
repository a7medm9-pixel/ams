'use client';
import { useMemo, useState, type ReactNode } from 'react';
import { Empty, cx } from './kit';

export interface LCol<T> {
  key: string;
  header: ReactNode;
  cell: (row: T, i: number) => ReactNode;
  /** value used to sort on the client; leave out for a column that cannot be sorted */
  sort?: (row: T) => number | string | null | undefined;
  align?: 'end' | 'center';
  /** shown as the card title on phones */
  primary?: boolean;
  hideOnMobile?: boolean;
  /** plain-text label used on phones (defaults to the header) */
  label?: string;
  nowrap?: boolean;
  width?: number | string;
}

/**
 * Table for data the screen already holds in full (reports, small lists): sorting happens in the browser.
 * Same markup as the server-paged DataTable, so it stacks into cards on phones the same way.
 */
export function LocalTable<T>({
  columns, rows, rowKey, footer, defaultSort, emptyTitle = 'لا توجد بيانات في هذه الفترة', emptyHint, onRowClick, rowClass,
}: {
  columns: LCol<T>[];
  rows: T[];
  rowKey: (r: T, i: number) => string;
  footer?: ReactNode;
  defaultSort?: { key: string; dir: 'asc' | 'desc' };
  emptyTitle?: string;
  emptyHint?: ReactNode;
  onRowClick?: (r: T) => void;
  rowClass?: (r: T) => string | undefined;
}) {
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(defaultSort ?? null);
  const sorted = useMemo(() => {
    const col = sort && columns.find((c) => c.key === sort.key);
    if (!col?.sort) return rows;
    const get = col.sort;
    const dir = sort!.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = get(a);
      const y = get(b);
      if (x === null || x === undefined || x === '') return y === null || y === undefined || y === '' ? 0 : 1; // blanks always last
      if (y === null || y === undefined || y === '') return -1;
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
      return String(x).localeCompare(String(y), 'ar') * dir;
    });
  }, [rows, columns, sort]);

  if (!rows.length) return <Empty title={emptyTitle} hint={emptyHint} />;
  const toggle = (key: string) => setSort((s) => (s?.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }));
  return (
    <div className="table-wrap">
      <table className="table stackable">
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                className={cx(c.sort && 'sortable', c.align)}
                style={{ width: c.width }}
                aria-sort={c.sort && sort?.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                onClick={c.sort ? () => toggle(c.key) : undefined}
              >
                {c.header}
                {c.sort && <span className="sort">{sort?.key === c.key ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr
              key={rowKey(r, i)}
              className={cx(onRowClick && 'clickable', rowClass?.(r))}
              onClick={onRowClick ? (e) => { if (!(e.target as HTMLElement).closest('a,button,input,select,label')) onRowClick(r); } : undefined}
            >
              {columns.map((c) => (
                <td
                  key={c.key}
                  data-label={typeof (c.label ?? c.header) === 'string' ? (c.label ?? (c.header as string)) : ''}
                  className={cx(c.align, c.primary && 'primary', c.hideOnMobile && 'hide-m', c.nowrap && 'nowrap')}
                >
                  {c.cell(r, i)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer && <tfoot>{footer}</tfoot>}
      </table>
    </div>
  );
}
