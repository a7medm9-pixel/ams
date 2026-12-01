/** Only same-site relative paths are accepted as a post-login destination (no open redirect). */
export function safeNext(v: string | string[] | undefined | null, fallback = '/app/dashboard'): string {
  const s = Array.isArray(v) ? v[0] : v;
  if (!s || typeof s !== 'string') return fallback;
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || /[\u0000-\u001f]/.test(s)) return fallback;
  return s;
}
