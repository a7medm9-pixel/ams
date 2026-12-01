'use client';
import { useRef, useState, type ReactNode } from 'react';
import { api, errMessage } from './api';
import { useApi } from './hooks';
import { Icon } from './icons';
import { Empty, ErrorState, Loading } from './kit';
import { useConfirm } from './modal';
import { useToast } from './toast';
import { fmtDateTime } from './format';

/**
 * Private files (spec §17): JPG / PNG / WEBP / PDF, checked again on the server by content. A file is shown through a short-lived
 * signed link (5 minutes) fetched when the list loads; nothing public, nothing cached by the app.
 */
export type AttachmentKind = 'receipt' | 'invoice' | 'package_photo' | 'item_image' | 'delivery_proof' | 'document' | 'other';
export type AttachmentEntityType = 'payments' | 'expenses' | 'orders' | 'order_items' | 'packages' | 'purchases' | 'deliveries';

export const KIND_LABEL: Record<AttachmentKind, string> = {
  receipt: 'إيصال', invoice: 'فاتورة', package_photo: 'صورة طرد', item_image: 'صورة منتج', delivery_proof: 'إثبات تسليم', document: 'مستند', other: 'أخرى',
};
const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';
const MAX_MB = 10;

export interface UploadedFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: string;
  url: string;
}
export interface AttachmentRow {
  id: string;
  original_name: string;
  mime: string;
  size_bytes: number;
  kind: AttachmentKind;
  uploaded_by_name: string | null;
  created_at: string;
  url: string;
}

export const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const isImage = (mime: string) => mime.startsWith('image/');

/** one file → the server (checks type and size again); resolves with the stored file */
async function send(file: File, kind: AttachmentKind, entity?: { type: AttachmentEntityType; id: string }): Promise<UploadedFile> {
  if (file.size === 0) throw new Error('الملف فارغ');
  if (file.size > MAX_MB * 1048576) throw new Error(`حجم الملف أكبر من ${MAX_MB} ميغابايت`);
  if (file.type && !ACCEPT.split(',').includes(file.type)) throw new Error('المسموح فقط: صور JPG / PNG / WEBP أو ملف PDF');
  return api.upload<UploadedFile>('/attachments', file, { query: { kind, ...(entity ? { entityType: entity.type, entityId: entity.id } : {}) } });
}

/** the two buttons: pick a file, or (on a phone) take a photo */
function Pickers({ busy, camera, multiple, onFiles, compact }: { busy: boolean; camera?: boolean; multiple?: boolean; onFiles: (f: File[]) => void; compact?: boolean }) {
  const file = useRef<HTMLInputElement>(null);
  const cam = useRef<HTMLInputElement>(null);
  const take = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (f.length) onFiles(f);
  };
  return (
    <div className="row wrap" style={{ gap: '.5rem' }}>
      <input ref={file} type="file" accept={ACCEPT} multiple={multiple} hidden onChange={take} aria-label="اختيار ملف" />
      <button type="button" className={`btn ${compact ? 'btn-sm' : ''}`} disabled={busy} onClick={() => file.current?.click()}>
        <Icon name="paperclip" size={16} /> {busy ? 'جارٍ الرفع…' : 'إرفاق ملف'}
      </button>
      {camera && (
        <>
          <input ref={cam} type="file" accept="image/*" capture="environment" hidden onChange={take} aria-label="التقاط صورة بالكاميرا" />
          <button type="button" className={`btn ${compact ? 'btn-sm' : ''}`} disabled={busy} onClick={() => cam.current?.click()}>
            <Icon name="camera" size={16} /> التقاط صورة
          </button>
        </>
      )}
    </div>
  );
}

/** opens a stored file in a new tab through a fresh signed link (for files referenced by id, e.g. a payment's receipt) */
export function openAttachment(id: string, onError: (m: string) => void) {
  const w = window.open('', '_blank');
  if (w) w.opener = null;
  api
    .get<{ url: string }>(`/attachments/${id}/url`)
    .then((r) => {
      if (w) w.location.href = r.url;
      else window.location.href = r.url;
    })
    .catch((e) => {
      w?.close();
      onError(errMessage(e));
    });
}

/** «عرض الإيصال» link for a table cell / detail row */
export function AttachmentLink({ id, label = 'عرض المرفق' }: { id: string | null | undefined; label?: ReactNode }) {
  const toast = useToast();
  if (!id) return <span className="faint">—</span>;
  return (
    <button type="button" className="btn btn-sm btn-ghost" onClick={(e) => { e.stopPropagation(); openAttachment(id, toast.err); }}>
      <Icon name="paperclip" size={14} /> {label}
    </button>
  );
}

