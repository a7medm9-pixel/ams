'use client';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { ORDER_REF_HINT, TRACKING_CODE_LENGTH, codeFromInput, groupCode, looksLikeOrderRef } from '@/lib/tracking-code';

/** The tracking field: accepts the code or a pasted link, in any case and with or without dashes. */
export function TrackForm({ initialError = '' }: { initialError?: string }) {
  const router = useRouter();
  const id = useId();
  const [value, setValue] = useState('');
  const [err, setErr] = useState(initialError);
  const [busy, setBusy] = useState(false);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const code = codeFromInput(value);
    if (!code) return setErr('اكتب رمز التتبع الذي وصلك على واتساب.');
    if (looksLikeOrderRef(value)) return setErr(ORDER_REF_HINT);
    if (code.length !== TRACKING_CODE_LENGTH) return setErr('رمز التتبع غير مكتمل. انسخه كاملاً من الرسالة التي وصلتك.');
    setErr('');
    setBusy(true);
    router.push(`/track/${groupCode(code)}`);
  }
  return (
    <form className="portal-form" onSubmit={submit} noValidate>
      <label htmlFor={id} className="sr-only">رمز التتبع</label>
      <input
        id={id}
        className="input"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="أدخل رمز التتبع"
        dir="ltr"
        autoCapitalize="characters"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="search"
        aria-invalid={!!err}
        aria-describedby={err ? `${id}-err` : undefined}
      />
      {err && (
        <div className="form-error" role="alert" id={`${id}-err`}>
          {err}
        </div>
      )}
      <button type="submit" className="btn btn-gold btn-lg btn-block" disabled={busy}>
        {busy ? 'جارٍ الفتح…' : 'تتبّع الطلب'}
      </button>
    </form>
  );
}
