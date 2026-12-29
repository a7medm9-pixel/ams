'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState, type ReactNode } from 'react';
import { api, downloadUrl, newKey } from '@/ui/api';
import { AttachmentField, AttachmentLink, AttachmentList, type UploadedFile } from '@/ui/attachments';
import { OrderPhotos } from '@/ui/item-photos';
import { FormModal, type FieldDef } from '@/ui/forms';
import { purchaseTooLow } from '@/lib/commission-basis';
import { productLink } from '@/lib/product-link';
import { fmtDate, fmtDateTime, fmtNum, fmtPct, fmtQty, normalizeNumberInput } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, CopyButton, Empty, ErrorState, KV, Loading, MenuButton, Money, PageHead, Phone, Ref, StatusBadge, Tabs } from '@/ui/kit';
import {
  ADJUSTMENT_KIND, ADJUSTMENT_STATUS, COUNTRY, DELIVERY_STATUS, DISPUTE_STATUS, EXCEPTION_STATUS, EXCEPTION_TYPE, NOTIFY_STATUS, ORDER_STATUS, PACKAGE_STATUS,
  PAYMENT_KIND, PAYMENT_METHOD, PAYMENT_STATUS, PRIORITY, SERVICE_TYPE, SHIPPING_METHOD_LONG, SOURCE, flag, label, optionsOf, SHIP_FROM,
} from '@/ui/labels';
import { useConfirm } from '@/ui/modal';
import { useUserOptions } from '@/ui/refs';
import { useSession } from '@/ui/session';
import { useMutation } from '@/ui/forms';
import { useToast } from '@/ui/toast';
import { PaymentStatus, waitsForBox } from './box-payments';
import { ConsentAlert, ConsentCard, SendApprovalDialog } from './order-consent';
import { DeleteOrderDialog } from './order-delete';

type Tab = 'payments' | 'logistics' | 'timeline' | 'exceptions' | 'files' | 'messages';

const PROFIT_REASON: Record<string, string> = {
  SHARED_SHIPPING_COST: 'تكلفة الشحن مشتركة بين طلبات الشحنة المجمّعة ولا تُوزَّع على الطلب الواحد؛ تظهر في تقرير الشحنة.',
  COST_UNKNOWN: 'تكلفة الشراء غير مسجّلة بعد.',
  NOT_DELIVERED: 'الربح الصافي يُحتسب بعد التسليم.',
};

