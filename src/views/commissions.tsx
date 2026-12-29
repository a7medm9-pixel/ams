'use client';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { api, errMessage } from '@/ui/api';
import { Checkbox, Field, FormModal, Select, TextInput, Textarea, useMutation, type FieldDef } from '@/ui/forms';
import { fmtDate, fmtDateTime, fmtNum, fmtPct, monthStr, normalizeNumberInput, todayStr } from '@/ui/format';
import { useApi, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, Empty, ErrorState, KV, KpiCard, Loading, MenuButton, Money, Ref, StatusBadge, Tabs } from '@/ui/kit';
import { COMMISSION_RUN_STATUS, POLICY_STATUS } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';

// ───────────────────────────── types (shapes returned by the API) ─────────────────────────────
interface Tier { above: number; rate: number }
interface Policy {
  id: string; name: string; version: number; effectiveFrom: string; effectiveTo: string | null; calcMethod: 'whole' | 'marginal'; calcMethodLabel: string;
  eligibility: 'delivered' | 'collected' | 'accountant_approved'; eligibilityLabel: string; tiers: Tier[]; deliveryIndividualUsd: string; deliveryWholesaleMaxUsd: string; deductCnCosts: boolean;
  status: 'draft' | 'approved' | 'retired'; statusLabel: string; approvedAt: string | null; approvedByName: string | null; notes: string | null; createdAt: string;
}
interface Warn { code: string; message: string; ref?: string }
interface RunRow {
  id: string; ref: string; period_month: string; status: string; statusLabel: string; policy_was_approved: boolean; generated_at: string; approved_at: string | null; paid_at: string | null;
  note: string | null; warnings: Warn[]; policy_name: string; policy_version: number; calc_method: string; policy_status: string; generated_by_name: string | null; approved_by_name: string | null;
  total_usd: string; employees: number;
}
/** one employee line, normalised from either the live preview (camelCase) or a stored run (snake_case) */
interface Emp {
  id: string; name: string; orders: number | null; deliveries: number | null; gp: string; salesCommission: string; rate: string | null; delivery: string; adjustments: string; total: string; status: string | null; paidAt: string | null;
}
interface Totals { salesGpUsd: string; salesCommissionUsd: string; deliveryCommissionUsd: string; adjustmentsUsd: string; totalUsd: string }
interface PreviewData {
  month: string; policy: Policy; policyApproved: boolean; status: string; live: boolean; lineCount: number; totals: Totals; warnings: Warn[];
  employees: { employeeId: string; name: string; ordersCount: number; deliveriesCount: number; salesGpUsd: string; salesCommissionUsd: string; effectiveRate: string | null; deliveryCommissionUsd: string; adjustmentsUsd: string; totalUsd: string }[];
}
interface RunLine {
  id: string; employee_id: string; kind: 'sales' | 'delivery' | 'adjustment'; order_id: string | null; order_ref: string | null; shipment_id: string | null; shipment_ref: string | null;
  delivery_id: string | null; delivery_ref: string | null; base_usd: string; amount_usd: string; note: string | null; event_at: string | null;
}
interface RunDetail {
  run: RunRow;
  employees: { employee_id: string; name: string; sales_gp_usd: string; sales_commission_usd: string; effective_rate: string | null; delivery_commission_usd: string; adjustments_usd: string; total_usd: string; status: string; paid_at: string | null }[];
  lines: RunLine[];
  totals: Totals;
  actions: { regenerate: boolean; approve: boolean; pay: boolean; void: boolean };
}
interface MineRun {
  id: string; ref: string; period_month: string; status: string; statusLabel: string; sales_gp_usd: string; sales_commission_usd: string; delivery_commission_usd: string; adjustments_usd: string; total_usd: string; my_status: string;
}
interface Mine {
  month: string; runs: MineRun[]; note: string;
  estimateThisMonth: { ordersCount: number; deliveriesCount: number; salesGpUsd: string; salesCommissionUsd: string; effectiveRate: string | null; deliveryCommissionUsd: string; adjustmentsUsd: string; totalUsd: string } | null;
}

const METHOD_OPTS = [
  { value: 'whole', label: 'نسبة الشريحة على كامل الربح' },
  { value: 'marginal', label: 'شرائح تصاعدية هامشية' },
];
const METHOD_HELP: Record<string, string> = {
  whole: 'عندما يتجاوز ربح الموظف الشهري حدّ شريحة، تُطبَّق نسبة تلك الشريحة على كامل الربح.',
  marginal: 'كل جزء من الربح يُحتسب بنسبة الشريحة التي يقع فيها، فلا يتغيّر ما سبقه عند تجاوز حدّ جديد.',
};
const ELIGIBILITY_OPTS = [
  { value: 'delivered', label: 'عند التسليم' },
  { value: 'collected', label: 'عند التحصيل الكامل' },
  { value: 'accountant_approved', label: 'عند اعتماد المحاسب' },
];
const LINE_KIND: Record<string, string> = { sales: 'مبيعات', delivery: 'توصيل', adjustment: 'تسوية' };
const pctOf = (fraction: string | number | null | undefined, dp = 2) => (fraction === null || fraction === undefined ? '—' : fmtPct(Number(fraction) * 100, dp));
const monthOptions = () => Array.from({ length: 12 }, (_, i) => monthStr(-i)).map((m) => ({ value: m, label: m }));

const tiersText = (tiers: Tier[]) =>
  [...tiers]
    .sort((a, b) => a.above - b.above)
    .map((t) => `أكثر من ${fmtNum(t.above)}$ ← ${fmtPct(t.rate * 100, 2).replace(/\.00%$/, '%')}`)
    .join(' · ');

const fromPreview = (p: PreviewData): Emp[] =>
  p.employees.map((e) => ({
    id: e.employeeId, name: e.name, orders: e.ordersCount, deliveries: e.deliveriesCount, gp: e.salesGpUsd, salesCommission: e.salesCommissionUsd, rate: e.effectiveRate,
    delivery: e.deliveryCommissionUsd, adjustments: e.adjustmentsUsd, total: e.totalUsd, status: null, paidAt: null,
  }));
