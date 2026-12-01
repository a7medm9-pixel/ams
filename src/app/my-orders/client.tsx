'use client';
import Link from 'next/link';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, api, errMessage } from '@/ui/api';
import { fmtDate, fmtNum, setDisplayTimezone } from '@/ui/format';
import { Spinner } from '@/ui/kit';
import { LightShell, PortalShell, SupportButton, type PublicCfg } from '../_portal/shell';
import { TrackForm } from '../_portal/track-form';

interface MyOrder {
  ref: string;
  status: string;
  statusLabel: string;
  createdAt: string;
  eta: { from: string | null; to: string | null; at: string | null };
  deliveredAt: string | null;
  itemsCount: number;
  items: { name: string | null; qty: number; cancelled: number; returned: number; delivered: number }[];
  paymentStatus: string;
  paymentLabel: string;
  money: { currency: string; total: string; paid: string; remaining: string; credit: string } | null;
  trackUrl: string;
  feedbackUrl: string | null;
}
interface Mine {
  customer: { name: string } | null;
  orders: MyOrder[];
}
type Step = 'loading' | 'phone' | 'code' | 'orders';

export function MyOrdersClient({ cfg }: { cfg: PublicCfg }) {
  const [step, setStep] = useState<Step>(cfg.otpAvailable ? 'loading' : 'phone');
  const [phone, setPhone] = useState('');
  const [data, setData] = useState<Mine | null>(null);
  const [resendIn, setResendIn] = useState(0);

  const load = useCallback(async () => {
    try {
      setData(await api.get<Mine>('/public/my-orders'));
      setStep('orders');
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setStep('phone');
      else throw e;
    }
  }, []);

  useEffect(() => {
    setDisplayTimezone(cfg.timezone);
    if (cfg.otpAvailable) load().catch(() => setStep('phone'));
  }, [cfg.otpAvailable, cfg.timezone, load]);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  async function logout() {
    await api.post('/public/logout').catch(() => undefined);
    setData(null);
    setPhone('');
    setStep('phone');
  }

  if (step === 'loading')
    return (
      <PortalShell cfg={cfg}>
        <div className="center" style={{ padding: '2rem' }}><Spinner size={30} /></div>
      </PortalShell>
    );

  if (step === 'orders' && data) return <OrdersList cfg={cfg} data={data} onLogout={logout} />;

  // honest state: without a configured code provider nobody can sign in — and no code is ever shown on screen
  if (!cfg.otpAvailable)
    return (
      <PortalShell cfg={cfg}>
        <h1>طلباتي</h1>
        <div className="auth-card" style={{ margin: '1rem auto', textAlign: 'center' }} role="status">
          <strong>الدخول برمز التحقق غير مفعّل حالياً</strong>
          <p className="muted" style={{ margin: '.4rem 0 0' }}>يمكنك متابعة أي طلب برمز التتبع الذي وصلك مع تأكيد الطلب.</p>
        </div>
        <TrackForm />
        <div className="portal-links"><SupportButton cfg={cfg} className="plain" /></div>
      </PortalShell>
    );

  return (
    <PortalShell cfg={cfg}>
      <div className="auth-card" style={{ margin: '0 auto' }}>
        {step === 'phone' && (
          <PhoneStep
            phone={phone}
            onPhone={setPhone}
            onSent={(resend) => {
              setResendIn(resend);
              setStep('code');
            }}
          />
        )}
        {step === 'code' && (
          <CodeStep
            phone={phone}
            resendIn={resendIn}
            onResent={(r) => setResendIn(r)}
            onBack={() => setStep('phone')}
            onDone={() => load().catch(() => setStep('phone'))}
          />
        )}
      </div>
      <div className="portal-links">
        <Link href="/">لدي رمز تتبع</Link>
      </div>
    </PortalShell>
  );
}

function PhoneStep({ phone, onPhone, onSent }: { phone: string; onPhone: (v: string) => void; onSent: (resendAfterSec: number) => void }) {
  const id = useId();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (phone.replace(/\D/g, '').length < 7) return setErr('اكتب رقم هاتفك كاملاً مع رمز الدولة أو بالصيغة المحلية.');
    setBusy(true);
    try {
      const r = await api.post<{ resendAfterSec: number }>('/public/otp/request', { phone });
      onSent(r.resendAfterSec ?? 60);
    } catch (x) {
      setErr(errMessage(x));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="stack" noValidate>
      <div>
        <h1>طلباتي</h1>
        <p className="muted" style={{ margin: 0 }}>أدخل رقم هاتفك المسجّل لدينا وسنرسل لك رمز تحقق عبر واتساب.</p>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      <div className="field">
        <label htmlFor={id}>رقم الهاتف</label>
        <input id={id} className="input" type="tel" inputMode="tel" autoComplete="tel" dir="ltr" value={phone} onChange={(e) => onPhone(e.target.value)} placeholder="09xx xxx xxx" autoFocus />
      </div>
      <button className="btn btn-primary btn-lg btn-block" disabled={busy}>
        {busy && <Spinner size={18} />} إرسال رمز التحقق
      </button>
    </form>
  );
}

