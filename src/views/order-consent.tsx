'use client';
import { useState } from 'react';
import type { ConsentState } from '@/lib/order-status';
import { api } from '@/ui/api';
import { useMutation } from '@/ui/forms';
import { fmtDateTime } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, CopyButton, Empty, ErrorState, KV, Loading } from '@/ui/kit';
import { ADJUSTMENT_KIND, SHIPPING_METHOD_LONG } from '@/ui/labels';
import { Modal } from '@/ui/modal';
import { PolicyText } from '@/ui/policy-text';
import { useSession } from '@/ui/session';

/** The customer's approval of the order, staff side: where it stands, sending the link, and the kept proof. */
export interface Consent { needed: boolean; valid: boolean; state: ConsentState; at: string | null; note: string | null; byName: string | null }

const STATE: Record<ConsentState, { label: string; tone: 'green' | 'amber' | 'gray' | 'red' }> = {
  none: { label: 'لم يوافق بعد', tone: 'amber' },
  approved: { label: 'وافق الزبون', tone: 'green' },
  changes: { label: 'طلب تعديلاً', tone: 'red' },
  stale: { label: 'تغيّر الطلب بعد موافقته', tone: 'amber' },
  waived: { label: 'استثناء من الإدارة', tone: 'gray' },
};

export function ConsentAlert({ consent: c, confirmed, onWaive }: { consent?: Consent | null; confirmed: boolean; onWaive?: () => void }) {
  if (!c?.needed) return null;
  if (c.state === 'changes')
    return (
      <Alert tone="warn">
        <b>الزبون طلب تعديلاً:</b> {c.note}
        <div className="small">عدّل الطلب ثم أعد إرسال الرابط له ليوافق.</div>
      </Alert>
    );
  if (c.state === 'stale')
    return (
      <Alert tone="warn">
        تغيّر الطلب بعد موافقة الزبون. {confirmed ? 'الشراء متوقف حتى يوافق من جديد.' : 'أعد إرسال الرابط له ليوافق من جديد.'}
        {onWaive && <> <button type="button" className="btn btn-sm" onClick={onWaive}>متابعة باستثناء</button></>}
      </Alert>
    );
  return <Alert tone="info">الطلب بانتظار موافقة الزبون على التفاصيل والسياسة. أرسل له الرابط من زر «إرسال للزبون للموافقة». عندما يوافق ينتقل الطلب إلى المشتريات مباشرة.</Alert>;
}

export function ConsentCard({ orderId, consent: c }: { orderId: string; consent?: Consent | null }) {
  const s = useSession();
  const proof = useDisclosure();
  if (!c || (!c.needed && c.state === 'none')) return null;
  const st = STATE[c.state];
  return (
    <Card title="موافقة الزبون" actions={c.state !== 'none' && s.can('orders.view_prices') ? <button type="button" className="btn btn-sm btn-ghost" onClick={() => proof.open()}>عرض الإثبات</button> : undefined}>
      <KV
        rows={[
          ['الحالة', <Badge key="s" tone={st.tone}>{st.label}</Badge>],
          ...(c.at ? ([[c.state === 'stale' ? 'آخر جواب' : 'التاريخ', <span key="d" className="num">{fmtDateTime(c.at)}</span>]] as [string, React.ReactNode][]) : []),
          ...(c.byName ? ([['بواسطة', c.byName]] as [string, React.ReactNode][]) : []),
          ...(c.note ? ([[c.state === 'waived' ? 'السبب' : 'ملاحظة الزبون', c.note]] as [string, React.ReactNode][]) : []),
        ]}
      />
      {proof.isOpen && <ProofDialog orderId={orderId} onClose={proof.close} />}
    </Card>
  );
}

