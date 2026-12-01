'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, errMessage } from '@/ui/api';
import { Field, TextInput } from '@/ui/forms';
import { Spinner } from '@/ui/kit';

/** Landing page of the one-hour reset link an administrator hands to a colleague (spec §17). The token is read once and then removed from the address bar. */
export function ResetForm() {
  const [token, setToken] = useState<string | null>(null);
  const [n1, setN1] = useState('');
  const [n2, setN2] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('token') ?? '';
    setToken(t);
    if (t) window.history.replaceState(null, '', window.location.pathname); // do not leave the secret in the history / screenshots
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    if (n1 !== n2) return setErr('تأكيد كلمة المرور غير مطابق.');
    setBusy(true);
    try {
      await api.post('/auth/reset-password', { token, password: n1 });
      setDone(true);
    } catch (x) {
      setErr(errMessage(x));
      setBusy(false);
    }
  }

  if (token === null) return <div className="center" style={{ padding: '2rem' }}><Spinner size={30} /></div>;
  return (
    <div className="auth-card" style={{ margin: '0 auto' }}>
      {done ? (
        <div className="stack" role="status">
          <h1>تم تعيين كلمة المرور</h1>
          <p className="muted" style={{ margin: 0 }}>سُجّل خروجك من كل الأجهزة. ادخل الآن بكلمة المرور الجديدة.</p>
          <Link href="/login" className="btn btn-primary btn-lg btn-block">تسجيل الدخول</Link>
        </div>
      ) : !token ? (
        <div className="stack" role="alert">
          <h1>الرابط غير مكتمل</h1>
          <p className="muted" style={{ margin: 0 }}>افتح رابط الاستعادة كاملاً كما أرسله لك المسؤول. صلاحية الرابط ساعة واحدة ويُستخدم مرة واحدة.</p>
          <Link href="/login" className="btn btn-lg btn-block">العودة لتسجيل الدخول</Link>
        </div>
      ) : (
        <form onSubmit={submit} className="stack" noValidate>
          <div>
            <h1>تعيين كلمة مرور جديدة</h1>
            <p className="muted" style={{ margin: 0 }}>اختر كلمة مرور خاصة بك. الرابط صالح لمدة ساعة ويُستخدم مرة واحدة.</p>
          </div>
          {err && <div className="form-error" role="alert">{err}</div>}
          <Field label="كلمة المرور الجديدة" htmlFor="rp1" required hint="أحرف وأرقام معاً، ولا تحتوي على اسم المستخدم">
            <TextInput id="rp1" ltr type="password" autoComplete="new-password" value={n1} onChange={setN1} autoFocus />
          </Field>
          <Field label="تأكيد كلمة المرور" htmlFor="rp2" required>
            <TextInput id="rp2" ltr type="password" autoComplete="new-password" value={n2} onChange={setN2} />
          </Field>
          <button className="btn btn-primary btn-lg btn-block" disabled={busy || !n1 || !n2}>
            {busy && <Spinner size={18} />} حفظ كلمة المرور
          </button>
        </form>
      )}
    </div>
  );
}
