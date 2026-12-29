'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { api, errMessage, newKey } from '@/ui/api';
import { FormModal, NumberInput, Select, TextInput, useMutation, type FieldDef } from '@/ui/forms';
import { dayToInstant, fmtDate, fmtDateTime, fmtNum, fmtPct, instantToDay, normalizeNumberInput } from '@/ui/format';
import { useApi, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, Empty, ErrorState, KV, Loading, MenuButton, Money, PageHead, Ref, RefList, StatusBadge } from '@/ui/kit';
import { COST_METHOD, COUNTRY, CUSTOMS, EXPENSE_STATUS, ORDER_STATUS, OWNER_TYPE, PACKAGE_STATUS, PAYMENT_METHOD, SHIPMENT_FIN, SHIPMENT_STATUS, SHIPPING_METHOD, SHIPPING_METHOD_LONG, flag, label, optionsOf } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useWarehouseOptions } from '@/ui/refs';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';
import { useToast } from '@/ui/toast';
import { PackageDialog } from './packages';

interface ShipmentRow {
  id: string; ref: string; status: string; financial_status: string; shipping_method: string; cost_method: string; origin_country: string; destination_country: string;
  carrier: string | null; requires_customs: boolean; customs_status: string; departed_at: string | null; eta_expected: string | null; arrived_at: string | null; received_at: string | null;
  weight_kg: string | null; version: number; packages: number; pending_packages: number; orders: number;
}

const COST_HELP: Record<string, string> = {
  grouped: 'مجمّعة: تكاليف الشحنة مشتركة بين طلباتها، تُحسب مرة واحدة على مستوى الشحنة ولا تُوزَّع على الطلب الواحد.',
  individual: 'مستقلة: شحنة لطلب واحد، وكل تكاليفها تخص ذلك الطلب وحده.',
  mixed: 'مختلطة: طرود بتكاليف مشتركة وأخرى لطلبات بعينها (للحالات الخاصة).',
};
const BULK: { key: string; label: string; icon: any }[] = [
  { key: 'confirm', label: 'تأكيد', icon: 'ok' },
  { key: 'depart', label: 'مغادرة', icon: 'plane' },
  { key: 'arrive', label: 'وصول إلى الوجهة', icon: 'pin' },
  { key: 'customs_pending', label: 'الجمارك: قيد التخليص', icon: 'clock' },
  { key: 'customs_cleared', label: 'الجمارك: تم التخليص', icon: 'check' },
  { key: 'receive', label: 'استلام كامل في مستودع الوجهة', icon: 'warehouse' },
  { key: 'request_closure', label: 'طلب الإغلاق المالي', icon: 'lock' },
];

