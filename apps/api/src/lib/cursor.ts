// Opaque cursors for keyset pagination (M2 design note, "Pagination and search").
//
// A cursor holds the last item's sort value and _id. The next page asks for items after
// that pair, which is an index range scan, and stays correct while items are added.
// The sort's name is inside, so a cursor from one sort order can't be used with another.
import { ErrorCode } from '@stockroom/shared';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from './errors.ts';

const payloadSchema = z.object({ s: z.string(), v: z.string(), id: z.string() });

export interface CursorPosition {
  value: string;
  id: Types.ObjectId;
}

export function encodeCursor(sort: string, value: string, id: Types.ObjectId): string {
  return Buffer.from(JSON.stringify({ s: sort, v: value, id: id.toString() })).toString(
    'base64url',
  );
}

/** The position in `cursor`, or a 400 if it is malformed or from another sort order. */
export function decodeCursor(sort: string, cursor: string): CursorPosition {
  try {
    const parsed = payloadSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    if (parsed.s === sort && Types.ObjectId.isValid(parsed.id)) {
      return { value: parsed.v, id: new Types.ObjectId(parsed.id) };
    }
  } catch {
    // Falls through to the same answer as a well-formed cursor for another sort.
  }
  throw new AppError(400, ErrorCode.VALIDATION_FAILED, 'Invalid request', {
    detail: 'The cursor is not from a previous page of this list.',
    errors: [{ path: 'cursor', message: 'Must be a cursor from a previous page' }],
  });
}
