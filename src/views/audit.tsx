'use client';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { fmtDateTime, timeAgo } from '@/ui/format';
import { useApi, useUrlParams } from '@/ui/hooks';
import { Alert, Badge, CopyButton, Empty, ErrorState, KV, Loading, PageHead, Tabs } from '@/ui/kit';
import { AUDIT_ACTION, AUDIT_ACTION_GROUPS, AUDIT_ENTITY, LOGIN_REASON } from '@/ui/labels';
import { LocalTable, type LCol } from '@/ui/local-table';
import { Modal } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';

interface AuditRow {
  id: number;
  at: string;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  reason: string | null;
  ip: string | null;
  request_id: string | null;
  has_changes: boolean;
}
interface AuditFull extends Omit<AuditRow, 'has_changes'> {
  /** an object (row-level entries), or a single JSON value (e.g. a setting's value) */
  before: unknown;
  after: unknown;
}
interface LoginRow {
  id: number;
  at: string;
  user_id: string | null;
  username: string | null;
  full_name: string | null;
  success: boolean;
  reason: string | null;
  ip: string | null;
  user_agent: string | null;
}

const entityLabel = (t: string) => AUDIT_ENTITY[t] ?? t;
const actionLabel = (a: string) => AUDIT_ACTION[a] ?? a;
const actorLabel = (n: string | null) => (!n || n === 'system' ? 'النظام' : n);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** uuids are shortened in the list (the full id is in the tooltip and in the detail); readable keys such as a setting key stay whole */
const shortId = (id: string) => (UUID.test(id) ? `${id.slice(0, 8)}…` : id);
const noIp = (ip: string | null) => !ip || ip === 'unknown';
/** screens that exist for a record, so the trail can open the record itself */
const ENTITY_HREF: Record<string, (id: string) => string> = {
  orders: (id) => `/app/orders/${id}`,
  shipments: (id) => `/app/shipments/${id}`,
};

/** "Chrome · Linux" from a user-agent string (the full string stays in the tooltip) */
function deviceOf(ua: string | null): string {
  if (!ua) return '—';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'متصفح آخر';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
}

const OPTION_ENTITIES = Object.keys(AUDIT_ENTITY)
  .map((value) => ({ value, label: AUDIT_ENTITY[value] }))
  .sort((a, b) => a.label.localeCompare(b.label, 'ar'));

// ═════════════════════════════════════ operations ═════════════════════════════════════
const OPS_FILTERS: FilterDef[] = [
  { type: 'select', name: 'action', label: 'نوع العملية', options: AUDIT_ACTION_GROUPS, all: 'كل العمليات' },
  { type: 'select', name: 'entityType', label: 'الكيان', options: OPTION_ENTITIES, all: 'كل الكيانات' },
  { type: 'text', name: 'entityId', label: 'معرّف السجل', placeholder: 'المعرّف الكامل لسجل' },
  { type: 'date', name: 'from', label: 'من تاريخ' },
  { type: 'date', name: 'to', label: 'إلى تاريخ' },
];

