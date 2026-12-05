# ADR 0004: Error responses use RFC 9457 Problem Details

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Every client of the API (the dashboard, the public API's users, tests) needs to handle errors. If each endpoint invents its own error format, clients need special cases, and errors can leak internals such as stack traces or database messages.

## Decision

All error responses use **RFC 9457 "Problem Details for HTTP APIs"**, with content type `application/problem+json`:

```json
{
  "type": "https://github.com/nawasatwork/Stockroom/blob/main/docs/problems.md#validation-failed",
  "title": "Validation failed",
  "status": 400,
  "detail": "The request body is invalid.",
  "instance": "/api/v1/products",
  "code": "VALIDATION_FAILED",
  "requestId": "4f1c2a9e-…",
  "errors": [{ "path": "price", "message": "Expected integer, received float" }]
}
```

- `type`, `title`, `status`, `detail`, `instance` are the standard fields.
- `code` (extension): a stable, machine-readable string clients can switch on. Titles and messages may change; codes do not.
- `requestId` (extension): the same ID that appears on every log line for that request, so a user's bug report can be matched to the logs.
- `errors` (extension, optional): field-level validation problems.

The shape is defined once as a zod schema in `packages/shared` and produced in exactly one place: the API's central error-handling middleware. Route handlers throw typed errors (an `AppError` with a code and status); they never write error responses themselves.

Unexpected errors (bugs) always become a generic `500 INTERNAL_ERROR` response. The real error and stack trace go to the logs, never to the client.

## Alternatives considered

- **A custom shape** such as `{ error: { code, message } }`. Simple, but every API invents one; using the standard means less to explain and less to document in OpenAPI (M5).
- **Returning raw error messages.** Leaks internals (for example MongoDB duplicate-key messages that reveal index names) and is inconsistent. Rejected.

## Consequences

- Clients have one error-handling path; the web app can show field errors from `errors` directly next to the inputs.
- `type` URLs point at `docs/problems.md` in this repository, which lists every error code. We control that URL, unlike a domain we don't own. If a custom domain is bought later, the URLs can move (a breaking change for clients that match on `type`, which is why clients are told to match on `code`).
- Slightly more verbose than a minimal custom shape.
