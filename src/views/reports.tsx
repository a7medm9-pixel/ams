'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, type ReactNode } from 'react';
import { HBars, TrendChart } from '@/ui/charts';
import { ExportMenu } from '@/ui/export-menu';
import { fmtDate, fmtNum, fmtPct } from '@/ui/format';
import { useApi, useUrlParams } from '@/ui/hooks';
import { Alert, Badge, Card, Empty, ErrorState, KpiCard, Loading, Money, PageHead, Skeleton, StatusBadge, Tabs } from '@/ui/kit';
import { COST_METHOD, ORDER_STATUS, OWNER_TYPE, SHIPMENT_FIN, SHIPMENT_STATUS, SHIPPING_METHOD, countryName, optionsOf, optionsOfL } from '@/ui/labels';
import { LocalTable, type LCol } from '@/ui/local-table';
import { PeriodBar } from '@/ui/period-bar';
import { useSession } from '@/ui/session';
import { DataTable, type Col } from '@/ui/table';

type ReportKey = 'pnl' | 'shipments' | 'employees' | 'customers' | 'expenses' | 'cashflow' | 'receivables';

interface ReportDef {
  key: ReportKey;
  label: string;
  perms: string[];
  /** URL parameters this report understands (everything else is ignored, never sent) */
  params: string[];
  blurb: string;
}

const PERIOD = ['from', 'to'];
const SCOPE = ['country', 'service', 'salesId'];
const REPORTS: ReportDef[] = [
  { key: 'pnl', label: 'ربح الشركة', perms: ['reports.finance'], params: [...PERIOD, ...SCOPE], blurb: 'المبيعات − التكلفة − المصاريف المباشرة − العمولات − المصاريف العامة. تُعتمد المبيعات عند التسليم لا عند الحجز.' },
  { key: 'shipments', label: 'ربحية الشحنات', perms: ['reports.finance'], params: [...PERIOD, 'country'], blurb: 'تكلفة كل شحنة ورسومها وربحها. التكاليف المجمّعة (الإمارات) تبقى على الشحنة ولا تُوزَّع على الطلبات.' },
  { key: 'employees', label: 'أداء الموظفين', perms: ['reports.finance', 'reports.view'], params: [...PERIOD, ...SCOPE], blurb: 'الطلبات والمبيعات والربح الإجمالي والعمولة والالتزام بالمتابعة لكل موظف.' },
  { key: 'customers', label: 'العملاء', perms: ['reports.view', 'reports.finance'], params: [...PERIOD, ...SCOPE], blurb: 'العملاء الجدد والمتكررون وأكثرهم شراءً وتقييماتهم.' },
  { key: 'expenses', label: 'المصاريف', perms: ['reports.finance'], params: PERIOD, blurb: 'المصاريف المعتمدة حسب الفئة وصاحبها (طلب / شحنة / عام) — كل مصروف يُحسب مرة واحدة فقط.' },
  { key: 'cashflow', label: 'التدفق النقدي', perms: ['reports.finance'], params: PERIOD, blurb: 'ما قُبض وما دُفع فعلاً حسب تاريخ الحركة. تسويات المناديب نقل نقد وليست إيراداً جديداً.' },
  { key: 'receivables', label: 'الذمم', perms: ['reports.finance'], params: [], blurb: 'ما على العملاء، وما للموردين، وما بعهدة المناديب — بأرصدة لحظة العرض.' },
];

const pick = (q: Record<string, string>, keys: string[]) => Object.fromEntries(keys.filter((k) => q[k]).map((k) => [k, q[k]]));

export function ReportsView({ report }: { report: string }) {
  const s = useSession();
  const router = useRouter();
  const u = useUrlParams();
  const allowed = useMemo(() => REPORTS.filter((r) => s.canAny(...r.perms)), [s]);
  const cur = allowed.find((r) => r.key === report);
  useEffect(() => {
    if (!cur && allowed.length) router.replace(`/app/reports/${allowed[0].key}`);
  }, [cur, allowed, router]);

  if (!allowed.length) {
    return (
      <>
        <PageHead title="التقارير" />
        <Card><Empty title="لا تملك صلاحية عرض التقارير" hint="إن احتجتها فاطلبها من مدير النظام." /></Card>
      </>
    );
  }
  if (!cur) return <Loading />;

  const q = pick(u.query, cur.params);
  const keep = ['from', 'to'].filter((k) => u.query[k]).map((k) => `${k}=${u.query[k]}`).join('&');
  return (
    <>
      <PageHead
        title="التقارير"
        sub={cur.blurb}
        actions={cur.key === 'shipments' ? undefined : <ExportMenu dataset={`report.${cur.key}`} query={q} small={false} />}
      />
      <Tabs<ReportKey>
        label="التقارير"
        value={cur.key}
        onChange={(k) => router.push(`/app/reports/${k}${keep ? `?${keep}` : ''}`)}
        tabs={allowed.map((r) => ({ key: r.key, label: r.label }))}
      />
      <div style={{ marginTop: '1rem' }}>
        {cur.key === 'pnl' && <PnlReport q={q} />}
        {cur.key === 'shipments' && <ShipmentsReport q={q} />}
        {cur.key === 'employees' && <EmployeesReport q={q} />}
        {cur.key === 'customers' && <CustomersReport q={q} />}
        {cur.key === 'expenses' && <ExpensesReport q={q} />}
        {cur.key === 'cashflow' && <CashflowReport q={q} />}
        {cur.key === 'receivables' && <ReceivablesReport />}
      </div>
    </>
  );
}

// ───────────────────────────────────────── shared pieces ─────────────────────────────────────────
interface Period { from: string; to: string; timezone: string }

