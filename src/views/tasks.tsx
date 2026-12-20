'use client';
import Link from 'next/link';
import { useState } from 'react';
import { api, newKey } from '@/ui/api';
import { EntityPicker, type Picked } from '@/ui/entity-picker';
import { FormModal, Field, useMutation, type FieldDef } from '@/ui/forms';
import { dayToInstant, fmtDate, fmtDateTime, fmtNum, timeAgo, todayStr } from '@/ui/format';
import { useApi, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Empty, ErrorState, KV, KpiCard, Loading, MenuButton, PageHead, StatusBadge, Tabs, type MenuItem } from '@/ui/kit';
import { PRIORITY, ROLE_LABEL, TASK_STATUS, optionsOf, optionsOfL } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useUserOptions } from '@/ui/refs';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';
import { useToast } from '@/ui/toast';

type Scope = 'mine' | 'all';
type StatusTab = 'active' | 'done' | 'dismissed' | 'all';

export interface TaskRow {
  id: string;
  title: string;
  description: string | null;
  kind: 'auto' | 'manual';
  rule_key: string | null;
  status: 'open' | 'in_progress' | 'done' | 'dismissed';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  due_at: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_role: string | null;
  order_id: string | null;
  order_ref: string | null;
  shipment_id: string | null;
  shipment_ref: string | null;
  package_id: string | null;
  package_code: string | null;
  delivery_id: string | null;
  delivery_ref: string | null;
  customer_id: string | null;
  purchase_id: string | null;
  purchase_ref: string | null;
  snoozed_until: string | null;
  completed_at: string | null;
  auto_closed: boolean;
  resolution_note: string | null;
  created_at: string;
  overdue: boolean;
}
interface TaskEvent { at: string; action: string; note: string | null; data: Record<string, any> | null; actor_name: string | null }
interface RuleRow { key: string; name_ar: string; description: string | null; enabled: boolean }
interface RunStats { created: number; closed: number; byRule: Record<string, { candidates: number; created: number; closed: number }> }

const EVENT_LABEL: Record<string, string> = {
  created: 'أُنشئت',
  in_progress: 'بدأ العمل عليها',
  done: 'أُنجزت',
  dismissed: 'أُهملت',
  open: 'أُعيد فتحها',
  snoozed: 'أُجِّلت',
  assigned: 'أُسندت',
  auto_closed: 'أُغلقت تلقائياً لزوال السبب',
};

const STATUS_TABS: { key: StatusTab; label: string }[] = [
  { key: 'active', label: 'النشطة' },
  { key: 'done', label: 'المنجزة' },
  { key: 'dismissed', label: 'المهملة' },
  { key: 'all', label: 'الكل' },
];

/** Where a task's linked record lives. Lists that cannot open a record by id are searched by its reference instead. */
function links(t: TaskRow): { key: string; label: string; href: string }[] {
  const out: { key: string; label: string; href: string }[] = [];
  if (t.order_id) out.push({ key: 'order', label: t.order_ref ?? 'الطلب', href: `/app/orders/${t.order_id}` });
  if (t.shipment_id) out.push({ key: 'shipment', label: t.shipment_ref ?? 'الشحنة', href: `/app/shipments/${t.shipment_id}` });
  if (t.delivery_id) out.push({ key: 'delivery', label: t.delivery_ref ?? 'التوصيلة', href: `/app/deliveries?open=${t.delivery_id}` });
  if (t.package_id && t.package_code) out.push({ key: 'package', label: t.package_code, href: `/app/packages?tab=cartons&q=${encodeURIComponent(t.package_code)}` });
  if (t.purchase_id && t.purchase_ref) out.push({ key: 'purchase', label: t.purchase_ref, href: `/app/purchases?tab=purchases&q=${encodeURIComponent(t.purchase_ref)}` });
  if (t.customer_id && !t.order_id) out.push({ key: 'customer', label: 'العميل', href: `/app/customers/${t.customer_id}` });
  return out;
}

function Links({ t, stop }: { t: TaskRow; stop?: boolean }) {
  const ls = links(t);
  if (!ls.length) return null;
  return (
    <span className="row-nowrap" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
      {ls.map((l) => (
        <Link key={l.key} href={l.href} className="ref" onClick={stop ? (e) => e.stopPropagation() : undefined}>
          {l.label}
        </Link>
      ))}
    </span>
  );
}