const fromRun = (r: RunDetail): Emp[] =>
  r.employees.map((e) => ({
    id: e.employee_id, name: e.name, orders: null, deliveries: null, gp: e.sales_gp_usd, salesCommission: e.sales_commission_usd, rate: e.effective_rate, delivery: e.delivery_commission_usd,
    adjustments: e.adjustments_usd, total: e.total_usd, status: e.status, paidAt: e.paid_at,
  }));

// ═════════════════════════════ container ═════════════════════════════
type Sub = 'runs' | 'policies' | 'mine';

export function CommissionsTab() {
  const s = useSession();
  const u = useUrlParams();
  const mgmt = s.canAny('commissions.manage', 'commissions.approve', 'commissions.view_all');
  const own = s.can('commissions.view_own');
  const subs: { key: Sub; label: string }[] = [
    ...(mgmt ? ([{ key: 'runs', label: 'كشوف الأشهر' }, { key: 'policies', label: 'سياسات العمولة' }] as { key: Sub; label: string }[]) : []),
    ...(own ? ([{ key: 'mine', label: 'عمولاتي' }] as { key: Sub; label: string }[]) : []),
  ];
  const wanted = u.get('sub') as Sub;
  const sub = subs.find((x) => x.key === wanted)?.key ?? subs[0]?.key;
  if (!sub) return <Empty title="لا تملك صلاحية عرض العمولات" icon="wallet" />;
  return (
    <div className="stack">
      {subs.length > 1 && <Tabs<Sub> label="أقسام العمولات" value={sub} onChange={(k) => u.set({ sub: k })} tabs={subs} />}
      {sub === 'runs' && <RunsPanel />}
      {sub === 'policies' && <PoliciesPanel />}
      {sub === 'mine' && <MinePanel />}
    </div>
  );
}

