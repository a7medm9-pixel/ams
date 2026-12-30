import { config } from '../env';

const secure = () => config.appUrl.startsWith('https://');

/** `__Host-` prefix (Secure, Path=/, no Domain) when served over HTTPS. */
export const sessionCookieName = () => (secure() ? '__Host-ams_session' : 'ams_session');
/** a browser remembered after the second sign-in step; it survives signing out */
export const deviceCookieName = () => (secure() ? '__Host-ams_device' : 'ams_device');
export const customerCookieName = () => (secure() ? '__Host-ams_cust' : 'ams_cust');

export function parseCookies(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setCookieHeader(name: string, value: string, expires: Date): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires.toUTCString()}${secure() ? '; Secure' : ''}`;
}
export function clearCookieHeader(name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure() ? '; Secure' : ''}`;
}
