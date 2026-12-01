'use client';
import { useEffect, useRef, useState } from 'react';
import { postBlob } from './api';
import { Icon } from './icons';
import { Alert } from './kit';
import { Modal } from './modal';

/** Opens the label PDF (real Code 128 + QR) in a new tab so it can be printed on the label printer. */
export async function openLabels(ids: string[], o: { includeCustomer?: boolean; reason?: string } = {}) {
  const r = await postBlob('/packages/labels', { ids, ...o });
  const w = window.open(r.url, '_blank', 'noopener');
  if (!w) {
    // pop-up blocked: fall back to a normal download so the file is never lost
    const a = document.createElement('a');
    a.href = r.url;
    a.download = r.filename;
    a.click();
  }
  return Number(r.headers.get('x-label-count') ?? ids.length);
}

type Detector = { detect: (v: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
const hasDetector = () => typeof window !== 'undefined' && 'BarcodeDetector' in window;

/**
 * Camera scanner (Chrome/Edge/Android via the BarcodeDetector API). Where the browser has no detector — or no camera permission —
 * the dialog says so plainly and the caller's text field (also used by USB/Bluetooth scanners, which type like a keyboard) keeps working.
 */
export function CameraScanDialog({ open, onClose, onCode }: { open: boolean; onClose: () => void; onCode: (code: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setProblem(null);
    if (!hasDetector()) {
      setProblem('هذا المتصفح لا يدعم قراءة الباركود بالكاميرا. استخدم قارئ باركود USB/بلوتوث (يكتب الرمز في الحقل مباشرةً) أو اكتب الرمز يدوياً.');
      return;
    }
    let stop = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        if (stop || !video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const Ctor = (window as unknown as { BarcodeDetector: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
        const det = new Ctor({ formats: ['code_128', 'qr_code', 'ean_13', 'code_39'] });
        const tick = async () => {
          if (stop || !video.current) return;
          try {
            const found = await det.detect(video.current);
            if (found[0]?.rawValue) {
              stop = true;
              onCode(found[0].rawValue.trim());
              return;
            }
          } catch {
            /* a frame that cannot be decoded is simply skipped */
          }
          timer = setTimeout(tick, 220);
        };
        tick();
      } catch (e) {
        setProblem(e instanceof DOMException && e.name === 'NotAllowedError' ? 'لم يُسمح للموقع باستخدام الكاميرا. فعّل إذن الكاميرا من إعدادات المتصفح أو اكتب الرمز يدوياً.' : 'تعذّر تشغيل الكاميرا على هذا الجهاز. اكتب الرمز يدوياً.');
      }
    })();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <Modal open={open} onClose={onClose} title="مسح الباركود بالكاميرا" footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}>
      {problem ? (
        <Alert tone="warn">{problem}</Alert>
      ) : (
        <div className="stack">
          <video ref={video} playsInline muted style={{ width: '100%', borderRadius: 12, background: '#000', aspectRatio: '4 / 3', objectFit: 'cover' }} />
          <p className="muted small" style={{ margin: 0 }}><Icon name="scan" size={14} /> وجّه الكاميرا نحو الباركود أو رمز QR على ملصق الطرد.</p>
        </div>
      )}
    </Modal>
  );
}

export const cameraScanSupported = hasDetector;
