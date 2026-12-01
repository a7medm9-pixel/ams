'use client';
import { useState } from 'react';
import { api } from '@/ui/api';
import { FormModal, useMutation } from '@/ui/forms';
import { fmtDate, fmtDateTime, fmtNum } from '@/ui/format';
import { useApi, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Badge, Empty, ErrorState, Loading, MenuButton, PageHead, Ref, RefList, StatusBadge, Tabs } from '@/ui/kit';
import { COUNTRY, MOVEMENT_TYPE, PACKAGE_STATUS, WAREHOUSE_KIND, flag, label, optionsOf } from '@/ui/labels';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';
import { PackageDialog } from './packages';

interface Summary {
  id: string; code: string; name: string; country: string; city: string | null; address: string | null; kind: string; is_active: boolean;
  packages: number; units: number; needs_matching: number; damaged: number; ready: number; oldest_at: string | null; with_courier: number;
}
interface HeldRow { id: string; code: string; status: string; units: number; weight_kg: string | null; is_damaged: boolean; needs_matching: boolean; received_at: string; order_refs: string | null; shipment_ref: string | null; warehouse_name: string | null }
interface MoveRow {
  id: number; movement_type: string; from_status: string | null; to_status: string | null; occurred_at: string; note: string | null; package_id: string; package_code: string;
  shipment_ref: string | null; actor_name: string | null; holder_name: string | null; from_wh: string | null; to_wh: string | null;
}
type Tab = 'holdings' | 'movements';
const HELD = ['origin_received', 'preparing', 'destination_received', 'ready_for_delivery', 'returned'];

