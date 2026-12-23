import type { Queryable } from '../db';
import { loadSettings } from '../settings';
import type { AuthResult } from './service';

/** Settings the screens need for dropdowns and display; no secrets, no commercial policy internals. */
export const UI_SETTING_KEYS = [
  'company.name', 'company.tagline', 'brand.primary', 'brand.accent', 'locale.default_timezone',
  'orders.sources', 'orders.purchase_countries', 'orders.governorates', 'orders.require_deposit_to_confirm', 'orders.require_customer_consent',
  'finance.currencies', 'finance.payment_methods', 'finance.usd_decimals', 'finance.segregation_of_duties', 'finance.auto_approve_collection_on_settlement', 'logistics.carriers', 'logistics.delivery_failure_reasons',
  'labels.width_mm', 'labels.height_mm', 'labels.allow_customer_info', 'tracking.show_governorate', 'uploads.max_mb',
] as const;

export async function uiConfig(q: Queryable) {
  const s = await loadSettings(q);
  return Object.fromEntries(UI_SETTING_KEYS.map((k) => [k, s.all[k]])) as Record<(typeof UI_SETTING_KEYS)[number], unknown>;
}

/** The payload of GET /auth/me — also used by the server-rendered app layout so the first paint already knows who is signed in. */
export async function buildMe(q: Queryable, session: AuthResult) {
  const a = session.actor;
  return {
    user: { id: a.id, username: a.username, fullName: a.fullName, roles: a.roles, timezone: a.timezone, language: a.language },
    permissions: [...a.permissions].sort(),
    scopes: { warehouseIds: a.warehouseIds, shipmentIds: a.shipmentIds },
    security: {
      mfaRequired: session.mfaRequired, mfaEnrolled: session.mfaEnrolled, mfaVerified: a.mfaVerified,
      mustChangePassword: session.mustChangePassword,
      ready: !session.mustChangePassword && (!session.mfaRequired || a.mfaVerified),
    },
    config: await uiConfig(q),
  };
}
export type Me = Awaited<ReturnType<typeof buildMe>>;
