'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { api, errMessage, newKey } from '@/ui/api';
import { AttachmentField, AttachmentList, type UploadedFile } from '@/ui/attachments';
import { FormModal, NumberInput, TextInput, useMutation, type FieldDef } from '@/ui/forms';
import { fmtDate, fmtDateTime, fmtNum, normalizeNumberInput } from '@/ui/format';
import { useApi, useDebounced, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, Empty, ErrorState, KV, Loading, MenuButton, PageHead, Ref, RefList, StatusBadge } from '@/ui/kit';
import { MOVEMENT_TYPE, PACKAGE_STATUS, PURCHASE_STATUS, SHIPPING_METHOD_LONG, label, optionsOf } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { CameraScanDialog, openLabels } from '@/ui/scan';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';
import { useWarehouseOptions } from '@/ui/refs';
import { DataTable, type Col, type FilterDef } from '@/ui/table';

interface PackageRow {
  id: string; code: string; status: string; shipping_method: string; warehouse_id: string | null; warehouse_name: string | null; supplier_tracking_ref: string | null;
  weight_kg: string | null; volumetric_kg: string | null; is_damaged: boolean; needs_matching: boolean; received_at: string; version: number; label_printed_at: string | null;
  order_refs: string | null; units: number; shipment_ref: string | null; shipment_id: string | null;
}
interface Expected {
  purchaseId: string; ref: string; status: string; supplierName: string; supplierTrackingRef: string | null; supplierOrderRef: string | null; expectedArrivalAt: string | null;
  destinationWarehouseId: string | null; items: { orderItemId: string; name: string; orderRef: string; remaining: number }[];
}

/** Statuses a person may move a package to by hand/scan. Delivery states belong to the courier flow; "lost" and "cancelled" have their own guarded actions. */
const MANUAL_TARGETS = ['origin_received', 'preparing', 'international_transit', 'customs', 'destination_received', 'ready_for_delivery', 'returned'];

