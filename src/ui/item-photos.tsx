'use client';
import { useRef, useState } from 'react';
import { api, errMessage } from './api';
import { fmtDateTime } from './format';
import { useApi } from './hooks';
import { Icon } from './icons';
import { Badge, Empty, ErrorState, Loading, ProductLink } from './kit';
import { Modal, useConfirm } from './modal';
import { useToast } from './toast';
import type { UploadedFile } from './attachments';

/**
 * Photos of received items (origin warehouse → customer's tracking page). Phone photos are shrunk in the browser before upload
 * (longest side 1600 px, JPEG) so they go up quickly on a mobile connection and take little space.
 */
export interface ItemPhoto {
  id: string;
  orderItemId: string;
  itemName: string;
  url: string;
  customerVisible: boolean;
  warehouseName: string | null;
  addedBy: string | null;
  createdAt: string;
  canManage: boolean;
}

const MAX_SIDE = 1600;
const ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif';

async function shrink(file: File): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 900_000 && /^image\/(jpeg|png|webp)$/.test(file.type)) {
      bmp.close();
      return file;
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.82));
    return blob ?? file;
  } catch {
    return file; // the browser cannot decode it: send as is (the server checks the type again)
  }
}

/** one photo → the server, as an unattached file of the uploader (it is linked to the order line when saved) */
export async function uploadItemPhoto(file: File): Promise<UploadedFile> {
  if (file.size === 0) throw new Error('الملف فارغ');
  const blob = await shrink(file);
  if (blob.size > 10 * 1048576) throw new Error('حجم الصورة أكبر من 10 ميغابايت');
  const name = blob === file ? file.name : `${file.name.replace(/\.[^.]+$/, '') || 'photo'}.jpg`;
  return api.upload<UploadedFile>('/attachments', blob, { filename: name, query: { kind: 'item_image' } });
}

/** «التقاط صورة» + «من المعرض» buttons; uploads every chosen photo and reports the stored ones */
export function PhotoButtons({ onUploaded, compact, disabled }: { onUploaded: (f: UploadedFile[]) => void; compact?: boolean; disabled?: boolean }) {
  const toast = useToast();
  const cam = useRef<HTMLInputElement>(null);
  const gal = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(0);
  const take = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []).slice(0, 10);
    e.target.value = '';
    if (!files.length) return;
    setBusy(files.length);
    const done: UploadedFile[] = [];
    for (const f of files) {
      try {
        done.push(await uploadItemPhoto(f));
      } catch (err) {
        toast.err(`${f.name}: ${errMessage(err)}`);
      }
      setBusy((n) => n - 1);
    }
    setBusy(0);
    if (done.length) onUploaded(done);
  };
  const cls = `btn ${compact ? 'btn-sm' : ''}`;
  return (
    <div className="row wrap" style={{ gap: '.5rem' }}>
      <input ref={cam} type="file" accept="image/*" capture="environment" hidden onChange={take} aria-label="التقاط صورة بالكاميرا" />
      <input ref={gal} type="file" accept={ACCEPT} multiple hidden onChange={take} aria-label="اختيار صور" />
      <button type="button" className={cls} disabled={disabled || busy > 0} onClick={() => cam.current?.click()}>
        <Icon name="camera" size={16} /> {busy ? `جارٍ الرفع… (${busy})` : 'التقاط صورة'}
      </button>
      <button type="button" className={cls} disabled={disabled || busy > 0} onClick={() => gal.current?.click()}>
        <Icon name="upload" size={16} /> من المعرض
      </button>
    </div>
  );
}

/** photos picked in a form before saving (e.g. while receiving): thumbnails with a remove button */
export function PendingPhotos({ value, onChange }: { value: UploadedFile[]; onChange: (v: UploadedFile[]) => void }) {
  const remove = (f: UploadedFile) => {
    void api.del('/attachments/' + f.id, { id: f.id }).catch(() => undefined); // never attached to anything yet
    onChange(value.filter((x) => x.id !== f.id));
  };
  if (!value.length) return null;
  return (
    <ul className="photo-grid">
      {value.map((f) => (
        <li key={f.id}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={f.url} alt={f.name} loading="lazy" decoding="async" />
          <button type="button" className="photo-x" aria-label={`إزالة ${f.name}`} onClick={() => remove(f)}><Icon name="x" size={14} /></button>
        </li>
      ))}
    </ul>
  );
}

