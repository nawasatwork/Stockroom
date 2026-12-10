// Turning a client IP and an email into rate-limit keys (ADR 0013).
import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';

/**
 * The part of an IP address that identifies one client for rate limiting.
 *
 * - IPv4: the whole address.
 * - IPv4 written as IPv6 ("::ffff:203.0.113.7"): the IPv4 address inside.
 * - IPv6: the first 64 bits (the "/64"). Home and mobile connections are usually given a
 *   whole /64, so one person can switch between 2^64 addresses; limiting per address would
 *   let them bypass every limit.
 */
export function rateLimitIp(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (!isIPv6(ip)) return ip;
  return `${expandIPv6(ip).slice(0, 4).join(':')}::/64`;
}

/** "2001:db8::1" → ["2001","0db8","0000","0000","0000","0000","0000","0001"]. */
function expandIPv6(ip: string): string[] {
  const withoutZone = ip.split('%')[0] ?? ip;
  const [head = '', tail = ''] = withoutZone.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = withoutZone.includes('::') && tail !== '' ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  const groups = withoutZone.includes('::')
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left;
  return groups.map((group) => group.toLowerCase().padStart(4, '0'));
}

/**
 * Emails never appear in Redis keys or logs in clear text: a short SHA-256 is enough to
 * tell accounts apart, and reveals nothing if the keys or logs are read.
 */
export function emailKey(email: string): string {
  return createHash('sha256').update(email).digest('hex').slice(0, 24);
}
