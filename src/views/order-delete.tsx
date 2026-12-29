'use client';
import { useState } from 'react';
import { api } from '@/ui/api';
import { useMutation } from '@/ui/forms';
import { fmtNum } from '@/ui/format';
import { useApi } from '@/ui/hooks';
import { Alert, ErrorState, Loading, Money, Ref } from '@/ui/kit';
import { Modal } from '@/ui/modal';

interface Preview {
  ref: string;
  customer: { name: string; deletable: boolean };
  blockers: string[];
  deleted: { key: string; count: number; refs?: string[]; totals?: { currency: string; amount: string }[] }[];
  kept: { kind: string; ref: string }[];
  boxes: { name: string; lines: { currency: string; before: string; after: string }[]; countedIn: string | null }[];
  token: string;
}

const GROUP: Record<string, string> = {
  payments: 'دفعات الزبون', settlements: 'تسويات المندوب', purchases: 'عمليات الشراء', supplier_payments: 'دفعات الموردين', receipts: 'سجلات استلام البضاعة',
  packages: 'الطرود', shipments: 'الشحنات', expenses: 'المصاريف (شحن وجمارك وغيرها)', deliveries: 'التوصيلات', exceptions: 'المشاكل المسجّلة', photos: 'صور البضاعة',
  files: 'المرفقات', messages: 'الرسائل', tasks: 'المهام',
};
const KEPT: Record<string, string> = { purchase: 'عملية الشراء', package: 'الطرد', shipment: 'الشحنة', delivery: 'التوصيلة', settlement: 'تسوية المندوب' };

/** Shows exactly what goes with the order, then asks for its number and a reason. Mounted only while open, so the list is always fresh. */
export function DeleteOrderDialog({ orderId, onClose, onDeleted }: { orderId: string; onClose: () => void; onDeleted: () => void }) {
  const { data: p, loading, error, reload } = useApi<Preview>(`/orders/${orderId}/delete-preview`);
  const m = useMutation();
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  const [withCustomer, setWithCustomer] = useState(false);
  const [busy, setBusy] = useState(false);
  const blocked = !!p?.blockers.length;
  const ready = !!p && !blocked && typed.trim().toUpperCase() === p.ref.toUpperCase() && reason.trim().length >= 3;

  const submit = async () => {
    if (!p || !ready || busy) return;
    setBusy(true);
    let done = false;
    await m.run(
      async () => {
        await api.post(`/orders/${orderId}/delete`, { reason: reason.trim(), confirmRef: typed.trim(), token: p.token, withCustomer: withCustomer && p.customer.deletable });
        done = true;
      },
      { ok: `حُذف الطلب ${p.ref} نهائياً` },
    );
    setBusy(false);
    if (done) onDeleted();
    else reload(); // the list may have changed: show it as it is now
  };

  return (
    <Modal
      open
      persistent={busy}
      onClose={() => !busy && onClose()}
      title="حذف الطلب نهائياً"
      footer={
        <>
          {!blocked && (
            <button type="button" className="btn btn-danger-solid" disabled={!ready || busy} onClick={submit}>
              {busy ? 'جارٍ أخذ نسخة احتياطية ثم الحذف…' : 'حذف نهائي'}
            </button>
          )}
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{blocked ? 'إغلاق' : 'تراجع'}</button>
        </>
      }
    >
      {loading && !p && <Loading />}
      {error && !p && <ErrorState error={error} onRetry={reload} />}
      {p && blocked && (
        <div className="stack">
          <Alert tone="warn">لا يمكن حذف الطلب <Ref>{p.ref}</Ref> الآن:</Alert>
          <ul style={{ margin: 0, paddingInlineStart: '1.2rem' }}>{p.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
        </div>
      )}
      {p && !blocked && (
        <div className="stack">
          <Alert tone="danger">سيُحذف الطلب <Ref>{p.ref}</Ref> للزبون {p.customer.name} من النظام كله، ولا يمكن التراجع. إذا كان الطلب حقيقياً فاستخدم «إلغاء الطلب» بدلاً من الحذف.</Alert>
          {p.deleted.length > 0 && (
            <div>
              <div style={{ fontWeight: 600, marginBottom: '.35rem' }}>يُحذف معه:</div>
              <ul style={{ margin: 0, paddingInlineStart: '1.2rem' }}>
                {p.deleted.map((g) => (
                  <li key={g.key}>
                    {GROUP[g.key] ?? g.key}: <span className="num">{fmtNum(g.count)}</span>
                    {!!g.refs?.length && <span className="small muted"> — {g.refs.map((r, i) => <span key={r}>{i > 0 && '، '}<Ref>{r}</Ref></span>)}</span>}
                    {!!g.totals?.length && <span className="small muted"> — {g.totals.map((t, i) => <span key={t.currency}>{i > 0 && ' + '}<Money v={t.amount} cur={t.currency} dp={2} /></span>)}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {p.kept.length > 0 && (
            <div>
              <div style={{ fontWeight: 600, marginBottom: '.35rem' }}>يبقى لأن طلبات أخرى تشترك فيه (تُزال منه حصة هذا الطلب فقط):</div>
              <ul style={{ margin: 0, paddingInlineStart: '1.2rem' }}>{p.kept.map((k) => <li key={k.ref}>{KEPT[k.kind] ?? k.kind} <Ref>{k.ref}</Ref></li>)}</ul>
            </div>
          )}
          {p.boxes.map((b) => (
            <Alert key={b.name} tone="warn">
              يتغيّر رصيد «{b.name}»:{' '}
              {b.lines.map((l, i) => <span key={l.currency}>{i > 0 && '، '}من <Money v={l.before} cur={l.currency} dp={2} /> إلى <Money v={l.after} cur={l.currency} dp={2} /></span>)}.
              {b.countedIn && <> هذه المبالغ دخلت في تسكير الصندوق <Ref>{b.countedIn}</Ref>. طابق النقد الموجود بعد الحذف.</>}
            </Alert>
          ))}
          {p.customer.deletable && (
            <label className="row-nowrap" style={{ gap: '.5rem' }}>
              <input type="checkbox" checked={withCustomer} onChange={(e) => setWithCustomer(e.target.checked)} />
              <span>احذف الزبون {p.customer.name} أيضاً (ليس له طلبات أخرى)</span>
            </label>
          )}
          <div className="field">
            <label htmlFor="del-reason">سبب الحذف<span className="req">*</span></label>
            <input id="del-reason" className="input" value={reason} maxLength={500} placeholder="مثال: طلب تجريبي" onChange={(e) => setReason(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="del-ref">للتأكيد اكتب رقم الطلب<span className="req">*</span></label>
            <input id="del-ref" className="input ltr" value={typed} autoComplete="off" autoCapitalize="characters" placeholder={p.ref} onChange={(e) => setTyped(e.target.value)} />
          </div>
          <p className="small muted" style={{ margin: 0 }}>يبقى في سجل العمليات من حذف الطلب ومتى ولماذا.</p>
        </div>
      )}
    </Modal>
  );
}
