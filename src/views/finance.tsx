'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { ApiError, api, newKey } from '@/ui/api';
import { EntityPicker, type Picked } from '@/ui/entity-picker';
import { FormModal, Select, useMutation, type FieldDef } from '@/ui/forms';
import { dayToInstant, fmtDate, fmtDateTime, fmtNum, fmtQty, normalizeNumberInput } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { AttachmentField, AttachmentLink, type UploadedFile } from '@/ui/attachments';
import { ActionButton, Alert, Badge, Card, Empty, ErrorState, KpiCard, Loading, MenuButton, Money, PageHead, Ref, StatusBadge, Tabs } from '@/ui/kit';
import { EXPENSE_STATUS, OWNER_TYPE, PAYMENT_KIND, PAYMENT_METHOD, countryName, label, optionsOf, optionsOfL } from '@/ui/labels';
import { useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef, type Paged } from '@/ui/table';
import { useToast } from '@/ui/toast';
import { PaymentStatus, waitsForBox } from './box-payments';
import { CommissionsTab } from './commissions';
import { SettlementsTab } from './settlements';

type TabKey = 'payments' | 'expenses' | 'settlements' | 'commissions' | 'fx';

// ═════════════════════════════ container ═════════════════════════════
export function FinanceView({ tab }: { tab: string }) {
  const s = useSession();
  const router = useRouter();
  const defs: { key: TabKey; label: string; show: boolean }[] = [
    { key: 'payments', label: 'دفعات العملاء', show: s.can('payments.view') },
    { key: 'expenses', label: 'المصاريف', show: s.canAny('expenses.view', 'shipments.expenses') },
    { key: 'settlements', label: 'تسويات المناديب', show: s.canAny('settlements.manage', 'deliveries.view_all') },
    { key: 'commissions', label: 'العمولات', show: s.canAny('commissions.manage', 'commissions.approve', 'commissions.view_all', 'commissions.view_own') },
    { key: 'fx', label: 'أسعار الصرف', show: s.canAny('fx.manage', 'payments.view', 'expenses.view', 'reports.finance') },
  ];
  const tabs = defs.filter((d) => d.show);
  const current = tabs.find((t) => t.key === tab);
  const first = tabs[0]?.key;
  useEffect(() => {
    if (!current && first) router.replace(`/app/finance/${first}`);
  }, [current, first, router]);

  if (!tabs.length) return <Empty title="لا تملك صلاحية عرض الشاشات المالية" icon="wallet" />;
  if (!current) return <Loading />;
  const canSuppliers = s.canAny('purchases.pay_supplier', 'reports.finance');
  return (
    <>
      <PageHead
        title="المالية"
        sub="القبض والتسوية والاعتراف المالي أحداث منفصلة: لا يُنشئ التسليم قبضاً تلقائياً، ولا تُنشئ التسوية إيراداً مكرراً."
        actions={
          canSuppliers && (
            <Link className="btn" href="/app/purchases?tab=balances">
              <Icon name="bag" size={18} /> أرصدة الموردين
            </Link>
          )
        }
      />
      <Tabs<TabKey> label="أقسام المالية" value={current.key} onChange={(k) => router.push(`/app/finance/${k}`)} tabs={tabs.map((t) => ({ key: t.key, label: t.label }))} />
      <div style={{ marginTop: '1rem' }}>
        {current.key === 'payments' && <PaymentsTab />}
        {current.key === 'expenses' && <ExpensesTab />}
        {current.key === 'settlements' && <SettlementsTab />}
        {current.key === 'commissions' && <CommissionsTab />}
        {current.key === 'fx' && <FxTab />}
      </div>
    </>
  );
}

// ═════════════════════════════ customer payments ═════════════════════════════
interface PaymentRow {
  id: string; order_id: string; order_ref: string; customer_name: string; kind: string; entry_kind: 'payment' | 'reversal'; reverses_payment_id: string | null; amount: string; currency: string;
  fx_rate: string; usd_amount: string; credited_amount: string; order_currency: string; method: string; reference: string | null; status: string; paid_at: string; reversed_at: string | null;
  note: string | null; reject_reason: string | null; received_by_name: string | null; received_by: string | null; created_by_name: string | null; created_by: string | null; delivery_id: string | null;
  /** courier collections only: how much of it the courier has already handed to the accountant */
  settled_amount: string | null;
  /** the cash box whose holder has to confirm (or confirmed) receiving it */
  confirm_box_id: string | null; box_problem_note: string | null; box_holder_name: string | null; box_confirmed_by: string | null;
}

