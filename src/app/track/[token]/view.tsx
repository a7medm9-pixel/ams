import Link from 'next/link';
import type { ReactNode } from 'react';
import { STAGES, STAGE_INDEX, STAGE_LABEL_AR, type Stage } from '@/lib/order-status';
import type { PublicOrder } from '@/server/portal';
import { PhotoGallery, type GalleryGroup } from '../../_portal/photo-gallery';
import { RefreshButton } from '../../_portal/refresh-button';
import { SupportButton, type PublicCfg } from '../../_portal/shell';

const dateF = (tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric' });
const timeF = (tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });

interface Row {
  key: string;
  label: string;
  state: 'done' | 'partial' | 'current' | 'todo';
  detail: string | null;
  at: string | null;
}

/**
 * One row per stage in the fixed order of the journey (never a made-up percentage). "Current" is the stage of the order's overall
 * (derived) status; with a split order some units are further along, and those rows say how many units have got there.
 * Stages ahead of the current one that nobody has reached yet are shown as upcoming; skipped earlier stages are left out.
 */
function buildRows(o: PublicOrder): Row[] {
  const closed = o.status === 'delivered' || o.status === 'cancelled';
  const currentIdx = o.status in STAGE_INDEX ? STAGE_INDEX[o.status as Stage] : -1;
  const reached = new Map(o.timeline.filter((t) => t.statusKey in STAGE_INDEX && !t.manual).map((t) => [t.statusKey as Stage, t]));
  const rows: Row[] = [];
  for (const s of STAGES) {
    const t = reached.get(s);
    if (t) {
      rows.push({
        key: s,
        label: t.label,
        state: !closed && STAGE_INDEX[s] === currentIdx ? 'current' : t.partial ? 'partial' : 'done',
        detail: t.partial && t.qtyReached != null && t.qtyTotal != null ? `وصل ${t.qtyReached} من ${t.qtyTotal} قطع` : null,
        at: t.at,
      });
    } else if (!closed && currentIdx >= 0 && STAGE_INDEX[s] > currentIdx) {
      rows.push({ key: s, label: STAGE_LABEL_AR[s], state: 'todo', detail: null, at: null });
    }
  }
  return rows;
}

