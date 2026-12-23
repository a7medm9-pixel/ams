'use client';
import { useEffect, useMemo, useState } from 'react';
import { STAGE_LABEL_AR } from '@/lib/order-status';
import { api, errMessage } from '@/ui/api';
import { fmtDateTime, fmtNum, fmtQty } from '@/ui/format';
import { Checkbox, NumberInput, Select, Textarea, TextInput } from '@/ui/forms';
import { useApi, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, Empty, ErrorState, Loading } from '@/ui/kit';
import { COST_METHOD, COUNTRY, CURRENCY, PAYMENT_METHOD, ROLE_LABEL, SOURCE, countryName, optionsOfL } from '@/ui/labels';
import { useConfirm } from '@/ui/modal';
import { useToast } from '@/ui/toast';

export interface SettingRow {
  key: string;
  group: string;
  label: string;
  description?: string;
  type: 'string' | 'text' | 'number' | 'boolean' | 'list' | 'json' | 'enum';
  options?: string[];
  value: any;
  default: any;
  overridden: boolean;
  sensitive: boolean;
  updatedAt: string | null;
  updatedByName: string | null;
  min?: number | null;
  max?: number | null;
  integer?: boolean;
}

/** Friendly names for the raw values some settings hold (the stored value is always the raw key). */
const ENUM_LABEL: Record<string, Record<string, string>> = {
  'finance.allocation_basis': { sell_value: 'حسب قيمة البيع', quantity: 'حسب الكمية' },
  'locale.default_timezone': { 'Asia/Damascus': 'دمشق (GMT+3)', 'Asia/Dubai': 'دبي (GMT+4)', 'Asia/Shanghai': 'شنغهاي (GMT+8)' },
};
const LIST_LABEL: Record<string, Record<string, string>> = {
  'orders.sources': SOURCE,
  'orders.purchase_countries': COUNTRY,
  'finance.currencies': CURRENCY,
  'finance.payment_methods': PAYMENT_METHOD,
  'security.require_2fa_roles': ROLE_LABEL,
  'notifications.events': STAGE_LABEL_AR as Record<string, string>,
};
/** Lists of codes (ISO countries, currencies) are stored upper-case. */
const isCodeList = (r: SettingRow) => Array.isArray(r.default) && r.default.length > 0 && r.default.every((x: unknown) => typeof x === 'string' && /^[A-Z]{2,3}$/.test(x));

/** order-insensitive deep equality (maps compare equal whatever their key order) */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => same((a as any)[k], (b as any)[k]));
}

function fmtValue(r: SettingRow, v: any): string {
  if (r.type === 'boolean') return v ? 'مفعّل' : 'معطّل';
  if (r.type === 'number') return fmtQty(v, 4);
  if (r.type === 'enum') return ENUM_LABEL[r.key]?.[v] ?? String(v);
  if (r.type === 'list') {
    const m = LIST_LABEL[r.key];
    const arr = (v as string[]).map((x) => m?.[x] ?? x);
    return arr.length ? arr.join('، ') : 'قائمة فارغة';
  }
  if (r.type === 'json') {
    const o = (v ?? {}) as Record<string, string>;
    return Object.entries(o).map(([k, x]) => `${countryName(k)}: ${COST_METHOD[x]?.label ?? x}`).join('، ') || '—';
  }
  return v === '' || v == null ? '—' : String(v);
}

