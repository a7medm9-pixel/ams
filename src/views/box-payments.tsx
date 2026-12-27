'use client';
/** Customers' payments said to have arrived in a cash box: its holder answers «استلمت المبلغ» or «لم أستلمه»; until then they do not count. */
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '@/ui/api';
import { AttachmentLink } from '@/ui/attachments';
import { useMutation } from '@/ui/forms';
import { fmtDateTime, fmtMoney, timeAgo } from '@/ui/format';
import { useApi } from '@/ui/hooks';
import { Alert, Badge, Money, Ref, StatusBadge } from '@/ui/kit';
import { APPROVAL, label, PAYMENT_KIND, PAYMENT_METHOD } from '@/ui/labels';
import { useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';

export interface BoxPayment {
  id: string; orderId: string; orderRef: string; customerName: string; kind: string; amount: string; currency: string; method: string; reference: string | null; note: string | null;
  receiptAttachmentId: string | null; paidAt: string; recordedAt: string; recordedBy: string | null; problemAt: string | null; problemNote: string | null;
  boxId: string; boxName: string; holderName: string | null; late: boolean; canConfirm: boolean;
}

/** the menu badge and every open list refresh together after an answer */
const CHANGED = 'ams:box-payments';
const announce = () => window.dispatchEvent(new Event(CHANGED));

export function useBoxPayments(boxId?: string) {
  const s = useSession();
  const st = useApi<BoxPayment[]>(s.canAny('cashbox.use', 'cashbox.manage') ? '/box-payments' : null, { boxId }, { refreshMs: 60_000 });
  const { reload } = st;
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  return st;
}

/** What needs an eye: everything the holder has to answer; for the management only what was refused or left without an answer. */
export const needsEye = (r: BoxPayment) => r.canConfirm || r.late;

const MAX_ON_LANDING = 3;

/** On the box page (boxId given): every waiting payment. On the landing pages: only what needs this person's eye. */
export function BoxPaymentsBanner({ boxId, onChanged }: { boxId?: string; onChanged?: () => void }) {
  const s = useSession();
  const confirm = useConfirm();
  const m = useMutation();
  const [busy, setBusy] = useState<string | null>(null);
  const all = useBoxPayments(boxId).data ?? [];
  const rows = boxId ? all : all.filter(needsEye);
  if (!rows.length) return null;

  const act = async (id: string, path: string, body: Record<string, unknown>, ok: string) => {
    setBusy(id);
    await m.run(() => api.post(`/box-payments/${id}/${path}`, body), { ok, after: () => onChanged?.() });
    announce(); // also after a refusal: it may have been withdrawn meanwhile
    setBusy(null);
  };
  const receive = async (r: BoxPayment) => {
    const amount = fmtMoney(r.amount, r.currency);
    const yes = await confirm.confirm({
      title: 'تأكيد استلام الدفعة', confirmLabel: 'نعم، استلمته',
      message: <>المبلغ <strong>{amount}</strong> من {r.customerName} صار معك كاملاً؟ ينزل برصيد صندوقك وتُعتمد الدفعة على الطلب فوراً. إذا وصلك مبلغ مختلف فلا تؤكّد، واضغط «لم أستلمه».</>,
    });
    if (yes) await act(r.id, 'confirm', {}, `نزل ${amount} في رصيد الصندوق`);
  };
  const missing = async (r: BoxPayment) => {
    const note = await confirm.askReason({
      title: 'لم أستلم المبلغ', message: 'لن تُعتمد الدفعة ولن تنزل برصيدك، وتصل ملاحظتك لمن سجّلها وللإدارة.', confirmLabel: 'إرسال', label: 'ما الذي حصل؟', placeholder: 'مثلاً: لم يصل شيء بعد، أو وصل 80 بدل 100',
    });
    if (note !== null) await act(r.id, 'missing', { note }, 'وصلت ملاحظتك');
  };

  // a busy day must not push the courier's deliveries off the screen
  if (!boxId && rows.length > MAX_ON_LANDING) {
    const mine = rows.filter((r) => r.canConfirm).length;
    return (
      <div className="stack cash-sends" role="status">
        <Alert tone="warn" icon="wallet">
          <div className="cash-send-title">{mine ? `${mine} دفعات من الزبائن تنتظر تأكيدك` : `${rows.length} دفعات من الزبائن لم يؤكّد الصندوق استلامها`}</div>
          <div className="row" style={{ marginTop: '.5rem' }}><Link className="btn btn-primary btn-sm" href="/app/cashbox">فتح الصندوق</Link></div>
        </Alert>
      </div>
    );
  }

  return (
    <div className="stack cash-sends" role="status">
      {rows.map((r) => {
        const what = (
          <div className="small">
            {label(PAYMENT_KIND, r.kind)} · <span className="nowrap">الطلب {s.can('orders.view_all') || s.can('orders.view_assigned') ? <Link href={`/app/orders/${r.orderId}`}><Ref>{r.orderRef}</Ref></Link> : <Ref>{r.orderRef}</Ref>}</span> · {label(PAYMENT_METHOD, r.method)}
            {r.reference && <> · <span className="ltr">{r.reference}</span></>}
            {r.note && <> · {r.note}</>}
            <div>سجّلها {r.recordedBy ?? '—'} <span className="nowrap">{timeAgo(r.recordedAt)}</span> ({fmtDateTime(r.recordedAt)})</div>
          </div>
        );
        const slip = r.receiptAttachmentId && <AttachmentLink id={r.receiptAttachmentId} label="صورة الإيصال" />;
        if (r.canConfirm) {
          return (
            <Alert key={r.id} tone="warn" icon="wallet">
              <div className="cash-send-title">هل وصلك <Money v={r.amount} cur={r.currency} strong /> من {r.customerName}؟</div>
              {what}
              {r.problemNote && <div className="small">كتبتَ: «{r.problemNote}». إذا وصلك المبلغ كاملاً لاحقاً أكّد استلامه.</div>}
              <div className="row" style={{ marginTop: '.6rem' }}>
                <button type="button" className="btn btn-primary" disabled={busy === r.id} onClick={() => receive(r)}>استلمت المبلغ</button>
                <button type="button" className="btn" disabled={busy === r.id} onClick={() => missing(r)}>لم أستلمه</button>
                {slip}
              </div>
            </Alert>
          );
        }
        const holder = r.holderName ?? 'حامل الصندوق';
        return (
          <Alert key={r.id} tone={r.late ? 'danger' : 'warn'} icon={r.late ? 'alert' : 'clock'}>
            <div className="cash-send-title">
              {r.problemNote ? <>{holder} لم يؤكّد استلام <Money v={r.amount} cur={r.currency} strong /> من {r.customerName}</> : <>بانتظار تأكيد {holder}: <Money v={r.amount} cur={r.currency} strong /> من {r.customerName}</>}
            </div>
            {r.problemNote && <div>«{r.problemNote}»</div>}
            {what}
            {slip && <div className="row" style={{ marginTop: '.5rem' }}>{slip}</div>}
          </Alert>
        );
      })}
    </div>
  );
}

/** The payment columns the finance list and the order page share about the holder's answer. */
export interface BoxState { status: string; reversed_at: string | null; confirm_box_id: string | null; box_problem_note: string | null; box_holder_name: string | null; box_confirmed_by: string | null }

export const waitsForBox = (p: Pick<BoxState, 'status' | 'confirm_box_id'>) => p.status === 'pending' && !!p.confirm_box_id;

/** The status of a payment in words: whose answer it waits for, or who received it. */
export function PaymentStatus({ p }: { p: BoxState }) {
  if (waitsForBox(p)) {
    const holder = p.box_holder_name ?? 'حامل الصندوق';
    return p.box_problem_note ? (
      <><Badge tone="red">لم يؤكَّد الاستلام</Badge><div className="small muted">{holder}: «{p.box_problem_note}»</div></>
    ) : (
      <Badge tone="amber">بانتظار تأكيد {holder}</Badge>
    );
  }
  return <><StatusBadge map={APPROVAL} value={p.reversed_at ? 'void' : p.status} />{p.box_confirmed_by && <div className="small muted">استلمها {p.box_confirmed_by}</div>}</>;
}