function Frame<T extends { period?: Period }>({
  state, bar, children,
}: {
  state: { data?: T | null; error: unknown; loading: boolean; reload: () => void };
  bar: (range: Period | null) => ReactNode;
  children: (d: T) => ReactNode;
}) {
  const { data, error, loading, reload } = state;
  return (
    <>
      {bar(data?.period ?? null)}
      {error && !data ? (
        <Card><ErrorState error={error} onRetry={reload} /></Card>
      ) : loading || !data ? (
        <div className="grid grid-4">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="kpi"><Skeleton h={14} w="60%" /><div style={{ height: 10 }} /><Skeleton h={30} w="45%" /></div>)}</div>
      ) : (
        <div className="stack">
          <div className="small muted">الفترة: <span className="ltr">{fmtDate(data.period?.from)} ← {fmtDate(data.period?.to)}</span> · المنطقة الزمنية <span className="ltr">{data.period?.timezone}</span></div>
          {children(data)}
        </div>
      )}
    </>
  );
}

const neg = (v: string | null | undefined) => (v === null || v === undefined ? null : String(-Number(v)));

// ───────────────────────────────────────── P&L ─────────────────────────────────────────
interface Pnl {
  period: Period;
  basis: Record<string, string>;
  ordersDelivered: number;
  recognizedSalesUsd: string | null; recognizedPurchaseUsd: string | null; grossProfitUsd: string | null;
  directExpensesUsd: string | null; profitAfterDirectUsd: string | null; commissionsUsd: string | null; profitAfterCommissionUsd: string | null;
  generalExpensesUsd: string | null; netProfitUsd: string | null; netMarginPct: string | null; grossMarginPct: string | null;
  commissionMonths: { month: string; source: string; status: string | null; totalUsd: string; final: boolean }[];
  provisional: boolean;
  reasons: { code: string; count: number; message: string }[];
  pendingExpenses: { count: number; usd: string };
}

function PnlReport({ q }: { q: Record<string, string> }) {
  const state = useApi<Pnl>('/reports/pnl', q);
  return (
    <Frame state={state} bar={(r) => <PeriodBar range={r} country service sales />}>
      {(d) => {
        const lines: { label: string; v: string | null; basis?: string; kind: 'plus' | 'minus' | 'total' | 'grand'; note?: ReactNode }[] = [
          { label: 'المبيعات المعترف بها', v: d.recognizedSalesUsd, basis: d.basis.sales, kind: 'plus', note: `${fmtNum(d.ordersDelivered)} طلب مُسلَّم` },
          { label: 'تكلفة الشراء', v: d.recognizedPurchaseUsd, basis: d.basis.purchase, kind: 'minus' },
          { label: 'الربح الإجمالي (GP)', v: d.grossProfitUsd, kind: 'total', note: d.grossMarginPct !== null ? <>هامش <span className="ltr">{fmtPct(d.grossMarginPct)}</span></> : undefined },
          { label: 'المصاريف المباشرة (شحنات وطلبات)', v: d.directExpensesUsd, basis: d.basis.directExpenses, kind: 'minus' },
          { label: 'الربح بعد المصاريف المباشرة', v: d.profitAfterDirectUsd, kind: 'total' },
          { label: 'العمولات', v: d.commissionsUsd, basis: d.basis.commissions, kind: 'minus' },
          { label: 'الربح بعد العمولات', v: d.profitAfterCommissionUsd, kind: 'total' },
          { label: 'المصاريف العامة', v: d.generalExpensesUsd, basis: d.basis.generalExpenses, kind: 'minus' },
          { label: 'صافي الربح', v: d.netProfitUsd, kind: 'grand', note: d.netMarginPct !== null ? <>هامش <span className="ltr">{fmtPct(d.netMarginPct)}</span></> : undefined },
        ];
        return (
          <>
            {d.provisional && (
              <Alert tone="warn">
                <b>الأرقام مؤقتة.</b> لا تُعتمد كنتيجة نهائية حتى تُعالَج الأسباب التالية:
                <ul style={{ margin: '.3rem 0 0', paddingInlineStart: '1.2rem' }}>
                  {d.reasons.map((r, i) => <li key={i}>{r.message}</li>)}
                  {d.reasons.length === 0 && <li>تتضمن الفترة عمولات تقديرية لم تعتمدها الإدارة بعد.</li>}
                </ul>
              </Alert>
            )}
            <div className="grid grid-4">
              <KpiCard label="المبيعات المعترف بها" value={<Money v={d.recognizedSalesUsd} strong />} basis={`${fmtNum(d.ordersDelivered)} طلب مُسلَّم`} icon="dollar" provisional={d.provisional} />
              <KpiCard label="الربح الإجمالي (GP)" value={<Money v={d.grossProfitUsd} strong />} basis={d.grossMarginPct !== null ? `هامش ${fmtPct(d.grossMarginPct)}` : undefined} icon="chart" provisional={d.provisional} />
              <KpiCard label="الربح بعد المصاريف المباشرة" value={<Money v={d.profitAfterDirectUsd} strong tone />} icon="chart" provisional={d.provisional} />
              <KpiCard label="صافي الربح" value={<Money v={d.netProfitUsd} strong tone />} basis={d.netMarginPct !== null ? `هامش ${fmtPct(d.netMarginPct)}` : undefined} icon="wallet" tone={Number(d.netProfitUsd) < 0 ? 'bad' : undefined} provisional={d.provisional} />
            </div>

            <Card title="قائمة الأرباح" pad={false}>
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>البند</th><th className="end">المبلغ (USD)</th><th className="hide-m">أساس الاحتساب</th></tr></thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.label} style={l.kind === 'total' || l.kind === 'grand' ? { background: 'var(--surface-2, #f7f8fa)' } : undefined}>
                        <td style={{ fontWeight: l.kind === 'plus' || l.kind === 'minus' ? 500 : 800, paddingInlineStart: l.kind === 'minus' ? '1.6rem' : undefined }}>
                          {l.kind === 'minus' && <span className="muted">− </span>}
                          {l.label}
                          {l.note && <div className="small muted">{l.note}</div>}
                        </td>
                        <td className="end nowrap">
                          {l.v === null ? <span className="faint small">غير متاح</span> : <Money v={l.kind === 'minus' ? neg(l.v) : l.v} strong={l.kind !== 'minus' && l.kind !== 'plus'} tone={l.kind === 'total' || l.kind === 'grand'} />}
                        </td>
                        <td className="hide-m small muted">{l.basis ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>

            {d.pendingExpenses.count > 0 && (
              <Alert tone="info">
                يوجد <b>{fmtNum(d.pendingExpenses.count)}</b> مصروف بقيمة <Money v={d.pendingExpenses.usd} /> بانتظار الاعتماد، ولا يدخل في هذه الأرقام قبل اعتماده.
              </Alert>
            )}

            {d.commissionMonths.length > 0 && (
              <Card title="العمولات في الفترة (حسب شهر الكشف)" pad={false}>
                <LocalTable<Pnl['commissionMonths'][number]>
                  rows={d.commissionMonths}
                  rowKey={(r) => r.month}
                  columns={[
                    { key: 'm', header: 'الشهر', primary: true, cell: (r) => <span className="ltr">{r.month}</span> },
                    { key: 's', header: 'المصدر', cell: (r) => (r.source === 'run' ? 'كشف محفوظ' : 'تقدير مباشر') },
                    { key: 'st', header: 'الحالة', cell: (r) => (r.final ? <Badge tone="green">نهائية</Badge> : <Badge tone="amber">تقديرية</Badge>) },
                    { key: 't', header: 'المبلغ', align: 'end', cell: (r) => <Money v={r.totalUsd} strong /> },
                  ]}
                />
              </Card>
            )}
          </>
        );
      }}
    </Frame>
  );
}

