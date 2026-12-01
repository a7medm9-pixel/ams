'use client';
import { useId, useState } from 'react';
import { api, errMessage } from '@/ui/api';
import { Spinner } from '@/ui/kit';

interface Initial {
  orderRef: string;
  submitted: boolean;
  expired: boolean;
  rating: number | null;
  comment: string | null;
}

const WORDS = ['', 'سيّئة', 'دون المتوقّع', 'مقبولة', 'جيدة', 'ممتازة'];

export function FeedbackForm({ token, initial }: { token: string; initial: Initial }) {
  const id = useId();
  const [rating, setRating] = useState(initial.rating ?? 0);
  const [comment, setComment] = useState(initial.comment ?? '');
  const [done, setDone] = useState(initial.submitted);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  if (initial.expired && !done)
    return (
      <div className="auth-card" style={{ margin: '0 auto', textAlign: 'center' }} role="status">
        <h1>انتهت صلاحية رابط التقييم</h1>
        <p className="muted" style={{ margin: 0 }}>شكراً لاختيارك لنا.</p>
      </div>
    );
  if (done)
    return (
      <div className="auth-card" style={{ margin: '0 auto', textAlign: 'center' }} role="status">
        <h1>شكراً لك!</h1>
        <p className="muted" style={{ margin: 0 }}>وصل تقييمك لفريقنا{initial.orderRef ? <> بخصوص الطلب <span className="ltr">{initial.orderRef}</span></> : null}.</p>
      </div>
    );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (rating < 1) return setErr('اختر عدد النجوم أولاً.');
    setErr('');
    setBusy(true);
    try {
      await api.post(`/public/feedback/${encodeURIComponent(token)}`, { rating, comment: comment.trim() || undefined });
      setDone(true);
    } catch (x) {
      // submitted in another tab / already counted: the customer's goal is met
      if ((x as { code?: string }).code === 'ALREADY_SUBMITTED') setDone(true);
      else setErr(errMessage(x));
      setBusy(false);
    }
  }
  return (
    <form className="auth-card" style={{ margin: '0 auto' }} onSubmit={submit} noValidate>
      <div className="stack">
        <div>
          <h1>كيف كانت تجربتك؟</h1>
          <p className="muted" style={{ margin: 0 }}>طلبك <span className="ltr">{initial.orderRef}</span></p>
        </div>
        {err && <div className="form-error" role="alert">{err}</div>}
        <div className="center">
          <div className="stars" role="radiogroup" aria-label="التقييم من 5">
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} type="button" role="radio" aria-checked={rating === n} aria-label={`${n} من 5 — ${WORDS[n]}`} className={n <= rating ? 'on' : ''} onClick={() => setRating(n)}>
                ★
              </button>
            ))}
          </div>
          <div className="muted" aria-live="polite" style={{ minHeight: '1.4rem' }}>{WORDS[rating]}</div>
        </div>
        <div className="field">
          <label htmlFor={id}>تعليقك <span className="faint small">(اختياري)</span></label>
          <textarea id={id} className="input" rows={3} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="أخبرنا بما أعجبك أو بما يمكننا تحسينه" />
        </div>
        <button className="btn btn-primary btn-lg btn-block" disabled={busy}>
          {busy && <Spinner size={18} />} إرسال التقييم
        </button>
      </div>
    </form>
  );
}
