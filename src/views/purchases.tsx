'use client';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { api, newKey } from '@/ui/api';
import { FormModal, NumberInput, useMutation, type FieldDef } from '@/ui/forms';
import { dayToInstant, fmtDate, fmtNum, instantToDay, normalizeNumberInput } from '@/ui/format';
import { useApi, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, Empty, ErrorState, KV, Loading, MenuButton, Money, PageHead, Ref, StatusBadge, Tabs } from '@/ui/kit';
import { COUNTRY, PAYMENT_METHOD, PURCHASE_STATUS, flag, label, optionsOf } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useSupplierOptions, useWarehouseOptions } from '@/ui/refs';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';

type Tab = 'queue' | 'purchases' | 'suppliers' | 'balances';

interface QueueRow {
  order_item_id: string; name: string; url: string | null; active_qty: number; purchased: number; supplier_order_ref: string | null; order_id: string; order_ref: string;
  purchase_country: string | null; confirmed_at: string; customer_name: string | null;
}
interface PurchaseRow {
  id: string; ref: string; status: string; currency: string; fx_rate: string; purchase_date: string; expected_arrival_at: string | null; supplier_order_ref: string | null;
  invoice_number: string | null; supplier_tracking_ref: string | null; version: number; supplier_id: string | null; supplier_name: string | null; total_amount: string; qty: number; qty_received: number;
}
interface Supplier { id: string; name: string; platform: string | null; country: string | null; contact: string | null; website: string | null; notes: string | null; is_active: boolean; purchases_count: number }

const DEFAULT_CURRENCY: Record<string, string> = { AE: 'AED', CN: 'CNY', SY: 'SYP', US: 'USD' };

export function PurchasesView() {
  const s = useSession();
  const u = useUrlParams();
  const canRecord = s.can('purchases.record');
  const canBalances = s.canAny('purchases.pay_supplier', 'reports.finance');
  const tab = ((u.get('tab') as Tab) || (canRecord ? 'queue' : 'purchases')) as Tab;
  const queueCount = useApi<any[]>(canRecord ? '/purchases/queue' : null);
  return (
    <>
      <PageHead title="المشتريات" sub="ما يجب شراؤه من الطلبات المؤكدة، وعمليات الشراء من الموردين وأرصدتهم." />
      <Tabs<Tab>
        label="أقسام المشتريات"
        value={tab}
        onChange={(k) => u.set({ tab: k === (canRecord ? 'queue' : 'purchases') ? '' : k, page: '' })}
        tabs={[
          { key: 'queue', label: 'المطلوب شراؤه', count: queueCount.data?.length ?? null, hidden: !canRecord },
          { key: 'purchases', label: 'عمليات الشراء' },
          { key: 'suppliers', label: 'الموردون' },
          { key: 'balances', label: 'أرصدة الموردين', hidden: !canBalances },
        ]}
      />
      <div style={{ marginTop: '1rem' }}>
        {tab === 'queue' && canRecord && <QueueTab onRecorded={queueCount.reload} />}
        {tab === 'purchases' && <PurchasesTab />}
        {tab === 'suppliers' && <SuppliersTab />}
        {tab === 'balances' && canBalances && <BalancesTab />}
      </div>
    </>
  );
}