// ───────────────────────────────────────── shipments ─────────────────────────────────────────
interface ShipTotals { shipments: number; salesUsd: string; purchaseUsd: string; grossProfitUsd: string; individualExpensesUsd: string; sharedExpensesUsd: string; profitBeforeCommissionUsd: string; commissionsUsd: string; profitAfterCommissionUsd: string; marginPct: string | null; provisional: boolean }
interface ShipCmp extends ShipTotals { originCountry: string; shippingMethod: string; avgTransitDays: number | null }
interface ShipRow extends ShipTotals { id: string; ref: string; originCountry: string; shippingMethod: string; status: string; financialStatus: string; costMethod: string; departedAt: string | null; transitDays: number | null; orders: number; qty: number }
interface ShipReport { period: Period; basis: string; truncated: boolean; totals: ShipTotals; comparison: ShipCmp[] }

function ShipmentsReport({ q }: { q: Record<string, string> }) {
  const state = useApi<ShipReport>('/reports/shipments', { ...q, pageSize: 1 });
  const rowCols: Col<ShipRow>[] = [
    { key: 'ref', header: 'الشحنة', primary: true, nowrap: true, cell: (r) => <><Link href={`/app/shipments/${r.id}`} className="ref">{r.ref}</Link><div style={{ marginTop: 3 }}><StatusBadge map={COST_METHOD} value={r.costMethod} /></div></> },
    { key: 'route', header: 'المنشأ', cell: (r) => <>{countryName(r.originCountry)} · {SHIPPING_METHOD[r.shippingMethod] ?? r.shippingMethod}</> },
    { key: 'st', header: 'الحالة', cell: (r) => <div className="stack-sm" style={{ alignItems: 'flex-start' }}><StatusBadge map={SHIPMENT_STATUS} value={r.status} /><StatusBadge map={SHIPMENT_FIN} value={r.financialStatus} /></div> },
    { key: 'ord', header: 'الطلبات', align: 'end', hideOnMobile: true, cell: (r) => <span className="num">{fmtNum(r.orders)}</span> },
    { key: 'sales', header: 'المبيعات', align: 'end', cell: (r) => <Money v={r.salesUsd} /> },
    { key: 'pur', header: 'الشراء', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.purchaseUsd} /> },
    { key: 'gp', header: 'الربح الإجمالي', align: 'end', cell: (r) => <Money v={r.grossProfitUsd} strong tone /> },
    {
      key: 'exp', header: 'المصاريف', align: 'end', hideOnMobile: true,
      cell: (r) => (
        <>
          <Money v={String(Number(r.sharedExpensesUsd) + Number(r.individualExpensesUsd))} />
          {(Number(r.sharedExpensesUsd) > 0 || Number(r.individualExpensesUsd) > 0) && (
            <div className="small muted">{Number(r.sharedExpensesUsd) > 0 && 'مجمّعة'}{Number(r.sharedExpensesUsd) > 0 && Number(r.individualExpensesUsd) > 0 && ' + '}{Number(r.individualExpensesUsd) > 0 && 'مستقلة'}</div>
          )}
        </>
      ),
    },
    { key: 'com', header: 'العمولات', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.commissionsUsd} /> },
    { key: 'net', header: 'الربح بعد العمولات', align: 'end', cell: (r) => <><Money v={r.profitAfterCommissionUsd} strong tone />{r.provisional && <div><Badge tone="amber" plain>مؤقت</Badge></div>}</> },
    { key: 'mg', header: 'الهامش', align: 'end', hideOnMobile: true, cell: (r) => <span className="ltr">{fmtPct(r.marginPct)}</span> },
  ];
  return (
    <Frame state={state} bar={(r) => <PeriodBar range={r} country />}>
      {(d) => (
        <>
          <Alert tone="info">{d.basis}. تكاليف الشحن المجمّعة تُسجَّل على <b>الشحنة</b> مرة واحدة ولا تُقسَّم على الطلبات؛ وتكاليف الطلبات المستقلة (الصين) تُسجَّل على كل طلب.</Alert>
          <div className="grid grid-4">
            <KpiCard label="عدد الشحنات" value={<span className="num">{fmtNum(d.totals.shipments)}</span>} icon="plane" />
            <KpiCard label="المبيعات" value={<Money v={d.totals.salesUsd} strong />} icon="dollar" provisional={d.totals.provisional} />
            <KpiCard label="الربح الإجمالي (GP)" value={<Money v={d.totals.grossProfitUsd} strong />} icon="chart" provisional={d.totals.provisional} />
            <KpiCard label="الربح بعد العمولات" value={<Money v={d.totals.profitAfterCommissionUsd} strong tone />} basis={d.totals.marginPct !== null ? `هامش ${fmtPct(d.totals.marginPct)}` : undefined} icon="wallet" provisional={d.totals.provisional} tone={Number(d.totals.profitAfterCommissionUsd) < 0 ? 'bad' : undefined} />
          </div>
          {d.comparison.length > 0 && (
            <Card title="مقارنة بين المسارات (بلد المنشأ × طريقة الشحن)" pad={false}>
              <LocalTable<ShipCmp>
                rows={d.comparison}
                rowKey={(r) => `${r.originCountry}-${r.shippingMethod}`}
                columns={[
                  { key: 'o', header: 'المسار', primary: true, cell: (r) => <strong>{countryName(r.originCountry)} · {SHIPPING_METHOD[r.shippingMethod] ?? r.shippingMethod}</strong> },
                  { key: 'n', header: 'الشحنات', align: 'end', sort: (r) => r.shipments, cell: (r) => <span className="num">{fmtNum(r.shipments)}</span> },
                  { key: 'tr', header: 'متوسط مدة النقل', align: 'end', sort: (r) => r.avgTransitDays, cell: (r) => (r.avgTransitDays === null ? <span className="faint">—</span> : <span className="num">{fmtNum(r.avgTransitDays, 1)} يوم</span>) },
                  { key: 's', header: 'المبيعات', align: 'end', sort: (r) => Number(r.salesUsd), cell: (r) => <Money v={r.salesUsd} /> },
                  { key: 'g', header: 'الربح الإجمالي', align: 'end', sort: (r) => Number(r.grossProfitUsd), cell: (r) => <Money v={r.grossProfitUsd} tone /> },
                  { key: 'e', header: 'المصاريف', align: 'end', sort: (r) => Number(r.sharedExpensesUsd) + Number(r.individualExpensesUsd), cell: (r) => <Money v={String(Number(r.sharedExpensesUsd) + Number(r.individualExpensesUsd))} /> },
                  { key: 'p', header: 'بعد العمولات', align: 'end', sort: (r) => Number(r.profitAfterCommissionUsd), cell: (r) => <Money v={r.profitAfterCommissionUsd} strong tone /> },
                  { key: 'm', header: 'الهامش', align: 'end', sort: (r) => (r.marginPct === null ? null : Number(r.marginPct)), cell: (r) => <span className="ltr">{fmtPct(r.marginPct)}</span> },
                ]}
              />
            </Card>
          )}
          <DataTable<ShipRow>
            path="/reports/shipments"
            columns={rowCols}
            rowKey={(r) => r.id}
            fixedQuery={q}
            search={false}
            pageSize={25}
            exportDataset="report.shipments"
            filters={[
              { type: 'select', name: 'status', label: 'حالة الشحنة', all: 'كل الحالات', options: optionsOfL(SHIPMENT_STATUS) },
              { type: 'select', name: 'financialStatus', label: 'الحالة المالية', all: 'كل الحالات المالية', options: optionsOfL(SHIPMENT_FIN) },
              { type: 'select', name: 'costMethod', label: 'طريقة التكلفة', all: 'كل الطرق', options: optionsOfL(COST_METHOD) },
              { type: 'select', name: 'shippingMethod', label: 'طريقة الشحن', all: 'كل الطرق', options: optionsOf(SHIPPING_METHOD) },
            ]}
            emptyTitle="لا شحنات في هذه الفترة"
          />
        </>
      )}
    </Frame>
  );
}

