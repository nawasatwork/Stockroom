import { describe, expect, it } from 'vitest';
import { ErrorCode, problemDetailsSchema, problemTypeUrl } from './problem.ts';

describe('problemTypeUrl', () => {
  it('turns a code into an anchor on the problems page', () => {
    expect(problemTypeUrl(ErrorCode.VALIDATION_FAILED)).toMatch(
      /\/docs\/problems\.md#validation-failed$/,
    );
  });
});

describe('problemDetailsSchema', () => {
  const valid = {
    type: problemTypeUrl(ErrorCode.NOT_FOUND),
    title: 'Not found',
    status: 404,
    code: ErrorCode.NOT_FOUND,
    requestId: 'abc-123',
  };

  it('accepts a minimal problem', () => {
    expect(problemDetailsSchema.parse(valid)).toEqual(valid);
  });

  it('rejects an unknown code', () => {
    expect(problemDetailsSchema.safeParse({ ...valid, code: 'NOPE' }).success).toBe(false);
  });

  it('rejects a non-error status', () => {
    expect(problemDetailsSchema.safeParse({ ...valid, status: 200 }).success).toBe(false);
  });
});
