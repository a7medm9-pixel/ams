import { badRequest } from '../errors';
import { assertCan, audit, inTx, reader, type Ctx } from '../ctx';
import type { Queryable } from '../db';
import { SETTING_BY_KEY, SETTING_DEFS, type SettingKey } from './registry';

export type SettingsMap = { get<T = any>(key: SettingKey): T };

export async function loadSettings(q: Queryable): Promise<SettingsMap & { all: Record<string, unknown> }> {
  const rows = (await q.query<{ key: string; value: unknown }>('SELECT key, value FROM settings')).rows;
  const over = new Map(rows.map((r) => [r.key, r.value]));
  const all: Record<string, unknown> = {};
  for (const d of SETTING_DEFS) {
    const raw = over.has(d.key) ? over.get(d.key) : d.default;
    const parsed = d.schema.safeParse(raw);
    all[d.key] = parsed.success ? parsed.data : d.default; // a corrupt override never breaks the app
  }
  return { all, get: <T,>(key: SettingKey) => all[key] as T };
}

export async function getSetting<T = any>(q: Queryable, key: SettingKey): Promise<T> {
  return (await loadSettings(q)).get<T>(key);
}

/** Settings that change what the system reveals or how money is rounded: a change must say WHY (kept in the audit trail). */
function assertReason(d: { sensitive?: boolean; label: string }, reason?: string) {
  if (d.sensitive && (reason ?? '').trim().length < 3) throw badRequest('REASON_REQUIRED', `اذكر سبب تعديل «${d.label}» — هذا إعداد حسّاس ويُسجَّل سببه في سجل العمليات`);
}

export async function setSetting(ctx: Ctx, key: string, value: unknown, reason?: string) {
  assertCan(ctx, 'settings.manage');
  const d = SETTING_BY_KEY.get(key);
  if (!d) throw badRequest('UNKNOWN_SETTING', `إعداد غير معروف: ${key}`);
  const parsed = d.schema.safeParse(value);
  if (!parsed.success) throw badRequest('INVALID_SETTING', 'قيمة غير صالحة لهذا الإعداد', parsed.error.issues);
  assertReason(d, reason);
  return inTx(ctx, async (tx, c) => {
    const before = (await loadSettings(tx)).all[key];
    await tx.query(
      `INSERT INTO settings(key, value, updated_by) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(parsed.data), c.actor?.id ?? null],
    );
    // every policy change is traceable (who, when, from what to what); the reason is optional
    await audit(c, { action: 'setting.change', entityType: 'settings', entityId: key, before, after: parsed.data, reason });
    return parsed.data;
  });
}

export async function resetSetting(ctx: Ctx, key: string, reason?: string) {
  assertCan(ctx, 'settings.manage');
  const d = SETTING_BY_KEY.get(key);
  if (!d) throw badRequest('UNKNOWN_SETTING', `إعداد غير معروف: ${key}`);
  assertReason(d, reason);
  await inTx(ctx, async (tx, c) => {
    const before = (await loadSettings(tx)).all[key];
    await tx.query('DELETE FROM settings WHERE key = $1', [key]);
    await audit(c, { action: 'setting.reset', entityType: 'settings', entityId: key, before, after: d.default, reason });
  });
}

export async function listSettingsForAdmin(ctx: Ctx) {
  assertCan(ctx, 'settings.manage');
  const s = await loadSettings(reader(ctx));
  const over = new Map(
    (
      await reader(ctx).query<{ key: string; updated_at: string; updated_by_name: string | null }>(
        'SELECT s.key, s.updated_at, u.full_name AS updated_by_name FROM settings s LEFT JOIN users u ON u.id = s.updated_by',
      )
    ).rows.map((r) => [r.key, r]),
  );
  return SETTING_DEFS.map((d) => ({
    key: d.key,
    group: d.group,
    label: d.label,
    description: (d as any).description as string | undefined,
    type: d.type,
    options: (d as any).options as string[] | undefined,
    value: s.all[d.key],
    default: d.default,
    overridden: over.has(d.key),
    sensitive: !!(d as { sensitive?: boolean }).sensitive,
    // numeric bounds come straight from the validation schema so the screen can show and pre-check them
    ...(d.type === 'number' ? { min: (d.schema as any).minValue ?? null, max: (d.schema as any).maxValue ?? null, integer: !!(d.schema as any).isInt } : {}),
    updatedAt: over.get(d.key)?.updated_at ?? null,
    updatedByName: over.get(d.key)?.updated_by_name ?? null,
  }));
}
