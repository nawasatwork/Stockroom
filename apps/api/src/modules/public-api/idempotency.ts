// "Do this once, however often I ask" (ADR 0029 §4).
//
// A program that gets no answer to "create an order" can't know whether the order exists, so
// it asks again. It sends the same Idempotency-Key both times, and the second time gets the
// first answer.
//
// The record of the key is written in the same transaction as the order. There is no moment
// with an order and no record, or the other way round.
import { createHash } from 'node:crypto';
import { ErrorCode } from '@stockroom/shared';
import type { Request } from 'express';
import type { ClientSession, Types } from 'mongoose';
import { isDuplicateKey } from '../../db/errors.ts';
import { AppError } from '../../lib/errors.ts';
import type { OwnWrites } from '../orgs/orgs.service.ts';
import { IdempotencyModel } from './idempotency.model.ts';

/** Any visible characters. A UUID is the usual choice. */
const KEY = /^[\x21-\x7e]{1,255}$/;

/** Thrown inside the transaction when the key is taken: everything in it is undone. */
class AlreadyDone extends Error {}

export interface OnceResult {
  /** The answer as JSON text. */
  body: string;
  /** True: nothing happened now, this is the answer from the first time. */
  replayed: boolean;
}

/**
 * Runs `work` with writes for its transaction: first claim the key, last store the answer.
 * Only successes are stored. After an error nothing happened, so the same key may try again.
 */
export async function once<T>(
  req: Request,
  orgId: Types.ObjectId,
  answerOf: (result: T) => unknown,
  work: (own: OwnWrites<T>) => Promise<unknown>,
): Promise<OnceResult> {
  const key = req.get('idempotency-key') ?? '';
  if (!KEY.test(key)) {
    throw new AppError(400, ErrorCode.IDEMPOTENCY_KEY_REQUIRED, 'Idempotency-Key needed', {
      detail:
        'Send an Idempotency-Key header: a new random value, such as a UUID, for each new request, and the same value when you repeat one.',
    });
  }
  const requestHash = hashRequest(req);

  let body = '';
  const own: OwnWrites<T> = {
    // First, before any stock is touched. Of two requests at once, the second waits here for
    // the first. If it came last, it could find the stock gone (taken by its own twin) and
    // answer "sold out" for an order that exists.
    async before(session: ClientSession) {
      try {
        await IdempotencyModel.create([{ orgId, key, requestHash, createdAt: new Date() }], {
          session,
        });
      } catch (error) {
        throw isDuplicateKey(error) ? new AlreadyDone() : error;
      }
    },
    async after(session: ClientSession, result: T) {
      body = JSON.stringify(answerOf(result));
      await IdempotencyModel.updateOne({ orgId, key }, { $set: { body } }, { session });
    },
  };

  try {
    await work(own);
    return { body, replayed: false };
  } catch (error) {
    if (!(error instanceof AlreadyDone)) throw error;
  }

  const first = await IdempotencyModel.findOne({ orgId, key }).lean();
  // Deleted this very second, a day after it was made.
  if (first === null) return once(req, orgId, answerOf, work);
  if (first.requestHash !== requestHash) {
    throw new AppError(422, ErrorCode.IDEMPOTENCY_KEY_REUSED, 'Idempotency-Key already used', {
      detail:
        'This Idempotency-Key was sent with a different request in the last 24 hours. Use a new one for a new request.',
    });
  }
  return { body: first.body, replayed: true };
}

function hashRequest(req: Request): string {
  const path = `${req.baseUrl}${req.path}`.toLowerCase();
  return createHash('sha256')
    .update(`${req.method} ${path}\n${JSON.stringify(sorted(req.body))}`)
    .digest('hex');
}

/** The same content in another order of fields is the same request. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, inner]) => [name, sorted(inner)]),
  );
}
