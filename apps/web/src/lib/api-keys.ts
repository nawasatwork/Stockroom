// Words and small decisions for the API keys page (ADR 0027).
import type { ApiKey, ApiScope } from '@stockroom/shared';

export const SCOPE_LABELS: Record<ApiScope, { label: string; hint: string }> = {
  'products:read': { label: 'Read products', hint: 'Names, prices and stock' },
  'products:write': { label: 'Change products', hint: 'Add and edit products, prices and stock' },
  'orders:read': {
    label: 'Read orders',
    hint: "Includes your customers' names and email addresses",
  },
  'orders:write': {
    label: 'Change orders',
    hint: 'Place orders, and mark them paid, fulfilled or cancelled; never refund',
  },
};

/** For the select; '' is never. */
export function expiryLabel(days: number | null): string {
  if (days === null) return 'Never';
  return days === 365 ? 'In a year' : `In ${String(days)} days`;
}

const SOON_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether a key works, and whether someone should think about replacing it. */
export function keyStatus(
  { expiresAt }: Pick<ApiKey, 'expiresAt'>,
  now = Date.now(),
): 'active' | 'soon' | 'expired' {
  if (expiresAt === null) return 'active';
  const left = Date.parse(expiresAt) - now;
  if (left <= 0) return 'expired';
  return left <= SOON_MS ? 'soon' : 'active';
}

/** A first request to try. (Windows PowerShell needs `curl.exe`: docs/API.md says so.) */
export function curlExample(secret: string, origin: string): string {
  return `curl -H "Authorization: Bearer ${secret}" ${origin}/api/v1/shop`;
}