function OperationsLog() {
  const [open, setOpen] = useState<number | null>(null);
  const columns: Col<AuditRow>[] = [
    { key: 'at', header: 'الوقت', sort: 'at', nowrap: true, cell: (r) => <span className="num" title={timeAgo(r.at)}>{fmtDateTime(r.at)}</span> },
    { key: 'actor', header: 'المنفّذ', sort: 'actor', nowrap: true, cell: (r) => actorLabel(r.actor_name) },
    {
      key: 'action',
      header: 'العملية',
      sort: 'action',
      primary: true,
      cell: (r) => (
        <div>
          <b>{actionLabel(r.action)}</b>
          <div className="tiny faint ltr">{r.action}</div>
        </div>
      ),
    },
    {
      key: 'entity',
      header: 'الكيان',
      cell: (r) => {
        const href = r.entity_id ? ENTITY_HREF[r.entity_type]?.(r.entity_id) : undefined;
        const idEl = r.entity_id ? <span className="ltr tiny faint" title={r.entity_id}>{shortId(r.entity_id)}</span> : null;
        return (
          <div>
            {href ? (
              <Link href={href} onClick={(e) => e.stopPropagation()}>
                {entityLabel(r.entity_type)}
              </Link>
            ) : (
              entityLabel(r.entity_type)
            )}
            {idEl && <div>{idEl}</div>}
          </div>
        );
      },
    },
    { key: 'reason', header: 'السبب', cell: (r) => (r.reason ? <span className="clamp-2" title={r.reason}>{r.reason}</span> : <span className="faint">—</span>) },
    { key: 'ip', header: 'العنوان', hideOnMobile: true, nowrap: true, cell: (r) => (noIp(r.ip) ? <span className="faint">—</span> : <span className="ltr">{r.ip}</span>) },
    {
      key: 'details',
      header: '',
      label: 'التفاصيل',
      align: 'end',
      cell: (r) => (
        <button type="button" className="btn btn-sm" onClick={(e) => { e.stopPropagation(); setOpen(r.id); }}>
          {r.has_changes ? 'قبل / بعد' : 'تفاصيل'}
        </button>
      ),
    },
  ];
  return (
    <>
      <DataTable<AuditRow>
        path="/audit"
        rowKey={(r) => String(r.id)}
        columns={columns}
        filters={OPS_FILTERS}
        search="ابحث باسم المنفّذ أو العملية أو السبب أو معرّف السجل"
        defaultSort={{ sort: 'at', dir: 'desc' }}
        pageSize={25}
        onRowClick={(r) => setOpen(r.id)}
        emptyTitle="لا توجد عمليات مطابقة"
        emptyHint="جرّب توسيع الفترة أو إزالة بعض المرشّحات."
      />
      {open !== null && <AuditDetail id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

// ───────────── one entry: who / what / when / why + every changed field before → after ─────────────
const NOISE = new Set(['updated_at', 'version']);

function Val({ v }: { v: unknown }) {
  if (v === undefined) return <span className="faint">—</span>;
  if (v === null) return <span className="faint">فارغ</span>;
  return <code className="audit-val">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</code>;
}

const isRec = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);

function ChangesTable({ before, after }: { before: unknown; after: unknown }) {
  // most entries carry objects (one field per column); some carry a single value (a setting's value, a list)
  const single = !(before == null || isRec(before)) || !(after == null || isRec(after));
  const rows = useMemo(() => {
    if (single) return [{ k: 'القيمة', b: before ?? undefined, a: after ?? undefined, hasB: before != null, hasA: after != null, plain: true }];
    const bo = isRec(before) ? before : null;
    const ao = isRec(after) ? after : null;
    const keys = [...new Set([...Object.keys(ao ?? {}), ...Object.keys(bo ?? {})])];
    keys.sort((a, b) => Number(NOISE.has(a)) - Number(NOISE.has(b)));
    return keys.map((k) => ({ k, b: bo?.[k], a: ao?.[k], hasB: !!bo && k in bo, hasA: !!ao && k in ao, plain: false }));
  }, [before, after, single]);
  const hasBefore = before != null;
  const hasAfter = after != null;
  const cols: LCol<(typeof rows)[number]>[] = [
    { key: 'k', header: 'الحقل', primary: true, sort: (r) => r.k, cell: (r) => (r.plain ? <b>{r.k}</b> : <span className="ltr small">{r.k}</span>) },
    { key: 'b', header: hasBefore && hasAfter ? 'قبل' : 'القيمة السابقة', cell: (r) => (r.hasB ? <span className={r.hasA ? 'audit-old' : undefined}><Val v={r.b} /></span> : <span className="faint">—</span>) },
    { key: 'a', header: hasBefore && hasAfter ? 'بعد' : 'القيمة الجديدة', cell: (r) => (r.hasA ? <span className={r.hasB ? 'audit-new' : undefined}><Val v={r.a} /></span> : <span className="faint">—</span>) },
  ];
  return <LocalTable columns={cols} rows={rows} rowKey={(r) => r.k} emptyTitle="لا توجد حقول" />;
}

function AuditDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, error, loading, reload } = useApi<AuditFull>(`/audit/${id}`);
  return (
    <Modal open onClose={onClose} title="تفاصيل العملية" size="wide">
      {loading && !data ? (
        <Loading />
      ) : error && !data ? (
        <ErrorState error={error} onRetry={reload} />
      ) : data ? (
        <div className="stack">
          <KV
            cols={2}
            rows={[
              ['الوقت', <span key="t" className="num">{fmtDateTime(data.at)} <span className="faint small">({timeAgo(data.at)})</span></span>],
              ['المنفّذ', actorLabel(data.actor_name)],
              ['العملية', <span key="a"><b>{actionLabel(data.action)}</b> <span className="ltr faint small">{data.action}</span></span>],
              ['الكيان', <span key="e">{entityLabel(data.entity_type)} {data.entity_id && <span className="ltr small">{data.entity_id}</span>}</span>],
              ['السبب', data.reason ?? <span className="faint">لم يُسجَّل سبب</span>],
              ['عنوان الشبكة', noIp(data.ip) ? <span className="faint">غير معروف</span> : <span className="ltr">{data.ip}</span>],
              ['معرّف الطلب التقني', data.request_id ? <span key="r" className="row" style={{ gap: '.4rem' }}><span className="ltr tiny">{data.request_id}</span><CopyButton text={data.request_id} /></span> : <span className="faint">—</span>],
            ]}
          />
          <div className="row wrap" style={{ gap: '.5rem' }}>
            {data.entity_id && (
              <Link className="btn btn-sm" href={`/app/audit?entityType=${encodeURIComponent(data.entity_type)}&entityId=${encodeURIComponent(data.entity_id)}`} onClick={onClose}>
                كل عمليات هذا السجل
              </Link>
            )}
            {data.entity_id && ENTITY_HREF[data.entity_type] && (
              <Link className="btn btn-sm btn-ghost" href={ENTITY_HREF[data.entity_type](data.entity_id)}>
                فتح السجل نفسه
              </Link>
            )}
          </div>
          <h3 className="h3" style={{ margin: '.25rem 0 0' }}>التغييرات المسجَّلة</h3>
          {data.before != null || data.after != null ? (
            <>
              {data.action === 'delete' && <Alert tone="warn" icon="alert">سجلٌ حُذف — هذه آخر قيمه قبل الحذف.</Alert>}
              <ChangesTable before={data.before} after={data.after} />
            </>
          ) : (
            <Empty title="لا قيم مسجَّلة لهذه العملية" hint="الحدث نفسه (من، متى، لماذا) هو المسجَّل." />
          )}
          <p className="tiny faint" style={{ margin: 0 }}>تُحذف من هذا السجل دائماً أسرار الحسابات (كلمات المرور ورموز التحقق). السجل للقراءة فقط ولا يمكن تعديله أو حذفه حتى من قاعدة البيانات.</p>
        </div>
      ) : null}
    </Modal>
  );
}

