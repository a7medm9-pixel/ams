'use client';
import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from './api';
import { fmtMoney, fmtNum } from './format';
import { Icon, type IconName } from './icons';
import type { L, Tone } from './labels';
import { useOnClickOutside } from './hooks';
import { useToast } from './toast';

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ');

// ───────── feedback ─────────
export function Spinner({ size = 22 }: { size?: number }) {
  return <span className="spin" style={{ width: size, height: size }} role="status" aria-label="جارٍ التحميل" />;
}
export function Loading({ label = 'جارٍ التحميل…' }: { label?: string }) {
  return (
    <div className="loading-block" aria-busy="true">
      <div className="stack-sm center">
        <Spinner size={30} />
        <span className="muted small">{label}</span>
      </div>
    </div>
  );
}
export function Skeleton({ h = 16, w = '100%' }: { h?: number; w?: number | string }) {
  return <div className="skeleton" style={{ height: h, width: w }} aria-hidden="true" />;
}
export function Empty({ title = 'لا توجد بيانات', hint, icon = 'file', action }: { title?: string; hint?: ReactNode; icon?: IconName; action?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={44} />
      <b>{title}</b>
      {hint && <div className="small">{hint}</div>}
      {action && <div style={{ marginTop: '.8rem' }}>{action}</div>}
    </div>
  );
}
export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const e = error as ApiError;
  const forbidden = e?.status === 403;
  return (
    <div className="empty" role="alert">
      <Icon name={forbidden ? 'lock' : 'alert'} size={44} />
      <b>{forbidden ? 'ليست لديك صلاحية لعرض هذه البيانات' : 'تعذّر تحميل البيانات'}</b>
      <div className="small">{e?.message}</div>
      {e?.requestId && <div className="tiny faint ltr">ref: {e.requestId}</div>}
      {onRetry && !forbidden && (
        <button type="button" className="btn btn-sm" style={{ marginTop: '.8rem' }} onClick={onRetry}>
          <Icon name="refresh" size={16} /> إعادة المحاولة
        </button>
      )}
    </div>
  );
}
export function Alert({ tone = 'info', children, icon }: { tone?: 'info' | 'warn' | 'danger' | 'ok'; children: ReactNode; icon?: IconName }) {
  const ic: IconName = icon ?? (tone === 'ok' ? 'ok' : tone === 'info' ? 'info' : 'alert');
  return (
    <div className={`alert alert-${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <Icon name={ic} />
      <div className="grow">{children}</div>
    </div>
  );
}

// ───────── badges & values ─────────
export function Badge({ tone = 'gray', children, plain }: { tone?: Tone; children: ReactNode; plain?: boolean }) {
  return <span className={cx('badge', `badge-${tone}`, plain && 'plain')}>{children}</span>;
}
export function StatusBadge({ map, value }: { map: Record<string, L>; value: string | null | undefined }) {
  if (!value) return <span className="faint">—</span>;
  const l = map[value];
  return <Badge tone={l?.tone ?? 'gray'}>{l?.label ?? value}</Badge>;
}
/** An amount with its currency. Always left-to-right inside right-to-left text; null shows an em dash (unknown ≠ zero). */
export function Money({ v, cur = 'USD', dp, sign, strong, tone }: { v: string | number | null | undefined; cur?: string; dp?: number; sign?: boolean; strong?: boolean; tone?: boolean }) {
  const n = v === null || v === undefined || v === '' ? null : Number(v);
  return (
    <span className={cx('money', strong && 'bold', tone && n !== null && (n < 0 ? 'neg' : n > 0 ? 'pos' : ''))}>{fmtMoney(v, cur, { dp, sign })}</span>
  );
}
export const Num = ({ v, dp = 0 }: { v: number | string | null | undefined; dp?: number }) => <span className="num">{fmtNum(v, dp)}</span>;
export const Ref = ({ children }: { children: ReactNode }) => <span className="ref">{children}</span>;
/** "ORD-1, ORD-2" (as the API aggregates them) → separate, non-wrapping references */
export function RefList({ value, max = 3 }: { value: string | null | undefined; max?: number }) {
  const items = (value ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!items.length) return null;
  return (
    <span className="ref-list">
      {items.slice(0, max).map((r, i) => (
        <span key={r}>
          {i > 0 && '، '}
          <span className="ref">{r}</span>
        </span>
      ))}
      {items.length > max && <span className="faint"> +{items.length - max}</span>}
    </span>
  );
}
export const Phone = ({ v }: { v: string | null | undefined }) => (v ? <span className="phone">{v}</span> : <span className="faint">—</span>);
export const Dash = () => <span className="faint">—</span>;

// ───────── structure ─────────
export function PageHead({ title, sub, actions, crumbs }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; crumbs?: { href?: string; label: string }[] }) {
  return (
    <div className="page-head">
      <div className="grow">
        {crumbs && (
          <nav className="crumbs" aria-label="مسار التنقل">
            {crumbs.map((c, i) => (
              <span key={i}>
                {c.href ? <Link href={c.href}>{c.label}</Link> : c.label}
                {i < crumbs.length - 1 && ' ›'}
              </span>
            ))}
          </nav>
        )}
        <h1>{title}</h1>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </div>
  );
}
export function Card({ title, actions, children, pad = true, className, id }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; pad?: boolean; className?: string; id?: string }) {
  return (
    <section className={cx('card', className)} id={id}>
      {(title || actions) && (
        <div className="card-head">
          <h3>{title}</h3>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      <div className={pad ? 'card-body' : undefined}>{children}</div>
    </section>
  );
}
export function KV({ rows, cols }: { rows: [ReactNode, ReactNode][]; cols?: 1 | 2 }) {
  const shown = rows.filter(([, v]) => v !== undefined && v !== false);
  if (cols === 2) {
    const half = Math.ceil(shown.length / 2);
    return (
      <div className="grid grid-2">
        <KV rows={shown.slice(0, half)} />
        <KV rows={shown.slice(half)} />
      </div>
    );
  }
  return (
    <dl className="kv">
      {shown.map(([k, v], i) => (
        <div key={i} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v ?? <Dash />}</dd>
        </div>
      ))}
    </dl>
  );
}
export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: { key: T; label: string; count?: number | null; hidden?: boolean }[]; value: T; onChange: (k: T) => void; label?: string }) {
  const list = tabs.filter((t) => !t.hidden);
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {list.map((t) => (
        <button key={t.key} type="button" role="tab" id={`tab-${t.key}`} className="tab" aria-selected={value === t.key} onClick={() => onChange(t.key)}>
          {t.label}
          {t.count ? <span className="badge-count">{fmtNum(t.count)}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function KpiCard({ label, value, basis, href, provisional, tone, note, icon, action }: { label: string; value: ReactNode; basis?: string; href?: string; provisional?: boolean; tone?: 'good' | 'bad'; note?: string; icon?: IconName; action?: ReactNode }) {
  const body = (
    <>
      <div className="k-label">
        {icon && <Icon name={icon} size={16} />}
        {label}
        {provisional && <Badge tone="amber" plain>مؤقت</Badge>}
      </div>
      <div className="k-value">{value}</div>
      {note && <div className="k-basis" style={{ color: 'var(--amber-ink)' }}>{note}</div>}
      {basis && <div className="k-basis">{basis}</div>}
      {action && <div style={{ marginTop: '.5rem' }}>{action}</div>}
    </>
  );
  const c = cx('kpi', provisional && 'provisional', tone);
  return href ? (
    <Link href={href} className={c}>
      {body}
    </Link>
  ) : (
    <div className={c}>{body}</div>
  );
}

export function ProgressBar({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: `${pct}%` }} />
    </div>
  );
}

// ───────── small interactive pieces ─────────
export function CopyButton({ text, label = 'نسخ', small = true }: { text: string; label?: string; small?: boolean }) {
  const toast = useToast();
  return (
    <button
      type="button"
      className={cx('btn', small && 'btn-sm')}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast.ok('تم النسخ');
        } catch {
          toast.err('تعذّر النسخ تلقائياً — حدّد النص وانسخه يدوياً');
        }
      }}
    >
      <Icon name="copy" size={16} /> {label}
    </button>
  );
}

export interface MenuItem {
  label: string;
  icon?: IconName;
  onClick?: () => void;
  href?: string;
  danger?: boolean;
  hidden?: boolean;
  disabled?: boolean;
  download?: boolean;
  divider?: boolean;
}
export function MenuButton({ label, icon = 'more', items, small, iconOnly, align }: { label: string; icon?: IconName; items: MenuItem[]; small?: boolean; iconOnly?: boolean; align?: 'start' | 'end' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useOnClickOutside(ref, () => setOpen(false), open);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [open]);
  const shown = items.filter((i) => !i.hidden);
  if (!shown.length) return null;
  return (
    <div className="relative" ref={ref}>
      <button type="button" className={cx('btn', small && 'btn-sm', iconOnly && 'btn-icon')} aria-haspopup="menu" aria-expanded={open} aria-label={iconOnly ? label : undefined} onClick={() => setOpen((o) => !o)}>
        <Icon name={icon} size={small ? 16 : 18} />
        {!iconOnly && label}
        {!iconOnly && <Icon name="chevronDown" size={14} />}
      </button>
      {open && (
        <div className="menu" role="menu" style={align === 'start' ? { insetInlineEnd: 'auto', insetInlineStart: 0 } : undefined}>
          {shown.map((it, i) =>
            it.divider ? (
              <hr key={i} />
            ) : it.href ? (
              <a key={i} role="menuitem" href={it.href} download={it.download ? '' : undefined} onClick={() => setOpen(false)}>
                {it.icon && <Icon name={it.icon} size={16} />}
                {it.label}
              </a>
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                disabled={it.disabled}
                style={it.danger ? { color: 'var(--red-ink)' } : undefined}
                onClick={() => {
                  setOpen(false);
                  it.onClick?.();
                }}
              >
                {it.icon && <Icon name={it.icon} size={16} />}
                {it.label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** Button that runs an async action, shows a spinner while pending and reports failures. */
export function ActionButton({ children, onClick, className = 'btn', icon, disabled, title, small }: { children: ReactNode; onClick: () => Promise<unknown> | void; className?: string; icon?: IconName; disabled?: boolean; title?: string; small?: boolean }) {
  const [pending, setPending] = useState(false);
  const toast = useToast();
  return (
    <button
      type="button"
      className={cx(className, small && 'btn-sm')}
      disabled={disabled || pending}
      title={title}
      onClick={async () => {
        setPending(true);
        try {
          await onClick();
        } catch (e) {
          toast.err(e instanceof Error ? e.message : 'تعذّر تنفيذ الإجراء');
        } finally {
          setPending(false);
        }
      }}
    >
      {pending ? <Spinner size={16} /> : icon ? <Icon name={icon} size={small ? 16 : 18} /> : null}
      {children}
    </button>
  );
}

export function Pager({ page, pages, total, pageSize, onPage }: { page: number; pages: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  const nums: (number | '…')[] = [];
  const add = (n: number) => !nums.includes(n) && n >= 1 && n <= pages && nums.push(n);
  add(1);
  if (page > 3) nums.push('…');
  for (let n = page - 1; n <= page + 1; n++) add(n);
  if (page < pages - 2) nums.push('…');
  add(pages);
  return (
    <div className="table-foot">
      <span>
        عرض <b className="num">{fmtNum(from)}</b>–<b className="num">{fmtNum(to)}</b> من <b className="num">{fmtNum(total)}</b>
      </span>
      {pages > 1 && (
        <nav className="pager" aria-label="الصفحات">
          <button type="button" onClick={() => onPage(page - 1)} disabled={page <= 1} aria-label="الصفحة السابقة">
            <Icon name="chevronRight" size={16} />
          </button>
          {nums.map((n, i) =>
            n === '…' ? (
              <span key={`e${i}`} className="faint">…</span>
            ) : (
              <button key={n} type="button" onClick={() => onPage(n)} aria-current={n === page ? 'page' : undefined}>
                {n}
              </button>
            ),
          )}
          <button type="button" onClick={() => onPage(page + 1)} disabled={page >= pages} aria-label="الصفحة التالية">
            <Icon name="chevronLeft" size={16} />
          </button>
        </nav>
      )}
    </div>
  );
}

/** The page of the product in the shop, where the team compares the picture with the piece — or a note that the order has no link. */
export function ProductLink({ url }: { url: string | null | undefined }) {
  if (!url) return <span className="faint">بلا رابط للمنتج</span>;
  return <a href={url} target="_blank" rel="noopener noreferrer" className="product-link"><Icon name="link" size={13} /> فتح رابط المنتج</a>;
}