// ═════════════════════════════ shared statement table ═════════════════════════════
function StatementTable({ employees, totals, onPay, canPay }: { employees: Emp[]; totals: Totals | null; onPay?: (e: Emp) => void; canPay?: boolean }) {
  if (!employees.length) return <Empty title="لا توجد عمولات مؤهلة في هذه الفترة" hint="تظهر العمولة عند تحقق شرط الاستحقاق في السياسة (تسليم/تحصيل/اعتماد المحاسب)." icon="wallet" />;
  const hasStatus = employees.some((e) => e.status);
  return (
    <div className="table-wrap">
      <table className="table stackable">
        <thead>
          <tr>
            <th>الموظف</th>
            <th className="end">ربح المبيعات المؤهل (GP)</th>
            <th className="end">عمولة المبيعات</th>
            <th className="end">عمولة التوصيل</th>
            <th className="end">تسويات</th>
            <th className="end">الإجمالي</th>
            {hasStatus && <th>الحالة</th>}
          </tr>
        </thead>
        <tbody>
          {employees.map((e) => (
            <tr key={e.id}>
              <td data-label="الموظف" className="primary">
                <strong>{e.name}</strong>
                <div className="faint" style={{ fontSize: '.78rem' }}>
                  {e.orders !== null && e.orders > 0 ? `${fmtNum(e.orders)} طلب` : ''}
                  {e.deliveries !== null && e.deliveries > 0 ? `${e.orders ? ' · ' : ''}${fmtNum(e.deliveries)} توصيلة` : ''}
                </div>
              </td>
              <td data-label="ربح المبيعات" className="end"><Money v={e.gp} cur="USD" /></td>
              <td data-label="عمولة المبيعات" className="end">
                <Money v={e.salesCommission} cur="USD" />
                {e.rate && Number(e.salesCommission) !== 0 && <div className="faint" style={{ fontSize: '.72rem' }}>بنسبة فعلية {pctOf(e.rate)}</div>}
              </td>
              <td data-label="عمولة التوصيل" className="end"><Money v={e.delivery} cur="USD" /></td>
              <td data-label="تسويات" className="end"><Money v={e.adjustments} cur="USD" sign /></td>
              <td data-label="الإجمالي" className="end"><Money v={e.total} cur="USD" strong /></td>
              {hasStatus && (
                <td data-label="الحالة">
                  <div className="row-nowrap" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
                    <StatusBadge map={COMMISSION_RUN_STATUS} value={e.status} />
                    {e.paidAt && <span className="faint" style={{ fontSize: '.75rem' }}>{fmtDate(e.paidAt)}</span>}
                    {canPay && e.status === 'approved' && Number(e.total) > 0 && onPay && (
                      <button type="button" className="btn btn-sm" onClick={() => onPay(e)}>
                        تسجيل الصرف
                      </button>
                    )}
                  </div>
                </td>
              )}
            </tr>
          ))}
        </tbody>
        {totals && (
          <tfoot>
            <tr>
              <th data-label="">الإجمالي</th>
              <th className="end"><Money v={totals.salesGpUsd} cur="USD" /></th>
              <th className="end"><Money v={totals.salesCommissionUsd} cur="USD" /></th>
              <th className="end"><Money v={totals.deliveryCommissionUsd} cur="USD" /></th>
              <th className="end"><Money v={totals.adjustmentsUsd} cur="USD" sign /></th>
              <th className="end"><Money v={totals.totalUsd} cur="USD" strong /></th>
              {hasStatus && <th />}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

function Warnings({ list }: { list: Warn[] }) {
  if (!list?.length) return null;
  return (
    <div className="stack-sm">
      {list.map((w, i) => (
        <Alert key={`${w.code}-${i}`} tone={w.code === 'POLICY_NOT_APPROVED' ? 'warn' : 'info'} icon="alert">
          {w.message}
        </Alert>
      ))}
    </div>
  );
}

// ═════════════════════════════ monthly runs ═════════════════════════════
function RunsPanel() {
  const s = useSession();
  const runs = useApi<RunRow[]>('/commission-runs');
  const policies = useApi<Policy[]>('/commission-policies');
  const [month, setMonth] = useState(() => monthStr());
  const genDlg = useDisclosure<string>();
  const previewDlg = useDisclosure<string>();
  const runDlg = useDisclosure<string>();
  const canManage = s.can('commissions.manage');
  const list = runs.data ?? [];
  const approvedExists = (policies.data ?? []).some((p) => p.status === 'approved');
  const noPolicy = policies.data !== null && (policies.data?.length ?? 0) === 0;
  const refresh = () => {
    runs.reload();
    policies.reload();
  };

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        عمولة المبيعات تُحتسب على <strong>ربح الموظف الشهري</strong>: سعر البيع − سعر الشراء الذي كتبه، ولطلبات مستودع الصين تُخصم أيضاً تكاليف الشحن والجمارك والتوصيل. تُعدَّل النسبة من <Link href="/app/settings?tab=commission">الإعدادات ← نسبة العمولة</Link>. لا يُعتمد كشف نهائي قبل موافقة الإدارة على السياسة المستخدمة، وكل رقم قبل ذلك «تقديري».
      </Alert>
      {noPolicy && (
        <Alert tone="warn" icon="alert">
          لا توجد أي سياسة عمولات. أنشئ سياسة من تبويب «سياسات العمولة» (يمكن البدء بمسودة) ثم اعتمدها.
        </Alert>
      )}
      {!noPolicy && policies.data && !approvedExists && (
        <Alert tone="warn" icon="alert">
          لا توجد سياسة <strong>معتمدة</strong>: الكشوف التي تُحتسب الآن تقديرية ولا يمكن اعتمادها حتى توافق الإدارة على سياسة.
        </Alert>
      )}

      <Card title="احتساب كشف شهر">
        <div className="row" style={{ gap: '.6rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <Field label="الشهر" htmlFor="cm-month">
            <Select id="cm-month" value={month} onChange={setMonth} options={monthOptions()} />
          </Field>
          <button type="button" className="btn" onClick={() => previewDlg.open(month)} disabled={noPolicy}>
            <Icon name="eye" size={18} /> معاينة حيّة
          </button>
          {canManage && (
            <button type="button" className="btn btn-primary" onClick={() => genDlg.open(month)} disabled={noPolicy}>
              <Icon name="calendar" size={18} /> احتساب الكشف
            </button>
          )}
        </div>
        <p className="faint" style={{ fontSize: '.8rem', margin: '.6rem 0 0' }}>
          المعاينة الحيّة لا تُخزَّن. «احتساب الكشف» يحفظ لقطة قابلة للاعتماد؛ يمكن إعادة احتساب الكشف قبل اعتماده فقط.
        </p>
      </Card>

      <Card title="الكشوف المحفوظة" pad={false}>
        {runs.loading && !runs.data ? (
          <Loading />
        ) : runs.error ? (
          <ErrorState error={runs.error} onRetry={runs.reload} />
        ) : list.length === 0 ? (
          <Empty title="لا توجد كشوف عمولات بعد" hint="اختر شهراً واضغط «احتساب الكشف»." icon="wallet" />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr>
                  <th>المرجع</th>
                  <th>الشهر</th>
                  <th>السياسة</th>
                  <th>الحالة</th>
                  <th className="end">الموظفون</th>
                  <th className="end">إجمالي العمولات</th>
                  <th>احتُسب</th>
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => runDlg.open(r.id)}>
                    <td data-label="المرجع" className="primary">
                      <button type="button" className="link-btn" onClick={(e) => { e.stopPropagation(); runDlg.open(r.id); }}>
                        <Ref>{r.ref}</Ref>
                      </button>
                    </td>
                    <td data-label="الشهر"><span className="num">{r.period_month}</span></td>
                    <td data-label="السياسة">
                      {r.policy_name} <span className="faint">(إصدار {fmtNum(r.policy_version)})</span>
                      {!r.policy_was_approved && <div><Badge tone="amber">سياسة غير معتمدة</Badge></div>}
                    </td>
                    <td data-label="الحالة"><StatusBadge map={COMMISSION_RUN_STATUS} value={r.status} /></td>
                    <td data-label="الموظفون" className="end"><span className="num">{fmtNum(r.employees)}</span></td>
                    <td data-label="الإجمالي" className="end"><Money v={r.total_usd} cur="USD" strong /></td>
                    <td data-label="احتُسب" className="nowrap">
                      <span className="num">{fmtDate(r.generated_at)}</span>
                      {r.generated_by_name && <div className="faint" style={{ fontSize: '.75rem' }}>{r.generated_by_name}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {previewDlg.value && (
        <PreviewDialog
          month={previewDlg.value}
          canGenerate={canManage}
          onClose={previewDlg.close}
          onGenerate={() => {
            const m = previewDlg.value!;
            previewDlg.close();
            genDlg.open(m);
          }}
        />
      )}
      {genDlg.value && (
        <GenerateDialog
          month={genDlg.value}
          policies={(policies.data ?? []).filter((p) => p.status !== 'retired')}
          onClose={genDlg.close}
          onDone={(id) => {
            refresh();
            runDlg.open(id);
          }}
        />
      )}
      {runDlg.value && <RunDialog id={runDlg.value} onClose={runDlg.close} onChanged={refresh} />}
    </div>
  );
}

function PreviewDialog({ month, canGenerate, onClose, onGenerate }: { month: string; canGenerate: boolean; onClose: () => void; onGenerate: () => void }) {
  const d = useApi<PreviewData>('/commission-runs/preview', { month });
  const p = d.data;
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={`معاينة حيّة لعمولات ${month}`}
      footer={
        <>
          {canGenerate && (
            <button type="button" className="btn btn-primary" onClick={onGenerate}>
              احتساب الكشف
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            إغلاق
          </button>
        </>
      }
    >
      {d.loading && !p ? (
        <Loading />
      ) : d.error ? (
        <ErrorState error={d.error} onRetry={d.reload} />
      ) : p ? (
        <div className="stack">
          <Alert tone={p.policyApproved ? 'info' : 'warn'} icon={p.policyApproved ? 'info' : 'alert'}>
            {p.policyApproved ? 'معاينة محسوبة الآن من بيانات النظام ولم تُخزَّن بعد.' : 'تقديري: سياسة العمولات المستخدمة غير معتمدة من الإدارة، ولا يمكن اعتماد كشف عليها.'}
          </Alert>
          <KV
            cols={2}
            rows={[
              ['السياسة', `${p.policy.name} (إصدار ${p.policy.version}) — ${p.policy.statusLabel}`],
              ['طريقة الاحتساب', p.policy.calcMethodLabel],
              ['شرط الاستحقاق', p.policy.eligibilityLabel],
              ['الشرائح', tiersText(p.policy.tiers)],
            ]}
          />
          <Warnings list={p.warnings} />
          <StatementTable employees={fromPreview(p)} totals={p.totals} />
        </div>
      ) : null}
    </Modal>
  );
}

function GenerateDialog({ month, policies, onClose, onDone }: { month: string; policies: Policy[]; onClose: () => void; onDone: (id: string) => void }) {
  const toast = useToast();
  const fields: FieldDef[] = [
    { name: 'month', label: 'الشهر', type: 'select', required: true, options: monthOptions() },
    {
      name: 'policyId', label: 'السياسة', type: 'select', span: 2,
      options: [{ value: '', label: 'تلقائي — السياسة السارية في آخر يوم من الشهر' }, ...policies.map((p) => ({ value: p.id, label: `${p.name} — إصدار ${p.version} (${p.statusLabel})` }))],
      hint: 'يمكن اختيار مسودة للتجربة؛ يبقى الكشف «تقديرياً» ولا يُعتمد.',
    },
    { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2, maxLength: 500 },
  ];
  return (
    <FormModal
      open
      title="احتساب كشف عمولات"
      description="إن وُجد كشف غير معتمد لهذا الشهر يُعاد احتسابه. الكشف المعتمد مجمَّد ولا يُعاد احتسابه."
      fields={fields}
      initial={{ month, policyId: '', note: '' }}
      submitLabel="احتساب"
      onClose={onClose}
      onSubmit={async (v) => {
        const r = await api.post<{ id: string; ref: string; status: string; regenerated: boolean }>('/commission-runs', { month: v.month, policyId: v.policyId || null, note: v.note || null });
        toast.ok(r.regenerated ? `أُعيد احتساب الكشف ${r.ref}` : `احتُسب الكشف ${r.ref}`);
        onClose();
        onDone(r.id);
      }}
    />
  );
}

function RunDialog({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const s = useSession();
  const d = useApi<RunDetail>(`/commission-runs/${id}`);
  const m = useMutation();
  const { confirm, askReason } = useConfirm();
  const [emp, setEmp] = useState('');
  const toast = useToast();
  const r = d.data;
  const employees = useMemo(() => (r ? fromRun(r) : []), [r]);
  const lines = useMemo(() => (r ? r.lines.filter((l) => !emp || l.employee_id === emp) : []), [r, emp]);
  const nameOf = useMemo(() => new Map(employees.map((e) => [e.id, e.name])), [employees]);
  const after = () => {
    d.reload();
    onChanged();
  };
  const manage = s.can('commissions.manage');
  const post = (path: string, body: object | undefined, ok: string) => m.run(() => api.post(path, body), { ok, after });
  const MAX_LINES = 300;

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={r ? `كشف العمولات ${r.run.ref} — ${r.run.period_month}` : 'كشف العمولات'}
      footer={
        r && (
          <>
            {r.actions.approve && (
              <ActionButton
                className="btn btn-primary"
                onClick={async () => {
                  const ok = await confirm({ title: 'اعتماد كشف العمولات', message: 'بعد الاعتماد يُجمَّد الكشف وتصبح عمولات التوصيل ثابتة على توصيلاتها. التصحيح اللاحق يتم بقيود تسوية في الكشف التالي أو بإلغاء الكشف بسبب موثّق.', confirmLabel: 'اعتماد الكشف' });
                  if (ok) await post(`/commission-runs/${id}/approve`, undefined, 'اعتُمد الكشف');
                }}
              >
                اعتماد الكشف
              </ActionButton>
            )}
            {r.actions.pay && (
              <ActionButton
                className="btn btn-primary"
                onClick={async () => {
                  const ok = await confirm({ title: 'تسجيل صرف كل العمولات', message: 'يُسجَّل صرف عمولة كل موظف في هذا الكشف (إجمالي موجب).', confirmLabel: 'تسجيل الصرف' });
                  if (ok) await post(`/commission-runs/${id}/pay`, {}, 'سُجّل الصرف');
                }}
              >
                تسجيل صرف الكل
              </ActionButton>
            )}
            {manage && r.actions.regenerate && (
              <ActionButton
                className="btn"
                onClick={async () => {
                  const res = await m.run(() => api.post<{ ref: string }>('/commission-runs', { month: r.run.period_month, policyId: null }), { after });
                  if (res) toast.ok(`أُعيد احتساب الكشف ${res.ref}`);
                }}
              >
                <Icon name="refresh" size={16} /> إعادة الاحتساب
              </ActionButton>
            )}
            {r.actions.void && (
              <ActionButton
                className="btn btn-danger"
                onClick={async () => {
                  const reason = await askReason({ title: 'إلغاء كشف العمولات', message: 'يبقى الكشف ظاهراً بحالة «ملغى»، وتعود طلباته وتوصيلاته لتدخل في كشف لاحق.', confirmLabel: 'إلغاء الكشف', danger: true, label: 'سبب الإلغاء', min: 5 });
                  if (reason !== null) await post(`/commission-runs/${id}/void`, { reason }, 'أُلغي الكشف');
                }}
              >
                إلغاء الكشف
              </ActionButton>
            )}
            <button type="button" className="btn" onClick={onClose}>
              إغلاق
            </button>
          </>
        )
      }
    >
      {d.loading && !r ? (
        <Loading />
      ) : d.error ? (
        <ErrorState error={d.error} onRetry={d.reload} />
      ) : r ? (
        <div className="stack">
          {!r.run.policy_was_approved && r.run.status === 'estimate' && (
            <Alert tone="warn" icon="alert">
              كشف تقديري: السياسة وقت الاحتساب لم تكن معتمدة. إن اعتُمدت السياسة لاحقاً فأعد احتساب الكشف ليصبح قابلاً للاعتماد.
            </Alert>
          )}
          <KV
            cols={2}
            rows={[
              ['الحالة', <StatusBadge key="st" map={COMMISSION_RUN_STATUS} value={r.run.status} />],
              ['السياسة', `${r.run.policy_name} (إصدار ${r.run.policy_version})`],
              ['احتُسب', `${fmtDateTime(r.run.generated_at)}${r.run.generated_by_name ? ` — ${r.run.generated_by_name}` : ''}`],
              ['اعتُمد', r.run.approved_at ? `${fmtDateTime(r.run.approved_at)}${r.run.approved_by_name ? ` — ${r.run.approved_by_name}` : ''}` : '—'],
              ['صُرف', r.run.paid_at ? fmtDateTime(r.run.paid_at) : '—'],
              ['ملاحظة', r.run.note ?? '—'],
            ]}
          />
          <Warnings list={r.run.warnings} />
          <StatementTable
            employees={employees}
            totals={r.totals}
            canPay={r.actions.pay}
            onPay={async (e) => {
              const ok = await confirm({ title: `صرف عمولة ${e.name}`, message: 'يُسجَّل صرف عمولة هذا الموظف في الكشف.', confirmLabel: 'تسجيل الصرف' });
              if (ok) await post(`/commission-runs/${id}/pay`, { employeeIds: [e.id] }, 'سُجّل الصرف');
            }}
          />

          {r.lines.length > 0 && (
            <Card
              title={`تفاصيل بنود الكشف (${fmtNum(lines.length)})`}
              actions={
                employees.length > 1 ? (
                  <Select value={emp} onChange={setEmp} options={employees.map((e) => ({ value: e.id, label: e.name }))} placeholder="كل الموظفين" aria-label="تصفية البنود بموظف" />
                ) : undefined
              }
              pad={false}
            >
              <div className="table-wrap">
                <table className="table stackable">
                  <thead>
                    <tr>
                      <th>الموظف</th>
                      <th>النوع</th>
                      <th>الطلب / التوصيلة</th>
                      <th>الشحنة</th>
                      <th className="end">الربح</th>
                      <th className="end">العمولة من الربح</th>
                      <th>ملاحظة</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.slice(0, MAX_LINES).map((l) => (
                      <tr key={l.id}>
                        <td data-label="الموظف" className="primary">{nameOf.get(l.employee_id) ?? '—'}</td>
                        <td data-label="النوع"><Badge tone={l.kind === 'adjustment' ? 'amber' : l.kind === 'delivery' ? 'blue' : 'gray'}>{LINE_KIND[l.kind]}</Badge></td>
                        <td data-label="الطلب / التوصيلة">
                          {l.order_id ? (
                            <Link href={`/app/orders/${l.order_id}`}>
                              <Ref>{l.order_ref}</Ref>
                            </Link>
                          ) : l.delivery_ref ? (
                            <Ref>{l.delivery_ref}</Ref>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td data-label="الشحنة">
                          {l.shipment_id ? (
                            <Link href={`/app/shipments/${l.shipment_id}`}>
                              <Ref>{l.shipment_ref}</Ref>
                            </Link>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td data-label="الربح" className="end"><Money v={l.base_usd} cur="USD" /></td>
                        <td data-label="العمولة من الربح" className="end"><Money v={l.amount_usd} cur="USD" sign={l.kind === 'adjustment'} /></td>
                        <td data-label="ملاحظة"><span className="faint" style={{ fontSize: '.8rem' }}>{l.note ?? ''}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {lines.length > MAX_LINES && <p className="faint" style={{ padding: '.6rem 1rem' }}>يُعرض أول {fmtNum(MAX_LINES)} بنداً. اختر موظفاً لتضييق القائمة.</p>}
            </Card>
          )}
        </div>
      ) : null}
    </Modal>
  );
}

// ═════════════════════════════ policies ═════════════════════════════
function PoliciesPanel() {
  const s = useSession();
  const policies = useApi<Policy[]>('/commission-policies');
  const m = useMutation();
  const { confirm, askReason } = useConfirm();
  const editDlg = useDisclosure<{ policy: Policy | null; view: boolean }>();
  const canManage = s.can('commissions.manage');
  const canApprove = s.can('commissions.approve');
  const list = policies.data ?? [];

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        السياسة هي المرجع الوحيد لنسب الشرائح وطريقة الاحتساب وشرط الاستحقاق وعمولة التوصيل، وتُعدَّل من هنا دون تغيير الكود. السياسة المعتمدة لا تُعدَّل: أنشئ منها نسخة جديدة. حدود الشرائح «أكثر من»: عند 500$ بالضبط تبقى نسبة الشريحة السابقة.
      </Alert>
      <Card
        title="سياسات العمولة"
        actions={
          canManage && (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => editDlg.open({ policy: null, view: false })}>
              <Icon name="plus" size={16} /> سياسة جديدة
            </button>
          )
        }
        pad={false}
      >
        {policies.loading && !policies.data ? (
          <Loading />
        ) : policies.error ? (
          <ErrorState error={policies.error} onRetry={policies.reload} />
        ) : list.length === 0 ? (
          <Empty title="لا توجد سياسات عمولة" hint="حدّد النسبة من الإعدادات ← نسبة العمولة، أو أنشئ سياسة بشرائح من هنا." icon="wallet" />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr>
                  <th>السياسة</th>
                  <th>الحالة</th>
                  <th>السريان</th>
                  <th>الطريقة والاستحقاق</th>
                  <th>الشرائح</th>
                  <th className="end">عمولة التوصيل</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((p) => (
                  <tr key={p.id}>
                    <td data-label="السياسة" className="primary">
                      <button type="button" className="link-btn" onClick={() => editDlg.open({ policy: p, view: p.status !== 'draft' || !canManage })}>
                        <strong>{p.name}</strong>
                      </button>
                      <div className="faint" style={{ fontSize: '.78rem' }}>إصدار {fmtNum(p.version)}</div>
                    </td>
                    <td data-label="الحالة">
                      <StatusBadge map={POLICY_STATUS} value={p.status} />
                      {p.approvedAt && <div className="faint" style={{ fontSize: '.72rem' }}>{p.approvedByName} — {fmtDate(p.approvedAt)}</div>}
                    </td>
                    <td data-label="السريان" className="nowrap">
                      <span className="num">{fmtDate(p.effectiveFrom)}</span> ← {p.effectiveTo ? <span className="num">{fmtDate(p.effectiveTo)}</span> : 'مفتوح'}
                    </td>
                    <td data-label="الطريقة">
                      {p.calcMethodLabel}
                      <div className="faint" style={{ fontSize: '.78rem' }}>{p.eligibilityLabel}</div>
                    </td>
                    <td data-label="الشرائح"><span style={{ fontSize: '.82rem' }}>{tiersText(p.tiers)}</span></td>
                    <td data-label="عمولة التوصيل" className="end">
                      <Money v={p.deliveryIndividualUsd} cur="USD" />
                      <div className="faint" style={{ fontSize: '.72rem' }}>الجملة حتى <Money v={p.deliveryWholesaleMaxUsd} cur="USD" /></div>
                    </td>
                    <td data-label="" className="end">
                      <MenuButton
                        label="خيارات السياسة"
                        iconOnly
                        small
                        items={[
                          { label: 'عرض', icon: 'eye', onClick: () => editDlg.open({ policy: p, view: true }) },
                          { label: 'تعديل المسودة', icon: 'edit', hidden: !(canManage && p.status === 'draft'), onClick: () => editDlg.open({ policy: p, view: false }) },
                          {
                            label: 'نسخة جديدة للتعديل', icon: 'plus', hidden: !(canManage && p.status !== 'draft'),
                            onClick: async () => {
                              const r = await m.run(() => api.post<{ id: string; version: number }>(`/commission-policies/${p.id}/new-version`), { ok: 'أُنشئت مسودة بنسخة جديدة', after: () => policies.reload() });
                              if (r) {
                                const fresh = await api.get<Policy>(`/commission-policies/${r.id}`).catch(() => null);
                                if (fresh) editDlg.open({ policy: fresh, view: false });
                              }
                            },
                          },
                          {
                            label: 'اعتماد السياسة', icon: 'ok', hidden: !(canApprove && p.status === 'draft'),
                            onClick: async () => {
                              const ok = await confirm({
                                title: 'اعتماد سياسة العمولات',
                                message: `ستُستخدم «${p.name}» (إصدار ${p.version}) لاحتساب الكشوف النهائية ابتداءً من ${fmtDate(p.effectiveFrom)}. تنتهي السياسة المعتمدة السابقة في اليوم السابق لبدء هذه.`,
                                confirmLabel: 'اعتماد',
                              });
                              if (ok) await m.run(() => api.post(`/commission-policies/${p.id}/approve`), { ok: 'اعتُمدت السياسة', after: () => policies.reload() });
                            },
                          },
                          {
                            label: 'إيقاف السياسة…', icon: 'x', danger: true, hidden: !(canApprove && p.status !== 'retired'),
                            onClick: async () => {
                              const reason = await askReason({ title: 'إيقاف السياسة', message: 'لا تُستخدم السياسة المتقاعدة لكشوف جديدة. الكشوف المحفوظة لا تتأثر.', confirmLabel: 'إيقاف', danger: true, label: 'سبب الإيقاف', min: 5 });
                              if (reason !== null) await m.run(() => api.post(`/commission-policies/${p.id}/retire`, { reason }), { ok: 'أُوقفت السياسة', after: () => policies.reload() });
                            },
                          },
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {editDlg.value && <PolicyDialog policy={editDlg.value.policy} readOnly={editDlg.value.view} onClose={editDlg.close} onSaved={() => policies.reload()} />}
    </div>
  );
}

interface TierDraft { above: string; rate: string }
const tierToDraft = (t: Tier): TierDraft => ({ above: String(t.above), rate: String(Math.round(t.rate * 1e6) / 1e4) });
const num = (v: string) => Number(normalizeNumberInput(v));
const draftToTier = (d: TierDraft): Tier => ({ above: num(d.above), rate: Math.round(num(d.rate) * 1e4) / 1e6 });
const DEFAULT_DRAFT: TierDraft[] = [{ above: '0', rate: '20' }];

function tierError(tiers: TierDraft[]): string | null {
  if (!tiers.length) return 'أضف شريحة واحدة على الأقل';
  const parsed = tiers.map((t) => ({ above: num(t.above), rate: num(t.rate) }));
  if (parsed.some((t) => !Number.isFinite(t.above) || !Number.isFinite(t.rate) || tiers.some((x) => !x.above.trim() || !x.rate.trim()))) return 'أكمل قيم الشرائح كلها';
  if (parsed.some((t) => t.above < 0)) return 'حدّ الشريحة لا يكون سالباً';
  if (parsed.some((t) => t.rate < 0 || t.rate > 100)) return 'النسبة بين 0 و100';
  const sorted = [...parsed].sort((a, b) => a.above - b.above);
  if (sorted[0].above !== 0) return 'الشريحة الأولى يجب أن تبدأ من 0';
  for (let i = 1; i < sorted.length; i++) if (sorted[i].above === sorted[i - 1].above) return 'حدود الشرائح يجب أن تكون مختلفة';
  return null;
}

interface SimRow { gp: string; whole: { amount: string; rate: string }; marginal: { amount: string; rate: string } }

function PolicyDialog({ policy, readOnly, onClose, onSaved }: { policy: Policy | null; readOnly: boolean; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(policy?.name ?? '');
  const [from, setFrom] = useState(policy?.effectiveFrom ?? todayStr());
  const [to, setTo] = useState(policy?.effectiveTo ?? '');
  const [method, setMethod] = useState<string>(policy?.calcMethod ?? 'whole');
  const [elig, setElig] = useState<string>(policy?.eligibility ?? 'collected');
  const [tiers, setTiers] = useState<TierDraft[]>(policy ? policy.tiers.map(tierToDraft) : DEFAULT_DRAFT);
  const [dInd, setDInd] = useState(policy?.deliveryIndividualUsd ? String(Number(policy.deliveryIndividualUsd)) : '1');
  const [dWho, setDWho] = useState(policy?.deliveryWholesaleMaxUsd ? String(Number(policy.deliveryWholesaleMaxUsd)) : '6');
  const [deductCn, setDeductCn] = useState(policy?.deductCnCosts ?? true);
  const [notes, setNotes] = useState(policy?.notes ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sim, setSim] = useState<SimRow[] | null>(null);
  const [simBusy, setSimBusy] = useState(false);
  const [custom, setCustom] = useState('');
  const terr = tierError(tiers);
  const editing = !readOnly;

  const setTier = (i: number, patch: Partial<TierDraft>) => setTiers((cur) => cur.map((t, j) => (j === i ? { ...t, ...patch } : t)));

  const simulate = async (gps: number[]) => {
    if (terr) {
      setError(terr);
      return;
    }
    setSimBusy(true);
    setError(null);
    try {
      const payload = tiers.map(draftToTier);
      const rows = await Promise.all(gps.map((gp) => api.post<SimRow>('/commission-policies/simulate', { gp: String(gp), tiers: payload })));
      setSim(rows);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setSimBusy(false);
    }
  };
  const boundaryGps = () => {
    const set = new Set<number>();
    for (const t of tiers.map(draftToTier)) {
      if (t.above > 0) {
        set.add(t.above);
        set.add(Math.round((t.above + 0.01) * 100) / 100);
      }
    }
    if (!set.size) set.add(100);
    return [...set].sort((a, b) => a - b);
  };

  const save = async () => {
    setError(null);
    if (!name.trim() || name.trim().length < 2) return setError('اسم السياسة مطلوب');
    if (!from) return setError('حدّد تاريخ بدء السريان');
    if (to && to < from) return setError('تاريخ الانتهاء يجب أن يلي تاريخ البدء');
    if (terr) return setError(terr);
    setBusy(true);
    try {
      await api.post('/commission-policies', {
        ...(policy ? { id: policy.id } : {}),
        name: name.trim(), effectiveFrom: from, effectiveTo: to || null, calcMethod: method, eligibility: elig, tiers: tiers.map(draftToTier).sort((a, b) => a.above - b.above),
        deliveryIndividualUsd: normalizeNumberInput(dInd) || '0', deliveryWholesaleMaxUsd: normalizeNumberInput(dWho) || '0', deductCnCosts: deductCn, notes: notes.trim() || null,
      });
      toast.ok(policy ? 'حُفظت السياسة' : 'أُنشئت مسودة السياسة');
      onSaved();
      onClose();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      persistent={busy}
      title={readOnly ? `سياسة ${policy?.name ?? ''} — إصدار ${policy?.version ?? ''}` : policy ? 'تعديل مسودة السياسة' : 'سياسة عمولات جديدة'}
      footer={
        <>
          {editing && (
            <button type="button" className="btn btn-primary" onClick={save} disabled={busy}>
              {busy ? 'جارٍ الحفظ…' : 'حفظ كمسودة'}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {editing ? 'إلغاء' : 'إغلاق'}
          </button>
        </>
      }
    >
      <div className="stack">
        {error && <Alert tone="danger" icon="alert">{error}</Alert>}
        {readOnly && policy && policy.status !== 'draft' && (
          <Alert tone="info" icon="lock">
            هذه السياسة {policy.statusLabel} ولا تُعدَّل. لتغيير النسب أنشئ منها «نسخة جديدة» ثم اعتمدها.
          </Alert>
        )}
        <div className="grid grid-2">
          <Field label="اسم السياسة" required htmlFor="pol-name">
            <TextInput id="pol-name" value={name} onChange={setName} disabled={readOnly} maxLength={120} placeholder="مثال: سياسة المبيعات 2026" />
          </Field>
          <div className="grid grid-2">
            <Field label="تبدأ من" required htmlFor="pol-from">
              <TextInput id="pol-from" type="date" ltr value={from} onChange={setFrom} disabled={readOnly} />
            </Field>
            <Field label="تنتهي في (اختياري)" htmlFor="pol-to">
              <TextInput id="pol-to" type="date" ltr value={to} onChange={setTo} disabled={readOnly} />
            </Field>
          </div>
          <Field label="طريقة الاحتساب" required htmlFor="pol-method" hint={METHOD_HELP[method]}>
            <Select id="pol-method" value={method} onChange={setMethod} options={METHOD_OPTS} disabled={readOnly} />
          </Field>
          <Field label="شرط الاستحقاق" required htmlFor="pol-elig" hint="يُحتسب الطلب في الشهر الذي يتحقق فيه هذا الشرط.">
            <Select id="pol-elig" value={elig} onChange={setElig} options={ELIGIBILITY_OPTS} disabled={readOnly} />
          </Field>
        </div>

        <Card title="شرائح عمولة المبيعات" pad>
          <p className="faint" style={{ fontSize: '.82rem', marginTop: 0 }}>
            تُحتسب على إجمالي Gross Profit الشهري المؤهل للموظف. حدّ الشريحة «<strong>أكثر من</strong>»: لا تنطبق الشريحة إلا عند تجاوز الحدّ.
          </p>
          <div className="stack-sm">
            {tiers.map((t, i) => (
              <div key={i} className="row" style={{ gap: '.6rem', alignItems: 'flex-end', flexWrap: 'wrap' }}>
                <Field label={i === 0 ? 'أكثر من (دولار)' : undefined} htmlFor={`tier-a-${i}`}>
                  <TextInput id={`tier-a-${i}`} ltr num value={t.above} onChange={(v) => setTier(i, { above: v })} disabled={readOnly || i === 0} aria-label={`حدّ الشريحة ${i + 1}`} />
                </Field>
                <Field label={i === 0 ? 'النسبة %' : undefined} htmlFor={`tier-r-${i}`}>
                  <TextInput id={`tier-r-${i}`} ltr num value={t.rate} onChange={(v) => setTier(i, { rate: v })} disabled={readOnly} aria-label={`نسبة الشريحة ${i + 1}`} />
                </Field>
                {editing && tiers.length > 1 && i > 0 && (
                  <button type="button" className="btn btn-ghost btn-icon" aria-label={`حذف الشريحة ${i + 1}`} onClick={() => setTiers((cur) => cur.filter((_, j) => j !== i))}>
                    <Icon name="trash" size={18} />
                  </button>
                )}
              </div>
            ))}
          </div>
          {editing && (
            <div className="row" style={{ gap: '.6rem', marginTop: '.6rem' }}>
              <button type="button" className="btn btn-sm" onClick={() => setTiers((cur) => [...cur, { above: '', rate: '' }])}>
                <Icon name="plus" size={16} /> شريحة
              </button>
              <button type="button" className="link-btn" onClick={() => setTiers(DEFAULT_DRAFT)}>
                نسبة واحدة لكل الشرائح (20%)
              </button>
            </div>
          )}
          {terr && editing && <span className="err">{terr}</span>}
          <div style={{ marginTop: '.8rem' }}>
            <Checkbox checked={deductCn} onChange={setDeductCn} disabled={readOnly} label="طلبات مستودع الصين: خصم الشحن والجمارك والتوصيل قبل حساب العمولة" />
          </div>
        </Card>

        <div className="grid grid-2">
          <Field label="عمولة التوصيل الفردي (دولار)" htmlFor="pol-di" hint="مرجعياً 1$ للتسليم الفردي.">
            <TextInput id="pol-di" ltr num value={dInd} onChange={setDInd} disabled={readOnly} />
          </Field>
          <Field label="الحد الأعلى لعمولة توصيل الجملة (دولار)" htmlFor="pol-dw" hint="لا قيمة ثابتة للجملة: تُحدَّد لكل توصيلة وتُرفض إن تجاوزت هذا السقف.">
            <TextInput id="pol-dw" ltr num value={dWho} onChange={setDWho} disabled={readOnly} />
          </Field>
        </div>
        <Field label="ملاحظات" htmlFor="pol-notes">
          <Textarea id="pol-notes" value={notes} onChange={setNotes} disabled={readOnly} rows={2} maxLength={500} />
        </Field>

        <Card title="محاكاة الطريقتين" pad>
          <p className="faint" style={{ fontSize: '.82rem', marginTop: 0 }}>قارن نتيجة «كامل الربح» و«التصاعدية» على هذه الشرائح قبل اعتماد السياسة.</p>
          <div className="row" style={{ gap: '.6rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => simulate(boundaryGps())} disabled={simBusy || !!terr}>
              جدول الحدود (عند الحدّ وبعده)
            </button>
            <Field label="ربح شهري مخصّص (دولار)" htmlFor="pol-sim">
              <div className="input-group">
                <TextInput id="pol-sim" ltr num value={custom} onChange={setCustom} placeholder="مثال: 850" />
                <button type="button" className="btn" disabled={simBusy || !!terr || !custom.trim() || !(num(custom) >= 0)} onClick={() => simulate([num(custom)])}>
                  قارن
                </button>
              </div>
            </Field>
          </div>
          {sim && (
            <div className="table-wrap" style={{ marginTop: '.8rem' }}>
              <table className="table stackable">
                <thead>
                  <tr>
                    <th>ربح الموظف الشهري</th>
                    <th className="end">كامل الربح — العمولة</th>
                    <th className="end">النسبة</th>
                    <th className="end">تصاعدية — العمولة</th>
                    <th className="end">النسبة الفعلية</th>
                  </tr>
                </thead>
                <tbody>
                  {sim.map((r) => (
                    <tr key={r.gp}>
                      <td data-label="الربح" className="primary"><Money v={r.gp} cur="USD" /></td>
                      <td data-label="كامل الربح" className="end"><Money v={r.whole.amount} cur="USD" strong /></td>
                      <td data-label="النسبة" className="end">{pctOf(r.whole.rate)}</td>
                      <td data-label="تصاعدية" className="end"><Money v={r.marginal.amount} cur="USD" strong /></td>
                      <td data-label="النسبة الفعلية" className="end">{pctOf(r.marginal.rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </Modal>
  );
}

// ═════════════════════════════ my commissions ═════════════════════════════
function MinePanel() {
  const d = useApi<Mine>('/me/commissions');
  const runDlg = useDisclosure<string>();
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorState error={d.error} onRetry={d.reload} />;
  const me = d.data!;
  const est = me.estimateThisMonth;
  return (
    <div className="stack">
      <div className="grid grid-4">
        <KpiCard
          icon="wallet"
          label={`عمولتي التقديرية — ${me.month}`}
          value={est ? <Money v={est.totalUsd} cur="USD" strong /> : '—'}
          provisional
          basis={est ? `من ربح ${est.salesGpUsd}$ — الأرقام تتغيّر حتى تعتمد الإدارة الكشف` : 'لا يوجد ربح مؤهل بعد هذا الشهر حسب شرط الاستحقاق'}
        />
        {est && (
          <>
            <KpiCard icon="dollar" label="عمولة المبيعات" value={<Money v={est.salesCommissionUsd} cur="USD" />} basis={est.effectiveRate ? `${pctOf(est.effectiveRate)} من الربح ${est.salesGpUsd}$` : undefined} provisional />
            <KpiCard icon="truck" label="عمولة التوصيل" value={<Money v={est.deliveryCommissionUsd} cur="USD" />} provisional />
          </>
        )}
      </div>
      <Alert tone="info" icon="info">{me.note}</Alert>
      <Card title="كشوفي" pad={false}>
        {me.runs.length === 0 ? (
          <Empty title="لا توجد كشوف بعد" hint="تظهر هنا كشوف الأشهر المحتسبة والمعتمدة والمصروفة الخاصة بك." icon="wallet" />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr>
                  <th>الشهر</th>
                  <th>الحالة</th>
                  <th className="end">ربح المبيعات المؤهل</th>
                  <th className="end">عمولة المبيعات</th>
                  <th className="end">التوصيل</th>
                  <th className="end">تسويات</th>
                  <th className="end">الإجمالي</th>
                </tr>
              </thead>
              <tbody>
                {me.runs.map((r) => (
                  <tr key={r.id} className="clickable" onClick={() => runDlg.open(r.id)}>
                    <td data-label="الشهر" className="primary">
                      <button type="button" className="link-btn" onClick={(e) => { e.stopPropagation(); runDlg.open(r.id); }}>
                        <span className="num">{r.period_month}</span>
                      </button>
                    </td>
                    <td data-label="الحالة"><StatusBadge map={COMMISSION_RUN_STATUS} value={r.my_status === 'paid' ? 'paid' : r.status} /></td>
                    <td data-label="ربح المبيعات" className="end"><Money v={r.sales_gp_usd} cur="USD" /></td>
                    <td data-label="عمولة المبيعات" className="end"><Money v={r.sales_commission_usd} cur="USD" /></td>
                    <td data-label="التوصيل" className="end"><Money v={r.delivery_commission_usd} cur="USD" /></td>
                    <td data-label="تسويات" className="end"><Money v={r.adjustments_usd} cur="USD" sign /></td>
                    <td data-label="الإجمالي" className="end"><Money v={r.total_usd} cur="USD" strong /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {runDlg.value && <RunDialog id={runDlg.value} onClose={runDlg.close} onChanged={() => d.reload()} />}
    </div>
  );
}
