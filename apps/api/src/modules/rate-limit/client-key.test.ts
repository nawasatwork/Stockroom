import { describe, expect, it } from 'vitest';
import { emailKey, rateLimitIp } from './client-key.ts';

describe('rateLimitIp', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:abcd:12:1:2:3:4', '2001:0db8:abcd:0012::/64'],
    ['2001:db8:abcd:12::9', '2001:0db8:abcd:0012::/64'],
    ['2001:DB8:ABCD:12:ffff:ffff:ffff:ffff', '2001:0db8:abcd:0012::/64'],
    ['2001:db8::1', '2001:0db8:0000:0000::/64'],
    ['::1', '0000:0000:0000:0000::/64'],
    ['fe80::1%eth0', 'fe80:0000:0000:0000::/64'],
  ])('%s → %s', (ip, expected) => {
    expect(rateLimitIp(ip)).toBe(expected);
  });

  it('puts every address of one /64 under one key', () => {
    const a = rateLimitIp('2001:db8:1:2:aaaa::1');
    const b = rateLimitIp('2001:db8:1:2:bbbb:cccc:dddd:eeee');
    expect(a).toBe(b);
    expect(rateLimitIp('2001:db8:1:3::1')).not.toBe(a);
  });
});

describe('emailKey', () => {
  it('is stable, short and does not contain the email', () => {
    expect(emailKey('alice@shop.example')).toBe(emailKey('alice@shop.example'));
    expect(emailKey('alice@shop.example')).toMatch(/^[0-9a-f]{24}$/);
    expect(emailKey('alice@shop.example')).not.toBe(emailKey('bob@shop.example'));
  });
});
