'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api } from '@/ui/api';
import { CustomerPicker, type CustomerLite } from '@/ui/customer-picker';
import { Field, FormModal, useMutation, type FieldDef, type Opt } from '@/ui/forms';
import { fmtDate, fmtDateTime } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, Empty, ErrorState, KV, Loading, MenuButton, Num, PageHead, Phone, Ref, StatusBadge } from '@/ui/kit';
import { CLASSIFICATION, CONTACT_PREF, ORDER_STATUS, PAYMENT_STATUS, SERVICE_TYPE, SOURCE, label, optionsOf } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useUserOptions } from '@/ui/refs';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';

export interface CustomerRow {
  id: string; full_name: string; phone: string; whatsapp_phone: string | null; classification: string | null; marketing_consent: boolean;
  contact_preference: string; internal_notes: string | null; assigned_sales_id: string | null; source: string | null; version: number; created_at: string; order_count: number;
}

const CLASS_TONE: Record<string, 'gray' | 'gold' | 'violet'> = { individual: 'gray', vip: 'gold', wholesale: 'violet' };

function customerFields(o: { internal: boolean; sources: string[]; sales: Opt[] }): FieldDef[] {
  return [
    { name: 'fullName', label: 'الاسم الكامل', type: 'text', required: true },
    { name: 'phone', label: 'رقم الهاتف', type: 'phone', required: true, hint: 'يُحفظ بصيغة دولية موحّدة ولا يُسمح بتكراره' },
    { name: 'whatsappPhone', label: 'رقم واتساب (إن اختلف عن الهاتف)', type: 'phone' },
    { name: 'contactPreference', label: 'وسيلة التواصل المفضّلة', type: 'select', required: true, options: optionsOf(CONTACT_PREF) },
    ...(o.internal
      ? ([
          { name: 'classification', label: 'التصنيف', type: 'select', required: true, options: optionsOf(CLASSIFICATION) },
          { name: 'assignedSalesId', label: 'موظف المبيعات المسؤول', type: 'select', options: o.sales },
        ] as FieldDef[])
      : []),
    { name: 'source', label: 'المصدر', type: 'select', options: o.sources.map((x) => ({ value: x, label: label(SOURCE, x) })) },
    { name: 'marketingConsent', label: 'وافق العميل على استلام الرسائل التسويقية', type: 'checkbox', span: 2 },
    ...(o.internal ? ([{ name: 'internalNotes', label: 'ملاحظات داخلية (لا تظهر للعميل)', type: 'textarea', span: 2 }] as FieldDef[]) : []),
  ];
}

const body = (v: Record<string, any>, internal: boolean) => ({
  fullName: v.fullName,
  phone: v.phone,
  whatsappPhone: v.whatsappPhone || null,
  contactPreference: v.contactPreference,
  source: v.source || null,
  marketingConsent: !!v.marketingConsent,
  ...(internal ? { classification: v.classification, assignedSalesId: v.assignedSalesId || null, internalNotes: v.internalNotes || null } : {}),
});

