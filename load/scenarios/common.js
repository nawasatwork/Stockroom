// Shared by the scenarios. k6 runs these files in its own JavaScript engine, not Node:
// `open`, `__ENV` and `__VU` come from k6 (https://grafana.com/docs/k6/).

/** What load/run.mjs prepared: the shop's slug, product ids and an API key. */
export const setup = JSON.parse(open('/load/.run/setup.json'));

/** The API, as seen from inside the k6 container. */
export const BASE = __ENV.BASE_URL || 'http://host.docker.internal:3200';

/**
 * A made-up client address for each virtual user. The API limits per IP address, and
 * every request here comes from one machine. The API believes X-Forwarded-For only from a
 * proxy it trusts (TRUST_PROXY, ADR 0013), which load/run.mjs sets for this test alone.
 */
export function clientIp(vu) {
  return `10.${(vu >> 16) & 255}.${(vu >> 8) & 255}.${vu & 255}`;
}

export function headers(vu, extra = {}) {
  return { 'X-Forwarded-For': clientIp(vu), 'Content-Type': 'application/json', ...extra };
}
