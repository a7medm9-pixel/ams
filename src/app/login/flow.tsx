'use client';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, errMessage } from '@/ui/api';
import { AccountName, Checkbox, Field, TextInput } from '@/ui/forms';
import { Icon } from '@/ui/icons';
import { CopyButton, Spinner } from '@/ui/kit';

export type Step = 'credentials' | 'password' | 'enroll' | 'mfa' | 'recovery';

/** "30 يوماً", "7 أيام" */
const daysText = (n: number) => (n === 1 ? 'يوم واحد' : n === 2 ? 'يومين' : n <= 10 ? `${n} أيام` : `${n} يوماً`);

export function LoginFlow({ next, initialStep, company, tagline, username, trustDays }: { next: string; initialStep: Step; company: string; tagline: string; username: string; trustDays: number }) {
  const [step, setStep] = useState<Step>(initialStep);
  const [pwd, setPwd] = useState(''); // kept only in memory, only to reuse as "current password" in the forced-change step
  const [user, setUser] = useState(username);
  const [recovery, setRecovery] = useState<string[]>([]);

  const enter = () => window.location.assign(next);
  const route = (n: string) => {
    if (n === 'app') enter();
    else if (n === 'change_password') setStep('password');
    else if (n === 'mfa') setStep('mfa');
    else if (n === 'enroll_mfa') setStep('enroll');
  };
  /** after the password change: ask the server what is still needed */
  async function afterPassword() {
    const me = await api.get<{ security: { ready: boolean; mfaEnrolled: boolean; mfaRequired: boolean } }>('/auth/me');
    if (me.security.ready) enter();
    else setStep(me.security.mfaEnrolled ? 'mfa' : 'enroll');
  }

  return (
    <div className="portal" style={{ minHeight: '100dvh' }}>
      <div className="portal-top">
        <div className="brand" style={{ borderBottom: 0 }}>
          <div className="brand-mark" aria-hidden="true">AS</div>
          <div className="brand-text">
            <b>{company || 'AS GROUP'}</b>
            <span>نظام الإدارة</span>
          </div>
        </div>
      </div>
      <div className="portal-main">
        <div className="auth-card">
          {step === 'credentials' && <Credentials onDone={(n, u, p) => { setUser(u); setPwd(p); route(n); }} tagline={tagline} />}
          {step === 'password' && <ChangePassword username={user} initialCurrent={pwd} onDone={afterPassword} />}
          {step === 'enroll' && <Enroll onDone={(codes) => { setRecovery(codes); setStep('recovery'); }} />}
          {step === 'recovery' && <Recovery codes={recovery} onDone={enter} />}
          {step === 'mfa' && <Verify onDone={enter} trustDays={trustDays} />}
        </div>
      </div>
      <div className="portal-foot">AS GROUP Management System</div>
    </div>
  );
}

function Credentials({ onDone, tagline }: { onDone: (next: string, username: string, password: string) => void; tagline: string }) {
  const [u, setU] = useState('');
  const [p, setP] = useState('');
  const [show, setShow] = useState(false);
  const [err, setErr] = useState('');
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setWrong(false);
    if (!u.trim() || !p) return setErr('أدخل اسم المستخدم وكلمة المرور');
    setBusy(true);
    try {
      const r = await api.post<{ next: string }>('/auth/login', { username: u.trim(), password: p });
      onDone(r.next, u.trim(), p);
    } catch (x) {
      setErr(errMessage(x));
      setWrong(x instanceof ApiError && x.code === 'INVALID_CREDENTIALS');
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} method="post" className="stack" noValidate>
      <div>
        <h1>تسجيل الدخول</h1>
        <p className="muted" style={{ margin: 0 }}>{tagline || 'أدخل بيانات حسابك للمتابعة'}</p>
      </div>
      {err && (
        <div className="form-error" role="alert">
          {err}
          {wrong && <div className="small">اضغط زر العين لترى ما كُتب: قد يكون الهاتف ملأ كلمة مرور قديمة. امسحها واكتب الجديدة.</div>}
        </div>
      )}
      <Field label="اسم المستخدم" htmlFor="u" required>
        <TextInput id="u" name="username" ltr autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={u} onChange={setU} autoFocus />
      </Field>
      <Field label="كلمة المرور" htmlFor="p" required>
        <div className="input-group">
          <TextInput id="p" name="password" ltr type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="current-password" value={p} onChange={setP} />
          <button type="button" className="btn btn-icon" onClick={() => setShow((s) => !s)} aria-label={show ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'} aria-pressed={show}>
            <Icon name="eye" />
          </button>
        </div>
      </Field>
      <button className="btn btn-primary btn-lg btn-block" disabled={busy}>
        {busy && <Spinner size={18} />} دخول
      </button>
      <p className="small muted center" style={{ margin: 0 }}>نسيت كلمة المرور؟ اطلب من مدير النظام رابط استعادة لحسابك.</p>
    </form>
  );
}

