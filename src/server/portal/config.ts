import type { Queryable } from '../db';
import { getDb } from '../db';
import { loadSettings } from '../settings';
import { otpStatus } from './index';

/** Public company identity (login page, tracking pages). Same data as GET /public/config. */
export async function getPublicConfig(db?: Queryable) {
  db ??= await getDb();
  const s = await loadSettings(db);
  return {
    name: s.get<string>('company.name'),
    tagline: s.get<string>('company.tagline'),
    supportText: s.get<string>('company.support_text'),
    whatsappNumber: s.get<string>('company.whatsapp_number') || null,
    brand: { primary: s.get<string>('brand.primary'), accent: s.get<string>('brand.accent') },
    timezone: s.get<string>('portal.display_timezone'),
    otpAvailable: otpStatus().configured,
  };
}
