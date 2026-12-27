'use client';
/** Money the management sends to a box holder outside of orders: the holder confirms it, the management sees what was not confirmed. */
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, newKey } from '@/ui/api';
import { FormModal, useMutation } from '@/ui/forms';
import { fmtDateTime, fmtMoney, normalizeNumberInput, timeAgo } from '@/ui/format';
import { useApi } from '@/ui/hooks';
import { Alert, Badge, Card, Money, Ref } from '@/ui/kit';
import type { Tone } from '@/ui/labels';
import { useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';
import { needsEye, useBoxPayments } from './box-payments';

export interface CashSend {
  id: string; ref: string; boxId: string; boxName: string; holderId: string; holderName: string; amount: string; currency: string; method: string | null; note: string | null;
  status: 'pending' | 'problem' | 'received' | 'cancelled'; sentAt: string; senderName: string; answeredAt: string | null; answerNote: string | null;
  cancelledAt: string | null; cancelledBy: string | null; cancelReason: string | null; canConfirm: boolean; late: boolean;
}

const STATUS: Record<CashSend['status'], { label: string; tone: Tone }> = {
  pending: { label: 'لم يؤكَّد الاستلام', tone: 'amber' },
  problem: { label: 'فيه مشكلة', tone: 'red' },
  received: { label: 'تأكّد الاستلام', tone: 'green' },
  cancelled: { label: 'ملغى', tone: 'gray' },
};

/** the menu badge and every open banner refresh together after an answer */
const CHANGED = 'ams:cash-sends';
const announce = () => window.dispatchEvent(new Event(CHANGED));

export function useOpenSends(boxId?: string) {
  const s = useSession();
  const st = useApi<CashSend[]>(s.canAny('cashbox.use', 'cashbox.manage') ? '/cash-sends' : null, { open: true, boxId }, { refreshMs: 60_000 });
  const { reload } = st;
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  return st;
}

/** Money waiting for an answer: sent by the management, or paid by customers into the box. */
export function SendsBadge() {
  const sends = useOpenSends().data?.length ?? 0;
  const payments = useBoxPayments().data?.filter(needsEye).length ?? 0;
  const n = sends + payments;
  return n ? <span className="badge-count alert-c" aria-label={`${n} مبلغ لم يؤكَّد استلامه`}>{n}</span> : null;
}

/**
 * For the holder: "this money was sent to you — did you receive it?". For the management: "X did not confirm receiving it".
 * Shown on the landing pages and on the box page until it is answered.
 */
export function CashSendsBanner({ boxId, onChanged }: { boxId?: string; onChanged?: () => void }) {
  const s = useSession();
  const confirm = useConfirm();
  const m = useMutation();
  const [busy, setBusy] = useState<string | null>(null);
  const rows = useOpenSends(boxId).data ?? [];
  if (!rows.length) return null;
  const manager = s.can('cashbox.manage');
  const act = async (id: string, path: string, body: Record<string, unknown>, ok: string) => {
    setBusy(id);
    await m.run(() => api.post(`/cash-sends/${id}/${path}`, body), { ok, after: () => onChanged?.() });
    announce(); // also after a refusal: someone else may have answered or cancelled it meanwhile
    setBusy(null);
  };
  const receive = async (r: CashSend) => {
    const amount = fmtMoney(r.amount, r.currency);
    const yes = await confirm.confirm({
      title: 'تأكيد استلام المبلغ', confirmLabel: 'نعم، استلمته',
      message: <>المبلغ <strong>{amount}</strong> صار معك كاملاً؟ ينزل برصيد صندوقك فوراً. إذا وصلك مبلغ مختلف فلا تؤكّد، واضغط «في مشكلة».</>,
    });
    if (yes) await act(r.id, 'confirm', {}, `نزل ${amount} في رصيد الصندوق`);
  };
  const problem = async (r: CashSend) => {
    const note = await confirm.askReason({ title: 'في مشكلة بالمبلغ', message: 'لن ينزل المبلغ برصيدك، وتصل ملاحظتك للإدارة.', confirmLabel: 'إبلاغ الإدارة', label: 'ما المشكلة؟', placeholder: 'مثلاً: ما وصلني شي، أو وصلني 450 بدل 500', min: 3 });
    if (note !== null) await act(r.id, 'problem', { note }, 'وصلت ملاحظتك للإدارة');
  };
  const cancel = async (r: CashSend) => {
    const reason = await confirm.askReason({ title: `إلغاء إرسال ${fmtMoney(r.amount, r.currency)}`, message: 'يختفي المبلغ من عند حامل الصندوق ولا يدخل رصيده. يبقى السجل ظاهراً كملغى.', confirmLabel: 'إلغاء الإرسال', danger: true, label: 'السبب', min: 3 });
    if (reason !== null) await act(r.id, 'cancel', { reason }, 'أُلغي الإرسال');
  };

  return (
    <div className="stack cash-sends" role="status">
      {rows.map((r) => {
        const via = [r.method, r.note].filter(Boolean).join(' — ');
        const when = <><span className="nowrap">{timeAgo(r.sentAt)}</span> ({fmtDateTime(r.sentAt)})</>;
        if (r.canConfirm) {
          return (
            <Alert key={r.id} tone="warn" icon="wallet">
              <div className="cash-send-title">وصلك من {r.senderName} مبلغ <Money v={r.amount} cur={r.currency} strong />؟</div>
              <div className="small">أُرسل {when}{via && <> · {via}</>}. لا ينزل برصيدك قبل أن تؤكّد استلامه.</div>
              {r.status === 'problem' && <div className="small">أبلغتَ الإدارة: «{r.answerNote}». إذا وصلك المبلغ كاملاً لاحقاً أكّد استلامه.</div>}
              <div className="row" style={{ marginTop: '.6rem' }}>
                <button type="button" className="btn btn-primary" disabled={busy === r.id} onClick={() => receive(r)}>استلمت المبلغ</button>
                <button type="button" className="btn" disabled={busy === r.id} onClick={() => problem(r)}>في مشكلة</button>
              </div>
            </Alert>
          );
        }
        return (
          <Alert key={r.id} tone={r.late ? 'danger' : 'warn'} icon="alert">
            <div className="cash-send-title">
              {r.status === 'problem' ? <>{r.holderName} أبلغ عن مشكلة في <Money v={r.amount} cur={r.currency} strong /></> : <>{r.holderName} لم يؤكّد استلام <Money v={r.amount} cur={r.currency} strong /></>}
            </div>
            {r.status === 'problem' && <div>«{r.answerNote}»</div>}
            <div className="small">أُرسل {when}{via && <> · {via}</>} · {r.boxName}. لم يدخل رصيد الصندوق.</div>
            {(manager || !boxId) && (
              <div className="row" style={{ marginTop: '.5rem' }}>
                {!boxId && <Link className="btn btn-sm" href={`/app/cashbox?box=${r.boxId}`}>فتح الصندوق</Link>}
                {boxId && manager && <button type="button" className="btn btn-sm" disabled={busy === r.id} onClick={() => cancel(r)}>إلغاء الإرسال</button>}
              </div>
            )}
          </Alert>
        );
      })}
    </div>
  );
}

/** Every amount sent to this box and what happened to it. */
export function CashSendsHistory({ boxId }: { boxId: string }) {
  const { data, reload } = useApi<CashSend[]>('/cash-sends', { boxId, limit: 50 });
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  if (!data?.length) return null;
  return (
    <Card title="المبالغ المرسلة من الإدارة" pad={false}>
      <div className="table-wrap">
        <table className="table stackable">
          <thead><tr><th>أُرسل</th><th className="end">المبلغ</th><th>التفاصيل</th><th>الحالة</th></tr></thead>
          <tbody>
            {data.map((r) => (
              <tr key={r.id} style={r.status === 'cancelled' ? { opacity: 0.55 } : undefined}>
                <td data-label="أُرسل" className="nowrap"><span className="num">{fmtDateTime(r.sentAt)}</span></td>
                <td data-label="المبلغ" className="end primary"><Money v={r.amount} cur={r.currency} strong /></td>
                <td data-label="التفاصيل">من {r.senderName}{r.method && <> · {r.method}</>}{r.note && <> · {r.note}</>} <Ref>{r.ref}</Ref></td>
                <td data-label="الحالة">
                  <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>
                  <div className="faint" style={{ fontSize: '.8rem' }}>
                    {r.status === 'received' && fmtDateTime(r.answeredAt)}
                    {r.status === 'problem' && r.answerNote}
                    {r.status === 'cancelled' && <>{r.cancelledBy} · {r.cancelReason}</>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function SendCashDialog({ box, onClose, onDone }: { box: { id: string; name: string; holderName: string | null; currencies: string[] }; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const enabled = s.list('finance.currencies', ['USD']);
  const currencies = [...box.currencies.filter((c) => enabled.includes(c)), ...enabled.filter((c) => !box.currencies.includes(c))];
  const [idem] = useState(() => newKey('snd'));
  const toast = useToast();
  return (
    <FormModal
      open
      title={`إرسال مبلغ إلى ${box.holderName ?? box.name}`}
      description="مصاري من خارج الطلبات. لا تنزل برصيد الصندوق قبل أن يؤكّد حامله استلامها، ويبقى التنبيه ظاهراً عندك حتى يؤكّد. ليست مصروفاً ولا ربحاً."
      initial={{ amount: '', currency: currencies[0] ?? 'USD', method: '', note: '' }}
      fields={[
        { name: 'amount', label: 'المبلغ', type: 'money', required: true, currencies, hint: 'المبلغ الذي سيستلمه فعلاً، بعد أجور التحويل' },
        { name: 'method', label: 'كيف أُرسل', placeholder: 'مثلاً: مكتب حوالات، أو مع شخص', maxLength: 160 },
        { name: 'note', label: 'ملاحظة', type: 'textarea', rows: 2, maxLength: 1000 },
      ]}
      validate={(v) => (Number(normalizeNumberInput(String(v.amount))) > 0 ? null : 'أدخل مبلغاً أكبر من صفر')}
      submitLabel="إرسال"
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(`/cashboxes/${box.id}/sends`, { amount: normalizeNumberInput(String(v.amount)), currency: v.currency, method: v.method || null, note: v.note || null }, { idem });
        toast.ok(`سُجّل الإرسال. بانتظار تأكيد ${box.holderName ?? 'حامل الصندوق'}`);
        announce();
        onDone();
      }}
    />
  );
}
