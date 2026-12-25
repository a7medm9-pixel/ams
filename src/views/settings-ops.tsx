'use client';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errMessage } from '@/ui/api';
import { FormModal, NumberInput, Select, Textarea, useMutation } from '@/ui/forms';
import { fmtDateTime, fmtNum } from '@/ui/format';
import { useApi, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, Empty, ErrorState, KV, Loading, Ref, StatusBadge, Tabs } from '@/ui/kit';
import { NOTIFY_STATUS, ORDER_STATUS, OWNER_TYPE, PRIORITY, ROLE_LABEL, optionsOf, optionsOfL } from '@/ui/labels';
import { LocalTable, type LCol } from '@/ui/local-table';
import { useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { DataTable, type Col } from '@/ui/table';
import { useToast } from '@/ui/toast';
import type { RoleRow } from './roles';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ═════════════════════════════════════ task rules ═════════════════════════════════════
interface RuleRow {
  key: string;
  name_ar: string;
  description: string | null;
  enabled: boolean;
  params: Record<string, number>;
  assignee_role: string | null;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  updated_at: string;
}
const PARAM_LABEL: Record<string, { label: string; unit: string }> = {
  hours: { label: 'تُنشأ المهمة بعد', unit: 'ساعة' },
  days: { label: 'تُنشأ المهمة بعد', unit: 'يوم' },
  graceDays: { label: 'مهلة سماح بعد الموعد', unit: 'يوم' },
};

function RuleCard({ rule, roles, onSaved }: { rule: RuleRow; roles: { value: string; label: string }[]; onSaved: () => void }) {
  const init = () => ({ enabled: rule.enabled, priority: rule.priority, role: rule.assignee_role ?? '', params: Object.fromEntries(Object.entries(rule.params ?? {}).map(([k, v]) => [k, String(v)])) });
  const [d, setD] = useState(init);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  useEffect(() => {
    setD(init());
    setErr(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rule]);
  const params = Object.fromEntries(Object.entries(d.params).map(([k, v]) => [k, Number(v)]));
  const bad = Object.entries(params).find(([, v]) => !Number.isFinite(v) || v < 0 || v > 3650);
  const dirty = !same({ ...d, params }, { ...init(), params: Object.fromEntries(Object.entries(rule.params ?? {})) });

  async function save() {
    if (bad) return setErr('قيمة المدة يجب أن تكون بين 0 و3650');
    try {
      await api.patch(`/tasks/rules/${rule.key}`, { enabled: d.enabled, priority: d.priority, assigneeRole: d.role || null, params });
      toast.ok('حُفظت القاعدة — تسري عند التقييم التالي (خلال دقائق أو بزر «تشغيل القواعد الآن» في المهام)');
      onSaved();
    } catch (e) {
      setErr(errMessage(e));
    }
  }

  return (
    <div className={`rule-card${dirty ? ' dirty' : ''}${d.enabled ? '' : ' off'}`} data-key={rule.key}>
      <div className="rule-head">
        <div style={{ minWidth: 0 }}>
          <b>{rule.name_ar}</b>
          <div className="small muted">{rule.description}</div>
          <div className="ltr faint tiny">{rule.key}</div>
        </div>
        <label className="check">
          <input type="checkbox" checked={d.enabled} onChange={(e) => setD({ ...d, enabled: e.target.checked })} aria-label={`تفعيل قاعدة ${rule.name_ar}`} />
          <span>{d.enabled ? 'مفعّلة' : 'معطّلة'}</span>
        </label>
      </div>
      <div className="rule-fields">
        {Object.keys(d.params).map((k) => (
          <label key={k} className="field">
            <span className="field-label">{PARAM_LABEL[k]?.label ?? k}</span>
            <span className="input-group">
              <NumberInput value={d.params[k]} onChange={(v) => setD({ ...d, params: { ...d.params, [k]: v } })} aria-label={`${rule.name_ar} — ${PARAM_LABEL[k]?.label ?? k}`} invalid={!!bad && bad[0] === k} />
              <span className="input-addon">{PARAM_LABEL[k]?.unit ?? ''}</span>
            </span>
          </label>
        ))}
        <label className="field">
          <span className="field-label">الأولوية</span>
          <Select value={d.priority} onChange={(v) => setD({ ...d, priority: v as RuleRow['priority'] })} options={optionsOfL(PRIORITY)} aria-label={`أولوية ${rule.name_ar}`} />
        </label>
        <label className="field">
          <span className="field-label">تُسند تلقائياً إلى</span>
          <Select value={d.role} onChange={(v) => setD({ ...d, role: v })} options={roles} aria-label={`دور المسؤول عن ${rule.name_ar}`} />
        </label>
      </div>
      {err && <div className="form-error" role="alert">{err}</div>}
      {dirty && (
        <div className="row" style={{ gap: '.5rem' }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={save}>
            حفظ القاعدة
          </button>
          <button type="button" className="btn btn-sm" onClick={() => (setD(init()), setErr(null))}>
            تراجع
          </button>
        </div>
      )}
    </div>
  );
}

export function TaskRulesTab() {
  const s = useSession();
  const { data, error, loading, reload } = useApi<RuleRow[]>('/tasks/rules');
  const canRoles = s.canAny('roles.manage', 'team.manage');
  const customRoles = useApi<RoleRow[]>(canRoles ? '/roles' : null);
  const toast = useToast();
  const roles = useMemo(() => {
    const base = Object.entries(ROLE_LABEL).map(([value, label]) => ({ value, label }));
    const extra = (customRoles.data ?? []).filter((r) => !(r.key in ROLE_LABEL)).map((r) => ({ value: r.key, label: r.name_ar }));
    return [{ value: '', label: 'بلا دور (يُسند يدوياً)' }, ...base, ...extra];
  }, [customRoles.data]);

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  const rules = data ?? [];
  const on = rules.filter((r) => r.enabled).length;
  return (
    <div className="stack">
      <Alert tone="info" icon="tasks">
        القواعد تُنشئ مهاماً تلقائياً عندما يحدث ما يحتاج متابعة (عربون متأخر، شحنة تجاوزت موعدها…) وتُغلقها بنفسها حين يزول السبب. مهلة استحقاق كل مهمة تلقائية تُضبط من «السياسات والإعدادات ← المهام».
        <span style={{ marginInlineStart: '.5rem' }}>
          <ActionButton
            small
            icon="refresh"
            onClick={async () => {
              const r = await api.post<{ created: number; closed: number }>('/tasks/run-rules');
              toast.ok(r.created || r.closed ? `أُنشئت ${fmtNum(r.created)} مهمة وأُغلقت ${fmtNum(r.closed)}` : 'لا تغييرات: كل المهام محدَّثة');
            }}
          >
            تشغيل القواعد الآن
          </ActionButton>
        </span>
      </Alert>
      <div className="small muted">
        {fmtNum(on)} من {fmtNum(rules.length)} قاعدة مفعّلة
      </div>
      {rules.length === 0 ? <Empty title="لا توجد قواعد" icon="tasks" /> : rules.map((r) => <RuleCard key={r.key} rule={r} roles={roles} onSaved={reload} />)}
    </div>
  );
}

// ═════════════════════════════════════ notifications ═════════════════════════════════════
interface Status {
  provider: string;
  configured: boolean;
  autoEnabled: boolean;
  events: string[];
}
interface Template {
  key: string;
  name_ar: string;
  event_key: string;
  body_ar: string;
  body_en: string | null;
  enabled: boolean;
}
interface Msg {
  id: string;
  order_id: string;
  order_ref: string;
  channel: string;
  template_key: string | null;
  to_phone: string;
  body: string;
  status: string;
  provider: string | null;
  attempts: number;
  last_error: string | null;
  sent_at: string | null;
  created_at: string;
  prepared_by_name: string | null;
  waUrl: string | null;
}

/** variables the renderer understands, with sample values for the preview (clearly sample data) */
const VARS: { key: string; label: string; sample: string }[] = [
  { key: 'customer_name', label: 'اسم العميل', sample: 'أحمد' },
  { key: 'order_ref', label: 'رقم الطلب', sample: 'AS-0001' },
  { key: 'tracking_url', label: 'رابط التتبع', sample: 'https://…/track/xxxx' },
  { key: 'feedback_url', label: 'رابط التقييم', sample: 'https://…/feedback/xxxx' },
  { key: 'deposit_amount', label: 'مبلغ العربون', sample: '50.00 USD' },
  { key: 'amount_due', label: 'المبلغ المطلوب عند التسليم', sample: '120.00 USD' },
  { key: 'remaining', label: 'المتبقي', sample: '70.00 USD' },
  { key: 'eta', label: 'الموعد المتوقع', sample: '10/12 – 16/12' },
  { key: 'status', label: 'حالة الطلب', sample: 'في الطريق إلى سوريا' },
];
const renderSample = (body: string) => body.replace(/\{([a-z_]+)\}/g, (_, k: string) => VARS.find((v) => v.key === k)?.sample ?? '').replace(/[ \t]+\n/g, '\n').trim();
const unknownVars = (body: string) => [...new Set([...body.matchAll(/\{([a-zA-Z_]+)\}/g)].map((m) => m[1]).filter((k) => !VARS.some((v) => v.key === k)))];

function TemplateCard({ t, canEdit, onSaved }: { t: Template; canEdit: boolean; onSaved: () => void }) {
  const [body, setBody] = useState(t.body_ar);
  const [enabled, setEnabled] = useState(t.enabled);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const toast = useToast();
  useEffect(() => {
    setBody(t.body_ar);
    setEnabled(t.enabled);
    setErr(null);
  }, [t]);
  const dirty = body.trim() !== t.body_ar || enabled !== t.enabled;
  const bad = unknownVars(body);

  const insert = (key: string) => {
    const el = ta.current;
    const tok = `{${key}}`;
    if (!el) return setBody((b) => b + tok);
    const a = el.selectionStart ?? body.length;
    const z = el.selectionEnd ?? body.length;
    setBody(body.slice(0, a) + tok + body.slice(z));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(a + tok.length, a + tok.length);
    });
  };

  async function save() {
    if (!body.trim()) return setErr('نص القالب لا يمكن أن يكون فارغاً');
    try {
      await api.patch(`/notification-templates/${t.key}`, { bodyAr: body.trim(), enabled });
      toast.ok('حُفظ القالب');
      onSaved();
    } catch (e) {
      setErr(errMessage(e));
    }
  }

  return (
    <div className={`rule-card${dirty ? ' dirty' : ''}${enabled ? '' : ' off'}`} data-key={t.key}>
      <div className="rule-head">
        <button type="button" className="rule-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevronDown" size={18} />
          <span style={{ minWidth: 0 }}>
            <b>{t.name_ar}</b>
            {dirty && <span className="badge badge-gold plain" style={{ marginInlineStart: '.5rem' }}>تعديل غير محفوظ</span>}
            <span className="ltr faint tiny" style={{ display: 'block' }}>
              {t.key} · {t.event_key}
            </span>
          </span>
        </button>
        <label className="check">
          <input type="checkbox" checked={enabled} disabled={!canEdit} onChange={(e) => setEnabled(e.target.checked)} aria-label={`تفعيل قالب ${t.name_ar}`} />
          <span>{enabled ? 'مفعّل' : 'معطّل'}</span>
        </label>
      </div>
      {!open && <div className="small muted clamp-2">{renderSample(body) || '—'}</div>}
      <div hidden={!open} className="stack-sm">
        <Textarea value={body} onChange={setBody} rows={3} maxLength={1000} disabled={!canEdit} ref={ta} aria-label={`نص قالب ${t.name_ar}`} invalid={!!err} />
        {canEdit && (
          <div className="row wrap" style={{ gap: '.35rem' }}>
            <span className="faint tiny">أدرج متغيّراً:</span>
            {VARS.map((v) => (
              <button key={v.key} type="button" className="chip chip-btn" onClick={() => insert(v.key)} title={v.label}>
                {v.label}
              </button>
            ))}
          </div>
        )}
        {bad.length > 0 && (
          <Alert tone="warn">
            متغيّرات غير معروفة ستُحذف من الرسالة عند الإرسال: <span className="ltr">{bad.map((b) => `{${b}}`).join('  ')}</span>
          </Alert>
        )}
        <div className="preview-box">
          <div className="faint tiny">معاينة (بقيم تجريبية وليست بيانات عميل)</div>
          <div style={{ whiteSpace: 'pre-wrap' }}>{renderSample(body) || '—'}</div>
        </div>
        {err && <div className="form-error" role="alert">{err}</div>}
        {canEdit && dirty && (
          <div className="row" style={{ gap: '.5rem' }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={save}>
              حفظ القالب
            </button>
            <button type="button" className="btn btn-sm" onClick={() => (setBody(t.body_ar), setEnabled(t.enabled), setErr(null))}>
              تراجع
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function ProviderStatus({ status, canManage }: { status: Status; canManage: boolean }) {
  return (
    <Card title="قناة واتساب الآلية">
      <div className="stack">
        {status.configured ? (
          <Alert tone="ok">
            مزود واتساب الآلي مهيّأ ({status.provider}). {status.autoEnabled ? 'الإرسال التلقائي مفعّل: تُرسَل إشعارات المراحل المحددة أدناه.' : 'لكن الإرسال التلقائي معطّل — فعّله من «السياسات والإعدادات ← الإشعارات».'}
          </Alert>
        ) : (
          <Alert tone="warn" icon="alert">
            <b>مزود واتساب الآلي غير مهيّأ — لا يُرسَل أي شيء تلقائياً.</b> يجهّز النظام نص الرسالة ورابط واتساب، فيرسلها الموظف من حسابه ثم يؤكد الإرسال؛ ولا تُعدّ أي رسالة «مُرسَلة» إلا بتأكيد موظف.
            {canManage && (
              <>
                {' '}
                لتفعيل الإرسال الآلي أضف متغيّرَي البيئة <span className="ltr">WHATSAPP_PHONE_NUMBER_ID</span> و <span className="ltr">WHATSAPP_ACCESS_TOKEN</span> على الخادم (حساب «WhatsApp Business Cloud API») ثم فعّل الإعداد «إرسال إشعارات واتساب تلقائية».
              </>
            )}
          </Alert>
        )}
        <KV
          rows={[
            ['المزود', <span key="p" className="ltr">{status.provider}</span>],
            ['حالة التهيئة', <Badge key="c" tone={status.configured ? 'green' : 'amber'}>{status.configured ? 'مهيّأ' : 'غير مهيّأ'}</Badge>],
            ['الإرسال التلقائي', <Badge key="a" tone={status.autoEnabled ? 'green' : 'gray'}>{status.autoEnabled ? 'مفعّل' : 'معطّل'}</Badge>],
            ['المراحل التي تُجهَّز لها رسائل', status.events.length ? status.events.map((e) => ORDER_STATUS[e]?.label ?? e).join('، ') : '—'],
          ]}
        />
      </div>
    </Card>
  );
}

function MessageLog({ canSend, configured }: { canSend: boolean; configured: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const { confirm } = useConfirm();
  const { run } = useMutation();
  const act = (fn: () => Promise<unknown>, ok: string) => async () => {
    await run(fn, { ok, after: () => setRefresh((n) => n + 1) });
  };
  const columns: Col<Msg>[] = [
    {
      key: 'order',
      header: 'الطلب',
      primary: true,
      nowrap: true,
      cell: (n) => (
        <Link href={`/app/orders/${n.order_id}`} onClick={(e) => e.stopPropagation()}>
          <Ref>{n.order_ref}</Ref>
        </Link>
      ),
    },
    { key: 'to', header: 'الهاتف', hideOnMobile: true, nowrap: true, cell: (n) => <span className="ltr">{n.to_phone}</span> },
    {
      key: 'body',
      header: 'الرسالة',
      cell: (n) => (
        <div>
          <div className="small clamp-3" style={{ maxWidth: 460, whiteSpace: 'pre-wrap' }} title={n.body}>{n.body}</div>
          {n.last_error && <div className="tiny" style={{ color: 'var(--red-ink)' }}>{n.last_error}</div>}
        </div>
      ),
    },
    { key: 'status', header: 'الحالة', nowrap: true, cell: (n) => <StatusBadge map={NOTIFY_STATUS} value={n.status} /> },
    { key: 'created', header: 'التاريخ', sort: 'created', nowrap: true, cell: (n) => <span className="num">{fmtDateTime(n.created_at)}</span> },
    {
      key: 'actions',
      header: '',
      label: 'إجراءات',
      align: 'end',
      cell: (n) => {
        const open = ['prepared', 'not_configured', 'failed'].includes(n.status);
        return (
          <div className="row wrap" style={{ gap: '.35rem', justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
            {open && n.waUrl && (
              <a className="btn btn-sm btn-primary" href={n.waUrl} target="_blank" rel="noopener noreferrer">
                <Icon name="chat" size={14} /> فتح في واتساب
              </a>
            )}
            {canSend && open && (
              <ActionButton small onClick={act(() => api.post(`/notifications/${n.id}/confirm-sent`), 'سُجّل الإرسال')}>
                تم الإرسال
              </ActionButton>
            )}
            {canSend && configured && ['failed', 'not_configured'].includes(n.status) && n.provider && (
              <ActionButton small onClick={act(() => api.post(`/notifications/${n.id}/retry`), 'أُعيدت المحاولة')}>
                إعادة المحاولة
              </ActionButton>
            )}
            {canSend && ['prepared', 'queued', 'not_configured', 'failed'].includes(n.status) && (
              <ActionButton
                small
                className="btn btn-ghost"
                onClick={async () => {
                  if (await confirm({ title: 'إلغاء الرسالة', message: 'لن تُرسَل هذه الرسالة للعميل.', danger: true, confirmLabel: 'إلغاء الرسالة' })) await act(() => api.post(`/notifications/${n.id}/cancel`), 'أُلغيت الرسالة')();
                }}
              >
                إلغاء
              </ActionButton>
            )}
          </div>
        );
      },
    },
  ];
  return (
    <DataTable<Msg>
      path="/notifications"
      rowKey={(n) => n.id}
      columns={columns}
      refreshKey={refresh}
      search="ابحث برقم الطلب أو الهاتف أو نص الرسالة"
      filters={[{ type: 'select', name: 'status', label: 'الحالة', options: optionsOfL(NOTIFY_STATUS), all: 'كل الحالات' }]}
      defaultSort={{ sort: 'created', dir: 'desc' }}
      pageSize={10}
      emptyTitle="لا توجد رسائل"
      emptyHint="تظهر هنا رسائل واتساب المجهّزة للعملاء. الرسائل المجهّزة بانتظار موظف يفتحها في واتساب ويؤكد إرسالها."
    />
  );
}

export function NotificationsTab() {
  const s = useSession();
  const u = useUrlParams();
  const canEdit = s.can('settings.manage');
  const canSend = s.can('notifications.send');
  const status = useApi<Status>('/notifications/status');
  const templates = useApi<Template[]>('/notification-templates');
  const waiting = useApi<{ total: number }>('/notifications', { status: 'prepared', pageSize: 1 }, { refreshMs: 60_000 });
  const sub: 'queue' | 'templates' = u.get('sub') === 'templates' ? 'templates' : 'queue';
  return (
    <div className="stack">
      {status.loading && !status.data ? <Loading /> : status.error && !status.data ? <ErrorState error={status.error} onRetry={status.reload} /> : status.data ? <ProviderStatus status={status.data} canManage={canEdit} /> : null}
      <Tabs
        tabs={[
          { key: 'queue' as const, label: 'سجل الرسائل وطابور الإرسال اليدوي', count: waiting.data?.total || null },
          { key: 'templates' as const, label: 'قوالب الرسائل', count: templates.data?.length ?? null },
        ]}
        value={sub}
        onChange={(k) => u.set({ sub: k === 'queue' ? '' : k, page: '', q: '', status: '', sort: '', dir: '' })}
        label="الإشعارات"
      />
      {sub === 'queue' ? (
        <MessageLog canSend={canSend} configured={!!status.data?.configured} />
      ) : (
        <div className="stack">
          <div className="small muted">تُملأ المتغيّرات (بين أقواس) تلقائياً من بيانات الطلب عند التجهيز. التعديل يسري على الرسائل الجديدة فقط ولا يغيّر رسائل سبق تجهيزها.</div>
          {templates.loading && !templates.data ? <Loading /> : templates.error && !templates.data ? <ErrorState error={templates.error} onRetry={templates.reload} /> : (templates.data ?? []).map((t) => <TemplateCard key={t.key} t={t} canEdit={canEdit} onSaved={templates.reload} />)}
        </div>
      )}
    </div>
  );
}

// ═════════════════════════════════════ expense categories ═════════════════════════════════════
interface Cat {
  id: string;
  key: string;
  name_ar: string;
  suggested_owner: 'order' | 'shipment' | 'general';
  is_active: boolean;
  deduct_from_commission: boolean;
  sort: number;
}

export function ExpenseCategoriesTab() {
  const { data, error, loading, reload } = useApi<Cat[]>('/expense-categories', { includeInactive: 1 });
  const [edit, setEdit] = useState<Cat | 'new' | null>(null);
  const { run } = useMutation();
  const { confirm } = useConfirm();

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  const rows = data ?? [];

  const toggle = async (c: Cat) => {
    if (c.is_active && !(await confirm({ title: `تعطيل «${c.name_ar}»`, message: 'لن تظهر الفئة عند تسجيل مصروف جديد، وتبقى المصاريف السابقة كما هي.', confirmLabel: 'تعطيل' }))) return;
    await run(() => api.post('/expense-categories', { id: c.id, name: c.name_ar, suggestedOwner: c.suggested_owner, isActive: !c.is_active }), { ok: c.is_active ? 'عُطّلت الفئة' : 'فُعّلت الفئة', after: reload });
  };

  const cols: LCol<Cat>[] = [
    { key: 'name', header: 'الفئة', primary: true, sort: (c) => c.name_ar, cell: (c) => <b>{c.name_ar}</b> },
    { key: 'owner', header: 'المالك المقترح للمصروف', sort: (c) => c.suggested_owner, cell: (c) => OWNER_TYPE[c.suggested_owner] ?? c.suggested_owner },
    { key: 'commission', header: 'تُخصم من عمولة طلبات الصين', cell: (c) => (c.deduct_from_commission ? <Badge tone="blue">تُخصم</Badge> : <span className="faint">لا</span>) },
    { key: 'key', header: 'المفتاح', hideOnMobile: true, cell: (c) => <span className="ltr faint small">{c.key}</span> },
    { key: 'active', header: 'الحالة', cell: (c) => <Badge tone={c.is_active ? 'green' : 'gray'}>{c.is_active ? 'مفعّلة' : 'معطّلة'}</Badge>, nowrap: true },
    {
      key: 'actions',
      header: '',
      label: 'إجراءات',
      align: 'end',
      cell: (c) => (
        <div className="row-nowrap" onClick={(e) => e.stopPropagation()}>
          <button type="button" className="btn btn-sm" onClick={() => setEdit(c)}>
            تعديل
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => toggle(c)}>
            {c.is_active ? 'تعطيل' : 'تفعيل'}
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        «المالك المقترح» يحدد أين يُسجَّل المصروف افتراضياً: على طلب بعينه، أو على شحنة، أو كمصروف عام. المصروف الواحد له مالك واحد فقط، وهذا ما يمنع احتسابه مرتين.
      </Alert>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn-primary" onClick={() => setEdit('new')}>
          <Icon name="plus" size={16} /> فئة جديدة
        </button>
      </div>
      <LocalTable rows={rows} columns={cols} rowKey={(c) => c.id} emptyTitle="لا توجد فئات" />
      <FormModal<{ name: string; suggestedOwner: string; deduct: string }>
        open={edit !== null}
        title={edit === 'new' ? 'فئة مصاريف جديدة' : 'تعديل فئة المصاريف'}
        initial={{ name: edit && edit !== 'new' ? edit.name_ar : '', suggestedOwner: edit && edit !== 'new' ? edit.suggested_owner : 'general', deduct: edit && edit !== 'new' && edit.deduct_from_commission ? 'yes' : 'no' }}
        fields={[
          { name: 'name', label: 'اسم الفئة', required: true, span: 2, maxLength: 120 },
          { name: 'suggestedOwner', label: 'المالك المقترح', type: 'select', required: true, span: 2, options: optionsOf(OWNER_TYPE) },
          { name: 'deduct', label: 'تُخصم من ربح المندوب في طلبات مستودع الصين؟', type: 'select', required: true, span: 2, options: [{ value: 'yes', label: 'نعم، تُخصم قبل حساب العمولة' }, { value: 'no', label: 'لا' }] },
        ]}
        onClose={() => setEdit(null)}
        onSubmit={async (v) => {
          await api.post('/expense-categories', { ...(edit && edit !== 'new' ? { id: edit.id } : {}), name: v.name, suggestedOwner: v.suggestedOwner, deductFromCommission: v.deduct === 'yes' });
          reload();
        }}
      />
    </div>
  );
}

// ═════════════════════════════════════ system status (backups, worker, warnings) ═════════════════════════════════════
interface SystemStatusT {
  version: string;
  database: 'pg' | 'pglite';
  time: string;
  taskRulesLastRunAt: string | null;
  queue: { waiting: number; oldestAt: string | null };
  whatsapp: { mode: 'manual_links' | 'cloud_api'; providerConfigured: boolean };
  backup: {
    configured: boolean;
    intervalHours: number;
    retentionDays: number;
    restoreTestAvailable: boolean;
    offsite: boolean;
    last: { at: string; ok: boolean; file?: string; bytes?: number; verified?: boolean | null; offsite?: boolean | null; error?: string } | null;
  };
  security: { trustProxy: boolean; production: boolean; cronHook: boolean };
  storage: { mode: 'disk' | 'object'; bucket: string | null; host: string | null; ok: boolean; error: string | null };
  warnings: string[];
}

export function SystemTab() {
  const st = useApi<SystemStatusT>('/system/status', undefined, { refreshMs: 60_000 });
  if (st.loading && !st.data) return <Loading />;
  if (st.error && !st.data) return <ErrorState error={st.error} onRetry={st.reload} />;
  const d = st.data;
  if (!d) return null;
  const b = d.backup;
  const last = b.last;
  const backupBadge = !b.configured ? <Badge tone="red">غير مفعّل</Badge> : !last ? <Badge tone="amber">لم تُنفَّذ بعد</Badge> : !last.ok ? <Badge tone="red">فشلت</Badge> : last.verified ? <Badge tone="green">ناجحة ومُختبَرة بالاسترجاع</Badge> : <Badge tone="amber">ناجحة — لم تُختبر بالاسترجاع</Badge>;
  return (
    <div className="stack">
      {d.warnings.length ? (
        <Alert tone="warn">
          <b>تنبيهات تحتاج إلى معالجة</b>
          <ul style={{ margin: '.3rem 0 0', paddingInlineStart: '1.2rem' }}>
            {d.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Alert>
      ) : (
        <Alert tone="ok">لا توجد تنبيهات: النسخ الاحتياطي والطابور وإعدادات الأمان ضمن المتوقع.</Alert>
      )}
      <div className="grid grid-2">
        <Card title="النسخ الاحتياطي المشفّر" actions={backupBadge}>
          <KV
            rows={[
              ['آخر محاولة', last ? fmtDateTime(last.at) : '—'],
              ['الملف', last?.file ? <span className="ltr">{last.file}</span> : '—'],
              ['الحجم', last?.bytes ? `${fmtNum(last.bytes / 1024 / 1024, 2)} MB` : '—'],
              ['اختبار الاسترجاع', last?.verified === true ? 'نجح' : last?.verified === false ? 'فشل' : b.restoreTestAvailable ? 'يُجرى مع كل نسخة' : 'غير مُهيّأ (BACKUP_VERIFY_URL)'],
              ['نسخة خارج الخادم', last?.offsite === true ? 'محفوظة' : last?.offsite === false ? 'لم تُحفظ' : b.offsite ? 'تُرفع مع كل نسخة' : 'غير مُهيّأة'],
              ['الدورية', b.configured ? `كل ${fmtNum(b.intervalHours)} ساعة — الاحتفاظ ${fmtNum(b.retentionDays)} يوماً` : '—'],
              last?.error ? ['الخطأ', <span key="e" className="neg">{last.error}</span>] : ['', undefined],
            ]}
          />
          <p className="small muted" style={{ marginTop: '.6rem' }}>
            النسخ يعمل من عامل الخلفية (worker) أو بالأمر <span className="ltr">npm run db:backup</span>. مفتاح التشفير يُحفظ خارج الخادم؛ بدونه لا يمكن فتح أي نسخة.
          </p>
        </Card>
        <Card title="التشغيل والخدمات">
          <KV
            rows={[
              ['إصدار النظام', <span key="v" className="ltr">{d.version}</span>],
              ['قاعدة البيانات', d.database === 'pg' ? 'PostgreSQL' : 'PGlite المدمجة (للتطوير والتجربة فقط)'],
              ['آخر تقييم لقواعد المهام', d.taskRulesLastRunAt ? fmtDateTime(d.taskRulesLastRunAt) : 'لم يُجرَ بعد'],
              ['طابور رسائل الإرسال التلقائي', d.queue.waiting ? `${fmtNum(d.queue.waiting)} رسالة (الأقدم ${fmtDateTime(d.queue.oldestAt)})` : 'فارغ'],
              [
                'تخزين الملفات والصور',
                d.storage.mode === 'object'
                  ? d.storage.ok
                    ? <span key="s">سحابي دائم <Badge tone="green" plain>يعمل</Badge> <span className="ltr small muted">{d.storage.bucket}</span></span>
                    : <span key="s">سحابي <Badge tone="red" plain>لا يعمل</Badge></span>
                  : 'قرص الخادم',
              ],
              ['واتساب', d.whatsapp.mode === 'cloud_api' ? 'واجهة WhatsApp Cloud API مهيّأة' : 'روابط يدوية (wa.me) — الإرسال التلقائي غير مهيّأ'],
              ['عنوان IP في السجلات', d.security.trustProxy ? 'يُسجَّل (TRUST_PROXY)' : 'لا يُسجَّل (TRUST_PROXY غير مفعّل)'],
              ['خطاف المجدوِل الخارجي', d.security.cronHook ? 'مفعّل (CRON_SECRET)' : 'غير مفعّل'],
            ]}
          />
        </Card>
      </div>
    </div>
  );
}
