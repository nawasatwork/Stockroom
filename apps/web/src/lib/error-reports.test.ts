import { describe, expect, it, vi } from 'vitest';
import { ApiError, UserFacingError } from './api-error.ts';
import { createErrorReporter, isWorthReporting, routePattern } from './error-reports.ts';

const dsn = 'https://key@o1.ingest.de.sentry.io/1';
const route = () => '/orgs/:orgId/orders';
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('isWorthReporting', () => {
  it.each([
    [new TypeError("Cannot read properties of undefined (reading 'id')"), true],
    [new TypeError('Failed to fetch dynamically imported module: https://x/a.js'), true],
    [new TypeError('Failed to fetch'), false],
    [new ApiError(500, undefined), false],
    [new UserFacingError('The file is too large.'), false],
    [new DOMException('Stopped', 'AbortError'), false],
    ['just text', false],
  ])('%s: %s', (error, expected) => {
    expect(isWorthReporting(error)).toBe(expected);
  });
});

describe('createErrorReporter', () => {
  it('loads the SDK at the first error, and sends each error once', async () => {
    const send = vi.fn();
    const load = vi.fn(() => Promise.resolve(send));
    const report = createErrorReporter({ dsn, route }, load);
    expect(load).not.toHaveBeenCalled();
    const error = new Error('boom');
    report(error);
    report(error);
    report(new Error('another'));
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual([
      [error, { route: '/orgs/:orgId/orders' }],
      [new Error('another'), { route: '/orgs/:orgId/orders' }],
    ]);
  });

  it('does nothing without an address', () => {
    const load = vi.fn();
    createErrorReporter({ dsn: undefined, route }, load)(new Error('boom'));
    expect(load).not.toHaveBeenCalled();
  });

  it('stays quiet when the SDK is blocked, and tries again at the next error', async () => {
    const load = vi.fn(() => Promise.reject(new Error('blocked')));
    const report = createErrorReporter({ dsn, route }, load);
    report(new Error('one'));
    await settle();
    report(new Error('two'));
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('routePattern', () => {
  it('names the page without the ids in its address', () => {
    const matches = [
      { route: { path: '/' } },
      { route: {} },
      { route: { path: 'orgs/:orgId' } },
      { route: { path: 'orders/:orderId' } },
    ];
    expect(routePattern(matches)).toBe('/orgs/:orgId/orders/:orderId');
    expect(routePattern([])).toBe('/');
  });
});