function CodeStep({ phone, resendIn, onResent, onBack, onDone }: { phone: string; resendIn: number; onResent: (s: number) => void; onBack: () => void; onDone: () => void }) {
  const id = useId();
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (!/^\d{6}$/.test(code)) return setErr('الرمز مكوّن من 6 أرقام.');
    setBusy(true);
    try {
      await api.post('/public/otp/verify', { phone, code });
      onDone();
    } catch (x) {
      setErr(errMessage(x));
      setCode('');
      setBusy(false);
      input.current?.focus();
    }
  }
  async function resend() {
    setErr('');
    setInfo('');
    try {
      const r = await api.post<{ resendAfterSec: number }>('/public/otp/request', { phone });
      onResent(r.resendAfterSec ?? 60);
      setInfo('أرسلنا رمزاً جديداً، وصار الرمز السابق غير صالح.');
    } catch (x) {
      setErr(errMessage(x));
    }
  }
  return (
    <form onSubmit={submit} className="stack" noValidate>
      <div>
        <h1>أدخل رمز التحقق</h1>
        <p className="muted" style={{ margin: 0 }}>إن كان الرقم <span className="ltr">{phone}</span> مسجّلاً لدينا فقد أرسلنا إليه رمزاً من 6 أرقام على واتساب.</p>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      {info && <div className="form-ok" role="status">{info}</div>}
      <div className="field">
        <label htmlFor={id} className="sr-only">رمز التحقق</label>
        <input
          id={id}
          ref={input}
          className="input otp-input"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          placeholder="••••••"
          autoFocus
        />
      </div>
      <button className="btn btn-primary btn-lg btn-block" disabled={busy || code.length !== 6}>
        {busy && <Spinner size={18} />} تحقّق
      </button>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="link-btn" onClick={onBack}>تغيير الرقم</button>
        <button type="button" className="link-btn" onClick={resend} disabled={resendIn > 0}>
          {resendIn > 0 ? `إعادة الإرسال بعد ${resendIn} ثانية` : 'إعادة إرسال الرمز'}
        </button>
      </div>
    </form>
  );
}

function etaOf(o: MyOrder) {
  if (o.status === 'delivered') return `سُلّم بتاريخ ${fmtDate(o.deliveredAt)}`;
  if (o.status === 'cancelled') return 'ملغي';
  if (o.eta.from && o.eta.to) return `من ${fmtDate(o.eta.from)} إلى ${fmtDate(o.eta.to)} (تقديري)`;
  if (o.eta.at) return `حوالي ${fmtDate(o.eta.at)} (تقديري)`;
  return 'يُحدَّد لاحقاً';
}

function OrdersList({ cfg, data, onLogout }: { cfg: PublicCfg; data: Mine; onLogout: () => void }) {
  return (
    <LightShell cfg={cfg}>
      <div className="stack">
        <div className="spread" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
          <div>
            <h1 style={{ margin: 0, fontSize: '1.4rem' }}>طلباتي</h1>
            {data.customer && <div className="muted">أهلاً {data.customer.name}</div>}
          </div>
          <button type="button" className="btn btn-sm" onClick={onLogout}>تسجيل الخروج</button>
        </div>
        {data.orders.length === 0 && (
          <div className="empty">
            <b>لا توجد طلبات بعد</b>
            ستظهر طلباتك هنا فور تسجيلها.
          </div>
        )}
        {data.orders.map((o) => (
          <article className="card" key={o.ref} style={{ padding: '1rem 1.1rem' }}>
            <div className="spread" style={{ flexWrap: 'wrap', gap: '.5rem' }}>
              <strong className="ltr">{o.ref}</strong>
              <span className={`track-status ${o.status === 'delivered' ? 'done' : o.status === 'cancelled' ? 'bad' : ''}`}>{o.statusLabel}</span>
            </div>
            <dl className="kv" style={{ margin: '.7rem 0 0' }}>
              <dt>تاريخ الطلب</dt><dd>{fmtDate(o.createdAt)}</dd>
              <dt>الوصول</dt><dd>{etaOf(o)}</dd>
              {o.paymentLabel && o.status !== 'cancelled' && (<><dt>الدفع</dt><dd>{o.paymentLabel}</dd></>)}
            </dl>
            {o.items.length > 0 && (
              <div style={{ marginTop: '.6rem' }} aria-label="المنتجات">
                {o.items.map((i, n) => {
                  const active = i.qty - i.cancelled;
                  return (
                    <div className="part-row" key={n}>
                      <div>
                        <div style={{ fontWeight: 600 }}>{i.name ?? `منتج ${n + 1}`}</div>
                        <div className="faint" style={{ fontSize: '.8rem' }}>
                          الكمية: <span className="num">{fmtNum(active)}</span>
                          {i.cancelled > 0 && <> · ملغى <span className="num">{fmtNum(i.cancelled)}</span></>}
                          {i.returned > 0 && <> · مُرتجع <span className="num">{fmtNum(i.returned)}</span></>}
                        </div>
                      </div>
                      {i.delivered > 0 && <span className="track-status done" style={{ fontSize: '.8rem', padding: '.2rem .6rem' }}>سُلّم {fmtNum(i.delivered)} من {fmtNum(active)}</span>}
                    </div>
                  );
                })}
              </div>
            )}
            {o.money && o.status !== 'cancelled' && (
              <div className="money-grid" aria-label="ملخص المبالغ">
                <div><span>الإجمالي</span><b className="num">{fmtNum(o.money.total, 2)} {o.money.currency}</b></div>
                <div><span>المدفوع</span><b className="num">{fmtNum(o.money.paid, 2)} {o.money.currency}</b></div>
                <div><span>المتبقي</span><b className="num">{fmtNum(o.money.remaining, 2)} {o.money.currency}</b></div>
                {Number(o.money.credit) > 0 && <div><span>رصيد لصالحك</span><b className="num">{fmtNum(o.money.credit, 2)} {o.money.currency}</b></div>}
              </div>
            )}
            <div className="row wrap" style={{ marginTop: '.8rem' }}>
              <Link href={o.trackUrl} className="btn btn-primary">تتبّع الطلب</Link>
              {o.feedbackUrl && <Link href={o.feedbackUrl} className="btn">قيّم الطلب</Link>}
            </div>
          </article>
        ))}
        <SupportButton cfg={cfg} />
      </div>
    </LightShell>
  );
}
