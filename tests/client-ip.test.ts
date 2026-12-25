import { describe, expect, it } from 'vitest';
import { clientIp } from '@/server/ratelimit';

describe('the visitor address behind a proxy', () => {
  const h = (x: Record<string, string>) => new Headers(x);
  it('is unknown unless the proxy is trusted', () => {
    expect(clientIp(h({ 'x-forwarded-for': '1.1.1.1', 'cf-connecting-ip': '2.2.2.2' }), false, 'cf-connecting-ip')).toBe('unknown');
  });
  it('reads the header the host sets, so a forged X-Forwarded-For changes nothing', () => {
    expect(clientIp(h({ 'x-forwarded-for': '6.6.6.6, 2.2.2.2', 'cf-connecting-ip': '2.2.2.2' }), true, 'cf-connecting-ip')).toBe('2.2.2.2');
  });
  it('without such a header: the first address, which our own proxy replaces', () => {
    expect(clientIp(h({ 'x-forwarded-for': '2.2.2.2, 10.0.0.1' }), true, '')).toBe('2.2.2.2');
    expect(clientIp(h({ 'x-forwarded-for': '2.2.2.2', 'cf-connecting-ip': '6.6.6.6' }), true, '')).toBe('2.2.2.2');
  });
});
