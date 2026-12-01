'use client';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, downloadUrl, errMessage } from '@/ui/api';
import { Checkbox, Field, Select } from '@/ui/forms';
import { fmtDateTime, fmtNum } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Card, ErrorState, Loading, StatusBadge } from '@/ui/kit';
import { COUNTRY, CURRENCY, IMPORT_ROW, IMPORT_STATUS, SERVICE_TYPE, SHIPPING_METHOD, optionsOf, optionsOfL } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { DataTable, type Col } from '@/ui/table';
import { useToast } from '@/ui/toast';

type Kind = 'orders' | 'payments' | 'expenses' | 'followup';
const KIND_LABEL: Record<Kind, string> = { orders: 'طلبات', payments: 'دفعات', expenses: 'مصاريف', followup: 'متابعات الطلبات' };
const KIND_HINT: Record<Kind, string> = {
  orders: 'كل صف = بند من طلب؛ الصفوف التي تحمل نفس «رقم الطلب في النظام القديم» تُجمَّع في طلب واحد. تُنشأ الطلبات والعملاء الجدد، وتبقى أي تكلفة غير مذكورة «مجهولة» (لا تُحسب صفراً).',
  payments: 'تُربط كل دفعة بطلب موجود عبر رقمه. تُسجَّل «بانتظار الاعتماد» ما لم تفعّل الاعتماد وتملك صلاحيته.',
  expenses: 'يُسجَّل كل مصروف على مالك واحد فقط (طلب أو شحنة أو عام) فلا يُحتسب مرتين.',
  followup: 'تُضاف الملاحظات إلى سجل المتابعة الداخلي للطلب ولا تظهر للعميل.',
};
const DONE_LINK: Partial<Record<Kind, { href: string; label: string }>> = {
  orders: { href: '/app/orders', label: 'فتح الطلبات' },
  payments: { href: '/app/finance?tab=payments', label: 'فتح الدفعات' },
  expenses: { href: '/app/finance?tab=expenses', label: 'فتح المصاريف' },
};

interface Field_ {
  key: string;
  label: string;
  required?: boolean;
}
interface Options {
  defaultCurrency: string;
  defaultServiceType: 'retail' | 'wholesale' | 'shipping_only';
  defaultShipping: 'fast' | 'slow';
  defaultCountry: string | null;
  defaultPaymentKind: 'deposit' | 'later';
  dateOrder: 'dmy' | 'mdy';
  phoneRegion: string;
  approve: boolean;
}
interface Stats {
  total: number;
  valid: number;
  invalid: number;
  duplicate: number;
  imported: number;
  warnings: number;
  created?: number;
  lastError?: string;
}
interface Info {
  id: string;
  kind: Kind;
  filename: string | null;
  status: 'uploaded' | 'mapped' | 'validated' | 'committed' | 'failed';
  headers: string[];
  mapping: Record<string, string | null>;
  options: Options;
  stats: Stats | null;
  fields: Field_[];
  createdAt: string;
  committedAt: string | null;
}
interface Uploaded {
  id: string;
  kind: Kind;
  format: 'csv' | 'xlsx';
  sheet: string | null;
  sheets: string[];
  headers: string[];
  rowCount: number;
  previouslyCommittedAt: string | null;
}
interface BatchRow {
  id: string;
  kind: Kind;
  filename: string | null;
  status: Info['status'];
  stats: Stats | null;
  created_at: string;
  committed_at: string | null;
  created_by_name: string | null;
}
interface ImportRowRes {
  row_no: number;
  raw: Record<string, string>;
  mapped: { _warnings?: string[] } | null;
  status: 'pending' | 'valid' | 'invalid' | 'duplicate' | 'imported' | 'skipped';
  error: string | null;
}

type Step = 'upload' | 'map' | 'check' | 'done';
const STEPS: { key: Step; label: string }[] = [
  { key: 'upload', label: 'رفع الملف' },
  { key: 'map', label: 'ربط الأعمدة' },
  { key: 'check', label: 'تحقق تجريبي' },
  { key: 'done', label: 'الاعتماد' },
];