// ───────────────────────────────────────── employees ─────────────────────────────────────────
interface EmpRow {
  employeeId: string; name: string; ordersCreated: number; ordersDelivered: number; ordersCancelled: number; cancelRatePct: string | null;
  salesUsd: string; grossProfitUsd: string; avgGrossProfitPerOrderUsd: string | null; commissionUsd: string; commissionFinal: boolean;
  followUpTasksDone: number; followUpCompliancePct: string | null; overdueTasks: number; avgRating: string | null; ratingsCount: number;
}

function EmployeesReport({ q }: { q: Record<string, string> }) {
  const state = useApi<{ period: Period; provisional: boolean; basis: Record<string, string>; rows: EmpRow[] }>('/reports/employees', q);
  return (
    <Frame state={state} bar={(r) => <PeriodBar range={r} country service sales />}>
      {(d) => {
        const sum = (f: (r: EmpRow) => number) => d.rows.reduce((a, r) => a + f(r), 0);
        const cols: LCol<EmpRow>[] = [
          { key: 'n', header: 'الموظف', primary: true, nowrap: true, sort: (r) => r.name, cell: (r) => <strong>{r.name}</strong> },
          {
            key: 'od', header: 'طلبات سُلِّمت', align: 'end', sort: (r) => r.ordersDelivered,
            cell: (r) => (
              <>
                <span className="num">{fmtNum(r.ordersDelivered)}</span> <span className="muted small">من {fmtNum(r.ordersCreated)}</span>
                {r.ordersCancelled > 0 && <div className="small muted">أُلغي {fmtNum(r.ordersCancelled)} ({fmtPct(r.cancelRatePct, 1)})</div>}
              </>
            ),
          },
          { key: 's', header: 'المبيعات', align: 'end', sort: (r) => Number(r.salesUsd), cell: (r) => <Money v={r.salesUsd} /> },
          { key: 'g', header: 'الربح الإجمالي', align: 'end', sort: (r) => Number(r.grossProfitUsd), cell: (r) => <Money v={r.grossProfitUsd} strong /> },
          { key: 'a', header: 'متوسط ربح الطلب', align: 'end', hideOnMobile: true, sort: (r) => (r.avgGrossProfitPerOrderUsd === null ? null : Number(r.avgGrossProfitPerOrderUsd)), cell: (r) => <Money v={r.avgGrossProfitPerOrderUsd} /> },
          { key: 'c', header: 'العمولة (من الربح)', align: 'end', sort: (r) => Number(r.commissionUsd), cell: (r) => <><Money v={r.commissionUsd} strong /><div>{r.commissionFinal ? <Badge tone="green" plain>نهائية</Badge> : <Badge tone="amber" plain>تقديرية</Badge>}</div></> },
          { key: 'f', header: 'التزام المتابعة', align: 'end', hideOnMobile: true, sort: (r) => (r.followUpCompliancePct === null ? null : Number(r.followUpCompliancePct)), cell: (r) => <span className="ltr">{fmtPct(r.followUpCompliancePct, 0)}</span> },
          { key: 'ot', header: 'مهام متأخرة', align: 'end', sort: (r) => r.overdueTasks, cell: (r) => (r.overdueTasks > 0 ? <Badge tone="red">{fmtNum(r.overdueTasks)}</Badge> : <span className="faint">0</span>) },
          { key: 'r', header: 'التقييم', align: 'end', hideOnMobile: true, sort: (r) => (r.avgRating === null ? null : Number(r.avgRating)), cell: (r) => (r.avgRating === null ? <span className="faint">—</span> : <span className="num">{fmtNum(r.avgRating, 1)} / 5 <span className="muted small">({fmtNum(r.ratingsCount)})</span></span>) },
        ];
        return (
          <>
            {d.provisional && <Alert tone="warn">تتضمن الفترة عمولات تقديرية لم تعتمدها الإدارة بعد؛ تظهر بشارة «تقديرية».</Alert>}
            <Card title="أداء الموظفين" pad={false}>
              <LocalTable<EmpRow>
                rows={d.rows}
                rowKey={(r) => r.employeeId}
                columns={cols}
                defaultSort={{ key: 'g', dir: 'desc' }}
                emptyTitle="لا نشاط لموظفي المبيعات في هذه الفترة"
                footer={
                  d.rows.length > 1 ? (
                    <tr>
                      <td data-label="">الإجمالي</td>
                      <td className="end">{fmtNum(sum((r) => r.ordersDelivered))} <span className="muted small">من {fmtNum(sum((r) => r.ordersCreated))}</span></td>
                      <td className="end"><Money v={String(sum((r) => Number(r.salesUsd)))} strong /></td>
                      <td className="end"><Money v={String(sum((r) => Number(r.grossProfitUsd)))} strong /></td>
                      <td className="hide-m" />
                      <td className="end"><Money v={String(sum((r) => Number(r.commissionUsd)))} strong /></td>
                      <td className="hide-m" />
                      <td className="end">{fmtNum(sum((r) => r.overdueTasks))}</td>
                      <td className="hide-m" />
                    </tr>
                  ) : undefined
                }
              />
            </Card>
            <div className="small muted">{Object.values(d.basis).join(' · ')}</div>
          </>
        );
      }}
    </Frame>
  );
}