function ChangePassword({ username, initialCurrent, onDone }: { username: string; initialCurrent: string; onDone: () => Promise<void> }) {
  const [cur, setCur] = useState(initialCurrent);
  const [n1, setN1] = useState('');
  const [n2, setN2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (n1 !== n2) return setErr('تأكيد كلمة المرور غير مطابق');
    setBusy(true);
    try {
      await api.post('/auth/password', { current: cur, next: n1 });
      await onDone();
    } catch (x) {
      setErr(errMessage(x));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} method="post" className="stack" noValidate>
      <div>
        <h1>تغيير كلمة المرور</h1>
        <p className="muted" style={{ margin: 0 }}>كلمة المرور الحالية مؤقتة. اختر كلمة مرور خاصة بك للمتابعة.</p>
      </div>
      <AccountName username={username} />
      {err && <div className="form-error" role="alert">{err}</div>}
      {!initialCurrent && (
        <Field label="كلمة المرور الحالية" htmlFor="cur" required>
          <TextInput id="cur" ltr type="password" autoComplete="current-password" value={cur} onChange={setCur} />
        </Field>
      )}
      <Field label="كلمة المرور الجديدة" htmlFor="n1" required hint="أحرف وأرقام معاً، ولا تحتوي على اسم المستخدم">
        <TextInput id="n1" name="new-password" ltr type="password" autoComplete="new-password" value={n1} onChange={setN1} autoFocus />
      </Field>
      <Field label="تأكيد كلمة المرور الجديدة" htmlFor="n2" required>
        <TextInput id="n2" name="new-password-again" ltr type="password" autoComplete="new-password" value={n2} onChange={setN2} />
      </Field>
      <button className="btn btn-primary btn-lg btn-block" disabled={busy}>
        {busy && <Spinner size={18} />} حفظ ومتابعة
      </button>
    </form>
  );
}