function Assignee({ t }: { t: TaskRow }) {
  if (t.assignee_name) return <>{t.assignee_name}</>;
  if (t.assignee_role) return <span><span className="muted">{ROLE_LABEL[t.assignee_role] ?? t.assignee_role}</span><span className="faint tiny" style={{ display: 'block' }}>أي موظف بهذا الدور</span></span>;
  return <span className="faint">غير مُسندة</span>;
}

function Due({ t }: { t: TaskRow }) {
  if (!t.due_at) return <span className="faint">—</span>;
  const active = t.status === 'open' || t.status === 'in_progress';
  return (
    <span>
      {fmtDate(t.due_at)}
      {t.overdue && active && <> <Badge tone="red">متأخرة</Badge></>}
      {t.snoozed_until && new Date(t.snoozed_until) > new Date() && <> <Badge tone="gray">مؤجَّلة</Badge></>}
    </span>
  );
}

// ───────────────────────── view ─────────────────────────
export function TasksView() {
  const s = useSession();
  const u = useUrlParams();
  const canManage = s.can('tasks.manage');
  const canAll = canManage || s.can('tasks.view_all');
  const scope: Scope = canAll && u.get('scope') !== 'mine' ? 'all' : 'mine';
  const st = (STATUS_TABS.some((t) => t.key === u.get('st')) ? u.get('st') : 'active') as StatusTab;

  const counts = useApi<{ open: number; overdue: number }>('/tasks/counts', undefined, { refreshMs: 60_000 });
  const rules = useApi<RuleRow[]>(canManage || s.can('settings.manage') ? '/tasks/rules' : null);
  const [refresh, setRefresh] = useState(0);
  const reloadAll = () => {
    setRefresh((n) => n + 1);
    counts.reload();
  };

  const mine = useApi<{ total: number }>(canManage ? '/tasks' : null, { scope: 'mine', status: 'active', pageSize: 1 }, { refreshMs: 60_000 });
  const create = useDisclosure();
  const details = useDisclosure<string>();
  const [openTask, setOpenTask] = useState<TaskRow | null>(null);
  const toast = useToast();

  const filters: FilterDef[] = [
    { type: 'select', name: 'priority', label: 'الأولوية', options: optionsOfL(PRIORITY), all: 'كل الأولويات' },
    ...(rules.data?.length ? ([{ type: 'select', name: 'ruleKey', label: 'مصدر المهمة', options: rules.data.map((r) => ({ value: r.key, label: r.name_ar })), all: 'كل المصادر' }] as FilterDef[]) : []),
    { type: 'check', name: 'overdue', label: 'المتأخرة فقط' },
    ...(st === 'active' || st === 'all' ? ([{ type: 'check', name: 'includeSnoozed', label: 'إظهار المؤجَّلة' }] as FilterDef[]) : []),
  ];

  const runRules = async () => {
    const r = await api.post<RunStats>('/tasks/run-rules');
    toast.ok(r.created || r.closed ? `أُنشئت ${fmtNum(r.created)} مهمة وأُغلقت ${fmtNum(r.closed)} لزوال سببها` : 'لا تغييرات: كل المهام محدَّثة');
    reloadAll();
    mine.reload();
  };

  return (
    <>
      <PageHead
        title="المهام"
        sub="ما يحتاج تدخّلك: مهام تولّدها قواعد النظام تلقائياً وتُغلق بنفسها عند زوال السبب، ومهام يدوية يسندها المدير."
        actions={
          canManage ? (
            <div className="row">
              <ActionButton icon="refresh" onClick={runRules} title="يعيد تقييم كل القواعد المفعّلة الآن">تشغيل القواعد الآن</ActionButton>
              <button type="button" className="btn btn-primary" onClick={() => create.open()}>
                <Icon name="plus" size={18} /> مهمة جديدة
              </button>
            </div>
          ) : null
        }
      />

      <div className={`grid ${canManage ? 'grid-3' : 'grid-2'}`} style={{ marginBottom: '1rem' }}>
        <KpiCard label={canAll ? 'مهام نشطة (الكل)' : 'مهامي النشطة'} value={counts.data ? fmtNum(counts.data.open) : '…'} icon="tasks" />
        <KpiCard label="متأخرة" value={counts.data ? fmtNum(counts.data.overdue) : '…'} icon="clock" tone={counts.data && counts.data.overdue > 0 ? 'bad' : undefined} href="/app/tasks?overdue=1" />
        {canManage && <KpiCard label="مسندة إليّ" value={mine.data ? fmtNum(mine.data.total) : '…'} icon="user" href="/app/tasks?scope=mine" />}
      </div>

      {canAll && (
        <Tabs<Scope>
          label="نطاق المهام"
          value={scope}
          onChange={(k) => u.set({ scope: k === 'all' ? '' : k, page: '' })}
          tabs={[
            { key: 'all', label: 'كل المهام' },
            { key: 'mine', label: 'مهامي' },
          ]}
        />
      )}
      <div style={{ marginTop: canAll ? '.75rem' : 0 }}>
        <Tabs<StatusTab>
          label="حالة المهام"
          value={st}
          onChange={(k) => u.set({ st: k === 'active' ? '' : k, page: '' })}
          tabs={STATUS_TABS.map((t) => ({ key: t.key, label: t.label, count: t.key === 'active' ? (counts.data?.open ?? null) : null }))}
        />
      </div>

      <div style={{ marginTop: '1rem' }}>
        <DataTable<TaskRow>
          path="/tasks"
          rowKey={(r) => r.id}
          search={false}
          refreshKey={refresh}
          fixedQuery={{ scope, status: st === 'all' ? undefined : st }}
          filters={filters}
          defaultSort={{ sort: 'due', dir: 'asc' }}
          emptyTitle={st === 'active' ? 'لا توجد مهام نشطة' : 'لا توجد مهام في هذا العرض'}
          emptyHint={st === 'active' ? 'تظهر هنا المهام التي تحتاج تدخّلك. أُغلقت كل الأسباب الحالية.' : undefined}
          onRowClick={(r) => {
            setOpenTask(r);
            details.open(r.id);
          }}
          columns={taskColumns({ canManage, onChanged: reloadAll, onDetails: (r) => { setOpenTask(r); details.open(r.id); } })}
        />
      </div>

      <NewTaskDialog open={create.isOpen} onClose={create.close} onCreated={reloadAll} />
      {details.value && openTask && (
        <TaskDetails
          task={openTask}
          canManage={canManage}
          onClose={() => {
            details.close();
            setOpenTask(null);
          }}
          onChanged={() => {
            reloadAll();
            details.close();
            setOpenTask(null);
          }}
        />
      )}
    </>
  );
}