export function PackagesView() {
  const s = useSession();
  const router = useRouter();
  const toast = useToast();
  const wh = useWarehouseOptions(true);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [refreshKey, setRefreshKey] = useState(0);
  const [code, setCode] = useState('');
  const [finding, setFinding] = useState(false);
  const detail = useDisclosure<string>();
  const receive = useDisclosure();
  const transit = useDisclosure<string[]>();
  const labels = useDisclosure<string[]>();
  const camera = useDisclosure();
  const refresh = () => setRefreshKey((k) => k + 1);
  const canMove = s.canAny('warehouse.move', 'warehouse.scan', 'shipments.manage');

  async function find(raw: string) {
    const c = raw.trim();
    if (!c) return;
    setFinding(true);
    try {
      const r = await api.get<{ package: { id: string } }>('/packages/find', { code: c });
      detail.open(r.package.id);
      setCode('');
    } catch (e) {
      toast.err(errMessage(e));
    } finally {
      setFinding(false);
    }
  }

  const filters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: Object.entries(PACKAGE_STATUS).map(([value, v]) => ({ value, label: v.label })) },
    { type: 'select', name: 'warehouseId', label: 'المستودع', all: 'كل المستودعات', options: wh.options },
    { type: 'check', name: 'needsMatching', label: 'بحاجة لمطابقة' },
    { type: 'check', name: 'unassigned', label: 'غير مضافة لشحنة' },
  ];
  const columns: Col<PackageRow>[] = [
    {
      key: 'code', header: 'الطرد', primary: true, nowrap: true,
      cell: (r) => (
        <div>
          <span className="row-nowrap">
            <button type="button" className="link-btn" onClick={() => detail.open(r.id)}><Ref>{r.code}</Ref></button>
            {r.is_damaged && <span title="تالف" style={{ color: 'var(--red)' }}><Icon name="alert" size={15} /></span>}
            {r.needs_matching && <Badge tone="amber">بحاجة لمطابقة</Badge>}
          </span>
          <div className="muted tiny">
            {r.order_refs ? <RefList value={r.order_refs} /> : r.supplier_tracking_ref ? <span className="ltr">{r.supplier_tracking_ref}</span> : null}
          </div>
        </div>
      ),
    },
    { key: 'status', header: 'الحالة', cell: (r) => <StatusBadge map={PACKAGE_STATUS} value={r.status} /> },
    { key: 'wh', header: 'المستودع', nowrap: true, cell: (r) => r.warehouse_name ?? <span className="muted">في الطريق</span> },
    { key: 'units', header: 'القطع', align: 'end', cell: (r) => <span className="num">{fmtNum(r.units)}</span> },
    { key: 'kg', header: 'الوزن', align: 'end', nowrap: true, hideOnMobile: true, cell: (r) => (r.weight_kg ? <span className="num">{fmtNum(r.weight_kg, 2)} كغ</span> : '—') },
    { key: 'ship', header: 'الشحنة', nowrap: true, hideOnMobile: true, cell: (r) => (r.shipment_id ? <Link href={`/app/shipments/${r.shipment_id}`}><Ref>{r.shipment_ref}</Ref></Link> : '—') },
    { key: 'recv', header: 'استُلم', nowrap: true, hideOnMobile: true, cell: (r) => <span className="num">{fmtDate(r.received_at)}</span> },
  ];
  const ids = [...sel];

  return (
    <>
      <PageHead
        title="الطرود"
        sub="استلام الطرود وتتبّعها بين المستودعات. كل حركة تُسجَّل مع من حملها."
        actions={
          s.can('warehouse.receive') && (
            <button type="button" className="btn btn-primary" onClick={() => receive.open()}>
              <Icon name="plus" size={16} /> استلام طرد
            </button>
          )
        }
      />
      <Card>
        <form
          className="row-nowrap"
          style={{ gap: '.5rem' }}
          onSubmit={(e) => {
            e.preventDefault();
            void find(code);
          }}
        >
          <div className="grow relative">
            <TextInput value={code} onChange={setCode} ltr placeholder="امسح الباركود أو اكتب رمز الطرد / رقم تتبع المورد ثم Enter" aria-label="مسح أو بحث عن طرد" autoComplete="off" />
          </div>
          <button type="submit" className="btn btn-primary" disabled={finding || !code.trim()}><Icon name="search" size={16} /> فتح الطرد</button>
          <button type="button" className="btn" onClick={() => camera.open()}><Icon name="scan" size={16} /> مسح بالكاميرا</button>
        </form>
      </Card>
      <div style={{ marginTop: '1rem' }}>
        <DataTable<PackageRow>
          path="/packages"
          columns={columns}
          rowKey={(r) => r.id}
          filters={filters}
          defaultSort={{ sort: 'received_at', dir: 'desc' }}
          search="ابحث برمز الطرد أو رقم الطلب أو تتبع المورد"
          selection={{ selected: sel, onChange: setSel }}
          refreshKey={refreshKey}
          toolbar={
            sel.size > 0 && (
              <MenuButton
                label={`إجراءات على ${fmtNum(sel.size)} طرد`}
                icon="layers"
                small
                items={[
                  { label: 'طباعة الملصقات', icon: 'print', hidden: !s.can('packages.label'), onClick: () => labels.open(ids) },
                  { label: 'نقل إلى حالة…', icon: 'swap', hidden: !canMove, onClick: () => transit.open(ids) },
                  { label: 'إنشاء شحنة من المحدد…', icon: 'truck', hidden: !s.can('shipments.manage'), onClick: () => router.push(`/app/shipments?createFrom=${ids.join(',')}`) },
                  { divider: true, label: '' },
                  { label: 'إلغاء التحديد', icon: 'x', onClick: () => setSel(new Set()) },
                ]}
              />
            )
          }
          emptyTitle="لا توجد طرود"
          emptyHint={s.can('warehouse.receive') ? 'استلم أول طرد من الزر أعلاه.' : undefined}
        />
      </div>

      {detail.value && <PackageDialog id={detail.value} onClose={detail.close} onChanged={refresh} />}
      {receive.isOpen && (
        <ReceiveDialog
          onClose={receive.close}
          onDone={(r) => {
            refresh();
            detail.open(r.id);
          }}
        />
      )}
      {transit.value && <TransitionDialog ids={transit.value} onClose={transit.close} onDone={() => { setSel(new Set()); refresh(); }} />}
      {labels.value && <LabelsDialog ids={labels.value} onClose={labels.close} onDone={refresh} />}
      <CameraScanDialog
        open={camera.isOpen}
        onClose={camera.close}
        onCode={(c) => {
          camera.close();
          void find(c);
        }}
      />
    </>
  );
}