// ───────────────────────────── list ─────────────────────────────
export function ShipmentsListView() {
  const s = useSession();
  const u = useUrlParams();
  const toast = useToast();
  const { confirm } = useConfirm();
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [refreshKey, setRefreshKey] = useState(0);
  const createDlg = useDisclosure<string[]>();
  const canManage = s.can('shipments.manage');
  const createFrom = u.get('createFrom');

  // /app/shipments?createFrom=<package ids> (from the packages screen) opens the create dialog with those packages
  useEffect(() => {
    if (createFrom && canManage) {
      createDlg.open(createFrom.split(',').filter(Boolean));
      u.set({ createFrom: '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createFrom]);

  const filters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: Object.entries(SHIPMENT_STATUS).map(([value, v]) => ({ value, label: v.label })) },
    { type: 'select', name: 'financialStatus', label: 'المالية', all: 'كل الحالات المالية', options: Object.entries(SHIPMENT_FIN).map(([value, v]) => ({ value, label: v.label })) },
    { type: 'select', name: 'origin', label: 'المنشأ', all: 'كل البلدان', options: s.list('orders.purchase_countries', ['AE', 'CN']).map((c) => ({ value: c, label: `${flag(c)} ${COUNTRY[c] ?? c}` })) },
    { type: 'select', name: 'method', label: 'الشحن', all: 'كل الطرق', options: optionsOf(SHIPPING_METHOD) },
    { type: 'select', name: 'costMethod', label: 'طريقة التكلفة', all: 'كل الطرق', options: Object.entries(COST_METHOD).map(([value, v]) => ({ value, label: v.label })) },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];
  const columns: Col<ShipmentRow>[] = [
    {
      key: 'ref', header: 'الشحنة', sort: 'ref', primary: true, nowrap: true,
      cell: (r) => (
        <div>
          <span className="row-nowrap">
            <Ref>{r.ref}</Ref>
            <span title={SHIPPING_METHOD_LONG[r.shipping_method]}><Icon name={r.shipping_method === 'fast' ? 'plane' : 'truck'} size={15} /></span>
          </span>
          {r.carrier && <div className="muted tiny">{r.carrier}</div>}
        </div>
      ),
    },
    { key: 'status', header: 'الحالة', cell: (r) => <StatusBadge map={SHIPMENT_STATUS} value={r.status} /> },
    { key: 'fin', header: 'المالية', hideOnMobile: true, cell: (r) => <StatusBadge map={SHIPMENT_FIN} value={r.financial_status} /> },
    { key: 'cost', header: 'التكلفة', hideOnMobile: true, cell: (r) => <StatusBadge map={COST_METHOD} value={r.cost_method} /> },
    { key: 'route', header: 'المسار', nowrap: true, cell: (r) => <span>{flag(r.origin_country)} {COUNTRY[r.origin_country] ?? r.origin_country} ← {flag(r.destination_country)} {COUNTRY[r.destination_country] ?? r.destination_country}</span> },
    {
      key: 'pk', header: 'الطرود', align: 'end', nowrap: true,
      cell: (r) => {
        // a departed shipment has every package "pending" by definition; only flag what is still unreceived after arrival
        const arrived = r.status === 'arrived' || r.status === 'received';
        return (
          <span className="num">
            {fmtNum(r.packages)}
            {arrived && r.pending_packages > 0 && <> <Badge tone="amber">{fmtNum(r.pending_packages)} لم تُستلم</Badge></>}
          </span>
        );
      },
    },
    { key: 'orders', header: 'الطلبات', align: 'end', hideOnMobile: true, cell: (r) => <span className="num">{fmtNum(r.orders)}</span> },
    { key: 'eta', header: 'الوصول المتوقع', sort: 'eta', nowrap: true, cell: (r) => <span className="num">{fmtDate(r.eta_expected)}</span> },
  ];
  const ids = [...sel];

  async function bulk(action: string, title: string) {
    if (!(await confirm({ title: `${title} — ${fmtNum(ids.length)} شحنة`, message: 'يُطبَّق الإجراء على كل شحنة على حدة؛ ما لا ينطبق عليه يُعرض سبب تعذّره.', confirmLabel: title }))) return;
    try {
      const r = await api.post<{ okCount: number; failCount: number; results: { ok: boolean; message?: string }[] }>('/shipments/bulk', { ids, action });
      if (r.failCount) toast.err(`نجح ${fmtNum(r.okCount)} وتعذّر ${fmtNum(r.failCount)}: ${r.results.find((x) => !x.ok)?.message ?? ''}`);
      else toast.ok(`تم تنفيذ الإجراء على ${fmtNum(r.okCount)} شحنة`);
      setSel(new Set());
      setRefreshKey((k) => k + 1);
    } catch (e) {
      toast.err(errMessage(e));
    }
  }

  return (
    <>
      <PageHead
        title="الشحنات"
        sub="شحنات الإمارات مجمّعة التكلفة، وطلبات الصين مستقلة التكلفة. كل مصروف له مالك واحد فقط فلا يُحسب مرتين."
        actions={canManage && <button type="button" className="btn btn-primary" onClick={() => createDlg.open([])}><Icon name="plus" size={16} /> شحنة جديدة</button>}
      />
      <DataTable<ShipmentRow>
        path="/shipments"
        columns={columns}
        rowKey={(r) => r.id}
        rowHref={(r) => `/app/shipments/${r.id}`}
        filters={filters}
        fixedQuery={{ scope: u.get('scope') === 'open' ? 'open' : undefined }}
        defaultSort={{ sort: 'eta', dir: 'desc' }}
        search="ابحث برقم الشحنة أو الناقل أو اسم عميل فيها"
        exportDataset="shipments"
        selection={canManage ? { selected: sel, onChange: setSel } : undefined}
        refreshKey={refreshKey}
        toolbar={
          sel.size > 0 && (
            <MenuButton
              label={`إجراء على ${fmtNum(sel.size)} شحنة`}
              icon="layers"
              small
              items={[...BULK.map((b) => ({ label: b.label, icon: b.icon, onClick: () => bulk(b.key, b.label) })), { divider: true, label: '' }, { label: 'إلغاء التحديد', icon: 'x' as const, onClick: () => setSel(new Set()) }]}
            />
          )
        }
        emptyTitle="لا توجد شحنات"
        emptyHint={canManage ? 'أنشئ شحنة وأضف إليها الطرود الجاهزة.' : undefined}
      />
      {createDlg.value && <CreateShipmentDialog packageIds={createDlg.value} onClose={createDlg.close} />}
    </>
  );
}

function CreateShipmentDialog({ packageIds, onClose }: { packageIds: string[]; onClose: () => void }) {
  const s = useSession();
  const router = useRouter();
  const wh = useWarehouseOptions(true);
  const countries = s.list('orders.purchase_countries', ['AE', 'CN']);
  const defaultOrigin = countries[0] ?? 'AE';
  return (
    <FormModal
      open
      size="wide"
      title="شحنة جديدة"
      description={packageIds.length ? `ستُضاف ${fmtNum(packageIds.length)} طرد إلى الشحنة.` : 'تُنشأ الشحنة فارغة ثم تُضاف إليها الطرود من صفحتها.'}
      onClose={onClose}
      initial={{ originCountry: defaultOrigin, shippingMethod: 'fast', costMethod: defaultOrigin === 'CN' ? 'individual' : 'grouped', carrier: '', etaExpected: '', requiresCustoms: true, originWarehouseId: '', destinationWarehouseId: '', notes: '' }}
      fields={[
        { name: 'originCountry', label: 'بلد المنشأ', type: 'select', required: true, options: countries.map((c) => ({ value: c, label: `${flag(c)} ${COUNTRY[c] ?? c}` })) },
        { name: 'shippingMethod', label: 'طريقة الشحن', type: 'select', required: true, options: optionsOf(SHIPPING_METHOD_LONG) },
        { name: 'costMethod', label: 'طريقة احتساب التكلفة', type: 'select', required: true, options: Object.entries(COST_METHOD).map(([value, v]) => ({ value, label: v.label })), span: 2 },
        { name: 'carrier', label: 'الناقل / شركة الشحن', type: 'text' },
        { name: 'etaExpected', label: 'الوصول المتوقع', type: 'date' },
        { name: 'originWarehouseId', label: 'مستودع المنشأ', type: 'select', options: wh.options.filter((o) => o.value) },
        { name: 'destinationWarehouseId', label: 'مستودع الوجهة', type: 'select', options: wh.options.filter((o) => o.value) },
        { name: 'requiresCustoms', label: 'تتطلب تخليصاً جمركياً', type: 'checkbox', span: 2 },
        { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
      ]}
      onSubmit={async (v) => {
        const r = await api.post<{ id: string }>('/shipments', {
          originCountry: v.originCountry, shippingMethod: v.shippingMethod, costMethod: v.costMethod, carrier: v.carrier || null, etaExpected: dayToInstant(v.etaExpected),
          originWarehouseId: v.originWarehouseId || null, destinationWarehouseId: v.destinationWarehouseId || null, requiresCustoms: !!v.requiresCustoms, notes: v.notes || null,
          packageIds: packageIds.length ? packageIds : undefined,
        });
        router.push(`/app/shipments/${r.id}`);
      }}
    >
      {(v) => (
        <Alert tone="info">
          {COST_HELP[String(v.costMethod)]}
        </Alert>
      )}
    </FormModal>
  );
}

// ───────────────────────────── detail ─────────────────────────────
export function ShipmentDetailView({ id }: { id: string }) {
  const s = useSession();
  const m = useMutation();
  const toast = useToast();
  const { askReason } = useConfirm();
  const { data, error, loading, reload } = useApi<any>(`/shipments/${id}`);
  const pkgDlg = useDisclosure<string>();
  const departDlg = useDisclosure();
  const receiveDlg = useDisclosure();
  const editDlg = useDisclosure();
  const addPkgDlg = useDisclosure();
  const expenseDlg = useDisclosure<any>();
  const closeDlg = useDisclosure();
  const snapshotDlg = useDisclosure<string>();

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return null;
  const { shipment: sh, packages, orders, closures, finance: fin, expenses, actions: act } = data;
  const act1 = (fn: () => Promise<unknown>, ok: string) => () => m.run(fn, { ok, after: reload });
  const activeClosure = (closures as any[]).find((c) => !c.reopened_at);
  const grouped = sh.cost_method === 'grouped';
  // the close button is the main action only once nothing blocks it; the checklist beside it says what is missing
  const canCloseNow = !!fin && (fin.checklist as { blocking: boolean; ok: boolean }[]).every((c) => !c.blocking || c.ok);

  return (
    <>
      <PageHead
        crumbs={[{ href: '/app/shipments', label: 'الشحنات' }, { label: sh.ref }]}
        title={<Ref>{sh.ref}</Ref>}
        sub={
          <div className="stack-sm">
            <div className="row" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
              <StatusBadge map={SHIPMENT_STATUS} value={sh.status} />
              <StatusBadge map={SHIPMENT_FIN} value={sh.financial_status} />
              <StatusBadge map={COST_METHOD} value={sh.cost_method} />
            </div>
            <div>{`${flag(sh.origin_country)} ${COUNTRY[sh.origin_country] ?? sh.origin_country} ← ${flag(sh.destination_country)} ${COUNTRY[sh.destination_country] ?? sh.destination_country} · ${label(SHIPPING_METHOD_LONG, sh.shipping_method)}${sh.carrier ? ` · ${sh.carrier}` : ''}`}</div>
          </div>
        }
        actions={
          <>
            {act.confirm && <button type="button" className="btn btn-primary" onClick={act1(() => api.post(`/shipments/${id}/confirm`, { expectedVersion: sh.version }), 'تم تأكيد الشحنة')}><Icon name="ok" size={16} /> تأكيد الشحنة</button>}
            {act.depart && <button type="button" className="btn btn-primary" onClick={() => departDlg.open()}><Icon name="plane" size={16} /> مغادرة</button>}
            {act.arrive && <button type="button" className="btn" onClick={act1(() => api.post(`/shipments/${id}/arrive`, {}), 'سُجّل وصول الشحنة')}><Icon name="pin" size={16} /> وصلت إلى الوجهة</button>}
            {act.receive && <button type="button" className="btn btn-primary" onClick={() => receiveDlg.open()}><Icon name="warehouse" size={16} /> استلام في المستودع</button>}
            {act.requestClosure && <button type="button" className="btn" onClick={act1(() => api.post(`/shipments/${id}/request-closure`, {}), 'أُرسل طلب الإغلاق المالي للإدارة')}><Icon name="lock" size={16} /> طلب الإغلاق المالي</button>}
            {act.close && ['arrived', 'received'].includes(sh.status) && (
              <button type="button" className={canCloseNow ? 'btn btn-primary' : 'btn'} onClick={() => closeDlg.open()}><Icon name="lock" size={16} /> الإغلاق المالي</button>
            )}
            <MenuButton
              label="المزيد"
              items={[
                { label: 'تعديل بيانات الشحنة', icon: 'edit', hidden: !act.edit, onClick: () => editDlg.open() },
                { label: 'الجمارك: قيد التخليص', icon: 'clock', hidden: !act.customs || sh.customs_status === 'pending', onClick: act1(() => api.post(`/shipments/${id}/customs`, { to: 'pending' }), 'الجمارك: قيد التخليص') },
                { label: 'الجمارك: تم التخليص', icon: 'check', hidden: !act.customs || sh.customs_status === 'cleared', onClick: act1(() => api.post(`/shipments/${id}/customs`, { to: 'cleared' }), 'تم التخليص الجمركي') },
                { label: 'إضافة مصروف', icon: 'dollar', hidden: !act.addExpense, onClick: () => expenseDlg.open({}) },
                { label: 'سحب طلب الإغلاق', icon: 'x', hidden: !(s.canAny('shipments.manage', 'shipments.close') && sh.financial_status === 'pending_settlement'), onClick: act1(() => api.post(`/shipments/${id}/request-closure`, { undo: true }), 'سُحب طلب الإغلاق') },
                {
                  label: 'إعادة فتح الشحنة ماليًا…', icon: 'refresh', danger: true, hidden: !act.reopen,
                  onClick: async () => {
                    const reason = await askReason({ title: 'إعادة فتح شحنة مغلقة', message: 'تُفتح السجلات المالية للتعديل وتبقى اللقطة القديمة محفوظة. يُسجَّل السبب في سجل العمليات.', confirmLabel: 'إعادة الفتح', danger: true });
                    if (reason !== null) await m.run(() => api.post(`/shipments/${id}/reopen`, { reason }), { ok: 'أُعيد فتح الشحنة', after: reload });
                  },
                },
                {
                  label: 'إلغاء الشحنة…', icon: 'trash', danger: true, hidden: !act.cancel,
                  onClick: async () => {
                    const reason = await askReason({ title: 'إلغاء الشحنة', message: 'قبل المغادرة فقط. تعود الطرود حرّة لتُضاف إلى شحنة أخرى.', confirmLabel: 'إلغاء الشحنة', danger: true });
                    if (reason !== null) await m.run(() => api.post(`/shipments/${id}/cancel`, { reason }), { ok: 'أُلغيت الشحنة', after: reload });
                  },
                },
              ]}
            />
          </>
        }
      />
      <Alert tone="info">{COST_HELP[sh.cost_method]}</Alert>
      <div className="grid-2-1" style={{ alignItems: 'start', marginTop: '1rem' }}>
        <div className="stack">
          <Card
            title={`الطرود (${fmtNum(packages.filter((p: any) => p.active).length)} فعّال من ${fmtNum(packages.length)})`}
            actions={act.managePackages && <button type="button" className="btn btn-sm" onClick={() => addPkgDlg.open()}><Icon name="plus" size={14} /> إضافة طرود</button>}
            pad={false}
          >
            {packages.length === 0 ? (
              <Empty title="لا توجد طرود في هذه الشحنة" hint={act.managePackages ? 'أضف طروداً جاهزة من مستودع المنشأ.' : undefined} icon="box" />
            ) : (
              <div className="table-wrap">
                <table className="table stackable">
                  <thead><tr><th>الطرد</th><th>الحالة</th><th className="end">القطع</th><th className="end">الوزن</th><th>الاستلام</th><th /></tr></thead>
                  <tbody>
                    {packages.map((p: any) => (
                      <tr key={p.link_id} style={p.active ? undefined : { opacity: 0.7 }}>
                        <td data-label="الطرد">
                          <button type="button" className="link-btn" onClick={() => pkgDlg.open(p.id)}><Ref>{p.code}</Ref></button> {p.is_damaged && <Badge tone="red">تالف</Badge>}
                          {p.order_refs && <div className="muted tiny"><RefList value={p.order_refs} /></div>}
                        </td>
                        <td data-label="الحالة"><StatusBadge map={PACKAGE_STATUS} value={p.status} /></td>
                        <td data-label="القطع" className="end num">{fmtNum(p.units)}{p.missing_units > 0 && <Badge tone="amber">ناقص {fmtNum(p.missing_units)}</Badge>}</td>
                        <td data-label="الوزن" className="end num">{p.weight_kg ? `${fmtNum(p.weight_kg, 2)} كغ` : '—'}</td>
                        <td data-label="الاستلام">{p.receipt_status === 'received' ? <Badge tone="green">مستلم</Badge> : p.receipt_status === 'partial' ? <Badge tone="amber">جزئي</Badge> : p.receipt_status === 'missing' ? <Badge tone="red">مفقود</Badge> : p.active ? <Badge tone="gray">بانتظار الاستلام</Badge> : <Badge tone="gray">{p.end_reason ?? 'أُزيل'}</Badge>}</td>
                        <td className="end">
                          {act.managePackages && p.active && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={async () => {
                                const reason = await askReason({ title: `إزالة ${p.code} من الشحنة`, confirmLabel: 'إزالة' });
                                if (reason !== null) await m.run(() => api.post(`/shipments/${id}/packages/remove`, { packageIds: [p.id], reason }), { ok: 'أُزيل الطرد من الشحنة', after: reload });
                              }}
                            >
                              إزالة
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <Card title={`الطلبات داخل الشحنة (${fmtNum(orders.length)})`} pad={false}>
            {orders.length === 0 ? (
              <Empty title="لا طلبات بعد" icon="orders" />
            ) : (
              <div className="table-wrap">
                <table className="table stackable">
                  <thead><tr><th>الطلب</th><th>العميل</th><th>الحالة</th><th className="end">القطع</th></tr></thead>
                  <tbody>
                    {orders.map((o: any) => (
                      <tr key={o.id}>
                        <td data-label="الطلب"><Link href={`/app/orders/${o.id}`}><Ref>{o.ref}</Ref></Link></td>
                        <td data-label="العميل">{o.customer_name}</td>
                        <td data-label="الحالة"><StatusBadge map={ORDER_STATUS} value={o.derived_status} /></td>
                        <td data-label="القطع" className="end num">{fmtNum(o.units)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          {expenses && (
            <Card
              title={`مصاريف الشحنة (${fmtNum(expenses.length)})`}
              actions={act.addExpense && <button type="button" className="btn btn-sm" onClick={() => expenseDlg.open({})}><Icon name="plus" size={14} /> إضافة مصروف</button>}
              pad={false}
            >
              {expenses.length === 0 ? (
                <Empty title="لا مصاريف مسجّلة" hint="سجّل شحن/جمارك/نقل هذه الشحنة لتظهر في تكلفتها." icon="dollar" />
              ) : (
                <div className="table-wrap">
                  <table className="table stackable">
                    <thead><tr><th>الفئة</th><th>المالك</th><th className="end">المبلغ</th><th className="end">بالدولار</th><th>الحالة</th><th>التاريخ</th><th /></tr></thead>
                    <tbody>
                      {expenses.map((e: any) => (
                        <ExpenseRow key={e.id} e={e} onChanged={reload} canApprove={s.can('expenses.approve')} canAdjust={s.can('expenses.record') && sh.financial_status !== 'closed'} canVoid={s.canAny('expenses.record', 'expenses.approve', 'shipments.expenses') && sh.financial_status !== 'closed'} />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
        </div>
        <div className="stack">
          <Card title="بيانات الشحنة">
            <KV
              cols={1}
              rows={[
                ['الطريقة', label(SHIPPING_METHOD_LONG, sh.shipping_method)],
                ['من مستودع', sh.origin_warehouse_name ?? '—'],
                ['إلى مستودع', sh.destination_warehouse_name ?? '—'],
                ['الجمارك', sh.requires_customs ? <StatusBadge key="c" map={CUSTOMS} value={sh.customs_status} /> : 'لا تتطلب'],
                ['الوصول المتوقع', fmtDate(sh.eta_expected)],
                ['غادرت', sh.departed_at ? fmtDateTime(sh.departed_at) : '—'],
                ['وصلت', sh.arrived_at ? fmtDateTime(sh.arrived_at) : '—'],
                ['استُلمت', sh.received_at ? fmtDateTime(sh.received_at) : '—'],
                ['الوزن الفعلي', sh.weight_actual_kg && Number(sh.weight_actual_kg) > 0 ? `${fmtNum(sh.weight_actual_kg, 2)} كغ` : '—'],
                ['الحجم', sh.cbm && Number(sh.cbm) > 0 ? `${fmtNum(sh.cbm, 3)} م³` : '—'],
                ['ملاحظات', sh.notes || '—'],
              ]}
            />
          </Card>
          {fin && (
            <Card title={fin.provisional ? 'مالية الشحنة (مؤقتة)' : 'مالية الشحنة'}>
              <KV
                cols={1}
                rows={[
                  ['المبيعات', <Money key="a" v={fin.salesUsd} />],
                  ['تكلفة الشراء', <Money key="b" v={fin.purchaseUsd} />],
                  ['إجمالي الربح (GP)', <Money key="c" v={fin.grossProfitUsd} strong />],
                  [grouped ? 'مصاريف الشحنة المشتركة' : 'مصاريف الشحنة', <Money key="d" v={fin.sharedExpensesUsd} />],
                  ['مصاريف لطلبات بعينها', <Money key="e" v={fin.individualExpensesUsd} />],
                  ['الربح قبل العمولات', <Money key="f" v={fin.profitBeforeCommissionUsd} strong />],
                  ['العمولات', <Money key="g" v={fin.commissionsUsd} />],
                  ['الربح بعد العمولات', <Money key="h" v={fin.profitAfterCommissionUsd} strong />],
                  ['هامش الربح', <span key="i" className="ltr">{fmtPct(fin.marginBeforeCommissionPct)}</span>],
                ]}
              />
              {fin.provisional && <p className="muted small" style={{ marginBottom: 0 }}>الأرقام مؤقتة: بعض الطلبات لم تُسلَّم بعد أو لم تُعتمد مصاريفها.</p>}
              {fin.unknownCostSlices > 0 && <Alert tone="warn">{fmtNum(fin.unknownCostSlices)} بند بتكلفة شراء غير معروفة؛ لا يُحتسب ربح كامل قبل تسجيلها.</Alert>}
              {fin.postClose?.adjustmentsCount > 0 && <Alert tone="warn">سُجّل {fmtNum(fin.postClose.adjustmentsCount)} قيد تعديل بعد الإغلاق (الأثر {fin.postClose.adjustmentsUsd} USD). اللقطة المحفوظة لم تتغير.</Alert>}
            </Card>
          )}
          {fin && (
            <Card title="قائمة فحص الإغلاق المالي">
              <ul className="checklist" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {(fin.checklist as any[]).map((c) => (
                  <li key={c.key} style={{ display: 'flex', gap: '.5rem', padding: '.3rem 0', alignItems: 'flex-start' }}>
                    <span style={{ color: c.ok ? 'var(--green)' : c.blocking ? 'var(--red)' : 'var(--amber)' }}><Icon name={c.ok ? 'ok' : 'alert'} size={17} /></span>
                    <span>
                      {c.label} {!c.blocking && <span className="faint small">(تنبيه)</span>}
                      {c.detail && <span className="small muted" style={{ display: 'block' }}>{c.detail}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {closures.length > 0 && (
            <Card title="سجل الإغلاق المالي">
              <div className="stack-sm">
                {(closures as any[]).map((c) => (
                  <div key={c.id} className="picked" style={{ alignItems: 'flex-start' }}>
                    <div>
                      <strong>النسخة {c.version_no}</strong> {c.reopened_at ? <Badge tone="amber">أُعيد فتحها</Badge> : <Badge tone="green">سارية</Badge>}
                      <div className="small muted">أُغلقت {fmtDateTime(c.closed_at)} · {c.closed_by_name ?? '—'}</div>
                      {c.note && <div className="small">{c.note}</div>}
                      {c.reopened_at && <div className="small muted">أُعيد فتحها {fmtDateTime(c.reopened_at)} · {c.reopened_by_name ?? '—'}: {c.reopen_reason}</div>}
                    </div>
                    <button type="button" className="btn btn-sm" onClick={() => snapshotDlg.open(c.id)}>اللقطة</button>
                  </div>
                ))}
              </div>
              {activeClosure == null && <p className="muted small" style={{ marginBottom: 0 }}>الشحنة مفتوحة ماليًا الآن.</p>}
            </Card>
          )}
        </div>
      </div>
      {fin?.perOrder?.length > 0 && (
        <Card title="ربح كل طلب داخل الشحنة" pad={false}>
          <div className="table-wrap">
            <table className="table stackable">
              <thead><tr><th>الطلب</th><th className="end">القطع</th><th className="end">المبيعات</th><th className="end">تكلفة الشراء</th><th className="end">إجمالي الربح</th></tr></thead>
              <tbody>
                {(fin.perOrder as any[]).map((o) => (
                  <tr key={o.orderId}>
                    <td data-label="الطلب"><Link href={`/app/orders/${o.orderId}`}><Ref>{o.ref}</Ref></Link></td>
                    <td data-label="القطع" className="end num">{fmtNum(o.qty)}</td>
                    <td data-label="المبيعات" className="end"><Money v={o.sellUsd} /></td>
                    <td data-label="تكلفة الشراء" className="end"><Money v={o.costUsd} /></td>
                    <td data-label="إجمالي الربح" className="end"><Money v={o.grossProfitUsd} strong /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {grouped && <p className="muted small" style={{ padding: '0 1rem .75rem', margin: 0 }}>مصاريف الشحنة المشتركة لا تُوزَّع على الطلبات: تُخصم مرة واحدة من إجمالي ربح الشحنة.</p>}
        </Card>
      )}

      {pkgDlg.value && <PackageDialog id={pkgDlg.value} onClose={pkgDlg.close} onChanged={reload} />}
      <FormModal
        open={departDlg.isOpen}
        title="مغادرة الشحنة"
        description="تنتقل كل طرود الشحنة إلى «في الطريق»."
        onClose={departDlg.close}
        initial={{ departedAt: '', etaExpected: instantToDay(sh.eta_expected), note: '' }}
        fields={[
          { name: 'departedAt', label: 'تاريخ المغادرة (الافتراضي الآن)', type: 'date' },
          { name: 'etaExpected', label: 'الوصول المتوقع', type: 'date' },
          { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post(`/shipments/${id}/depart`, { departedAt: dayToInstant(v.departedAt), etaExpected: dayToInstant(v.etaExpected), note: v.note || null, expectedVersion: sh.version });
          toast.ok('غادرت الشحنة');
          reload();
        }}
      />
      <FormModal
        open={editDlg.isOpen}
        title="تعديل بيانات الشحنة"
        description={sh.cost_method && expenses?.length ? 'طريقة التكلفة مقفلة لأنه سُجّل مصروف على الشحنة.' : undefined}
        onClose={editDlg.close}
        initial={{ carrier: sh.carrier ?? '', etaExpected: instantToDay(sh.eta_expected), shippingMethod: sh.shipping_method, costMethod: sh.cost_method, requiresCustoms: !!sh.requires_customs, notes: sh.notes ?? '' }}
        fields={[
          { name: 'carrier', label: 'الناقل', type: 'text' },
          { name: 'etaExpected', label: 'الوصول المتوقع', type: 'date' },
          { name: 'shippingMethod', label: 'طريقة الشحن', type: 'select', required: true, options: optionsOf(SHIPPING_METHOD_LONG) },
          { name: 'costMethod', label: 'طريقة التكلفة', type: 'select', required: true, options: Object.entries(COST_METHOD).map(([value, v]) => ({ value, label: v.label })) },
          { name: 'requiresCustoms', label: 'تتطلب تخليصاً جمركياً', type: 'checkbox', span: 2 },
          { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.patch(`/shipments/${id}`, { carrier: v.carrier || null, etaExpected: dayToInstant(v.etaExpected), shippingMethod: v.shippingMethod, costMethod: v.costMethod, requiresCustoms: !!v.requiresCustoms, notes: v.notes || null, expectedVersion: sh.version });
          reload();
        }}
      />
      {receiveDlg.isOpen && <ReceiveShipmentDialog shipmentId={id} defaultWarehouseId={sh.destination_warehouse_id} packages={(packages as any[]).filter((p) => p.active)} onClose={receiveDlg.close} onDone={reload} />}
      {addPkgDlg.isOpen && <AddPackagesDialog shipmentId={id} origin={sh.origin_country} version={sh.version} onClose={addPkgDlg.close} onDone={reload} />}
      {expenseDlg.isOpen && <ExpenseDialog shipment={sh} orders={orders} onClose={expenseDlg.close} onDone={reload} />}
      {closeDlg.isOpen && <CloseDialog shipmentId={id} onClose={closeDlg.close} onDone={reload} />}
      {snapshotDlg.value && <SnapshotDialog id={snapshotDlg.value} onClose={snapshotDlg.close} />}
    </>
  );
}

function ExpenseRow({ e, onChanged, canApprove, canAdjust, canVoid }: { e: any; onChanged: () => void; canApprove: boolean; canAdjust: boolean; canVoid: boolean }) {
  const m = useMutation();
  const { askReason } = useConfirm();
  const adjust = useDisclosure();
  return (
    <tr style={e.status === 'void' ? { opacity: 0.55, textDecoration: 'line-through' } : undefined}>
      <td data-label="الفئة">{e.category}{e.kind === 'adjustment' && <> <Badge tone="violet">تعديل</Badge></>}{e.description && <div className="small muted">{e.description}</div>}</td>
      <td data-label="المالك">{label(OWNER_TYPE, e.owner_type)}{e.order_ref && <> · <Ref>{e.order_ref}</Ref></>}</td>
      <td data-label="المبلغ" className="end"><Money v={e.amount} cur={e.currency} /></td>
      <td data-label="بالدولار" className="end"><Money v={e.usd_amount} /></td>
      <td data-label="الحالة"><StatusBadge map={EXPENSE_STATUS} value={e.status} /></td>
      <td data-label="التاريخ" className="num">{fmtDate(e.expense_date)}</td>
      <td className="end">
        <MenuButton
          label="خيارات المصروف"
          iconOnly
          small
          items={[
            { label: 'اعتماد', icon: 'ok', hidden: !(canApprove && e.status === 'pending'), onClick: () => m.run(() => api.post(`/expenses/${e.id}/approve`), { ok: 'اعتُمد المصروف', after: onChanged }) },
            { label: 'قيد تعديل…', icon: 'edit', hidden: !(canAdjust && e.status === 'approved' && e.kind === 'expense'), onClick: () => adjust.open() },
            {
              label: 'إلغاء المصروف…', icon: 'trash', danger: true, hidden: !(canVoid && e.status !== 'void' && e.kind === 'expense'),
              onClick: async () => {
                const reason = await askReason({ title: 'إلغاء المصروف', message: 'يبقى السجل ظاهراً بحالة «ملغى» ولا يدخل في أي حساب.', confirmLabel: 'إلغاء المصروف', danger: true });
                if (reason !== null) await m.run(() => api.post(`/expenses/${e.id}/void`, { reason }), { ok: 'أُلغي المصروف', after: onChanged });
              },
            },
          ]}
        />
        <FormModal
          open={adjust.isOpen}
          title="قيد تعديل على مصروف معتمد"
          description={`المصروف الأصلي ${fmtNum(e.amount, 2)} ${e.currency} لا يُعدَّل؛ يُضاف قيد موجب (زيادة) أو سالب (تخفيض) بنفس العملة.`}
          onClose={adjust.close}
          initial={{ amount: '', reason: '' }}
          fields={[
            { name: 'amount', label: `مبلغ التعديل (${e.currency}) — سالب للتخفيض`, type: 'number', required: true },
            { name: 'reason', label: 'السبب', type: 'textarea', required: true, span: 2 },
          ]}
          onSubmit={async (v) => {
            await api.post(`/expenses/${e.id}/adjust`, { amount: normalizeNumberInput(String(v.amount)), reason: v.reason }, { idem: newKey('adj') });
            onChanged();
          }}
        />
      </td>
    </tr>
  );
}

function ExpenseDialog({ shipment, orders, onClose, onDone }: { shipment: any; orders: any[]; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const { data: cats } = useApi<{ id: string; name_ar: string; suggested_owner: string }[]>('/expense-categories');
  const currencies = s.list('finance.currencies', ['USD']);
  const [idem] = useState(() => newKey('exp'));
  const canOrderOwner = orders.length > 0;
  const fields: FieldDef[] = [
    { name: 'categoryId', label: 'الفئة', type: 'select', required: true, options: (cats ?? []).map((c) => ({ value: c.id, label: c.name_ar })) },
    { name: 'amount', label: 'المبلغ', type: 'money', currencyName: 'currency', currencies, required: true, span: 2 },
    ...(canOrderOwner
      ? ([
          { name: 'ownerType', label: 'يخص', type: 'select', required: true, options: [{ value: 'shipment', label: shipment.cost_method === 'individual' ? 'الشحنة (تخص طلبها وحده)' : 'الشحنة كاملة (مشترك — لا يُوزَّع على الطلبات)' }, { value: 'order', label: 'طلب بعينه داخل الشحنة (مصروف فردي)' }] },
          { name: 'orderId', label: 'الطلب', type: 'select', required: true, options: orders.map((o) => ({ value: o.id, label: `${o.customer_name} — ${o.ref}` })), when: (v) => v.ownerType === 'order' },
        ] as FieldDef[])
      : []),
    { name: 'expenseDate', label: 'تاريخ المصروف', type: 'date' },
    { name: 'paidTo', label: 'المدفوع له', type: 'text' },
    { name: 'method', label: 'طريقة الدفع', type: 'select', options: optionsOf(PAYMENT_METHOD) },
    { name: 'description', label: 'الوصف', type: 'textarea', span: 2 },
  ];
  return (
    <FormModal
      open
      title="إضافة مصروف على الشحنة"
      description={shipment.cost_method === 'grouped' ? 'مصروف مشترك: يُسجَّل على الشحنة مرة واحدة ولا يُوزَّع على الطلبات ولا يُكرَّر عليها.' : 'لكل مصروف مالك واحد فقط (الشحنة أو طلب بعينه) كي لا يُحتسب مرتين.'}
      onClose={onClose}
      initial={{ categoryId: '', amount: '', currency: 'USD', ownerType: 'shipment', orderId: '', expenseDate: '', paidTo: '', method: '', description: '' }}
      fields={fields}
      onSubmit={async (v) => {
        const order = canOrderOwner && v.ownerType === 'order';
        await api.post(
          '/expenses',
          {
            categoryId: v.categoryId, ownerType: order ? 'order' : 'shipment', orderId: order ? v.orderId : null, shipmentId: order ? null : shipment.id, sliceShipmentId: order ? shipment.id : null,
            amount: normalizeNumberInput(String(v.amount)), currency: v.currency, expenseDate: dayToInstant(v.expenseDate) ?? undefined, paidTo: v.paidTo || null, method: v.method || null, description: v.description || null,
          },
          { idem },
        );
        onDone();
      }}
    />
  );
}

function AddPackagesDialog({ shipmentId, origin, version, onClose, onDone }: { shipmentId: string; origin: string; version: number; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { data, loading, error, reload } = useApi<{ rows: any[] }>('/packages', { unassigned: true, pageSize: 100 });
  const rows = useMemo(() => (data?.rows ?? []).filter((p) => ['origin_received', 'preparing'].includes(p.status) && !p.needs_matching), [data]);
  void origin;
  return (
    <Modal
      open
      onClose={onClose}
      size="wide"
      title="إضافة طرود إلى الشحنة"
      footer={
        <>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!sel.size || pending}
            onClick={async () => {
              setPending(true);
              setErr(null);
              try {
                await api.post(`/shipments/${shipmentId}/packages`, { packageIds: [...sel], expectedVersion: version });
                toast.ok(`أُضيف ${fmtNum(sel.size)} طرد`);
                onDone();
                onClose();
              } catch (e) {
                setErr(errMessage(e));
              } finally {
                setPending(false);
              }
            }}
          >
            إضافة ({fmtNum(sel.size)})
          </button>
          <button type="button" className="btn" onClick={onClose}>إلغاء</button>
        </>
      }
    >
      {err && <Alert tone="danger">{err}</Alert>}
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && rows.length === 0 && <Empty title="لا توجد طرود جاهزة للإضافة" hint="تظهر هنا الطرود المستلمة في مستودع المنشأ والمرتبطة بطلباتها وغير المضافة لشحنة." icon="box" />}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table stackable">
            <thead><tr><th style={{ width: 36 }} /><th>الطرد</th><th>الطلبات</th><th>المستودع</th><th className="end">القطع</th><th className="end">الوزن</th></tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td><input type="checkbox" aria-label={`تحديد ${p.code}`} checked={sel.has(p.id)} onChange={(e) => setSel((x) => { const n = new Set(x); if (e.target.checked) n.add(p.id); else n.delete(p.id); return n; })} /></td>
                  <td data-label="الطرد"><Ref>{p.code}</Ref></td>
                  <td data-label="الطلبات" className="small">{p.order_refs ?? '—'}</td>
                  <td data-label="المستودع">{p.warehouse_name ?? '—'}</td>
                  <td data-label="القطع" className="end num">{fmtNum(p.units)}</td>
                  <td data-label="الوزن" className="end num">{p.weight_kg ? `${fmtNum(p.weight_kg, 2)} كغ` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

type Receipt = { status: 'received' | 'partial' | 'missing'; note: string; missing: Record<string, string> };

function PartialItems({ packageId, value, onChange }: { packageId: string; value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const { data, loading } = useApi<{ items: { id: string; name: string; qty: number; qty_delivered: number; qty_returned: number; qty_lost: number }[] }>(`/packages/${packageId}`);
  if (loading) return <Loading />;
  return (
    <div className="stack-sm" style={{ marginTop: '.4rem' }}>
      {(data?.items ?? []).map((i) => (
        <label key={i.id} className="row-nowrap small" style={{ gap: '.5rem' }}>
          <span className="grow">{i.name} (المتوقع {fmtNum(i.qty - i.qty_delivered - i.qty_returned - i.qty_lost)})</span>
          <span>الناقص</span>
          <NumberInput aria-label={`الناقص من ${i.name}`} style={{ width: 80 }} value={value[i.id] ?? '0'} onChange={(v) => onChange({ ...value, [i.id]: v })} />
        </label>
      ))}
    </div>
  );
}

function ReceiveShipmentDialog({ shipmentId, defaultWarehouseId, packages, onClose, onDone }: { shipmentId: string; defaultWarehouseId: string | null; packages: any[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const wh = useWarehouseOptions(true);
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId ?? '');
  const [rec, setRec] = useState<Record<string, Receipt>>({});
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const get = (id: string): Receipt => rec[id] ?? { status: 'received', note: '', missing: {} };
  const set = (id: string, patch: Partial<Receipt>) => setRec((r) => ({ ...r, [id]: { ...get(id), ...patch } }));
  const dests = wh.options.filter((o) => o.value);
  const exceptions = Object.values(rec).filter((r) => r.status !== 'received').length;

  async function submit() {
    setErr(null);
    if (!warehouseId) return setErr('اختر مستودع الاستلام');
    const receipts = packages.map((p) => {
      const r = get(p.id);
      if (r.status === 'partial') {
        const missing = Object.entries(r.missing).map(([packageItemId, q]) => ({ packageItemId, qty: parseInt(q) || 0 })).filter((x) => x.qty > 0);
        if (!missing.length) throw new Error(`حدّد القطع الناقصة للطرد ${p.code} أو غيّر حالته إلى «مستلم»`);
        return { packageId: p.id, status: 'partial' as const, note: r.note || null, missing };
      }
      return { packageId: p.id, status: r.status, note: r.note || null };
    });
    setPending(true);
    try {
      await api.post(`/shipments/${shipmentId}/receive`, { warehouseId, receipts });
      toast.ok('سُجّل استلام الشحنة');
      onDone();
      onClose();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="wide"
      persistent={pending}
      title="استلام الشحنة في مستودع الوجهة"
      footer={
        <>
          <button type="button" className="btn btn-primary" disabled={pending} onClick={() => submit().catch((e) => setErr(errMessage(e)))}>تسجيل الاستلام</button>
          <button type="button" className="btn" onClick={onClose} disabled={pending}>إلغاء</button>
        </>
      }
    >
      <div className="stack">
        {err && <Alert tone="danger">{err}</Alert>}
        <div>
          <label htmlFor="rcv-wh" className="small muted" style={{ display: 'block', marginBottom: 4 }}>مستودع الاستلام</label>
          <Select id="rcv-wh" value={warehouseId} onChange={setWarehouseId} options={dests} placeholder="— اختر —" />
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          الافتراضي أن كل الطرود وصلت كاملة. غيّر حالة أي طرد وصل ناقصاً أو لم يصل؛ تُفتح حالة استثنائية تلقائياً لكل نقص ولا تُغلق الشحنة ماليًا قبل حسمها.
          {exceptions > 0 && <b> ({fmtNum(exceptions)} طرد باستثناء)</b>}
        </p>
        {packages.map((p) => {
          const r = get(p.id);
          return (
            <div key={p.id} className="picked" style={{ display: 'block' }}>
              <div className="row-nowrap" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
                <Ref>{p.code}</Ref>
                <span className="muted small">{fmtNum(p.units)} قطعة · {p.order_refs ?? '—'}</span>
                <span className="grow" />
                <Select aria-label={`حالة استلام ${p.code}`} value={r.status} onChange={(v) => set(p.id, { status: v as Receipt['status'] })} options={[{ value: 'received', label: 'وصل كاملاً' }, { value: 'partial', label: 'وصل ناقصاً' }, { value: 'missing', label: 'لم يصل (مفقود)' }]} style={{ width: 180 }} />
              </div>
              {r.status === 'partial' && <PartialItems packageId={p.id} value={r.missing} onChange={(missing) => set(p.id, { missing })} />}
              {r.status !== 'received' && <TextInput aria-label={`ملاحظة ${p.code}`} value={r.note} onChange={(v) => set(p.id, { note: v })} placeholder="ملاحظة (اختيارية)" style={{ marginTop: '.4rem' }} />}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

function CloseDialog({ shipmentId, onClose, onDone }: { shipmentId: string; onClose: () => void; onDone: () => void }) {
  const { data, loading, error, reload } = useApi<{ items: { key: string; label: string; ok: boolean; blocking: boolean; detail?: string }[]; canClose: boolean; warnings: number }>(`/shipments/${shipmentId}/close-checklist`);
  const [ack, setAck] = useState(false);
  return (
    <FormModal
      open
      title="الإغلاق المالي للشحنة"
      description="يحفظ لقطة نهائية بالأرقام ويقفل السجلات. بعد الإغلاق لا تُعدَّل المبالغ؛ التصحيح يتم بقيود تعديل أو بإعادة فتح الشحنة بصلاحية خاصة وسبب."
      submitLabel="إغلاق الشحنة ماليًا"
      danger
      onClose={onClose}
      initial={{ note: '' }}
      fields={[{ name: 'note', label: 'ملاحظة الإغلاق', type: 'textarea', span: 2 }]}
      validate={() => (!data ? 'جارٍ تحميل قائمة الفحص' : !data.canClose ? 'لا يمكن الإغلاق قبل استيفاء البنود الإلزامية' : data.warnings > 0 && !ack ? 'أكّد المتابعة رغم التنبيهات' : null)}
      onSubmit={async (v) => {
        await api.post(`/shipments/${shipmentId}/close`, { note: v.note || null, acknowledgeWarnings: ack });
        onDone();
      }}
    >
      {() => (
        <div className="stack" style={{ marginTop: '1rem' }}>
          {loading && <Loading />}
          {error && <ErrorState error={error} onRetry={reload} />}
          {data?.items.map((c) => (
            <div key={c.key} style={{ display: 'flex', gap: '.5rem', alignItems: 'flex-start' }}>
              <span style={{ color: c.ok ? 'var(--green)' : c.blocking ? 'var(--red)' : 'var(--amber)' }}><Icon name={c.ok ? 'ok' : 'alert'} size={17} /></span>
              <span>{c.label}{!c.blocking && <span className="faint small"> (تنبيه)</span>}{c.detail && <span className="small muted" style={{ display: 'block' }}>{c.detail}</span>}</span>
            </div>
          ))}
          {data && data.warnings > 0 && data.canClose && (
            <label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /><span>اطّلعت على التنبيهات وأرغب بالإغلاق</span></label>
          )}
        </div>
      )}
    </FormModal>
  );
}

function SnapshotDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, loading, error, reload } = useApi<any>(`/financial-closures/${id}`);
  const t = data?.snapshot?.totals;
  return (
    <Modal open onClose={onClose} size="wide" title={data ? `اللقطة المالية — ${data.shipment_ref} (النسخة ${data.version_no})` : 'اللقطة المالية'} footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}>
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && t && (
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>نسخة محفوظة وقت الإغلاق ({fmtDateTime(data.closed_at)}) لا تتغير بتغيّر الأرقام الحية لاحقاً.</p>
          <KV
            cols={2}
            rows={[
              ['المبيعات', <Money key="a" v={t.salesUsd} />], ['تكلفة الشراء', <Money key="b" v={t.purchaseUsd} />], ['إجمالي الربح', <Money key="c" v={t.grossProfitUsd} strong />],
              ['مصاريف مشتركة', <Money key="d" v={t.sharedExpensesUsd} />], ['مصاريف لطلبات', <Money key="e" v={t.individualExpensesUsd} />],
              ['الربح قبل العمولات', <Money key="f" v={t.profitBeforeCommissionUsd} strong />], ['العمولات', <Money key="g" v={t.commissionsUsd} />],
              ['الربح بعد العمولات', <Money key="h" v={t.profitAfterCommissionUsd} strong />],
            ]}
          />
          <div className="table-wrap">
            <table className="table stackable">
              <thead><tr><th>الطلب</th><th className="end">القطع</th><th className="end">المبيعات</th><th className="end">التكلفة</th><th className="end">الربح</th></tr></thead>
              <tbody>
                {(data.snapshot.orders as any[]).map((o) => (
                  <tr key={o.orderId}><td data-label="الطلب"><Ref>{o.ref}</Ref></td><td className="end num">{fmtNum(o.qty)}</td><td className="end"><Money v={o.sellUsd} /></td><td className="end"><Money v={o.costUsd} /></td><td className="end"><Money v={o.grossProfitUsd} /></td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Modal>
  );
}