// ───────────────────────── columns & actions ─────────────────────────
function taskColumns({ canManage, onChanged, onDetails }: { canManage: boolean; onChanged: () => void; onDetails: (r: TaskRow) => void }): Col<TaskRow>[] {
  return [
    {
      key: 'title',
      header: 'المهمة',
      primary: true,
      cell: (t) => (
        <div>
          <div className="row-nowrap" style={{ gap: '.4rem', alignItems: 'flex-start' }}>
            <span title={t.kind === 'auto' ? 'مهمة تلقائية من قاعدة' : 'مهمة يدوية'} aria-label={t.kind === 'auto' ? 'تلقائية' : 'يدوية'} className="faint" style={{ flex: '0 0 auto', marginTop: 2 }}>
              <Icon name={t.kind === 'auto' ? 'gear' : 'user'} size={14} />
            </span>
            <b>{t.title}</b>
          </div>
          {t.description && <div className="muted tiny" style={{ marginTop: 2 }}>{t.description}</div>}
          <div style={{ marginTop: 4 }}><Links t={t} stop /></div>
        </div>
      ),
    },
    { key: 'priority', header: 'الأولوية', sort: undefined, cell: (t) => <StatusBadge map={PRIORITY} value={t.priority} />, nowrap: true },
    { key: 'assignee', header: 'المسؤول', cell: (t) => <Assignee t={t} />, hideOnMobile: true },
    { key: 'due', header: 'الاستحقاق', sort: 'due', cell: (t) => <Due t={t} />, nowrap: true },
    { key: 'status', header: 'الحالة', cell: (t) => <StatusBadge map={TASK_STATUS} value={t.status} />, nowrap: true },
    {
      key: 'actions',
      header: '',
      align: 'end',
      label: 'إجراءات',
      cell: (t) => (
        <div onClick={(e) => e.stopPropagation()}>
          <TaskActions t={t} canManage={canManage} onChanged={onChanged} onDetails={() => onDetails(t)} />
        </div>
      ),
    },
  ];
}

