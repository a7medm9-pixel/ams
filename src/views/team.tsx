'use client';
import { useMemo, useState } from 'react';
import { api } from '@/ui/api';
import { EntityPicker, type Picked } from '@/ui/entity-picker';
import { Checkbox, Field, FormModal, Select, TextInput, type FieldDef } from '@/ui/forms';
import { fmtDateTime, fmtNum, timeAgo } from '@/ui/format';
import { useApi, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, CopyButton, Empty, ErrorState, KV, Loading, MenuButton, PageHead, Tabs } from '@/ui/kit';
import { LocalTable, type LCol } from '@/ui/local-table';
import { LOGIN_REASON, ROLE_LABEL } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useWarehouseOptions } from '@/ui/refs';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';
import { MatrixTab, RolesTab, SensitiveMark, groupByModule, type PermDef, type RoleRow } from './roles';

type Tab = 'users' | 'roles' | 'matrix';
interface UserRow {
  id: string; username: string; full_name: string; email: string | null; phone: string | null; is_active: boolean; totp_enabled: boolean;
  last_login_at: string | null; timezone: string; roles: string[]; created_at: string;
}
interface UserDetail extends UserRow {
  overrides: { permission_key: string; effect: 'allow' | 'deny' }[];
  scopes: { scope_type: 'warehouse' | 'shipment'; scope_id: string }[];
  loginEvents: { success: boolean; reason: string | null; ip: string | null; at: string }[];
}

const TZ_OPTIONS = [
  { value: 'Asia/Damascus', label: 'دمشق (GMT+3)' },
  { value: 'Asia/Dubai', label: 'دبي (GMT+4)' },
  { value: 'Asia/Shanghai', label: 'الصين (GMT+8)' },
];

// ───────────────────────── page ─────────────────────────
export function TeamView() {
  const s = useSession();
  const u = useUrlParams();
  const canUsers = s.can('team.manage');
  const canRoles = s.can('roles.manage');
  const raw = u.get('tab');
  const tab: Tab = raw === 'matrix' ? 'matrix' : raw === 'roles' || !canUsers ? 'roles' : 'users';
  if (!s.canAny('team.manage', 'roles.manage')) {
    return (
      <>
        <PageHead title="الفريق والصلاحيات" />
        <Card><Empty title="لا تملك صلاحية إدارة الفريق" hint="إن احتجتها فاطلبها من مدير النظام." icon="lock" /></Card>
      </>
    );
  }
  return (
    <>
      <PageHead title="الفريق والصلاحيات" sub="الموظفون وأدوارهم وما يحق لكل منهم رؤيته أو فعله. كل تغيير هنا يُسجَّل في سجل العمليات." />
      <Tabs<Tab>
        label="أقسام الفريق"
        value={tab}
        onChange={(k) => u.set({ tab: k === 'users' ? '' : k, user: '', page: '' })}
        tabs={[
          { key: 'users', label: 'الموظفون', hidden: !canUsers },
          { key: 'roles', label: 'الأدوار' },
          { key: 'matrix', label: 'مصفوفة الصلاحيات' },
        ]}
      />
      <div style={{ marginTop: '1rem' }}>
        {tab === 'users' && <UsersTab />}
        {tab === 'roles' && <RolesTab canManage={canRoles} />}
        {tab === 'matrix' && <MatrixTab />}
      </div>
    </>
  );
}