function ProofDialog({ orderId, onClose }: { orderId: string; onClose: () => void }) {
  const { data, loading, error, reload } = useApi<any[]>(`/orders/${orderId}/consents`);
  const KIND: Record<string, string> = { approved: 'وافق الزبون على الطلب والسياسة', changes: 'طلب الزبون تعديلاً', waived: 'استثناء من الإدارة' };
  return (
    <Modal open onClose={onClose} title="إثبات موافقة الزبون" size="wide">
      {loading && <Loading />}
      {error && <ErrorState error={error} onRetry={reload} />}
      {data && !data.length && <Empty title="لا يوجد جواب بعد" />}
      <div className="stack">
        {(data ?? []).map((r) => (
          <section key={r.id} className="proof-row">
            <div className="spread" style={{ flexWrap: 'wrap', gap: '.4rem' }}>
              <b>{KIND[r.kind]}</b>
              <span className="num small muted">{fmtDateTime(r.at)}</span>
            </div>
            {r.byName && <div className="small">بواسطة: {r.byName}</div>}
            {r.note && <div className="small">{r.kind === 'waived' ? 'السبب' : 'الملاحظة'}: {r.note}</div>}
            <p className="small muted" style={{ margin: '.5rem 0 .2rem' }}>{r.kind === 'waived' ? 'تفاصيل الطلب وقتها' : 'ما كان ظاهراً للزبون وقتها'}:</p>
            <ul className="small" style={{ margin: 0, paddingInlineStart: '1.2rem' }}>
              {r.snapshot.items.map((i: any, n: number) => <li key={n}>{i.name} × <span className="num">{i.qty}</span> = <span className="num" dir="ltr">{i.total} {r.snapshot.currency}</span></li>)}
              {r.snapshot.adjustments.map((a: any, n: number) => <li key={`a${n}`}>{ADJUSTMENT_KIND[a.kind] ?? a.kind}: <span className="num" dir="ltr">{a.amount} {r.snapshot.currency}</span></li>)}
            </ul>
            <div className="small">
              <b>المجموع <span className="num" dir="ltr">{r.snapshot.total} {r.snapshot.currency}</span></b> · العربون <span className="num" dir="ltr">{r.snapshot.deposit} {r.snapshot.currency}</span> · {SHIPPING_METHOD_LONG[r.snapshot.shippingMethod] ?? r.snapshot.shippingMethod}
            </div>
            <div className="small">{[r.snapshot.customerName, r.snapshot.governorate, r.snapshot.address].filter(Boolean).join(' — ')}</div>
            {r.ip && <div className="small faint">عنوان الشبكة: <span className="ltr">{r.ip}</span></div>}
            {r.kind !== 'waived' && (
              <details className="small" style={{ marginTop: '.4rem' }}>
                <summary>نص السياسة وقتها</summary>
                <PolicyText text={r.policy} />
              </details>
            )}
          </section>
        ))}
      </div>
    </Modal>
  );
}

export function SendApprovalDialog({ open, onClose, orderId, canSend, after }: { open: boolean; onClose: () => void; orderId: string; canSend: boolean; after: () => void }) {
  const { data, loading, error, reload } = useApi<{ url: string }>(open ? `/orders/${orderId}/tracking-link` : null);
  const m = useMutation();
  const [wa, setWa] = useState<string | null>(null);
  const close = () => {
    setWa(null);
    onClose();
  };
  const prepare = () =>
    m.run(async () => {
      const r = await api.post<{ waUrl: string }>(`/orders/${orderId}/notifications`, { templateKey: 'order_approval' });
      setWa(r.waUrl);
      window.open(r.waUrl, '_blank', 'noopener,noreferrer'); // some phones block this: the button below stays as the way in
    }, { ok: 'الرسالة جاهزة، أرسلها من واتساب', after });
  return (
    <Modal open={open} onClose={close} title="إرسال الطلب للزبون للموافقة">
      <div className="stack">
        <p style={{ margin: 0 }}>يفتح الزبون الرابط ويكتب آخر 4 أرقام من هاتفه، فيرى المنتجات والأسعار والسياسة ثم يوافق أو يطلب تعديلاً. لا يظهر له سعر الشراء ولا الربح.</p>
        {canSend &&
          (wa ? (
            <a className="btn btn-primary btn-lg btn-block" href={wa} target="_blank" rel="noopener noreferrer"><Icon name="chat" size={18} /> فتح واتساب</a>
          ) : (
            <ActionButton className="btn btn-primary btn-lg btn-block" icon="chat" onClick={prepare}>تجهيز رسالة واتساب</ActionButton>
          ))}
        {loading && <Loading />}
        {error && <ErrorState error={error} onRetry={reload} />}
        {data && (
          <div>
            <div className="small muted" style={{ marginBottom: '.3rem' }}>أو انسخ الرابط وأرسله بنفسك:</div>
            <div className="picked"><code className="ltr" style={{ wordBreak: 'break-all' }}>{data.url}</code><CopyButton text={data.url} label="نسخ" /></div>
          </div>
        )}
      </div>
    </Modal>
  );
}