// ───────────────────────────────────────── customers ─────────────────────────────────────────
interface CustReport {
  period: Period; basis: string; activeCustomers: number; newCustomers: number; repeatCustomers: number; repeatRatePct: string | null;
  byClassification: Record<string, number>;
  ratings: { average: string | null; count: number; distribution: Record<string, number> };
  topCustomers: { customerId: string; name: string; orders: number; salesUsd: string }[];
}
const CLASS_LABEL: Record<string, string> = { individual: 'أفراد', wholesale: 'جملة', vip: 'مميّزون' };

function CustomersReport({ q }: { q: Record<string, string> }) {
  const state = useApi<CustReport>('/reports/customers', q);
  return (
    <Frame state={state} bar={(r) => <PeriodBar range={r} country service sales />}>
      {(d) => (
        <>
          <div className="grid grid-4">
            <KpiCard label="العملاء النشطون" value={<span className="num">{fmtNum(d.activeCustomers)}</span>} icon="users" basis="لديهم طلبات في الفترة" />
            <KpiCard label="عملاء جدد" value={<span className="num">{fmtNum(d.newCustomers)}</span>} icon="user" basis="أول طلب لهم ضمن الفترة" />
            <KpiCard label="عملاء متكررون" value={<span className="num">{fmtNum(d.repeatCustomers)}</span>} icon="refresh" />
            <KpiCard label="نسبة التكرار" value={<span className="ltr">{fmtPct(d.repeatRatePct, 1)}</span>} icon="chart" />
          </div>
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
            <Card title="التصنيف">
              {Object.keys(d.byClassification).length === 0 ? <Empty title="لا عملاء نشطون" /> : (
                <HBars rows={Object.entries(d.byClassification).map(([k, v]) => ({ label: CLASS_LABEL[k] ?? k, value: v }))} />
              )}
            </Card>
            <Card title={<>تقييمات العملاء {d.ratings.average !== null && <Badge tone="green">{fmtNum(d.ratings.average, 1)} / 5</Badge>}</>}>
              {d.ratings.count === 0 ? (
                <Empty title="لا تقييمات في الفترة" hint="تُرسَل رابط التقييم للعميل بعد التسليم من شاشة الطلب." />
              ) : (
                <HBars rows={[5, 4, 3, 2, 1].map((n) => ({ label: `${n} ★`, value: d.ratings.distribution[String(n)] ?? 0 }))} color="var(--gold)" />
              )}
            </Card>
          </div>
          <Card title="أكثر العملاء شراءً" pad={false}>
            <LocalTable<CustReport['topCustomers'][number]>
              rows={d.topCustomers}
              rowKey={(r) => r.customerId}
              defaultSort={{ key: 's', dir: 'desc' }}
              columns={[
                { key: 'n', header: 'العميل', primary: true, sort: (r) => r.name, cell: (r) => <Link href={`/app/customers/${r.customerId}`} style={{ fontWeight: 700 }}>{r.name}</Link> },
                { key: 'o', header: 'الطلبات', align: 'end', sort: (r) => r.orders, cell: (r) => <span className="num">{fmtNum(r.orders)}</span> },
                { key: 's', header: 'المبيعات', align: 'end', sort: (r) => Number(r.salesUsd), cell: (r) => <Money v={r.salesUsd} strong /> },
              ]}
              emptyTitle="لا مبيعات في هذه الفترة"
            />
          </Card>
          <div className="small muted">{d.basis}</div>
        </>
      )}
    </Frame>
  );
}

