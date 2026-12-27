'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { api, errMessage, newKey } from '@/ui/api';
import { AttachmentList } from '@/ui/attachments';
import { DateInput, Field, FormModal, NumberInput, Select, Textarea, TextInput, useMutation, type FieldDef } from '@/ui/forms';
import { dayToInstant, fmtDate, fmtDateTime, fmtNum, normalizeNumberInput, todayStr } from '@/ui/format';
import { useApi, useDebounced, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, Empty, ErrorState, KpiCard, Loading, MenuButton, Money, PageHead, Ref, RefList, Spinner, StatusBadge, cx } from '@/ui/kit';
import { DELIVERY_STATUS, PAYMENT_ENTRY, PAYMENT_METHOD, optionsOf, type Tone } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef, type Paged } from '@/ui/table';
import { useToast } from '@/ui/toast';
import { BoxPaymentsBanner } from './box-payments';
import { CashSendsBanner } from './cash-sends';

// ───────────────────────────── types ─────────────────────────────
interface DeliveryRow {
  id: string; ref: string; status: string; kind: string; courier_id: string; courier_name: string; customer_id: string; customer_name: string; customer_phone: string;
  delivery_governorate: string | null; delivery_address: string | null; contact_phone: string | null; amount_due: string | null; amount_currency: string | null; scheduled_for: string | null;
  assigned_at: string; out_at: string | null; completed_at: string | null; commission_usd?: string | null; version: number; units: number; units_delivered: number;
  order_refs: string | null; collected_usd: string; statusLabel: string;
}
interface DItem {
  id: string; qty: number; qty_delivered: number; qty_returned: number; outcome: string; reason: string | null; outcome_at: string | null; package_id: string; package_code: string;
  order_item_id: string; item_name: string; order_id: string; order_ref: string;
}
interface DAttempt { id: string; attempt_no: number; outcome: string; reason: string | null; next_attempt_at: string | null; at: string; actor_name: string | null }
interface DCollection { id: string; status: string; entry_kind: string; amount: string; currency: string; usd_amount: string | null; method: string; paid_at: string; order_ref: string; settled: boolean }
interface DueLine { orderId: string; ref: string; currency: string; dueCcy: string; completesOrder: boolean }
interface DeliveryDetail {
  delivery: {
    id: string; ref: string; courier_id: string; customer_id: string; kind: string; status: string; delivery_governorate: string | null; delivery_address: string | null; contact_phone: string | null;
    amount_due: string | null; amount_currency: string | null; scheduled_for: string | null; assigned_at: string; out_at: string | null; completed_at: string | null; commission_usd?: string | null;
    notes: string | null; version: number; courier_name: string; customer_name: string; customer_phone: string; customer_whatsapp: string | null; statusLabel: string;
  };
  items: DItem[];
  attempts: DAttempt[];
  collections: DCollection[];
  dueNow: { currency: string; amount: string; perOrder: DueLine[] } | null;
  actions: { out: boolean; outcome: boolean; reschedule: boolean; reassign: boolean; cancel: boolean; setCommission: boolean };
}
interface Courier { id: string; full_name: string; phone: string | null; active_deliveries: number }
interface DeliverableRow {
  customer_id: string; customer_name: string; customer_phone: string; order_id: string; order_ref: string; delivery_governorate: string | null; package_id: string; package_code: string;
  package_status: string; order_item_id: string; item_name: string; available: number;
}
interface DuePreview {
  customerId: string; customerName: string; customerPhone: string; governorate: string | null; address: string | null; kind: 'individual' | 'wholesale'; currency: string; amountDue: string; perOrder: DueLine[];
}
interface CourierBalance { courierId: string; courierName: string; currency: string; collected: string; settled: string; outstanding: string; collectionsCount: number; oldestOpenAt: string | null }

const KIND: Record<string, string> = { individual: 'توصيل فردي', wholesale: 'توصيل جملة' };
const ACTIVE_STATUS = ['assigned', 'out'];
const OUTCOME_ITEM: Record<string, string> = { pending: 'قيد التوصيل', delivered: 'تم التسليم', failed: 'لم يُسلَّم', returned: 'مرتجع' };

const waDigits = (p?: string | null) => (p ?? '').replace(/\D/g, '');
const nonNeg = (s: string) => {
  const n = Number(normalizeNumberInput(s));
  return Number.isFinite(n) && n >= 0 ? n : NaN;
};

function collectionState(c: DCollection): { label: string; tone: Tone } {
  if (c.status === 'rejected') return { label: 'مرفوض', tone: 'red' };
  if (c.status === 'void') return { label: 'ملغى', tone: 'gray' };
  if (c.status === 'approved') return { label: c.settled ? 'مسوّى ومعتمد' : 'معتمد', tone: 'green' };
  return c.settled ? { label: 'مسوّى — بانتظار الاعتماد', tone: 'blue' } : { label: 'بعهدة المندوب (غير مسوّى)', tone: 'amber' };
}

/** call + WhatsApp: real tel:/wa.me links the courier or coordinator taps — nothing is "sent" by the system. */
export function ContactButtons({ phone, whatsapp, block }: { phone: string | null | undefined; whatsapp?: string | null; block?: boolean }) {
  const wa = waDigits(whatsapp || phone);
  if (!phone && !wa) return null;
  return (
    <>
      {phone && (
        <a className={cx('btn', block && 'btn-lg')} href={`tel:${phone}`}>
          <Icon name="phone" size={18} /> اتصال
        </a>
      )}
      {wa && (
        <a className={cx('btn', block && 'btn-lg')} href={`https://wa.me/${wa}`} target="_blank" rel="noopener noreferrer">
          <Icon name="chat" size={18} /> واتساب
        </a>
      )}
    </>
  );
}

function ItemsProgress({ done, total }: { done: number; total: number }) {
  return (
    <span className="num" title="الوحدات المسلَّمة من إجمالي وحدات التوصيلة">
      {fmtNum(done)} / {fmtNum(total)}
    </span>
  );
}

