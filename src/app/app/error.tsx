'use client';
import { Icon } from '@/ui/icons';

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="empty" role="alert" style={{ paddingBlock: '4rem' }}>
      <Icon name="alert" size={48} />
      <b>حدث خطأ غير متوقع في هذه الصفحة</b>
      <div className="small">لم تتأثر بياناتك. جرّب إعادة التحميل، وإن تكرر الخطأ أبلغ مدير النظام.</div>
      {error.digest && <div className="tiny faint ltr">ref: {error.digest}</div>}
      <button type="button" className="btn" style={{ marginTop: '1rem' }} onClick={reset}>إعادة المحاولة</button>
    </div>
  );
}