// ───────────────────────────── receive ─────────────────────────────
function ExpectedPicker({ trackingRef, warehouseId, purchaseId, qty, onChange }: { trackingRef: string; warehouseId: string; purchaseId: string; qty: Record<string, string>; onChange: (p: { purchaseId: string; qty: Record<string, string> }) => void }) {
  const [extra, setExtra] = useState('');
  const dq = useDebounced(extra.trim() || trackingRef.trim(), 350);
  const { data, loading, error, reload } = useApi<Expected[]>('/packages/expected', { q: dq || undefined, warehouseId: warehouseId || undefined });
  const chosen = data?.find((x) => x.purchaseId === purchaseId) ?? null;
  const pick = (x: Expected | null) =>
    onChange({ purchaseId: x?.purchaseId ?? '', qty: x ? Object.fromEntries(x.items.map((i) => [i.orderItemId, String(i.remaining)])) : {} });

  // exactly one purchase matches the typed tracking number → select it for the user (they can still change it)
  useEffect(() => {
    if (!purchaseId && trackingRef.trim() && data && data.length === 1 && data[0].supplierTrackingRef === trackingRef.trim()) pick(data[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  return (
    <div className="stack" style={{ marginTop: '1rem' }}>
      <div>
        <strong>محتويات الطرد</strong>
        <div className="muted small">اختر عملية الشراء المنتظرة وحدّد الكمية الواصلة في هذا الصندوق من كل بند. اترك الاختيار فارغاً إن لم تعرف المحتوى، فيُسجَّل الطرد «بحاجة لمطابقة».</div>
      </div>
      <TextInput value={extra} onChange={setExtra} placeholder="ابحث برقم الشراء أو رقم الطلب أو اسم المنتج أو المورد" aria-label="بحث في المشتريات المنتظرة" />
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && data.length === 0 && <Alert tone="info">لا توجد مشتريات منتظرة تطابق البحث. يمكنك المتابعة وتسجيل الطرد ثم ربطه لاحقاً.</Alert>}
      {data && data.length > 0 && (
        <div className="stack-sm" role="radiogroup" aria-label="المشتريات المنتظرة">
          {data.map((x) => (
            <label key={x.purchaseId} className="picked" style={{ cursor: 'pointer', alignItems: 'flex-start', outline: x.purchaseId === purchaseId ? '2px solid var(--gold)' : undefined }}>
              <input type="radio" name="purchase" checked={x.purchaseId === purchaseId} onChange={() => pick(x)} style={{ marginTop: 6 }} />
              <div className="grow">
                <div className="row-nowrap" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
                  <Ref>{x.ref}</Ref> <StatusBadge map={PURCHASE_STATUS} value={x.status} /> <span>{x.supplierName}</span>
                </div>
                <div className="small muted">
                  {x.supplierTrackingRef && <code className="ltr">{x.supplierTrackingRef}</code>} {x.expectedArrivalAt && <>· المتوقع {fmtDate(x.expectedArrivalAt)}</>} · {fmtNum(x.items.length)} بند
                </div>
              </div>
            </label>
          ))}
        </div>
      )}
      {chosen && (
        <div className="table-wrap">
          <table className="table stackable">
            <thead><tr><th>البند</th><th>الطلب</th><th className="end">المتبقي</th><th style={{ width: 120 }}>وصل في الصندوق</th></tr></thead>
            <tbody>
              {chosen.items.map((i) => (
                <tr key={i.orderItemId}>
                  <td data-label="البند">{i.name}</td>
                  <td data-label="الطلب"><Ref>{i.orderRef}</Ref></td>
                  <td data-label="المتبقي" className="end num">{fmtNum(i.remaining)}</td>
                  <td data-label="وصل"><NumberInput aria-label={`الكمية الواصلة من ${i.name}`} value={qty[i.orderItemId] ?? '0'} onChange={(v) => onChange({ purchaseId, qty: { ...qty, [i.orderItemId]: v } })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const measureFields = (): FieldDef[] => [
  { name: 'weightKg', label: 'الوزن (كغ)', type: 'number' },
  { name: 'lengthCm', label: 'الطول (سم)', type: 'number' },
  { name: 'widthCm', label: 'العرض (سم)', type: 'number' },
  { name: 'heightCm', label: 'الارتفاع (سم)', type: 'number' },
];
const num = (v: unknown) => (v === '' || v === undefined || v === null ? null : normalizeNumberInput(String(v)));

function ReceiveDialog({ onClose, onDone }: { onClose: () => void; onDone: (r: { id: string; code: string; needsMatching: boolean }) => void }) {
  const s = useSession();
  const toast = useToast();
  const { confirm } = useConfirm();
  const wh = useWarehouseOptions(true);
  const [idem] = useState(() => newKey('recv'));
  const mine = s.me.scopes.warehouseIds;
  const warehouses = wh.rows.filter((w) => w.is_active !== false && (s.can('warehouse.view_all') || mine.includes(w.id)) && w.kind !== 'destination');
  const fields: FieldDef[] = [
    { name: 'warehouseId', label: 'مستودع الاستلام', type: 'select', required: true, options: warehouses.map((w) => ({ value: w.id, label: w.name })) },
    { name: 'shippingMethod', label: 'طريقة الشحن', type: 'select', required: true, options: optionsOf(SHIPPING_METHOD_LONG) },
    { name: 'supplierTrackingRef', label: 'رقم تتبع المورد (امسحه أو اكتبه)', type: 'text', ltr: true, span: 2, hint: 'عند كتابته تُعرض المشتريات المطابقة له تلقائياً' },
    { name: 'allowDuplicate', label: 'هذا صندوق آخر بنفس رقم التتبع (السماح بالتكرار)', type: 'checkbox', span: 2 },
    ...measureFields(),
    { name: 'isDamaged', label: 'الطرد تالف أو به ضرر ظاهر', type: 'checkbox', span: 2 },
    { name: 'damageNotes', label: 'وصف الضرر', type: 'textarea', span: 2, when: (v) => !!v.isDamaged },
    { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
  ];
  return (
    <FormModal
      open
      size="wide"
      title="استلام طرد في المستودع"
      description="يُولَّد رمز الطرد تلقائياً ويُسجَّل أنك الحامل الحالي له. يمكنك طباعة الملصق بعد الحفظ."
      onClose={onClose}
      initial={{
        warehouseId: warehouses.length === 1 ? warehouses[0].id : '', shippingMethod: 'fast', supplierTrackingRef: '', allowDuplicate: false, weightKg: '', lengthCm: '', widthCm: '', heightCm: '',
        isDamaged: false, damageNotes: '', notes: '', purchaseId: '', qty: {} as Record<string, string>, photo: null as UploadedFile | null,
      }}
      fields={fields}
      validate={(v) => {
        for (const [k, x] of Object.entries(v.qty as Record<string, string>)) {
          const n = parseInt(String(x));
          if (String(x).trim() !== '' && !(n >= 0)) return `كمية غير صالحة (${k.slice(0, 6)}…)`;
        }
        return null;
      }}
      onSubmit={async (v) => {
        const items = Object.entries(v.qty as Record<string, string>)
          .map(([orderItemId, q]) => ({ orderItemId, qty: parseInt(String(q)) || 0 }))
          .filter((i) => i.qty > 0);
        if (v.purchaseId && !items.length) throw new Error('حدّد كمية واصلة لبند واحد على الأقل، أو ألغِ اختيار عملية الشراء.');
        const r = await api.post<{ id: string; code: string; needsMatching: boolean }>(
          '/packages/receive',
          {
            warehouseId: v.warehouseId, shippingMethod: v.shippingMethod, supplierTrackingRef: v.supplierTrackingRef || null, allowDuplicate: !!v.allowDuplicate,
            weightKg: num(v.weightKg), lengthCm: num(v.lengthCm), widthCm: num(v.widthCm), heightCm: num(v.heightCm),
            isDamaged: !!v.isDamaged, damageNotes: v.isDamaged ? v.damageNotes || null : null, notes: v.notes || null,
            purchaseId: v.purchaseId || null, items: items.length ? items : undefined, photoAttachmentId: (v.photo as UploadedFile | null)?.id ?? null,
          },
          { idem },
        );
        toast.ok(r.needsMatching ? `سُجّل الطرد ${r.code} وهو بحاجة لمطابقة` : `سُجّل الطرد ${r.code}`);
        if (s.can('packages.label') && (await confirm({ title: `طباعة ملصق ${r.code}؟`, message: 'يُفتح ملف PDF بباركود Code 128 ورمز QR جاهز للطباعة.', confirmLabel: 'طباعة الملصق' }))) {
          try {
            await openLabels([r.id]);
          } catch (e) {
            toast.err(errMessage(e));
          }
        }
        onDone(r);
      }}
    >
      {(v, set) => (
        <div className="stack" style={{ marginTop: '.8rem' }}>
          <AttachmentField label="صورة الطرد" kind="package_photo" value={v.photo as UploadedFile | null} onChange={(x) => set({ photo: x })} camera hint="تُلتقط بكاميرا الجوال مباشرة — مفيدة لإثبات حالة الطرد عند الوصول" />
          <ExpectedPicker trackingRef={String(v.supplierTrackingRef ?? '')} warehouseId={String(v.warehouseId ?? '')} purchaseId={String(v.purchaseId ?? '')} qty={v.qty as Record<string, string>} onChange={(p) => set(p)} />
        </div>
      )}
    </FormModal>
  );
}

// ───────────────────────────── transitions / labels ─────────────────────────────
function TransitionDialog({ ids, onClose, onDone, only }: { ids: string[]; onClose: () => void; onDone: () => void; only?: string[] }) {
  const toast = useToast();
  const wh = useWarehouseOptions(true);
  const [idem] = useState(() => newKey('mv'));
  const targets = (only ?? MANUAL_TARGETS).filter((t) => MANUAL_TARGETS.includes(t));
  return (
    <FormModal
      open
      title={`نقل ${fmtNum(ids.length)} طرد إلى حالة جديدة`}
      description="يُسجَّل لكل طرد حركة مخزون باسمك. لا يُسمح بالانتقالات غير المنطقية (مثلاً من «وصل مستودع المنشأ» إلى «جاهز للتسليم»)."
      onClose={onClose}
      initial={{ to: targets[0] ?? '', toWarehouseId: '', note: '' }}
      fields={[
        { name: 'to', label: 'الحالة الجديدة', type: 'select', required: true, options: targets.map((t) => ({ value: t, label: PACKAGE_STATUS[t]?.label ?? t })) },
        { name: 'toWarehouseId', label: 'مستودع الوصول', type: 'select', required: true, options: wh.options.filter((o) => o.value), when: (v) => v.to === 'destination_received', hint: 'الطرد القادم من الشحن الدولي لا يملك مستودعاً بعد' },
        { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2 },
      ]}
      onSubmit={async (v) => {
        const r = await api.post<{ changed: string[]; skipped: string[] }>('/packages/transition', { ids, to: v.to, toWarehouseId: v.toWarehouseId || null, note: v.note || null }, { idem });
        toast.ok(`نُقل ${fmtNum(r.changed.length)} طرد${r.skipped.length ? ` · ${fmtNum(r.skipped.length)} كان بالحالة نفسها` : ''}`);
        onDone();
      }}
    />
  );
}

function LabelsDialog({ ids, onClose, onDone }: { ids: string[]; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const toast = useToast();
  const withCustomer = s.can('packages.label_customer') && !!s.cfg['labels.allow_customer_info'];
  return (
    <FormModal
      open
      title={`طباعة ${fmtNum(ids.length)} ملصق`}
      description="ملصق PDF بباركود Code 128 ورمز QR حقيقيين وعبارة AS GROUP. لا يُطبع اسم العميل أو هاتفه إلا بصلاحية وسبب مسجَّل."
      submitLabel="إنشاء الملصقات"
      onClose={onClose}
      initial={{ includeCustomer: false, reason: '' }}
      fields={
        withCustomer
          ? [
              { name: 'includeCustomer', label: 'طباعة اسم العميل وهاتفه على الملصق', type: 'checkbox', span: 2 },
              { name: 'reason', label: 'الحاجة التشغيلية (تُسجَّل في سجل العمليات)', type: 'text', span: 2, required: true, when: (v) => !!v.includeCustomer },
            ]
          : []
      }
      onSubmit={async (v) => {
        const n = await openLabels(ids, v.includeCustomer ? { includeCustomer: true, reason: String(v.reason) } : {});
        toast.ok(`أُنشئ ملف يحوي ${fmtNum(n)} ملصق`);
        onDone();
      }}
    />
  );
}

// ───────────────────────────── package detail ─────────────────────────────
export function PackageDialog({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged?: () => void }) {
  const s = useSession();
  const m = useMutation();
  const toast = useToast();
  const { askReason } = useConfirm();
  const { data, loading, error, reload } = useApi<{ package: any; items: any[]; movements: any[]; shipments: any[]; nextStatuses: string[] }>(`/packages/${id}`);
  const editDlg = useDisclosure();
  const matchDlg = useDisclosure();
  const moveDlg = useDisclosure<string>();
  const lossDlg = useDisclosure<any>();
  const foundDlg = useDisclosure<any>();
  const changed = () => {
    reload();
    onChanged?.();
  };
  const p = data?.package;
  const targets = (data?.nextStatuses ?? []).filter((t) => MANUAL_TARGETS.includes(t));
  const canMove = s.canAny('warehouse.move', 'warehouse.scan', 'shipments.manage');
  const canEdit = s.canAny('warehouse.receive', 'warehouse.move');
  const canManage = s.can('warehouse.manage') || s.can('exceptions.manage');

  return (
    <>
      <Modal open onClose={onClose} size="xl" title={p ? `الطرد ${p.code}` : 'الطرد'} footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}>
        {loading && <Loading />}
        {error && <ErrorState error={error} onRetry={reload} />}
        {data && p && (
          <div className="stack">
            <div className="row-nowrap" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
              <StatusBadge map={PACKAGE_STATUS} value={p.status} />
              {p.needs_matching && <Badge tone="amber">بحاجة لمطابقة</Badge>}
              {p.is_damaged && <Badge tone="red">تالف</Badge>}
              <span className="grow" />
              {s.can('packages.label') && (
                <button type="button" className="btn btn-sm" onClick={() => m.run(() => openLabels([id]), { after: reload })}>
                  <Icon name="print" size={14} /> طباعة الملصق
                </button>
              )}
              {canEdit && p.status !== 'cancelled' && <button type="button" className="btn btn-sm" onClick={() => editDlg.open()}><Icon name="edit" size={14} /> القياسات والملاحظات</button>}
              {p.needs_matching && s.can('warehouse.receive') && <button type="button" className="btn btn-sm btn-primary" onClick={() => matchDlg.open()}><Icon name="link" size={14} /> ربط بطلبات</button>}
              {s.can('warehouse.manage') && ['origin_received', 'preparing'].includes(p.status) && !data.shipments.some((x) => x.active) && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={async () => {
                    const reason = await askReason({ title: 'إلغاء الطرد', message: 'للإدخال الخاطئ فقط. تعود كمياته إلى «بانتظار الاستلام».', confirmLabel: 'إلغاء الطرد', danger: true });
                    if (reason !== null) await m.run(() => api.post(`/packages/${id}/cancel`, { reason }), { ok: 'أُلغي الطرد', after: changed });
                  }}
                >
                  إلغاء الطرد
                </button>
              )}
            </div>
            {canMove && targets.length > 0 && (
              <div className="row-nowrap" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
                <span className="muted small">نقل إلى:</span>
                {targets.map((t) => (
                  <button key={t} type="button" className="btn btn-sm" onClick={() => moveDlg.open(t)}>{PACKAGE_STATUS[t]?.label ?? t}</button>
                ))}
              </div>
            )}
            <KV
              cols={2}
              rows={[
                ['المستودع', p.warehouse_name ?? 'في الطريق'],
                ['الحامل الحالي', p.holder_name ?? '—'],
                ['طريقة الشحن', label(SHIPPING_METHOD_LONG, p.shipping_method)],
                ['تتبع المورد', p.supplier_tracking_ref ? <code key="t" className="ltr">{p.supplier_tracking_ref}</code> : '—'],
                ['الوزن', p.weight_kg ? `${fmtNum(p.weight_kg, 2)} كغ` : '—'],
                ['الوزن الحجمي', p.volumetric_kg ? `${fmtNum(p.volumetric_kg, 2)} كغ` : '—'],
                ['الأبعاد', p.length_cm && p.width_cm && p.height_cm ? <span key="d" className="num ltr">{fmtNum(p.length_cm, 1)} × {fmtNum(p.width_cm, 1)} × {fmtNum(p.height_cm, 1)} سم</span> : '—'],
                ['استُلم', fmtDateTime(p.received_at)],
                ['آخر طباعة للملصق', p.label_printed_at ? fmtDateTime(p.label_printed_at) : 'لم يُطبع بعد'],
                ['ملاحظات', [p.notes, p.damage_notes].filter(Boolean).join(' — ') || '—'],
              ]}
            />
            <Card>
              <AttachmentList entityType="packages" entityId={id} kinds={['package_photo', 'document', 'other']} defaultKind="package_photo" canUpload={canEdit && p.status !== 'cancelled'} canDelete={canEdit} camera title="صور وملفات الطرد" />
            </Card>
            <Card title="المحتويات" pad={false}>
              {data.items.length === 0 ? (
                <Empty title="لا توجد بنود مرتبطة بعد" hint={p.needs_matching ? 'اربط الطرد بطلبات ليتحرك مع طلباتها.' : undefined} icon="box" />
              ) : (
                <div className="table-wrap">
                  <table className="table stackable">
                    <thead><tr><th>البند</th><th>الطلب</th><th className="end">الكمية</th><th className="end">سُلّم</th><th className="end">ناقص</th><th className="end">مفقود</th><th /></tr></thead>
                    <tbody>
                      {data.items.map((i) => (
                        <tr key={i.id}>
                          <td data-label="البند">{i.name}</td>
                          <td data-label="الطلب"><Link href={`/app/orders/${i.order_id}`}><Ref>{i.order_ref}</Ref></Link></td>
                          <td data-label="الكمية" className="end num">{fmtNum(i.qty)}</td>
                          <td data-label="سُلّم" className="end num">{fmtNum(i.qty_delivered)}</td>
                          <td data-label="ناقص" className="end num">{i.qty_missing ? <Badge tone="amber">{fmtNum(i.qty_missing)}</Badge> : '0'}</td>
                          <td data-label="مفقود" className="end num">{i.qty_lost ? <Badge tone="red">{fmtNum(i.qty_lost)}</Badge> : '0'}</td>
                          <td className="end">
                            {canManage && (
                              <MenuButton
                                label="خيارات"
                                iconOnly
                                small
                                items={[
                                  { label: 'تأكيد فقدان كمية…', icon: 'alert', danger: true, hidden: i.qty - i.qty_delivered - i.qty_returned - i.qty_lost <= 0, onClick: () => lossDlg.open(i) },
                                  { label: 'تم العثور على كمية…', icon: 'ok', hidden: !(i.qty_lost > 0 || i.qty_missing > 0), onClick: () => foundDlg.open(i) },
                                ]}
                              />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
            {data.shipments.length > 0 && (
              <Card title="الشحنات">
                <div className="row-nowrap" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
                  {data.shipments.map((x) => (
                    <Link key={x.id} href={`/app/shipments/${x.id}`} className="btn btn-sm"><Ref>{x.ref}</Ref> {!x.active && <Badge tone="gray">أُزيل</Badge>}</Link>
                  ))}
                </div>
              </Card>
            )}
            <Card title="سجل الحركة" pad={false}>
              <div className="table-wrap">
                <table className="table stackable">
                  <thead><tr><th>الوقت</th><th>الحركة</th><th>من ← إلى</th><th>بواسطة</th><th>ملاحظة</th></tr></thead>
                  <tbody>
                    {[...data.movements].reverse().map((x) => (
                      <tr key={x.id}>
                        <td data-label="الوقت" className="num nowrap">{fmtDateTime(x.occurred_at)}</td>
                        <td data-label="الحركة">{label(MOVEMENT_TYPE, x.movement_type)}</td>
                        <td data-label="من ← إلى" className="small">{[x.from_status && PACKAGE_STATUS[x.from_status]?.label, x.to_status && PACKAGE_STATUS[x.to_status]?.label].filter(Boolean).join(' ← ') || '—'}{x.to_wh ? ` · ${x.to_wh}` : ''}</td>
                        <td data-label="بواسطة">{x.actor_name ?? 'النظام'}</td>
                        <td data-label="ملاحظة" className="small">{x.note ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        )}
      </Modal>
      {p && (
        <>
          <FormModal
            open={editDlg.isOpen}
            title={`القياسات والملاحظات — ${p.code}`}
            description="يُحسب الوزن الحجمي تلقائياً من الأبعاد حسب المعامل المضبوط في الإعدادات."
            onClose={editDlg.close}
            initial={{
              weightKg: p.weight_kg ?? '', lengthCm: p.length_cm ?? '', widthCm: p.width_cm ?? '', heightCm: p.height_cm ?? '', shippingMethod: p.shipping_method,
              isDamaged: !!p.is_damaged, damageNotes: p.damage_notes ?? '', notes: p.notes ?? '',
            }}
            fields={[
              ...measureFields(),
              { name: 'shippingMethod', label: 'طريقة الشحن', type: 'select', required: true, options: optionsOf(SHIPPING_METHOD_LONG) },
              { name: 'isDamaged', label: 'الطرد تالف', type: 'checkbox', span: 2 },
              { name: 'damageNotes', label: 'وصف الضرر', type: 'textarea', span: 2, when: (v) => !!v.isDamaged },
              { name: 'notes', label: 'ملاحظات', type: 'textarea', span: 2 },
            ]}
            onSubmit={async (v) => {
              await api.patch(`/packages/${id}`, {
                weightKg: num(v.weightKg), lengthCm: num(v.lengthCm), widthCm: num(v.widthCm), heightCm: num(v.heightCm), shippingMethod: v.shippingMethod,
                isDamaged: !!v.isDamaged, damageNotes: v.isDamaged ? v.damageNotes || null : null, notes: v.notes || null, expectedVersion: p.version,
              });
              changed();
            }}
          />
          {matchDlg.isOpen && <MatchDialog packageId={id} warehouseId={p.warehouse_id} onClose={matchDlg.close} onDone={changed} />}
          {moveDlg.value && <TransitionDialog ids={[id]} only={[moveDlg.value]} onClose={moveDlg.close} onDone={changed} />}
          <FormModal
            open={lossDlg.isOpen}
            title={`تأكيد فقدان «${lossDlg.value?.name ?? ''}»`}
            description="خسارة موثّقة تُسجَّل في سجل العمليات وتؤثر على ربح الطلب. لا يمكن التراجع إلا بتسجيل «تم العثور».‏"
            danger
            submitLabel="تأكيد الفقدان"
            onClose={lossDlg.close}
            initial={{ qty: '1', reason: '', lossUsd: '' }}
            fields={[
              { name: 'qty', label: 'الكمية المفقودة', type: 'number', required: true },
              ...(s.can('orders.view_costs') ? ([{ name: 'lossUsd', label: 'قيمة الخسارة بالدولار (اختياري — الافتراضي تكلفة البند)', type: 'number', span: 2 }] as FieldDef[]) : []),
              { name: 'reason', label: 'سبب/تفاصيل الفقدان', type: 'textarea', required: true, span: 2 },
            ]}
            onSubmit={async (v) => {
              await api.post(`/package-items/${lossDlg.value.id}/confirm-loss`, { qty: parseInt(String(v.qty)), reason: v.reason, lossUsd: v.lossUsd ? normalizeNumberInput(String(v.lossUsd)) : undefined });
              toast.ok('سُجّل الفقدان');
              changed();
            }}
          />
          <FormModal
            open={foundDlg.isOpen}
            title={`تم العثور على «${foundDlg.value?.name ?? ''}»`}
            onClose={foundDlg.close}
            initial={{ qty: '1', note: '' }}
            fields={[
              { name: 'qty', label: 'الكمية التي عُثر عليها', type: 'number', required: true },
              { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2 },
            ]}
            onSubmit={async (v) => {
              await api.post(`/package-items/${foundDlg.value.id}/mark-found`, { qty: parseInt(String(v.qty)), note: v.note || null });
              toast.ok('سُجّل العثور على الكمية');
              changed();
            }}
          />
        </>
      )}
    </>
  );
}

function MatchDialog({ packageId, warehouseId, onClose, onDone }: { packageId: string; warehouseId: string | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const initial = useMemo(() => ({ purchaseId: '', qty: {} as Record<string, string> }), []);
  return (
    <FormModal
      open
      size="wide"
      title="ربط الطرد بالطلبات"
      description="اختر عملية الشراء وحدّد الكمية الموجودة داخل هذا الطرد من كل بند."
      submitLabel="ربط الطرد"
      onClose={onClose}
      initial={initial}
      fields={[]}
      validate={(v) => (Object.values(v.qty as Record<string, string>).some((q) => parseInt(String(q)) > 0) ? null : 'حدّد كمية واحدة على الأقل')}
      onSubmit={async (v) => {
        const items = Object.entries(v.qty as Record<string, string>).map(([orderItemId, q]) => ({ orderItemId, qty: parseInt(String(q)) || 0 })).filter((i) => i.qty > 0);
        await api.post(`/packages/${packageId}/match`, { items, purchaseId: v.purchaseId || null });
        toast.ok('رُبط الطرد بالطلبات');
        onDone();
      }}
    >
      {(v, set) => <ExpectedPicker trackingRef="" warehouseId={warehouseId ?? ''} purchaseId={String(v.purchaseId)} qty={v.qty as Record<string, string>} onChange={(p) => set(p)} />}
    </FormModal>
  );
}
