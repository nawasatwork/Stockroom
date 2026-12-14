// POST /api/payments/stripe/webhook: Stripe's events (ADR 0020).
//
// - The body is read raw here (app.ts keeps the JSON parser off this path): the signature
//   covers the exact bytes Stripe sent, and parsing and re-serialising would change them.
// - No cookies and no Origin header, so the CSRF check lets it through by design (ADR
//   0010); its Content-Type is JSON, so requireJsonBody does too. The signature is its
//   authentication.
// - Answers only 200 (processed, or nothing to do), 400 (bad signature) or 500 (our
//   failure: Stripe retries), so an event we don't recognise never causes retries.
import { ErrorCode } from '@stockroom/shared';
import express, { Router } from 'express';
import { AppError } from '../../../lib/errors.ts';
import { processPaymentEvent } from '../payments.service.ts';
import { WebhookSignatureError, type StripeProvider } from './stripe-provider.ts';

export const STRIPE_WEBHOOK_PATH = '/api/payments/stripe/webhook';

/** Stripe's events are a few kB; this is generous and still stops a flood of bytes. */
const WEBHOOK_BODY_LIMIT = '256kb';

export function stripeWebhookRouter(provider: StripeProvider): Router {
  const router = Router();

  router.post(
    '/payments/stripe/webhook',
    express.raw({ type: 'application/json', limit: WEBHOOK_BODY_LIMIT }),
    async (req, res) => {
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body)) {
        // Already parsed by something else, or an empty body: the bytes are gone.
        throw signatureError('The webhook body could not be read as sent.');
      }
      let event;
      try {
        event = provider.parseWebhook(body, req.get('stripe-signature'));
      } catch (error) {
        if (error instanceof WebhookSignatureError) {
          // Logged without the body: a forged request's content is not worth keeping.
          req.log.warn({ reason: error.message }, 'Stripe webhook rejected');
          throw signatureError('The Stripe-Signature header does not match this request.', error);
        }
        throw error;
      }
      const result = await processPaymentEvent(provider, event);
      res.json({ received: true, result });
    },
  );

  return router;
}

function signatureError(detail: string, cause?: unknown): AppError {
  return new AppError(400, ErrorCode.SIGNATURE_INVALID, 'Invalid signature', { detail, cause });
}