// ───────────────────────── users tab ─────────────────────────
function UsersTab() {
  const s = useSession();
  const u = useUrlParams();
  const users = useApi<UserRow[]>('/users', { includeInactive: true });
  const roles = useApi<RoleRow[]>('/roles');
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const [status, setStatus] = useState<'all' | 'active' | 'inactive'>('all');
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ id: string; username: string; password: string } | null>(null);
  const openId = u.get('user');
  const roleName = useMemo(() => Object.fromEntries((roles.data ?? []).map((r) => [r.key, r.name_ar])), [roles.data]);
  const rn = (k: string) => roleName[k] ?? ROLE_LABEL[k] ?? k;

  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (users.data ?? []).filter(
      (x) =>
        (!t || [x.full_name, x.username, x.email, x.phone].some((v) => v?.toLowerCase().includes(t))) &&
        (!role || x.roles.includes(role)) &&
        (status === 'all' || (status === 'active') === x.is_active),
    );
  }, [users.data, q, role, status]);

  if (users.error) return <ErrorState error={users.error} onRetry={users.reload} />;
  if (!users.data) return <Loading />;
  const active = users.data.filter((x) => x.is_active).length;

  const cols: LCol<UserRow>[] = [
    {
      key: 'name', header: 'الموظف', primary: true, sort: (r) => r.full_name,
      cell: (r) => (
        <div>
          <b>{r.full_name}</b>
          {r.id === s.user.id && <> <Badge tone="blue">أنت</Badge></>}
          <div><span className="ltr faint tiny">{r.username}</span></div>
        </div>
      ),
    },
    {
      key: 'roles', header: 'الأدوار',
      cell: (r) => (
        <span className="row" style={{ gap: '.3rem' }}>
          {r.roles.length ? r.roles.map((k) => <Badge key={k} tone={k === 'admin' ? 'gold' : 'blue'}>{rn(k)}</Badge>) : <span className="faint">—</span>}
        </span>
      ),
    },
    {
      key: 'contact', header: 'التواصل', hideOnMobile: true,
      cell: (r) => (
        <div className="small">
          {r.phone ? <span className="ltr">{r.phone}</span> : <span className="faint">—</span>}
          {r.email && <div><span className="ltr faint tiny">{r.email}</span></div>}
        </div>
      ),
    },
    { key: 'mfa', header: 'رمز ثانٍ عند الدخول', cell: (r) => (r.totp_enabled ? <Badge tone="green">نعم</Badge> : <span className="faint">لا</span>), nowrap: true, hideOnMobile: true },
    { key: 'last', header: 'آخر دخول', sort: (r) => r.last_login_at, cell: (r) => (r.last_login_at ? <span title={fmtDateTime(r.last_login_at)}>{timeAgo(r.last_login_at)}</span> : <span className="faint">لم يدخل بعد</span>), nowrap: true },
    { key: 'status', header: 'الحالة', sort: (r) => (r.is_active ? 1 : 0), cell: (r) => (r.is_active ? <Badge tone="green">فعّال</Badge> : <Badge tone="red">معطّل</Badge>), nowrap: true },
    {
      key: 'actions', header: '', align: 'end', label: 'إجراءات',
      cell: (r) => (
        <div onClick={(e) => e.stopPropagation()}>
          <MenuButton label="خيارات الموظف" small iconOnly align="start" items={[{ label: 'فتح الملف الشخصي', icon: 'user', onClick: () => u.set({ user: r.id }) }]} />
        </div>
      ),
    },
  ];

  return (
    <>
      <Card
        title={`الموظفون — ${fmtNum(active)} فعّال من ${fmtNum(users.data.length)}`}
        pad={false}
        actions={
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
            <Icon name="plus" size={16} /> موظف جديد
          </button>
        }
      >
        <div className="toolbar" style={{ padding: '.75rem 1rem' }}>
          <TextInput value={q} onChange={setQ} placeholder="ابحث بالاسم أو اسم المستخدم أو الهاتف…" aria-label="بحث في الموظفين" style={{ maxWidth: 320 }} />
          <Select
            aria-label="تصفية حسب الدور"
            value={role}
            onChange={setRole}
            placeholder="كل الأدوار"
            options={(roles.data ?? []).map((r) => ({ value: r.key, label: r.name_ar }))}
            style={{ width: 'auto' }}
          />
          <Select
            aria-label="تصفية حسب الحالة"
            value={status}
            onChange={(v) => setStatus(v as typeof status)}
            options={[{ value: 'all', label: 'كل الحالات' }, { value: 'active', label: 'الفعّالون' }, { value: 'inactive', label: 'المعطّلون' }]}
            style={{ width: 'auto' }}
          />
        </div>
        <LocalTable columns={cols} rows={rows} rowKey={(r) => r.id} onRowClick={(r) => u.set({ user: r.id })} defaultSort={{ key: 'name', dir: 'asc' }} emptyTitle="لا يوجد موظفون مطابقون" />
      </Card>

      {creating && (
        <NewUserDialog
          roles={roles.data ?? []}
          onClose={() => setCreating(false)}
          onCreated={(r) => {
            users.reload();
            if (r.temporaryPassword) setCreated({ id: r.id, username: r.username, password: r.temporaryPassword });
            else u.set({ user: r.id });
          }}
        />
      )}
      {created && (
        <SecretDialog
          title={`تم إنشاء الحساب «${created.username}»`}
          label="كلمة المرور المؤقتة"
          value={created.password}
          note="يُطلب من الموظف تغييرها عند أول تسجيل دخول."
          onClose={() => {
            const id = created.id;
            setCreated(null);
            u.set({ user: id });
          }}
        />
      )}
      {openId && <UserDialog key={openId} id={openId} roles={roles.data ?? []} onClose={() => u.set({ user: '' })} onChanged={users.reload} />}
    </>
  );
}