// ───────────────────────────── list ─────────────────────────────
export function CustomersListView() {
  const s = useSession();
  const router = useRouter();
  const internal = s.can('customers.view_internal');
  const sales = useUserOptions('sales', internal && s.can('customers.edit'));
  const createDlg = useDisclosure();
  const dupDlg = useDisclosure();
  const [refreshKey, setRefreshKey] = useState(0);

  const filters: FilterDef[] = internal ? [{ type: 'select', name: 'classification', label: 'التصنيف', all: 'كل التصنيفات', options: optionsOf(CLASSIFICATION) }] : [];
  const columns: Col<CustomerRow>[] = [
    {
      key: 'name', header: 'العميل', sort: 'name', primary: true,
      cell: (r) => (
        <span className="row-nowrap">
          <strong>{r.full_name}</strong>
          {internal && r.classification && r.classification !== 'individual' && <Badge tone={CLASS_TONE[r.classification] ?? 'gray'}>{label(CLASSIFICATION, r.classification)}</Badge>}
        </span>
      ),
    },
    { key: 'phone', header: 'الهاتف', cell: (r) => <Phone v={r.phone} /> },
    { key: 'orders', header: 'الطلبات', sort: 'orders', align: 'end', cell: (r) => <Num v={r.order_count} /> },
    { key: 'source', header: 'المصدر', hideOnMobile: true, cell: (r) => (r.source ? label(SOURCE, r.source) : '—') },
    { key: 'created', header: 'أُضيف في', sort: 'created', hideOnMobile: true, nowrap: true, cell: (r) => <span className="num">{fmtDate(r.created_at)}</span> },
  ];

  return (
    <>
      <PageHead
        title="العملاء"
        sub="ملفات العملاء وعناوينهم وطلباتهم. يُمنع تكرار رقم الهاتف."
        actions={
          <>
            {s.can('customers.merge') && (
              <button type="button" className="btn" onClick={() => dupDlg.open()}>
                <Icon name="users" size={16} /> التكرارات المحتملة
              </button>
            )}
            {s.can('customers.edit') && (
              <button type="button" className="btn btn-primary" onClick={() => createDlg.open()}>
                <Icon name="plus" size={16} /> عميل جديد
              </button>
            )}
          </>
        }
      />
      <DataTable<CustomerRow>
        path="/customers"
        columns={columns}
        rowKey={(r) => r.id}
        rowHref={(r) => `/app/customers/${r.id}`}
        filters={filters}
        defaultSort={{ sort: 'created', dir: 'desc' }}
        search="ابحث باسم العميل أو رقم هاتفه"
        exportDataset="customers"
        refreshKey={refreshKey}
        emptyTitle="لا يوجد عملاء"
        emptyHint={s.can('customers.edit') ? 'أضف أول عميل، أو أنشئ طلباً جديداً وسيُنشأ العميل معه.' : undefined}
      />
      <FormModal
        open={createDlg.isOpen}
        title="عميل جديد"
        onClose={createDlg.close}
        initial={{ fullName: '', phone: '', whatsappPhone: '', contactPreference: 'whatsapp', classification: 'individual', assignedSalesId: '', source: '', marketingConsent: false, internalNotes: '' }}
        fields={customerFields({ internal, sources: s.list('orders.sources', ['whatsapp']), sales: sales.options })}
        onSubmit={async (v) => {
          const r = await api.post<{ id: string }>('/customers', body(v, internal));
          router.push(`/app/customers/${r.id}`);
        }}
      />
      {s.can('customers.merge') && <DuplicatesDialog open={dupDlg.isOpen} onClose={dupDlg.close} onMerged={() => setRefreshKey((k) => k + 1)} />}
    </>
  );
}

// ───────────────────────────── duplicates + merge ─────────────────────────────
interface DupRow { a_id: string; a_name: string; a_phone: string; b_id: string; b_name: string; b_phone: string }

