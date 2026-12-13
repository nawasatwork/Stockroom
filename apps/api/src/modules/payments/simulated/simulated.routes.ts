// The simulated provider's demo payment page, as an API (ADR 0019):
//   GET  /api/shop/:slug/payments/simulated/:sessionId          what the page shows
//   POST /api/shop/:slug/payments/simulated/:sessionId/:action  pay, decline or cancel
//
// Public like the rest of the shop: the session id (128 random bits) is the key, and the
// shop in the path gives the tenant (ADR 0012). Each button press that changes the session
// produces an event, which goes through processPaymentEvent exactly as a Stripe webhook's
// would, and is delivered twice on purpose, so the demo keeps exercising "once only".
import {
  ErrorCode,
  simulatedActionSchema,
  type SimulatedActionResponse,
  type SimulatedSession,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import { AppError, notFoundError } from '../../../lib/errors.ts';
import { withTenant } from '../../../lib/tenant-context.ts';
import type { OrganisationDocument } from '../../orgs/organisation.model.ts';
import { limitByIp, MINUTE, type Policy } from '../../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../../rate-limit/store.ts';
import { processPaymentEvent } from '../payments.service.ts';
import type { PaymentEvent } from '../provider.ts';
import type { SimulatedPaymentDocument } from './simulated-payment.model.ts';
import { SimulatedSessionExpiredError, type SimulatedProvider } from './simulated-provider.ts';

/** Button presses on demo payment pages: a person presses a few. */
export const SIMULATED_PAY_LIMIT = {
  name: 'simulated-pay-ip',
  limit: 30,
  windowMs: 10 * MINUTE,
} as const satisfies Policy;

/** How often each simulated event is delivered: twice, like an occasional Stripe retry. */
export const SIMULATED_DELIVERIES = 2;

const SESSION_ID = /^sim_cs_[0-9a-f]{32}$/;

export function simulatedPaymentRoutes(
  shop: Router,
  {
    provider,
    rateLimitStore,
    findShop,
  }: {
    provider: SimulatedProvider;
    rateLimitStore: RateLimitStore;
    findShop: (req: Request) => Promise<OrganisationDocument>;
  },
): void {
  async function sessionOf(req: Request) {
    const sessionId = req.params.sessionId;
    // An order placed while the shop was open can still be paid after it closes.
    const org = await findShop(req);
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
      throw notFoundError('No such payment.');
    }
    const ref = { orgId: org._id.toString(), sessionId };
    const doc = await provider.findSession(ref);
    if (doc === null) throw notFoundError('No such payment.');
    return { org, ref, doc };
  }

  async function deliver(org: OrganisationDocument, event: PaymentEvent | null): Promise<void> {
    if (event === null) return;
    for (let i = 0; i < SIMULATED_DELIVERIES; i += 1) {
      await withTenant(org._id, () => processPaymentEvent(provider, event));
    }
  }

  shop.get('/payments/simulated/:sessionId', async (req, res) => {
    const { org, doc } = await sessionOf(req);
    res.json(toPage(org, doc) satisfies SimulatedSession);
  });

  shop.post(
    '/payments/simulated/:sessionId/:action',
    limitByIp(rateLimitStore, SIMULATED_PAY_LIMIT),
    async (req, res) => {
      const action = simulatedActionSchema.safeParse(req.params.action);
      if (!action.success) throw notFoundError();
      const { org, ref, doc } = await sessionOf(req);

      let outcome: SimulatedActionResponse['outcome'];
      switch (action.data) {
        case 'pay':
          try {
            await deliver(org, await provider.pay(ref));
          } catch (error) {
            if (error instanceof SimulatedSessionExpiredError) throw windowClosed(error);
            throw error;
          }
          outcome = 'paid';
          break;
        case 'decline':
          // Like a declined card: nothing changes, the customer can try again.
          if (doc.status === 'expired') throw windowClosed();
          outcome = 'declined';
          break;
        case 'cancel':
          await deliver(org, await provider.cancel(ref));
          outcome = 'cancelled';
          break;
      }

      const current = await provider.findSession(ref);
      if (current === null) throw notFoundError('No such payment.');
      res.json({ outcome, session: toPage(org, current) } satisfies SimulatedActionResponse);
    },
  );
}

function windowClosed(cause?: unknown): AppError {
  return new AppError(409, ErrorCode.PAYMENT_WINDOW_CLOSED, 'Payment window closed', {
    detail: 'This payment page has closed. Nothing was charged; place the order again.',
    cause,
  });
}

function toPage(org: OrganisationDocument, doc: SimulatedPaymentDocument): SimulatedSession {
  return {
    shop: { name: org.name, slug: org.slug },
    status: doc.status,
    currency: doc.currency,
    amountMinor: doc.amountMinor,
    lines: doc.lines.map(({ name, quantity, amountMinor }) => ({ name, quantity, amountMinor })),
    expiresAt: doc.expiresAt.toISOString(),
    returnUrl: doc.returnUrl,
  };
}