/** the photos of one order line, for staff: add more, hide from the customer, remove */
export function ItemPhotosDialog({ orderItemId, title, productUrl, canAdd, onClose, onChanged }: { orderItemId: string; title: string; productUrl: string | null; canAdd: boolean; onClose: () => void; onChanged?: () => void }) {
  const toast = useToast();
  const { confirm } = useConfirm();
  const { data, error, loading, reload } = useApi<ItemPhoto[]>(`/order-items/${orderItemId}/photos`);
  const changed = () => {
    reload();
    onChanged?.();
  };
  const add = async (files: UploadedFile[]) => {
    try {
      const r = await api.post<{ added: number }>(`/order-items/${orderItemId}/photos`, { attachmentIds: files.map((f) => f.id) });
      toast.ok(r.added === 1 ? 'أُضيفت الصورة وتظهر للعميل في التتبع' : `أُضيفت ${r.added} صور وتظهر للعميل في التتبع`);
      changed();
    } catch (e) {
      toast.err(errMessage(e));
      for (const f of files) void api.del('/attachments/' + f.id, { id: f.id }).catch(() => undefined);
    }
  };
  const toggle = async (p: ItemPhoto) => {
    try {
      await api.patch(`/item-photos/${p.id}`, { customerVisible: !p.customerVisible });
      toast.ok(p.customerVisible ? 'أُخفيت الصورة عن العميل' : 'الصورة ظاهرة للعميل');
      changed();
    } catch (e) {
      toast.err(errMessage(e));
    }
  };
  const remove = async (p: ItemPhoto) => {
    if (!(await confirm({ title: 'حذف الصورة؟', message: 'تختفي الصورة عن الموظفين وعن العميل.', confirmLabel: 'حذف', danger: true }))) return;
    try {
      await api.del(`/item-photos/${p.id}`, { id: p.id });
      toast.ok('حُذفت الصورة');
      changed();
    } catch (e) {
      toast.err(errMessage(e));
    }
  };
  return (
    <Modal open onClose={onClose} title={title} size="wide">
      <div className="stack">
        <div><ProductLink url={productUrl} /></div>
        {canAdd && (
          <div className="stack-sm">
            <PhotoButtons onUploaded={(f) => void add(f)} />
            <div className="hint">الصور تظهر للعميل في صفحة تتبع طلبه. يمكنك إخفاء أي صورة عنه.</div>
          </div>
        )}
        {loading && !data ? <Loading /> : error && !data ? <ErrorState error={error} onRetry={reload} /> : !data?.length ? (
          <Empty title="لا توجد صور لهذا البند" icon="file" />
        ) : (
          <PhotoGallery photos={data} onToggle={toggle} onRemove={remove} />
        )}
      </div>
    </Modal>
  );
}

export function PhotoGallery({ photos, onToggle, onRemove, showItem }: { photos: ItemPhoto[]; onToggle?: (p: ItemPhoto) => void; onRemove?: (p: ItemPhoto) => void; showItem?: boolean }) {
  return (
    <ul className="photo-grid photo-grid-lg">
      {photos.map((p) => (
        <li key={p.id} className={p.customerVisible ? undefined : 'is-hidden'}>
          <a href={p.url} target="_blank" rel="noopener noreferrer" aria-label={`فتح صورة ${p.itemName}`}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={p.url} alt={p.itemName} loading="lazy" decoding="async" />
          </a>
          <div className="photo-cap">
            {showItem && <strong className="clamp-2">{p.itemName}</strong>}
            <span className="tiny faint">{[p.warehouseName, fmtDateTime(p.createdAt)].filter(Boolean).join(' · ')}</span>
            {!p.customerVisible && <Badge tone="gray" plain>مخفية عن العميل</Badge>}
            {p.canManage && (onToggle || onRemove) && (
              <div className="row-nowrap" style={{ gap: '.25rem' }}>
                {onToggle && (
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => onToggle(p)} title={p.customerVisible ? 'إخفاء عن العميل' : 'إظهار للعميل'}>
                    <Icon name={p.customerVisible ? 'lock' : 'eye'} size={14} /> {p.customerVisible ? 'إخفاء' : 'إظهار'}
                  </button>
                )}
                {onRemove && (
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => onRemove(p)} aria-label="حذف الصورة"><Icon name="trash" size={14} /></button>
                )}
              </div>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** the order page: every photo of the order's goods (read only unless the person runs the receiving warehouse) */
export function OrderPhotos({ orderId }: { orderId: string }) {
  const toast = useToast();
  const { confirm } = useConfirm();
  const { data, reload } = useApi<ItemPhoto[]>(`/orders/${orderId}/item-photos`);
  if (!data?.length) return null;
  const toggle = async (p: ItemPhoto) => {
    try {
      await api.patch(`/item-photos/${p.id}`, { customerVisible: !p.customerVisible });
      reload();
    } catch (e) {
      toast.err(errMessage(e));
    }
  };
  const remove = async (p: ItemPhoto) => {
    if (!(await confirm({ title: 'حذف الصورة؟', message: 'تختفي الصورة عن الموظفين وعن العميل.', confirmLabel: 'حذف', danger: true }))) return;
    try {
      await api.del(`/item-photos/${p.id}`, { id: p.id });
      reload();
    } catch (e) {
      toast.err(errMessage(e));
    }
  };
  const shown = data.filter((p) => p.customerVisible).length;
  return (
    <section className="card" aria-labelledby="order-photos">
      <div className="card-head">
        <h2 id="order-photos" className="h3" style={{ margin: 0 }}>صور البضاعة</h2>
        <span className="small muted">{shown} ظاهرة للعميل من {data.length}</span>
      </div>
      <div style={{ padding: '1rem' }}>
        <PhotoGallery photos={data} onToggle={toggle} onRemove={remove} showItem />
      </div>
    </section>
  );
}
