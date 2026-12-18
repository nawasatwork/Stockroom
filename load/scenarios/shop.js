// The public shop, in two parts:
//
// - browsing: 50 people at once, each opening the shop, its products, a search and the next
//   page, with a second's pause between pages. What a busy day might look like.
// - limit: after that, 50 clients asking for product lists with no pause at all, for 30
//   seconds. How many lists a second the API manages is its ceiling on this machine.
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { BASE, headers, setup } from './common.js';

const shop = `${BASE}/api/shop/${setup.slug}`;

const browsing = {
  executor: 'ramping-vus',
  exec: 'browse',
  stages: [
    { duration: '10s', target: 50 },
    { duration: '40s', target: 50 },
    { duration: '5s', target: 0 },
  ],
};
const limit = {
  executor: 'constant-vus',
  exec: 'list',
  vus: 50,
  duration: '30s',
};

// ONLY=limit runs the second part alone (load/run.mjs passes it on): for before-and-after
// comparisons, which need several runs each.
export const options = {
  scenarios:
    __ENV.ONLY === 'limit' ? { limit } : { browsing, limit: { ...limit, startTime: '60s' } },
  thresholds: {
    'http_req_failed{scenario:browsing}': ['rate<0.01'],
    'http_req_duration{scenario:browsing,page:products}': ['p(95)<500'],
    // Reported, not judged: how many lists a second, and how long they took.
    'http_reqs{scenario:limit}': ['count>=0'],
    'http_req_duration{scenario:limit}': ['p(95)>=0'],
    // Every answer that wasn't 200, by status: 0 means no answer at all (a timeout).
    'http_reqs{status:0}': ['count==0'],
    'http_reqs{status:429}': ['count==0'],
    'http_reqs{status:500}': ['count==0'],
    'http_reqs{status:503}': ['count==0'],
  },
};

const params = (vu, page) => ({ headers: headers(vu), tags: { page } });

export function browse() {
  check(http.get(shop, params(__VU, 'shop')), { 'shop 200': (r) => r.status === 200 });
  const first = http.get(`${shop}/products?limit=8`, params(__VU, 'products'));
  check(first, { 'products 200': (r) => r.status === 200 });
  sleep(1);

  check(http.get(`${shop}/products?q=mug`, params(__VU, 'products')), {
    'search 200': (r) => r.status === 200,
  });
  const cursor = first.status === 200 ? first.json('nextCursor') : null;
  if (cursor) {
    check(http.get(`${shop}/products?limit=8&cursor=${cursor}`, params(__VU, 'products')), {
      'next page 200': (r) => r.status === 200,
    });
  }
  sleep(1);
}

// Each iteration is a new made-up visitor, so the per-IP limit (120 a minute) never
// decides the result: this measures the API, not the limit.
export function list() {
  const visitor = 1000 + exec.scenario.iterationInTest;
  const res = http.get(`${shop}/products?limit=8`, params(visitor, 'products'));
  check(res, { 'list 200': (r) => r.status === 200 });
}
