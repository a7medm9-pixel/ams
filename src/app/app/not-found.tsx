import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="empty" style={{ paddingBlock: '4rem' }}>
      <b>الصفحة غير موجودة</b>
      <div className="small">تحقق من الرابط أو عد إلى الصفحة الرئيسية.</div>
      <Link href="/app" className="btn" style={{ marginTop: '1rem' }}>الصفحة الرئيسية</Link>
    </div>
  );
}