// ───────────── inside a form: the file is uploaded first, the record then stores its id ─────────────
export function AttachmentField({
  label, kind, value, onChange, camera, hint, optional = true,
}: { label: string; kind: AttachmentKind; value: UploadedFile | null; onChange: (f: UploadedFile | null) => void; camera?: boolean; hint?: string; optional?: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const pick = async (files: File[]) => {
    setBusy(true);
    try {
      const up = await send(files[0], kind);
      if (value) void api.del('/attachments/' + value.id, { id: value.id }).catch(() => undefined); // the replaced one was never attached to anything
      onChange(up);
    } catch (e) {
      toast.err(errMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = () => {
    if (value) void api.del('/attachments/' + value.id, { id: value.id }).catch(() => undefined);
    onChange(null);
  };
  return (
    <div className="field">
      <label>{label}{optional && <span className="faint small"> (اختياري)</span>}</label>
      {value ? (
        <div className="att-tile att-inline">
          <Thumb mime={value.mime} url={value.url} name={value.name} />
          <div className="att-meta">
            <span className="clamp-2" title={value.name}>{value.name}</span>
            <span className="tiny faint">{fmtBytes(value.size)}</span>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" aria-label={`إزالة ${value.name}`} onClick={remove}><Icon name="x" size={16} /></button>
        </div>
      ) : (
        <Pickers busy={busy} camera={camera} onFiles={pick} compact />
      )}
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

function Thumb({ mime, url, name }: { mime: string; url: string; name: string }) {
  return isImage(mime) ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img className="att-thumb" src={url} alt={name} loading="lazy" decoding="async" width={56} height={56} />
  ) : (
    <span className="att-thumb att-pdf" aria-hidden><Icon name="file" size={22} /><span className="tiny">PDF</span></span>
  );
}

// ───────────── on a record's own screen: list + upload + delete ─────────────
export function AttachmentList({
  entityType, entityId, kinds = ['document', 'receipt', 'invoice', 'other'], defaultKind, canUpload = true, canDelete = true, camera, title, empty,
}: {
  entityType: AttachmentEntityType; entityId: string; kinds?: AttachmentKind[]; defaultKind?: AttachmentKind; canUpload?: boolean; canDelete?: boolean; camera?: boolean; title?: ReactNode; empty?: string;
}) {
  const toast = useToast();
  const { confirm } = useConfirm();
  const { data, error, loading, reload } = useApi<AttachmentRow[]>('/attachments', { entityType, entityId });
  const [kind, setKind] = useState<AttachmentKind>(defaultKind ?? kinds[0]);
  const [busy, setBusy] = useState(false);
  const upload = async (files: File[]) => {
    setBusy(true);
    let done = 0;
    for (const f of files) {
      try {
        await send(f, kind, { type: entityType, id: entityId });
        done++;
      } catch (e) {
        toast.err(`${f.name}: ${errMessage(e)}`);
      }
    }
    setBusy(false);
    if (done) {
      toast.ok(done === 1 ? 'تم رفع الملف' : `تم رفع ${done} ملفات`);
      reload();
    }
  };
  const remove = async (a: AttachmentRow) => {
    if (!(await confirm({ title: 'حذف المرفق؟', message: `سيُخفى «${a.original_name}» من السجل ويبقى أثر الحذف في سجل العمليات.`, confirmLabel: 'حذف', danger: true }))) return;
    try {
      await api.del(`/attachments/${a.id}`, { id: a.id });
      toast.ok('حُذف المرفق');
      reload();
    } catch (e) {
      toast.err(errMessage(e));
    }
  };
  return (
    <div className="stack">
      <div className="row wrap" style={{ justifyContent: 'space-between', gap: '.75rem' }}>
        <h3 className="h3" style={{ margin: 0 }}>{title ?? 'المرفقات'}</h3>
        {canUpload && (
          <div className="row wrap" style={{ gap: '.5rem' }}>
            {kinds.length > 1 && (
              <select className="input input-sm" aria-label="نوع المرفق" value={kind} onChange={(e) => setKind(e.target.value as AttachmentKind)}>
                {kinds.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
              </select>
            )}
            <Pickers busy={busy} camera={camera} multiple onFiles={upload} compact />
          </div>
        )}
      </div>
      {loading && !data ? (
        <Loading />
      ) : error && !data ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data?.length ? (
        <Empty title={empty ?? 'لا توجد مرفقات'} hint={canUpload ? 'الصيغ المسموحة: JPG وPNG وWEBP وPDF حتى 10 ميغابايت.' : undefined} />
      ) : (
        <ul className="att-grid">
          {data.map((a) => (
            <li key={a.id} className="att-tile">
              <a href={a.url} target="_blank" rel="noopener noreferrer" className="att-open" aria-label={`فتح ${a.original_name}`}>
                <Thumb mime={a.mime} url={a.url} name={a.original_name} />
              </a>
              <div className="att-meta">
                <a href={a.url} target="_blank" rel="noopener noreferrer" className="clamp-2" title={a.original_name}>{a.original_name}</a>
                <span className="tiny faint">{KIND_LABEL[a.kind] ?? a.kind} · {fmtBytes(a.size_bytes)}</span>
                <span className="tiny faint">{a.uploaded_by_name ?? '—'} · {fmtDateTime(a.created_at)}</span>
              </div>
              {canDelete && (
                <button type="button" className="btn btn-sm btn-ghost" aria-label={`حذف ${a.original_name}`} onClick={() => remove(a)}>
                  <Icon name="trash" size={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