// ───────────────────────────── editors ─────────────────────────────
function ListEditor({ row, value, onChange }: { row: SettingRow; value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState('');
  const labels = LIST_LABEL[row.key];
  const upper = isCodeList(row);
  const add = (raw: string) => {
    const v = upper ? raw.trim().toUpperCase() : raw.trim();
    if (v && !value.includes(v)) onChange([...value, v]);
    setText('');
  };
  const rest = labels ? Object.keys(labels).filter((k) => !value.includes(k)) : [];
  return (
    <div className="stack-sm">
      <div className="row wrap" style={{ gap: '.4rem' }} role="list" aria-label={row.label}>
        {value.map((v) => (
          <span key={v} className="chip" role="listitem">
            <span>{labels?.[v] ?? v}</span>
            {labels?.[v] && <span className="ltr faint small">{v}</span>}
            <button type="button" aria-label={`إزالة ${labels?.[v] ?? v}`} onClick={() => onChange(value.filter((x) => x !== v))}>
              <Icon name="x" size={14} />
            </button>
          </span>
        ))}
        {!value.length && <span className="faint small">القائمة فارغة</span>}
      </div>
      <div className="row wrap" style={{ gap: '.5rem' }}>
        {rest.length > 0 && (
          <Select
            value=""
            onChange={(v) => v && add(v)}
            options={rest.map((k) => ({ value: k, label: `${labels![k]} (${k})` }))}
            placeholder="إضافة من القائمة…"
            aria-label={`إضافة إلى ${row.label}`}
            style={{ maxWidth: 260 }}
          />
        )}
        <div className="input-group" style={{ maxWidth: 320, flex: '1 1 14rem' }}>
          <TextInput
            value={text}
            onChange={setText}
            ltr={upper}
            placeholder={upper ? 'رمز جديد (مثل AE)' : 'عنصر جديد'}
            aria-label={`عنصر جديد في ${row.label}`}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add(text);
              }
            }}
          />
          <button type="button" className="btn" onClick={() => add(text)} disabled={!text.trim()}>
            إضافة
          </button>
        </div>
      </div>
    </div>
  );
}

/** country → cost method (grouped / individual / mixed): the rule that keeps UAE group costs apart from China individual ones. */
function CostMethodMap({ row, value, onChange }: { row: SettingRow; value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const [code, setCode] = useState('');
  const left = Object.keys(COUNTRY).filter((k) => !(k in value));
  const add = (raw: string) => {
    const k = raw.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(k) && !(k in value)) onChange({ ...value, [k]: 'individual' });
    setCode('');
  };
  return (
    <div className="stack-sm">
      {Object.entries(value).map(([cc, m]) => (
        <div key={cc} className="row wrap" style={{ gap: '.5rem', alignItems: 'center' }}>
          <span style={{ minWidth: 130 }}>
            <b>{countryName(cc)}</b> <span className="ltr faint small">{cc}</span>
          </span>
          <Select value={m} onChange={(v) => onChange({ ...value, [cc]: v })} options={optionsOfL(COST_METHOD)} aria-label={`طريقة التكلفة — ${countryName(cc)}`} style={{ maxWidth: 220 }} />
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            aria-label={`إزالة ${countryName(cc)}`}
            onClick={() => {
              const n = { ...value };
              delete n[cc];
              onChange(n);
            }}
          >
            <Icon name="trash" size={16} />
          </button>
        </div>
      ))}
      {!Object.keys(value).length && <span className="faint small">لم تُحدَّد طريقة لأي بلد — تُعامَل كل الشحنات «تكلفة مستقلة» عند الإنشاء.</span>}
      <div className="row wrap" style={{ gap: '.5rem' }}>
        {left.length > 0 && <Select value="" onChange={(v) => v && add(v)} options={left.map((k) => ({ value: k, label: `${COUNTRY[k]} (${k})` }))} placeholder="إضافة بلد…" aria-label={`إضافة بلد إلى ${row.label}`} style={{ maxWidth: 220 }} />}
        <div className="input-group" style={{ maxWidth: 260 }}>
          <TextInput value={code} onChange={setCode} ltr maxLength={2} placeholder="رمز بلد آخر (ISO)" aria-label="رمز بلد آخر" onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), add(code))} />
          <button type="button" className="btn" disabled={!/^[A-Za-z]{2}$/.test(code.trim())} onClick={() => add(code)}>
            إضافة
          </button>
        </div>
      </div>
    </div>
  );
}

