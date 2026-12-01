'use client';
import { useId, useMemo } from 'react';
import { fmtNum } from './format';

/** Light SVG charts (no chart library): crisp, tiny, RTL-safe (axes are drawn left→right as dates are, labels stay readable). */

export function TrendChart({ data, series, height = 220 }: { data: { label: string; [k: string]: number | string }[]; series: { key: string; name: string; color: string }[]; height?: number }) {
  const id = useId();
  const W = 640;
  const H = height;
  const pad = { l: 36, r: 12, t: 12, b: 28 };
  const max = useMemo(() => Math.max(1, ...data.flatMap((d) => series.map((s) => Number(d[s.key]) || 0))), [data, series]);
  const niceMax = useMemo(() => {
    const p = Math.pow(10, Math.floor(Math.log10(max)));
    return Math.ceil(max / p) * p;
  }, [max]);
  const x = (i: number) => pad.l + (data.length <= 1 ? (W - pad.l - pad.r) / 2 : (i * (W - pad.l - pad.r)) / (data.length - 1));
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / niceMax);
  const ticks = [0, 0.5, 1].map((t) => Math.round(niceMax * t));
  const every = Math.ceil(data.length / 8);
  if (!data.length) return <div className="muted small center" style={{ padding: '2rem' }}>لا توجد بيانات في هذه الفترة</div>;
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={series.map((s) => s.name).join(' / ')} direction="ltr">
        <defs>
          {series.map((s) => (
            <linearGradient key={s.key} id={`${id}-${s.key}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor={s.color} stopOpacity=".22" />
              <stop offset="1" stopColor={s.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="var(--line)" strokeDasharray={t === 0 ? undefined : '3 4'} />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end">{fmtNum(t)}</text>
          </g>
        ))}
        {series.map((s) => {
          const pts = data.map((d, i) => `${x(i)},${y(Number(d[s.key]) || 0)}`);
          const area = `M${x(0)},${y(0)} L${pts.join(' L')} L${x(data.length - 1)},${y(0)} Z`;
          return (
            <g key={s.key}>
              <path d={area} fill={`url(#${id}-${s.key})`} />
              <polyline points={pts.join(' ')} fill="none" stroke={s.color} strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />
              {data.map((d, i) => (
                <circle key={i} cx={x(i)} cy={y(Number(d[s.key]) || 0)} r={data.length > 40 ? 0 : 3} fill="var(--surface)" stroke={s.color} strokeWidth="2">
                  <title>{`${d.label} — ${s.name}: ${fmtNum(Number(d[s.key]) || 0)}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
        {data.map((d, i) =>
          i % every === 0 ? (
            <text key={i} x={x(i)} y={H - 8} textAnchor="middle">{String(d.label)}</text>
          ) : null,
        )}
      </svg>
      <figcaption className="legend" style={{ marginTop: '.4rem' }}>
        {series.map((s) => (
          <span key={s.key}>
            <i style={{ background: s.color }} />
            {s.name}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

export function HBars({ rows, color = 'var(--navy-3)', fmt = (n: number) => fmtNum(n) }: { rows: { label: string; value: number; href?: string; color?: string }[]; color?: string; fmt?: (n: number) => string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length) return <div className="muted small center" style={{ padding: '1.5rem' }}>لا توجد بيانات</div>;
  return (
    <div className="bar-list">
      {rows.map((r) => {
        const inner = (
          <>
            <span className="small" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span>
            <div className="bar-track" aria-hidden="true">
              <div className="bar-fill" style={{ width: `${Math.max(2, (r.value / max) * 100)}%`, background: r.color ?? color }} />
            </div>
            <span className="num bold small">{fmt(r.value)}</span>
          </>
        );
        return r.href ? (
          <a key={r.label} className="bar-row" href={r.href} style={{ color: 'inherit', textDecoration: 'none' }}>{inner}</a>
        ) : (
          <div key={r.label} className="bar-row">{inner}</div>
        );
      })}
    </div>
  );
}

export function Donut({ parts, size = 150, center }: { parts: { label: string; value: number; color: string }[]; size?: number; center?: string }) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const r = 52;
  const c = 2 * Math.PI * r;
  let acc = 0;
  return (
    <svg viewBox="0 0 140 140" width={size} height={size} role="img" aria-label={parts.map((p) => `${p.label}: ${p.value}`).join('، ')} direction="ltr">
      <circle cx="70" cy="70" r={r} fill="none" stroke="var(--line)" strokeWidth="16" />
      {total > 0 &&
        parts.map((p) => {
          const len = (p.value / total) * c;
          const el = <circle key={p.label} cx="70" cy="70" r={r} fill="none" stroke={p.color} strokeWidth="16" strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-acc} transform="rotate(-90 70 70)"><title>{`${p.label}: ${fmtNum(p.value)}`}</title></circle>;
          acc += len;
          return el;
        })}
      <text x="70" y="76" textAnchor="middle" style={{ fontSize: 20, fontWeight: 700, fill: 'var(--navy)' }}>{center ?? fmtNum(total)}</text>
    </svg>
  );
}
