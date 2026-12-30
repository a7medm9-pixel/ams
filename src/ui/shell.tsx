'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from './api';
import { AccountName, FormModal } from './forms';
import { useApi, useDebounced, useOnClickOutside } from './hooks';
import { Icon, type IconName } from './icons';
import { InstallReminder, InstallSteps, useInstall } from './install';
import { MenuButton } from './kit';
import { ROLE_LABEL } from './labels';
import { useSession } from './session';
import { useToast } from './toast';
import { SendsBadge } from '@/views/cash-sends';

interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  show: (s: ReturnType<typeof useSession>) => boolean;
  badge?: 'tasks' | 'sends';
  /** appears in the phone bottom bar when the user can see it (first four visible) */
  mobile?: boolean;
}
const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: 'الرئيسية',
    items: [{ href: '/app/dashboard', label: 'لوحة المؤشرات', icon: 'home', show: (s) => s.canAny('dashboard.view', 'dashboard.finance', 'reports.view', 'reports.finance', 'orders.view_assigned'), mobile: true }],
  },
  {
    group: 'المبيعات',
    items: [
      { href: '/app/orders', label: 'الطلبات', icon: 'orders', show: (s) => s.canAny('orders.view_all', 'orders.view_assigned'), mobile: true },
      { href: '/app/customers', label: 'العملاء', icon: 'users', show: (s) => s.can('customers.view') },
    ],
  },
  {
    group: 'العمليات',
    items: [
      { href: '/app/purchases', label: 'المشتريات', icon: 'bag', show: (s) => s.canAny('purchases.view', 'purchases.record'), mobile: true },
      { href: '/app/packages', label: 'المستودع', icon: 'box', show: (s) => s.canAny('warehouse.view', 'warehouse.view_all', 'warehouse.scan', 'warehouse.receive'), mobile: true },
      { href: '/app/shipments', label: 'الشحنات', icon: 'plane', show: (s) => s.canAny('shipments.view', 'shipments.manage'), mobile: true },
      { href: '/app/warehouses', label: 'المستودعات', icon: 'warehouse', show: (s) => s.canAny('warehouse.manage', 'warehouse.view_all', 'warehouse.view', 'shipments.manage') },
      { href: '/app/deliveries', label: 'التوصيل', icon: 'truck', show: (s) => s.canAny('deliveries.view_all', 'deliveries.assign'), mobile: true },
      { href: '/app/my-deliveries', label: 'توصيلاتي', icon: 'truck', show: (s) => s.can('deliveries.view_own') && !s.canAny('deliveries.view_all', 'deliveries.assign'), mobile: true },
    ],
  },
  {
    group: 'المالية والتقارير',
    items: [
      { href: '/app/cashbox', label: 'الصندوق', icon: 'dollar', show: (s) => s.canAny('cashbox.use', 'cashbox.manage'), badge: 'sends', mobile: true },
      { href: '/app/finance', label: 'المالية', icon: 'wallet', show: (s) => s.canAny('payments.view', 'expenses.view', 'settlements.manage', 'fx.manage', 'commissions.view_all', 'commissions.manage', 'commissions.view_own', 'shipments.expenses', 'purchases.pay_supplier'), mobile: true },
      { href: '/app/reports', label: 'التقارير', icon: 'chart', show: (s) => s.canAny('reports.view', 'reports.finance') },
    ],
  },
  {
    group: 'الإدارة',
    items: [
      { href: '/app/tasks', label: 'المهام', icon: 'tasks', show: (s) => s.canAny('tasks.view_own', 'tasks.view_all', 'tasks.manage'), badge: 'tasks', mobile: true },
      { href: '/app/team', label: 'الفريق والصلاحيات', icon: 'users', show: (s) => s.canAny('team.manage', 'roles.manage') },
      { href: '/app/settings', label: 'الإعدادات', icon: 'gear', show: (s) => s.canAny('settings.manage', 'imports.manage', 'notifications.view') },
      { href: '/app/audit', label: 'سجل العمليات', icon: 'shield', show: (s) => s.can('audit.view') },
    ],
  },
];

