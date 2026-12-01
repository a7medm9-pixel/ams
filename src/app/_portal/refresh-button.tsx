'use client';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

/** Re-reads the status from the server (the page is never cached). */
export function RefreshButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm"
      disabled={pending}
      onClick={() =>
        start(() => {
          router.refresh();
          setDone(true);
        })
      }
    >
      {pending ? 'جارٍ التحديث…' : done ? 'تم التحديث ✓' : 'تحديث الحالة'}
    </button>
  );
}
