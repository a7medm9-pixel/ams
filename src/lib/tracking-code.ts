/** Tracking codes are 26 characters of Crockford base32, shown in groups of five. Pure helpers shared by the server and the public pages. */
export const TRACKING_CODE_LENGTH = 26;

/** Normalise user-typed tracking codes: case, separators and the usual look-alike letters. */
export function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
}

export const groupCode = (normalized: string) => normalized.match(/.{1,5}/g)?.join('-') ?? normalized;

/** Accepts a pasted code or a whole tracking link and returns the code part (possibly incomplete) — never throws. */
export function codeFromInput(raw: string): string {
  const link = /\/track\/([^/?#\s]+)/.exec(raw);
  return normalizeCode(link ? decodeURIComponentSafe(link[1]) : raw);
}
const decodeURIComponentSafe = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
