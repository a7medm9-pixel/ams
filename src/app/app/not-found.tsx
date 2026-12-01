import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="empty" style={{ paddingBlock: '4rem' }}>
      <b>الصفحة غير موجودة</b>
      <div className="small">تحقق من الرابط أو عد إلى لوحة المؤشرات.</div>
      <Link href="/app/dashboard" className="btn" style={{ marginTop: '1rem' }}>لوحة المؤشرات</Link>
    </div>
  );
}