export function OrderDetailView({ id }: { id: string }) {
  const s = useSession();
  const m = useMutation();
  const toast = useToast();
  const { confirm, askReason } = useConfirm();
  const [tab, setTab] = useState<Tab>('payments');
  const { data, error, loading, reload } = useApi<any>(`/orders/${id}`);
  const canPay = s.canAny('payments.view', 'payments.record');
  const payments = useApi<any>(canPay ? '/payments' : null, { orderId: id, pageSize: 100 });
  const canLog = s.canAny('warehouse.view', 'warehouse.view_all', 'shipments.view', 'warehouse.scan');
  const packages = useApi<any>(canLog ? '/packages' : null, { orderId: id, pageSize: 100 });
  const canDlv = s.canAny('deliveries.view_all', 'deliveries.assign');
  const deliveries = useApi<any>(canDlv ? '/deliveries' : null, { orderId: id, pageSize: 100 });
  const canMsg = s.can('notifications.view');
  const messages = useApi<any>(canMsg ? '/notifications' : null, { orderId: id, pageSize: 50 });
  const users = useUserOptions('sales', s.can('orders.reassign'));
  const directory = useUserOptions(undefined, true);

  const payDlg = useDisclosure();
  const editDlg = useDisclosure();
  const disputeDlg = useDisclosure();
  const reassignDlg = useDisclosure();
  const adjustDlg = useDisclosure();
  const exceptionDlg = useDisclosure();
  const resolveDlg = useDisclosure<any>();
  const itemDlg = useDisclosure<any>();
  const qtyDlg = useDisclosure<any>();
  const msgDlg = useDisclosure();
  const trackDlg = useDisclosure();
  const approvalDlg = useDisclosure();
  const addItemDlg = useDisclosure();
  const deleteDlg = useDisclosure();
  const router = useRouter();

  const refreshAll = () => {
    reload();
    payments.reload();
    packages.reload();
    deliveries.reload();
    messages.reload();
  };

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return null;
  const { order: o, customer: c, items, adjustments, finance: fin, consent, events, exceptions } = data as {
    order: any; customer: any; items: any[]; adjustments: any[]; finance: any; consent: any; events: any[]; exceptions: any[];
  };
  const cur = o.currency as string;
  const done = !!o.cancelledAt || o.status === 'delivered';
  const act = (fn: () => Promise<unknown>, ok: string) => () => m.run(fn, { ok, after: refreshAll });
  const pendingAdjustments = (adjustments ?? []).filter((a: any) => a.status === 'pending');
  const canCost = s.can('orders.view_costs');
  const canProfit = s.can('orders.view_profit');
  const profitVisible = !!fin && (canCost || canProfit);

  /** management exception: go ahead without the customer's answer on the link, with a written reason */
  const waiveConsent = async () => {
    const reason = await askReason({ title: 'المتابعة دون موافقة الزبون', message: 'لم يوافق الزبون على الطلب من الرابط. هذا استثناء يُحفظ مع السبب في سجل العمليات.', confirmLabel: 'متابعة باستثناء', placeholder: 'مثلاً: وافق بالهاتف' });
    if (reason === null) return false;
    let done = false;
    await m.run(async () => { await api.post(`/orders/${id}/consents/waive`, { reason }); done = true; }, { ok: 'سُجّل الاستثناء', after: refreshAll });
    return done;
  };

  const onConfirmOrder = async () => {
    if (consent?.needed) {
      if (!s.can('orders.confirm_without_consent')) return void toast.err(consent.state === 'changes' ? 'الزبون طلب تعديلاً على الطلب. عدّله ثم أعد إرساله له.' : 'لا يمكن تأكيد الطلب قبل موافقة الزبون. أرسل له رابط الموافقة أو اطلب الاستثناء من الإدارة.');
      if (!(await waiveConsent())) return;
    }
    const needsDeposit = s.cfg['orders.require_deposit_to_confirm'] && Number(o.depositRequired) > 0 && !fin.depositSatisfied;
    if (needsDeposit) {
      if (!s.can('orders.confirm_without_deposit')) {
        const approved = Number(fin.paid ?? 0);
        const pending = Number(fin.paidPending ?? 0);
        const need = Number(o.depositRequired);
        toast.err(
          pending > 0 && approved + pending >= need
            ? 'لا يمكن تأكيد الطلب بعد: العربون مسجَّل، وبانتظار أن يؤكّد الصندوق استلامه (أو تعتمده الإدارة إن وصلها مباشرة).'
            : `لا يمكن تأكيد الطلب قبل اعتماد العربون: المعتمد ${fmtNum(approved, 2)} ${cur} من أصل ${fmtNum(need, 2)} ${cur}. سجّل دفعة إضافية أو اطلب الاستثناء من الإدارة.`,
        );
        return;
      }
      const reason = await askReason({ title: 'تأكيد دون عربون معتمد', message: 'هذا استثناء مسجَّل في سجل العمليات. اكتب سبب التأكيد.', confirmLabel: 'تأكيد استثنائي' });
      if (reason === null) return;
      await m.run(() => api.post(`/orders/${id}/confirm`, { overrideReason: reason, expectedVersion: o.version }), { ok: 'تم تأكيد الطلب (استثناء)', after: refreshAll });
      return;
    }
    if (await confirm({ title: 'تأكيد الطلب', message: 'سيصبح الطلب جاهزاً للشراء.', confirmLabel: 'تأكيد الطلب' }))
      await m.run(() => api.post(`/orders/${id}/confirm`, { expectedVersion: o.version }), { ok: 'تم تأكيد الطلب', after: refreshAll });
  };

  const menu = [
    { label: 'تعديل بيانات الطلب', icon: 'edit' as const, hidden: !s.can('orders.edit') || done, onClick: () => editDlg.open() },
    { label: 'إضافة بند', icon: 'plus' as const, hidden: !s.can('orders.edit') || done, onClick: () => addItemDlg.open() },
    { label: 'اقتراح تعديل مالي (خصم/رسوم)', icon: 'dollar' as const, hidden: !s.can('orders.adjust') || o.isDraft || !!o.cancelledAt, onClick: () => adjustDlg.open() },
    { label: 'تسجيل مشكلة / استثناء', icon: 'alert' as const, hidden: !s.can('exceptions.manage') || o.isDraft, onClick: () => exceptionDlg.open() },
    { label: 'حالة النزاع', icon: 'alert' as const, hidden: !s.can('exceptions.manage') || o.isDraft, onClick: () => disputeDlg.open() },
    {
      label: o.paused ? 'استئناف الطلب' : 'إيقاف الطلب مؤقتاً', icon: (o.paused ? 'play' : 'pause') as 'play' | 'pause', hidden: !s.can('orders.edit') || done || o.isDraft,
      onClick: async () => {
        if (o.paused) return void (await m.run(() => api.post(`/orders/${id}/pause`, { paused: false }), { ok: 'استُؤنف الطلب', after: refreshAll }));
        const reason = await askReason({ title: 'إيقاف الطلب مؤقتاً', confirmLabel: 'إيقاف' });
        if (reason !== null) await m.run(() => api.post(`/orders/${id}/pause`, { paused: true, reason }), { ok: 'أُوقف الطلب', after: refreshAll });
      },
    },
    { label: 'كشف حساب الطلب (PDF)', icon: 'link' as const, hidden: !s.can('orders.view_prices'), onClick: () => { window.open(downloadUrl(`/orders/${id}/statement`), '_blank', 'noopener'); } },
    { label: 'نقل إلى موظف مبيعات آخر', icon: 'swap' as const, hidden: !s.can('orders.reassign') || done, onClick: () => reassignDlg.open() },
    {
      label: 'اعتماد المحاسب لمالية الطلب', icon: 'ok' as const, hidden: !s.can('orders.approve_accounting') || !!o.accountingApprovedAt || o.isDraft,
      onClick: async () => {
        if (await confirm({ title: 'اعتماد مالية الطلب', message: 'يؤكد أن مبالغ الطلب والدفعات والتكاليف مراجَعة ومطابقة.', confirmLabel: 'اعتماد' }))
          await m.run(() => api.post(`/orders/${id}/approve-accounting`), { ok: 'تم الاعتماد', after: refreshAll });
      },
    },
    { divider: true, label: '', hidden: !s.can('orders.delete') && (!s.can('orders.cancel') || done || o.isDraft) },
    {
      label: 'إلغاء الطلب', icon: 'x' as const, danger: true, hidden: !s.can('orders.cancel') || done || o.isDraft,
      onClick: async () => {
        const reason = await askReason({ title: 'إلغاء الطلب', message: 'لا يمكن الإلغاء إذا وُجدت مشتريات أو طرود مرتبطة؛ أبطلها أولاً.', confirmLabel: 'إلغاء الطلب', danger: true });
        if (reason !== null) await m.run(() => api.post(`/orders/${id}/cancel`, { reason }), { ok: 'أُلغي الطلب', after: refreshAll });
      },
    },
    { label: 'حذف الطلب نهائياً', icon: 'trash' as const, danger: true, hidden: !s.can('orders.delete'), onClick: () => deleteDlg.open() },
  ];

  return (
    <>
      <PageHead
        crumbs={[{ href: '/app/orders', label: 'الطلبات' }, { label: o.ref }]}
        title={
          <span className="row-nowrap" style={{ flexWrap: 'wrap' }}>
            <Ref>{o.ref}</Ref>
            {o.isDraft ? <Badge tone="gray">مسودة</Badge> : <StatusBadge map={ORDER_STATUS} value={o.status} />}
            <StatusBadge map={PAYMENT_STATUS} value={o.paymentStatus} />
            {o.disputeStatus !== 'none' && <StatusBadge map={DISPUTE_STATUS} value={o.disputeStatus} />}
            {o.paused && <Badge tone="amber">موقوف</Badge>}
          </span>
        }
        sub={`أُنشئ ${fmtDateTime(o.createdAt)}${directory.byId[o.salesId] ? ` · ${directory.byId[o.salesId]}` : ''}`}
        actions={
          <>
            {o.isDraft && s.can('orders.create') && (
              <ActionButton className="btn btn-primary" icon="send" onClick={act(() => api.post(`/orders/${id}/submit`, { expectedVersion: o.version }), 'تم إرسال الطلب')}>
                إرسال الطلب
              </ActionButton>
            )}
            {consent?.needed && (
              <button type="button" className="btn btn-primary" onClick={() => approvalDlg.open()}>
                <Icon name="send" size={16} /> إرسال للزبون للموافقة
              </button>
            )}
            {!o.isDraft && !o.confirmedAt && !o.cancelledAt && s.can('orders.confirm') && (
              <ActionButton className={`btn ${consent?.needed ? '' : 'btn-primary'}`} icon="ok" onClick={onConfirmOrder}>
                تأكيد الطلب
              </ActionButton>
            )}
            {!o.isDraft && !o.cancelledAt && s.can('payments.record') && (
              <button type="button" className="btn" onClick={() => payDlg.open()}>
                <Icon name="wallet" size={16} /> تسجيل دفعة
              </button>
            )}
            <button type="button" className="btn" onClick={() => trackDlg.open()}>
              <Icon name="link" size={16} /> رابط التتبع
            </button>
            {canMsg && s.can('notifications.send') && !o.isDraft && (
              <button type="button" className="btn" onClick={() => msgDlg.open()}>
                <Icon name="chat" size={16} /> رسالة للعميل
              </button>
            )}
            <MenuButton label="المزيد" items={menu} />
          </>
        }
      />

      {o.cancelledAt && <Alert tone="danger">أُلغي هذا الطلب في {fmtDateTime(o.cancelledAt)} — السبب: {o.cancelReason}</Alert>}
      {o.paused && <Alert tone="warn">الطلب موقوف مؤقتاً{o.pauseReason ? ` — ${o.pauseReason}` : ''}</Alert>}
      {exceptions?.some((e: any) => e.status === 'open') && <Alert tone="warn" icon="alert">بهذا الطلب {exceptions.filter((e: any) => e.status === 'open').length} مشكلة مفتوحة — راجع تبويب «المشاكل».</Alert>}
      <ConsentAlert consent={consent} confirmed={!!o.confirmedAt} onWaive={o.confirmedAt && s.can('orders.confirm_without_consent') ? () => void waiveConsent() : undefined} />
      {pendingAdjustments.length > 0 && <Alert tone="info">تعديلات مالية بانتظار الاعتماد: {pendingAdjustments.length}</Alert>}

      <div className="grid-2-1" style={{ alignItems: 'start' }}>
        <div className="stack" style={{ minWidth: 0 }}>
          <Card title="بنود الطلب" pad={false} actions={!done && s.can('orders.edit') ? <button className="btn btn-sm" onClick={() => addItemDlg.open()}><Icon name="plus" size={14} /> بند</button> : undefined}>
            <div className="table-wrap">
              <table className="table stackable">
                <thead>
                  <tr>
                    <th>المنتج</th>
                    <th className="end">الكمية</th>
                    <th className="end">سعر الوحدة</th>
                    <th className="end">الإجمالي</th>
                    <th>التقدّم</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {items.map((it: any) => {
                    const active = it.qty - (it.qtyCancelled ?? 0);
                    return (
                      <tr key={it.id}>
                        <td data-label="المنتج" className="primary">
                          <div style={{ fontWeight: 600 }}>{it.name}</div>
                          {it.url && <a href={it.url} target="_blank" rel="noopener noreferrer nofollow" className="small ltr">{safeHost(it.url)}</a>}
                          {it.sitePrice != null && <div className="small muted">سعر الموقع <Money v={it.sitePrice} cur={it.siteCurrency ?? 'USD'} dp={2} /></div>}
                          {it.costUsd != null && <div className="small muted">تكلفة الشراء <Money v={it.costUsd} cur="USD" />{it.costIsPlanned ? ' (تقديرية)' : ''}</div>}
                        </td>
                        <td data-label="الكمية" className="end"><span className="num">{fmtNum(active)}</span>{it.qtyCancelled ? <span className="small muted"> ({it.qtyCancelled} ملغاة)</span> : null}</td>
                        <td data-label="سعر الوحدة" className="end"><Money v={it.sellUnitPrice} cur={cur} dp={2} /></td>
                        <td data-label="الإجمالي" className="end"><Money v={it.lineTotal} cur={cur} /></td>
                        <td data-label="التقدّم">
                          <div className="row" style={{ gap: '.3rem' }}>
                            <Badge tone={it.qtyPurchased >= active ? 'green' : it.qtyPurchased ? 'amber' : 'gray'} plain>شراء {it.qtyPurchased}/{active}</Badge>
                            <Badge tone={it.qtyPackaged >= active ? 'green' : it.qtyPackaged ? 'amber' : 'gray'} plain>استلام {it.qtyPackaged}/{active}</Badge>
                            <Badge tone={it.qtyDelivered >= active ? 'green' : it.qtyDelivered ? 'amber' : 'gray'} plain>تسليم {it.qtyDelivered}/{active}</Badge>
                            {it.qtyReturned ? <Badge tone="amber" plain>مرتجع {it.qtyReturned}</Badge> : null}
                          </div>
                        </td>
                        <td data-label="" className="end">
                          {s.can('orders.edit') && !done && (
                            <MenuButton
                              iconOnly
                              label="إجراءات البند"
                              small
                              items={[
                                { label: 'تعديل البند', icon: 'edit', onClick: () => itemDlg.open(it) },
                                { label: 'إلغاء كمية', icon: 'x', hidden: o.isDraft || it.qtyPurchased >= active, onClick: () => qtyDlg.open(it) },
                                {
                                  label: 'حذف البند', icon: 'trash', danger: true, hidden: !o.isDraft || items.length < 2,
                                  onClick: async () => {
                                    if (await confirm({ title: 'حذف البند', message: it.name, confirmLabel: 'حذف', danger: true })) await m.run(() => api.del(`/order-items/${it.id}`), { ok: 'حُذف البند', after: refreshAll });
                                  },
                                },
                              ]}
                            />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  {(adjustments ?? []).map((a: any) => (
                    <tr key={a.id}>
                      <td colSpan={3}>
                        {label(ADJUSTMENT_KIND, a.kind)} <span className="small muted">— {a.reason}</span>
                      </td>
                      <td className="end"><Money v={a.kind === 'discount' ? `-${a.amount}` : a.amount} cur={cur} /></td>
                      <td colSpan={2}>
                        <span className="row-nowrap">
                          <StatusBadge map={ADJUSTMENT_STATUS} value={a.status} />
                          {a.status === 'pending' && s.can('orders.approve_adjustment') && (
                            <>
                              <ActionButton small className="btn btn-primary" onClick={act(() => api.post(`/adjustments/${a.id}/decide`, { decision: 'approved' }), 'اعتُمد التعديل')}>اعتماد</ActionButton>
                              <ActionButton small className="btn" onClick={act(() => api.post(`/adjustments/${a.id}/decide`, { decision: 'rejected' }), 'رُفض التعديل')}>رفض</ActionButton>
                            </>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td colSpan={3} style={{ fontWeight: 700 }}>صافي قيمة الطلب</td>
                    <td className="end" style={{ fontWeight: 700 }}><Money v={fin.netValue} cur={cur} /></td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </Card>

          {!o.isDraft && <OrderPhotos orderId={o.id} />}

          <Tabs<Tab>
            label="تفاصيل الطلب"
            value={tab}
            onChange={setTab}
            tabs={[
              { key: 'payments', label: 'الدفعات', count: payments.data?.total ?? null, hidden: !canPay },
              { key: 'logistics', label: 'الطرود والتوصيل', count: (packages.data?.total ?? 0) + (deliveries.data?.total ?? 0) || null, hidden: !canLog && !canDlv },
              { key: 'timeline', label: 'الخط الزمني', count: events?.length ?? null },
              { key: 'exceptions', label: 'المشاكل', count: exceptions?.length || null },
              { key: 'files', label: 'المرفقات' },
              { key: 'messages', label: 'رسائل العميل', count: messages.data?.total ?? null, hidden: !canMsg },
            ]}
          />

          {tab === 'payments' && canPay && (
            <Card pad={false}>
              {payments.loading && !payments.data ? <Loading /> : (payments.data?.rows ?? []).length === 0 ? (
                <Empty title="لا توجد دفعات" icon="wallet" hint="سجّل العربون أو أي دفعة لاحقة من زر «تسجيل دفعة»." />
              ) : (
                <div className="table-wrap">
                  <table className="table stackable">
                    <thead><tr><th>النوع</th><th className="end">المبلغ</th><th>الطريقة</th><th>الحالة</th><th>سجّلها</th><th>التاريخ</th><th /></tr></thead>
                    <tbody>
                      {payments.data.rows.map((p: any) => (
                        <tr key={p.id} style={p.entry_kind === 'reversal' ? { opacity: 0.75 } : undefined}>
                          <td data-label="النوع" className="primary">
                            {p.entry_kind === 'reversal' ? 'قيد عكسي' : label(PAYMENT_KIND, p.kind)}
                            {p.reference && <div className="small muted ltr">{p.reference}</div>}
                            {p.receipt_attachment_id && <AttachmentLink id={p.receipt_attachment_id} label="الإيصال" />}
                          </td>
                          <td data-label="المبلغ" className="end">
                            <Money v={p.amount} cur={p.currency} />
                            {p.currency !== 'USD' && <div className="small muted">≈ <Money v={p.usd_amount} cur="USD" /></div>}
                          </td>
                          <td data-label="الطريقة">{label(PAYMENT_METHOD, p.method)}</td>
                          <td data-label="الحالة">
                            <PaymentStatus p={p} />
                            {p.reject_reason && <div className="small muted">{p.reject_reason}</div>}
                            {p.delivery_id && p.status === 'approved' ? null : p.delivery_id && <div className="small muted">نقد لدى المندوب</div>}
                          </td>
                          <td data-label="سجّلها">{p.received_by_name ?? p.created_by_name ?? '—'}</td>
                          <td data-label="التاريخ" className="nowrap"><span className="num">{fmtDate(p.paid_at)}</span></td>
                          <td data-label="" className="end">
                            <span className="row-nowrap">
                              {waitsForBox(p) && !s.can('payments.approve') && p.created_by === s.user.id && (
                                <ActionButton
                                  small className="btn"
                                  onClick={async () => {
                                    const reason = await askReason({ title: 'إلغاء الدفعة', message: 'تُلغى الدفعة قبل أن يؤكّدها الصندوق. سجّلها من جديد بالبيانات الصحيحة إن لزم.', confirmLabel: 'إلغاء الدفعة', danger: true, label: 'السبب' });
                                    if (reason !== null) await m.run(() => api.post(`/payments/${p.id}/reject`, { reason }), { ok: 'أُلغيت الدفعة', after: refreshAll });
                                  }}
                                >
                                  إلغاء
                                </ActionButton>
                              )}
                              {p.status === 'pending' && s.can('payments.approve') && (
                                <>
                                  {!waitsForBox(p) && <ActionButton small className="btn btn-primary" onClick={act(() => api.post(`/payments/${p.id}/approve`), 'اعتُمدت الدفعة')}>اعتماد</ActionButton>}
                                  <ActionButton
                                    small className="btn"
                                    onClick={async () => {
                                      const reason = await askReason({ title: 'رفض الدفعة', confirmLabel: 'رفض', danger: true });
                                      if (reason !== null) await m.run(() => api.post(`/payments/${p.id}/reject`, { reason }), { ok: 'رُفضت الدفعة', after: refreshAll });
                                    }}
                                  >
                                    رفض
                                  </ActionButton>
                                </>
                              )}
                              {p.status === 'approved' && p.entry_kind === 'payment' && !p.reversed_at && s.can('payments.reverse') && (
                                <ActionButton
                                  small className="btn btn-ghost"
                                  onClick={async () => {
                                    const reason = await askReason({ title: 'عكس الدفعة', message: 'يُسجَّل قيد عكسي ولا يُحذف الأصل.', confirmLabel: 'عكس', danger: true });
                                    if (reason !== null) await m.run(() => api.post(`/payments/${p.id}/reverse`, { reason }), { ok: 'سُجّل القيد العكسي', after: refreshAll });
                                  }}
                                >
                                  عكس
                                </ActionButton>
                              )}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {tab === 'logistics' && (
            <div className="stack">
              {canLog && (
                <Card title="الطرود" pad={false}>
                  {(packages.data?.rows ?? []).length === 0 ? <Empty title="لا توجد طرود بعد" icon="box" hint="تظهر الطرود بعد استلام المشتريات في المستودع." /> : (
                    <div className="table-wrap">
                      <table className="table stackable">
                        <thead><tr><th>الطرد</th><th>الحالة</th><th>المستودع</th><th>الشحنة</th><th>الوزن</th></tr></thead>
                        <tbody>
                          {packages.data.rows.map((p: any) => (
                            <tr key={p.id}>
                              <td data-label="الطرد" className="primary"><Link href={`/app/packages?tab=cartons&q=${encodeURIComponent(p.code)}`}><Ref>{p.code}</Ref></Link></td>
                              <td data-label="الحالة"><StatusBadge map={PACKAGE_STATUS} value={p.status} /></td>
                              <td data-label="المستودع">{p.warehouse_name ?? '—'}</td>
                              <td data-label="الشحنة">{p.shipment_id ? <Link href={`/app/shipments/${p.shipment_id}`}><Ref>{p.shipment_ref}</Ref></Link> : <span className="faint">—</span>}</td>
                              <td data-label="الوزن"><span className="num">{p.weight_kg ? fmtNum(p.weight_kg, 1) : '—'}</span> كغ</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Card>
              )}
              {canDlv && (
                <Card title="التوصيل" pad={false}>
                  {(deliveries.data?.rows ?? []).length === 0 ? <Empty title="لا توجد توصيلات" icon="truck" /> : (
                    <div className="table-wrap">
                      <table className="table stackable">
                        <thead><tr><th>التوصيلة</th><th>الحالة</th><th>المندوب</th><th className="end">المبلغ المطلوب</th><th className="end">المحصَّل</th></tr></thead>
                        <tbody>
                          {deliveries.data.rows.map((d: any) => (
                            <tr key={d.id}>
                              <td data-label="التوصيلة" className="primary"><Link href={`/app/deliveries?q=${encodeURIComponent(d.ref)}`}><Ref>{d.ref}</Ref></Link></td>
                              <td data-label="الحالة"><StatusBadge map={DELIVERY_STATUS} value={d.status} /></td>
                              <td data-label="المندوب">{d.courier_name}</td>
                              <td data-label="المبلغ المطلوب" className="end"><Money v={d.amount_due} cur={d.amount_currency} /></td>
                              <td data-label="المحصَّل" className="end"><Money v={d.collected_usd} cur="USD" /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </Card>
              )}
            </div>
          )}

          {tab === 'timeline' && (
            <Card>
              {(events ?? []).length === 0 ? <Empty title="لا أحداث بعد" /> : (
                <ol className="timeline">
                  {[...events].reverse().map((e: any) => (
                    <li key={e.id} className={e.visibility === 'public' ? 'public' : undefined}>
                      <div className="spread">
                        <strong>{e.title}</strong>
                        <span className="small muted num">{fmtDateTime(e.occurred_at)}</span>
                      </div>
                      <div className="small muted">
                        {e.qty_total > 1 || e.qty_reached < e.qty_total ? `${e.qty_reached} من ${e.qty_total} قطعة · ` : ''}
                        {e.visibility === 'public' ? 'يظهر للعميل' : 'داخلي'} · {e.source === 'system' ? 'تلقائي' : 'يدوي'}
                      </div>
                      {e.note && <div className="small">{e.note}</div>}
                    </li>
                  ))}
                </ol>
              )}
            </Card>
          )}

          {tab === 'exceptions' && (
            <Card pad={false} actions={s.can('exceptions.manage') && !o.isDraft ? <button className="btn btn-sm" onClick={() => exceptionDlg.open()}><Icon name="plus" size={14} /> مشكلة</button> : undefined}>
              {(exceptions ?? []).length === 0 ? <Empty title="لا توجد مشاكل مسجّلة" icon="ok" /> : (
                <div className="table-wrap">
                  <table className="table stackable">
                    <thead><tr><th>النوع</th><th>الوصف</th><th>الأولوية</th><th>الحالة</th><th /></tr></thead>
                    <tbody>
                      {exceptions.map((x: any) => (
                        <tr key={x.id}>
                          <td data-label="النوع" className="primary">{label(EXCEPTION_TYPE, x.type)}</td>
                          <td data-label="الوصف">{x.description}{x.resolution && <div className="small muted">الحل: {x.resolution}</div>}</td>
                          <td data-label="الأولوية"><StatusBadge map={PRIORITY} value={x.priority} /></td>
                          <td data-label="الحالة"><StatusBadge map={EXCEPTION_STATUS} value={x.status} /></td>
                          <td data-label="" className="end">
                            {x.status === 'open' && s.can('exceptions.manage') && <button className="btn btn-sm" onClick={() => resolveDlg.open(x)}>معالجة</button>}
                            {x.status !== 'open' && s.can('exceptions.manage') && (
                              <ActionButton
                                small className="btn btn-ghost"
                                onClick={async () => {
                                  const reason = await askReason({ title: 'إعادة فتح المشكلة', confirmLabel: 'إعادة فتح' });
                                  if (reason !== null) await m.run(() => api.post(`/exceptions/${x.id}/reopen`, { reason }), { ok: 'أُعيد فتح المشكلة', after: refreshAll });
                                }}
                              >
                                إعادة فتح
                              </ActionButton>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {tab === 'files' && (
            <Card>
              <AttachmentList
                entityType="orders"
                entityId={id}
                kinds={['document', 'invoice', 'receipt', 'other']}
                canUpload={s.canAny('orders.edit', 'orders.create', 'purchases.record', 'payments.record')}
                canDelete={s.canAny('orders.edit', 'settings.manage')}
                title="ملفات الطلب"
                empty="لا توجد ملفات على هذا الطلب"
              />
            </Card>
          )}

          {tab === 'messages' && canMsg && (
            <Card pad={false}>
              {(messages.data?.rows ?? []).length === 0 ? <Empty title="لا توجد رسائل" icon="chat" hint="رسائل واتساب تُجهَّز هنا. لا يُرسَل شيء تلقائياً ما لم يُهيَّأ مزوّد واتساب في الإعدادات." /> : (
                <div className="table-wrap">
                  <table className="table stackable">
                    <thead><tr><th>الرسالة</th><th>الحالة</th><th>التاريخ</th><th /></tr></thead>
                    <tbody>
                      {messages.data.rows.map((n: any) => (
                        <tr key={n.id}>
                          <td data-label="الرسالة" className="primary"><div className="small" style={{ maxWidth: 480 }}>{n.body}</div></td>
                          <td data-label="الحالة"><StatusBadge map={NOTIFY_STATUS} value={n.status} /></td>
                          <td data-label="التاريخ" className="nowrap"><span className="num">{fmtDateTime(n.created_at)}</span></td>
                          <td data-label="" className="end">
                            <span className="row-nowrap">
                              {n.waUrl && ['prepared', 'not_configured', 'failed'].includes(n.status) && <a className="btn btn-sm btn-primary" href={n.waUrl} target="_blank" rel="noopener noreferrer"><Icon name="chat" size={14} /> فتح في واتساب</a>}
                              {['prepared', 'not_configured', 'failed'].includes(n.status) && s.can('notifications.send') && (
                                <ActionButton small className="btn" onClick={act(() => api.post(`/notifications/${n.id}/confirm-sent`), 'سُجّل الإرسال')}>تم الإرسال</ActionButton>
                              )}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
        </div>

        <div className="stack sticky-col" style={{ minWidth: 0 }}>
          <Card title="العميل" actions={s.can('customers.view') ? <Link className="btn btn-sm btn-ghost" href={`/app/customers/${c.id}`}>الملف</Link> : undefined}>
            <KV
              rows={[
                ['الاسم', <strong key="n">{c.full_name}</strong>],
                ['الهاتف', <span key="p" className="row-nowrap"><Phone v={c.phone} />{c.phone && <CopyButton text={c.phone} label="" small />}</span>],
                ...(c.whatsapp_phone ? ([['واتساب', <Phone key="w" v={c.whatsapp_phone} />]] as [string, ReactNode][]) : []),
                ['العنوان', [o.governorate, o.address].filter(Boolean).join(' — ') || '—'],
              ]}
            />
          </Card>

          {!o.isDraft && <ConsentCard orderId={id} consent={consent} />}

          <Card title="المالية">
            <KV
              rows={[
                ['صافي قيمة الطلب', <Money key="a" v={fin.netValue} cur={cur} strong />],
                ['المدفوع (معتمد)', <Money key="b" v={fin.paid} cur={cur} />],
                ...(Number(fin.paidPending) > 0 ? ([['بانتظار الاعتماد/التسوية', <Money key="c" v={fin.paidPending} cur={cur} />]] as [string, ReactNode][]) : []),
                ['المتبقي', <Money key="d" v={fin.remaining} cur={cur} strong />],
                ...(Number(fin.creditBalance) > 0 ? ([['رصيد دائن للعميل', <Money key="e" v={fin.creditBalance} cur={cur} />]] as [string, ReactNode][]) : []),
                ['العربون المطلوب', <span key="f"><Money v={o.depositRequired} cur={cur} /> {fin.depositSatisfied ? <Badge tone="green" plain>مكتمل</Badge> : <Badge tone="amber" plain>غير مكتمل</Badge>}</span>],
              ]}
            />
            {fin.commissionGpUsd != null && o.serviceType !== 'shipping_only' && (
              <>
                <hr style={{ margin: '.8rem 0' }} />
                <KV
                  rows={[
                    ['سعر البيع', <Money key="cs" v={fin.netValueUsd} cur="USD" />],
                    ['− سعر الشراء الذي كتبه المندوب', <Money key="cp" v={fin.commissionPurchaseUsd} cur="USD" />],
                    ...(fin.commissionCosts ? ([['− الشحن والجمارك والتوصيل', <Money key="cc" v={fin.commissionCosts.totalUsd} cur="USD" />]] as [string, ReactNode][]) : []),
                    ['= الربح الذي تُحسب منه العمولة', <Money key="cg" v={fin.commissionGpUsd} cur="USD" strong />],
                    ...(fin.commissionRate != null
                      ? ([[`عمولة المندوب (${fmtQty(fin.commissionRate * 100, 2)}% من الربح)`, <Money key="cm" v={fin.commissionUsd} cur="USD" strong />]] as [string, ReactNode][])
                      : []),
                  ]}
                />
                {fin.commissionCosts && (Number(fin.commissionCosts.totalUsd) === 0 || fin.commissionCosts.pending > 0 || fin.commissionCosts.shared) && (
                  <p className="small" style={{ color: 'var(--amber-ink)', marginBottom: 0 }}>
                    {fin.commissionCosts.shared
                      ? 'الطلب في شحنة مشتركة: سجّل حصته من الشحن والجمارك كمصروف على الطلب نفسه لتُخصم.'
                      : fin.commissionCosts.pending > 0
                        ? `${fmtNum(fin.commissionCosts.pending)} مصروف بانتظار الاعتماد ولم يُخصم بعد.`
                        : 'لم تُسجَّل بعد مصاريف شحن أو جمارك أو توصيل لهذا الطلب، والرقم سينقص بعد تسجيلها.'}
                  </p>
                )}
                {purchaseTooLow(Number(fin.netValueUsd), Number(fin.commissionPurchaseUsd)) && (
                  <p className="small" style={{ color: 'var(--amber-ink)', marginBottom: 0 }}>سعر الشراء المسجّل قليل جداً مقارنة بسعر البيع. راجع الرقم وعملته في بنود الطلب.</p>
                )}
                {Number(fin.itemsWithoutSitePrice) > 0 && (
                  <p className="small" style={{ color: 'var(--amber-ink)', marginBottom: 0 }}>{fmtNum(fin.itemsWithoutSitePrice)} بند بلا سعر موقع: تُحسب عمولته على تكلفة الشراء الفعلية.</p>
                )}
              </>
            )}
            {profitVisible && (
              <>
                <hr style={{ margin: '.8rem 0' }} />
                <KV
                  rows={[
                    ...(canCost ? ([['تكلفة الشراء', fin.costUsd == null ? <span key="x" className="faint">غير متاح</span> : <span key="x"><Money v={fin.costUsd} cur="USD" />{fin.costIsPlanned ? ' (تقديرية)' : ''}</span>]] as [string, ReactNode][]) : []),
                    ...(canProfit
                      ? ([
                          ['Gross Profit (المبيعات − الشراء)', fin.grossProfitUsd == null ? <span key="y" className="faint">غير متاح</span> : <Money key="y" v={fin.grossProfitUsd} cur="USD" strong />],
                          ['هامش الربح', fin.marginPct == null ? <span key="z" className="faint">—</span> : <span key="z" className="ltr">{fmtPct(fin.marginPct)}</span>],
                          ['مصاريف مباشرة على الطلب', <Money key="w" v={fin.directExpensesUsd} cur="USD" />],
                        ] as [string, ReactNode][])
                      : []),
                  ]}
                />
                {canProfit && fin.profitUnavailableReason && <p className="small muted" style={{ marginBottom: 0 }}>{PROFIT_REASON[fin.profitUnavailableReason] ?? 'الربح الصافي غير متاح لهذا الطلب.'}</p>}
                {canProfit && fin.profitProvisional && <p className="small" style={{ color: 'var(--amber-ink)', marginBottom: 0 }}>الأرقام مؤقتة: لم يكتمل التسليم أو الإغلاق المالي.</p>}
              </>
            )}
          </Card>

          <Card title="بيانات الطلب">
            <KV
              rows={[
                ['الخدمة', label(SERVICE_TYPE, o.serviceType)],
                ['المصدر', label(SOURCE, o.source)],
                ['مستودع الشحن', o.purchaseCountry ? `${flag(o.purchaseCountry)} ${SHIP_FROM[o.purchaseCountry] ?? COUNTRY[o.purchaseCountry] ?? o.purchaseCountry}` : '—'],
                ['الشحن', label(SHIPPING_METHOD_LONG, o.shippingMethod)],
                ['العملة', <span key="c" className="ltr">{cur}{cur !== 'USD' ? ` · ${fmtNum(o.fxRate, 4)} لكل 1$` : ''}</span>],
                ['الوصول المتوقع', o.etaFrom && o.etaTo ? `${fmtDate(o.etaFrom)} – ${fmtDate(o.etaTo)}` : o.expectedAt ? fmtDate(o.expectedAt) : '—'],
                ...(o.confirmedAt ? ([['تاريخ التأكيد', fmtDateTime(o.confirmedAt)]] as [string, string][]) : []),
                ...(o.deliveredAt ? ([['تاريخ التسليم', fmtDateTime(o.deliveredAt)]] as [string, string][]) : []),
                ...(o.accountingApprovedAt ? ([['اعتماد المحاسب', fmtDateTime(o.accountingApprovedAt)]] as [string, string][]) : []),
              ]}
            />
            {o.customerNotes && <p className="small" style={{ marginBottom: 0 }}><b>ملاحظات للعميل:</b> {o.customerNotes}</p>}
            {o.internalNotes && <p className="small" style={{ marginBottom: 0 }}><b>ملاحظات داخلية:</b> {o.internalNotes}</p>}
          </Card>
        </div>
      </div>

      <PaymentDialog open={payDlg.isOpen} onClose={payDlg.close} orderId={id} cur={cur} remaining={fin.remaining} after={refreshAll} />
      <TrackingDialog open={trackDlg.isOpen} onClose={trackDlg.close} orderId={id} canRegen={s.can('orders.edit')} />
      {deleteDlg.isOpen && <DeleteOrderDialog orderId={id} onClose={deleteDlg.close} onDeleted={() => router.replace('/app/orders')} />}
      <SendApprovalDialog open={approvalDlg.isOpen} onClose={approvalDlg.close} orderId={id} canSend={s.can('notifications.send')} after={refreshAll} />
      <MessageDialog open={msgDlg.isOpen} onClose={msgDlg.close} orderId={id} after={refreshAll} />

      <FormModal
        open={editDlg.isOpen}
        title="تعديل بيانات الطلب"
        onClose={editDlg.close}
        initial={{ governorate: o.governorate ?? '', address: o.address ?? '', depositRequired: String(Number(o.depositRequired)), customerNotes: o.customerNotes ?? '', internalNotes: o.internalNotes ?? '', shippingMethod: o.shippingMethod ?? 'fast', serviceType: o.serviceType, purchaseCountry: o.purchaseCountry ?? '' }}
        fields={[
          { name: 'serviceType', label: 'نوع الخدمة', type: 'select', options: optionsOf(SERVICE_TYPE), required: true },
          { name: 'purchaseCountry', label: 'مستودع الشحن', type: 'select', required: true, hint: 'يحدّد طريقة حساب العمولة', options: [...Object.entries(SHIP_FROM).map(([value, l]) => ({ value, label: l })), ...(o.purchaseCountry && !SHIP_FROM[o.purchaseCountry] ? [{ value: o.purchaseCountry, label: COUNTRY[o.purchaseCountry] ?? o.purchaseCountry }] : [])] },
          { name: 'shippingMethod', label: 'طريقة الشحن', type: 'select', options: optionsOf(SHIPPING_METHOD_LONG), required: true },
          { name: 'governorate', label: 'المحافظة', type: 'select', options: s.list('orders.governorates').map((g) => ({ value: g, label: g })) },
          { name: 'address', label: 'العنوان', type: 'text' },
          { name: 'depositRequired', label: `العربون المطلوب (${cur})`, type: 'number' },
          { name: 'customerNotes', label: 'ملاحظات للعميل', type: 'textarea', span: 2 },
          { name: 'internalNotes', label: 'ملاحظات داخلية', type: 'textarea', span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.patch(`/orders/${id}`, { ...v, depositRequired: normalizeNumberInput(String(v.depositRequired || '0')), governorate: v.governorate || null, address: v.address || null, customerNotes: v.customerNotes || null, internalNotes: v.internalNotes || null, expectedVersion: o.version });
          toast.ok('حُفظت التعديلات');
          refreshAll();
        }}
      />

      <FormModal
        open={disputeDlg.isOpen}
        title="حالة النزاع"
        onClose={disputeDlg.close}
        initial={{ status: o.disputeStatus === 'open' ? 'resolved' : 'open', note: '' }}
        fields={[
          { name: 'status', label: 'الحالة', type: 'select', required: true, options: optionsOf({ open: 'فتح نزاع', resolved: 'نزاع محلول', none: 'بلا نزاع' }) },
          { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post(`/orders/${id}/dispute`, { status: v.status, note: v.note || undefined });
          toast.ok('حُدّثت حالة النزاع');
          refreshAll();
        }}
      />

      <FormModal
        open={reassignDlg.isOpen}
        title="نقل الطلب إلى موظف مبيعات آخر"
        description="النقل يغيّر موظف المبيعات المنسوب إليه الطلب (وبالتالي العمولة). يُسجَّل السبب في سجل العمليات."
        onClose={reassignDlg.close}
        initial={{ salesId: '', reason: '' }}
        fields={[
          { name: 'salesId', label: 'موظف المبيعات', type: 'select', required: true, options: users.options.filter((u) => u.value !== o.salesId) },
          { name: 'reason', label: 'السبب', type: 'textarea', required: true, span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post(`/orders/${id}/reassign`, { salesId: v.salesId, reason: v.reason });
          toast.ok('نُقل الطلب');
          refreshAll();
        }}
      />

      <FormModal
        open={adjustDlg.isOpen}
        title="اقتراح تعديل مالي"
        description="لا تُعدَّل أسعار البنود بعد التأكيد؛ يُسجَّل تعديل مستقل يعتمده المسؤول ويظهر في الإجمالي."
        onClose={adjustDlg.close}
        initial={{ kind: 'discount', amount: '', reason: '' }}
        fields={[
          { name: 'kind', label: 'النوع', type: 'select', required: true, options: optionsOf(ADJUSTMENT_KIND) },
          { name: 'amount', label: `المبلغ (${cur})`, type: 'number', required: true },
          { name: 'reason', label: 'السبب', type: 'textarea', required: true, span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post(`/orders/${id}/adjustments`, { kind: v.kind, amount: normalizeNumberInput(String(v.amount)), reason: v.reason });
          toast.ok('سُجّل التعديل بانتظار الاعتماد');
          refreshAll();
        }}
      />

      <FormModal
        open={exceptionDlg.isOpen}
        title="تسجيل مشكلة على الطلب"
        onClose={exceptionDlg.close}
        initial={{ type: 'supplier_delay', priority: 'normal', description: '', orderItemId: '' }}
        fields={[
          { name: 'type', label: 'نوع المشكلة', type: 'select', required: true, options: optionsOf(EXCEPTION_TYPE) },
          { name: 'priority', label: 'الأولوية', type: 'select', options: Object.entries(PRIORITY).map(([value, v]) => ({ value, label: v.label })) },
          { name: 'orderItemId', label: 'البند المتأثر (اختياري)', type: 'select', options: items.map((i: any) => ({ value: i.id, label: i.name })), span: 2 },
          { name: 'description', label: 'الوصف', type: 'textarea', required: true, span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post('/exceptions', { orderId: id, type: v.type, priority: v.priority || 'normal', description: v.description, orderItemId: v.orderItemId || undefined });
          toast.ok('سُجّلت المشكلة');
          setTab('exceptions');
          refreshAll();
        }}
      />

      <FormModal
        open={resolveDlg.isOpen}
        title="معالجة المشكلة"
        description={resolveDlg.value?.description}
        onClose={resolveDlg.close}
        initial={{ resolution: '', dismiss: false }}
        fields={[
          { name: 'resolution', label: 'ما الذي تم؟', type: 'textarea', required: true, span: 2 },
          { name: 'dismiss', label: 'إهمال المشكلة (ليست مشكلة حقيقية)', type: 'checkbox', span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post(`/exceptions/${resolveDlg.value.id}/resolve`, { resolution: v.resolution, dismiss: !!v.dismiss });
          toast.ok('تمت المعالجة');
          refreshAll();
        }}
      />

      <FormModal
        open={itemDlg.isOpen}
        title="تعديل البند"
        onClose={itemDlg.close}
        initial={{
          name: itemDlg.value?.name ?? '', qty: String(itemDlg.value?.qty ?? 1), sellUnitPrice: String(Number(itemDlg.value?.sellUnitPrice ?? 0)), url: itemDlg.value?.url ?? '',
          sitePrice: itemDlg.value?.sitePrice != null ? String(Number(itemDlg.value.sitePrice)) : '', siteCurrency: itemDlg.value?.siteCurrency ?? 'USD',
        }}
        fields={[
          { name: 'name', label: 'المنتج', type: 'text', required: true, span: 2 },
          { name: 'qty', label: 'الكمية', type: 'number', required: true },
          { name: 'sellUnitPrice', label: `سعر البيع (${cur})`, type: 'number', required: true },
          { name: 'sitePrice', label: 'سعر الشراء من الموقع', type: 'money', currencyName: 'siteCurrency', currencies: s.list('finance.currencies', ['USD']), required: itemDlg.value?.sitePrice != null, hint: 'تُحسب عمولة الموظف من الفرق بين سعر البيع وهذا السعر' },
          { name: 'url', label: 'رابط المنتج', type: 'text', ltr: true, span: 2 },
        ]}
        onSubmit={async (v) => {
          const it = itemDlg.value;
          const site = String(v.sitePrice ?? '').trim();
          const siteChanged = (site === '' ? null : Number(normalizeNumberInput(site))) !== (it.sitePrice != null ? Number(it.sitePrice) : null) || (site !== '' && v.siteCurrency !== (it.siteCurrency ?? 'USD'));
          const sellChanged = Number(normalizeNumberInput(String(v.sellUnitPrice))) !== Number(it.sellUnitPrice ?? 0);
          await api.patch(`/order-items/${it.id}`, {
            name: v.name, qty: parseInt(String(v.qty)), url: productLink(v.url) || null,
            ...(sellChanged ? { sellUnitPrice: normalizeNumberInput(String(v.sellUnitPrice)) } : {}),
            ...(siteChanged ? { sitePrice: site === '' ? null : normalizeNumberInput(site), siteCurrency: v.siteCurrency } : {}),
          });
          toast.ok('حُفظ البند');
          refreshAll();
        }}
      />

      <FormModal
        open={addItemDlg.isOpen}
        title="إضافة بند"
        onClose={addItemDlg.close}
        initial={{ name: '', qty: '1', sellUnitPrice: '', url: '', sitePrice: '', siteCurrency: 'USD' }}
        fields={[
          { name: 'name', label: 'المنتج', type: 'text', required: true, span: 2 },
          { name: 'qty', label: 'الكمية', type: 'number', required: true },
          { name: 'sellUnitPrice', label: `سعر البيع (${cur})`, type: 'number', required: true },
          { name: 'sitePrice', label: 'سعر الشراء من الموقع', type: 'money', currencyName: 'siteCurrency', currencies: s.list('finance.currencies', ['USD']), required: o.serviceType !== 'shipping_only' },
          { name: 'url', label: 'رابط المنتج', type: 'text', ltr: true, span: 2 },
        ]}
        onSubmit={async (v) => {
          const site = String(v.sitePrice ?? '').trim();
          await api.post(`/orders/${id}/items`, {
            name: v.name, qty: parseInt(String(v.qty)), sellUnitPrice: normalizeNumberInput(String(v.sellUnitPrice)), url: productLink(v.url) || undefined, expectedVersion: o.version,
            ...(site ? { sitePrice: normalizeNumberInput(site), siteCurrency: v.siteCurrency } : {}),
          });
          toast.ok('أُضيف البند');
          refreshAll();
        }}
      />

      <FormModal
        open={qtyDlg.isOpen}
        title="إلغاء كمية من البند"
        description={`${qtyDlg.value?.name ?? ''} — يمكن إلغاء ما لم يُشترَ بعد فقط.`}
        onClose={qtyDlg.close}
        initial={{ qty: '1', reason: '' }}
        fields={[
          { name: 'qty', label: 'الكمية المُلغاة', type: 'number', required: true },
          { name: 'reason', label: 'السبب', type: 'textarea', required: true, span: 2 },
        ]}
        onSubmit={async (v) => {
          await api.post(`/order-items/${qtyDlg.value.id}/cancel-qty`, { qty: parseInt(String(v.qty)), reason: v.reason });
          toast.ok('أُلغيت الكمية');
          refreshAll();
        }}
      />
    </>
  );
}

function safeHost(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return 'رابط';
  }
}

// ───────────────────────────── dialogs ─────────────────────────────
/** the money went straight to the management (a transfer to the owner), not into a cash box */
const MANAGEMENT = 'management';

function PaymentDialog({ open, onClose, orderId, cur, remaining, after }: { open: boolean; onClose: () => void; orderId: string; cur: string; remaining: string; after: () => void }) {
  const s = useSession();
  const toast = useToast();
  const [key, setKey] = useState(() => newKey('pay'));
  const currencies = s.list('finance.currencies', ['USD']);
  // where the money arrived decides who says so: the holder of the box, or the management for money sent straight to it
  const boxes = useApi<{ id: string; name: string; holderName: string; mine: boolean }[]>(s.can('payments.record') ? '/payments/boxes' : null);
  const boxOf = (v: Record<string, any>) => (boxes.data ?? []).find((b) => b.id === v.box);
  const fields: FieldDef[] = [
    ...(boxes.data?.length
      ? [{ name: 'box', label: 'أين وصل المبلغ؟', type: 'select', required: true, span: 2, options: [...boxes.data.map((b) => ({ value: b.id, label: `${b.name} — ${b.holderName}` })), { value: MANAGEMENT, label: 'للإدارة مباشرة (ليس للصندوق)' }] } as FieldDef]
      : []),
    { name: 'kind', label: 'نوع الدفعة', type: 'select', required: true, options: [{ value: 'deposit', label: 'عربون' }, { value: 'later', label: 'دفعة لاحقة' }] },
    { name: 'amount', label: 'المبلغ', type: 'money', currencyName: 'currency', currencies, required: true, span: 2, hint: Number(remaining) > 0 ? `المتبقي على الطلب: ${fmtNum(remaining, 2)} ${cur}` : undefined },
    { name: 'method', label: 'طريقة الدفع', type: 'select', required: true, options: s.list('finance.payment_methods', ['cash']).map((x) => ({ value: x, label: label(PAYMENT_METHOD, x) })) },
    { name: 'reference', label: 'رقم الحوالة / المرجع', type: 'text', ltr: true },
    { name: 'note', label: 'ملاحظة', type: 'textarea', span: 2 },
  ];
  return (
    <FormModal
      open={open && (!!boxes.data || !!boxes.error)}
      title="تسجيل دفعة"
      description="تُقفل عملة الدفعة وسعر صرفها وقت التسجيل."
      onClose={onClose}
      validate={() => (boxes.data ? null : 'تعذّر تحميل الصناديق. أغلق النافذة وأعد فتح الصفحة.')}
      initial={{ box: boxes.data?.find((b) => b.mine)?.id ?? (boxes.data?.length === 1 ? boxes.data[0].id : ''), kind: 'deposit', amount: '', currency: cur, method: s.list('finance.payment_methods', ['cash'])[0] ?? 'cash', reference: '', note: '', receipt: null as UploadedFile | null }}
      fields={fields}
      onSubmit={async (v) => {
        let approved = false; // the box holder's own entry, or an approver's for money sent to the management
        try {
          const r = await api.post<{ status: string }>('/payments', { orderId, cashBoxId: boxOf(v)?.id, kind: v.kind, amount: normalizeNumberInput(String(v.amount)), currency: v.currency, method: v.method, reference: v.reference || undefined, note: v.note || undefined, receiptAttachmentId: v.receipt?.id }, { idem: key });
          approved = r.status === 'approved';
        } catch (e) {
          throw e; // the same key is reused on retry so a double click can never record the payment twice
        }
        setKey(newKey('pay'));
        const box = boxOf(v);
        toast.ok(approved ? 'سُجّلت الدفعة واعتُمدت' : box ? `سُجّلت الدفعة، وبانتظار تأكيد ${box.holderName}` : 'سُجّلت الدفعة وبانتظار الاعتماد');
        after();
      }}
    >
      {(v, set) => (
        <div style={{ marginTop: '.8rem' }}>
          <AttachmentField label="إيصال الدفعة أو صورة الحوالة" kind="receipt" camera value={v.receipt} onChange={(f) => set({ receipt: f })} hint="صورة أو PDF يراه من يؤكّد استلام المبلغ." />
          <p className="small muted" style={{ marginTop: '.6rem' }}>
            {boxOf(v) && !boxOf(v)!.mine
              ? `يصل طلب التأكيد إلى ${boxOf(v)!.holderName}: لا تُحتسب الدفعة قبل أن يؤكّد استلام المبلغ.`
              : boxOf(v) ? 'يدخل المبلغ رصيد صندوقك فوراً.' : s.can('payments.approve') ? '' : 'تنتظر الدفعة اعتماد الإدارة أو المحاسب قبل أن تُحتسب.'}
          </p>
        </div>
      )}
    </FormModal>
  );
}

function TrackingDialog({ open, onClose, orderId, canRegen }: { open: boolean; onClose: () => void; orderId: string; canRegen: boolean }) {
  const { data, loading, error, reload } = useApi<{ url: string; token: string }>(open ? `/orders/${orderId}/tracking-link` : null);
  const { askReason } = useConfirm();
  const m = useMutation();
  return (
    <FormModal
      open={open}
      title="رابط تتبع العميل"
      description="رابط سرّي لا يكشف أي تكلفة أو ربح أو بيانات داخلية. يمكن لأي شخص يملكه رؤية حالة الطلب فقط."
      onClose={onClose}
      initial={{}}
      fields={[]}
      submitLabel="إغلاق"
      onSubmit={() => undefined}
    >
      {() => (
        <div className="stack" style={{ marginTop: '.5rem' }}>
          {loading && <Loading />}
          {error && <ErrorState error={error} onRetry={reload} />}
          {data && (
            <>
              <div className="picked"><code className="ltr" style={{ wordBreak: 'break-all' }}>{data.url}</code><CopyButton text={data.url} label="نسخ" /></div>
              {canRegen && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={async () => {
                    const reason = await askReason({ title: 'إعادة إصدار الرابط', message: 'سيتوقف الرابط القديم عن العمل فوراً.', confirmLabel: 'إعادة إصدار', danger: true });
                    if (reason !== null) await m.run(() => api.post(`/orders/${orderId}/tracking-link/regenerate`, { reason }), { ok: 'صدر رابط جديد', after: reload });
                  }}
                >
                  <Icon name="refresh" size={14} /> إبطال الرابط وإصدار رابط جديد
                </button>
              )}
            </>
          )}
        </div>
      )}
    </FormModal>
  );
}

function MessageDialog({ open, onClose, orderId, after }: { open: boolean; onClose: () => void; orderId: string; after: () => void }) {
  const { data: templates } = useApi<any[]>(open ? '/notification-templates' : null);
  const toast = useToast();
  const opts = useMemo(() => (templates ?? []).filter((t) => t.enabled).map((t) => ({ value: t.key, label: t.name_ar })), [templates]);
  return (
    <FormModal
      open={open}
      title="رسالة واتساب للعميل"
      description="تُجهَّز الرسالة من قالب ويُفتح واتساب برقم العميل لتراجعها وترسلها بنفسك. لا يُرسَل شيء تلقائياً."
      onClose={onClose}
      initial={{ templateKey: '' }}
      fields={[{ name: 'templateKey', label: 'القالب', type: 'select', required: true, options: opts, span: 2 }]}
      submitLabel="تجهيز الرسالة"
      onSubmit={async (v) => {
        const r = await api.post<{ waUrl?: string; body?: string }>(`/orders/${orderId}/notifications`, { templateKey: v.templateKey });
        toast.ok('جُهّزت الرسالة — افتحها من تبويب «رسائل العميل»');
        if (r?.waUrl) window.open(r.waUrl, '_blank', 'noopener,noreferrer');
        after();
      }}
    />
  );
}