function TaskBadge() {
  const { data } = useApi<{ open: number; overdue: number }>('/tasks/counts', undefined, { refreshMs: 60_000 });
  if (!data || !data.open) return null;
  return <span className={`badge-count ${data.overdue ? 'alert-c' : ''}`}>{data.open}</span>;
}

function QuickSearch() {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const dq = useDebounced(q.trim(), 300);
  const ref = useRef<HTMLDivElement>(null);
  const router = useRouter();
  useOnClickOutside(ref, () => setOpen(false), open);
  const { data, loading } = useApi<{ orders: any[]; customers: any[]; packages: any[] }>(dq.length >= 2 ? '/search' : null, { q: dq });
  const go = (href: string) => {
    setOpen(false);
    setQ('');
    router.push(href);
  };
  const empty = data && !data.orders.length && !data.customers.length && !data.packages.length;
  return (
    <div className="search" ref={ref} role="search">
      <Icon name="search" />
      <input
        className="input"
        type="search"
        value={q}
        placeholder="بحث سريع: رقم طلب، اسم عميل، هاتف، رمز طرد…"
        aria-label="بحث سريع"
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false);
        }}
      />
      {open && dq.length >= 2 && (
        <div className="search-results" role="listbox">
          {loading && <div className="muted small" style={{ padding: '.6rem' }}>جارٍ البحث…</div>}
          {empty && <div className="muted small" style={{ padding: '.6rem' }}>لا نتائج لـ «{dq}»</div>}
          {!!data?.orders.length && <h4>الطلبات</h4>}
          {data?.orders.map((o) => (
            <a key={o.id} href={`/app/orders/${o.id}`} onClick={(e) => { e.preventDefault(); go(`/app/orders/${o.id}`); }}>
              <span><b className="ref">{o.ref}</b> · {o.customer?.name}</span>
              <span className="muted small">{o.isDraft ? 'مسودة' : ''}</span>
            </a>
          ))}
          {!!data?.customers.length && <h4>العملاء</h4>}
          {data?.customers.map((c) => (
            <a key={c.id} href={`/app/customers/${c.id}`} onClick={(e) => { e.preventDefault(); go(`/app/customers/${c.id}`); }}>
              <span>{c.fullName ?? c.full_name}</span>
              <span className="phone muted small">{c.phone}</span>
            </a>
          ))}
          {!!data?.packages.length && <h4>الطرود</h4>}
          {data?.packages.map((p) => (
            <a key={p.id} href={`/app/packages/${p.id}`} onClick={(e) => { e.preventDefault(); go(`/app/packages/${p.id}`); }}>
              <span className="ref">{p.code}</span>
              <span className="muted small">{p.statusLabel ?? p.status}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const s = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [pw, setPw] = useState(false);
  const install = useInstall();

  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem('ams.sidebar') === 'collapsed');
    } catch {
      /* storage unavailable */
    }
  }, []);
  useEffect(() => setOpen(false), [pathname]);

  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem('ams.sidebar', c ? 'open' : 'collapsed');
      } catch {
        /* ignore */
      }
      return !c;
    });

  const groups = NAV.map((g) => ({ ...g, items: g.items.filter((i) => i.show(s)) })).filter((g) => g.items.length);
  const all = groups.flatMap((g) => g.items);
  const active = (href: string) => pathname === href || pathname.startsWith(href + '/');
  const mobile = all.filter((i) => i.mobile).slice(0, 4);

  async function logout() {
    try {
      await api.post('/auth/logout');
    } finally {
      window.location.assign('/login');
    }
  }

  const roleNames = s.user.roles.map((r) => ROLE_LABEL[r] ?? r).join('، ');
  return (
    <div className={`app${collapsed ? ' collapsed' : ''}${open ? ' open' : ''}`}>
      <a href="#main" className="skip-link">تخطّي إلى المحتوى</a>
      <aside className="sidebar" aria-label="القائمة الرئيسية">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">AS</div>
          <div className="brand-text">
            <b>AS GROUP</b>
            <span>{String(s.cfg['company.tagline'] ?? '')}</span>
          </div>
        </div>
        <nav className="nav">
          {groups.map((g) => (
            <div key={g.group} style={{ display: 'contents' }}>
              <div className="nav-group">{g.group}</div>
              {g.items.map((i) => (
                <Link key={i.href} href={i.href} aria-current={active(i.href) ? 'page' : undefined} title={i.label}>
                  <Icon name={i.icon} />
                  <span className="lbl">{i.label}</span>
                  {i.badge === 'tasks' && <TaskBadge />}
                  {i.badge === 'sends' && <SendsBadge />}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot hide-mobile">
          <button type="button" className="btn btn-sm btn-block" style={{ background: 'rgba(255,255,255,.08)', color: '#dbe4f0', borderColor: 'transparent' }} onClick={toggle} aria-label={collapsed ? 'توسيع القائمة' : 'طيّ القائمة'}>
            <Icon name={collapsed ? 'chevronLeft' : 'chevronRight'} size={16} />
            {!collapsed && 'طيّ القائمة'}
          </button>
        </div>
      </aside>
      <div className="scrim" onClick={() => setOpen(false)} />
      <div className="main">
        <header className="topbar">
          <button type="button" className="btn btn-icon menu-btn" onClick={() => setOpen(true)} aria-label="فتح القائمة">
            <Icon name="menu" />
          </button>
          <QuickSearch />
          <span className="grow" />
          <div className="userbox">
            <div className="hide-mobile" style={{ textAlign: 'end', lineHeight: 1.3 }}>
              <div className="bold small">{s.user.fullName}</div>
              <div className="tiny muted">{roleNames}</div>
            </div>
            <MenuButton
              label="حسابي"
              icon="user"
              iconOnly
              items={[
                { label: s.user.fullName, icon: 'user', disabled: true },
                { divider: true, label: '' },
                ...(install.way ? [{ label: 'تنزيل البرنامج على الهاتف', icon: 'download' as const, onClick: install.start }] : []),
                { label: 'تغيير كلمة المرور', icon: 'key', onClick: () => setPw(true) },
                { label: 'تسجيل الخروج', icon: 'logout', onClick: logout, danger: true },
              ]}
            />
          </div>
        </header>
        <main id="main" className="content" tabIndex={-1}>
          <InstallReminder install={install} />
          {children}
        </main>
      </div>
      <nav className="bottom-nav" aria-label="تنقّل سريع">
        {mobile.map((i) => (
          <Link key={i.href} href={i.href} aria-current={active(i.href) ? 'page' : undefined}>
            <Icon name={i.icon} />
            {i.label}
            {i.badge === 'sends' && <SendsBadge />}
          </Link>
        ))}
        <a
          href="#menu"
          onClick={(e) => {
            e.preventDefault();
            setOpen(true);
          }}
        >
          <Icon name="menu" />
          المزيد
          {all.some((i) => i.badge === 'sends') && !mobile.some((i) => i.badge === 'sends') && <SendsBadge />}
        </a>
      </nav>
      <InstallSteps install={install} />
      <FormModal
        open={pw}
        title="تغيير كلمة المرور"
        description={<>بعد التغيير تُنهى جلساتك الأخرى على بقية الأجهزة، ويُطلب رمز التحقق من جديد على الأجهزة التي تذكّرها النظام.<AccountName username={s.user.username} /></>}
        fields={[
          { name: 'current', label: 'كلمة المرور الحالية', type: 'password', required: true, autoComplete: 'current-password' },
          { name: 'next', label: 'كلمة المرور الجديدة', type: 'password', required: true, hint: 'أحرف وأرقام، ولا تقل عن الحد الأدنى المحدد في سياسة الأمان' },
          { name: 'again', label: 'تأكيد كلمة المرور الجديدة', type: 'password', required: true },
        ]}
        initial={{ current: '', next: '', again: '' }}
        validate={(v) => (v.next !== v.again ? 'تأكيد كلمة المرور غير مطابق' : null)}
        submitLabel="تغيير كلمة المرور"
        onClose={() => setPw(false)}
        onSubmit={async (v) => {
          await api.post('/auth/password', { current: v.current, next: v.next });
          toast.ok('تم تغيير كلمة المرور');
          router.refresh();
        }}
      />
    </div>
  );
}
