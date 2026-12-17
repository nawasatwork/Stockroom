import { describe, expect, it } from 'vitest';
import {
  allowedEvent,
  createReportLimit,
  ERRORS_REMEMBERED,
  redactText,
  SAME_ERROR_PER_HOUR,
} from './error-reports.ts';

describe('redactText', () => {
  it.each([
    [
      'E11000 duplicate key error collection: stockroom.users index: email_1 dup key: { email: "grace@example.com" }',
      'E11000 duplicate key error collection: stockroom.users index: email_1 dup key: { email: [text] }',
    ],
    [
      'Cast to ObjectId failed for value "Grace \\"G\\" Hopper" (type string)',
      'Cast to ObjectId failed for value [text] (type string)',
    ],
    ['Unexpected token, "{ customer: Gra', 'Unexpected token, [text]'],
    ['connect to mongodb+srv://user:pa55@db.example/x failed', 'connect to [address] failed'],
    ['no mail to grace@example.com, sorry', 'no mail to [email], sorry'],
    ['bad key srk_4fQ8zL2mN7vX1cR9tY3w', 'bad key [secret]'],
    ['order 6b211bc414ce2de3a1784dfb missing', 'order [secret] missing'],
    ['connect ECONNREFUSED 10.0.0.5:27017', 'connect ECONNREFUSED [ip]:27017'],
    ['from 2001:db8::ff00:42:8329 refused', 'from [ip] refused'],
  ])('%s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it('leaves what helps to find the bug', () => {
    const text = "MongoServerSelectionError: Cannot read properties of undefined (reading 'lines')";
    expect(redactText(text)).toBe(text);
  });

  it('keeps long messages short', () => {
    expect(redactText('word '.repeat(1000))).toHaveLength(500);
  });
});

describe('allowedEvent', () => {
  it('keeps only what is listed, whatever else the SDK adds', () => {
    const event = {
      event_id: 'e1',
      platform: 'node',
      server_name: 'my-computer',
      user: { ip_address: '1.2.3.4' },
      request: { url: 'https://x.example/?token=abc', cookies: { sid: 'abc' } },
      extra: { body: 'secret' },
      tags: { unknown: 'grace@example.com' },
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'bad "Grace"',
            stacktrace: {
              frames: [
                {
                  filename: 'https://x.example/a.js?token=abc',
                  function: 'f',
                  lineno: 1,
                  vars: { password: 'hunter2' },
                  context_line: 'const password = "hunter2"',
                },
              ],
            },
          },
        ],
      },
    };
    expect(allowedEvent(event, { route: 'GET /api/me' })).toEqual({
      type: undefined,
      event_id: 'e1',
      platform: 'node',
      tags: { route: 'GET /api/me' },
      exception: {
        values: [
          {
            type: 'TypeError',
            value: 'bad [text]',
            stacktrace: {
              frames: [{ filename: 'https://x.example/a.js', function: 'f', lineno: 1 }],
            },
          },
        ],
      },
    });
  });
});

describe('createReportLimit', () => {
  const errorAt = (message: string) =>
    Object.assign(new Error(message), { stack: `Error: ${message}\n    at f (a.ts:1:1)` });

  it('sends the same error 10 times an hour, whoever it happened to', () => {
    let now = 0;
    const mayReport = createReportLimit(() => now);
    const sent = Array.from({ length: 50 }, (_, i) =>
      mayReport(errorAt(`no mail to person${String(i)}@example.com`)),
    ).filter(Boolean);
    expect(sent).toHaveLength(SAME_ERROR_PER_HOUR);
    expect(mayReport(errorAt('something else'))).toBe(true);
    now += 60 * 60 * 1000;
    expect(mayReport(errorAt('no mail to grace@example.com'))).toBe(true);
  });

  it('stops after many different ones', () => {
    const mayReport = createReportLimit(() => 0);
    const sent = Array.from({ length: 500 }, (_, i) => mayReport(errorAt(`e${String(i)}`)));
    expect(sent.filter(Boolean)).toHaveLength(ERRORS_REMEMBERED);
  });
});