// ───────────────────────────────────────── expenses ─────────────────────────────────────────
interface ExpRow { category: string; categoryName: string; owner: string; approvedUsd: string; approvedCount: number; pendingUsd: string; pendingCount: number; adjustments: number }
interface ExpReport { period: Period; basis: string; rows: ExpRow[]; totals: { approvedUsd: string; pendingUsd: string; byOwner: Record<string, string> } }

function ExpensesReport({ q }: { q: Record<string, string> }) {
  const state = useApi<ExpReport>('/reports/expenses', q);
  return (
    <Frame state={state} bar={(r) => <PeriodBar range={r} />}>
      {(d) => (
        <>
          <div className="grid grid-4">
            <KpiCard label="المصاريف المعتمدة" value={<Money v={d.totals.approvedUsd} strong />} icon="receipt" basis="تدخل في الأرباح" />
            <KpiCard label="على الشحنات" value={<Money v={d.totals.byOwner.shipment} strong />} icon="plane" basis="مجمّعة — لا تُقسَّم على الطلبات" />
            <KpiCard label="على الطلبات" value={<Money v={d.totals.byOwner.order} strong />} icon="orders" basis="مستقلة لكل طلب" />
            <KpiCard label="مصاريف عامة" value={<Money v={d.totals.byOwner.general} strong />} icon="gear" basis="رواتب وإيجار وإعلانات…" />
          </div>
          {Number(d.totals.pendingUsd) > 0 && <Alert tone="info">مصاريف بانتظار الاعتماد: <Money v={d.totals.pendingUsd} strong /> — لا تدخل في الأرباح قبل اعتمادها.</Alert>}
          <Card title="حسب الفئة" pad={false}>
            <LocalTable<ExpRow>
              rows={d.rows}
              rowKey={(r) => `${r.category}-${r.owner}`}
              defaultSort={{ key: 'a', dir: 'desc' }}
              emptyTitle="لا مصاريف في هذه الفترة"
              columns={[
                { key: 'c', header: 'الفئة', primary: true, sort: (r) => r.categoryName, cell: (r) => <strong>{r.categoryName}</strong> },
                { key: 'o', header: 'تخص', sort: (r) => r.owner, cell: (r) => <Badge tone={r.owner === 'general' ? 'gray' : r.owner === 'shipment' ? 'violet' : 'blue'}>{OWNER_TYPE[r.owner] ?? r.owner}</Badge> },
                { key: 'n', header: 'العدد', align: 'end', sort: (r) => r.approvedCount, cell: (r) => <span className="num">{fmtNum(r.approvedCount)}</span> },
                { key: 'a', header: 'المعتمد', align: 'end', sort: (r) => Number(r.approvedUsd), cell: (r) => <Money v={r.approvedUsd} strong /> },
                { key: 'p', header: 'بانتظار الاعتماد', align: 'end', hideOnMobile: true, sort: (r) => Number(r.pendingUsd), cell: (r) => (Number(r.pendingUsd) > 0 ? <><Money v={r.pendingUsd} /> <span className="muted small">({fmtNum(r.pendingCount)})</span></> : <span className="faint">—</span>) },
                { key: 'j', header: 'قيود تعديل', align: 'end', hideOnMobile: true, sort: (r) => r.adjustments, cell: (r) => (r.adjustments ? <span className="num">{fmtNum(r.adjustments)}</span> : <span className="faint">—</span>) },
              ]}
              footer={
                <tr>
                  <td data-label="">الإجمالي</td>
                  <td className="hide-m" />
                  <td className="end">{fmtNum(d.rows.reduce((a, r) => a + r.approvedCount, 0))}</td>
                  <td className="end"><Money v={d.totals.approvedUsd} strong /></td>
                  <td className="end hide-m"><Money v={d.totals.pendingUsd} /></td>
                  <td className="hide-m" />
                </tr>
              }
            />
          </Card>
          <div className="small muted">{d.basis}</div>
        </>
      )}
    </Frame>
  );
}

// ───────────────────────────────────────── cash flow ─────────────────────────────────────────
interface CashLine { bucket: string; customerReceiptsUsd: string; courierSettlementsUsd: string; inflowUsd: string; supplierPaymentsUsd: string; expensesUsd: string; commissionPayoutsUsd: string; outflowUsd: string; netUsd: string }
interface CashReport {
  period: Period; bucketFormat: string; basis: string; lines: CashLine[];
  totals: Omit<CashLine, 'bucket'>;
  notIncluded: { pendingCustomerPayments: { count: number; usd: string } };
}