function Enroll({ onDone }: { onDone: (codes: string[]) => void }) {
  const [info, setInfo] = useState<{ secret: string; uri: string; qrSvg: string } | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api.post('/auth/2fa/begin').then(setInfo).catch((e) => setErr(errMessage(e)));
  }, []);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const r = await api.post<{ recoveryCodes: string[] }>('/auth/2fa/confirm', { code: code.replace(/\s/g, '') });
      onDone(r.recoveryCodes);
    } catch (x) {
      setErr(errMessage(x));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="stack" noValidate>
      <div>
        <h1>تفعيل المصادقة الثنائية</h1>
        <p className="muted" style={{ margin: 0 }}>سياسة الأمان تتطلب رمزاً إضافياً عند الدخول. امسح الرمز بتطبيق مصادقة (Google Authenticator أو Microsoft Authenticator أو Authy).</p>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      {!info && !err && <div className="center"><Spinner size={28} /></div>}
      {info && (
        <>
          <div className="center">
            {/* SVG generated by our own server from the otpauth URI */}
            <div style={{ display: 'inline-block', padding: 8, border: '1px solid var(--line)', borderRadius: 12, background: '#fff' }} dangerouslySetInnerHTML={{ __html: info.qrSvg }} />
          </div>
          <details>
            <summary className="small muted" style={{ cursor: 'pointer' }}>لا يمكنني المسح — إدخال المفتاح يدوياً</summary>
            <div className="row" style={{ marginTop: '.5rem' }}>
              <code className="ltr" style={{ background: 'var(--surface-2)', padding: '.3rem .6rem', borderRadius: 8, wordBreak: 'break-all' }}>{info.secret}</code>
              <CopyButton text={info.secret} />
            </div>
          </details>
          <Field label="الرمز المكوّن من 6 أرقام" htmlFor="c" required>
            <TextInput id="c" className="otp-input" inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={setCode} autoFocus />
          </Field>
          <button className="btn btn-primary btn-lg btn-block" disabled={busy || code.replace(/\s/g, '').length < 6}>
            {busy && <Spinner size={18} />} تأكيد وتفعيل
          </button>
        </>
      )}
    </form>
  );
}

function Recovery({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <div className="stack">
      <div>
        <h1>رموز الاسترداد</h1>
        <p className="muted" style={{ margin: 0 }}>احتفظ بهذه الرموز في مكان آمن. كل رمز يعمل مرة واحدة إذا فقدت هاتفك. <b>لن تظهر مرة أخرى.</b></p>
      </div>
      <div className="grid grid-2 grid-keep-2" style={{ gap: '.4rem' }}>
        {codes.map((c) => (
          <code key={c} className="ltr center" style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', padding: '.4rem', borderRadius: 8, fontWeight: 700 }}>{c}</code>
        ))}
      </div>
      <div className="row">
        <CopyButton text={codes.join('\n')} label="نسخ الرموز" />
        <button type="button" className="btn btn-sm" onClick={() => window.print()}><Icon name="print" size={16} /> طباعة</button>
      </div>
      <label className="check"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> حفظتُ الرموز في مكان آمن</label>
      <button className="btn btn-primary btn-lg btn-block" disabled={!saved} onClick={onDone}>متابعة إلى النظام</button>
    </div>
  );
}

function Verify({ onDone, trustDays }: { onDone: () => void; trustDays: number }) {
  const [code, setCode] = useState('');
  const [trust, setTrust] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      await api.post('/auth/2fa/verify', { code: code.trim(), trustDevice: trust });
      onDone();
    } catch (x) {
      setErr(errMessage(x));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="stack" noValidate>
      <div>
        <h1>رمز التحقق</h1>
        <p className="muted" style={{ margin: 0 }}>أدخل الرمز الظاهر في تطبيق المصادقة، أو أحد رموز الاسترداد.</p>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      <Field label="رمز التحقق" htmlFor="v" required>
        <TextInput id="v" className="otp-input" inputMode="text" autoComplete="one-time-code" maxLength={16} value={code} onChange={setCode} autoFocus />
      </Field>
      {trustDays > 0 && (
        <div>
          <Checkbox checked={trust} onChange={setTrust} label={`لا تطلب الرمز على هذا الجهاز لمدة ${daysText(trustDays)}`} />
          <p className="small muted" style={{ margin: '.25rem 0 0' }}>تبقى كلمة المرور مطلوبة. لا تختر هذا على جهاز يستخدمه غيرك.</p>
        </div>
      )}
      <button className="btn btn-primary btn-lg btn-block" disabled={busy || code.trim().length < 6}>
        {busy && <Spinner size={18} />} تحقق
      </button>
      <button type="button" className="btn btn-ghost btn-block" onClick={async () => { await api.post('/auth/logout').catch(() => {}); window.location.assign('/login'); }}>
        استخدام حساب آخر
      </button>
    </form>
  );
}