/** The same actions are offered in the table row and in the details dialog. */
function TaskActions({ t, canManage, onChanged, onDetails, inDialog }: { t: TaskRow; canManage: boolean; onChanged: () => void; onDetails?: () => void; inDialog?: boolean }) {
  const { confirm, askReason } = useConfirm();
  const { run } = useMutation();
  const snooze = useDisclosure();
  const assign = useDisclosure();
  const active = t.status === 'open' || t.status === 'in_progress';

  const act = (path: string, body: Record<string, unknown> | undefined, ok: string) => run(() => api.post(`/tasks/${t.id}/${path}`, body), { ok, after: onChanged });

  const complete = () => act('complete', {}, 'سُجِّلت المهمة منجزة');
  const dismiss = async () => {
    const r = await askReason({ title: 'إهمال المهمة', message: 'لن تُنشأ المهمة من جديد لنفس السبب. اكتب لماذا لا تحتاج إلى إجراء.', confirmLabel: 'إهمال', danger: true, label: 'سبب الإهمال', min: 3 });
    if (r) await act('dismiss', { reason: r }, 'أُهملت المهمة');
  };
  const reopen = async () => {
    const ok = await confirm({ title: 'إعادة فتح المهمة', message: 'ستعود إلى قائمة المهام النشطة.', confirmLabel: 'إعادة فتح' });
    if (ok) await act('reopen', undefined, 'أُعيد فتح المهمة');
  };

  const items: MenuItem[] = [
    { label: 'التفاصيل والسجل', icon: 'history', onClick: onDetails, hidden: !onDetails },
    { label: 'تأجيل…', icon: 'clock', onClick: () => snooze.open(), hidden: !active },
    { label: 'إهمال…', icon: 'x', onClick: dismiss, hidden: !active, danger: true },
    { label: 'إسناد…', icon: 'users', onClick: () => assign.open(), hidden: !canManage },
    { label: 'إعادة فتح', icon: 'refresh', onClick: reopen, hidden: active },
  ];

  return (
    <>
      <div className="row-nowrap" style={{ justifyContent: inDialog ? 'flex-start' : 'flex-end', gap: '.4rem', flexWrap: inDialog ? 'wrap' : 'nowrap' }}>
        {t.status === 'open' && (
          <ActionButton small icon="play" onClick={() => act('start', undefined, 'بدأ العمل على المهمة')}>
            ابدأ
          </ActionButton>
        )}
        {active && (
          <ActionButton small className="btn btn-primary" icon="check" onClick={complete}>
            إنجاز
          </ActionButton>
        )}
        <MenuButton label="المزيد" small iconOnly items={items} align="start" />
      </div>
      <SnoozeDialog open={snooze.isOpen} onClose={snooze.close} task={t} onDone={onChanged} />
      {canManage && <AssignDialog open={assign.isOpen} onClose={assign.close} task={t} onDone={onChanged} />}
    </>
  );
}