function CashflowReport({ q }: { q: Record<string, string> }) {
  const state = useApi<CashReport>('/reports/cashflow', q);
  return (
    <Frame state={state} bar={(r) => <PeriodBar range={r} />}>
      {(d) => (
        <>
          <div className="grid grid-4">
            <KpiCard label="الداخل" value={<Money v={d.totals.inflowUsd} strong />} icon="download" basis="قبض العملاء + تسويات المناديب" />
            <KpiCard label="الخارج" value={<Money v={d.totals.outflowUsd} strong />} icon="upload" basis="موردون + مصاريف + صرف عمولات" />
            <KpiCard label="الصافي" value={<Money v={d.totals.netUsd} strong tone />} icon="wallet" tone={Number(d.totals.netUsd) < 0 ? 'bad' : 'good'} />
            <KpiCard label="تسويات المناديب" value={<Money v={d.totals.courierSettlementsUsd} strong />} icon="truck" basis="نقل نقد إلى الشركة — ليست إيراداً جديداً" />
          </div>
          {d.notIncluded.pendingCustomerPayments.count > 0 && (
            <Alert tone="info">
              لا يدخل هنا: <b>{fmtNum(d.notIncluded.pendingCustomerPayments.count)}</b> دفعة عميل بقيمة <Money v={d.notIncluded.pendingCustomerPayments.usd} /> بانتظار اعتماد المحاسب.
            </Alert>
          )}
          <Card title="الداخل والخارج عبر الفترة">
            {d.lines.length >= 3 ? (
              <TrendChart
                data={d.lines.map((l) => ({ label: l.bucket.length > 7 ? l.bucket.slice(5) : l.bucket, inflow: Number(l.inflowUsd), outflow: Number(l.outflowUsd) }))}
                series={[{ key: 'inflow', name: 'الداخل', color: 'var(--green)' }, { key: 'outflow', name: 'الخارج', color: 'var(--red, #c0392b)' }]}
              />
            ) : (
              // one or two days of movement: a line has nothing to connect, so compare the totals as bars
              <HBars
                fmt={(n) => `$${fmtNum(n, 2)}`}
                rows={[
                  { label: 'الداخل', value: Number(d.totals.inflowUsd), color: 'var(--green)' },
                  { label: 'الخارج', value: Number(d.totals.outflowUsd), color: 'var(--red, #c0392b)' },
                ]}
              />
            )}
          </Card>
          <Card title="التفاصيل" pad={false}>
            <LocalTable<CashLine>
              rows={d.lines}
              rowKey={(r) => r.bucket}
              emptyTitle="لا حركة نقدية في هذه الفترة"
              columns={[
                { key: 'b', header: d.bucketFormat === 'YYYY-MM' ? 'الشهر' : 'اليوم', primary: true, cell: (r) => <span className="ltr">{r.bucket}</span> },
                { key: 'cr', header: 'قبض العملاء', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.customerReceiptsUsd} /> },
                { key: 'cs', header: 'تسويات المناديب', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.courierSettlementsUsd} /> },
                { key: 'in', header: 'الداخل', align: 'end', cell: (r) => <Money v={r.inflowUsd} strong /> },
                { key: 'sp', header: 'دفعات الموردين والمشتريات', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.supplierPaymentsUsd} /> },
                { key: 'ex', header: 'المصاريف', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.expensesUsd} /> },
                { key: 'cp', header: 'صرف العمولات', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.commissionPayoutsUsd} /> },
                { key: 'out', header: 'الخارج', align: 'end', cell: (r) => <Money v={r.outflowUsd} strong /> },
                { key: 'net', header: 'الصافي', align: 'end', cell: (r) => <Money v={r.netUsd} strong tone /> },
              ]}
              footer={
                <tr>
                  <td data-label="">الإجمالي</td>
                  <td className="end hide-m"><Money v={d.totals.customerReceiptsUsd} /></td>
                  <td className="end hide-m"><Money v={d.totals.courierSettlementsUsd} /></td>
                  <td className="end"><Money v={d.totals.inflowUsd} strong /></td>
                  <td className="end hide-m"><Money v={d.totals.supplierPaymentsUsd} /></td>
                  <td className="end hide-m"><Money v={d.totals.expensesUsd} /></td>
                  <td className="end hide-m"><Money v={d.totals.commissionPayoutsUsd} /></td>
                  <td className="end"><Money v={d.totals.outflowUsd} strong /></td>
                  <td className="end"><Money v={d.totals.netUsd} strong tone /></td>
                </tr>
              }
            />
          </Card>
          <div className="small muted">{d.basis}</div>
        </>
      )}
    </Frame>
  );
}

// ───────────────────────────────────────── receivables ─────────────────────────────────────────
interface RecvReport {
  basis: string;
  customers: {
    totalUsd: string; pendingApproval: { count: number; usd: string }; deliveredUsd: string; inProgressUsd: string; truncated: boolean;
    rows: { orderId: string; orderRef: string; customer: string; phone: string | null; status: string; delivered: boolean; deliveredAt: string | null; currency: string; remainingCcy: string; pendingCcy: string; owedCcy: string; owedUsd: string }[];
  };
  suppliers: { totalUsd: string; rows: { supplierId: string; name: string; purchasedUsd: string; paidUsd: string; balanceUsd: string }[] };
  couriers: { totalUsd: string; rows: { courierId: string; name: string; outstandingUsd: string; collections: number; oldest: string | null }[] };
}

