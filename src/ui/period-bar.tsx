'use client';
import { useMemo, type ReactNode } from 'react';
import { DateInput, Select } from './forms';
import { lastDayOfMonth, monthStr, todayStr } from './format';
import { useApi, useUrlParams } from './hooks';
import { COUNTRY, SERVICE_TYPE, optionsOf } from './labels';
import { useSession } from './session';

export const PERIOD_PRESETS: { key: string; label: string; range: () => [string, string] }[] = [
  { key: 'month', label: 'هذا الشهر', range: () => [`${monthStr()}-01`, lastDayOfMonth(monthStr())] },
  { key: 'last_month', label: 'الشهر الماضي', range: () => [`${monthStr(-1)}-01`, lastDayOfMonth(monthStr(-1))] },
  { key: '7', label: 'آخر 7 أيام', range: () => [todayStr(-6), todayStr()] },
  { key: '30', label: 'آخر 30 يوماً', range: () => [todayStr(-29), todayStr()] },
  { key: 'year', label: 'هذه السنة', range: () => [`${todayStr().slice(0, 4)}-01-01`, `${todayStr().slice(0, 4)}-12-31`] },
];

/**
 * Period + optional scope filters kept in the URL (so a report view can be bookmarked or shared).
 * `range` is the period the SERVER resolved: with nothing chosen it is the current month, which is what the first preset shows.
 */
export function PeriodBar({ range, country, service, sales, extra }: { range?: { from: string; to: string } | null; country?: boolean; service?: boolean; sales?: boolean; extra?: ReactNode }) {
  const s = useSession();
  const u = useUrlParams();
  const from = u.get('from');
  const to = u.get('to');
  const users = useApi<{ id: string; fullName?: string; full_name?: string }[]>(sales ? '/users' : null);
  const active = useMemo(() => {
    const a = from || range?.from;
    const b = to || range?.to;
    if (!a || !b) return '';
    return PERIOD_PRESETS.find((p) => { const [x, y] = p.range(); return x === a && y === b; })?.key ?? 'custom';
  }, [from, to, range]);

  return (
    <div className="card card-pad" style={{ marginBottom: '1rem' }}>
      <div className="row">
        <Select
          aria-label="الفترة"
          value={active}
          onChange={(k) => {
            const p = PERIOD_PRESETS.find((x) => x.key === k);
            if (p) { const [a, b] = p.range(); u.set({ from: a, to: b }); }
          }}
          options={[...PERIOD_PRESETS.map((p) => ({ value: p.key, label: p.label })), { value: 'custom', label: 'فترة مخصصة', disabled: true }]}
          style={{ width: 150 }}
        />
        <label className="row-nowrap small muted">من <DateInput value={from || range?.from || ''} onChange={(v) => u.set({ from: v })} style={{ width: 140 }} /></label>
        <label className="row-nowrap small muted">إلى <DateInput value={to || range?.to || ''} onChange={(v) => u.set({ to: v })} style={{ width: 140 }} /></label>
        {country && (
          <Select aria-label="مستودع الشحن" value={u.get('country')} onChange={(v) => u.set({ country: v })} placeholder="كل البلدان" options={s.list('orders.purchase_countries').map((c) => ({ value: c, label: COUNTRY[c] ?? c }))} style={{ width: 130 }} />
        )}
        {service && <Select aria-label="نوع الخدمة" value={u.get('service')} onChange={(v) => u.set({ service: v })} placeholder="كل الخدمات" options={optionsOf(SERVICE_TYPE)} style={{ width: 125 }} />}
        {sales && (
          <Select aria-label="موظف المبيعات" value={u.get('salesId')} onChange={(v) => u.set({ salesId: v })} placeholder="كل الموظفين" options={(users.data ?? []).map((x) => ({ value: x.id, label: x.fullName ?? x.full_name ?? '' }))} style={{ width: 150 }} />
        )}
        {extra}
      </div>
    </div>
  );
}