function StepBar({ step, reachable, go }: { step: Step; reachable: Step[]; go: (s: Step) => void }) {
  return (
    <ol className="steps" aria-label="مراحل الاستيراد">
      {STEPS.map((s, i) => (
        <li key={s.key} aria-current={s.key === step ? 'step' : undefined} className={reachable.includes(s.key) && s.key !== step ? 'ok' : undefined}>
          <button type="button" disabled={!reachable.includes(s.key) || s.key === step} onClick={() => go(s.key)}>
            <span className="n">{i + 1}</span>
            {s.label}
          </button>
        </li>
      ))}
    </ol>
  );
}

// ───────────────────────────── step 1: upload ─────────────────────────────
function UploadStep({ onUploaded }: { onUploaded: (u: Uploaded) => void }) {
  const [kind, setKind] = useState<Kind>('orders');
  const [file, setFile] = useState<File | null>(null);
  const [sheet, setSheet] = useState('');
  const [sheets, setSheets] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function send(withSheet?: string) {
    if (!file) return setErr('اختر ملفاً أولاً');
    setBusy(true);
    setErr(null);
    try {
      const u = await api.upload<Uploaded>('/imports', file, { query: { kind, sheet: withSheet || undefined } });
      if (u.sheets.length > 1 && !withSheet) {
        // a workbook with several sheets: tell the user which one was read and let them pick another
        setSheets(u.sheets);
        setSheet(u.sheet ?? u.sheets[0]);
      }
      onUploaded(u);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="form-grid">
        <Field label="ماذا تستورد؟" required>
          <Select value={kind} onChange={(v) => setKind(v as Kind)} options={optionsOf(KIND_LABEL)} />
        </Field>
        <Field label="الملف (xlsx أو csv)" required hint="الحد الأقصى للحجم يحدده الخادم (الافتراضي 10MB). تُقرأ الأعمدة كما هي دون افتراض أسماء.">
          <input ref={input} type="file" className="input" accept=".xlsx,.csv,.tsv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => (setFile(e.target.files?.[0] ?? null), setErr(null))} />
        </Field>
      </div>
      <Alert tone="info">{KIND_HINT[kind]}</Alert>
      {sheets.length > 1 && (
        <Alert tone="warn">
          الملف يحوي عدة أوراق. اختر الورقة المطلوبة ثم أعد الرفع.
          <div className="row" style={{ gap: '.5rem', marginTop: '.5rem' }}>
            <Select value={sheet} onChange={setSheet} options={sheets.map((s) => ({ value: s, label: s }))} aria-label="الورقة" style={{ maxWidth: 240 }} />
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => send(sheet)}>
              رفع هذه الورقة
            </button>
          </div>
        </Alert>
      )}
      {err && <div className="form-error" role="alert">{err}</div>}
      <div className="row wrap" style={{ gap: '.5rem .75rem', alignItems: 'center' }}>
        <button type="button" className="btn btn-primary" disabled={!file || busy} onClick={() => send()}>
          <Icon name="upload" size={16} /> {busy ? 'جارٍ القراءة…' : 'رفع وقراءة الملف'}
        </button>
        <span className="faint small" style={{ flex: '1 1 14rem' }}>لن يُنشأ أي سجل في هذه المرحلة.</span>
      </div>
    </div>
  );
}