// ───────────────────────── queue ─────────────────────────
function QueueTab({ onRecorded }: { onRecorded: () => void }) {
  const s = useSession();
  const [country, setCountry] = useState('');
  const { data, loading, error, reload } = useApi<QueueRow[]>('/purchases/queue', { country: country || undefined });
  const [sel, setSel] = useState<Set<string>>(new Set());
  const dlg = useDisclosure();
  const rows = data ?? [];
  const chosen = rows.filter((r) => sel.has(r.order_item_id));
  const mixed = new Set(chosen.map((r) => r.purchase_country)).size > 1;
  const allSelected = rows.length > 0 && chosen.length === rows.length;
  const toggle = (id: string) =>
    setSel((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <Card
      title="بنود بانتظار الشراء"
      actions={
        <div className="row-nowrap">
          <select className="select" aria-label="مستودع الشحن" value={country} onChange={(e) => { setCountry(e.target.value); setSel(new Set()); }} style={{ width: 'auto' }}>
            <option value="">كل البلدان</option>
            {s.list('orders.purchase_countries', ['AE', 'CN']).map((c) => <option key={c} value={c}>{flag(c)} {COUNTRY[c] ?? c}</option>)}
          </select>
          <button type="button" className="btn btn-primary" disabled={!chosen.length || mixed} onClick={() => dlg.open()}>
            <Icon name="bag" size={16} /> تسجيل شراء ({fmtNum(chosen.length)})
          </button>
        </div>
      }
      pad={false}
    >
      {mixed && <div style={{ padding: '.75rem 1rem' }}><Alert tone="warn">اخترت بنوداً من أكثر من بلد. سجّل كل بلد في عملية شراء مستقلة.</Alert></div>}
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && rows.length === 0 && <Empty title="لا توجد بنود بانتظار الشراء" hint="تظهر هنا بنود الطلبات المؤكدة بعد اعتماد العربون." icon="ok" />}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table stackable">
            <thead>
              <tr>
                <th style={{ width: 36 }}><input type="checkbox" aria-label="تحديد الكل" checked={allSelected} onChange={() => setSel(allSelected ? new Set() : new Set(rows.map((r) => r.order_item_id)))} /></th>
                <th>البند</th><th>الطلب</th><th>العميل</th><th className="end">المطلوب</th><th>المنشأ</th><th>أُكِّد في</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.order_item_id} style={sel.has(r.order_item_id) ? { background: 'var(--gold-soft)' } : undefined}>
                  <td><input type="checkbox" aria-label={`تحديد ${r.name}`} checked={sel.has(r.order_item_id)} onChange={() => toggle(r.order_item_id)} /></td>
                  <td data-label="البند">
                    <strong>{r.name}</strong>
                    <div className="small">{r.url ? <a href={r.url} target="_blank" rel="noopener noreferrer"><Icon name="link" size={13} /> فتح رابط المنتج</a> : <span className="faint">بلا رابط للمنتج</span>}</div>
                    {r.purchased > 0 && <div className="small muted">سبق شراء {fmtNum(r.purchased)} من {fmtNum(r.active_qty)}</div>}
                  </td>
                  <td data-label="الطلب"><Link href={`/app/orders/${r.order_id}`}><Ref>{r.order_ref}</Ref></Link></td>
                  <td data-label="العميل">{r.customer_name ?? '—'}</td>
                  <td data-label="المطلوب" className="end num">{fmtNum(r.active_qty - r.purchased)}</td>
                  <td data-label="المنشأ">{r.purchase_country ? `${flag(r.purchase_country)} ${COUNTRY[r.purchase_country] ?? r.purchase_country}` : '—'}</td>
                  <td data-label="أُكِّد في" className="num">{fmtDate(r.confirmed_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {dlg.isOpen && (
        <RecordPurchaseDialog
          rows={chosen}
          onClose={dlg.close}
          onDone={() => {
            setSel(new Set());
            reload();
            onRecorded();
          }}
        />
      )}
    </Card>
  );
}

function RecordPurchaseDialog({ rows, onClose, onDone }: { rows: QueueRow[]; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const sup = useSupplierOptions(true);
  const wh = useWarehouseOptions(true);
  const country = rows[0]?.purchase_country ?? '';
  const currencies = s.list('finance.currencies', ['USD', 'AED', 'CNY']);
  const [idem] = useState(() => newKey('buy'));
  const fields: FieldDef[] = [
    { name: 'supplierId', label: 'المورد (اختياري)', type: 'select', options: sup.options, hint: 'بلا مورد: تُعد العملية مدفوعة وقت الشراء ولا تدخل في أرصدة الموردين' },
    { name: 'currency', label: 'عملة الشراء', type: 'select', required: true, options: currencies.map((c) => ({ value: c, label: c })) },
    { name: 'fxRate', label: 'سعر الصرف (اختياري)', type: 'number', hint: 'وحدات العملة لكل 1 دولار. اتركه فارغاً لاستخدام آخر سعر مسجّل؛ يُثبَّت وقت الشراء.' },
    { name: 'supplierOrderRef', label: 'رقم طلب المورد', type: 'text', ltr: true },
    { name: 'invoiceNumber', label: 'رقم الفاتورة', type: 'text', ltr: true },
    { name: 'supplierTrackingRef', label: 'رقم تتبع المورد', type: 'text', ltr: true },
    { name: 'expectedArrivalAt', label: 'الوصول المتوقع لمستودع المنشأ', type: 'date' },
    { name: 'destinationWarehouseId', label: 'مستودع الاستلام', type: 'select', options: wh.options.filter((w) => w.value) },
    { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
  ];
  return (
    <FormModal
      open
      size="wide"
      title={`تسجيل عملية شراء (${fmtNum(rows.length)} بند)`}
      description="تُثبَّت عملة الشراء وسعر صرفها عند التسجيل ولا تتغير لاحقاً. التكلفة هنا تخص هذه البنود فقط."
      onClose={onClose}
      initial={{
        supplierId: '', currency: DEFAULT_CURRENCY[country] && currencies.includes(DEFAULT_CURRENCY[country]) ? DEFAULT_CURRENCY[country] : currencies[0], fxRate: '', supplierOrderRef: '', invoiceNumber: '',
        supplierTrackingRef: '', expectedArrivalAt: '', destinationWarehouseId: '', notes: '',
        qty: Object.fromEntries(rows.map((r) => [r.order_item_id, String(r.active_qty - r.purchased)])),
        cost: Object.fromEntries(rows.map((r) => [r.order_item_id, ''])),
      }}
      fields={fields}
      validate={(v) => {
        for (const r of rows) {
          const q = parseInt(v.qty[r.order_item_id]);
          if (!(q >= 1 && q <= r.active_qty - r.purchased)) return `الكمية غير صالحة للبند «${r.name}»`;
          const c = normalizeNumberInput(String(v.cost[r.order_item_id] ?? ''));
          if (c === '' || !(Number(c) >= 0)) return `أدخل تكلفة الوحدة للبند «${r.name}»`;
        }
        return null;
      }}
      onSubmit={async (v) => {
        await api.post(
          '/purchases',
          {
            supplierId: v.supplierId || null, currency: v.currency, fxRate: v.fxRate ? normalizeNumberInput(String(v.fxRate)) : undefined,
            supplierOrderRef: v.supplierOrderRef || null, invoiceNumber: v.invoiceNumber || null, supplierTrackingRef: v.supplierTrackingRef || null,
            expectedArrivalAt: dayToInstant(v.expectedArrivalAt), destinationWarehouseId: v.destinationWarehouseId || null, notes: v.notes || null,
            items: rows.map((r) => ({ orderItemId: r.order_item_id, qty: parseInt(v.qty[r.order_item_id]), unitCost: normalizeNumberInput(String(v.cost[r.order_item_id])) })),
          },
          { idem },
        );
        onDone();
      }}
    >
      {(v, set) => (
        <div className="table-wrap" style={{ marginTop: '1rem' }}>
          <table className="table stackable">
            <thead><tr><th>البند</th><th>الطلب</th><th style={{ width: 110 }}>الكمية</th><th style={{ width: 160 }}>تكلفة الوحدة ({v.currency})</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.order_item_id}>
                  <td data-label="البند">{r.name}</td>
                  <td data-label="الطلب"><Ref>{r.order_ref}</Ref></td>
                  <td data-label="الكمية"><NumberInput aria-label={`كمية ${r.name}`} value={String(v.qty[r.order_item_id] ?? '')} onChange={(x) => set({ qty: { ...v.qty, [r.order_item_id]: x } })} /></td>
                  <td data-label="تكلفة الوحدة"><NumberInput aria-label={`تكلفة ${r.name}`} value={String(v.cost[r.order_item_id] ?? '')} onChange={(x) => set({ cost: { ...v.cost, [r.order_item_id]: x } })} placeholder="0.00" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </FormModal>
  );
}

// ───────────────────────── purchases list + detail ─────────────────────────
function PurchasesTab() {
  const sup = useSupplierOptions(true);
  const detail = useDisclosure<string>();
  const [refreshKey, setRefreshKey] = useState(0);
  const filters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: Object.entries(PURCHASE_STATUS).map(([value, v]) => ({ value, label: v.label })) },
    { type: 'select', name: 'supplierId', label: 'المورد', all: 'كل الموردين', options: [{ value: 'none', label: 'بلا مورد' }, ...sup.options] },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];
  const columns: Col<PurchaseRow>[] = [
    { key: 'ref', header: 'العملية', primary: true, nowrap: true, cell: (r) => <Ref>{r.ref}</Ref> },
    { key: 'supplier', header: 'المورد', cell: (r) => r.supplier_name ?? <span className="faint">بلا مورد</span> },
    { key: 'status', header: 'الحالة', cell: (r) => <StatusBadge map={PURCHASE_STATUS} value={r.status} /> },
    { key: 'total', header: 'الإجمالي', align: 'end', cell: (r) => <Money v={r.total_amount} cur={r.currency} /> },
    { key: 'qty', header: 'المستلم', align: 'end', hideOnMobile: true, cell: (r) => <span className="num">{fmtNum(r.qty_received)} / {fmtNum(r.qty)}</span> },
    { key: 'eta', header: 'الوصول المتوقع', hideOnMobile: true, nowrap: true, cell: (r) => <span className="num">{fmtDate(r.expected_arrival_at)}</span> },
    { key: 'track', header: 'تتبع المورد', hideOnMobile: true, cell: (r) => (r.supplier_tracking_ref ? <code className="ltr">{r.supplier_tracking_ref}</code> : '—') },
    { key: 'date', header: 'التاريخ', nowrap: true, cell: (r) => <span className="num">{fmtDate(r.purchase_date)}</span> },
  ];
  return (
    <>
      <DataTable<PurchaseRow>
        path="/purchases"
        columns={columns}
        rowKey={(r) => r.id}
        onRowClick={(r) => detail.open(r.id)}
        filters={filters}
        search="ابحث برقم العملية أو الفاتورة أو تتبع المورد"
        refreshKey={refreshKey}
        emptyTitle="لا توجد عمليات شراء"
        emptyHint="تُنشأ العملية من تبويب «المطلوب شراؤه»."
      />
      {detail.value && <PurchaseDialog id={detail.value} onClose={detail.close} onChanged={() => setRefreshKey((k) => k + 1)} />}
    </>
  );
}

function PurchaseDialog({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const s = useSession();
  const m = useMutation();
  const { askReason } = useConfirm();
  const { data, loading, error, reload } = useApi<{ purchase: any; items: any[]; payments: any[] }>(`/purchases/${id}`);
  const shipDlg = useDisclosure();
  const editDlg = useDisclosure();
  const costDlg = useDisclosure<any>();
  const payDlg = useDisclosure();
  const canRecord = s.can('purchases.record');
  const canPay = s.can('purchases.pay_supplier');
  const sup = useSupplierOptions(canRecord);
  const changed = () => {
    reload();
    onChanged();
  };
  const p = data?.purchase;
  const open = p && p.status !== 'cancelled' && p.status !== 'received';

  return (
    <>
      <Modal open onClose={onClose} title={p ? `عملية الشراء ${p.ref}` : 'عملية الشراء'} size="xl" footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}>
        {loading && <Loading />}
        {error && <ErrorState error={error} onRetry={reload} />}
        {data && p && (
          <div className="stack">
            <div className="row-nowrap" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
              <StatusBadge map={PURCHASE_STATUS} value={p.status} />
              {canRecord && p.status === 'ordered' && <button type="button" className="btn btn-sm" onClick={() => shipDlg.open()}><Icon name="truck" size={14} /> شحنه المورد</button>}
              {canRecord && open && <button type="button" className="btn btn-sm" onClick={() => editDlg.open()}><Icon name="edit" size={14} /> تعديل البيانات</button>}
              {canPay && p.supplier_id && <button type="button" className="btn btn-sm" onClick={() => payDlg.open()}><Icon name="dollar" size={14} /> تسجيل دفعة للمورد</button>}
              {canRecord && open && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={async () => {
                    const reason = await askReason({ title: 'إبطال عملية الشراء', message: 'تعود بنودها إلى قائمة «المطلوب شراؤه» ولا تُحتسب تكلفتها.', confirmLabel: 'إبطال العملية', danger: true });
                    if (reason !== null) await m.run(() => api.post(`/purchases/${id}/cancel`, { reason }), { ok: 'أُبطلت العملية', after: changed });
                  }}
                >
                  إبطال العملية
                </button>
              )}
            </div>
            <KV
              cols={2}
              rows={[
                ['المورد', p.supplier_name ?? <span key="s" className="faint">بلا مورد (مدفوعة وقت الشراء)</span>],
                ['العملة وسعر الصرف', <span key="c" className="num">{p.currency} · {fmtNum(p.fx_rate, 4)} لكل 1 USD</span>],
                ['تاريخ الشراء', fmtDate(p.purchase_date)],
                ['الوصول المتوقع', fmtDate(p.expected_arrival_at)],
                ['رقم طلب المورد', p.supplier_order_ref ? <code key="o" className="ltr">{p.supplier_order_ref}</code> : '—'],
                ['الفاتورة', p.invoice_number ? <code key="i" className="ltr">{p.invoice_number}</code> : '—'],
                ['تتبع المورد', p.supplier_tracking_ref ? <code key="t" className="ltr">{p.supplier_tracking_ref}</code> : '—'],
                ['ملاحظات', p.notes || '—'],
              ]}
            />
            <div className="table-wrap">
              <table className="table stackable">
                <thead><tr><th>البند</th><th>الطلب</th><th className="end">الكمية</th><th className="end">تكلفة الوحدة</th><th className="end">المستلم</th><th /></tr></thead>
                <tbody>
                  {data.items.map((it) => (
                    <tr key={it.id} style={it.cancelled ? { opacity: 0.55 } : undefined}>
                      <td data-label="البند">{it.item_name} {it.cancelled && <Badge tone="red">مُبطَل</Badge>}</td>
                      <td data-label="الطلب"><Link href={`/app/orders/${it.order_id}`}><Ref>{it.order_ref}</Ref></Link></td>
                      <td data-label="الكمية" className="end num">{fmtNum(it.qty)}</td>
                      <td data-label="تكلفة الوحدة" className="end"><Money v={it.unit_cost} cur={p.currency} dp={2} /></td>
                      <td data-label="المستلم" className="end num">{fmtNum(it.qty_received)}</td>
                      <td className="end">
                        {!it.cancelled && (
                          <MenuButton
                            label="خيارات البند"
                            iconOnly
                            small
                            items={[
                              { label: 'تصحيح التكلفة…', icon: 'edit', hidden: !canPay, onClick: () => costDlg.open(it) },
                              {
                                label: 'إبطال هذا البند', icon: 'trash', danger: true, hidden: !canRecord || it.qty_received > 0,
                                onClick: async () => {
                                  const reason = await askReason({ title: `إبطال «${it.item_name}»`, confirmLabel: 'إبطال', danger: true });
                                  if (reason !== null) await m.run(() => api.post(`/purchases/${id}/cancel`, { reason, purchaseItemId: it.id }), { ok: 'أُبطل البند', after: changed });
                                },
                              },
                            ]}
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.payments.length > 0 && (
              <Card title="دفعات المورد على هذه العملية" pad={false}>
                <div className="table-wrap">
                  <table className="table stackable">
                    <thead><tr><th>النوع</th><th className="end">المبلغ</th><th className="end">بالدولار</th><th>الطريقة</th><th>المرجع</th><th>التاريخ</th><th /></tr></thead>
                    <tbody>
                      {data.payments.map((x) => (
                        <tr key={x.id}>
                          <td data-label="النوع">{x.entry_kind === 'reversal' ? <Badge tone="amber">عكس</Badge> : 'دفعة'}</td>
                          <td data-label="المبلغ" className="end"><Money v={x.amount} cur={x.currency} /></td>
                          <td data-label="بالدولار" className="end"><Money v={x.usd_amount} cur="USD" /></td>
                          <td data-label="الطريقة">{label(PAYMENT_METHOD, x.method)}</td>
                          <td data-label="المرجع">{x.reference ? <code className="ltr">{x.reference}</code> : '—'}</td>
                          <td data-label="التاريخ" className="num">{fmtDate(x.paid_at)}</td>
                          <td className="end">
                            {canPay && x.entry_kind !== 'reversal' && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={async () => {
                                  const reason = await askReason({ title: 'عكس دفعة المورد', message: 'يُسجَّل قيد معاكس ولا يُحذف السجل الأصلي.', confirmLabel: 'عكس الدفعة', danger: true });
                                  if (reason !== null) await m.run(() => api.post(`/supplier-payments/${x.id}/reverse`, { reason }), { ok: 'عُكست الدفعة', after: changed });
                                }}
                              >
                                عكس
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            )}
          </div>
        )}
      </Modal>
      {p && (
        <>
          <FormModal
            open={shipDlg.isOpen}
            title="شحنه المورد"
            description="سجّل رقم التتبع والوصول المتوقع لمستودع المنشأ."
            onClose={shipDlg.close}
            initial={{ supplierTrackingRef: p.supplier_tracking_ref ?? '', expectedArrivalAt: instantToDay(p.expected_arrival_at) }}
            fields={[
              { name: 'supplierTrackingRef', label: 'رقم تتبع المورد', type: 'text', ltr: true },
              { name: 'expectedArrivalAt', label: 'الوصول المتوقع', type: 'date' },
            ]}
            onSubmit={async (v) => {
              await api.post(`/purchases/${id}/ship`, { supplierTrackingRef: v.supplierTrackingRef || null, expectedArrivalAt: dayToInstant(v.expectedArrivalAt), expectedVersion: p.version });
              changed();
            }}
          />
          <FormModal
            open={editDlg.isOpen}
            title="تعديل بيانات العملية"
            description="لا يغيّر هذا النموذج أي مبلغ. تصحيح التكلفة يتم من خيارات البند."
            onClose={editDlg.close}
            initial={{ supplierId: p.supplier_id ?? '', supplierOrderRef: p.supplier_order_ref ?? '', invoiceNumber: p.invoice_number ?? '', supplierTrackingRef: p.supplier_tracking_ref ?? '', expectedArrivalAt: instantToDay(p.expected_arrival_at), notes: p.notes ?? '' }}
            fields={[
              { name: 'supplierId', label: 'المورد (اختياري)', type: 'select', options: sup.options, span: 2 },
              { name: 'supplierOrderRef', label: 'رقم طلب المورد', type: 'text', ltr: true },
              { name: 'invoiceNumber', label: 'رقم الفاتورة', type: 'text', ltr: true },
              { name: 'supplierTrackingRef', label: 'رقم تتبع المورد', type: 'text', ltr: true },
              { name: 'expectedArrivalAt', label: 'الوصول المتوقع', type: 'date' },
              { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
            ]}
            onSubmit={async (v) => {
              await api.patch(`/purchases/${id}`, {
                ...((v.supplierId || null) !== p.supplier_id ? { supplierId: v.supplierId || null } : {}), supplierOrderRef: v.supplierOrderRef || null, invoiceNumber: v.invoiceNumber || null, supplierTrackingRef: v.supplierTrackingRef || null,
                expectedArrivalAt: dayToInstant(v.expectedArrivalAt), notes: v.notes || null, expectedVersion: p.version,
              });
              changed();
            }}
          />
          <FormModal
            open={costDlg.isOpen}
            title={`تصحيح تكلفة «${costDlg.value?.item_name ?? ''}»`}
            description="يُسجَّل قيد تعديل موثّق بسبب، وتُعاد حسابات الربح تلقائياً."
            onClose={costDlg.close}
            initial={{ unitCost: String(Number(costDlg.value?.unit_cost ?? 0)), reason: '' }}
            fields={[
              { name: 'unitCost', label: `تكلفة الوحدة الصحيحة (${p.currency})`, type: 'number', required: true },
              { name: 'reason', label: 'سبب التصحيح', type: 'textarea', required: true, span: 2 },
            ]}
            onSubmit={async (v) => {
              await api.post(`/purchase-items/${costDlg.value.id}/correct-cost`, { unitCost: normalizeNumberInput(String(v.unitCost)), reason: v.reason });
              changed();
            }}
          />
          {canPay && p.supplier_id && <PaySupplierDialog open={payDlg.isOpen} onClose={payDlg.close} supplier={{ id: p.supplier_id, name: p.supplier_name }} purchaseId={id} defaultCurrency={p.currency} onDone={changed} />}
        </>
      )}
    </>
  );
}

// ───────────────────────── suppliers ─────────────────────────
function SuppliersTab() {
  const s = useSession();
  const [showInactive, setShowInactive] = useState(false);
  const { data, loading, error, reload } = useApi<Supplier[]>('/suppliers', { includeInactive: showInactive });
  const dlg = useDisclosure<Supplier | 'new'>();
  const canManage = s.can('suppliers.manage');
  const cur = dlg.value && dlg.value !== 'new' ? dlg.value : null;
  return (
    <Card
      title="الموردون"
      actions={
        <div className="row-nowrap">
          <label className="check"><input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /><span>إظهار المعطَّلين</span></label>
          {canManage && <button type="button" className="btn btn-primary btn-sm" onClick={() => dlg.open('new')}><Icon name="plus" size={14} /> مورد جديد</button>}
        </div>
      }
      pad={false}
    >
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && data.length === 0 && <Empty title="لا يوجد موردون" hint={canManage ? 'أضف أول مورد لتسجيل المشتريات.' : undefined} icon="bag" />}
      {data && data.length > 0 && (
        <div className="table-wrap">
          <table className="table stackable">
            <thead><tr><th>المورد</th><th>المنصة</th><th>البلد</th><th>التواصل</th><th className="end">العمليات</th><th /></tr></thead>
            <tbody>
              {data.map((x) => (
                <tr key={x.id} style={x.is_active ? undefined : { opacity: 0.6 }}>
                  <td data-label="المورد"><strong>{x.name}</strong> {!x.is_active && <Badge tone="gray">معطَّل</Badge>}</td>
                  <td data-label="المنصة">{x.platform || '—'}</td>
                  <td data-label="البلد">{x.country ? `${flag(x.country)} ${COUNTRY[x.country] ?? x.country}` : '—'}</td>
                  <td data-label="التواصل">{x.website ? <a href={x.website} target="_blank" rel="noopener noreferrer" className="ltr">{x.website.replace(/^https?:\/\//, '')}</a> : x.contact || '—'}</td>
                  <td data-label="العمليات" className="end num">{fmtNum(x.purchases_count)}</td>
                  <td className="end">{canManage && <button type="button" className="btn btn-sm" onClick={() => dlg.open(x)}>تعديل</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <FormModal
        open={dlg.isOpen}
        title={cur ? 'تعديل المورد' : 'مورد جديد'}
        onClose={dlg.close}
        initial={{ name: cur?.name ?? '', platform: cur?.platform ?? '', country: cur?.country ?? '', contact: cur?.contact ?? '', website: cur?.website ?? '', notes: cur?.notes ?? '', isActive: cur?.is_active ?? true }}
        fields={[
          { name: 'name', label: 'اسم المورد', type: 'text', required: true },
          { name: 'platform', label: 'المنصة / المتجر', type: 'text', placeholder: 'Alibaba، Amazon، سوق محلي…' },
          { name: 'country', label: 'البلد', type: 'select', options: s.list('orders.purchase_countries', ['AE', 'CN']).map((c) => ({ value: c, label: `${flag(c)} ${COUNTRY[c] ?? c}` })) },
          { name: 'website', label: 'الموقع', type: 'text', ltr: true },
          { name: 'contact', label: 'بيانات التواصل', type: 'text', span: 2 },
          { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
          ...(cur ? ([{ name: 'isActive', label: 'المورد فعّال', type: 'checkbox', span: 2 }] as FieldDef[]) : []),
        ]}
        onSubmit={async (v) => {
          const body = { name: v.name, platform: v.platform || undefined, country: v.country || null, contact: v.contact || null, website: v.website || null, notes: v.notes || null, isActive: !!v.isActive };
          if (cur) await api.put(`/suppliers/${cur.id}`, body);
          else await api.post('/suppliers', body);
          reload();
        }}
      />
    </Card>
  );
}

// ───────────────────────── balances + supplier payments ─────────────────────────
function BalancesTab() {
  const s = useSession();
  const { data, loading, error, reload } = useApi<{ id: string; name: string; purchased_usd: string; paid_usd: string; balance_usd: string }[]>('/suppliers/balances');
  const payDlg = useDisclosure<{ id: string; name: string }>();
  const total = useMemo(() => (data ?? []).reduce((a, r) => a + Number(r.balance_usd), 0), [data]);
  return (
    <Card title="أرصدة الموردين (بالدولار)" actions={data && <span className="muted small">الإجمالي المستحق: <Money v={total} cur="USD" strong /></span>} pad={false}>
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && data.length === 0 && <Empty title="لا توجد أرصدة" icon="dollar" />}
      {data && data.length > 0 && (
        <div className="table-wrap">
          <table className="table stackable">
            <thead><tr><th>المورد</th><th className="end">المشتريات</th><th className="end">المدفوع</th><th className="end">المستحق للمورد</th><th /></tr></thead>
            <tbody>
              {data.map((r) => (
                <tr key={r.id}>
                  <td data-label="المورد"><strong>{r.name}</strong></td>
                  <td data-label="المشتريات" className="end"><Money v={r.purchased_usd} /></td>
                  <td data-label="المدفوع" className="end"><Money v={r.paid_usd} /></td>
                  <td data-label="المستحق" className="end"><Money v={r.balance_usd} strong /></td>
                  <td className="end">{s.can('purchases.pay_supplier') && <button type="button" className="btn btn-sm" onClick={() => payDlg.open({ id: r.id, name: r.name })}>تسجيل دفعة</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {payDlg.value && <PaySupplierDialog open onClose={payDlg.close} supplier={payDlg.value} onDone={reload} />}
    </Card>
  );
}

function PaySupplierDialog({ open, onClose, supplier, purchaseId, defaultCurrency, onDone }: { open: boolean; onClose: () => void; supplier: { id: string; name: string }; purchaseId?: string; defaultCurrency?: string; onDone: () => void }) {
  const s = useSession();
  const [idem, setIdem] = useState(() => newKey('sp'));
  const currencies = s.list('finance.currencies', ['USD']);
  return (
    <FormModal
      open={open}
      title={`دفعة للمورد ${supplier.name}`}
      description="الدفعة سجل مالي لا يُعدَّل؛ يمكن عكسها لاحقاً بقيد معاكس بسبب. يُحوَّل المبلغ إلى الدولار بآخر سعر صرف مسجّل ما لم تحدّده."
      onClose={onClose}
      initial={{ amount: '', currency: defaultCurrency ?? 'USD', fxRate: '', method: 'bank_transfer', reference: '', note: '' }}
      fields={[
        { name: 'amount', label: 'المبلغ', type: 'money', currencyName: 'currency', currencies, required: true, span: 2 },
        { name: 'fxRate', label: 'سعر الصرف (اختياري)', type: 'number', hint: 'وحدات العملة لكل 1 دولار' },
        { name: 'method', label: 'طريقة الدفع', type: 'select', required: true, options: optionsOf(PAYMENT_METHOD) },
        { name: 'reference', label: 'مرجع الحوالة', type: 'text', ltr: true },
        { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2 },
      ]}
      onSubmit={async (v) => {
        await api.post(
          '/supplier-payments',
          {
            supplierId: supplier.id, purchaseId: purchaseId ?? null, amount: normalizeNumberInput(String(v.amount)), currency: v.currency,
            fxRate: v.fxRate ? normalizeNumberInput(String(v.fxRate)) : undefined, method: v.method, reference: v.reference || null, note: v.note || null,
          },
          { idem },
        );
        setIdem(newKey('sp'));
        onDone();
      }}
    />
  );
}