// ───────────────────────── snooze ─────────────────────────
function SnoozeDialog({ open, onClose, task, onDone }: { open: boolean; onClose: () => void; task: TaskRow; onDone: () => void }) {
  const toast = useToast();
  const preset = (days: number) => todayStr(days);
  return (
    <FormModal<{ until: string; reason: string }>
      open={open}
      onClose={onClose}
      title="تأجيل المهمة"
      description={<>تختفي «{task.title}» من القائمة النشطة وتعود في التاريخ الذي تختاره. السبب إلزامي ويُسجَّل في سجل المهمة.</>}
      submitLabel="تأجيل"
      initial={{ until: preset(1), reason: '' }}
      fields={[
        { name: 'until', label: 'تعود المهمة في', type: 'date', required: true },
        { name: 'reason', label: 'سبب التأجيل', type: 'textarea', required: true, rows: 2, placeholder: 'مثال: بانتظار رد العميل' },
      ]}
      validate={(v) => (v.until <= todayStr() ? 'اختر تاريخاً بعد اليوم' : v.reason.trim().length < 3 ? 'اكتب سبب التأجيل (3 أحرف على الأقل)' : null)}
      onSubmit={async (v) => {
        await api.post(`/tasks/${task.id}/snooze`, { until: dayToInstant(v.until), reason: v.reason });
        toast.ok(`أُجِّلت المهمة حتى ${fmtDate(v.until)}`);
        onDone();
      }}
    >
      {(v, set) => (
        <div className="row" style={{ marginTop: '.75rem' }}>
          <span className="muted small">اختصارات:</span>
          {[
            ['غداً', 1],
            ['بعد 3 أيام', 3],
            ['بعد أسبوع', 7],
          ].map(([l, d]) => (
            <button key={String(d)} type="button" className={`btn btn-sm ${v.until === preset(d as number) ? 'btn-primary' : ''}`} onClick={() => set({ until: preset(d as number) })}>
              {l}
            </button>
          ))}
        </div>
      )}
    </FormModal>
  );
}

// ───────────────────────── assign ─────────────────────────
function AssignDialog({ open, onClose, task, onDone }: { open: boolean; onClose: () => void; task: TaskRow; onDone: () => void }) {
  const toast = useToast();
  const users = useUserOptions(undefined, open);
  return (
    <FormModal<{ assigneeId: string; role: string }>
      open={open}
      onClose={onClose}
      title="إسناد المهمة"
      description="اختر موظفاً بعينه، أو دوراً ليراها كل من يحمله. اترك الموظف فارغاً لإسنادها لدور فقط."
      submitLabel="إسناد"
      initial={{ assigneeId: task.assignee_id ?? '', role: task.assignee_role ?? '' }}
      fields={[
        { name: 'assigneeId', label: 'الموظف', type: 'select', options: users.options },
        { name: 'role', label: 'الدور المسؤول', type: 'select', options: optionsOf(ROLE_LABEL) },
      ]}
      validate={(v) => (!v.assigneeId && !v.role ? 'اختر موظفاً أو دوراً' : null)}
      onSubmit={async (v) => {
        await api.post(`/tasks/${task.id}/assign`, { assigneeId: v.assigneeId || null, role: v.role || null });
        toast.ok('أُسندت المهمة');
        onDone();
      }}
    />
  );
}

// ───────────────────────── new manual task ─────────────────────────
function NewTaskDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const users = useUserOptions(undefined, open);
  const [order, setOrder] = useState<Picked | null>(null);
  const toast = useToast();
  const fields: FieldDef[] = [
    { name: 'title', label: 'عنوان المهمة', required: true, maxLength: 200, span: 2, placeholder: 'مثال: الاتصال بالعميل لتأكيد العنوان' },
    { name: 'description', label: 'التفاصيل', type: 'textarea', rows: 3, maxLength: 2000 },
    { name: 'priority', label: 'الأولوية', type: 'select', options: optionsOfL(PRIORITY), required: true },
    { name: 'due', label: 'تاريخ الاستحقاق', type: 'date' },
    { name: 'assigneeId', label: 'الموظف المسؤول', type: 'select', options: users.options },
    { name: 'assigneeRole', label: 'أو الدور المسؤول', type: 'select', options: optionsOf(ROLE_LABEL), hint: 'تظهر المهمة لكل من يحمل هذا الدور' },
  ];
  return (
    <FormModal<Record<string, any>>
      open={open}
      onClose={() => {
        setOrder(null);
        onClose();
      }}
      title="مهمة جديدة"
      submitLabel="إنشاء المهمة"
      initial={{ title: '', description: '', priority: 'normal', due: '', assigneeId: '', assigneeRole: '' }}
      fields={fields}
      validate={(v) => (!v.assigneeId && !v.assigneeRole ? 'حدّد موظفاً أو دوراً مسؤولاً عن المهمة' : v.due && v.due < todayStr() ? 'تاريخ الاستحقاق في الماضي' : null)}
      onSubmit={async (v) => {
        await api.post(
          '/tasks',
          {
            title: v.title,
            description: v.description || null,
            priority: v.priority,
            dueAt: dayToInstant(v.due),
            assigneeId: v.assigneeId || null,
            assigneeRole: v.assigneeId ? null : v.assigneeRole || null,
            orderId: order?.id ?? null,
          },
          { idem: newKey('task') },
        );
        setOrder(null);
        toast.ok('أُنشئت المهمة');
        onCreated();
      }}
    >
      {() => (
        <div style={{ marginTop: '.9rem' }}>
          <Field label="ربط بطلب (اختياري)" hint="تظهر المهمة مع رابط الطلب لمن تُسند إليه">
            <EntityPicker
              endpoint="/orders"
              value={order}
              onChange={setOrder}
              map={(o) => ({ id: o.id, ref: o.ref, sub: o.customer_name ?? null })}
              placeholder="ابحث برقم الطلب أو اسم العميل (حرفان على الأقل)"
              label="الطلب"
            />
          </Field>
        </div>
      )}
    </FormModal>
  );
}

