import { describe, expect, it } from 'vitest';
import { looksLikeOrderRef } from '@/lib/tracking-code';

describe('looksLikeOrderRef', () => {
  it('recognises order numbers typed into the tracking box', () => {
    for (const v of ['ORD-2026-00034', ' ord-2026-34 ', 'ORD - 2026 - 00001']) expect(looksLikeOrderRef(v)).toBe(true);
  });
  it('does not flag real tracking codes or links', () => {
    for (const v of ['ABCDE-12345-FGHJK-67890-MNPQR-S', 'ABCDE12345FGHJK67890MNPQRS', 'https://x.test/track/ABCDE-12345-FGHJK-67890-MNPQR-S', '']) expect(looksLikeOrderRef(v)).toBe(false);
  });
});