// the draft is what the editor holds: a string for text/number/json-as-text, a boolean, an array or a map
type Draft = any;
const toDraft = (r: SettingRow): Draft => (r.type === 'number' ? String(r.value ?? '') : r.type === 'json' && !(r.key in MAP_KEYS) ? JSON.stringify(r.value ?? {}, null, 2) : r.value);
const MAP_KEYS: Record<string, true> = { 'logistics.default_cost_method_by_country': true };

function parseDraft(r: SettingRow, d: Draft): { ok: true; value: unknown } | { ok: false; error: string } {
  if (r.type === 'number') {
    const s = String(d).trim();
    const n = Number(s);
    if (s === '' || !Number.isFinite(n)) return { ok: false, error: 'أدخل رقماً صالحاً' };
    if (r.integer && !Number.isInteger(n)) return { ok: false, error: 'يجب أن يكون عدداً صحيحاً' };
    if (r.min != null && n < r.min) return { ok: false, error: `الحد الأدنى ${fmtQty(r.min, 4)}` };
    if (r.max != null && n > r.max) return { ok: false, error: `الحد الأقصى ${fmtQty(r.max, 4)}` };
    return { ok: true, value: n };
  }
  if (r.type === 'json' && !(r.key in MAP_KEYS)) {
    try {
      return { ok: true, value: JSON.parse(String(d)) };
    } catch {
      return { ok: false, error: 'صيغة JSON غير صالحة' };
    }
  }
  if (r.type === 'list' && !(d as string[]).length && !Array.isArray(r.default)) return { ok: false, error: 'القائمة لا يمكن أن تكون فارغة' };
  if (r.type === 'string' && /^brand\./.test(r.key) && !/^#[0-9a-fA-F]{6}$/.test(String(d))) return { ok: false, error: 'اللون بصيغة #RRGGBB' };
  return { ok: true, value: d };
}

function Editor({ row, draft, setDraft, invalid }: { row: SettingRow; draft: Draft; setDraft: (d: Draft) => void; invalid: boolean }) {
  switch (row.type) {
    case 'boolean':
      return <Checkbox checked={!!draft} onChange={setDraft} label={draft ? 'مفعّل' : 'معطّل'} />;
    case 'number':
      return (
        <div className="row wrap" style={{ gap: '.6rem', alignItems: 'center' }}>
          <NumberInput value={draft} onChange={setDraft} invalid={invalid} aria-label={row.label} style={{ maxWidth: 180 }} />
          {(row.min != null || row.max != null) && (
            <span className="faint small">
              {row.min != null && <>من {fmtQty(row.min, 4)}</>} {row.max != null && <>إلى {fmtQty(row.max, 4)}</>} {row.integer && '(عدد صحيح)'}
            </span>
          )}
        </div>
      );
    case 'enum':
      return <Select value={draft} onChange={setDraft} options={(row.options ?? []).map((o) => ({ value: o, label: ENUM_LABEL[row.key]?.[o] ?? o }))} aria-label={row.label} style={{ maxWidth: 320 }} />;
    case 'text':
      return <Textarea value={draft ?? ''} onChange={setDraft} rows={row.key === 'orders.customer_policy' ? 20 : 3} invalid={invalid} aria-label={row.label} />;
    case 'list':
      return <ListEditor row={row} value={draft as string[]} onChange={setDraft} />;
    case 'json':
      return row.key in MAP_KEYS ? <CostMethodMap row={row} value={draft as Record<string, string>} onChange={setDraft} /> : <Textarea value={draft} onChange={setDraft} rows={6} className="ltr-input" invalid={invalid} aria-label={row.label} />;
    default: {
      const color = /^brand\./.test(row.key);
      return (
        <div className="row" style={{ gap: '.6rem', alignItems: 'center' }}>
          <TextInput value={draft ?? ''} onChange={setDraft} invalid={invalid} ltr={color || row.key === 'company.whatsapp_number'} aria-label={row.label} style={{ maxWidth: color ? 180 : undefined }} />
          {color && /^#[0-9a-fA-F]{6}$/.test(String(draft)) && <span className="swatch" style={{ background: String(draft) }} aria-hidden />}
        </div>
      );
    }
  }
}

// ───────────────────────────── one setting ─────────────────────────────
function SettingItem({ row, onChanged }: { row: SettingRow; onChanged: () => void }) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(row));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm, askReason } = useConfirm();
  const toast = useToast();
  // a refreshed value from the server (after save / reset / someone else's change) replaces the draft
  useEffect(() => {
    setDraft(toDraft(row));
    setErr(null);
  }, [row]);

  const parsed = parseDraft(row, draft);
  const dirty = parsed.ok ? !same(parsed.value, row.value) : !same(draft, toDraft(row));

  async function save() {
    if (!parsed.ok) return setErr(parsed.error);
    setErr(null);
    let reason: string | undefined;
    if (row.sensitive) {
      const r = await askReason({
        title: `تأكيد تعديل «${row.label}»`,
        message: (
          <>
            هذا إعداد حسّاس. القيمة الحالية: <b>{fmtValue(row, row.value)}</b> ← الجديدة: <b>{fmtValue(row, parsed.value)}</b>
          </>
        ),
        label: 'سبب التعديل',
        min: 3,
        confirmLabel: 'حفظ التعديل',
      });
      if (r === null) return;
      reason = r;
    }
    setBusy(true);
    try {
      await api.put(`/settings/${row.key}`, { value: parsed.value, reason });
      toast.ok('حُفظ الإعداد وسُجِّل في سجل العمليات');
      onChanged();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    let reason: string | undefined;
    if (row.sensitive) {
      const r = await askReason({ title: `إعادة «${row.label}» إلى الافتراضي`, message: `ستعود القيمة إلى: ${fmtValue(row, row.default)}`, label: 'سبب الإعادة', min: 3, confirmLabel: 'إعادة للافتراضي' });
      if (r === null) return;
      reason = r;
    } else if (!(await confirm({ title: 'إعادة إلى الافتراضي', message: `ستعود القيمة إلى: ${fmtValue(row, row.default)}`, confirmLabel: 'إعادة للافتراضي' }))) return;
    setBusy(true);
    try {
      await api.del(`/settings/${row.key}`, { key: row.key, reason });
      toast.ok('أُعيد الإعداد إلى قيمته الافتراضية');
      onChanged();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`set-item${dirty ? ' dirty' : ''}`} data-key={row.key}>
      <div>
        <div className="row wrap" style={{ gap: '.5rem', alignItems: 'center' }}>
          <b>{row.label}</b>
          {row.overridden && <Badge tone="gold">معدَّل عن الافتراضي</Badge>}
          {row.sensitive && <Badge tone="amber">حسّاس — يتطلب سبباً</Badge>}
        </div>
        {row.description && <div className="small muted" style={{ marginTop: '.2rem' }}>{row.description}</div>}
        <div className="ltr faint small" style={{ marginTop: '.1rem' }}>{row.key}</div>
      </div>
      <Editor row={row} draft={draft} setDraft={(d) => (setDraft(d), setErr(null))} invalid={!!err || (dirty && !parsed.ok)} />
      {err && (
        <div className="form-error" role="alert">
          {err}
        </div>
      )}
      <div className="row wrap" style={{ gap: '.6rem', alignItems: 'center' }}>
        {dirty && (
          <>
            <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={busy}>
              حفظ
            </button>
            <button type="button" className="btn btn-sm" onClick={() => (setDraft(toDraft(row)), setErr(null))} disabled={busy}>
              تراجع
            </button>
          </>
        )}
        {row.overridden && !dirty && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={reset} disabled={busy}>
            <Icon name="history" size={15} /> إعادة للافتراضي
          </button>
        )}
        <span className="faint small">
          الافتراضي: {fmtValue(row, row.default)}
          {row.overridden && row.updatedAt && (
            <>
              {' '}
              · آخر تعديل {fmtDateTime(row.updatedAt)}
              {row.updatedByName ? ` بواسطة ${row.updatedByName}` : ''}
            </>
          )}
        </span>
      </div>
    </div>
  );
}

