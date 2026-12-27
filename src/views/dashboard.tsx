'use client';
import Link from 'next/link';
import { useMemo } from 'react';
import { TrendChart, HBars } from '@/ui/charts';
import { DateInput, Select } from '@/ui/forms';
import { fmtDate, fmtNum, fmtPct, lastDayOfMonth, monthStr, todayStr } from '@/ui/format';
import { useApi, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, ErrorState, KpiCard, Money, PageHead, Skeleton } from '@/ui/kit';
import { COUNTRY, ORDER_STATUS, SERVICE_TYPE, optionsOf } from '@/ui/labels';
import { useSession } from '@/ui/session';
import { BoxPaymentsBanner } from './box-payments';
import { CashSendsBanner } from './cash-sends';

interface Kpi { key: string; label: string; value: string | number | null; unit: 'count' | 'usd' | 'pct'; basis: string; provisional?: boolean; href?: string; note?: string }
interface Dash {
  scope: 'company' | 'operations' | 'mine';
  period: { from: string; to: string; timezone: string };
  kpis: Kpi[];
  distribution: { status: string; label: string; count: number }[];
  trend: { date: string; created: number; delivered: number }[];
  pnl: any | null;
  tasks: { open: number; overdue: number } | null;
  generatedAt: string;
}

const PRESETS: { key: string; label: string; range: () => [string, string] }[] = [
  { key: 'month', label: 'هذا الشهر', range: () => [`${monthStr()}-01`, lastDayOfMonth(monthStr())] },
  { key: 'last_month', label: 'الشهر الماضي', range: () => [`${monthStr(-1)}-01`, lastDayOfMonth(monthStr(-1))] },
  { key: '30', label: 'آخر 30 يوماً', range: () => [todayStr(-29), todayStr()] },
  { key: 'year', label: 'هذه السنة', range: () => [`${todayStr().slice(0, 4)}-01-01`, `${todayStr().slice(0, 4)}-12-31`] },
];

const KPI_ICON: Record<string, any> = {
  orders_total: 'orders', orders_active: 'clock', orders_delivered: 'ok', orders_late: 'alert', orders_cancelled: 'x', shipments_created: 'plane', shipments_open: 'plane',
  sales: 'dollar', gross_profit: 'chart', profit_after_direct: 'chart', commissions: 'users', net_profit: 'wallet', net_margin: 'chart', uncollected: 'receipt', courier_balance: 'truck', locked_capital: 'bag',
};