// ───────────────────────────── step 2: mapping ─────────────────────────────
function MapStep({ info, sample, canApprove, onSaved }: { info: Info; sample: Record<string, string>[]; canApprove: boolean; onSaved: () => void }) {
  const s = useSession();
  const [mapping, setMapping] = useState<Record<string, string | null>>(info.mapping ?? {});
  const [opt, setOpt] = useState<Options>(info.options);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const currencies = (s.cfg['finance.currencies'] as string[] | undefined) ?? Object.keys(CURRENCY);
  const countries = (s.cfg['orders.purchase_countries'] as string[] | undefined) ?? ['AE', 'CN'];
  const missing = info.fields.filter((f) => f.required && !mapping[f.key]);
  const used = new Set(Object.values(mapping).filter(Boolean));
  const set = (patch: Partial<Options>) => setOpt((o) => ({ ...o, ...patch }));

  async function save() {
    if (missing.length) return setErr(`اربط الحقول المطلوبة: ${missing.map((f) => f.label).join('، ')}`);
    setBusy(true);
    setErr(null);
    try {
      await api.put(`/imports/${info.id}/mapping`, { mapping, options: opt });
      onSaved();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const k = info.kind;

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        اقترح النظام ربط الأعمدة تلقائياً حسب أسمائها؛ <b>راجع كل حقل</b> وصحّحه إن لزم. الحقول المعلَّمة بنجمة مطلوبة. تُعرض قيمة من الصف الأول لتطمئن أن العمود صحيح.
      </Alert>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>الحقل في النظام</th>
              <th>العمود في ملفك</th>
              <th>مثال من الملف</th>
            </tr>
          </thead>
          <tbody>
            {info.fields.map((f) => {
              const h = mapping[f.key];
              const ex = h ? sample.map((r) => r[h]).find((x) => x !== undefined && x !== '') : '';
              return (
                <tr key={f.key}>
                  <td>
                    <b>{f.label}</b>
                    {f.required && <span className="req" aria-label="مطلوب"> *</span>}
                  </td>
                  <td>
                    <Select
                      value={h ?? ''}
                      onChange={(v) => setMapping({ ...mapping, [f.key]: v || null })}
                      options={info.headers.map((x) => ({ value: x, label: used.has(x) && x !== h ? `${x} (مربوط بحقل آخر)` : x }))}
                      placeholder={f.required ? '— اختر العمود —' : '— غير مربوط —'}
                      invalid={!!f.required && !h}
                      aria-label={`عمود الحقل: ${f.label}`}
                    />
                  </td>
                  <td className="muted small" style={{ maxWidth: 240, overflowWrap: 'anywhere' }}>{ex || '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Card title="خيارات الاستيراد">
        <div className="form-grid">
          <Field label="ترتيب التاريخ في الملف" hint="مثال: 03/04/2026 — هل هو 3 نيسان أم 4 آذار؟">
            <Select value={opt.dateOrder} onChange={(v) => set({ dateOrder: v as Options['dateOrder'] })} options={[{ value: 'dmy', label: 'يوم / شهر / سنة' }, { value: 'mdy', label: 'شهر / يوم / سنة' }]} />
          </Field>
          {k !== 'followup' && (
            <Field label="العملة عند غيابها في الصف">
              <Select value={opt.defaultCurrency} onChange={(v) => set({ defaultCurrency: v })} options={currencies.map((c) => ({ value: c, label: `${CURRENCY[c] ?? c} (${c})` }))} />
            </Field>
          )}
          {k === 'orders' && (
            <>
              <Field label="نوع الخدمة عند غيابه">
                <Select value={opt.defaultServiceType} onChange={(v) => set({ defaultServiceType: v as Options['defaultServiceType'] })} options={optionsOf(SERVICE_TYPE)} />
              </Field>
              <Field label="طريقة الشحن عند غيابها">
                <Select value={opt.defaultShipping} onChange={(v) => set({ defaultShipping: v as Options['defaultShipping'] })} options={optionsOf(SHIPPING_METHOD)} />
              </Field>
              <Field label="بلد الشراء عند غيابه" hint="إن تركته فارغاً تُرفض الصفوف التي لا تذكر بلد الشراء.">
                <Select value={opt.defaultCountry ?? ''} onChange={(v) => set({ defaultCountry: v || null })} options={countries.map((c) => ({ value: c, label: `${COUNTRY[c] ?? c} (${c})` }))} placeholder="— بلا افتراضي —" />
              </Field>
            </>
          )}
          {(k === 'orders' || k === 'payments' || k === 'expenses') && (
            <Field label="منطقة أرقام الهواتف المحلية" hint="تُستعمل لتفسير الأرقام التي لا تبدأ برمز الدولة.">
              <Select value={opt.phoneRegion} onChange={(v) => set({ phoneRegion: v })} options={['SY', 'AE', 'CN', 'SA', 'TR', 'JO', 'LB', 'EG'].map((c) => ({ value: c, label: `${COUNTRY[c] ?? c} (${c})` }))} />
            </Field>
          )}
          {k === 'payments' && (
            <Field label="نوع الدفعة عند غيابه">
              <Select value={opt.defaultPaymentKind} onChange={(v) => set({ defaultPaymentKind: v as Options['defaultPaymentKind'] })} options={[{ value: 'later', label: 'دفعة لاحقة' }, { value: 'deposit', label: 'عربون' }]} />
            </Field>
          )}
          {(k === 'payments' || k === 'expenses') && canApprove && (
            <div className="span-2">
              <Checkbox checked={opt.approve} onChange={(v) => set({ approve: v })} label="اعتماد السجلات المستوردة مباشرة (وإلا تُسجَّل بانتظار الاعتماد). يخضع لسياسة الفصل بين الصلاحيات." />
            </div>
          )}
        </div>
      </Card>
      {err && <div className="form-error" role="alert">{err}</div>}
      <div>
        <button type="button" className="btn btn-primary" onClick={save} disabled={busy}>
          حفظ الربط والمتابعة إلى التحقق
        </button>
      </div>
    </div>
  );
}

// ───────────────────────────── step 3: dry run ─────────────────────────────
function StatBox({ label, value, tone }: { label: string; value: number; tone?: 'good' | 'bad' | 'warn' }) {
  return (
    <div className={`stat-box${tone ? ` ${tone}` : ''}`}>
      <div className="v num">{fmtNum(value)}</div>
      <div className="l">{label}</div>
    </div>
  );
}

function CheckStep({ info, onBack, onCommitted, reload }: { info: Info; onBack: () => void; onCommitted: () => void; reload: () => void }) {
  const [res, setRes] = useState<{ stats: Stats; canCommit: boolean } | null>(info.status === 'validated' && info.stats ? { stats: info.stats, canCommit: info.stats.invalid === 0 && info.stats.valid > 0 } : null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const { confirm } = useConfirm();
  const started = useRef(false);

  async function validate() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ stats: Stats; canCommit: boolean }>(`/imports/${info.id}/validate`);
      setRes(r);
      setRefresh((n) => n + 1);
      reload();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!started.current && info.status !== 'validated') {
      started.current = true;
      void validate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function commit(skipInvalid: boolean) {
    if (!res) return;
    const n = res.stats.valid;
    const ok = await confirm({
      title: 'اعتماد الاستيراد',
      message: (
        <>
          سيُنشأ <b>{fmtNum(n)}</b> سجل من نوع «{KIND_LABEL[info.kind]}»{skipInvalid && res.stats.invalid ? <>، وتُتجاوَز <b>{fmtNum(res.stats.invalid)}</b> صفاً فيه أخطاء</> : ''}. العملية ذرّية (كلها أو لا شيء) ولا تتكرّر إن أُعيد رفع الملف نفسه.
        </>
      ),
      confirmLabel: 'اعتماد الاستيراد',
    });
    if (!ok) return;
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/imports/${info.id}/commit`, { skipInvalid });
      onCommitted();
    } catch (e) {
      setErr(errMessage(e));
      reload();
    } finally {
      setBusy(false);
    }
  }

  const rowCols: Col<ImportRowRes>[] = [
    { key: 'row', header: '#', nowrap: true, cell: (r) => <span className="num">{r.row_no}</span> },
    { key: 'status', header: 'النتيجة', nowrap: true, primary: true, cell: (r) => <StatusBadge map={IMPORT_ROW} value={r.status} /> },
    {
      key: 'why',
      header: 'التفاصيل',
      cell: (r) => (
        <div>
          {r.error && <div style={{ color: 'var(--red-ink)' }}>{r.error}</div>}
          {r.status === 'duplicate' && <div className="muted small">سبق استيراد هذا السجل — لن يتكرّر</div>}
          {(r.mapped?._warnings ?? []).map((w, i) => (
            <div key={i} className="small" style={{ color: 'var(--amber-ink)' }}>⚠ {w}</div>
          ))}
          {!r.error && r.status === 'valid' && !(r.mapped?._warnings ?? []).length && <span className="faint small">جاهز للاستيراد</span>}
        </div>
      ),
    },
    {
      key: 'raw',
      header: 'من الملف',
      hideOnMobile: true,
      cell: (r) => <div className="muted tiny" style={{ maxWidth: 320, overflowWrap: 'anywhere' }}>{Object.values(r.raw).filter(Boolean).slice(0, 4).join(' | ')}</div>,
    },
  ];

  return (
    <div className="stack">
      {busy && !res && <Loading label="جارٍ التحقق من الصفوف (لا يُنشأ أي سجل)…" />}
      {err && <div className="form-error" role="alert">{err}</div>}
      {res && (
        <>
          <div className="stat-row">
            <StatBox label="إجمالي الصفوف" value={res.stats.total} />
            <StatBox label="صالحة" value={res.stats.valid} tone="good" />
            <StatBox label="فيها أخطاء" value={res.stats.invalid} tone={res.stats.invalid ? 'bad' : undefined} />
            <StatBox label="مكررة (موجودة)" value={res.stats.duplicate} tone={res.stats.duplicate ? 'warn' : undefined} />
            <StatBox label="تحذيرات" value={res.stats.warnings} tone={res.stats.warnings ? 'warn' : undefined} />
          </div>
          {res.stats.invalid > 0 ? (
            <Alert tone="warn">
              يوجد {fmtNum(res.stats.invalid)} صفاً فيه أخطاء ولن يُستورد. حمّل ملف الأخطاء، صحّحها في ملفك وأعد رفعه — أو اعتمد الصفوف السليمة فقط. {res.stats.duplicate > 0 && 'الصفوف المكررة تُتجاوز دائماً.'}
            </Alert>
          ) : res.stats.valid === 0 ? (
            <Alert tone="warn">لا توجد صفوف صالحة للاستيراد{res.stats.duplicate ? ' (كلها مستوردة مسبقاً)' : ''}.</Alert>
          ) : (
            <Alert tone="ok">كل الصفوف سليمة. لم يُنشأ أي سجل بعد — اعتمد الاستيراد عندما تطمئن للنتائج.</Alert>
          )}
          <div className="row wrap" style={{ gap: '.6rem' }}>
            {res.stats.invalid === 0 && res.stats.valid > 0 && (
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => commit(false)}>
                اعتماد الاستيراد ({fmtNum(res.stats.valid)})
              </button>
            )}
            {res.stats.invalid > 0 && res.stats.valid > 0 && (
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => commit(true)}>
                اعتماد الصفوف السليمة فقط ({fmtNum(res.stats.valid)})
              </button>
            )}
            {(res.stats.invalid > 0 || res.stats.duplicate > 0) && (
              <a className="btn" href={downloadUrl(`/imports/${info.id}/errors`)} download>
                <Icon name="download" size={16} /> تنزيل الصفوف المرفوضة (CSV)
              </a>
            )}
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={onBack}>
              تعديل الربط
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={validate}>
              <Icon name="refresh" size={15} /> إعادة التحقق
            </button>
          </div>
          <DataTable<ImportRowRes>
            path={`/imports/${info.id}/rows`}
            rowKey={(r) => String(r.row_no)}
            columns={rowCols}
            local
            search={false}
            pageSize={10}
            refreshKey={refresh}
            filters={[{ type: 'select', name: 'status', label: 'النتيجة', options: optionsOfL(IMPORT_ROW).filter((o) => ['valid', 'invalid', 'duplicate'].includes(o.value)), all: 'كل الصفوف' }]}
            emptyTitle="لا توجد صفوف"
          />
        </>
      )}
    </div>
  );
}

// ───────────────────────────── step 4: result ─────────────────────────────
function DoneStep({ info, onNew }: { info: Info; onNew: () => void }) {
  const st = info.stats;
  const link = DONE_LINK[info.kind];
  return (
    <div className="stack">
      <Alert tone="ok" icon="ok">
        <b>تم اعتماد الاستيراد.</b> أُنشئ {fmtNum(st?.created ?? st?.imported ?? 0)} سجل من نوع «{KIND_LABEL[info.kind]}»{info.committedAt ? ` بتاريخ ${fmtDateTime(info.committedAt)}` : ''}. إعادة رفع الملف نفسه لن تكرّر أي سجل.
      </Alert>
      {st && (
        <div className="stat-row">
          <StatBox label="أُنشئت" value={st.created ?? st.imported ?? 0} tone="good" />
          <StatBox label="مكررة تُجوزت" value={st.duplicate} />
          <StatBox label="مرفوضة" value={st.invalid} tone={st.invalid ? 'bad' : undefined} />
        </div>
      )}
      <div className="row wrap" style={{ gap: '.6rem' }}>
        {link && (
          <Link className="btn btn-primary" href={link.href}>
            {link.label}
          </Link>
        )}
        {st && (st.invalid > 0 || st.duplicate > 0) && (
          <a className="btn" href={downloadUrl(`/imports/${info.id}/errors`)} download>
            <Icon name="download" size={16} /> تنزيل الصفوف التي لم تُستورد (CSV)
          </a>
        )}
        <button type="button" className="btn btn-ghost" onClick={onNew}>
          استيراد ملف آخر
        </button>
      </div>
    </div>
  );
}

// ───────────────────────────── wizard shell ─────────────────────────────
function Wizard({ initialId, onClose, onChanged }: { initialId: string | null; onClose: () => void; onChanged: () => void }) {
  const s = useSession();
  const [id, setId] = useState<string | null>(initialId);
  const [step, setStep] = useState<Step | null>(initialId ? null : 'upload');
  const [prev, setPrev] = useState<string | null>(null);
  const info = useApi<Info>(id ? `/imports/${id}` : null);
  const sample = useApi<{ rows: ImportRowRes[] }>(id && (step === 'map' || step === null) ? `/imports/${id}/rows` : null, { pageSize: 5 });
  const toast = useToast();

  // opening an existing batch resumes it where it stopped
  useEffect(() => {
    if (step === null && info.data) setStep(info.data.status === 'committed' ? 'done' : info.data.status === 'validated' ? 'check' : 'map');
  }, [step, info.data]);

  const canApprove = s.can('payments.approve') || s.can('expenses.approve');
  const status = info.data?.status;
  const reachable: Step[] = !id ? ['upload'] : status === 'committed' ? ['done'] : ['upload', 'map', ...(status === 'mapped' || status === 'validated' ? (['check'] as Step[]) : [])];
  const title = info.data ? `استيراد ${KIND_LABEL[info.data.kind]}${info.data.filename ? ` — ${info.data.filename}` : ''}` : 'استيراد جديد';

  return (
    <Modal open onClose={onClose} title={title} size="xl">
      <div className="stack">
        {id && status && (
          <div className="row wrap" style={{ gap: '.5rem', alignItems: 'center' }}>
            <StatusBadge map={IMPORT_STATUS} value={status} />
            {status !== 'committed' && <span className="faint small">لم يُنشأ أي سجل حتى الآن.</span>}
          </div>
        )}
        <StepBar step={step ?? 'map'} reachable={reachable} go={(x) => (x === 'upload' ? (setId(null), setStep('upload')) : setStep(x))} />
        {prev && step === 'map' && <Alert tone="warn">سبق اعتماد ملف بنفس المحتوى في {fmtDateTime(prev)}. إعادة اعتماده لن تكرّر السجلات؛ ستُتجاوز المكررات.</Alert>}
        {id && info.error && !info.data && <ErrorState error={info.error} onRetry={info.reload} />}
        {id && !info.data && !info.error && <Loading />}

        {step === 'upload' && (
          <UploadStep
            onUploaded={(u) => {
              setId(u.id);
              setPrev(u.previouslyCommittedAt);
              setStep('map');
              onChanged();
              toast.ok(`قُرئ الملف: ${fmtNum(u.rowCount)} صف و${fmtNum(u.headers.length)} عمود`);
            }}
          />
        )}
        {step === 'map' && info.data && (
          <MapStep
            key={info.data.id + (info.data.status === 'uploaded' ? 'u' : 'm')}
            info={info.data}
            sample={(sample.data?.rows ?? []).map((r) => r.raw)}
            canApprove={canApprove}
            onSaved={() => {
              info.reload();
              onChanged();
              setStep('check');
            }}
          />
        )}
        {step === 'check' && info.data && (
          <CheckStep
            key={info.data.id}
            info={info.data}
            reload={() => (info.reload(), onChanged())}
            onBack={() => setStep('map')}
            onCommitted={() => {
              info.reload();
              onChanged();
              setStep('done');
              toast.ok('تم اعتماد الاستيراد');
            }}
          />
        )}
        {step === 'done' && info.data && (
          <DoneStep
            info={info.data}
            onNew={() => {
              setId(null);
              setStep('upload');
            }}
          />
        )}
      </div>
    </Modal>
  );
}

// ───────────────────────────── the tab ─────────────────────────────
export function ImportsTab() {
  const [refresh, setRefresh] = useState(0);
  const wiz = useDisclosure<string>();
  const cols = useMemo<Col<BatchRow>[]>(
    () => [
      { key: 'file', header: 'الملف', primary: true, cell: (r) => <b>{r.filename ?? '—'}</b> },
      { key: 'kind', header: 'النوع', nowrap: true, cell: (r) => KIND_LABEL[r.kind] ?? r.kind },
      { key: 'status', header: 'الحالة', nowrap: true, cell: (r) => <StatusBadge map={IMPORT_STATUS} value={r.status} /> },
      {
        key: 'stats',
        header: 'الصفوف',
        hideOnMobile: true,
        cell: (r) =>
          r.stats ? (
            <span className="small">
              {fmtNum(r.stats.total)} صف · <span style={{ color: 'var(--green-ink)' }}>{fmtNum(r.stats.valid || r.stats.created || 0)} صالح</span>
              {r.stats.invalid > 0 && <> · <span style={{ color: 'var(--red-ink)' }}>{fmtNum(r.stats.invalid)} خطأ</span></>}
              {r.stats.duplicate > 0 && <> · {fmtNum(r.stats.duplicate)} مكرر</>}
            </span>
          ) : (
            <span className="faint">—</span>
          ),
      },
      { key: 'by', header: 'بواسطة', hideOnMobile: true, cell: (r) => r.created_by_name ?? '—' },
      { key: 'at', header: 'التاريخ', nowrap: true, cell: (r) => <span className="num">{fmtDateTime(r.committed_at ?? r.created_at)}</span> },
    ],
    [],
  );
  return (
    <div className="stack">
      <Alert tone="info" icon="upload">
        انقل بياناتك القديمة من ملفات Excel/CSV بأمان: ترفع الملف كما هو، وتؤكد ربط الأعمدة بنفسك، ويجري <b>تحقق تجريبي</b> يشرح كل صف مرفوض دون إنشاء شيء، ثم تعتمد مرة واحدة. لا تُخمَّن أرقام ناقصة ولا تُحتسب صفراً.
      </Alert>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn-primary" onClick={() => wiz.open('new')}>
          <Icon name="plus" size={16} /> استيراد جديد
        </button>
      </div>
      <DataTable<BatchRow>
        path="/imports"
        rowKey={(r) => r.id}
        columns={cols}
        search={false}
        refreshKey={refresh}
        onRowClick={(r) => wiz.open(r.id)}
        emptyTitle="لم يُرفع أي ملف بعد"
        emptyHint="اضغط «استيراد جديد» لرفع ملف طلبات أو دفعات أو مصاريف أو متابعات."
      />
      {wiz.isOpen && <Wizard key={wiz.value} initialId={wiz.value === 'new' ? null : wiz.value} onClose={wiz.close} onChanged={() => setRefresh((n) => n + 1)} />}
    </div>
  );
}