// ═════════════════════════════════════ sign-ins ═════════════════════════════════════
const LOGIN_FILTERS: FilterDef[] = [
  { type: 'select', name: 'success', label: 'النتيجة', options: [{ value: 'true', label: 'ناجح' }, { value: 'false', label: 'فاشل' }], all: 'الكل' },
  { type: 'date', name: 'from', label: 'من تاريخ' },
  { type: 'date', name: 'to', label: 'إلى تاريخ' },
];

function LoginLog() {
  const columns: Col<LoginRow>[] = [
    { key: 'at', header: 'الوقت', primary: true, nowrap: true, cell: (e) => <span className="num">{fmtDateTime(e.at)}</span> },
    {
      key: 'user',
      header: 'المستخدم',
      cell: (e) => (
        <div>
          {e.full_name ? <b>{e.full_name}</b> : <span className="faint">حساب غير معروف</span>}
          <div className="tiny faint ltr">{e.username ?? '—'}</div>
        </div>
      ),
    },
    { key: 'ok', header: 'النتيجة', nowrap: true, cell: (e) => (e.success ? <Badge tone="green">نجح</Badge> : <Badge tone="red">فشل</Badge>) },
    { key: 'reason', header: 'السبب', cell: (e) => (e.reason ? LOGIN_REASON[e.reason] ?? e.reason : <span className="faint">—</span>) },
    { key: 'ip', header: 'العنوان', hideOnMobile: true, nowrap: true, cell: (e) => (noIp(e.ip) ? <span className="faint">—</span> : <span className="ltr">{e.ip}</span>) },
    { key: 'device', header: 'الجهاز', hideOnMobile: true, nowrap: true, cell: (e) => <span title={e.user_agent ?? undefined}>{deviceOf(e.user_agent)}</span> },
  ];
  return (
    <DataTable<LoginRow>
      path="/audit/logins"
      rowKey={(e) => String(e.id)}
      columns={columns}
      filters={LOGIN_FILTERS}
      search="ابحث باسم المستخدم أو الحساب أو العنوان"
      pageSize={25}
      emptyTitle="لا توجد محاولات دخول مطابقة"
    />
  );
}

// ═════════════════════════════════════ screen ═════════════════════════════════════
export function AuditView() {
  const s = useSession();
  const u = useUrlParams();
  const tab = u.get('tab') === 'logins' ? 'logins' : 'ops';
  if (!s.can('audit.view'))
    return (
      <div className="stack">
        <PageHead title="سجل العمليات" />
        <Empty title="لا تملك صلاحية سجل العمليات" hint="هذه الشاشة للإدارة ومن تمنحه الإدارة صلاحية «عرض سجل العمليات»." />
      </div>
    );
  return (
    <div className="stack">
      <PageHead title="سجل العمليات" sub="من فعل ماذا ومتى ولماذا — سجل للقراءة فقط: لا يمكن تعديل أي قيد فيه أو حذفه، وتمنع قاعدة البيانات نفسها ذلك." />
      <Tabs
        tabs={[
          { key: 'ops' as const, label: 'العمليات' },
          { key: 'logins' as const, label: 'سجل الدخول' },
        ]}
        value={tab}
        onChange={(k) => u.set({ tab: k === 'ops' ? '' : k, page: '', q: '', action: '', entityType: '', entityId: '', success: '', from: '', to: '', sort: '', dir: '' })}
        label="أقسام سجل العمليات"
      />
      {tab === 'ops' ? <OperationsLog /> : <LoginLog />}
    </div>
  );
}