export function WarehousesView() {
  const s = useSession();
  const u = useUrlParams();
  const selected = u.get('wh') || '';
  const tab = (u.get('tab') as Tab) || 'holdings';
  const [showInactive, setShowInactive] = useState(false);
  const canManage = s.can('warehouse.manage');
  const { data, error, loading, reload } = useApi<Summary[]>('/warehouses/summary', { includeInactive: showInactive || undefined });
  const editDlg = useDisclosure<Partial<Summary>>();
  const pkgDlg = useDisclosure<string>();
  const [refreshKey, setRefreshKey] = useState(0);
  const refreshAll = () => {
    reload();
    setRefreshKey((k) => k + 1);
  };
  const current = data?.find((w) => w.id === selected);

  const heldFilters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: HELD.map((k) => ({ value: k, label: PACKAGE_STATUS[k]?.label ?? k })) },
    { type: 'check', name: 'needsMatching', label: 'بحاجة لمطابقة' },
  ];
  const heldCols: Col<HeldRow>[] = [
    {
      key: 'code', header: 'الطرد', primary: true, nowrap: true,
      cell: (r) => (
        <div>
          <span className="row-nowrap">
            <button type="button" className="link-btn" onClick={() => pkgDlg.open(r.id)}><Ref>{r.code}</Ref></button>
            {r.is_damaged && <span title="تالف" style={{ color: 'var(--red)' }}><Icon name="alert" size={15} /></span>}
            {r.needs_matching && <Badge tone="amber">بحاجة لمطابقة</Badge>}
          </span>
          {r.order_refs && <div className="muted tiny"><RefList value={r.order_refs} /></div>}
        </div>
      ),
    },
    { key: 'status', header: 'الحالة', cell: (r) => <StatusBadge map={PACKAGE_STATUS} value={r.status} /> },
    ...(selected ? [] : ([{ key: 'wh', header: 'المستودع', nowrap: true, cell: (r: HeldRow) => r.warehouse_name ?? '—' }] as Col<HeldRow>[])),
    { key: 'units', header: 'القطع', align: 'end', cell: (r) => <span className="num">{fmtNum(r.units)}</span> },
    { key: 'kg', header: 'الوزن', align: 'end', nowrap: true, hideOnMobile: true, cell: (r) => (r.weight_kg ? <span className="num">{fmtNum(r.weight_kg, 2)} كغ</span> : '—') },
    { key: 'ship', header: 'الشحنة', nowrap: true, hideOnMobile: true, cell: (r) => (r.shipment_ref ? <Ref>{r.shipment_ref}</Ref> : '—') },
    { key: 'recv', header: 'منذ', nowrap: true, hideOnMobile: true, sort: 'received', cell: (r) => <span className="num">{fmtDate(r.received_at)}</span> },
  ];
  const moveFilters: FilterDef[] = [
    { type: 'select', name: 'type', label: 'نوع الحركة', all: 'كل الحركات', options: optionsOf(MOVEMENT_TYPE) },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];
  const moveCols: Col<MoveRow>[] = [
    { key: 'at', header: 'الوقت', primary: true, nowrap: true, cell: (r) => <span className="num">{fmtDateTime(r.occurred_at)}</span> },
    { key: 'pkg', header: 'الطرد', nowrap: true, cell: (r) => <button type="button" className="link-btn" onClick={() => pkgDlg.open(r.package_id)}><Ref>{r.package_code}</Ref></button> },
    { key: 'type', header: 'الحركة', nowrap: true, cell: (r) => <Badge tone="gray">{label(MOVEMENT_TYPE, r.movement_type)}</Badge> },
    {
      key: 'route', header: 'المسار', nowrap: true,
      cell: (r) => {
        const place = r.from_wh && r.to_wh && r.from_wh === r.to_wh ? r.to_wh : `${r.from_wh ?? (r.movement_type === 'receive' ? 'خارجي' : 'في الطريق')} ← ${r.to_wh ?? (r.movement_type === 'dispatch' ? 'في الطريق' : '—')}`;
        return (
          <div>
            <div className="small">{place}</div>
            {r.to_status && <div className="muted tiny">{r.from_status ? `${PACKAGE_STATUS[r.from_status]?.label ?? r.from_status} ← ` : ''}{PACKAGE_STATUS[r.to_status]?.label ?? r.to_status}</div>}
          </div>
        );
      },
    },
    { key: 'who', header: 'بواسطة', hideOnMobile: true, nowrap: true, cell: (r) => r.actor_name ?? '—' },
    { key: 'ship', header: 'الشحنة', hideOnMobile: true, nowrap: true, cell: (r) => (r.shipment_ref ? <Ref>{r.shipment_ref}</Ref> : '—') },
    { key: 'note', header: 'ملاحظة', hideOnMobile: true, cell: (r) => (r.note ? <span className="small muted trunc" title={r.note}>{r.note}</span> : '') },
  ];

  return (
    <>
      <PageHead
        title="المستودعات"
        sub="ما يوجد فعلياً في كل مستودع الآن، وكل حركة سُجّلت مع من نفّذها."
        actions={
          <>
            {canManage && (
              <label className="check small">
                <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
                <span>إظهار المعطّلة</span>
              </label>
            )}
            {canManage && <button type="button" className="btn btn-primary" onClick={() => editDlg.open({})}><Icon name="plus" size={16} /> مستودع جديد</button>}
          </>
        }
      />
      {loading && !data && <Loading />}
      {error && !data && <ErrorState error={error} onRetry={reload} />}
      {data && data.length === 0 && <Empty title="لا توجد مستودعات مُسندة إليك" hint="اطلب من الإدارة إسناد مستودع إلى حسابك." icon="warehouse" />}
      {data && data.length > 0 && (
        <div className="grid grid-auto" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(225px, 1fr))' }}>
          {data.length > 1 && (
            <button type="button" className={`wh-card${selected ? '' : ' active'}`} onClick={() => u.set({ wh: '', page: '' })} aria-pressed={!selected}>
              <div className="wh-title">كل المستودعات</div>
              <div className="wh-big num">{fmtNum(data.reduce((n, w) => n + w.packages, 0))}</div>
              <div className="muted small">طرد موجود · {fmtNum(data.reduce((n, w) => n + w.units, 0))} قطعة</div>
            </button>
          )}
          {data.map((w) => (
            <div key={w.id} className={`wh-card${selected === w.id ? ' active' : ''}${w.is_active ? '' : ' inactive'}`}>
              <button type="button" className="wh-hit" onClick={() => u.set({ wh: w.id, page: '' })} aria-pressed={selected === w.id} aria-label={`عرض ${w.name}`} />
              <div className="row-nowrap" style={{ justifyContent: 'space-between' }}>
                <div className="wh-title">{flag(w.country)} {w.name} <span className="faint small ltr">{w.code}</span></div>
                {canManage && (
                  <MenuButton
                    label="خيارات المستودع"
                    iconOnly
                    small
                    items={[
                      { label: 'تعديل', icon: 'edit', onClick: () => editDlg.open(w) },
                      {
                        label: w.is_active ? 'تعطيل' : 'تفعيل', icon: w.is_active ? 'pause' : 'play',
                        onClick: async () => {
                          await api.put(`/warehouses/${w.id}`, { code: w.code, name: w.name, country: w.country, city: w.city, address: w.address, kind: w.kind, isActive: !w.is_active });
                          refreshAll();
                        },
                      },
                    ]}
                  />
                )}
              </div>
              <div className="muted small">{WAREHOUSE_KIND[w.kind] ?? w.kind} · {COUNTRY[w.country] ?? w.country}{w.city ? ` · ${w.city}` : ''}{w.is_active ? '' : ' · معطّل'}</div>
              <div className="wh-big num">{fmtNum(w.packages)}</div>
              <div className="muted small">طرد موجود · {fmtNum(w.units)} قطعة</div>
              <div className="row" style={{ flexWrap: 'wrap', gap: '.35rem', marginTop: '.5rem' }}>
                {w.ready > 0 && <Badge tone="gold">{fmtNum(w.ready)} جاهز للتسليم</Badge>}
                {w.with_courier > 0 && <Badge tone="blue">{fmtNum(w.with_courier)} مع المندوب</Badge>}
                {w.needs_matching > 0 && <Badge tone="amber">{fmtNum(w.needs_matching)} بحاجة لمطابقة</Badge>}
                {w.damaged > 0 && <Badge tone="red">{fmtNum(w.damaged)} تالف</Badge>}
              </div>
              {w.oldest_at && <div className="faint tiny" style={{ marginTop: '.4rem' }}>أقدم طرد موجود منذ {fmtDate(w.oldest_at)}</div>}
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: '1.25rem' }}>
        <Tabs<Tab>
          label="أقسام المستودع"
          value={tab}
          onChange={(k) => u.set({ tab: k === 'holdings' ? '' : k, page: '' })}
          tabs={[
            { key: 'holdings', label: current ? `الموجودات في ${current.name}` : 'الموجودات' },
            { key: 'movements', label: 'سجل الحركة' },
          ]}
        />
        <div style={{ marginTop: '1rem' }}>
          {tab === 'holdings' && (
            <DataTable<HeldRow>
              path="/packages"
              columns={heldCols}
              rowKey={(r) => r.id}
              filters={heldFilters}
              fixedQuery={{ held: true, warehouseId: selected || undefined }}
              defaultSort={{ sort: 'received', dir: 'asc' }}
              search="ابحث برمز الطرد أو رقم الطلب"
              refreshKey={refreshKey}
              emptyTitle="لا توجد طرود في هذا المستودع"
              emptyHint="تظهر هنا الطرود الموجودة فعلياً داخل المستودع (غير المسلّمة وغير الجارية في الطريق)."
            />
          )}
          {tab === 'movements' && (
            <DataTable<MoveRow>
              path="/inventory/movements"
              columns={moveCols}
              rowKey={(r) => String(r.id)}
              filters={moveFilters}
              fixedQuery={{ warehouseId: selected || undefined }}
              search="ابحث برمز الطرد"
              refreshKey={refreshKey}
              emptyTitle="لا توجد حركات"
              emptyHint="تُسجَّل كل حركة طرد (استلام، تجهيز، شحن، وصول، تسليم) هنا مع منفّذها."
            />
          )}
        </div>
      </div>
      {pkgDlg.value && <PackageDialog id={pkgDlg.value} onClose={pkgDlg.close} onChanged={refreshAll} />}
      {editDlg.isOpen && <WarehouseDialog w={editDlg.value ?? {}} onClose={editDlg.close} onSaved={refreshAll} />}
    </>
  );
}

function WarehouseDialog({ w, onClose, onSaved }: { w: Partial<Summary>; onClose: () => void; onSaved: () => void }) {
  const edit = !!w.id;
  const m = useMutation();
  void m;
  return (
    <FormModal
      open
      title={edit ? `تعديل المستودع — ${w.name}` : 'مستودع جديد'}
      description="رمز المستودع يظهر في الملصقات وسجل الحركة (أحرف كبيرة وأرقام و - فقط)."
      onClose={onClose}
      initial={{ code: w.code ?? '', name: w.name ?? '', country: w.country ?? 'SY', city: w.city ?? '', address: w.address ?? '', kind: w.kind ?? 'destination', isActive: w.is_active ?? true }}
      fields={[
        { name: 'code', label: 'الرمز', type: 'text', required: true, ltr: true, hint: 'مثال: WH-DXB' },
        { name: 'name', label: 'الاسم', type: 'text', required: true },
        { name: 'country', label: 'البلد', type: 'select', required: true, options: optionsOf(COUNTRY) },
        { name: 'kind', label: 'النوع', type: 'select', required: true, options: optionsOf(WAREHOUSE_KIND) },
        { name: 'city', label: 'المدينة', type: 'text' },
        { name: 'address', label: 'العنوان', type: 'text' },
        ...(edit ? ([{ name: 'isActive', label: 'مفعّل', type: 'checkbox', span: 2 }] as const) : []),
      ]}
      onSubmit={async (v) => {
        const payload = { code: String(v.code).toUpperCase(), name: v.name, country: v.country, kind: v.kind, city: v.city || null, address: v.address || null, ...(edit ? { isActive: !!v.isActive } : {}) };
        if (edit) await api.put(`/warehouses/${w.id}`, payload);
        else await api.post('/warehouses', payload);
        onSaved();
      }}
    />
  );
}