export function DashboardView() {
  const s = useSession();
  const u = useUrlParams();
  const from = u.get('from');
  const to = u.get('to');
  const country = u.get('country');
  const service = u.get('service');
  const salesId = u.get('salesId');
  const { data, error, loading, reload } = useApi<Dash>('/reports/dashboard', { from, to, country, service, salesId });
  const sales = useApi<{ id: string; fullName?: string; full_name?: string }[]>(data?.scope === 'company' ? '/users' : null);
  const range = data?.period;
  const qs = range ? `from=${range.from}&to=${range.to}` : '';

  const active = useMemo(() => {
    if (!range) return '';
    return PRESETS.find((p) => { const [a, b] = p.range(); return a === range.from && b === range.to; })?.key ?? 'custom';
  }, [range]);

  const money = (k: Kpi) =>
    k.unit === 'usd' ? <Money v={k.value as string | null} strong /> : k.unit === 'pct' ? <span className="ltr">{fmtPct(k.value as string | null)}</span> : <span className="num">{fmtNum(k.value as number)}</span>;

  const groups = useMemo(() => {
    const ks = data?.kpis ?? [];
    return {
      orders: ks.filter((k) => k.key.startsWith('orders_') || k.key.startsWith('shipments_')),
      money: ks.filter((k) => k.unit !== 'count'),
    };
  }, [data]);

  return (
    <>
      <PageHead
        title="لوحة المؤشرات"
        sub={range ? <>الفترة: <span className="ltr">{fmtDate(range.from)} ← {fmtDate(range.to)}</span> · المنطقة الزمنية {range.timezone}{data?.scope === 'mine' ? ' · أرقام طلباتك فقط' : data?.scope === 'operations' ? ' · مؤشرات تشغيلية (بلا أرقام مالية)' : ''}</> : undefined}
        actions={
          <button type="button" className="btn btn-sm" onClick={reload} aria-label="تحديث"><Icon name="refresh" size={16} /> تحديث</button>
        }
      />

      <CashSendsBanner />
      <BoxPaymentsBanner />

      <div className="card card-pad" style={{ marginBottom: '1rem' }}>
        <div className="row">
          <Select aria-label="الفترة" value={active} onChange={(k) => { const p = PRESETS.find((x) => x.key === k); if (p) { const [a, b] = p.range(); u.set({ from: a, to: b }); } }}
            options={[...PRESETS.map((p) => ({ value: p.key, label: p.label })), { value: 'custom', label: 'فترة مخصصة', disabled: true }]} style={{ width: 170 }} />
          <label className="row-nowrap small muted">من <DateInput value={from || range?.from || ''} onChange={(v) => u.set({ from: v })} style={{ width: 150 }} /></label>
          <label className="row-nowrap small muted">إلى <DateInput value={to || range?.to || ''} onChange={(v) => u.set({ to: v })} style={{ width: 150 }} /></label>
          {data?.scope !== 'mine' && (
            <>
              <Select aria-label="مستودع الشحن" value={country} onChange={(v) => u.set({ country: v })} placeholder="كل البلدان" options={s.list('orders.purchase_countries').map((c) => ({ value: c, label: COUNTRY[c] ?? c }))} style={{ width: 150 }} />
              <Select aria-label="نوع الخدمة" value={service} onChange={(v) => u.set({ service: v })} placeholder="كل الخدمات" options={optionsOf(SERVICE_TYPE)} style={{ width: 140 }} />
            </>
          )}
          {data?.scope === 'company' && (
            <Select aria-label="موظف المبيعات" value={salesId} onChange={(v) => u.set({ salesId: v })} placeholder="كل الموظفين" options={(sales.data ?? []).map((x) => ({ value: x.id, label: x.fullName ?? x.full_name ?? '' }))} style={{ width: 170 }} />
          )}
        </div>
      </div>

      {error && !data ? (
        <Card><ErrorState error={error} onRetry={reload} /></Card>
      ) : loading || !data ? (
        <div className="grid grid-4">{Array.from({ length: 8 }).map((_, i) => <div key={i} className="kpi"><Skeleton h={14} w="60%" /><div style={{ height: 10 }} /><Skeleton h={30} w="45%" /></div>)}</div>
      ) : (
        <div className="stack">
          {data.pnl?.provisional && (
            <Alert tone="warn">
              <b>الأرقام المالية مؤقتة.</b> لا تُعتمد كنتيجة نهائية حتى تُحلّ الأسباب التالية:
              <ul style={{ margin: '.3rem 0 0', paddingInlineStart: '1.2rem' }}>
                {(data.pnl.reasons ?? []).slice(0, 6).map((r: any, i: number) => <li key={i}>{r.message}</li>)}
              </ul>
            </Alert>
          )}

          <section aria-label="الطلبات والشحنات">
            <div className="section-title">الطلبات والشحنات</div>
            <div className="grid grid-4">
              {groups.orders.map((k) => (
                <KpiCard key={k.key} label={k.label} value={money(k)} basis={k.basis} href={k.href} icon={KPI_ICON[k.key]} tone={k.key === 'orders_late' && Number(k.value) > 0 ? 'bad' : undefined} />
              ))}
            </div>
          </section>

          {groups.money.length > 0 && (
            <section aria-label="المالية">
              <div className="section-title">المالية {data.pnl?.provisional && <Badge tone="amber" plain>مؤقتة</Badge>}</div>
              <div className="grid grid-4">
                {groups.money.map((k) => (
                  <KpiCard
                    key={k.key}
                    label={k.label}
                    value={k.value === null ? <span className="faint small">غير متاح</span> : money(k)}
                    basis={k.basis}
                    href={k.href}
                    provisional={k.provisional}
                    note={k.note}
                    icon={KPI_ICON[k.key]}
                    tone={k.key === 'net_profit' && Number(k.value) < 0 ? 'bad' : undefined}
                  />
                ))}
              </div>
            </section>
          )}

          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }}>
            <Card title="الطلبات خلال الفترة">
              <TrendChart
                data={data.trend.map((t) => ({ label: `${t.date.slice(8)}/${t.date.slice(5, 7)}`, created: t.created, delivered: t.delivered }))}
                series={[{ key: 'created', name: 'طلبات جديدة', color: 'var(--navy-3)' }, { key: 'delivered', name: 'طلبات مسلّمة', color: 'var(--green)' }]}
              />
            </Card>
            <Card title="توزيع الحالات" actions={<Link href={`/app/orders?${qs}`} className="small">كل الطلبات ←</Link>}>
              <HBars
                rows={data.distribution.map((d) => ({ label: d.label, value: d.count, href: `/app/orders?status=${d.status}&${qs}`, color: d.status === 'delivered' ? 'var(--green)' : d.status === 'cancelled' ? 'var(--red)' : ORDER_STATUS[d.status]?.tone === 'amber' ? 'var(--amber)' : 'var(--navy-3)' }))}
              />
            </Card>
          </div>

          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }}>
            {data.pnl && (
              <Card title="ملخص الربحية" actions={s.can('reports.finance') && <Link href={`/app/reports/pnl?${qs}`} className="small">التقرير الكامل ←</Link>}>
                <PnlSummary p={data.pnl} />
              </Card>
            )}
            {data.tasks && (
              <Card title="مهامي" actions={<Link href="/app/tasks" className="small">كل المهام ←</Link>}>
                <div className="row" style={{ gap: '2rem' }}>
                  <div><div className="muted small">مفتوحة</div><div style={{ fontSize: '2rem', fontWeight: 700 }} className="num">{fmtNum(data.tasks.open)}</div></div>
                  <div><div className="muted small">متأخرة</div><div style={{ fontSize: '2rem', fontWeight: 700, color: data.tasks.overdue ? 'var(--red-ink)' : undefined }} className="num">{fmtNum(data.tasks.overdue)}</div></div>
                </div>
              </Card>
            )}
          </div>
          <p className="tiny faint">آخر تحديث للأرقام: {fmtDate(data.generatedAt)} · كل مؤشر يوضّح أساس احتسابه أسفل قيمته.</p>
        </div>
      )}
    </>
  );
}

