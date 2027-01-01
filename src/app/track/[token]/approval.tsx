'use client';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import type { ConsentState } from '@/lib/order-status';
import type { OrderReview } from '@/server/portal';
import { api, errMessage } from '@/ui/api';
import { Spinner } from '@/ui/kit';
import { ADJUSTMENT_KIND, SHIPPING_METHOD_LONG } from '@/ui/labels';
import { PolicyText } from '@/ui/policy-text';

interface Answer { state: 'approved' | 'changes'; /** the order goes ahead now */ confirmed: boolean; depositDue: string | null; currency: string }

/**
 * The customer's approval on the order link: last 4 digits of the phone → review of products, prices and policy → approve, or ask for a change.
 * The server accepts the answer only for exactly what is on this screen (`seen`); if the order changed meanwhile it is loaded again.
 */
export function ApprovalFlow({ token, orderRef, state }: { token: string; orderRef: string; state: ConsentState }) {
  const router = useRouter();
  const id = useId();
  const [last4, setLast4] = useState('');
  const [data, setData] = useState<OrderReview | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Answer | null>(null);
  const base = `/public/track/${encodeURIComponent(token)}`;

  const load = async () => {
    const r = await api.post<OrderReview>(`${base}/review`, { last4 });
    setData(r);
    setAgreed(false);
  };
  const run = async (fn: () => Promise<void>) => {
    setErr('');
    setBusy(true);
    try {
      await fn();
    } catch (x) {
      const code = (x as { code?: string }).code;
      if (code === 'NOTHING_TO_APPROVE') router.refresh(); // answered in another tab, or the team already dealt with it
      if (code === 'ORDER_CHANGED') {
        setNotice(errMessage(x));
        await load().catch((y) => setErr(errMessage(y)));
      } else setErr(errMessage(x));
    }
    setBusy(false);
  };
  const open = (e: React.FormEvent) => {
    e.preventDefault();
    if (last4.replace(/[^\d٠-٩۰-۹]/g, '').length !== 4) return setErr('أدخل آخر 4 أرقام من هاتفك.');
    void run(load);
  };
  const answer = (decision: 'approve' | 'changes') => {
    if (decision === 'approve' && !agreed) return setErr('ضع إشارة على أنك قرأت السياسة ووافقت عليها.');
    if (decision === 'changes' && note.trim().length < 3) return setErr('اكتب ما الذي تريد تعديله.');
    void run(async () => {
      const r = await api.post<Answer>(`${base}/decision`, {
        last4, decision, seen: data!.seen, ...(decision === 'approve' ? { policyAccepted: true } : { note: note.trim() }),
      });
      setDone(r);
    });
  };

  if (done)
    return (
      <section className="card approval-done" role="status">
        <h1>{done.state === 'approved' ? 'شكراً، وصلت موافقتك' : 'وصلت ملاحظتك'}</h1>
        {done.state === 'approved' ? (
          <>
            {(done.confirmed || !done.depositDue) && <p>{done.confirmed ? 'بدأنا بتنفيذ طلبك' : 'سنتابع تنفيذ طلبك'}، ويمكنك متابعته من هذا الرابط نفسه.</p>}
            {done.depositDue && (
              <p>{done.confirmed ? 'المتبقي من العربون' : 'لنبدأ بتنفيذ الطلب يبقى دفع العربون'}: <b className="num nowrap" dir="ltr">{done.depositDue} {done.currency}</b></p>
            )}
          </>
        ) : (
          <p>سيراجعها فريقنا ويعدّل الطلب، ثم تفتح هذا الرابط نفسه لتوافق عليه.</p>
        )}
        <button type="button" className="btn btn-primary btn-lg" onClick={() => { setDone(null); setData(null); setAsking(false); setNote(''); setNotice(''); router.refresh(); }}>
          {done.state === 'approved' ? 'متابعة الطلب' : 'رجوع إلى الطلب'}
        </button>
      </section>
    );

  if (!data)
    return (
      <form className="track-head" onSubmit={open} noValidate>
        <div className="muted" style={{ fontSize: '.85rem' }}>طلبك <span className="ltr">{orderRef}</span></div>
        <h1 style={{ margin: '0 0 .3rem', fontSize: '1.4rem' }}>{state === 'stale' ? 'تغيّر طلبك ويحتاج موافقتك' : 'راجع طلبك ووافق عليه'}</h1>
        <p className="muted" style={{ margin: '0 0 1rem' }}>
          {state === 'stale' ? 'عدّل فريقنا تفاصيل الطلب بعد موافقتك السابقة. راجع التفاصيل الجديدة.' : state === 'changes' ? 'وصلتنا ملاحظتك. افتح الطلب لترى آخر التفاصيل.' : 'لنبدأ بتنفيذ الطلب نحتاج موافقتك على التفاصيل والسياسة.'}
        </p>
        <div className="field">
          <label htmlFor={`${id}-d`}>آخر 4 أرقام من رقم هاتفك</label>
          <input id={`${id}-d`} className="input otp-input" inputMode="numeric" autoComplete="off" maxLength={4} value={last4} onChange={(e) => { setLast4(e.target.value); setErr(''); }} aria-invalid={!!err} aria-describedby={err ? `${id}-e` : undefined} style={{ maxWidth: 220 }} />
        </div>
        {err && <div id={`${id}-e`} className="form-error" role="alert" style={{ marginTop: '.7rem' }}>{err}</div>}
        <button className="btn btn-primary btn-lg btn-block" style={{ marginTop: '1rem' }} disabled={busy}>
          {busy && <Spinner size={18} />} عرض الطلب
        </button>
      </form>
    );

  const o = data.order;
  const priced = o.items.some((i) => Number(i.total) > 0);
  const money = (v: string) => <span className="num nowrap" dir="ltr">{v} {o.currency}</span>;
  return (
    <div className="stack">
      <section className="track-head">
        <div className="muted" style={{ fontSize: '.85rem' }}>طلبك <span className="ltr">{o.ref}</span></div>
        <h1 style={{ margin: 0, fontSize: '1.4rem' }}>تأكّد من التفاصيل</h1>
        {notice && <div className="form-error" role="alert" style={{ marginTop: '.7rem' }}>{notice}</div>}
        {data.myNote && <p style={{ margin: '.7rem 0 0' }}><b>ملاحظتك السابقة:</b> {data.myNote}</p>}
        <dl className="kv" style={{ margin: '.9rem 0 0' }}>
          <dt>الاسم</dt>
          <dd>{o.customerName}</dd>
          <dt>العنوان</dt>
          <dd>{[o.governorate, o.address].filter(Boolean).join(' — ') || 'لم يُسجَّل بعد'}</dd>
          <dt>الشحن</dt>
          <dd>{SHIPPING_METHOD_LONG[o.shippingMethod] ?? o.shippingMethod}</dd>
          {o.notes && (<><dt>ملاحظات</dt><dd style={{ whiteSpace: 'pre-line' }}>{o.notes}</dd></>)}
        </dl>
      </section>

      <section className="card" aria-labelledby={`${id}-items`}>
        <div className="card-head"><h2 id={`${id}-items`} style={{ fontSize: '1.05rem', margin: 0 }}>المنتجات والأسعار</h2></div>
        <div style={{ padding: '.4rem 1.1rem .9rem' }}>
          {o.items.map((i, n) => (
            <div className="part-row" key={n}>
              <div>
                <div style={{ fontWeight: 600 }}>{i.name}</div>
                <div className="faint" style={{ fontSize: '.85rem' }}>الكمية: <span className="num">{i.qty}</span>{priced && i.qty > 1 && <> · سعر القطعة {money(i.unitPrice)}</>}</div>
              </div>
              {priced && <b>{money(i.total)}</b>}
            </div>
          ))}
          {o.adjustments.map((a, n) => (
            <div className="part-row" key={`a${n}`}><div>{ADJUSTMENT_KIND[a.kind] ?? a.kind}</div><b>{money(a.amount)}</b></div>
          ))}
          <div className="approval-total"><span>المجموع</span><b>{money(o.total)}</b></div>
          {Number(o.deposit) > 0 && <div className="spread"><span className="muted">العربون المطلوب</span><b>{money(o.deposit)}</b></div>}
        </div>
      </section>

      <section className="card" aria-labelledby={`${id}-policy`}>
        <div className="card-head">
          <h2 id={`${id}-policy`} style={{ fontSize: '1.05rem', margin: 0 }}>سياسة الطلب والاسترجاع</h2>
          <a href="/policy" target="_blank" rel="noopener">فتحها بصفحة كاملة</a>
        </div>
        <div className="policy-box" tabIndex={0} role="region" aria-label="نص السياسة"><PolicyText text={data.policy} /></div>
      </section>

      <section className="card" style={{ padding: '1rem 1.1rem' }}>
        {asking ? (
          <div className="stack">
            <div className="field">
              <label htmlFor={`${id}-n`}>ما الذي تريد تعديله؟</label>
              <textarea id={`${id}-n`} className="input" rows={3} maxLength={1000} value={note} onChange={(e) => { setNote(e.target.value); setErr(''); }} placeholder="مثلاً: المقاس 42 بدل 41، أو العنوان تغيّر" />
            </div>
            {err && <div className="form-error" role="alert">{err}</div>}
            <button type="button" className="btn btn-primary btn-lg btn-block" disabled={busy} onClick={() => answer('changes')}>{busy && <Spinner size={18} />} إرسال الملاحظة</button>
            <button type="button" className="btn btn-lg btn-block" disabled={busy} onClick={() => { setAsking(false); setErr(''); }}>رجوع</button>
          </div>
        ) : (
          <div className="stack">
            <label className="approval-check">
              <input type="checkbox" checked={agreed} onChange={(e) => { setAgreed(e.target.checked); setErr(''); }} />
              <span>قرأت سياسة الطلب والاسترجاع ووافقت عليها، وتفاصيل الطلب صحيحة.</span>
            </label>
            {err && <div className="form-error" role="alert">{err}</div>}
            <button type="button" className="btn btn-primary btn-lg btn-block" disabled={busy} onClick={() => answer('approve')}>{busy && <Spinner size={18} />} أوافق على الطلب</button>
            <button type="button" className="btn btn-lg btn-block" disabled={busy} onClick={() => { setAsking(true); setErr(''); }}>أريد تعديلاً على الطلب</button>
          </div>
        )}
      </section>
    </div>
  );
}
