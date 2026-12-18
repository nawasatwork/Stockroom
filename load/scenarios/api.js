// The public API at its limit: one key sends two requests a second for just under a
// minute (118 in all), against a limit of 60 in any 60 seconds (ADR 0028). Every fourth is
// an order, with its own Idempotency-Key. Exactly 60 may get through; the rest must get a
// quick 429 with Retry-After, without touching the database (the block list).
import { check } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { BASE, setup } from './common.js';

const allowed = new Counter('api_allowed');
const limited = new Counter('api_limited');
const unexpected = new Counter('unexpected_answers');
const limitedTime = new Trend('api_limited_duration', true);

export const options = {
  scenarios: {
    one_key: {
      executor: 'constant-arrival-rate',
      rate: 2,
      timeUnit: '1s',
      duration: '59s',
      preAllocatedVUs: 4,
    },
  },
  thresholds: {
    api_allowed: ['count==60'],
    unexpected_answers: ['count==0'],
    api_limited_duration: ['p(95)<50'],
  },
};

export default function () {
  const n = exec.scenario.iterationInTest;
  const params = {
    headers: { Authorization: `Bearer ${setup.apiKey}`, 'Content-Type': 'application/json' },
    responseCallback: http.expectedStatuses(200, 201, 429),
  };
  let res;
  if (n % 4 === 3) {
    const variantId = setup.variantIds[n % setup.variantIds.length];
    params.headers['Idempotency-Key'] = `load-${__VU}-${n}-${Date.now()}`;
    const body = JSON.stringify({
      customer: { name: `API customer ${n}` },
      lines: [{ variantId, quantity: 1 }],
    });
    res = http.post(`${BASE}/api/v1/orders`, body, params);
  } else {
    res = http.get(`${BASE}/api/v1/products?limit=20`, params);
  }

  if (res.status === 200 || res.status === 201) allowed.add(1);
  else if (res.status === 429) {
    limited.add(1);
    limitedTime.add(res.timings.duration);
  } else {
    unexpected.add(1);
    console.warn(`Unexpected ${String(res.status)} for request ${String(n)}: ${String(res.body)}`);
  }
  check(res, {
    'a 429 says when to retry': (r) => r.status !== 429 || Number(r.headers['Retry-After']) > 0,
  });
}