// ───────────────────────── one-time secret ─────────────────────────
/** A value that is shown exactly once (temporary password / reset link): it is kept only in this component's state and never stored. */
function SecretDialog({ title, label, value, note, onClose }: { title: string; label: string; value: string; note?: string; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} persistent title={title} footer={<button type="button" className="btn btn-primary" onClick={onClose}>تم النسخ — إغلاق</button>}>
      <div className="stack">
        <Alert tone="warn">تظهر هذه القيمة <b>مرة واحدة فقط</b> ولا يمكن استرجاعها لاحقاً. انسخها الآن وسلّمها للموظف عبر قناة آمنة (مباشرةً أو رسالة خاصة)، لا عبر مجموعة.</Alert>
        <Field label={label}>
          <input className="input ltr-input" readOnly value={value} onFocus={(e) => e.currentTarget.select()} aria-label={label} style={{ fontFamily: 'ui-monospace, monospace' }} autoComplete="off" />
        </Field>
        <div className="row">
          <CopyButton text={value} label="نسخ" small={false} />
        </div>
        {note && <p className="muted small" style={{ margin: 0 }}>{note}</p>}
      </div>
    </Modal>
  );
}

// ───────────────────────── create ─────────────────────────
function NewUserDialog({ roles, onClose, onCreated }: { roles: RoleRow[]; onClose: () => void; onCreated: (r: { id: string; username: string; temporaryPassword: string | null }) => void }) {
  const fields: FieldDef[] = [
    { name: 'username', label: 'اسم المستخدم', required: true, ltr: true, maxLength: 32, placeholder: 'مثال: sara.sales', hint: 'أحرف إنجليزية صغيرة وأرقام و (. _ -)' },
    { name: 'fullName', label: 'الاسم الكامل', required: true, maxLength: 120 },
    { name: 'phone', label: 'الهاتف', type: 'phone', hint: 'اختياري — يُوحَّد تلقائياً' },
    { name: 'email', label: 'البريد الإلكتروني', ltr: true, maxLength: 200, hint: 'اختياري' },
    { name: 'password', label: 'كلمة مرور مخصّصة', type: 'password', span: 2, hint: 'اتركها فارغة ليولّد النظام كلمة مرور مؤقتة قوية تظهر لك مرة واحدة.' },
  ];
  return (
    <FormModal<Record<string, any>>
      open
      onClose={onClose}
      title="موظف جديد"
      description="يُجبَر الموظف على تغيير كلمة المرور عند أول دخول."
      submitLabel="إنشاء الحساب"
      size="wide"
      initial={{ username: '', fullName: '', phone: '', email: '', password: '', roleKeys: [] as string[] }}
      fields={fields}
      validate={(v) => ((v.roleKeys as string[]).length === 0 ? 'اختر دوراً واحداً على الأقل' : null)}
      onSubmit={async (v) => {
        const r = await api.post<{ id: string; username: string; temporaryPassword: string | null }>('/users', {
          username: v.username.toLowerCase(),
          fullName: v.fullName,
          phone: v.phone || null,
          email: v.email || null,
          roleKeys: v.roleKeys,
          password: v.password || undefined,
        });
        onCreated(r);
      }}
    >
      {(v, set) => (
        <div style={{ marginTop: '1rem' }}>
          <b className="small">الأدوار</b>
          <div style={{ display: 'grid', gap: '.4rem .8rem', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', marginTop: '.4rem' }}>
            {roles.map((r) => (
              <Checkbox
                key={r.key}
                checked={(v.roleKeys as string[]).includes(r.key)}
                onChange={(on) => set({ roleKeys: on ? [...(v.roleKeys as string[]), r.key] : (v.roleKeys as string[]).filter((k) => k !== r.key) })}
                label={r.name_ar}
              />
            ))}
          </div>
        </div>
      )}
    </FormModal>
  );
}

// ───────────────────────── user dialog ─────────────────────────
type Sub = 'profile' | 'roles' | 'perms' | 'scope' | 'security' | 'logins';

function UserDialog({ id, roles, onClose, onChanged }: { id: string; roles: RoleRow[]; onClose: () => void; onChanged: () => void }) {
  const detail = useApi<UserDetail>(`/users/${id}`);
  const perms = useApi<PermDef[]>('/permissions');
  const [sub, setSub] = useState<Sub>('profile');
  const reloadAll = () => {
    detail.reload();
    onChanged();
  };
  const d = detail.data;
  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={d ? <span>{d.full_name} <span className="ltr faint small">{d.username}</span> {d.is_active ? <Badge tone="green">فعّال</Badge> : <Badge tone="red">معطّل</Badge>}</span> : 'ملف الموظف'}
      footer={<button type="button" className="btn" onClick={onClose}>إغلاق</button>}
    >
      {detail.error && <ErrorState error={detail.error} onRetry={detail.reload} />}
      {!d && !detail.error && <Loading />}
      {d && (
        <div className="stack">
          <Tabs<Sub>
            label="أقسام ملف الموظف"
            value={sub}
            onChange={setSub}
            tabs={[
              { key: 'profile', label: 'البيانات' },
              { key: 'roles', label: 'الأدوار' },
              { key: 'perms', label: 'الصلاحيات الفعلية' },
              { key: 'scope', label: 'النطاق' },
              { key: 'security', label: 'الأمان' },
              { key: 'logins', label: 'سجل الدخول' },
            ]}
          />
          {sub === 'profile' && <ProfilePane d={d} onSaved={reloadAll} />}
          {sub === 'roles' && <RolesPane d={d} roles={roles} onSaved={reloadAll} />}
          {sub === 'perms' && (perms.data ? <PermsPane d={d} roles={roles} perms={perms.data} onSaved={reloadAll} /> : perms.error ? <ErrorState error={perms.error} onRetry={perms.reload} /> : <Loading />)}
          {sub === 'scope' && <ScopePane d={d} onSaved={reloadAll} />}
          {sub === 'security' && <SecurityPane d={d} onSaved={reloadAll} />}
          {sub === 'logins' && <LoginsPane d={d} />}
        </div>
      )}
    </Modal>
  );
}

// ── profile ──
function ProfilePane({ d, onSaved }: { d: UserDetail; onSaved: () => void }) {
  const toast = useToast();
  const [v, setV] = useState({ fullName: d.full_name, email: d.email ?? '', phone: d.phone ?? '', timezone: d.timezone });
  const [busy, setBusy] = useState(false);
  const dirty = v.fullName !== d.full_name || v.email !== (d.email ?? '') || v.phone !== (d.phone ?? '') || v.timezone !== d.timezone;
  const tzOpts = TZ_OPTIONS.some((o) => o.value === d.timezone) ? TZ_OPTIONS : [...TZ_OPTIONS, { value: d.timezone, label: d.timezone }];
  async function save() {
    setBusy(true);
    try {
      await api.patch(`/users/${d.id}`, { fullName: v.fullName.trim(), email: v.email.trim() || null, phone: v.phone.trim() || null, timezone: v.timezone });
      toast.ok('حُفظت بيانات الموظف');
      onSaved();
    } catch (e) {
      toast.err(e instanceof Error ? e.message : 'تعذّر الحفظ');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <div className="form-grid">
        <Field label="اسم المستخدم" hint="لا يمكن تغييره">
          <TextInput value={d.username} onChange={() => undefined} ltr disabled />
        </Field>
        <Field label="الاسم الكامل" required>
          <TextInput value={v.fullName} onChange={(x) => setV({ ...v, fullName: x })} maxLength={120} />
        </Field>
        <Field label="الهاتف">
          <TextInput type="tel" ltr value={v.phone} onChange={(x) => setV({ ...v, phone: x })} />
        </Field>
        <Field label="البريد الإلكتروني">
          <TextInput ltr value={v.email} onChange={(x) => setV({ ...v, email: x })} maxLength={200} />
        </Field>
        <Field label="المنطقة الزمنية" hint="تُعرض بها التواريخ والأوقات لهذا الموظف">
          <Select value={v.timezone} onChange={(x) => setV({ ...v, timezone: x })} options={tzOpts} />
        </Field>
      </div>
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={busy || !dirty || v.fullName.trim().length < 2} onClick={save}>حفظ البيانات</button>
        <span className="muted small">أُنشئ الحساب {fmtDateTime(d.created_at)}</span>
      </div>
    </div>
  );
}

// ── roles ──
function RolesPane({ d, roles, onSaved }: { d: UserDetail; roles: RoleRow[]; onSaved: () => void }) {
  const s = useSession();
  const toast = useToast();
  const [sel, setSel] = useState<Set<string>>(new Set(d.roles));
  const [busy, setBusy] = useState(false);
  const dirty = sel.size !== d.roles.length || d.roles.some((k) => !sel.has(k));
  const self = d.id === s.user.id;
  async function save() {
    setBusy(true);
    try {
      await api.put(`/users/${d.id}/roles`, { roleKeys: [...sel] });
      toast.ok('حُدِّثت أدوار الموظف');
      onSaved();
    } catch (e) {
      toast.err(e instanceof Error ? e.message : 'تعذّر الحفظ');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>صلاحيات الموظف هي مجموع صلاحيات أدواره، ثم تُطبَّق عليها استثناءاته الفردية. لا يمكنك منحه دوراً يتضمن صلاحيات لا تملكها أنت.</p>
      <div style={{ display: 'grid', gap: '.6rem', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
        {roles.map((r) => (
          <label key={r.key} className="card" style={{ padding: '.7rem .9rem', cursor: 'pointer', display: 'flex', gap: '.6rem', alignItems: 'flex-start', outline: sel.has(r.key) ? '2px solid var(--gold)' : undefined }}>
            <input
              type="checkbox"
              checked={sel.has(r.key)}
              onChange={(e) => {
                const n = new Set(sel);
                if (e.target.checked) n.add(r.key);
                else n.delete(r.key);
                setSel(n);
              }}
              style={{ marginTop: 4 }}
            />
            <span>
              <b>{r.name_ar}</b> {r.is_system ? null : <Badge tone="gold">مخصّص</Badge>}
              {r.description && <span className="muted tiny" style={{ display: 'block' }}>{r.description}</span>}
              <span className="faint tiny">{r.key === 'admin' ? 'كل الصلاحيات' : `${fmtNum(r.permissions.length)} صلاحية`}</span>
            </span>
          </label>
        ))}
      </div>
      {self && d.roles.includes('admin') && !sel.has('admin') && <Alert tone="warn">أنت تزيل دور الإدارة عن حسابك نفسه؛ ستفقد الوصول إلى هذه الشاشة فور الحفظ.</Alert>}
      {dirty && <Alert tone="info">عند الحفظ تُنهى جلسات الموظف الحالية ليسري التغيير فوراً.</Alert>}
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={busy || !dirty || sel.size === 0} onClick={save}>حفظ الأدوار</button>
        {sel.size === 0 && <span className="muted small">اختر دوراً واحداً على الأقل</span>}
      </div>
    </div>
  );
}

// ── effective permissions + per-user overrides ──
type Effect = 'allow' | 'deny';
function PermsPane({ d, roles, perms, onSaved }: { d: UserDetail; roles: RoleRow[]; perms: PermDef[]; onSaved: () => void }) {
  const s = useSession();
  const toast = useToast();
  const initial = useMemo(() => Object.fromEntries(d.overrides.map((o) => [o.permission_key, o.effect])) as Record<string, Effect>, [d.overrides]);
  const [ov, setOv] = useState<Record<string, Effect>>(initial);
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<'all' | 'overrides' | 'effective'>('all');
  const [busy, setBusy] = useState(false);
  const fromRole = useMemo(() => {
    const set = new Set<string>();
    for (const k of d.roles) {
      if (k === 'admin') perms.forEach((p) => set.add(p.key));
      else roles.find((r) => r.key === k)?.permissions.forEach((p) => set.add(p));
    }
    return set;
  }, [d.roles, roles, perms]);
  const effective = (k: string) => ov[k] !== 'deny' && (ov[k] === 'allow' || fromRole.has(k));
  const dirty = Object.keys(ov).length !== Object.keys(initial).length || Object.entries(ov).some(([k, v]) => initial[k] !== v);
  const nEff = perms.filter((p) => effective(p.key)).length;

  const groups = useMemo(() => {
    const t = q.trim().toLowerCase();
    const list = perms.filter((p) => {
      if (t && !(p.label.toLowerCase().includes(t) || p.key.includes(t) || p.module.includes(t))) return false;
      if (mode === 'overrides') return !!ov[p.key];
      if (mode === 'effective') return effective(p.key);
      return true;
    });
    return groupByModule(list);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perms, q, mode, ov, fromRole]);

  async function save() {
    setBusy(true);
    try {
      await api.put(`/users/${d.id}/overrides`, { overrides: Object.entries(ov).map(([permission, effect]) => ({ permission, effect })) });
      toast.ok('حُفظت استثناءات الصلاحيات');
      onSaved();
    } catch (e) {
      toast.err(e instanceof Error ? e.message : 'تعذّر الحفظ');
    } finally {
      setBusy(false);
    }
  }

  const setEffect = (k: string, v: string) =>
    setOv((o) => {
      const n = { ...o };
      if (v === 'allow' || v === 'deny') n[k] = v;
      else delete n[k];
      return n;
    });

  return (
    <div className="stack">
      <Alert tone="info">
        الصلاحية الفعلية = ما يمنحه دور الموظف، ثم يُضاف إليه ما استثنيتَه بـ«سماح» ويُحذف ما استثنيتَه بـ«منع». <b>المنع يغلب السماح</b>. لا يمكنك السماح بصلاحية لا تملكها أنت.
      </Alert>
      <div className="row">
        <TextInput value={q} onChange={setQ} placeholder="ابحث في الصلاحيات…" aria-label="بحث في الصلاحيات" style={{ maxWidth: 300 }} />
        <Select
          aria-label="نوع العرض"
          value={mode}
          onChange={(v) => setMode(v as typeof mode)}
          options={[{ value: 'all', label: 'كل الصلاحيات' }, { value: 'effective', label: 'الفعلية فقط' }, { value: 'overrides', label: 'الاستثناءات فقط' }]}
          style={{ width: 'auto' }}
        />
        <span className="muted small">{fmtNum(nEff)} صلاحية فعلية من {fmtNum(perms.length)} • {fmtNum(Object.keys(ov).length)} استثناء</span>
      </div>
      <div style={{ maxHeight: '46vh', overflow: 'auto', border: '1px solid var(--line)', borderRadius: 'var(--radius)' }}>
        <table className="table">
          <thead style={{ position: 'sticky', top: 0, zIndex: 1 }}>
            <tr>
              <th>الصلاحية</th>
              <th className="center" style={{ width: 90 }}>من الدور</th>
              <th style={{ width: 150 }}>استثناء</th>
              <th className="center" style={{ width: 90 }}>الفعلية</th>
            </tr>
          </thead>
          <tbody>
            {groups.length === 0 && (
              <tr><td colSpan={4} className="muted center">لا توجد صلاحية مطابقة</td></tr>
            )}
            {groups.map(([module, list]) => (
              <PermGroup key={module} module={module}>
                {list.map((p) => (
                  <tr key={p.key}>
                    <td>
                      {p.label}
                      {p.sensitive && <SensitiveMark />}
                    </td>
                    <td className="center">{fromRole.has(p.key) ? <span style={{ color: 'var(--green)' }} role="img" aria-label="يمنحها الدور"><Icon name="check" size={16} /></span> : <span className="faint" aria-label="لا يمنحها الدور">·</span>}</td>
                    <td>
                      <Select
                        aria-label={`استثناء ${p.label}`}
                        value={ov[p.key] ?? ''}
                        onChange={(v) => setEffect(p.key, v)}
                        options={[
                          { value: '', label: 'حسب الدور' },
                          { value: 'allow', label: 'سماح', disabled: !s.can(p.key) },
                          { value: 'deny', label: 'منع' },
                        ]}
                        style={{ padding: '.25rem .5rem', fontSize: '.85rem' }}
                      />
                    </td>
                    <td className="center">{effective(p.key) ? <Badge tone="green">مسموح</Badge> : <Badge tone="gray">ممنوع</Badge>}</td>
                  </tr>
                ))}
              </PermGroup>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={busy || !dirty} onClick={save}>حفظ الاستثناءات</button>
        {dirty && <button type="button" className="btn" onClick={() => setOv(initial)}>تراجع عن التعديلات</button>}
      </div>
    </div>
  );
}
function PermGroup({ module, children }: { module: string; children: React.ReactNode }) {
  return (
    <>
      <tr>
        <td colSpan={4} style={{ background: 'var(--bg)', fontWeight: 700, color: 'var(--navy)' }}>{module}</td>
      </tr>
      {children}
    </>
  );
}

// ── scope (warehouses / shipments) ──
function ScopePane({ d, onSaved }: { d: UserDetail; onSaved: () => void }) {
  const toast = useToast();
  const wh = useWarehouseOptions();
  const ships = useApi<{ rows: { id: string; ref: string }[] }>('/shipments', { pageSize: 100 });
  const [wsel, setWsel] = useState<Set<string>>(new Set(d.scopes.filter((x) => x.scope_type === 'warehouse').map((x) => x.scope_id)));
  const [ssel, setSsel] = useState<string[]>(d.scopes.filter((x) => x.scope_type === 'shipment').map((x) => x.scope_id));
  const [pick, setPick] = useState<Picked | null>(null);
  const [busy, setBusy] = useState(false);
  const initW = d.scopes.filter((x) => x.scope_type === 'warehouse').map((x) => x.scope_id);
  const initS = d.scopes.filter((x) => x.scope_type === 'shipment').map((x) => x.scope_id);
  const dirty = wsel.size !== initW.length || initW.some((x) => !wsel.has(x)) || ssel.length !== initS.length || initS.some((x) => !ssel.includes(x));
  const refOf = (sid: string) => ships.data?.rows.find((r) => r.id === sid)?.ref ?? `…${sid.slice(0, 8)}`;
  async function save() {
    setBusy(true);
    try {
      await api.put(`/users/${d.id}/scopes`, { scopes: [...[...wsel].map((id) => ({ type: 'warehouse', id })), ...ssel.map((id) => ({ type: 'shipment', id }))] });
      toast.ok('حُفظ نطاق الموظف');
      onSaved();
    } catch (e) {
      toast.err(e instanceof Error ? e.message : 'تعذّر الحفظ');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <Card title="المستودعات المسندة">
        <p className="muted small" style={{ marginTop: 0 }}>
          الموظف الذي يملك صلاحية «عرض المستودعات المسندة والطرود» (دون «عرض كل المستودعات») يرى طرود هذه المستودعات فقط. إن لم يُسنَد إليه أي مستودع فلن يرى أي طرد.
        </p>
        <div style={{ display: 'grid', gap: '.4rem .8rem', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }}>
          {wh.rows.map((w) => (
            <Checkbox
              key={w.id}
              checked={wsel.has(w.id)}
              onChange={(on) => {
                const n = new Set(wsel);
                if (on) n.add(w.id);
                else n.delete(w.id);
                setWsel(n);
              }}
              label={`${w.name} (${w.code})`}
            />
          ))}
          {wh.rows.length === 0 && <span className="muted small">لا توجد مستودعات معرّفة بعد.</span>}
        </div>
      </Card>
      <Card title="شحنات محددة (اختياري)">
        <p className="muted small" style={{ marginTop: 0 }}>إن حدّدتَ شحنات هنا اقتصر عمل الموظف على هذه الشحنات وحدها. اتركها فارغة ليعمل على كل الشحنات التي تسمح بها صلاحياته.</p>
        <div className="row" style={{ marginBottom: '.6rem' }}>
          {ssel.map((sid) => (
            <span key={sid} className="badge badge-blue" style={{ gap: '.4rem' }}>
              <span className="ref">{refOf(sid)}</span>
              <button type="button" className="btn btn-ghost btn-icon" style={{ padding: 0, minHeight: 0, width: 18, height: 18 }} aria-label={`إزالة ${refOf(sid)}`} onClick={() => setSsel(ssel.filter((x) => x !== sid))}>
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          {ssel.length === 0 && <span className="muted small">لا توجد شحنات محددة — النطاق مفتوح.</span>}
        </div>
        <div style={{ maxWidth: 420 }}>
          <EntityPicker
            endpoint="/shipments"
            value={pick}
            onChange={(v) => {
              if (v && !ssel.includes(v.id)) setSsel([...ssel, v.id]);
              setPick(null);
            }}
            map={(r) => ({ id: r.id, ref: r.ref, sub: null })}
            placeholder="ابحث برقم الشحنة لإضافتها (حرفان على الأقل)"
            label="إضافة شحنة"
          />
        </div>
      </Card>
      <div className="row">
        <button type="button" className="btn btn-primary" disabled={busy || !dirty} onClick={save}>حفظ النطاق</button>
      </div>
    </div>
  );
}

// ── security ──
function SecurityPane({ d, onSaved }: { d: UserDetail; onSaved: () => void }) {
  const s = useSession();
  const { confirm, askReason } = useConfirm();
  const toast = useToast();
  const [secret, setSecret] = useState<{ title: string; label: string; value: string; note?: string } | null>(null);
  const self = d.id === s.user.id;

  const tempPassword = async () => {
    const ok = await confirm({ title: 'تعيين كلمة مرور مؤقتة', message: `ستُستبدل كلمة مرور «${d.full_name}» وتُنهى جلساته الحالية، ويُطلب منه تغييرها عند أول دخول.`, confirmLabel: 'تعيين كلمة مرور جديدة' });
    if (!ok) return;
    const r = await api.post<{ temporaryPassword: string | null }>(`/users/${d.id}/password`, {});
    if (r.temporaryPassword) setSecret({ title: 'كلمة المرور المؤقتة الجديدة', label: 'كلمة المرور المؤقتة', value: r.temporaryPassword, note: 'يُطلب من الموظف تغييرها عند أول تسجيل دخول. كلمة المرور السابقة لم تعد تعمل، وكل ضغطة جديدة على الزر تُبطل هذه أيضاً.' });
    onSaved();
  };
  const resetLink = async () => {
    const r = await api.post<{ url: string; expiresAt: string }>(`/users/${d.id}/reset-link`, {});
    setSecret({ title: 'رابط استعادة كلمة المرور', label: 'الرابط', value: r.url, note: `صالح حتى ${fmtDateTime(r.expiresAt)} (ساعة واحدة) ويُستعمل مرة واحدة. أرسله للموظف عبر قناة موثوقة.` });
  };
  const reset2fa = async () => {
    const reason = await askReason({ title: 'تصفير التحقق بخطوتين', message: `سيُلغى ربط تطبيق التحقق عند «${d.full_name}» وتُنهى جلساته، وعليه ربط جهاز جديد عند الدخول. استعمل هذا الإجراء فقط بعد التأكد من هويته.`, confirmLabel: 'تصفير', danger: true, label: 'سبب التصفير (يُسجَّل)', min: 5 });
    if (!reason) return;
    await api.post(`/users/${d.id}/reset-2fa`, { reason });
    toast.ok('صُفِّر التحقق بخطوتين');
    onSaved();
  };
  const toggleActive = async () => {
    if (d.is_active) {
      const reason = await askReason({ title: `تعطيل حساب ${d.full_name}`, message: 'يفقد الموظف الدخول فوراً وتُنهى جلساته. تبقى سجلاته وعملياته السابقة كما هي.', confirmLabel: 'تعطيل الحساب', danger: true, label: 'سبب التعطيل (يُسجَّل)', min: 3 });
      if (!reason) return;
      await api.post(`/users/${d.id}/active`, { active: false, reason });
      toast.ok('عُطِّل الحساب');
    } else {
      const ok = await confirm({ title: `إعادة تفعيل ${d.full_name}`, message: 'سيتمكن من تسجيل الدخول بكلمة مروره الحالية.', confirmLabel: 'إعادة التفعيل' });
      if (!ok) return;
      await api.post(`/users/${d.id}/active`, { active: true });
      toast.ok('فُعِّل الحساب');
    }
    onSaved();
  };

  return (
    <div className="stack">
      <KV
        cols={2}
        rows={[
          ['رمز ثانٍ عند الدخول', d.totp_enabled ? <Badge key="m" tone="green">نعم (التحقق بخطوتين)</Badge> : 'لا، يدخل بكلمة السر فقط'],
          ['آخر دخول', d.last_login_at ? `${fmtDateTime(d.last_login_at)} (${timeAgo(d.last_login_at)})` : 'لم يدخل بعد'],
          ['حالة الحساب', d.is_active ? 'فعّال' : 'معطّل'],
          ['أُنشئ في', fmtDateTime(d.created_at)],
        ]}
      />
      <div className="row">
        <ActionButton icon="key" onClick={tempPassword}>تعيين كلمة مرور مؤقتة</ActionButton>
        <ActionButton icon="link" onClick={resetLink}>إنشاء رابط استعادة</ActionButton>
        {d.totp_enabled && <ActionButton icon="lock" className="btn btn-danger" onClick={reset2fa}>تصفير التحقق بخطوتين</ActionButton>}
        {!self && (
          <ActionButton icon={d.is_active ? 'pause' : 'play'} className={d.is_active ? 'btn btn-danger' : 'btn'} onClick={toggleActive}>
            {d.is_active ? 'تعطيل الحساب' : 'إعادة تفعيل الحساب'}
          </ActionButton>
        )}
      </div>
      {self && <p className="muted small" style={{ margin: 0 }}>لا يمكنك تعطيل حسابك بنفسك. لتغيير كلمة مرورك استعمل «حسابي» من القائمة العلوية.</p>}
      <p className="muted small" style={{ margin: 0 }}>لا يعرض النظام كلمات المرور الحالية لأحد: تُخزَّن مشفّرة بلا رجعة. كل إجراء هنا يُسجَّل في سجل العمليات باسمك.</p>
      {secret && <SecretDialog {...secret} onClose={() => setSecret(null)} />}
    </div>
  );
}

// ── login history ──
function LoginsPane({ d }: { d: UserDetail }) {
  const cols: LCol<UserDetail['loginEvents'][number]>[] = [
    { key: 'at', header: 'الوقت', primary: true, cell: (e) => fmtDateTime(e.at), nowrap: true },
    { key: 'ok', header: 'النتيجة', cell: (e) => (e.success ? <Badge tone="green">نجح</Badge> : <Badge tone="red">فشل</Badge>), nowrap: true },
    { key: 'reason', header: 'التفصيل', cell: (e) => (e.reason ? LOGIN_REASON[e.reason] ?? e.reason : <span className="faint">—</span>) },
    { key: 'ip', header: 'العنوان', cell: (e) => (e.ip ? <span className="ltr">{e.ip}</span> : <span className="faint">—</span>), nowrap: true },
  ];
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>آخر 20 محاولة دخول. السجل الكامل في «سجل العمليات ← سجل الدخول».</p>
      <LocalTable columns={cols} rows={d.loginEvents} rowKey={(_, i) => String(i)} emptyTitle="لا توجد محاولات دخول مسجَّلة" />
    </div>
  );
}