function DuplicatesDialog({ open, onClose, onMerged }: { open: boolean; onClose: () => void; onMerged: () => void }) {
  const { data, loading, error, reload } = useApi<DupRow[]>(open ? '/customers/duplicates' : null);
  const merge = useDisclosure<{ source: { id: string; name: string }; target: CustomerLite }>();
  return (
    <>
      <Modal open={open} onClose={onClose} title="عملاء محتمل تكرارهم" size="wide" footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}>
        <p className="muted" style={{ marginTop: 0 }}>
          نقترح الأزواج التي يتطابق اسمها أو يتشابه آخر ثماني خانات من هاتفها. راجع كل زوج بنفسك قبل الدمج؛ الدمج لا يمكن التراجع عنه ويُسجَّل في سجل العمليات.
        </p>
        {loading && <Loading />}
        {error && <ErrorState error={error} onRetry={reload} />}
        {data && data.length === 0 && <Empty title="لا توجد تكرارات محتملة" icon="ok" />}
        {data && data.length > 0 && (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr><th>العميل الأول</th><th>العميل الثاني</th><th /></tr>
              </thead>
              <tbody>
                {data.map((d) => (
                  <tr key={`${d.a_id}-${d.b_id}`}>
                    <td data-label="العميل الأول"><Link href={`/app/customers/${d.a_id}`}><strong>{d.a_name}</strong></Link><br /><Phone v={d.a_phone} /></td>
                    <td data-label="العميل الثاني"><Link href={`/app/customers/${d.b_id}`}><strong>{d.b_name}</strong></Link><br /><Phone v={d.b_phone} /></td>
                    <td className="end">
                      <MenuButton
                        label="دمج"
                        icon="swap"
                        small
                        items={[
                          { label: `دمج «${d.a_name}» في «${d.b_name}»`, onClick: () => merge.open({ source: { id: d.a_id, name: d.a_name }, target: { id: d.b_id, full_name: d.b_name, phone: d.b_phone } }) },
                          { label: `دمج «${d.b_name}» في «${d.a_name}»`, onClick: () => merge.open({ source: { id: d.b_id, name: d.b_name }, target: { id: d.a_id, full_name: d.a_name, phone: d.a_phone } }) },
                        ]}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
      {merge.value && (
        <MergeDialog
          open
          onClose={merge.close}
          source={merge.value.source}
          initialTarget={merge.value.target}
          onDone={() => {
            reload();
            onMerged();
          }}
        />
      )}
    </>
  );
}

export function MergeDialog({ open, onClose, source, initialTarget, onDone }: { open: boolean; onClose: () => void; source: { id: string; name: string }; initialTarget?: CustomerLite | null; onDone: (targetId: string) => void }) {
  return (
    <FormModal
      open={open}
      title={`دمج «${source.name}» في عميل آخر`}
      description={
        <Alert tone="warn">
          ستنتقل كل طلبات «{source.name}» وتوصيلاته وعناوينه ومهامه ورسائله إلى العميل الذي تختاره، ويُحفظ السجل الأصلي للتدقيق فقط. لا يمكن التراجع عن الدمج.
        </Alert>
      }
      danger
      submitLabel="تنفيذ الدمج"
      onClose={onClose}
      initial={{ targetId: initialTarget?.id ?? '', targetName: initialTarget?.full_name ?? '', targetPhone: initialTarget?.phone ?? '', reason: '' }}
      fields={[{ name: 'reason', label: 'سبب الدمج', type: 'textarea', required: true, span: 2, placeholder: 'مثال: نفس العميل سُجّل برقمين' }]}
      validate={(v) => (v.targetId ? null : 'اختر العميل الذي سيبقى')}
      onSubmit={async (v) => {
        await api.post(`/customers/${source.id}/merge`, { targetId: v.targetId, reason: v.reason });
        onDone(v.targetId as string);
      }}
    >
      {(v, set) => (
        <div style={{ marginTop: '.9rem' }}>
          <Field label="العميل الذي سيبقى" required>
            <CustomerPicker
              value={v.targetId ? { id: v.targetId as string, full_name: v.targetName as string, phone: (v.targetPhone as string) || null } : null}
              onChange={(c) => set(c && c.id !== source.id ? { targetId: c.id, targetName: c.full_name, targetPhone: c.phone ?? '' } : { targetId: '', targetName: '', targetPhone: '' })}
            />
          </Field>
        </div>
      )}
    </FormModal>
  );
}

// ───────────────────────────── detail ─────────────────────────────
interface Address { id: string; label: string | null; governorate: string | null; area: string | null; address_line: string | null; notes: string | null; is_default: boolean }

export function CustomerDetailView({ id }: { id: string }) {
  const s = useSession();
  const router = useRouter();
  const m = useMutation();
  const { confirm } = useConfirm();
  const internal = s.can('customers.view_internal');
  const canEdit = s.can('customers.edit');
  const { data, error, loading, reload } = useApi<{ customer: CustomerRow; addresses: Address[]; orders: any[] }>(`/customers/${id}`);
  const sales = useUserOptions('sales', internal);
  const directory = useUserOptions(undefined, internal);
  const editDlg = useDisclosure();
  const addrDlg = useDisclosure<Address | 'new'>();
  const mergeDlg = useDisclosure();

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return null;
  const { customer: c, addresses, orders } = data;
  const wa = (c.whatsapp_phone || c.phone || '').replace(/\D/g, '');
  const govs = s.list('orders.governorates');

  return (
    <>
      <PageHead
        crumbs={[{ href: '/app/customers', label: 'العملاء' }, { label: c.full_name }]}
        title={
          <span className="row-nowrap" style={{ flexWrap: 'wrap' }}>
            {c.full_name}
            {internal && c.classification && c.classification !== 'individual' && <Badge tone={CLASS_TONE[c.classification] ?? 'gray'}>{label(CLASSIFICATION, c.classification)}</Badge>}
          </span>
        }
        sub={<Phone v={c.phone} />}
        actions={
          <>
            {s.can('orders.create') && (
              <Link href={`/app/orders/new?customerId=${c.id}`} className="btn btn-primary">
                <Icon name="plus" size={16} /> طلب جديد لهذا العميل
              </Link>
            )}
            {wa.length >= 8 && (
              <a className="btn" href={`https://wa.me/${wa}`} target="_blank" rel="noopener noreferrer">
                <Icon name="chat" size={16} /> فتح محادثة واتساب
              </a>
            )}
            {(canEdit || s.can('customers.merge')) && (
              <MenuButton
                label="المزيد"
                items={[
                  { label: 'تعديل بيانات العميل', icon: 'edit', hidden: !canEdit, onClick: () => editDlg.open() },
                  { label: 'دمج في عميل آخر…', icon: 'swap', hidden: !s.can('customers.merge'), onClick: () => mergeDlg.open() },
                ]}
              />
            )}
          </>
        }
      />
      <div className="grid-2-1" style={{ alignItems: 'start' }}>
        <div className="stack">
          <Card title={`الطلبات (${orders.length})`} pad={false}>
            {orders.length === 0 ? (
              <Empty title="لا توجد طلبات ظاهرة لك" hint={s.canAny('orders.view_all', 'orders.view_assigned') ? 'لم يُنشأ لهذا العميل أي طلب بعد.' : 'ليست لديك صلاحية عرض الطلبات.'} icon="orders" />
            ) : (
              <div className="table-wrap">
                <table className="table stackable">
                  <thead>
                    <tr><th>الطلب</th><th>الحالة</th><th>الدفع</th><th>الخدمة</th><th>التاريخ</th></tr>
                  </thead>
                  <tbody>
                    {orders.map((o) => (
                      <tr key={o.id}>
                        <td data-label="الطلب"><Link href={`/app/orders/${o.id}`}><Ref>{o.ref}</Ref></Link> {o.is_draft && <Badge tone="gray">مسودة</Badge>}</td>
                        <td data-label="الحالة"><StatusBadge map={ORDER_STATUS} value={o.derived_status} /></td>
                        <td data-label="الدفع"><StatusBadge map={PAYMENT_STATUS} value={o.payment_status} /></td>
                        <td data-label="الخدمة">{label(SERVICE_TYPE, o.service_type)}</td>
                        <td data-label="التاريخ" className="num">{fmtDate(o.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <Card
            title={`العناوين (${addresses.length})`}
            actions={canEdit && <button type="button" className="btn btn-sm" onClick={() => addrDlg.open('new')}><Icon name="plus" size={14} /> إضافة عنوان</button>}
          >
            {addresses.length === 0 ? (
              <Empty title="لا توجد عناوين محفوظة" hint="تُحفظ العناوين لتسريع الطلبات والتوصيل." icon="pin" />
            ) : (
              <div className="stack">
                {addresses.map((a) => (
                  <div key={a.id} className="picked" style={{ alignItems: 'flex-start' }}>
                    <div>
                      <strong>{a.label || 'عنوان'}</strong> {a.is_default && <Badge tone="green">الافتراضي</Badge>}
                      <div>{[a.governorate, a.area].filter(Boolean).join(' — ') || '—'}</div>
                      {a.address_line && <div className="small">{a.address_line}</div>}
                      {a.notes && <div className="small muted">{a.notes}</div>}
                    </div>
                    {canEdit && (
                      <MenuButton
                        label="خيارات العنوان"
                        iconOnly
                        small
                        items={[
                          { label: 'تعديل', icon: 'edit', onClick: () => addrDlg.open(a) },
                          { label: 'تعيين كافتراضي', icon: 'ok', hidden: a.is_default, onClick: () => m.run(() => api.put(`/customers/${id}/addresses/${a.id}`, { isDefault: true }), { ok: 'عُيّن العنوان الافتراضي', after: reload }) },
                          {
                            label: 'حذف', icon: 'trash', danger: true,
                            onClick: async () => {
                              if (await confirm({ title: 'حذف العنوان', message: 'لا يمكن حذف عنوان مرتبط بطلبات سابقة.', confirmLabel: 'حذف', danger: true }))
                                await m.run(() => api.del(`/customers/${id}/addresses/${a.id}`), { ok: 'حُذف العنوان', after: reload });
                            },
                          },
                        ]}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
        <div className="stack">
          <Card title="بيانات التواصل">
            <KV
              rows={[
                ['الهاتف', <Phone key="p" v={c.phone} />],
                ['واتساب', <Phone key="w" v={c.whatsapp_phone} />],
                ['وسيلة التواصل', label(CONTACT_PREF, c.contact_preference)],
                ['الرسائل التسويقية', c.marketing_consent ? <Badge key="m" tone="green" plain>موافق</Badge> : <Badge key="m" tone="gray" plain>غير موافق</Badge>],
                ['المصدر', c.source ? label(SOURCE, c.source) : '—'],
                ['أُضيف في', fmtDateTime(c.created_at)],
              ]}
            />
          </Card>
          {internal && (
            <Card title="بيانات داخلية">
              <KV
                rows={[
                  ['التصنيف', c.classification ? <Badge key="c" tone={CLASS_TONE[c.classification] ?? 'gray'}>{label(CLASSIFICATION, c.classification)}</Badge> : '—'],
                  ['المسؤول', (c.assigned_sales_id && directory.byId[c.assigned_sales_id]) || '—'],
                  ['ملاحظات', c.internal_notes ? <span key="n" style={{ whiteSpace: 'pre-wrap' }}>{c.internal_notes}</span> : '—'],
                ]}
                cols={1}
              />
            </Card>
          )}
        </div>
      </div>

      <FormModal
        open={editDlg.isOpen}
        title="تعديل بيانات العميل"
        onClose={editDlg.close}
        initial={{
          fullName: c.full_name, phone: c.phone, whatsappPhone: c.whatsapp_phone ?? '', contactPreference: c.contact_preference, classification: c.classification ?? 'individual',
          assignedSalesId: c.assigned_sales_id ?? '', source: c.source ?? '', marketingConsent: c.marketing_consent, internalNotes: c.internal_notes ?? '',
        }}
        fields={customerFields({ internal, sources: s.list('orders.sources', ['whatsapp']), sales: sales.options })}
        onSubmit={async (v) => {
          await api.patch(`/customers/${id}`, { ...body(v, internal), expectedVersion: c.version });
          reload();
        }}
      />
      <FormModal
        open={addrDlg.isOpen}
        title={addrDlg.value === 'new' ? 'إضافة عنوان' : 'تعديل العنوان'}
        onClose={addrDlg.close}
        initial={(() => {
          const a = addrDlg.value && addrDlg.value !== 'new' ? addrDlg.value : null;
          return { label: a?.label ?? '', governorate: a?.governorate ?? '', area: a?.area ?? '', addressLine: a?.address_line ?? '', notes: a?.notes ?? '', isDefault: a?.is_default ?? addresses.length === 0 };
        })()}
        fields={[
          { name: 'label', label: 'تسمية العنوان', type: 'text', placeholder: 'المنزل / العمل / عنوان الأهل' },
          { name: 'governorate', label: 'المحافظة', type: 'select', options: govs.map((g) => ({ value: g, label: g })) },
          { name: 'area', label: 'المنطقة / الحي', type: 'text' },
          { name: 'addressLine', label: 'العنوان التفصيلي', type: 'text' },
          { name: 'notes', label: 'ملاحظات للمندوب', type: 'textarea', span: 2 },
          { name: 'isDefault', label: 'اجعله العنوان الافتراضي', type: 'checkbox', span: 2 },
        ]}
        onSubmit={async (v) => {
          const payload = { label: v.label || undefined, governorate: v.governorate || undefined, area: v.area || undefined, addressLine: v.addressLine || undefined, notes: v.notes || undefined, isDefault: !!v.isDefault };
          if (addrDlg.value && addrDlg.value !== 'new') await api.put(`/customers/${id}/addresses/${addrDlg.value.id}`, payload);
          else await api.post(`/customers/${id}/addresses`, payload);
          reload();
        }}
      />
      {mergeDlg.isOpen && <MergeDialog open onClose={mergeDlg.close} source={{ id, name: c.full_name }} onDone={(t) => router.push(`/app/customers/${t}`)} />}
    </>
  );
}
