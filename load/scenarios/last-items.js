// Many buyers, few items: 100 people press "buy" on a teapot with 5 left, all within a
// moment. Exactly 5 orders may be placed; everyone else must hear "not enough stock".
// Overselling is the failure this test exists for (ADR 0004).
import { check } from 'k6';
import http from 'k6/http';
import { Counter } from 'k6/metrics';
import { BASE, headers, setup } from './common.js';

const placed = new Counter('orders_placed');
const refused = new Counter('orders_refused');
const unexpected = new Counter('unexpected_answers');

export const options = {
  scenarios: {
    rush: { executor: 'per-vu-iterations', vus: 100, iterations: 1, maxDuration: '60s' },
  },
  thresholds: {
    orders_placed: [`count==${setup.lastItems}`],
    unexpected_answers: ['count==0'],
  },
};

export default function () {
  const body = JSON.stringify({
    customer: { name: `Buyer ${__VU}`, email: `buyer${__VU}@load.example` },
    lines: [{ variantId: setup.lastItemsVariantId, quantity: 1 }],
  });
  const res = http.post(`${BASE}/api/shop/${setup.slug}/checkout`, body, {
    headers: headers(__VU),
    // 409 is the expected answer for most buyers, not a failed request.
    responseCallback: http.expectedStatuses(201, 409),
  });
  if (res.status === 201) placed.add(1);
  else if (res.status === 409) refused.add(1);
  else unexpected.add(1);
  check(res, { 'placed or sold out': (r) => r.status === 201 || r.status === 409 });
}

/** After the rush: the shop must show the teapot as sold out. */
export function teardown() {
  const res = http.get(`${BASE}/api/shop/${setup.slug}/products?q=teapot`, {
    headers: headers(0),
  });
  const variant = res.json('products.0.variants.0');
  check(variant, { 'teapot shows sold out': (v) => v && v.availability.state === 'sold_out' });
}
