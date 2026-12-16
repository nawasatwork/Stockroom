import { describe, expect, it } from 'vitest';
import { describe as describeEvent } from '../pages/org/audit-page.tsx';
import { curlExample, expiryLabel, keyStatus } from './api-keys.ts';

describe('API key texts', () => {
  it('says whether a key works, and warns a week before it stops', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    const status = (expiresAt: string | null) => keyStatus({ expiresAt }, now);
    expect(status(null)).toBe('active');
    expect(status('2026-12-24T12:00:00Z')).toBe('active');
    expect(status('2026-12-23T12:00:00Z')).toBe('soon');
    expect(status('2026-12-16T12:00:00Z')).toBe('expired');
  });

  it('names the choices for the expiry date', () => {
    expect([30, 90, 365, null].map(expiryLabel)).toEqual([
      'In 30 days',
      'In 90 days',
      'In a year',
      'Never',
    ]);
  });

  it('gives a request to try', () => {
    expect(curlExample('srk_x', 'https://shop.example')).toBe(
      'curl -H "Authorization: Bearer srk_x" https://shop.example/api/v1/shop',
    );
  });

  it('has a line for the audit log', () => {
    const event = (action: string) => ({
      id: '1',
      action,
      actor: null,
      targetType: 'apiKey',
      targetId: '2',
      ip: '',
      meta: { name: 'Warehouse', prefix: 'srk_ab12' },
      at: '2026-12-16T12:00:00.000Z',
    });
    expect(describeEvent(event('api_key.created'))).toBe(
      'made the API key "Warehouse" (srk_ab12…)',
    );
    expect(describeEvent(event('api_key.revoked'))).toBe(
      'revoked the API key "Warehouse" (srk_ab12…)',
    );
  });
});
