'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/ui/api';
import { Field, TextInput, Textarea } from '@/ui/forms';
import { fmtNum } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, ErrorState, Loading, MenuButton } from '@/ui/kit';
import { LocalTable, type LCol } from '@/ui/local-table';
import { Modal, useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';

export interface PermDef { key: string; module: string; label: string; sensitive?: boolean }
export interface RoleRow { id: string; key: string; name_ar: string; description: string | null; is_system: boolean; users: number; permissions: string[] }

export const groupByModule = (perms: PermDef[]): [string, PermDef[]][] => {
  const m = new Map<string, PermDef[]>();
  for (const p of perms) m.set(p.module, [...(m.get(p.module) ?? []), p]);
  return [...m.entries()];
};

export const SensitiveMark = () => (
  <span className="badge badge-gold plain" title="صلاحية حساسة: تمنح الوصول إلى أرقام مالية أو إجراءات لا رجعة فيها" style={{ marginInlineStart: '.4rem' }}>
    <Icon name="shield" size={12} /> حساسة
  </span>
);

// ───────────────────────── permission picker (checkbox matrix grouped by module) ─────────────────────────
function ModuleBox({ checked, indeterminate, onChange, label, disabled }: { checked: boolean; indeterminate: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label className="check" style={{ fontWeight: 700 }}>
      <input ref={ref} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

export function PermissionPicker({
  perms, value, onChange, readOnly, canGrant,
}: { perms: PermDef[]; value: ReadonlySet<string>; onChange: (next: Set<string>) => void; readOnly?: boolean; canGrant: (key: string) => boolean }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const t = q.trim().toLowerCase();
    const list = t ? perms.filter((p) => p.label.toLowerCase().includes(t) || p.key.includes(t) || p.module.includes(t)) : perms;
    return groupByModule(list);
  }, [perms, q]);
  // a permission can be switched on only by someone who holds it; switching OFF is always allowed
  const toggleable = (p: PermDef) => !readOnly && (value.has(p.key) || canGrant(p.key));
  const toggle = (key: string, on: boolean) => {
    const n = new Set(value);
    if (on) n.add(key);
    else n.delete(key);
    onChange(n);
  };
  return (
    <div className="stack-sm">
      <div className="row">
        <TextInput value={q} onChange={setQ} placeholder="ابحث في الصلاحيات…" aria-label="بحث في الصلاحيات" style={{ maxWidth: 320 }} />
        <span className="muted small">{fmtNum(value.size)} من {fmtNum(perms.length)} صلاحية مفعّلة</span>
      </div>
      <div style={{ maxHeight: '52vh', overflow: 'auto', border: '1px solid var(--line)', borderRadius: 'var(--radius)' }}>
        {groups.length === 0 && <div className="muted" style={{ padding: '1rem' }}>لا توجد صلاحية مطابقة</div>}
        {groups.map(([module, list]) => {
          const on = list.filter((p) => value.has(p.key)).length;
          const mod = list.filter(toggleable);
          return (
            <div key={module} style={{ borderBottom: '1px solid var(--line)' }}>
              <div style={{ padding: '.6rem .9rem', background: 'var(--bg)', display: 'flex', justifyContent: 'space-between', gap: '1rem', alignItems: 'center' }}>
                <ModuleBox
                  label={module}
                  checked={on === list.length}
                  indeterminate={on > 0 && on < list.length}
                  disabled={readOnly || mod.length === 0}
                  onChange={(v) => {
                    const n = new Set(value);
                    for (const p of mod) {
                      if (v) n.add(p.key);
                      else n.delete(p.key);
                    }
                    onChange(n);
                  }}
                />
                <span className="tiny muted">{fmtNum(on)} / {fmtNum(list.length)}</span>
              </div>
              <div style={{ padding: '.4rem .9rem .6rem', display: 'grid', gap: '.1rem .8rem', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
                {list.map((p) => (
                  <label key={p.key} className="check" title={!toggleable(p) && !readOnly ? 'لا تملك هذه الصلاحية، فلا يمكنك منحها' : p.key} style={{ opacity: !toggleable(p) && !value.has(p.key) ? 0.5 : 1 }}>
                    <input type="checkbox" checked={value.has(p.key)} disabled={!toggleable(p)} onChange={(e) => toggle(p.key, e.target.checked)} />
                    <span>
                      {p.label}
                      {p.sensitive && <SensitiveMark />}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ───────────────────────── role editor ─────────────────────────
function RoleDialog({ role, perms, canManage, onClose, onSaved }: { role: RoleRow | 'new'; perms: PermDef[]; canManage: boolean; onClose: () => void; onSaved: () => void }) {
  const s = useSession();
  const toast = useToast();
  const { confirm } = useConfirm();
  const isNew = role === 'new';
  const r = isNew ? null : role;
  const locked = r?.key === 'admin';
  const readOnly = !canManage || locked;
  const [name, setName] = useState(r?.name_ar ?? '');
  const [key, setKey] = useState(r?.key ?? '');
  const [desc, setDesc] = useState(r?.description ?? '');
  const [sel, setSel] = useState<Set<string>>(new Set(r?.permissions ?? []));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const changed = isNew || name !== (r?.name_ar ?? '') || desc !== (r?.description ?? '') || sel.size !== r!.permissions.length || r!.permissions.some((p) => !sel.has(p));

  async function save() {
    setErr(null);
    if (name.trim().length < 2) return setErr('اكتب اسم الدور (حرفان على الأقل)');
    if (isNew && !/^[a-z][a-z0-9_]{1,30}$/.test(key)) return setErr('مفتاح الدور: أحرف إنجليزية صغيرة وأرقام و _ (يبدأ بحرف)');
    setBusy(true);
    try {
      const body = { key: isNew ? key : r!.key, name: name.trim(), description: desc.trim() || undefined, permissions: [...sel] };
      if (isNew) await api.post('/roles', body);
      else await api.put(`/roles/${r!.key}`, body);
      toast.ok(isNew ? 'أُنشئ الدور' : 'حُفظت صلاحيات الدور');
      onSaved();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر الحفظ');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!r) return;
    const ok = await confirm({ title: `حذف الدور «${r.name_ar}»`, message: 'يُحذف الدور نهائياً. لا يمكن حذف دور مُسنَد لموظفين.', confirmLabel: 'حذف الدور', danger: true });
    if (!ok) return;
    setBusy(true);
    try {
      await api.del(`/roles/${r.key}`, { key: r.key });
      toast.ok('حُذف الدور');
      onSaved();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر الحذف');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      persistent={busy}
      title={isNew ? 'دور جديد' : readOnly ? `صلاحيات الدور: ${r!.name_ar}` : `تعديل الدور: ${r!.name_ar}`}
      footer={
        <>
          {!readOnly && (
            <button type="button" className="btn btn-primary" disabled={busy || !changed} onClick={save}>
              {isNew ? 'إنشاء الدور' : 'حفظ الصلاحيات'}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {readOnly ? 'إغلاق' : 'إلغاء'}
          </button>
          {!readOnly && r && !r.is_system && (
            <button type="button" className="btn btn-danger" style={{ marginInlineStart: 'auto' }} disabled={busy || r.users > 0} title={r.users > 0 ? 'الدور مُسنَد لموظفين' : undefined} onClick={remove}>
              <Icon name="trash" size={16} /> حذف الدور
            </button>
          )}
        </>
      }
    >
      <div className="stack">
        {err && <div className="form-error" role="alert">{err}</div>}
        {locked && <Alert tone="info">دور الإدارة يملك كل الصلاحيات دائماً ولا يمكن تعديله، حتى لا يفقد النظام آخر جهة قادرة على إدارته.</Alert>}
        {!canManage && !locked && <Alert tone="info">لديك صلاحية الاطلاع فقط. تعديل الأدوار يحتاج صلاحية «إدارة الأدوار والصلاحيات».</Alert>}
        <div className="form-grid">
          <Field label="اسم الدور" required>
            <TextInput value={name} onChange={setName} disabled={readOnly} maxLength={80} />
          </Field>
          <Field label="مفتاح الدور" hint={isNew ? 'إنجليزي صغير، لا يتغير لاحقاً' : undefined} required={isNew}>
            <TextInput value={key} onChange={(v) => setKey(v.toLowerCase())} ltr disabled={!isNew} maxLength={31} placeholder="مثال: hr_assistant" />
          </Field>
          <Field label="وصف مختصر" className="span-2">
            <Textarea value={desc} onChange={setDesc} rows={2} disabled={readOnly} maxLength={300} />
          </Field>
        </div>
        {!isNew && !readOnly && r!.users > 0 && (
          <Alert tone="warn">هذا الدور مُسنَد إلى {fmtNum(r!.users)} موظف. عند الحفظ تُنهى جلساتهم الحالية ليسري التغيير فوراً، فيُطلب منهم تسجيل الدخول من جديد.</Alert>
        )}
        {!readOnly && <p className="muted small" style={{ margin: 0 }}>يمكنك تفعيل الصلاحيات التي تملكها أنت فقط. الصلاحيات الحساسة (<SensitiveMark />) تمنح الوصول إلى أرقام مالية أو إجراءات لا يمكن التراجع عنها، فامنحها بحذر.</p>}
        <PermissionPicker perms={perms} value={locked ? new Set(perms.map((p) => p.key)) : sel} onChange={setSel} readOnly={readOnly} canGrant={(k) => s.can(k)} />
      </div>
    </Modal>
  );
}

// ───────────────────────── roles tab ─────────────────────────
export function RolesTab({ canManage }: { canManage: boolean }) {
  const roles = useApi<RoleRow[]>('/roles');
  const perms = useApi<PermDef[]>('/permissions');
  const dlg = useDisclosure<RoleRow | 'new'>();

  if (roles.error) return <ErrorState error={roles.error} onRetry={roles.reload} />;
  if (perms.error) return <ErrorState error={perms.error} onRetry={perms.reload} />;
  if (!roles.data || !perms.data) return <Loading />;
  const total = perms.data.length;

  const cols: LCol<RoleRow>[] = [
    {
      key: 'name', header: 'الدور', primary: true, sort: (r) => r.name_ar,
      cell: (r) => (
        <div>
          <b>{r.name_ar}</b> <span className="ltr faint tiny">{r.key}</span>
          {r.description && <div className="muted tiny">{r.description}</div>}
        </div>
      ),
    },
    { key: 'type', header: 'النوع', cell: (r) => (r.is_system ? <Badge tone="gray">أساسي</Badge> : <Badge tone="gold">مخصّص</Badge>), sort: (r) => (r.is_system ? 0 : 1), nowrap: true },
    { key: 'users', header: 'الموظفون', cell: (r) => fmtNum(r.users), sort: (r) => r.users, align: 'end', nowrap: true },
    { key: 'perms', header: 'الصلاحيات', cell: (r) => <span className="num">{fmtNum(r.key === 'admin' ? total : r.permissions.length)} / {fmtNum(total)}</span>, sort: (r) => r.permissions.length, align: 'end', nowrap: true },
    {
      key: 'actions', header: '', align: 'end', label: 'إجراءات',
      cell: (r) => (
        <div onClick={(e) => e.stopPropagation()}>
          <MenuButton
            label="خيارات الدور"
            small
            iconOnly
            align="start"
            items={[{ label: canManage && r.key !== 'admin' ? 'تعديل الصلاحيات' : 'عرض الصلاحيات', icon: canManage && r.key !== 'admin' ? 'edit' : 'eye', onClick: () => dlg.open(r) }]}
          />
        </div>
      ),
    },
  ];

  return (
    <>
      <Card
        title="الأدوار"
        pad={false}
        actions={
          canManage ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => dlg.open('new')}>
              <Icon name="plus" size={16} /> دور جديد
            </button>
          ) : undefined
        }
      >
        <LocalTable columns={cols} rows={roles.data} rowKey={(r) => r.key} onRowClick={(r) => dlg.open(r)} defaultSort={{ key: 'type', dir: 'asc' }} emptyTitle="لا توجد أدوار" />
      </Card>
      <p className="muted small" style={{ marginTop: '.75rem' }}>
        الأدوار الأساسية جاهزة لعمل الشركة ويمكن تعديل صلاحياتها، ويمكنك إنشاء أدوار مخصّصة. يمكن استثناء صلاحية لموظف بعينه (سماح أو منع) من ملفه الشخصي؛ والمنع يغلب السماح دائماً.
      </p>
      {dlg.value && <RoleDialog role={dlg.value} perms={perms.data} canManage={canManage} onClose={dlg.close} onSaved={roles.reload} />}
    </>
  );
}

// ───────────────────────── read-only roles × permissions matrix ─────────────────────────
export function MatrixTab() {
  const roles = useApi<RoleRow[]>('/roles');
  const perms = useApi<PermDef[]>('/permissions');
  if (roles.error) return <ErrorState error={roles.error} onRetry={roles.reload} />;
  if (!roles.data || !perms.data) return <Loading />;
  const rs = [...roles.data].sort((a, b) => Number(b.is_system) - Number(a.is_system) || a.name_ar.localeCompare(b.name_ar, 'ar'));
  const has = (r: RoleRow, k: string) => r.key === 'admin' || r.permissions.includes(k);
  const sticky = { position: 'sticky', insetInlineStart: 0, background: 'var(--surface)', zIndex: 1 } as const;
  return (
    <Card title="مصفوفة الصلاحيات حسب الدور" pad={false}>
      <p className="muted small" style={{ margin: 0, padding: '.75rem 1rem 0' }}>للاطلاع والمراجعة فقط. التعديل من تبويب «الأدوار».</p>
      <div className="table-wrap" style={{ maxHeight: '70vh' }}>
        <table className="table" style={{ minWidth: 560 }}>
          <thead>
            <tr>
              <th style={{ ...sticky, zIndex: 2 }}>الصلاحية</th>
              {rs.map((r) => (
                <th key={r.key} className="center" style={{ whiteSpace: 'nowrap' }}>{r.name_ar}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {groupByModule(perms.data).map(([module, list]) => (
              <MatrixGroup key={module} module={module} list={list} rs={rs} has={has} sticky={sticky} />
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function MatrixGroup({ module, list, rs, has, sticky }: { module: string; list: PermDef[]; rs: RoleRow[]; has: (r: RoleRow, k: string) => boolean; sticky: React.CSSProperties }) {
  return (
    <>
      <tr>
        <td colSpan={rs.length + 1} style={{ background: 'var(--bg)', fontWeight: 700, color: 'var(--navy)' }}>{module}</td>
      </tr>
      {list.map((p) => (
        <tr key={p.key}>
          <td style={sticky}>
            {p.label}
            {p.sensitive && <SensitiveMark />}
          </td>
          {rs.map((r) => (
            <td key={r.key} className="center">
              {has(r, p.key) ? <span style={{ color: 'var(--green)' }} role="img" aria-label="مسموح"><Icon name="check" size={16} /></span> : <span className="faint" aria-label="غير مسموح">·</span>}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
