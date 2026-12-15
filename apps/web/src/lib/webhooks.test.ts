import type { WebhookAttempt, WebhookEndpoint } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import { attemptText, offText, prettyJson } from './webhooks.ts';

const endpoint: WebhookEndpoint = {
  id: '1',
  url: 'https://example.com',
  events: ['order.paid'],
  enabled: true,
  disabledReason: null,
  previousSecretUntil: null,
  createdAt: '2026-12-15T00:00:00.000Z',
};
const attempt: WebhookAttempt = {
  at: '2026-12-15T00:00:00.000Z',
  durationMs: 84,
  statusCode: 500,
  error: null,
  response: '',
};

describe('offText', () => {
  it('says nothing while the endpoint is on, and why when it is off', () => {
    expect(offText(endpoint)).toBeNull();
    const off = { ...endpoint, enabled: false };
    expect(offText({ ...off, disabledReason: 'failures' })).toContain('3 deliveries in a row');
    expect(offText({ ...off, disabledReason: 'gone' })).toContain('410 Gone');
    expect(offText({ ...off, disabledReason: 'member' })).toContain('not sent later');
  });
});

describe('attemptText', () => {
  it('names the answer, or why there was none', () => {
    expect(attemptText(attempt)).toBe('HTTP 500 in 84 ms');
    const none = { ...attempt, statusCode: null, error: 'The connection was refused' };
    expect(attemptText({ ...none, durationMs: 3 })).toBe('The connection was refused in 3 ms');
    expect(attemptText({ ...none, durationMs: 0 })).toBe('The connection was refused');
  });
});

describe('prettyJson', () => {
  it('indents JSON and leaves anything else alone', () => {
    expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyJson('<html>')).toBe('<html>');
  });
});