// ───────────────────────── details ─────────────────────────
function TaskDetails({ task: t, canManage, onClose, onChanged }: { task: TaskRow; canManage: boolean; onClose: () => void; onChanged: () => void }) {
  const ev = useApi<TaskEvent[]>(`/tasks/${t.id}/events`);
  return (
    <Modal
      open
      onClose={onClose}
      size="wide"
      title={
        <span className="row-nowrap" style={{ gap: '.6rem' }}>
          <span>{t.title}</span>
        </span>
      }
      footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}
    >
      <div className="stack">
        <div className="row">
          <StatusBadge map={TASK_STATUS} value={t.status} />
          <StatusBadge map={PRIORITY} value={t.priority} />
          <Badge tone={t.kind === 'auto' ? 'violet' : 'blue'}>{t.kind === 'auto' ? 'تلقائية' : 'يدوية'}</Badge>
          {t.auto_closed && <Badge tone="green">أُغلقت تلقائياً</Badge>}
        </div>
        {t.description && <p style={{ margin: 0 }}>{t.description}</p>}
        <KV
          cols={2}
          rows={[
            ['المسؤول', <Assignee key="a" t={t} />],
            ['الاستحقاق', <Due key="d" t={t} />],
            ['أُنشئت', `${fmtDateTime(t.created_at)} (${timeAgo(t.created_at)})`],
            ['السجلات المرتبطة', links(t).length ? <Links key="l" t={t} /> : <span className="faint">—</span>],
            ...(t.snoozed_until ? ([['مؤجَّلة حتى', fmtDate(t.snoozed_until)]] as [string, string][]) : []),
            ...(t.completed_at ? ([['أُغلقت في', fmtDateTime(t.completed_at)]] as [string, string][]) : []),
            ...(t.resolution_note ? ([['ملاحظة الإغلاق', t.resolution_note]] as [string, string][]) : []),
          ]}
        />
        <TaskActions t={t} canManage={canManage} onChanged={onChanged} inDialog />
        <div>
          <h3 style={{ fontSize: '1rem', marginBottom: '.6rem' }}>سجل المهمة</h3>
          {ev.loading && <Loading />}
          {ev.error && <ErrorState error={ev.error} onRetry={ev.reload} />}
          {ev.data && ev.data.length === 0 && <Empty title="لا أحداث" icon="history" />}
          {ev.data && ev.data.length > 0 && (
            <ol className="timeline">
              {ev.data.map((e, i) => (
                <li key={i} className={i === ev.data!.length - 1 ? 'current' : 'done'}>
                  <div className="t-title">{EVENT_LABEL[e.action] ?? e.action}</div>
                  <div className="t-time">
                    {fmtDateTime(e.at)}
                    {e.actor_name ? ` — ${e.actor_name}` : ' — النظام'}
                  </div>
                  {e.note && <div className="small" style={{ marginTop: 2 }}>{e.note}</div>}
                  {e.action === 'snoozed' && e.data?.until && <div className="small muted">حتى {fmtDate(e.data.until)}</div>}
                </li>
              ))}
            </ol>
          )}
        </div>
        {t.kind === 'auto' && (
          <Alert tone="info">
            هذه مهمة تلقائية: تُغلق وحدها حين يزول سببها، وإن أنجزتها أو أهملتَها فلن تُنشأ من جديد لنفس السبب.
          </Alert>
        )}
      </div>
    </Modal>
  );
}