function PaymentsTab() {
  const s = useSession();
  const m = useMutation();
  const { askReason } = useConfirm();
  const [rk, setRk] = useState(0);
  const bump = () => setRk((k) => k + 1);
  const pending = useApi<Paged<PaymentRow>>('/payments', { status: 'pending', pageSize: 1 }, { refreshMs: 60000 });
  const canApprove = s.can('payments.approve');
  const canReverse = s.can('payments.reverse');
  const sod = s.cfg['finance.segregation_of_duties'] === true;

  const filters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: [{ value: 'pending', label: 'بانتظار الاعتماد' }, { value: 'approved', label: 'معتمدة' }, { value: 'rejected', label: 'مرفوضة' }] },
    { type: 'select', name: 'kind', label: 'النوع', all: 'كل الأنواع', options: optionsOf(PAYMENT_KIND) },
    { type: 'select', name: 'method', label: 'الطريقة', all: 'كل الطرق', options: optionsOf(PAYMENT_METHOD) },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];

  const columns: Col<PaymentRow>[] = [
    { key: 'paid', header: 'التاريخ', sort: 'paid', nowrap: true, cell: (p) => <span className="num">{fmtDate(p.paid_at)}</span> },
    {
      key: 'order', header: 'الطلب والعميل', primary: true,
      cell: (p) => (
        <div>
          <Link href={`/app/orders/${p.order_id}`}>
            <Ref>{p.order_ref}</Ref>
          </Link>
          <div className="faint" style={{ fontSize: '.78rem' }}>{p.customer_name}</div>
        </div>
      ),
    },
    {
      key: 'kind', header: 'النوع والطريقة',
      cell: (p) => (
        <div>
          {p.entry_kind === 'reversal' ? <Badge tone="gray">قيد عكسي</Badge> : label(PAYMENT_KIND, p.kind)}
          <div className="faint" style={{ fontSize: '.78rem' }}>
            {label(PAYMENT_METHOD, p.method)}
            {p.reference ? <> · <span className="ltr">{p.reference}</span></> : null}
          </div>
        </div>
      ),
    },
    {
      key: 'amount', header: 'المبلغ', sort: 'amount', align: 'end', nowrap: true,
      cell: (p) => (
        <div>
          <Money v={p.amount} cur={p.currency} />
          {p.currency !== 'USD' && (
            <div className="faint" style={{ fontSize: '.78rem' }}>
              ≈ <Money v={p.usd_amount} cur="USD" />
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'status', header: 'الحالة',
      cell: (p) => (
        <div>
          <PaymentStatus p={p} />
          {p.reject_reason && <div className="faint" style={{ fontSize: '.78rem' }}>{p.reject_reason}</div>}
          {p.kind === 'delivery_collection' && p.status === 'pending' && (
            <div className="faint" style={{ fontSize: '.78rem' }}>
              {Number(p.settled_amount ?? 0) <= 0 ? 'نقد بعهدة المندوب' : Number(p.settled_amount) >= Number(p.amount) - 1e-9 ? 'سُوّي بالكامل — بانتظار الاعتماد' : `سُوّي ${fmtNum(p.settled_amount, 2)} من ${fmtNum(p.amount, 2)}`}
            </div>
          )}
        </div>
      ),
    },
    { key: 'who', header: 'سجّلها', hideOnMobile: true, cell: (p) => p.received_by_name ?? p.created_by_name ?? '—' },
    {
      key: 'actions', header: '', align: 'end',
      cell: (p) => {
        const own = sod && p.created_by === s.user.id;
        const collection = p.kind === 'delivery_collection' && p.entry_kind === 'payment';
        const fullySettled = collection && Number(p.settled_amount ?? 0) >= Number(p.amount) - 1e-9;
        const approveNow = (
          <ActionButton small className="btn btn-primary" disabled={own} title={own ? 'لا يمكنك اعتماد دفعة سجّلتها بنفسك (الفصل بين الصلاحيات)' : undefined} onClick={() => m.run(() => api.post(`/payments/${p.id}/approve`), { ok: 'اعتُمدت الدفعة', after: () => { bump(); pending.reload(); } })}>
            اعتماد
          </ActionButton>
        );
        return (
          <span className="row-nowrap" onClick={(e) => e.stopPropagation()}>
            {p.status === 'pending' && canApprove && !waitsForBox(p) && (!collection || fullySettled) && approveNow}
            {p.status === 'pending' && collection && !fullySettled && s.can('settlements.manage') && (
              <Link className="btn btn-sm btn-primary" href="/app/finance/settlements">تسوية المندوب</Link>
            )}
            {p.status === 'pending' && canApprove && (
              <ActionButton
                small
                className="btn"
                onClick={async () => {
                  const reason = await askReason({ title: 'رفض الدفعة', message: collection ? 'ستُرفض دفعة قبضها المندوب ولن تُحتسب على الطلب. إن شملتها تسوية فأبطل التسوية أولاً.' : undefined, confirmLabel: 'رفض', danger: true, label: 'سبب الرفض' });
                  if (reason !== null) await m.run(() => api.post(`/payments/${p.id}/reject`, { reason }), { ok: 'رُفضت الدفعة', after: () => { bump(); pending.reload(); } });
                }}
              >
                رفض
              </ActionButton>
            )}
            {p.status === 'approved' && p.entry_kind === 'payment' && !p.reversed_at && canReverse && (
              <MenuButton
                label="خيارات الدفعة"
                iconOnly
                small
                items={[
                  {
                    label: 'عكس الدفعة…', icon: 'refresh', danger: true,
                    onClick: async () => {
                      const reason = await askReason({ title: 'عكس الدفعة', message: 'يُسجَّل قيد عكسي بنفس المبلغ ولا يُحذف الأصل.', confirmLabel: 'عكس الدفعة', danger: true, label: 'سبب العكس' });
                      if (reason !== null) await m.run(() => api.post(`/payments/${p.id}/reverse`, { reason }), { ok: 'سُجّل القيد العكسي', after: bump });
                    },
                  },
                ]}
              />
            )}
          </span>
        );
      },
    },
  ];

  return (
    <div className="stack">
      <div className="grid grid-4">
        <KpiCard
          icon="clock"
          label="بانتظار الاعتماد"
          value={pending.data ? fmtNum(pending.data.total) : '…'}
          tone={pending.data && pending.data.total > 0 ? 'bad' : undefined}
          basis="لا تُحتسب على الطلب حتى يؤكّد الصندوق استلامها، أو يعتمدها المحاسب إن وصلت للإدارة"
          href="/app/finance/payments?status=pending"
        />
      </div>
      <DataTable<PaymentRow>
        path="/payments"
        columns={columns}
        rowKey={(p) => p.id}
        filters={filters}
        search="بحث برقم الطلب أو اسم العميل أو المرجع…"
        defaultSort={{ sort: 'paid', dir: 'desc' }}
        exportDataset="payments"
        refreshKey={rk}
        emptyTitle="لا توجد دفعات مطابقة"
      />
    </div>
  );
}

// ═════════════════════════════ expenses ═════════════════════════════
interface ExpenseT {
  id: string; kind: 'expense' | 'adjustment'; adjusts_expense_id: string | null; owner_type: 'order' | 'shipment' | 'general'; owner_order_id: string | null; order_ref: string | null;
  owner_shipment_id: string | null; slice_shipment_id: string | null; shipment_ref: string | null; category: string; category_id: string; amount: string; currency: string; fx_rate: string;
  usd_amount: string; expense_date: string; paid_to: string | null; method: string | null; description: string | null; status: string; reason: string | null; created_by_name: string | null; created_by: string | null; receipt_attachment_id?: string | null; cash_box?: string | null;
}
interface Cat { id: string; key: string; name_ar: string; suggested_owner: 'order' | 'shipment' | 'general'; is_active: boolean }

function ExpensesTab() {
  const s = useSession();
  const m = useMutation();
  const { askReason } = useConfirm();
  const cats = useApi<Cat[]>('/expense-categories');
  const [rk, setRk] = useState(0);
  const bump = () => setRk((k) => k + 1);
  const newDlg = useDisclosure();
  const editDlg = useDisclosure<ExpenseT>();
  const adjDlg = useDisclosure<ExpenseT>();
  const canRecord = s.canAny('expenses.record', 'shipments.expenses');
  const canApprove = s.can('expenses.approve');
  const sod = s.cfg['finance.segregation_of_duties'] === true;

  const filters: FilterDef[] = [
    { type: 'select', name: 'ownerType', label: 'المالك', all: 'كل المالكين', options: optionsOf(OWNER_TYPE) },
    { type: 'select', name: 'categoryId', label: 'الفئة', all: 'كل الفئات', options: (cats.data ?? []).map((c) => ({ value: c.id, label: c.name_ar })) },
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: optionsOfL(EXPENSE_STATUS) },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];

  const columns: Col<ExpenseT>[] = [
    { key: 'date', header: 'التاريخ', sort: 'date', nowrap: true, cell: (e) => <span className="num">{fmtDate(e.expense_date)}</span> },
    {
      key: 'category', header: 'الفئة', primary: true,
      cell: (e) => (
        <div style={e.status === 'void' ? { opacity: 0.55, textDecoration: 'line-through' } : undefined}>
          {e.category} {e.kind === 'adjustment' && <Badge tone="violet">قيد تعديل</Badge>}
          {e.cash_box && <Badge tone="gold">من {e.cash_box}</Badge>}
          {(e.description || e.paid_to) && (
            <div className="faint" style={{ fontSize: '.78rem' }}>
              {e.description}
              {e.paid_to ? ` — إلى: ${e.paid_to}` : ''}
            </div>
          )}
          {e.reason && <div className="faint" style={{ fontSize: '.78rem' }}>السبب: {e.reason}</div>}
          {e.receipt_attachment_id && (
            <div style={{ fontSize: '.78rem' }}>
              <AttachmentLink id={e.receipt_attachment_id} label="الفاتورة" />
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'owner', header: 'يخص',
      cell: (e) => (
        <div>
          <Badge tone={e.owner_type === 'general' ? 'gray' : e.owner_type === 'shipment' ? 'violet' : 'blue'}>{label(OWNER_TYPE, e.owner_type)}</Badge>{' '}
          {e.owner_type === 'order' && e.owner_order_id && (
            <Link href={`/app/orders/${e.owner_order_id}`}>
              <Ref>{e.order_ref}</Ref>
            </Link>
          )}
          {e.owner_type === 'shipment' && e.owner_shipment_id && (
            <Link href={`/app/shipments/${e.owner_shipment_id}`}>
              <Ref>{e.shipment_ref}</Ref>
            </Link>
          )}
          {e.owner_type === 'order' && e.slice_shipment_id && (
            <div className="faint" style={{ fontSize: '.78rem' }}>
              ضمن شحنة <Ref>{e.shipment_ref}</Ref>
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'amount', header: 'المبلغ', sort: 'amount', align: 'end', nowrap: true,
      cell: (e) => (
        <div>
          <Money v={e.amount} cur={e.currency} />
          {e.currency !== 'USD' && (
            <div className="faint" style={{ fontSize: '.78rem' }}>
              ≈ <Money v={e.usd_amount} cur="USD" />
            </div>
          )}
        </div>
      ),
    },
    { key: 'status', header: 'الحالة', cell: (e) => <StatusBadge map={EXPENSE_STATUS} value={e.status} /> },
    { key: 'by', header: 'سجّله', hideOnMobile: true, cell: (e) => e.created_by_name ?? '—' },
    {
      key: 'actions', header: '', align: 'end',
      cell: (e) => {
        const own = sod && e.created_by === s.user.id;
        return (
          <span onClick={(ev) => ev.stopPropagation()}>
            <MenuButton
              label="خيارات المصروف"
              iconOnly
              small
              items={[
                {
                  label: own ? 'اعتماد (لا يمكنك اعتماد ما سجّلته)' : 'اعتماد', icon: 'ok', hidden: !(canApprove && e.status === 'pending'), disabled: own,
                  onClick: () => m.run(() => api.post(`/expenses/${e.id}/approve`), { ok: 'اعتُمد المصروف', after: bump }),
                },
                { label: 'تعديل (قيد الانتظار)', icon: 'edit', hidden: !(canRecord && e.status === 'pending' && e.kind === 'expense'), onClick: () => editDlg.open(e) },
                { label: 'قيد تعديل…', icon: 'edit', hidden: !(s.can('expenses.record') && e.status === 'approved' && e.kind === 'expense'), onClick: () => adjDlg.open(e) },
                {
                  label: 'إلغاء المصروف…', icon: 'trash', danger: true, hidden: !(canRecord && e.status !== 'void' && e.kind === 'expense'),
                  onClick: async () => {
                    const reason = await askReason({ title: 'إلغاء المصروف', message: 'يبقى السجل ظاهراً بحالة «ملغى» ولا يدخل في أي حساب.', confirmLabel: 'إلغاء المصروف', danger: true, label: 'سبب الإلغاء' });
                    if (reason !== null) await m.run(() => api.post(`/expenses/${e.id}/void`, { reason }), { ok: 'أُلغي المصروف', after: bump });
                  },
                },
              ]}
            />
          </span>
        );
      },
    },
  ];

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        لكل مصروف <strong>مالك واحد فقط</strong> (طلب أو شحنة أو عام) كي لا يُحتسب مرتين. مصاريف الشحنة المجمّعة تُسجَّل على الشحنة ولا تُوزَّع على طلباتها.
      </Alert>
      <DataTable<ExpenseT>
        path="/expenses"
        columns={columns}
        rowKey={(e) => e.id}
        filters={filters}
        search="بحث بالوصف أو المدفوع له أو رقم الطلب/الشحنة…"
        defaultSort={{ sort: 'date', dir: 'desc' }}
        exportDataset="expenses"
        refreshKey={rk}
        toolbar={
          canRecord ? (
            <button type="button" className="btn btn-primary" onClick={() => newDlg.open()}>
              <Icon name="plus" size={18} /> تسجيل مصروف
            </button>
          ) : undefined
        }
        emptyTitle="لا توجد مصاريف مطابقة"
      />
      {newDlg.isOpen && <NewExpenseDialog cats={cats.data ?? []} onClose={newDlg.close} onDone={bump} />}
      {editDlg.value && <EditExpenseDialog e={editDlg.value} cats={cats.data ?? []} onClose={editDlg.close} onDone={bump} />}
      {adjDlg.value && <AdjustExpenseDialog e={adjDlg.value} onClose={adjDlg.close} onDone={bump} />}
    </div>
  );
}

function NewExpenseDialog({ cats, onClose, onDone }: { cats: Cat[]; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const toast = useToast();
  const currencies = s.list('finance.currencies', ['USD']);
  const shipments = useApi<Paged<{ id: string; ref: string; origin_country: string; destination_country: string; status: string; financial_status: string }>>('/shipments', { pageSize: 100 });
  const [idem] = useState(() => newKey('exp'));
  // a user with only `shipments.expenses` (not `expenses.record`) may record shipment-owned expenses and nothing else
  const fullAccess = s.can('expenses.record');
  const suggestion = (id: string) => cats.find((c) => c.id === id)?.suggested_owner;
  const ownerOptions = [
    { value: 'general', label: 'عام (إيجار، رواتب، إعلانات…)' },
    { value: 'shipment', label: 'شحنة (مشترك بين طلباتها — لا يُوزَّع)' },
    { value: 'order', label: 'طلب بعينه' },
  ].filter((o) => fullAccess || o.value === 'shipment');
  const openShipments = (shipments.data?.rows ?? []).filter((x) => x.financial_status !== 'closed' && x.status !== 'cancelled');
  const fields: FieldDef[] = [
    { name: 'categoryId', label: 'الفئة', type: 'select', required: true, options: cats.filter((c) => c.is_active).map((c) => ({ value: c.id, label: c.name_ar })) },
    { name: 'amount', label: 'المبلغ', type: 'money', currencyName: 'currency', currencies, required: true },
    { name: 'expenseDate', label: 'تاريخ المصروف', type: 'date', hint: 'يُسجَّل بتاريخ اليوم عند تركه فارغاً' },
    { name: 'paidTo', label: 'المدفوع له', type: 'text', maxLength: 160 },
    { name: 'method', label: 'طريقة الدفع', type: 'select', options: optionsOf(PAYMENT_METHOD) },
    { name: 'description', label: 'الوصف', type: 'textarea', span: 2, maxLength: 1000 },
    { name: 'ownerType', label: 'يخص', type: 'select', required: true, span: 2, options: ownerOptions },
    {
      name: 'shipmentId', label: 'الشحنة', type: 'select', required: true, span: 2, when: (v) => v.ownerType === 'shipment', hint: 'الشحنات المغلقة مالياً أو الملغاة لا تظهر هنا',
      options: openShipments.map((x) => ({ value: x.id, label: `${x.ref} — ${countryName(x.origin_country)} ← ${countryName(x.destination_country)}` })),
    },
  ];
  return (
    <FormModal
      open
      title="تسجيل مصروف"
      description="اختر مالكاً واحداً للمصروف. المصروف الذي تسجّله قد يحتاج اعتماد المحاسب قبل أن يدخل في الأرباح."
      fields={fields}
      initial={{ categoryId: '', amount: '', currency: 'USD', expenseDate: '', paidTo: '', method: '', description: '', ownerType: fullAccess ? 'general' : 'shipment', shipmentId: '', orderPick: null as Picked | null, receipt: null as UploadedFile | null }}
      validate={(v) => (v.ownerType === 'order' && !v.orderPick ? 'اختر الطلب الذي يخصّه المصروف' : null)}
      onClose={onClose}
      submitLabel="تسجيل المصروف"
      onSubmit={async (v) => {
        const r = await api.post<{ id: string; status?: string }>(
          '/expenses',
          {
            categoryId: v.categoryId, ownerType: v.ownerType, orderId: v.ownerType === 'order' ? (v.orderPick as Picked).id : null, shipmentId: v.ownerType === 'shipment' ? v.shipmentId : null,
            amount: normalizeNumberInput(String(v.amount)), currency: v.currency, expenseDate: dayToInstant(v.expenseDate) ?? undefined, paidTo: v.paidTo || null, method: v.method || null, description: v.description || null, receiptAttachmentId: (v.receipt as UploadedFile | null)?.id ?? null,
          },
          { idem },
        );
        toast.ok(r.status === 'pending' ? 'سُجّل المصروف وينتظر اعتماد المحاسب' : 'سُجّل المصروف');
        onDone();
      }}
    >
      {(v, set) => (
        <div className="stack-sm" style={{ marginTop: '.8rem' }}>
          {v.categoryId && suggestion(v.categoryId) && suggestion(v.categoryId) !== v.ownerType && (
            <div className="faint" style={{ fontSize: '.8rem' }}>
              المالك المعتاد لهذه الفئة: <strong>{label(OWNER_TYPE, suggestion(v.categoryId))}</strong>
              <button type="button" className="link-btn" style={{ marginInlineStart: '.5rem' }} onClick={() => set({ ownerType: suggestion(v.categoryId) as string })}>
                استخدمه
              </button>
            </div>
          )}
          <AttachmentField label="الفاتورة أو الإيصال" kind="invoice" value={v.receipt as UploadedFile | null} onChange={(x) => set({ receipt: x })} camera optional hint="صورة أو PDF حتى 10 ميجابايت" />
          {v.ownerType === 'order' && (
            <div className="field">
              <label>الطلب <span className="req">*</span></label>
              <EntityPicker endpoint="/orders" value={v.orderPick as Picked | null} onChange={(x) => set({ orderPick: x })} map={(r) => ({ id: r.id, ref: r.ref, sub: r.customer?.fullName ?? r.customer?.full_name ?? null })} placeholder="ابحث برقم الطلب أو اسم العميل (حرفان على الأقل)" label="بحث عن طلب" />
            </div>
          )}
        </div>
      )}
    </FormModal>
  );
}

function EditExpenseDialog({ e, cats, onClose, onDone }: { e: ExpenseT; cats: Cat[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  return (
    <FormModal
      open
      title="تعديل مصروف قيد الانتظار"
      description={`العملة (${e.currency}) والمالك لا يتغيّران. المصروف المعتمد يُصحَّح بقيد تعديل بدل تغيير الأصل.`}
      fields={[
        { name: 'categoryId', label: 'الفئة', type: 'select', required: true, options: cats.map((c) => ({ value: c.id, label: c.name_ar })) },
        { name: 'amount', label: `المبلغ (${e.currency})`, type: 'number', required: true },
        { name: 'paidTo', label: 'المدفوع له', type: 'text', maxLength: 160 },
        { name: 'description', label: 'الوصف', type: 'textarea', span: 2, maxLength: 1000 },
      ]}
      initial={{ categoryId: e.category_id, amount: String(Number(e.amount)), paidTo: e.paid_to ?? '', description: e.description ?? '' }}
      onClose={onClose}
      onSubmit={async (v) => {
        await api.patch(`/expenses/${e.id}`, { categoryId: v.categoryId, amount: normalizeNumberInput(String(v.amount)), paidTo: v.paidTo || null, description: v.description || null });
        toast.ok('حُدّث المصروف');
        onDone();
      }}
    />
  );
}

function AdjustExpenseDialog({ e, onClose, onDone }: { e: ExpenseT; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [idem] = useState(() => newKey('adj'));
  return (
    <FormModal
      open
      title="قيد تعديل على مصروف معتمد"
      description={`المصروف الأصلي ${fmtNum(e.amount, 2)} ${e.currency} لا يُعدَّل؛ يُضاف قيد موجب (زيادة) أو سالب (تخفيض) بنفس العملة.`}
      fields={[
        { name: 'amount', label: `مبلغ التعديل (${e.currency}) — سالب للتخفيض`, type: 'number', required: true },
        { name: 'reason', label: 'السبب', type: 'textarea', required: true, span: 2 },
      ]}
      initial={{ amount: '', reason: '' }}
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(`/expenses/${e.id}/adjust`, { amount: normalizeNumberInput(String(v.amount)), reason: v.reason }, { idem });
        toast.ok('سُجّل قيد التعديل');
        onDone();
      }}
    />
  );
}

// ═════════════════════════════ exchange rates ═════════════════════════════
interface FxRow { id: string; currency: string; rate: string; effective_at: string; source: string | null; note: string | null; created_by_name: string | null }

function FxTab() {
  const s = useSession();
  const { confirm } = useConfirm();
  const toast = useToast();
  const currencies = s.list('finance.currencies', ['USD']).filter((c) => c !== 'USD');
  const [cur, setCur] = useState('');
  const current = useApi<Record<string, string>>('/fx-rates/current');
  const history = useApi<FxRow[]>('/fx-rates', { currency: cur || undefined });
  const all = useApi<FxRow[]>('/fx-rates');
  const addDlg = useDisclosure<string>();
  const canManage = s.can('fx.manage');
  const latest = useMemo(() => {
    const m = new Map<string, FxRow>();
    for (const r of all.data ?? []) if (!m.has(r.currency)) m.set(r.currency, r);
    return m;
  }, [all.data]);
  const reloadAll = () => {
    current.reload();
    history.reload();
    all.reload();
  };

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        الأسعار بوحدة <strong>العملة لكل 1 دولار أمريكي</strong>. كل طلب ودفعة ومصروف يثبّت السعر السارية لحظة تسجيله، فلا يغيّر سعر جديد أي رقم سابق.
      </Alert>
      {current.loading && !current.data ? (
        <Loading />
      ) : current.error ? (
        <ErrorState error={current.error} onRetry={current.reload} />
      ) : (
        <div className="grid grid-4">
          {currencies.map((c) => {
            const rate = current.data?.[c];
            const l = latest.get(c);
            return (
              <div key={c} className="kpi" style={{ cursor: 'pointer', outline: cur === c ? '2px solid var(--gold)' : undefined }} onClick={() => setCur(cur === c ? '' : c)} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setCur(cur === c ? '' : c)}>
                <div className="k-label">1 دولار = ({c})</div>
                <div className="k-value">{rate ? fmtQty(rate, 6) : '—'}</div>
                <div className="k-basis">{l ? `منذ ${fmtDate(l.effective_at)}${l.source ? ` — ${l.source}` : ''}` : 'لا يوجد سعر مسجّل'}</div>
                {canManage && (
                  <button type="button" className="link-btn" style={{ marginTop: '.4rem' }} onClick={(e) => { e.stopPropagation(); addDlg.open(c); }}>
                    تحديث السعر
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <Card
        title={cur ? `سجل أسعار ${cur}` : 'سجل أسعار الصرف'}
        actions={
          <>
            <Select value={cur} onChange={setCur} options={currencies.map((c) => ({ value: c, label: c }))} placeholder="كل العملات" aria-label="تصفية السجل بعملة" />
            {canManage && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => addDlg.open(cur || currencies[0] || '')}>
                <Icon name="plus" size={16} /> سعر جديد
              </button>
            )}
          </>
        }
        pad={false}
      >
        {history.loading && !history.data ? (
          <Loading />
        ) : history.error ? (
          <ErrorState error={history.error} onRetry={history.reload} />
        ) : (history.data?.length ?? 0) === 0 ? (
          <Empty title="لا توجد أسعار مسجّلة" icon="dollar" />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr>
                  <th>العملة</th>
                  <th className="end">السعر لكل 1 دولار</th>
                  <th>تاريخ السريان</th>
                  <th>المصدر</th>
                  <th>سجّله</th>
                  <th>ملاحظة</th>
                </tr>
              </thead>
              <tbody>
                {history.data!.map((r) => (
                  <tr key={r.id}>
                    <td data-label="العملة" className="primary"><strong>{r.currency}</strong></td>
                    <td data-label="السعر" className="end num">{fmtQty(r.rate, 8)}</td>
                    <td data-label="السريان" className="nowrap">{fmtDateTime(r.effective_at)}</td>
                    <td data-label="المصدر">{r.source ?? '—'}</td>
                    <td data-label="سجّله">{r.created_by_name ?? '—'}</td>
                    <td data-label="ملاحظة">{r.note ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {addDlg.isOpen && (
        <FormModal
          open
          title="سعر صرف جديد"
          description="يُضاف السعر إلى السجل ولا يعدّل أي سعر سابق، ولا يغيّر الأرقام المثبَّتة في الطلبات والدفعات القائمة."
          fields={[
            { name: 'currency', label: 'العملة', type: 'select', required: true, options: currencies.map((c) => ({ value: c, label: c })) },
            { name: 'rate', label: 'عدد وحدات العملة لكل 1 دولار', type: 'number', required: true, ltr: true },
            { name: 'source', label: 'المصدر', type: 'text', maxLength: 80, placeholder: 'مثال: مكتب الصرافة / السوق' },
            { name: 'note', label: 'ملاحظة', type: 'text', maxLength: 300 },
          ]}
          initial={{ currency: addDlg.value ?? currencies[0] ?? '', rate: '', source: '', note: '' }}
          onClose={addDlg.close}
          onSubmit={async (v) => {
            const body = { currency: v.currency, rate: normalizeNumberInput(String(v.rate)), source: v.source || undefined, note: v.note || undefined };
            try {
              await api.post('/fx-rates', body);
            } catch (err) {
              if (err instanceof ApiError && err.code === 'LARGE_FX_CHANGE') {
                const ok = await confirm({ title: 'تغيّر كبير في سعر الصرف', message: err.message, confirmLabel: 'تأكيد وحفظ' });
                if (!ok) throw err;
                await api.post('/fx-rates', { ...body, confirmLargeChange: true });
              } else throw err;
            }
            toast.ok('أُضيف سعر الصرف');
            reloadAll();
          }}
        />
      )}
    </div>
  );
}
