import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';
import { badRequest } from './errors';

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXT_ARABIC_INDIC = '۰۱۲۳۴۵۶۷۸۹';

/** Arabic-Indic digits → Latin, strips everything but digits and '+'. */
export function cleanPhoneInput(raw: string): string {
  return raw
    .replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(EXT_ARABIC_INDIC.indexOf(d)))
    .replace(/[^\d+]/g, '')
    .replace(/^00/, '+');
}

/** Unified E.164 form (e.g. +963933123456) or null when the number is not valid. Local numbers default to Syria. */
export function normalizePhone(raw: string, defaultCountry: CountryCode = 'SY'): string | null {
  const cleaned = cleanPhoneInput(raw);
  if (!cleaned) return null;
  const p = parsePhoneNumberFromString(cleaned, defaultCountry);
  return p && p.isValid() ? p.number : null;
}

/** wa.me expects digits only (no '+'). */
export const waDigits = (e164: string) => e164.replace(/^\+/, '');

/** Same as normalizePhone but rejects invalid numbers with a user-facing error (never silently drops input). */
export function requirePhone(raw: string, defaultCountry: CountryCode = 'SY'): string {
  const n = normalizePhone(raw, defaultCountry);
  if (!n) throw badRequest('INVALID_PHONE', 'رقم الهاتف غير صالح');
  return n;
}

/**
 * LIKE pattern for a phone fragment typed the way people say numbers ("0933 123 456", "+963 933…", Arabic-Indic digits).
 * Stored numbers are E.164 (+963933123456), so the national leading zero and the country code are dropped before matching.
 * Returns null when the text has too few digits to be a phone fragment (so a name search never matches every number).
 */
export function phoneSearchPattern(raw: string): string | null {
  const digits = cleanPhoneInput(raw).replace(/\D/g, '');
  if (digits.length < 3) return null;
  const local = digits.replace(/^(00)?963/, '').replace(/^0+/, '');
  // «00034» is an order number: without its zeros it would match any phone that has a 34 in it
  if (local.length < 3 && !/^0[1-9]\d$/.test(digits)) return null;
  return `%${local}%`;
}