function ReceivablesReport() {
  const state = useApi<RecvReport & { period?: Period }>('/reports/receivables', {});
  const { data, error, loading, reload } = state;
  if (error && !data) return <Card><ErrorState error={error} onRetry={reload} /></Card>;
  if (loading || !data) return <div className="grid grid-4">{Array.from({ length: 3 }).map((_, i) => <div key={i} className="kpi"><Skeleton h={14} w="60%" /><div style={{ height: 10 }} /><Skeleton h={30} w="45%" /></div>)}</div>;
  const c = data.customers;
  return (
    <div className="stack">
      <Alert tone="info">{data.basis}</Alert>
      <div className="grid grid-4">
        <KpiCard label="مستحق على العملاء" value={<Money v={c.totalUsd} strong />} icon="users" basis="المتبقي بعد الدفعات المعتمدة" />
        <KpiCard label="منها: طلبات سُلِّمت" value={<Money v={c.deliveredUsd} strong tone />} icon="ok" basis="مستحق فعلي بعد التسليم" tone={Number(c.deliveredUsd) > 0 ? 'bad' : undefined} />
        <KpiCard label="مستحق للموردين" value={<Money v={data.suppliers.totalUsd} strong />} icon="bag" />
        <KpiCard label="بعهدة المناديب" value={<Money v={data.couriers.totalUsd} strong />} icon="truck" basis="محصّل ولم يُسوَّ مع المحاسب" />
      </div>
      {c.pendingApproval.count > 0 && <Alert tone="info">لا يُخصم هنا: <b>{fmtNum(c.pendingApproval.count)}</b> دفعة بقيمة <Money v={c.pendingApproval.usd} /> بانتظار الاعتماد.</Alert>}

      <Card title="ذمم العملاء (حسب الطلب)" pad={false}>
        <LocalTable<RecvReport['customers']['rows'][number]>
          rows={c.rows}
          rowKey={(r) => r.orderId}
          defaultSort={{ key: 'u', dir: 'desc' }}
          emptyTitle="لا ذمم مستحقة على العملاء"
          columns={[
            { key: 'o', header: 'الطلب', primary: true, nowrap: true, cell: (r) => <Link href={`/app/orders/${r.orderId}`} className="ref">{r.orderRef}</Link> },
            { key: 'c', header: 'العميل', sort: (r) => r.customer, cell: (r) => <>{r.customer}{r.phone && <div className="small muted"><span className="ltr">{r.phone}</span></div>}</> },
            { key: 's', header: 'الحالة', hideOnMobile: true, cell: (r) => <StatusBadge map={ORDER_STATUS} value={r.status} /> },
            { key: 'd', header: 'التسليم', hideOnMobile: true, sort: (r) => (r.delivered ? 1 : 0), cell: (r) => (r.delivered ? <Badge tone="red">سُلِّم ولم يُسدَّد</Badge> : <Badge tone="gray">قيد التنفيذ</Badge>) },
            { key: 'm', header: 'المستحق', align: 'end', sort: (r) => Number(r.owedCcy), cell: (r) => <Money v={r.owedCcy} cur={r.currency} strong /> },
            { key: 'u', header: 'المكافئ بالدولار', align: 'end', sort: (r) => Number(r.owedUsd), cell: (r) => <Money v={r.owedUsd} /> },
          ]}
        />
        {c.truncated && <div className="small muted" style={{ padding: '.6rem 1rem' }}>عُرضت أكبر الذمم فقط؛ صدِّر التقرير لرؤية الكل.</div>}
      </Card>

      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))' }}>
        <Card title="أرصدة الموردين" pad={false}>
          <LocalTable<RecvReport['suppliers']['rows'][number]>
            rows={data.suppliers.rows}
            rowKey={(r) => r.supplierId}
            defaultSort={{ key: 'b', dir: 'desc' }}
            emptyTitle="لا أرصدة للموردين"
            columns={[
              { key: 'n', header: 'المورد', primary: true, sort: (r) => r.name, cell: (r) => <strong>{r.name}</strong> },
              { key: 'p', header: 'مشتريات', align: 'end', hideOnMobile: true, sort: (r) => Number(r.purchasedUsd), cell: (r) => <Money v={r.purchasedUsd} /> },
              { key: 'a', header: 'مدفوع', align: 'end', hideOnMobile: true, sort: (r) => Number(r.paidUsd), cell: (r) => <Money v={r.paidUsd} /> },
              { key: 'b', header: 'المستحق له', align: 'end', sort: (r) => Number(r.balanceUsd), cell: (r) => <Money v={r.balanceUsd} strong /> },
            ]}
          />
        </Card>
        <Card title="عهدة المناديب" pad={false}>
          <LocalTable<RecvReport['couriers']['rows'][number]>
            rows={data.couriers.rows}
            rowKey={(r) => r.courierId}
            defaultSort={{ key: 'o', dir: 'desc' }}
            emptyTitle="لا مبالغ بعهدة المناديب"
            columns={[
              { key: 'n', header: 'المندوب', primary: true, sort: (r) => r.name, cell: (r) => <strong>{r.name}</strong> },
              { key: 'c', header: 'تحصيلات مفتوحة', align: 'end', hideOnMobile: true, sort: (r) => r.collections, cell: (r) => <span className="num">{fmtNum(r.collections)}</span> },
              { key: 'd', header: 'أقدمها', hideOnMobile: true, sort: (r) => r.oldest, cell: (r) => (r.oldest ? fmtDate(r.oldest) : '—') },
              { key: 'o', header: 'الرصيد', align: 'end', sort: (r) => Number(r.outstandingUsd), cell: (r) => <Money v={r.outstandingUsd} strong /> },
            ]}
          />
          <div className="small muted" style={{ padding: '.6rem 1rem' }}>للتسوية مع المندوب: <Link href="/app/finance/settlements">المالية ← تسويات المناديب</Link></div>
        </Card>
      </div>
    </div>
  );
}