function PnlSummary({ p }: { p: any }) {
  const rows: [string, any, boolean?][] = [
    ['المبيعات المعترف بها (عند التسليم)', p.recognizedSalesUsd],
    ['تكلفة الشراء', p.recognizedPurchaseUsd],
    ['Gross Profit', p.grossProfitUsd, true],
    ['المصاريف المباشرة (طلبات وشحنات)', p.directExpensesUsd],
    ['الربح بعد التكاليف المباشرة', p.profitAfterDirectUsd, true],
    ['العمولات', p.commissionsUsd],
    ['المصاريف العامة', p.generalExpensesUsd],
    ['صافي الربح', p.netProfitUsd, true],
  ];
  return (
    <table className="table" style={{ fontSize: '.92rem' }}>
      <tbody>
        {rows.map(([label, v, strong]) => (
          <tr key={label}>
            <td style={{ fontWeight: strong ? 700 : 400 }}>{label}</td>
            <td className="end">{v === null ? <span className="faint small">غير متاح</span> : <Money v={v} strong={strong} tone={strong} />}</td>
          </tr>
        ))}
        <tr>
          <td className="muted small">هامش Gross Profit / صافي الهامش</td>
          <td className="end small"><span className="ltr">{fmtPct(p.grossMarginPct)} / {fmtPct(p.netMarginPct)}</span></td>
        </tr>
      </tbody>
    </table>
  );
}
