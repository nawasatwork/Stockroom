// The error response format used by every API endpoint: RFC 9457 "Problem Details".
// See docs/adr/0004-error-response-format.md and docs/problems.md.
import { z } from 'zod';

/**
 * Stable, machine-readable error codes. Clients switch on `code`, never on `title` or
 * `detail`, which are for humans and may change.
 *
 * A plain object with `as const` instead of a TypeScript `enum`, because enums are not
 * erasable syntax (ADR 0006).
 */
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  MALFORMED_JSON: 'MALFORMED_JSON',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  CSRF_REJECTED: 'CSRF_REJECTED',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  REFRESH_SUPERSEDED: 'REFRESH_SUPERSEDED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  TOKEN_INVALID: 'TOKEN_INVALID',
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  FORBIDDEN: 'FORBIDDEN',
  INSUFFICIENT_SCOPE: 'INSUFFICIENT_SCOPE',
  DEMO_READ_ONLY: 'DEMO_READ_ONLY',
  LAST_OWNER: 'LAST_OWNER',
  ALREADY_MEMBER: 'ALREADY_MEMBER',
  SKU_TAKEN: 'SKU_TAKEN',
  CURRENCY_LOCKED: 'CURRENCY_LOCKED',
  INSUFFICIENT_STOCK: 'INSUFFICIENT_STOCK',
  LAST_VARIANT: 'LAST_VARIANT',
  IMAGE_LIMIT: 'IMAGE_LIMIT',
  UPLOAD_INVALID: 'UPLOAD_INVALID',
  OUT_OF_STOCK: 'OUT_OF_STOCK',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  PENDING_ORDER_LIMIT: 'PENDING_ORDER_LIMIT',
  AMOUNT_BELOW_MINIMUM: 'AMOUNT_BELOW_MINIMUM',
  PAYMENT_PROVIDER_ERROR: 'PAYMENT_PROVIDER_ERROR',
  PAYMENT_IN_PROGRESS: 'PAYMENT_IN_PROGRESS',
  PAYMENT_WINDOW_CLOSED: 'PAYMENT_WINDOW_CLOSED',
  REFUND_IN_PROGRESS: 'REFUND_IN_PROGRESS',
  SIGNATURE_INVALID: 'SIGNATURE_INVALID',
  IMPORT_IN_PROGRESS: 'IMPORT_IN_PROGRESS',
  IMPORT_NOT_READY: 'IMPORT_NOT_READY',
  WEBHOOK_LIMIT: 'WEBHOOK_LIMIT',
  WEBHOOK_DISABLED: 'WEBHOOK_DISABLED',
  API_KEY_LIMIT: 'API_KEY_LIMIT',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  DELIVERY_PENDING: 'DELIVERY_PENDING',
  RATE_LIMITED: 'RATE_LIMITED',
  NOT_FOUND: 'NOT_FOUND',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

/** The union of all codes: 'VALIDATION_FAILED' | 'MALFORMED_JSON' | ... */
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Where each `type` URL points: the docs page that explains every code. */
export const PROBLEM_TYPE_BASE_URL =
  'https://github.com/nawasatwork/Stockroom/blob/main/docs/problems.md';

/** `VALIDATION_FAILED` → `https://…/problems.md#validation-failed` */
export function problemTypeUrl(code: ErrorCode): string {
  return `${PROBLEM_TYPE_BASE_URL}#${code.toLowerCase().replaceAll('_', '-')}`;
}

/** The media type for problem responses, defined by RFC 9457. */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** One field-level validation problem, e.g. `{ path: 'price', message: 'Expected integer' }`. */
export const fieldErrorSchema = z.object({
  path: z.string(),
  message: z.string(),
});

export const problemDetailsSchema = z.object({
  // Standard RFC 9457 members.
  type: z.url(),
  title: z.string(),
  status: z.int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  // Extension members (RFC 9457 allows extra fields).
  code: z.enum(ErrorCode),
  requestId: z.string(),
  errors: z.array(fieldErrorSchema).optional(),
});

export type FieldError = z.infer<typeof fieldErrorSchema>;
export type ProblemDetails = z.infer<typeof problemDetailsSchema>;