// ───────────────────────────── the tab ─────────────────────────────
export function RegistryTab() {
  const { data, error, loading, reload } = useApi<SettingRow[]>('/settings');
  const u = useUrlParams();
  const [q, setQ] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);

  const groups = useMemo(() => {
    const m = new Map<string, SettingRow[]>();
    for (const r of data ?? []) (m.get(r.group) ?? m.set(r.group, []).get(r.group)!).push(r);
    return [...m.entries()];
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return null;

  const g = u.get('g');
  const current = groups.find(([name]) => name === g)?.[0] ?? groups[0]?.[0];
  const needle = q.trim().toLowerCase();
  const matches = (r: SettingRow) => (!onlyChanged || r.overridden) && (!needle || r.label.toLowerCase().includes(needle) || r.key.toLowerCase().includes(needle) || (r.description ?? '').toLowerCase().includes(needle));
  const searching = needle !== '' || onlyChanged;
  const shown: [string, SettingRow[]][] = searching ? groups.map(([n, rows]) => [n, rows.filter(matches)] as [string, SettingRow[]]).filter(([, rows]) => rows.length) : groups.filter(([n]) => n === current);
  const changedTotal = data.filter((r) => r.overridden).length;

  return (
    <div className="stack">
      <Alert tone="info" icon="shield">
        السياسات التجارية والتشغيلية كلها هنا وليست مكتوبة في الكود: أي تعديل يسري فوراً على الشاشات الجديدة، ويُسجَّل في «سجل العمليات» (من، متى، القيمة قبل وبعد
        {data.some((r) => r.sensitive) ? "، والسبب للإعدادات الحسّاسة" : ''}). سياسات العمولات وأسعار الصرف لها شاشاتها الخاصة في «المالية».
      </Alert>

      <div className="row wrap" style={{ gap: '.75rem', alignItems: 'center' }}>
        <div className="search-box relative" style={{ flex: '1 1 16rem', maxWidth: 420 }}>
          <TextInput value={q} onChange={setQ} placeholder="ابحث في كل الإعدادات (الاسم أو الوصف)" aria-label="بحث في الإعدادات" style={{ paddingInlineStart: '2.4rem' }} />
          <span style={{ position: 'absolute', insetInlineStart: '.8rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--faint)', pointerEvents: 'none' }}>
            <Icon name="search" size={18} />
          </span>
        </div>
        <Checkbox checked={onlyChanged} onChange={setOnlyChanged} label={`المعدَّلة عن الافتراضي فقط (${fmtNum(changedTotal)})`} />
      </div>

      <div className="set-layout">
        <nav className="set-nav" aria-label="مجموعات الإعدادات">
          {groups.map(([name, rows]) => {
            const n = rows.filter((r) => r.overridden).length;
            return (
              <button key={name} type="button" aria-current={!searching && name === current ? 'true' : undefined} onClick={() => (setQ(''), setOnlyChanged(false), u.set({ g: name }))}>
                <span>{name}</span>
                {n > 0 && <span className="count" title="إعدادات معدَّلة عن الافتراضي">{fmtNum(n)}</span>}
              </button>
            );
          })}
        </nav>
        <div className="stack" style={{ minWidth: 0 }}>
          {shown.length === 0 && <Empty title="لا توجد إعدادات مطابقة" hint="غيّر كلمات البحث أو ألغِ فلتر «المعدَّلة فقط»." icon="search" />}
          {shown.map(([name, rows]) => (
            <Card key={name} title={name}>
              <div className="set-list">
                {rows.map((r) => (
                  <SettingItem key={r.key} row={r} onChanged={reload} />
                ))}
              </div>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}