export function TrackingView({ order: o, cfg }: { order: PublicOrder; cfg: PublicCfg }) {
  const tz = cfg.timezone || 'Asia/Damascus';
  const d = dateF(tz);
  const t = timeF(tz);
  const day = (v: string | null) => (v ? d.format(new Date(v)) : '—');
  const when = (v: string) => `${d.format(new Date(v))} ${t.format(new Date(v))}`;
  const rows = buildRows(o);
  const delivered = o.status === 'delivered';
  const cancelled = o.status === 'cancelled';
  const lastAt = o.timeline.length ? o.timeline[o.timeline.length - 1].at : o.createdAt;

  const nb = (v: string | null) => <span className="nowrap num">{day(v)}</span>; // a date never breaks across two lines
  let eta: ReactNode;
  if (delivered) eta = <>تم التسليم بتاريخ {nb(o.deliveredAt)}</>;
  else if (cancelled) eta = 'تم إلغاء هذا الطلب.';
  else if (o.eta.from && o.eta.to) eta = <>من {nb(o.eta.from)} إلى {nb(o.eta.to)}</>;
  else if (o.eta.at) eta = <>حوالي {nb(o.eta.at)}</>;
  else eta = 'سنُعلمك بالموعد التقديري فور توفّره.';
  const updates = o.timeline.filter((t) => t.manual);
  const photoGroups: GalleryGroup[] = [];
  for (const p of o.photos ?? []) {
    const label = o.items[p.itemIndex]?.name ?? `منتج ${p.itemIndex + 1}`;
    const g = photoGroups.find((x) => x.label === label) ?? (photoGroups.push({ label, photos: [] }), photoGroups[photoGroups.length - 1]);
    g.photos.push({ url: p.url, takenAt: p.takenAt });
  }
  const photoTimes = Object.fromEntries((o.photos ?? []).map((p) => [p.takenAt, when(p.takenAt)]));

  return (
    <div className="stack">
      <section className="track-head" aria-labelledby="t-title">
        <div className="spread" style={{ flexWrap: 'wrap', gap: '.6rem' }}>
          <div>
            <div className="muted" style={{ fontSize: '.85rem' }}>طلبك</div>
            <h1 id="t-title" className="ltr" style={{ margin: 0, fontSize: '1.5rem' }}>{o.ref}</h1>
          </div>
          <span className={`track-status ${delivered ? 'done' : cancelled ? 'bad' : ''}`} role="status">{o.statusLabel}</span>
        </div>
        <dl className="kv" style={{ margin: '.9rem 0 0' }}>
          <dt>تاريخ الطلب</dt>
          <dd>{nb(o.createdAt)}</dd>
          <dt>{delivered ? 'التسليم' : 'الوصول التقديري'}</dt>
          <dd>{eta}</dd>
          {o.governorate && (
            <>
              <dt>المحافظة</dt>
              <dd>{o.governorate}</dd>
            </>
          )}
          {o.paymentLabel && !cancelled && (
            <>
              <dt>الدفع</dt>
              <dd>{o.paymentLabel}</dd>
            </>
          )}
          {o.approval.approvedAt && (
            <>
              <dt>موافقتك</dt>
              <dd>
                <span className="num nowrap">{when(o.approval.approvedAt)}</span> · <Link href="/policy">السياسة</Link>
              </dd>
            </>
          )}
        </dl>
        {!delivered && !cancelled && <p className="eta-note">الموعد المذكور تقديري وليس ضماناً؛ قد يتغيّر بحسب الشحن والتخليص الجمركي. سنُبلغك بأي تحديث.</p>}
      </section>

      <section className="card" aria-labelledby="t-progress">
        <div className="card-head">
          <h2 id="t-progress" style={{ fontSize: '1.05rem', margin: 0 }}>مراحل الطلب</h2>
          <RefreshButton />
        </div>
        <div style={{ padding: '1rem 1.1rem' }}>
          <ol className="timeline">
            {rows.map((r) => (
              <li key={r.key} className={r.state}>
                <div className="t-title">{r.label}</div>
                {r.detail && <div className="t-partial">{r.detail}</div>}
                {r.at && <div className="t-time">{when(r.at)}</div>}
              </li>
            ))}
          </ol>
          <div className="faint" style={{ fontSize: '.78rem' }}>آخر تحديث للحالة: {when(lastAt)}</div>
        </div>
      </section>

      {updates.length > 0 && (
        <section className="card" aria-labelledby="t-updates">
          <div className="card-head">
            <h2 id="t-updates" style={{ fontSize: '1.05rem', margin: 0 }}>تحديثات من فريقنا</h2>
          </div>
          <ul style={{ listStyle: 'none', margin: 0, padding: '.4rem 1.1rem' }}>
            {updates.map((u) => (
              <li key={`${u.statusKey}-${u.at}`} className="part-row" style={{ gridTemplateColumns: '1fr' }}>
                <div style={{ fontWeight: 600 }}>{u.label}</div>
                {u.note && <div>{u.note}</div>}
                <div className="faint" style={{ fontSize: '.78rem' }}>{when(u.at)}</div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card" aria-labelledby="t-items">
        <div className="card-head">
          <h2 id="t-items" style={{ fontSize: '1.05rem', margin: 0 }}>المنتجات</h2>
        </div>
        <div style={{ padding: '.4rem 1.1rem' }}>
          {o.items.map((i, n) => {
            const active = i.qty - i.cancelled;
            return (
              <div className="part-row" key={n}>
                <div>
                  <div style={{ fontWeight: 600 }}>{i.name ?? `منتج ${n + 1}`}</div>
                  <div className="faint" style={{ fontSize: '.8rem' }}>
                    الكمية: <span className="num">{active}</span>
                    {i.cancelled > 0 && <> · ملغى <span className="num">{i.cancelled}</span></>}
                    {i.returned > 0 && <> · مُرتجع <span className="num">{i.returned}</span></>}
                  </div>
                </div>
                {i.delivered > 0 && <span className="track-status done" style={{ fontSize: '.8rem', padding: '.2rem .6rem' }}>سُلّم {i.delivered} من {active}</span>}
              </div>
            );
          })}
          {!o.itemNamesShown && (
            <p className="faint" style={{ fontSize: '.8rem', margin: '.5rem 0 .2rem' }}>
              لحماية خصوصيتك لا تظهر أسماء المنتجات في هذا الرابط. لعرضها مع المبالغ ادخل إلى <Link href="/my-orders">«طلباتي»</Link> برقم هاتفك.
            </p>
          )}
        </div>
      </section>

      {photoGroups.length > 0 && (
        <section className="card" aria-labelledby="t-photos">
          <div className="card-head">
            <h2 id="t-photos" style={{ fontSize: '1.05rem', margin: 0 }}>صور بضاعتك</h2>
          </div>
          <div style={{ padding: '.6rem 1.1rem 1rem' }}>
            <p className="muted" style={{ fontSize: '.85rem', margin: '0 0 .6rem' }}>صوّرها فريقنا عند استلامها في مستودع الشحن. اضغط على الصورة لتكبيرها.</p>
            <PhotoGallery groups={photoGroups} when={photoTimes} />
          </div>
        </section>
      )}

      {o.feedback?.url && (
        <section className="card" style={{ padding: '1rem 1.1rem' }}>
          <strong>كيف كانت تجربتك؟</strong>
          <p className="muted" style={{ margin: '.2rem 0 .7rem' }}>تقييمك يساعدنا على تحسين الخدمة.</p>
          <Link href={o.feedback.url} className="btn btn-primary">قيّم الطلب</Link>
        </section>
      )}
      {o.feedback?.submitted && <p className="muted center">شكراً لتقييمك!</p>}

      <section className="card" style={{ padding: '1rem 1.1rem' }}>
        <strong>تحتاج مساعدة؟</strong>
        {cfg.supportText && <p className="muted" style={{ margin: '.2rem 0 .7rem' }}>{cfg.supportText}</p>}
        {!cfg.whatsappNumber && (
          <p className="muted" style={{ margin: '.2rem 0 .7rem' }}>
            رقم طلبك: <b className="ltr">{o.ref}</b>
          </p>
        )}
        <div className="row wrap">
          <SupportButton cfg={cfg} text={`مرحباً، أستفسر عن طلبي ${o.ref}`} />
          <Link href="/my-orders" className="btn btn-lg">طلباتي</Link>
        </div>
      </section>
    </div>
  );
}
