// A tiny stand-in for the four Stripe endpoints the adapter uses, plugged into the real SDK
// through its custom fetch hook (Stripe.createFetchHttpClient). The SDK still builds the
// requests, sends idempotency keys and parses errors exactly as against api.stripe.com.
//
// Modelled on what the real sandbox did (pnpm stripe:smoke, 2026-12-13): an idempotency
// key replayed with different parameters is a 400 idempotency_error; expiring a session
// that isn't open is a 400; an unknown id is a 404 resource_missing.
import Stripe from 'stripe';

interface FakeSession {
  id: string;
  object: 'checkout.session';
  status: 'open' | 'complete' | 'expired';
  payment_status: 'paid' | 'unpaid';
  payment_intent: string | null;
  url: string | null;
  expires_at: number;
  amount_total: number;
  currency: string;
  customer_email: string | null;
  metadata: Record<string, string>;
}

interface FakeRefund {
  id: string;
  object: 'refund';
  amount: number;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled';
  payment_intent: string;
  metadata: Record<string, string>;
}

export interface RecordedRequest {
  method: string;
  path: string;
  params: URLSearchParams;
  idempotencyKey: string | null;
}

export function createFakeStripe() {
  const sessions = new Map<string, FakeSession>();
  const refunds = new Map<string, FakeRefund>();
  const replays = new Map<string, { body: string; status: number; json: unknown }>();
  const requests: RecordedRequest[] = [];
  let failures: { status: number; json: unknown }[] = [];
  /** What the next refunds come back as: cards usually refund at once. */
  let refundOutcome: FakeRefund['status'] = 'succeeded';
  let ids = 0;
  const nextId = (prefix: string) => `${prefix}_${String((ids += 1)).padStart(8, '0')}`;

  function reply(status: number, json: unknown): Response {
    return new Response(JSON.stringify(json), {
      status,
      headers: { 'content-type': 'application/json', 'request-id': nextId('req') },
    });
  }

  function error(status: number, type: string, message: string, code?: string) {
    return { status, json: { error: { type, message, ...(code ? { code } : {}) } } };
  }

  function route(
    method: string,
    path: string,
    params: URLSearchParams,
  ): { status: number; json: unknown } {
    if (method === 'POST' && path === '/v1/checkout/sessions') {
      let amount = 0;
      for (let i = 0; params.has(`line_items[${String(i)}][quantity]`); i += 1) {
        amount +=
          Number(params.get(`line_items[${String(i)}][quantity]`)) *
          Number(params.get(`line_items[${String(i)}][price_data][unit_amount]`));
      }
      const id = nextId('cs_test');
      const session: FakeSession = {
        id,
        object: 'checkout.session',
        status: 'open',
        payment_status: 'unpaid',
        payment_intent: null,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        expires_at: Number(params.get('expires_at')),
        amount_total: amount,
        currency: params.get('line_items[0][price_data][currency]') ?? 'usd',
        customer_email: params.get('customer_email'),
        metadata: metadataOf(params),
      };
      sessions.set(id, session);
      return { status: 200, json: session };
    }

    const expire = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path);
    const get = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path);
    const id = expire?.[1] ?? get?.[1];
    if (id !== undefined) {
      const session = sessions.get(id);
      if (session === undefined) {
        return error(
          404,
          'invalid_request_error',
          `No such checkout.session: '${id}'`,
          'resource_missing',
        );
      }
      if (expire !== null && method === 'POST') {
        if (session.status !== 'open') {
          return error(400, 'invalid_request_error', 'Only open sessions can be expired.');
        }
        session.status = 'expired';
        session.url = null;
      }
      return { status: 200, json: session };
    }

    if (method === 'POST' && path === '/v1/refunds') {
      const intent = params.get('payment_intent') ?? '';
      const paid = [...sessions.values()].find((s) => s.payment_intent === intent);
      if (paid === undefined) {
        return error(
          404,
          'invalid_request_error',
          `No such payment_intent: '${intent}'`,
          'resource_missing',
        );
      }
      const refund: FakeRefund = {
        id: nextId('re'),
        object: 'refund',
        amount: Number(params.get('amount') ?? paid.amount_total),
        status: refundOutcome,
        payment_intent: intent,
        metadata: metadataOf(params),
      };
      refunds.set(refund.id, refund);
      return { status: 200, json: refund };
    }

    const refundId = /^\/v1\/refunds\/([^/]+)$/.exec(path)?.[1];
    if (method === 'GET' && refundId !== undefined) {
      const refund = refunds.get(refundId);
      if (refund === undefined) {
        return error(
          404,
          'invalid_request_error',
          `No such refund: '${refundId}'`,
          'resource_missing',
        );
      }
      return { status: 200, json: refund };
    }

    return error(404, 'invalid_request_error', `Unrecognized request URL (${method}: ${path})`);
  }

  const handle = (input: string | URL | Request, init?: RequestInit): Response => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    const params = new URLSearchParams(method === 'GET' ? url.search : body);
    const key = new Headers(init?.headers).get('idempotency-key');
    requests.push({ method, path: url.pathname, params, idempotencyKey: key });

    const failure = failures.shift();
    if (failure !== undefined) return reply(failure.status, failure.json);

    if (key !== null) {
      const seen = replays.get(key);
      if (seen !== undefined) {
        if (seen.body !== body) {
          const refused = error(
            400,
            'idempotency_error',
            'Keys for idempotent requests can only be used with the same parameters they were first used with.',
          );
          return reply(refused.status, refused.json);
        }
        return reply(seen.status, seen.json);
      }
    }
    const result = route(method, url.pathname, params);
    if (key !== null) replays.set(key, { body, ...result });
    return reply(result.status, result.json);
  };
  const fakeFetch: typeof fetch = (input, init) => Promise.resolve(handle(input, init));

  return {
    httpClient: Stripe.createFetchHttpClient(fakeFetch),
    requests,
    sessions,
    refunds,
    /**
     * The customer pays on Stripe's page. Returns the session as Stripe now has it. With
     * `paid: false`, a delayed method (such as a bank debit): the page is done, the money
     * is not there yet, and `settle` brings it later.
     */
    complete(id: string, { paid = true }: { paid?: boolean } = {}): FakeSession {
      const session = sessions.get(id);
      if (session?.status !== 'open') throw new Error(`Session ${id} is not open`);
      session.status = 'complete';
      session.payment_status = paid ? 'paid' : 'unpaid';
      session.payment_intent = nextId('pi_test');
      session.url = null;
      return session;
    },
    /** A delayed payment arrives. */
    settle(id: string): FakeSession {
      const session = sessions.get(id);
      if (session?.status !== 'complete') throw new Error(`Session ${id} is not complete`);
      session.payment_status = 'paid';
      return session;
    },
    /** The next requests fail with these answers, whatever they are. */
    failNext(...answers: { status: number; json: unknown }[]) {
      failures = answers;
    },
    /** New refunds come back with this status (`pending`: the bank takes a while). */
    refundsWillBe(status: FakeRefund['status']) {
      refundOutcome = status;
    },
    /** A refund's outcome arrives at Stripe later. */
    settleRefund(id: string, status: FakeRefund['status']) {
      const refund = refunds.get(id);
      if (refund === undefined) throw new Error(`No refund ${id}`);
      refund.status = status;
    },
    reset() {
      sessions.clear();
      refunds.clear();
      replays.clear();
      requests.length = 0;
      failures = [];
      refundOutcome = 'succeeded';
    },
  };
}

export type FakeStripe = ReturnType<typeof createFakeStripe>;

function metadataOf(params: URLSearchParams): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [name, value] of params) {
    const match = /^metadata\[(\w+)\]$/.exec(name);
    if (match?.[1] !== undefined) metadata[match[1]] = value;
  }
  return metadata;
}

/** Made-up values in Stripe's formats, for tests only: not keys to anything. */
export const TEST_STRIPE_KEY = `sk_test_${'0'.repeat(24)}`;
export const TEST_WEBHOOK_SECRET = `whsec_${'1'.repeat(32)}`;

/** A Stripe event as the webhook delivers it, and its signature header. */
export function signedEvent(
  event: { id: string; type: string; object: unknown },
  { secret = TEST_WEBHOOK_SECRET, timestamp }: { secret?: string; timestamp?: number } = {},
) {
  const payload = JSON.stringify({
    id: event.id,
    object: 'event',
    api_version: '2026-11-18.endive',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    type: event.type,
    data: { object: event.object },
  });
  const header = new Stripe(TEST_STRIPE_KEY).webhooks.generateTestHeaderString({
    payload,
    secret,
    ...(timestamp === undefined ? {} : { timestamp }),
  });
  return { payload, header };
}
