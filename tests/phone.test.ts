import { describe, expect, it } from 'vitest';
import { normalizePhone, phoneSearchPattern } from '@/server/phone';

describe('phone search pattern: people type numbers the way they say them', () => {
  const stored = '+963933123456';
  const matches = (q: string) => {
    const p = phoneSearchPattern(q);
    if (!p) return false;
    const re = new RegExp('^' + p.replace(/%/g, '.*') + '$');
    return re.test(stored);
  };
  it('finds the E.164 number from local, international, spaced and Arabic-Indic input', () => {
    for (const q of ['0933123456', '0933 123 456', '933123456', '+963933123456', '00963933123456', '963 933 123 456', '٠٩٣٣١٢٣٤٥٦', '933', '0933-12']) expect(matches(q), q).toBe(true);
    expect(normalizePhone('0933123456')).toBe(stored);
  });
  it('does not match other numbers, and names or very short input never turn into a match-everything pattern', () => {
    for (const q of ['0944123456', '933124', 'ليلى', 'ab', '9', '']) expect(matches(q), q).toBe(false);
    expect(phoneSearchPattern('ليلى')).toBeNull();
    expect(phoneSearchPattern('12')).toBeNull();
  });
  it('keeps foreign numbers searchable', () => {
    const p = phoneSearchPattern('00971501234567')!;
    expect('+971501234567'.match(new RegExp('^' + p.replace(/%/g, '.*') + '$'))).not.toBeNull();
  });
});
