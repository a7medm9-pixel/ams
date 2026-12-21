'use client';
import { useState } from 'react';

/**
 * Photos of the customer's goods taken at the origin warehouse. Links are short-lived (2 hours) and only for this order;
 * a photo that can no longer be loaded (expired link, removed photo) is simply left out instead of showing a broken image.
 */
export interface GalleryGroup {
  label: string;
  photos: { url: string; takenAt: string }[];
}

export function PhotoGallery({ groups, when }: { groups: GalleryGroup[]; when: Record<string, string> }) {
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const visible = groups.map((g) => ({ ...g, photos: g.photos.filter((p) => !failed.has(p.url)) })).filter((g) => g.photos.length);
  if (!visible.length) return <p className="faint" style={{ fontSize: '.85rem', margin: '.4rem 0' }}>حدّث الصفحة لعرض الصور.</p>;
  return (
    <div className="stack-sm">
      {visible.map((g) => (
        <div key={g.label}>
          {groups.length > 1 && <div style={{ fontWeight: 600, margin: '.3rem 0 .4rem' }}>{g.label}</div>}
          <ul className="photo-grid photo-grid-lg">
            {g.photos.map((p) => (
              <li key={p.url}>
                <a href={p.url} target="_blank" rel="noopener noreferrer" aria-label={`فتح صورة ${g.label}`}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={p.url} alt={`صورة ${g.label}`} loading="lazy" decoding="async" onError={() => setFailed((s) => new Set(s).add(p.url))} />
                </a>
                <div className="photo-cap"><span className="tiny faint num">{when[p.takenAt] ?? ''}</span></div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