// ═════════════════════════════ dispatcher list ═════════════════════════════
export function DeliveriesView() {
  const s = useSession();
  const u = useUrlParams();
  const [refreshKey, setRefreshKey] = useState(0);
  const assignDlg = useDisclosure();
  const bump = () => setRefreshKey((k) => k + 1);
  const canAssign = s.can('deliveries.assign');
  const couriers = useApi<Courier[]>('/couriers');
  const openId = u.get('open');

  const assigned = useApi<Paged<DeliveryRow>>('/deliveries', { status: 'assigned', pageSize: 1 }, { refreshMs: 60000 });
  const out = useApi<Paged<DeliveryRow>>('/deliveries', { status: 'out', pageSize: 1 }, { refreshMs: 60000 });
  const failed = useApi<Paged<DeliveryRow>>('/deliveries', { status: 'failed', pageSize: 1 }, { refreshMs: 60000 });
  const partial = useApi<Paged<DeliveryRow>>('/deliveries', { status: 'partial', pageSize: 1 }, { refreshMs: 60000 });
  const waiting = useApi<DeliverableRow[]>(canAssign ? '/deliveries/deliverable' : null, undefined, { refreshMs: 120000 });
  const waitingCustomers = useMemo(() => new Set((waiting.data ?? []).map((r) => r.customer_id)).size, [waiting.data]);
  const waitingUnits = useMemo(() => (waiting.data ?? []).reduce((n, r) => n + r.available, 0), [waiting.data]);

  const filters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: Object.entries(DELIVERY_STATUS).map(([value, v]) => ({ value, label: v.label })) },
    { type: 'select', name: 'courierId', label: 'المندوب', all: 'كل المناديب', options: (couriers.data ?? []).map((c) => ({ value: c.id, label: c.full_name })) },
    { type: 'check', name: 'activeOnly', label: 'النشطة فقط' },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];

  const columns: Col<DeliveryRow>[] = [
    {
      key: 'ref', header: 'التوصيلة', sort: 'ref', primary: true, nowrap: true,
      cell: (r) => (
        <div>
          <Ref>{r.ref}</Ref>
          {r.order_refs && (
            <div className="faint" style={{ fontSize: '.78rem' }}>
              <RefList value={r.order_refs} max={2} />
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'customer', header: 'العميل والعنوان',
      cell: (r) => (
        <div>
          <strong>{r.customer_name}</strong>
          <div className="faint" style={{ fontSize: '.78rem' }}>{[r.delivery_governorate, r.delivery_address].filter(Boolean).join(' — ') || '—'}</div>
        </div>
      ),
    },
    { key: 'courier', header: 'المندوب', cell: (r) => r.courier_name },
    {
      key: 'status', header: 'الحالة', sort: 'status', nowrap: true,
      cell: (r) => (
        <span className="row" style={{ gap: '.35rem' }}>
          <StatusBadge map={DELIVERY_STATUS} value={r.status} />
          {r.kind === 'wholesale' && <Badge tone="violet">جملة</Badge>}
        </span>
      ),
    },
    { key: 'units', header: 'الوحدات المسلَّمة', hideOnMobile: true, align: 'center', cell: (r) => <ItemsProgress done={r.units_delivered} total={r.units} /> },
    {
      key: 'due', header: 'المبلغ المطلوب', align: 'end', nowrap: true,
      cell: (r) => (
        <div>
          {r.amount_due != null ? <Money v={r.amount_due} cur={r.amount_currency ?? 'USD'} /> : <span className="faint">—</span>}
          {Number(r.collected_usd) !== 0 && <div className="faint" style={{ fontSize: '.78rem' }}>مقبوض: <Money v={r.collected_usd} cur="USD" /></div>}
        </div>
      ),
    },
    { key: 'scheduled', header: 'الموعد', sort: 'scheduled', nowrap: true, cell: (r) => (r.scheduled_for ? fmtDate(r.scheduled_for) : <span className="faint">—</span>) },
  ];

  return (
    <>
      <PageHead
        title="التوصيل"
        sub="إسناد الطرود الجاهزة في مستودع الوجهة إلى المناديب ومتابعة التسليم والتحصيل. القبض يبقى معلّقاً بعهدة المندوب إلى أن يسوّيه المحاسب."
        actions={
          <>
            {s.can('settlements.manage') && (
              <Link className="btn" href="/app/finance/settlements">
                <Icon name="wallet" size={18} /> تسويات المناديب
              </Link>
            )}
            {canAssign && (
              <button type="button" className="btn btn-primary" onClick={() => assignDlg.open()}>
                <Icon name="plus" size={18} /> إسناد توصيلة
              </button>
            )}
          </>
        }
      />

      <div className="grid grid-4" style={{ marginBottom: '1rem' }}>
        {canAssign && (
          <KpiCard
            icon="box"
            label="بانتظار الإسناد"
            value={waiting.data ? fmtNum(waitingUnits) : '…'}
            basis={waiting.data ? `${fmtNum(waitingCustomers)} عميل — وحدات جاهزة في مستودعات الوجهة` : undefined}
          />
        )}
        <KpiCard icon="clock" label="مُسنَدة لم تخرج" value={assigned.data ? fmtNum(assigned.data.total) : '…'} href="/app/deliveries?status=assigned" />
        <KpiCard icon="truck" label="عند المندوب الآن" value={out.data ? fmtNum(out.data.total) : '…'} href="/app/deliveries?status=out" />
        <KpiCard
          icon="alert"
          label="تحتاج قراراً (فاشلة/جزئية)"
          value={failed.data && partial.data ? fmtNum(failed.data.total + partial.data.total) : '…'}
          tone={failed.data && partial.data && failed.data.total + partial.data.total > 0 ? 'bad' : undefined}
          basis="افتح التوصيلة لإعادة الجدولة أو تغيير المندوب"
          href="/app/deliveries?status=failed"
        />
      </div>

      <DataTable<DeliveryRow>
        path="/deliveries"
        columns={columns}
        rowKey={(r) => r.id}
        filters={filters}
        search="بحث برقم التوصيلة أو الطلب أو اسم/هاتف العميل…"
        defaultSort={{ sort: 'assigned', dir: 'desc' }}
        onRowClick={(r) => u.set({ open: r.id }, { keepPage: true })}
        refreshKey={refreshKey}
        emptyTitle="لا توجد توصيلات مطابقة"
        emptyHint={canAssign ? 'أسنِد طرداً جاهزاً في مستودع الوجهة إلى مندوب لتظهر هنا.' : undefined}
        emptyAction={
          canAssign ? (
            <button type="button" className="btn btn-primary" onClick={() => assignDlg.open()}>
              <Icon name="plus" size={18} /> إسناد توصيلة
            </button>
          ) : undefined
        }
      />

      {assignDlg.isOpen && (
        <AssignDialog
          onClose={assignDlg.close}
          onCreated={(id) => {
            bump();
            waiting.reload();
            assigned.reload();
            u.set({ open: id }, { keepPage: true });
          }}
        />
      )}
      <DeliveryDialog
        id={openId || null}
        onClose={() => u.set({ open: '' }, { keepPage: true })}
        onChanged={() => {
          bump();
          assigned.reload();
          out.reload();
          failed.reload();
          partial.reload();
          waiting.reload();
        }}
      />
    </>
  );
}

// ═════════════════════════════ detail dialog ═════════════════════════════
export function DeliveryDialog({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged?: () => void }) {
  const s = useSession();
  const m = useMutation();
  const { askReason } = useConfirm();
  const { data, error, loading, reload } = useApi<DeliveryDetail>(id ? `/deliveries/${id}` : null);
  const outcomeDlg = useDisclosure();
  const reassignDlg = useDisclosure();
  const rescheduleDlg = useDisclosure();
  const commissionDlg = useDisclosure();

  const changed = () => {
    reload();
    onChanged?.();
  };
  const d = data?.delivery;
  const a = data?.actions;

  async function markOut() {
    if (!d) return;
    await m.run(() => api.post(`/deliveries/${d.id}/out`), { ok: 'سُجّل خروج المندوب بالطرود', after: changed });
  }
  async function cancel() {
    if (!d) return;
    const reason = await askReason({ title: `إلغاء التوصيلة ${d.ref}`, message: 'تعود الطرود إلى مستودع الوجهة جاهزة لإسناد جديد. لا يمكن الإلغاء بعد تسجيل نتائج أو تحصيلات.', danger: true, confirmLabel: 'إلغاء التوصيلة', label: 'سبب الإلغاء' });
    if (reason == null) return;
    await m.run(() => api.post(`/deliveries/${d.id}/cancel`, { reason }), { ok: 'أُلغيت التوصيلة', after: changed });
  }

  const menu = d && a && (a.reschedule || a.reassign || a.cancel || a.setCommission);
  return (
    <>
      <Modal
        open={!!id}
        onClose={onClose}
        size="xl"
        title={
          d ? (
            <span className="row" style={{ gap: '.5rem' }}>
              <span>توصيلة</span> <Ref>{d.ref}</Ref> <StatusBadge map={DELIVERY_STATUS} value={d.status} />
              {d.kind === 'wholesale' && <Badge tone="violet">جملة</Badge>}
            </span>
          ) : (
            'تفاصيل التوصيلة'
          )
        }
        footer={
          d && a ? (
            <>
              {a.out && (
                <ActionButton className="btn btn-primary" icon="truck" onClick={markOut}>
                  خرجتُ بالطرود للتوصيل
                </ActionButton>
              )}
              {a.outcome && (
                <button type="button" className={cx('btn', a.out ? '' : 'btn-primary')} onClick={() => outcomeDlg.open()}>
                  <Icon name="check" size={18} /> تسجيل نتيجة التوصيل
                </button>
              )}
              {menu && (
                <MenuButton
                  label="المزيد"
                  align="start"
                  items={[
                    { label: 'إعادة جدولة', icon: 'calendar', hidden: !a.reschedule, onClick: () => rescheduleDlg.open() },
                    { label: 'تغيير المندوب', icon: 'user', hidden: !a.reassign, onClick: () => reassignDlg.open() },
                    { label: 'تحديد عمولة التوصيل', icon: 'dollar', hidden: !a.setCommission, onClick: () => commissionDlg.open() },
                    { label: '', divider: true, hidden: !a.cancel || !(a.reschedule || a.reassign || a.setCommission) },
                    { label: 'إلغاء التوصيلة', icon: 'x', danger: true, hidden: !a.cancel, onClick: cancel },
                  ]}
                />
              )}
              <button type="button" className="btn" onClick={onClose}>
                إغلاق
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={onClose}>
              إغلاق
            </button>
          )
        }
      >
        {loading && !data ? (
          <Loading />
        ) : error ? (
          <ErrorState error={error} onRetry={reload} />
        ) : data && d && a ? (
          <DeliveryBody data={data} showCommission={s.canAny('deliveries.set_commission', 'commissions.view_all', 'commissions.view_own')} />
        ) : null}
      </Modal>

      {data && d && outcomeDlg.isOpen && (
        <OutcomeDialog
          detail={data}
          onClose={outcomeDlg.close}
          onDone={() => {
            outcomeDlg.close();
            changed();
          }}
        />
      )}
      {d && (
        <>
          <ReassignDialog open={reassignDlg.isOpen} onClose={reassignDlg.close} deliveryId={d.id} currentCourierId={d.courier_id} onDone={changed} />
          <RescheduleDialog open={rescheduleDlg.isOpen} onClose={rescheduleDlg.close} deliveryId={d.id} currentCourierId={d.courier_id} onDone={changed} />
          <CommissionDialog open={commissionDlg.isOpen} onClose={commissionDlg.close} deliveryId={d.id} current={d.commission_usd ?? null} onDone={changed} />
        </>
      )}
    </>
  );
}

function DeliveryBody({ data, showCommission }: { data: DeliveryDetail; showCommission: boolean }) {
  const s = useSession();
  const { delivery: d, items, attempts, collections, dueNow } = data;
  const totalUnits = items.reduce((n, i) => n + i.qty, 0);
  const doneUnits = items.reduce((n, i) => n + i.qty_delivered, 0);
  const backUnits = items.reduce((n, i) => n + i.qty_returned, 0);
  const pending = items.filter((i) => i.outcome === 'pending');
  return (
    <div className="stack">
      <div className="grid grid-2">
        <div className="stack-sm">
          <div className="section-title">العميل والعنوان</div>
          <div>
            <strong style={{ fontSize: '1.05rem' }}>{d.customer_name}</strong>
            <div className="muted">
              <span className="phone">{d.contact_phone || d.customer_phone}</span>
            </div>
            <div style={{ marginTop: '.35rem' }}>
              <Icon name="pin" size={16} /> {[d.delivery_governorate, d.delivery_address].filter(Boolean).join(' — ') || <span className="faint">لم يُحدَّد عنوان</span>}
            </div>
          </div>
          <div className="row">
            <ContactButtons phone={d.contact_phone || d.customer_phone} whatsapp={d.customer_whatsapp} />
          </div>
        </div>
        <div className="stack-sm">
          <div className="section-title">المطلوب والتنفيذ</div>
          <div className="delivery-card" style={{ boxShadow: 'none' }}>
            <div className="muted" style={{ fontSize: '.82rem' }}>المبلغ المطلوب تحصيله (تقديري، يؤكّده المندوب فعلياً)</div>
            <div className="due">{d.amount_due != null ? <Money v={d.amount_due} cur={d.amount_currency ?? 'USD'} strong /> : <span className="faint">—</span>}</div>
            {dueNow && dueNow.perOrder.length > 0 && ACTIVE_STATUS.includes(d.status) && (
              <div className="faint" style={{ fontSize: '.8rem' }}>
                المتبقي مستحقاً الآن حسب الطلب:{' '}
                {dueNow.perOrder.map((p, i) => (
                  <span key={p.orderId}>
                    {i > 0 && ' · '}
                    <Ref>{p.ref}</Ref> <Money v={p.dueCcy} cur={p.currency} />
                    {p.completesOrder ? ' (يُكمل الطلب)' : ''}
                  </span>
                ))}
              </div>
            )}
          </div>
          <dl className="kv" style={{ margin: 0 }}>
            <dt>المندوب</dt>
            <dd>{d.courier_name}</dd>
            <dt>موعد التسليم</dt>
            <dd>{d.scheduled_for ? fmtDate(d.scheduled_for) : '—'}</dd>
            <dt>الإسناد</dt>
            <dd>{fmtDateTime(d.assigned_at)}</dd>
            {d.out_at && (
              <>
                <dt>الخروج</dt>
                <dd>{fmtDateTime(d.out_at)}</dd>
              </>
            )}
            {d.completed_at && (
              <>
                <dt>الإنجاز</dt>
                <dd>{fmtDateTime(d.completed_at)}</dd>
              </>
            )}
            <dt>الوحدات</dt>
            <dd>
              تم تسليم <span className="num">{fmtNum(doneUnits)}</span> من <span className="num">{fmtNum(totalUnits)}</span>
              {backUnits > 0 && <> — مرتجع <span className="num">{fmtNum(backUnits)}</span></>}
              {pending.length > 0 && <> — قيد التوصيل <span className="num">{fmtNum(pending.reduce((n, i) => n + i.qty - i.qty_delivered - i.qty_returned, 0))}</span></>}
            </dd>
            {showCommission && d.commission_usd !== undefined && (
              <>
                <dt>عمولة التوصيل</dt>
                <dd>{d.commission_usd != null ? <Money v={d.commission_usd} cur="USD" /> : <span className="faint">تُحدَّد عند توليد كشف العمولات</span>}</dd>
              </>
            )}
          </dl>
          {d.notes && <Alert tone="info">{d.notes}</Alert>}
        </div>
      </div>

      <Card title="البنود" pad={false}>
        <div className="table-wrap">
          <table className="table stackable">
            <thead>
              <tr>
                <th>البند</th>
                <th>الطلب</th>
                <th>الطرد</th>
                <th className="num">الكمية</th>
                <th className="num">المسلّم</th>
                <th className="num">المرتجع</th>
                <th>الحالة</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id}>
                  <td data-label="البند" className="primary">{i.item_name}</td>
                  <td data-label="الطلب"><Ref>{i.order_ref}</Ref></td>
                  <td data-label="الطرد"><Ref>{i.package_code}</Ref></td>
                  <td data-label="الكمية" className="num">{fmtNum(i.qty)}</td>
                  <td data-label="المسلّم" className="num">{fmtNum(i.qty_delivered)}</td>
                  <td data-label="المرتجع" className="num">{fmtNum(i.qty_returned)}</td>
                  <td data-label="الحالة">
                    <Badge tone={i.outcome === 'delivered' ? 'green' : i.outcome === 'pending' ? 'blue' : i.outcome === 'returned' ? 'amber' : 'red'}>{OUTCOME_ITEM[i.outcome] ?? i.outcome}</Badge>
                    {i.reason && <div className="faint" style={{ fontSize: '.78rem' }}>{i.reason}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <AttachmentList
          entityType="deliveries" entityId={d.id} kinds={['delivery_proof', 'other']} defaultKind="delivery_proof" camera title="إثبات التسليم (صور / وثائق)"
          canUpload={s.canAny('deliveries.update_own', 'deliveries.assign')} canDelete={s.canAny('deliveries.update_own', 'deliveries.assign')}
          empty="لم تُرفع صور إثبات بعد. صوّر الطرد عند العميل أو إيصال الاستلام قبل إنهاء التوصيلة."
        />
      </Card>

      <div className="grid grid-2">
        <Card title="المحاولات">
          {attempts.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>لم تُسجَّل نتيجة بعد.</p>
          ) : (
            <ol className="timeline">
              {attempts.map((t) => (
                <li key={t.id} className={t.outcome === 'delivered' ? 'done' : undefined}>
                  <div className="t-title">
                    المحاولة {fmtNum(t.attempt_no)} — <StatusBadge map={DELIVERY_STATUS} value={t.outcome} />
                  </div>
                  <div className="t-time">
                    {fmtDateTime(t.at)}
                    {t.actor_name ? ` — ${t.actor_name}` : ''}
                  </div>
                  {t.reason && <div>السبب: {t.reason}</div>}
                  {t.next_attempt_at && <div>موعد المحاولة التالية: {fmtDate(t.next_attempt_at)}</div>}
                </li>
              ))}
            </ol>
          )}
        </Card>
        <Card title="المبالغ المقبوضة" pad={false}>
          {collections.length === 0 ? (
            <p className="muted" style={{ margin: '1rem' }}>لا توجد مبالغ مقبوضة مسجّلة. القبض لا يُسجَّل تلقائياً عند التسليم.</p>
          ) : (
            <div className="table-wrap">
              <table className="table stackable">
                <thead>
                  <tr>
                    <th>الطلب</th>
                    <th className="num">المبلغ</th>
                    <th>الطريقة</th>
                    <th>الحالة</th>
                  </tr>
                </thead>
                <tbody>
                  {collections.map((c) => {
                    const st = collectionState(c);
                    return (
                      <tr key={c.id}>
                        <td data-label="الطلب" className="primary"><Ref>{c.order_ref}</Ref></td>
                        <td data-label="المبلغ" className="num">
                          {c.entry_kind === 'reversal' && <span className="faint">{PAYMENT_ENTRY.reversal} </span>}
                          <Money v={c.amount} cur={c.currency} />
                          <div className="faint" style={{ fontSize: '.75rem' }}>{fmtDateTime(c.paid_at)}</div>
                        </td>
                        <td data-label="الطريقة">{PAYMENT_METHOD[c.method] ?? c.method}</td>
                        <td data-label="الحالة"><Badge tone={st.tone}>{st.label}</Badge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div className="faint" style={{ fontSize: '.78rem', padding: '.6rem 1rem' }}>
            التسليم والقبض والتسوية ثلاثة أحداث منفصلة: القبض يبقى معلّقاً بعهدة المندوب حتى يسوّيه المحاسب، والتسوية لا تُنشئ إيراداً جديداً.
          </div>
        </Card>
      </div>
    </div>
  );
}

// ═════════════════════════════ small dialogs ═════════════════════════════
function ReassignDialog({ open, onClose, deliveryId, currentCourierId, onDone }: { open: boolean; onClose: () => void; deliveryId: string; currentCourierId: string; onDone: () => void }) {
  const couriers = useApi<Courier[]>(open ? '/couriers' : null);
  const toast = useToast();
  const fields: FieldDef[] = [
    {
      name: 'courierId', label: 'المندوب الجديد', type: 'select', required: true, span: 2,
      options: (couriers.data ?? []).filter((c) => c.id !== currentCourierId).map((c) => ({ value: c.id, label: `${c.full_name} — ${fmtNum(c.active_deliveries)} نشطة` })),
    },
  ];
  return (
    <FormModal
      open={open}
      title="تغيير المندوب"
      description="تنتقل عهدة الطرود المعلّقة إلى المندوب الجديد. لا يمكن التغيير بعد إنهاء التوصيلة."
      fields={fields}
      initial={{ courierId: '' }}
      submitLabel="تغيير المندوب"
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(`/deliveries/${deliveryId}/reassign`, { courierId: v.courierId });
        toast.ok('تم تغيير المندوب');
        onDone();
      }}
    />
  );
}

function RescheduleDialog({ open, onClose, deliveryId, currentCourierId, onDone }: { open: boolean; onClose: () => void; deliveryId: string; currentCourierId: string; onDone: () => void }) {
  const couriers = useApi<Courier[]>(open ? '/couriers' : null);
  const toast = useToast();
  const fields: FieldDef[] = [
    { name: 'day', label: 'موعد المحاولة الجديدة', type: 'date', required: true },
    { name: 'courierId', label: 'المندوب', type: 'select', options: (couriers.data ?? []).map((c) => ({ value: c.id, label: `${c.full_name}${c.id === currentCourierId ? ' (الحالي)' : ''}` })), hint: 'اتركه فارغاً للإبقاء على المندوب الحالي' },
    { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2, maxLength: 500 },
  ];
  return (
    <FormModal
      open={open}
      title="إعادة جدولة التوصيلة"
      description="تعود الوحدات التي لم تُسلَّم إلى حالة «مُسنَدة» بموعد جديد، ويمكن إسنادها إلى مندوب آخر."
      fields={fields}
      initial={{ day: todayStr(1), courierId: '', note: '' }}
      submitLabel="إعادة الجدولة"
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(`/deliveries/${deliveryId}/reschedule`, { scheduledFor: dayToInstant(v.day), courierId: v.courierId || null, note: v.note || null });
        toast.ok('أُعيدت جدولة التوصيلة');
        onDone();
      }}
    />
  );
}

function CommissionDialog({ open, onClose, deliveryId, current, onDone }: { open: boolean; onClose: () => void; deliveryId: string; current: string | null; onDone: () => void }) {
  const toast = useToast();
  return (
    <FormModal
      open={open}
      title="عمولة توصيل الجملة"
      description="يحدّدها المنسّق ضمن السقف المعتمد في سياسة العمولات الحالية. تُجمَّد العمولة عند اعتماد كشف عمولات يشملها."
      fields={[{ name: 'amount', label: 'العمولة (دولار)', type: 'number', required: true, ltr: true }]}
      initial={{ amount: current ? String(Number(current)) : '' }}
      submitLabel="حفظ العمولة"
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(`/deliveries/${deliveryId}/commission`, { amountUsd: normalizeNumberInput(String(v.amount)) });
        toast.ok('حُفظت عمولة التوصيل');
        onDone();
      }}
    />
  );
}

// ═════════════════════════════ outcome ═════════════════════════════
type OutcomeMode = 'all' | 'partial' | 'failed' | 'returned';
const MODES: { key: OutcomeMode; label: string; hint: string; icon: 'check' | 'layers' | 'x' | 'swap' }[] = [
  { key: 'all', label: 'تم تسليم كل شيء', hint: 'سُلّمت كل الوحدات المتبقية للعميل', icon: 'check' },
  { key: 'partial', label: 'تسليم جزئي', hint: 'سُلّم بعضها وبقي أو أُرجع بعضها', icon: 'layers' },
  { key: 'failed', label: 'فشل التسليم', hint: 'لم يُسلَّم شيء — سيُعاد الموعد', icon: 'x' },
  { key: 'returned', label: 'أرجعها العميل', hint: 'رفض الاستلام وأُرجعت الوحدات', icon: 'swap' },
];

/** Loads the delivery then opens the outcome dialog — used from the courier cards so one tap opens it. */
export function OutcomeLoader({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const { data, error, reload } = useApi<DeliveryDetail>(`/deliveries/${id}`);
  if (data) return <OutcomeDialog detail={data} onClose={onClose} onDone={onDone} />;
  return (
    <Modal open onClose={onClose} title="تسجيل نتيجة التوصيل" footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}>
      {error ? <ErrorState error={error} onRetry={reload} /> : <Loading />}
    </Modal>
  );
}

function OutcomeDialog({ detail, onClose, onDone }: { detail: DeliveryDetail; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const toast = useToast();
  const { delivery: d } = detail;
  const pendingItems = useMemo(() => detail.items.filter((i) => i.outcome === 'pending'), [detail.items]);
  const left = (i: DItem) => i.qty - i.qty_delivered - i.qty_returned;
  const reasons = s.list('logistics.delivery_failure_reasons', []);
  const currencies = s.list('finance.currencies', ['USD']);
  const [key] = useState(() => newKey('dlv-out'));
  const [mode, setMode] = useState<OutcomeMode>('all');
  const [qty, setQty] = useState<Record<string, { delivered: string; returned: string }>>(() => Object.fromEntries(pendingItems.map((i) => [i.id, { delivered: '', returned: '' }])));
  const [reasonPick, setReasonPick] = useState('');
  const [reasonText, setReasonText] = useState('');
  const [nextDay, setNextDay] = useState('');
  const [notes, setNotes] = useState('');
  const orders = useMemo(() => {
    const seen = new Map<string, string>();
    for (const i of pendingItems) seen.set(i.order_id, i.order_ref);
    return [...seen.entries()].map(([orderId, ref]) => ({ orderId, ref }));
  }, [pendingItems]);
  const dueByOrder = useMemo(() => new Map((detail.dueNow?.perOrder ?? []).map((p) => [p.orderId, p])), [detail.dueNow]);
  const [col, setCol] = useState<Record<string, { amount: string; currency: string; method: string }>>(() =>
    Object.fromEntries(orders.map((o) => [o.orderId, { amount: '', currency: detail.dueNow?.perOrder.find((p) => p.orderId === o.orderId)?.currency ?? d.amount_currency ?? 'USD', method: 'cash' }])),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // staff can ask the server for the exact amount due for what was really handed over (partial trips)
  const canPreview = s.can('deliveries.assign');
  const deliveredSpec = useMemo(
    () =>
      pendingItems
        .map((i) => ({ packageId: i.package_id, orderItemId: i.order_item_id, qty: Math.floor(nonNeg(qty[i.id]?.delivered ?? '') || 0) }))
        .filter((x) => x.qty > 0),
    [pendingItems, qty],
  );
  const specKey = useDebounced(JSON.stringify(deliveredSpec), 350);
  const [partialDue, setPartialDue] = useState<DuePreview | null>(null);
  useEffect(() => {
    if (mode !== 'partial' || !canPreview) return;
    const spec = JSON.parse(specKey) as typeof deliveredSpec;
    if (!spec.length) {
      setPartialDue(null);
      return;
    }
    let live = true;
    api
      .post<DuePreview>('/deliveries/preview', { items: spec })
      .then((r) => live && setPartialDue(r))
      .catch(() => live && setPartialDue(null));
    return () => {
      live = false;
    };
  }, [specKey, mode, canPreview]);

  const reason = (reasonPick === '__other' ? reasonText : reasonPick || reasonText).trim();
  const showCollections = mode === 'all' || mode === 'partial';
  const hintFor = (orderId: string): { amount: string; currency: string; note: string } | null => {
    if (mode === 'all') {
      const p = dueByOrder.get(orderId);
      return p ? { amount: p.dueCcy, currency: p.currency, note: 'المتبقي على الطلب' } : null;
    }
    const p = partialDue?.perOrder.find((x) => x.orderId === orderId);
    return p ? { amount: p.dueCcy, currency: p.currency, note: 'عن الوحدات المسلَّمة الآن' } : null;
  };

  function build(): { body: Record<string, unknown> } | { error: string } {
    const body: Record<string, unknown> = { idempotencyKey: key };
    if (mode === 'all') body.allDelivered = true;
    else if (mode === 'failed') body.items = pendingItems.map((i) => ({ deliveryItemId: i.id, delivered: 0, returned: 0 }));
    else if (mode === 'returned') body.items = pendingItems.map((i) => ({ deliveryItemId: i.id, delivered: 0, returned: left(i) }));
    else {
      const items: { deliveryItemId: string; delivered: number; returned: number }[] = [];
      let handed = 0;
      let unfinished = false;
      for (const i of pendingItems) {
        const dv = nonNeg(qty[i.id]?.delivered || '0');
        const rt = nonNeg(qty[i.id]?.returned || '0');
        if (!Number.isInteger(dv) || !Number.isInteger(rt)) return { error: `أدخل أعداداً صحيحة للبند «${i.item_name}»` };
        if (dv + rt > left(i)) return { error: `الكمية المسلَّمة والمرتجعة للبند «${i.item_name}» تتجاوز المتبقي (${left(i)})` };
        handed += dv;
        if (dv + rt < left(i) || rt > 0) unfinished = true;
        items.push({ deliveryItemId: i.id, delivered: dv, returned: rt });
      }
      if (handed === 0) return { error: 'لم تُسلَّم أي وحدة — اختر «فشل التسليم» أو «أرجعها العميل» بدلاً من ذلك' };
      if (!unfinished) return { error: 'سُلّمت كل الوحدات — اختر «تم تسليم كل شيء»' };
      body.items = items;
    }
    if (mode !== 'all') {
      if (!reason) return { error: mode === 'partial' ? 'اذكر سبب عدم تسليم/إرجاع بعض الوحدات' : 'اذكر السبب' };
      body.reason = reason;
    }
    if (nextDay && mode !== 'all' && mode !== 'returned') body.nextAttemptAt = dayToInstant(nextDay);
    if (notes.trim()) body.notes = notes.trim();
    if (showCollections) {
      const cols: { orderId: string; amount: string; currency: string; method: string }[] = [];
      for (const o of orders) {
        const c = col[o.orderId];
        if (!c || c.amount.trim() === '') continue;
        const n = nonNeg(c.amount);
        if (!Number.isFinite(n)) return { error: `مبلغ غير صالح للطلب ${o.ref}` };
        if (n > 0) cols.push({ orderId: o.orderId, amount: normalizeNumberInput(c.amount), currency: c.currency, method: c.method });
      }
      if (cols.length) body.collections = cols;
    }
    return { body };
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const r = build();
    if ('error' in r) return setError(r.error);
    setPending(true);
    try {
      const out = await api.post<{ status: string; alreadyApplied?: boolean; collectedIds?: string[] }>(`/deliveries/${d.id}/outcome`, r.body, { idem: key });
      toast.ok(out.alreadyApplied ? 'سبق تسجيل نتيجة هذه التوصيلة' : out.collectedIds?.length ? 'سُجّلت النتيجة والمبلغ المقبوض (معلّق حتى التسوية)' : 'سُجّلت النتيجة');
      onDone();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setPending(false);
    }
  }

  const formId = `outcome-${d.id}`;
  return (
    <Modal
      open
      onClose={onClose}
      size="wide"
      persistent={pending}
      title={
        <span>
          نتيجة التوصيلة <Ref>{d.ref}</Ref>
        </span>
      }
      footer={
        <>
          <button type="submit" form={formId} className="btn btn-primary btn-lg" disabled={pending}>
            {pending && <Spinner size={16} />} حفظ النتيجة
          </button>
          <button type="button" className="btn btn-lg" onClick={onClose} disabled={pending}>
            إلغاء
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="stack">
        <div className="muted">
          {d.customer_name} — {[d.delivery_governorate, d.delivery_address].filter(Boolean).join(' — ') || 'بدون عنوان'}
        </div>
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}

        <div className="big-actions" role="radiogroup" aria-label="نتيجة التوصيل">
          {MODES.map((x) => (
            <button
              key={x.key}
              type="button"
              role="radio"
              aria-checked={mode === x.key}
              className={cx('btn btn-lg', mode === x.key && 'btn-primary')}
              style={{ flexDirection: 'column', alignItems: 'center', gap: '.2rem', height: 'auto', paddingBlock: '.7rem' }}
              onClick={() => {
                setMode(x.key);
                setError(null);
              }}
            >
              <Icon name={x.icon} size={20} />
              <span>{x.label}</span>
              <span style={{ fontSize: '.72rem', fontWeight: 400, opacity: 0.85 }}>{x.hint}</span>
            </button>
          ))}
        </div>

        {mode === 'partial' && (
          <div className="stack-sm">
            <div className="section-title">الكميات</div>
            {pendingItems.map((i) => (
              <div key={i.id} className="part-row">
                <div>
                  <strong>{i.item_name}</strong>
                  <div className="faint" style={{ fontSize: '.78rem' }}>
                    <Ref>{i.order_ref}</Ref> · <Ref>{i.package_code}</Ref> · المتبقي <span className="num">{fmtNum(left(i))}</span>
                  </div>
                </div>
                <div className="row" style={{ gap: '.5rem' }}>
                  <Field label="المسلّم">
                    <NumberInput value={qty[i.id]?.delivered ?? ''} onChange={(v) => setQty((q) => ({ ...q, [i.id]: { ...q[i.id], delivered: v } }))} style={{ width: 76 }} placeholder="0" aria-label={`المسلَّم من ${i.item_name}`} />
                  </Field>
                  <Field label="المرتجع">
                    <NumberInput value={qty[i.id]?.returned ?? ''} onChange={(v) => setQty((q) => ({ ...q, [i.id]: { ...q[i.id], returned: v } }))} style={{ width: 76 }} placeholder="0" aria-label={`المرتجع من ${i.item_name}`} />
                  </Field>
                </div>
              </div>
            ))}
            <div className="faint" style={{ fontSize: '.8rem' }}>ما لم يُسلَّم ولم يُرجَع يبقى لدى المندوب ويمكن إعادة جدولته.</div>
          </div>
        )}
        {mode === 'all' && (
          <div className="stack-sm">
            <div className="section-title">سيُسجَّل تسليم</div>
            {pendingItems.map((i) => (
              <div key={i.id} className="part-row">
                <span>{i.item_name} <span className="faint">({i.order_ref})</span></span>
                <span className="num">× {fmtNum(left(i))}</span>
              </div>
            ))}
          </div>
        )}
        {mode === 'returned' && <Alert tone="warn">ستُسجَّل كل الوحدات المتبقية مرتجعة وتُفتح لكل بند حالة استثناء «مرتجع» للمراجعة.</Alert>}

        {mode !== 'all' && (
          <div className="form-grid">
            <Field label={mode === 'returned' ? 'سبب الإرجاع' : 'السبب'} required className="span-2" htmlFor={`${formId}-reason`}>
              <>
                <Select
                  id={`${formId}-reason`}
                  value={reasonPick}
                  onChange={setReasonPick}
                  placeholder="— اختر السبب —"
                  options={[...reasons.map((r) => ({ value: r, label: r })), { value: '__other', label: 'سبب آخر…' }]}
                />
                {(reasonPick === '__other' || reasons.length === 0) && (
                  <TextInput value={reasonText} onChange={setReasonText} placeholder="اكتب السبب" maxLength={500} style={{ marginTop: '.4rem' }} aria-label="سبب آخر" />
                )}
              </>
            </Field>
            {mode !== 'returned' && (
              <Field label="موعد المحاولة التالية" hint="اختياري — يظهر للمنسّق عند إعادة الجدولة">
                <DateInput value={nextDay} onChange={setNextDay} min={todayStr()} />
              </Field>
            )}
          </div>
        )}

        {showCollections && (
          <div className="stack-sm">
            <div className="divider-label">المبالغ المقبوضة من العميل</div>
            <Alert tone="info" icon="info">
              القبض لا يُسجَّل تلقائياً: أدخل ما استلمته فعلاً من العميل (اتركه فارغاً إن لم تستلم شيئاً). يبقى المبلغ معلّقاً بعهدتك حتى يسوّيه المحاسب.
            </Alert>
            {orders.map((o) => {
              const c = col[o.orderId] ?? { amount: '', currency: 'USD', method: 'cash' };
              const h = hintFor(o.orderId);
              return (
                <div key={o.orderId} className="stack-xs" style={{ padding: '.6rem .8rem', border: '1px solid var(--line)', borderRadius: 'var(--r)' }}>
                  <div className="spread">
                    <strong>
                      <Ref>{o.ref}</Ref>
                    </strong>
                    {h ? (
                      <button type="button" className="link-btn" onClick={() => setCol((x) => ({ ...x, [o.orderId]: { ...c, amount: String(Number(h.amount)), currency: h.currency } }))}>
                        {h.note}: <Money v={h.amount} cur={h.currency} /> — تعبئة
                      </button>
                    ) : mode === 'partial' && !canPreview && d.amount_due != null ? (
                      <span className="faint" style={{ fontSize: '.8rem' }}>
                        المبلغ المسجّل للتوصيلة: <Money v={d.amount_due} cur={d.amount_currency ?? 'USD'} />
                      </span>
                    ) : null}
                  </div>
                  <div className="form-grid">
                    <Field label="المبلغ المستلم">
                      <div className="input-group">
                        <NumberInput value={c.amount} onChange={(v) => setCol((x) => ({ ...x, [o.orderId]: { ...c, amount: v } }))} placeholder="0.00" aria-label={`المبلغ المستلم للطلب ${o.ref}`} />
                        <Select value={c.currency} onChange={(v) => setCol((x) => ({ ...x, [o.orderId]: { ...c, currency: v } }))} options={currencies.map((x) => ({ value: x, label: x }))} style={{ width: 96 }} aria-label="العملة" />
                      </div>
                    </Field>
                    <Field label="طريقة القبض">
                      <Select value={c.method} onChange={(v) => setCol((x) => ({ ...x, [o.orderId]: { ...c, method: v } }))} options={optionsOf(PAYMENT_METHOD)} />
                    </Field>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <Field label="ملاحظات" hint="اختياري">
          <Textarea value={notes} onChange={setNotes} rows={2} maxLength={500} />
        </Field>
      </form>
    </Modal>
  );
}

// ═════════════════════════════ assign ═════════════════════════════
function AssignDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const s = useSession();
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 300);
  const rows = useApi<DeliverableRow[]>('/deliveries/deliverable', { q: dq || undefined });
  const couriers = useApi<Courier[]>('/couriers');
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [courierId, setCourierId] = useState('');
  const [day, setDay] = useState(todayStr());
  const [kind, setKind] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [governorate, setGovernorate] = useState('');
  const [address, setAddress] = useState('');
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [preview, setPreview] = useState<DuePreview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => newKey('dlv'));

  const all = useMemo(() => rows.data ?? [], [rows.data]);
  const lineKey = (r: DeliverableRow) => `${r.package_id}:${r.order_item_id}`;
  const byKey = useMemo(() => new Map(all.map((r) => [lineKey(r), r])), [all]);
  const selected = Object.entries(picked)
    .map(([k, v]) => ({ k, row: byKey.get(k), qty: Math.floor(Number(v)) }))
    .filter((x): x is { k: string; row: DeliverableRow; qty: number } => !!x.row && x.qty > 0);
  const lockedCustomer = selected[0]?.row.customer_id ?? null;

  const groups = useMemo(() => {
    const g = new Map<string, { id: string; name: string; phone: string; rows: DeliverableRow[] }>();
    for (const r of all) {
      const e = g.get(r.customer_id) ?? { id: r.customer_id, name: r.customer_name, phone: r.customer_phone, rows: [] };
      e.rows.push(r);
      g.set(r.customer_id, e);
    }
    return [...g.values()];
  }, [all]);

  const specKey = useDebounced(JSON.stringify(selected.map((x) => ({ packageId: x.row.package_id, orderItemId: x.row.order_item_id, qty: x.qty }))), 350);
  useEffect(() => {
    const spec = JSON.parse(specKey) as { packageId: string; orderItemId: string; qty: number }[];
    if (!spec.length) {
      setPreview(null);
      setPreviewErr(null);
      return;
    }
    let live = true;
    api
      .post<DuePreview>('/deliveries/preview', { items: spec })
      .then((r) => {
        if (live) {
          setPreview(r);
          setPreviewErr(null);
        }
      })
      .catch((e) => {
        if (live) {
          setPreview(null);
          setPreviewErr(errMessage(e));
        }
      });
    return () => {
      live = false;
    };
  }, [specKey]);

  const toggle = (r: DeliverableRow, on: boolean) =>
    setPicked((p) => {
      const n = { ...p };
      if (on) n[lineKey(r)] = String(r.available);
      else delete n[lineKey(r)];
      return n;
    });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!selected.length) return setError('اختر بنداً واحداً على الأقل من الطرود الجاهزة');
    if (!courierId) return setError('اختر المندوب');
    for (const x of selected) if (x.qty > x.row.available) return setError(`الكمية المتاحة للبند «${x.row.item_name}» هي ${x.row.available} فقط`);
    if (amount.trim() !== '' && !Number.isFinite(nonNeg(amount))) return setError('المبلغ المستحق غير صالح');
    setPending(true);
    try {
      const body: Record<string, unknown> = {
        courierId,
        items: selected.map((x) => ({ packageId: x.row.package_id, orderItemId: x.row.order_item_id, qty: x.qty })),
        scheduledFor: day ? dayToInstant(day) : null,
        kind: kind || preview?.kind,
        governorate: governorate.trim() || undefined,
        address: address.trim() || undefined,
        contactPhone: phone.trim() || undefined,
        notes: notes.trim() || undefined,
      };
      if (amount.trim() !== '') {
        body.amountDue = normalizeNumberInput(amount);
        body.amountCurrency = currency || preview?.currency || 'USD';
      }
      const r = await api.post<{ id: string; ref: string; amountDue: string; currency: string }>('/deliveries', body, { idem: key });
      toast.ok(`أُسندت التوصيلة ${r.ref}`);
      onClose();
      onCreated(r.id);
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setPending(false);
    }
  }

  const formId = 'assign-delivery';
  const currencies = s.list('finance.currencies', ['USD']);
  const governorates = s.list('orders.governorates', []);
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      persistent={pending}
      title="إسناد توصيلة إلى مندوب"
      footer={
        <>
          <button type="submit" form={formId} className="btn btn-primary" disabled={pending || selected.length === 0}>
            {pending && <Spinner size={16} />} إسناد التوصيلة
          </button>
          <button type="button" className="btn" onClick={onClose} disabled={pending}>
            إلغاء
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="stack">
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        <div>
          <div className="divider-label">1) اختر الطرود الجاهزة (توصيلة واحدة لعميل واحد)</div>
          <div className="input-group" style={{ marginBottom: '.6rem' }}>
            <TextInput value={q} onChange={setQ} placeholder="بحث برمز الطرد أو رقم الطلب أو اسم/هاتف العميل…" aria-label="بحث في الطرود الجاهزة" />
          </div>
          {rows.loading && !rows.data ? (
            <Loading />
          ) : rows.error ? (
            <ErrorState error={rows.error} onRetry={rows.reload} />
          ) : groups.length === 0 ? (
            <Empty title="لا توجد طرود جاهزة للتسليم" hint="تظهر هنا الطرود المستلمة في مستودع الوجهة والتي لم تُسنَد بالكامل." icon="box" />
          ) : (
            <div className="stack-sm" style={{ maxHeight: 320, overflow: 'auto' }}>
              {groups.map((g) => {
                const locked = lockedCustomer !== null && lockedCustomer !== g.id;
                return (
                  <div key={g.id} className="card" style={{ opacity: locked ? 0.5 : 1 }}>
                    <div className="card-head">
                      <strong>{g.name}</strong>
                      <span className="faint phone">{g.phone}</span>
                      {g.rows[0]?.delivery_governorate && <Badge tone="gray">{g.rows[0].delivery_governorate}</Badge>}
                    </div>
                    <div className="card-body" style={{ padding: '.4rem .9rem' }}>
                      {g.rows.map((r) => {
                        const k = lineKey(r);
                        const on = k in picked;
                        return (
                          <div key={k} className="part-row">
                            <label className="check" style={{ alignItems: 'flex-start' }}>
                              <input type="checkbox" checked={on} disabled={locked} onChange={(e) => toggle(r, e.target.checked)} />
                              <span>
                                {r.item_name}
                                <span className="faint" style={{ display: 'block', fontSize: '.78rem' }}>
                                  <Ref>{r.order_ref}</Ref> · <Ref>{r.package_code}</Ref> · متاح <span className="num">{fmtNum(r.available)}</span>
                                </span>
                              </span>
                            </label>
                            {on && (
                              <NumberInput
                                value={picked[k]}
                                onChange={(v) => setPicked((p) => ({ ...p, [k]: v }))}
                                style={{ width: 76 }}
                                aria-label={`كمية ${r.item_name}`}
                                invalid={Number(picked[k]) > r.available || Number(picked[k]) < 1}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {selected.length > 0 && (
          <div className="stack">
            <div className="divider-label">2) المندوب والموعد والمبلغ</div>
            <div className="form-grid">
              <Field label="المندوب" required>
                <Select
                  value={courierId}
                  onChange={setCourierId}
                  placeholder="— اختر المندوب —"
                  options={(couriers.data ?? []).map((c) => ({ value: c.id, label: `${c.full_name} — ${fmtNum(c.active_deliveries)} نشطة` }))}
                />
              </Field>
              <Field label="موعد التسليم">
                <DateInput value={day} onChange={setDay} />
              </Field>
              <Field label="نوع التوصيلة" hint="يحدّد سقف/قيمة العمولة وفق سياسة العمولات">
                <Select value={kind || preview?.kind || 'individual'} onChange={setKind} options={optionsOf(KIND)} />
              </Field>
              <Field label="هاتف التواصل" hint={preview ? `الافتراضي: ${preview.customerPhone}` : undefined}>
                <TextInput value={phone} onChange={setPhone} type="tel" ltr placeholder={preview?.customerPhone} />
              </Field>
              <Field label="المحافظة" hint={preview?.governorate ? `من الطلب: ${preview.governorate}` : undefined}>
                {governorates.length ? <Select value={governorate} onChange={setGovernorate} options={governorates.map((g) => ({ value: g, label: g }))} placeholder="— من الطلب —" /> : <TextInput value={governorate} onChange={setGovernorate} />}
              </Field>
              <Field label="العنوان" hint={preview?.address ? `من الطلب: ${preview.address}` : undefined}>
                <TextInput value={address} onChange={setAddress} maxLength={500} placeholder={preview?.address ?? undefined} />
              </Field>
            </div>

            <div className="delivery-card" style={{ boxShadow: 'none' }}>
              {previewErr ? (
                <Alert tone="danger">{previewErr}</Alert>
              ) : preview ? (
                <>
                  <div className="muted" style={{ fontSize: '.82rem' }}>المبلغ المقترح تحصيله من {preview.customerName}</div>
                  <div className="due">
                    <Money v={preview.amountDue} cur={preview.currency} strong />
                  </div>
                  <div className="faint" style={{ fontSize: '.8rem' }}>
                    {preview.perOrder.map((p, i) => (
                      <span key={p.orderId}>
                        {i > 0 && ' · '}
                        <Ref>{p.ref}</Ref> <Money v={p.dueCcy} cur={p.currency} />
                        {p.completesOrder ? ' — يُكمل الطلب فيُحصَّل الرصيد المتبقي كاملاً' : ' — تسليم جزئي: يُحصَّل ما يخص الوحدات المسلَّمة'}
                      </span>
                    ))}
                  </div>
                </>
              ) : (
                <div className="muted">
                  <Spinner size={16} /> جارٍ احتساب المبلغ المستحق…
                </div>
              )}
              <div className="form-grid" style={{ marginTop: '.4rem' }}>
                <Field label="تعديل المبلغ المطلوب (اختياري)" hint="اتركه فارغاً لاعتماد المبلغ المقترح">
                  <div className="input-group">
                    <NumberInput value={amount} onChange={setAmount} placeholder="0.00" aria-label="المبلغ المطلوب" />
                    <Select value={currency || preview?.currency || 'USD'} onChange={setCurrency} options={currencies.map((x) => ({ value: x, label: x }))} style={{ width: 96 }} aria-label="العملة" />
                  </div>
                </Field>
                <Field label="ملاحظات للمندوب">
                  <Textarea value={notes} onChange={setNotes} rows={2} maxLength={500} />
                </Field>
              </div>
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}

// ═════════════════════════════ courier screen (mobile first) ═════════════════════════════
function DeliveryCard({ r, onOpen, onOut, onOutcome }: { r: DeliveryRow; onOpen: () => void; onOut: () => Promise<unknown>; onOutcome: () => void }) {
  const active = ACTIVE_STATUS.includes(r.status);
  const phone = r.contact_phone || r.customer_phone;
  const wa = waDigits(phone);
  return (
    <article className="delivery-card" aria-label={`توصيلة ${r.ref}`}>
      <div className="spread">
        <span className="row" style={{ gap: '.4rem' }}>
          <Ref>{r.ref}</Ref>
          <StatusBadge map={DELIVERY_STATUS} value={r.status} />
          {r.kind === 'wholesale' && <Badge tone="violet">جملة</Badge>}
        </span>
        {r.scheduled_for && (
          <span className="faint" style={{ fontSize: '.82rem' }}>
            <Icon name="calendar" size={14} /> {fmtDate(r.scheduled_for)}
          </span>
        )}
      </div>
      <div>
        <strong style={{ fontSize: '1.1rem' }}>{r.customer_name}</strong>
        <div className="muted">
          <Icon name="pin" size={15} /> {[r.delivery_governorate, r.delivery_address].filter(Boolean).join(' — ') || 'لا يوجد عنوان مسجّل'}
        </div>
      </div>
      <div className="spread">
        <div>
          <div className="faint" style={{ fontSize: '.78rem' }}>المطلوب تحصيله</div>
          <div className="due">{r.amount_due != null ? <Money v={r.amount_due} cur={r.amount_currency ?? 'USD'} strong /> : '—'}</div>
        </div>
        <div style={{ textAlign: 'end' }}>
          <div className="faint" style={{ fontSize: '.78rem' }}>الوحدات</div>
          <div>
            <ItemsProgress done={r.units_delivered} total={r.units} />
          </div>
          {r.order_refs && (
            <div className="faint" style={{ fontSize: '.75rem' }}>
              <RefList value={r.order_refs} max={2} />
            </div>
          )}
        </div>
      </div>
      {active ? (
        <>
          <div className="big-actions">
            <a className="btn btn-lg" href={`tel:${phone}`}>
              <Icon name="phone" size={18} /> اتصال
            </a>
            {wa && (
              <a className="btn btn-lg" href={`https://wa.me/${wa}`} target="_blank" rel="noopener noreferrer">
                <Icon name="chat" size={18} /> واتساب
              </a>
            )}
          </div>
          <div className="big-actions" style={{ gridTemplateColumns: r.status === 'assigned' ? '1fr 1fr' : '1fr' }}>
            {r.status === 'assigned' && (
              <ActionButton className="btn btn-lg" icon="truck" onClick={onOut}>
                خرجتُ للتوصيل
              </ActionButton>
            )}
            <button type="button" className="btn btn-primary btn-lg" onClick={onOutcome}>
              <Icon name="check" size={18} /> تسجيل النتيجة
            </button>
          </div>
          <button type="button" className="link-btn" style={{ alignSelf: 'center' }} onClick={onOpen}>
            تفاصيل البنود والمحاولات
          </button>
        </>
      ) : (
        <button type="button" className="btn" onClick={onOpen}>
          <Icon name="eye" size={18} /> التفاصيل
        </button>
      )}
    </article>
  );
}

export function MyDeliveriesView() {
  const s = useSession();
  const m = useMutation();
  const [openId, setOpenId] = useState<string | null>(null);
  const [outcomeId, setOutcomeId] = useState<string | null>(null);
  const staff = s.canAny('deliveries.view_all', 'deliveries.assign');
  const mine = staff ? { courierId: s.user.id } : {};
  const active = useApi<Paged<DeliveryRow>>('/deliveries', { activeOnly: true, pageSize: 50, sort: 'scheduled', dir: 'asc', ...mine }, { refreshMs: 60000 });
  const recent = useApi<Paged<DeliveryRow>>('/deliveries', { from: todayStr(-7), pageSize: 30, ...mine }, { refreshMs: 120000 });
  const balances = useApi<CourierBalance[]>('/courier-balances', undefined, { refreshMs: 120000 });
  const reloadAll = () => {
    active.reload();
    recent.reload();
    balances.reload();
  };
  const finished = (recent.data?.rows ?? []).filter((r) => !ACTIVE_STATUS.includes(r.status));
  const mineBalances = (balances.data ?? []).filter((b) => b.courierId === s.user.id && Number(b.outstanding) !== 0);

  return (
    <>
      <PageHead
        title="توصيلاتي"
        sub={active.data ? `${fmtNum(active.data.total)} توصيلة نشطة` : undefined}
        actions={
          <button type="button" className="btn" onClick={reloadAll} aria-label="تحديث">
            <Icon name="refresh" size={18} /> تحديث
          </button>
        }
      />

      <CashSendsBanner />
      <BoxPaymentsBanner />

      {mineBalances.length > 0 && (
        <Alert tone="warn" icon="wallet">
          <strong>بعهدتك غير مسوّى:</strong>{' '}
          {mineBalances.map((b, i) => (
            <span key={b.currency}>
              {i > 0 && ' + '}
              <Money v={b.outstanding} cur={b.currency} strong /> ({fmtNum(b.collectionsCount)} قبض)
            </span>
          ))}
          . سلّمها للمحاسب لتُسوّى.
        </Alert>
      )}

      {active.loading && !active.data ? (
        <Loading />
      ) : active.error ? (
        <ErrorState error={active.error} onRetry={active.reload} />
      ) : (active.data?.rows.length ?? 0) === 0 ? (
        <Empty title="لا توجد توصيلات نشطة" hint="ستظهر هنا التوصيلات التي يسندها لك المنسّق." icon="truck" />
      ) : (
        <div className="stack">
          {active.data!.rows.map((r) => (
            <DeliveryCard
              key={r.id}
              r={r}
              onOpen={() => setOpenId(r.id)}
              onOut={() => m.run(() => api.post(`/deliveries/${r.id}/out`), { ok: 'سُجّل خروجك بالطرود', after: reloadAll })}
              onOutcome={() => setOutcomeId(r.id)}
            />
          ))}
        </div>
      )}

      {finished.length > 0 && (
        <>
          <div className="divider-label">منتهية خلال آخر 7 أيام</div>
          <div className="stack">
            {finished.map((r) => (
              <DeliveryCard key={r.id} r={r} onOpen={() => setOpenId(r.id)} onOut={async () => undefined} onOutcome={() => undefined} />
            ))}
          </div>
        </>
      )}

      <DeliveryDialog id={openId} onClose={() => setOpenId(null)} onChanged={reloadAll} />
      {outcomeId && (
        <OutcomeLoader
          id={outcomeId}
          onClose={() => setOutcomeId(null)}
          onDone={() => {
            setOutcomeId(null);
            reloadAll();
          }}
        />
      )}
    </>
  );
}
