# API error codes

Every error response from the Stockroom API uses [RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457) with content type `application/problem+json` ([ADR 0004](adr/0004-error-response-format.md)):

```json
{
  "type": "https://github.com/nawasatwork/Stockroom/blob/main/docs/problems.md#not-found",
  "title": "Not found",
  "status": 404,
  "detail": "No route for GET /api/nope",
  "instance": "/api/nope",
  "code": "NOT_FOUND",
  "requestId": "4f1c2a9e-0b7d-4c3e-9a61-2f8e5d7c1b30"
}
```

- **Switch on `code`**, not on `title` or `detail`; those are for humans and may change.
- **`requestId`** is also in the `X-Request-Id` response header and on every server log line for the request. Quote it when reporting a problem.
- **`instance`** is the request path without its query string.

The section anchors below are the `type` URLs.

## validation-failed

`400` · `VALIDATION_FAILED`. The request body, query or parameters did not match the expected schema. `errors` lists each problem:

```json
"errors": [{ "path": "price", "message": "Invalid input: expected int, received number" }]
```

## malformed-json

`400` · `MALFORMED_JSON`. The body was sent as JSON but could not be parsed.

## payload-too-large

`413` · `PAYLOAD_TOO_LARGE`. The JSON body is larger than the limit (100 kB).

## unsupported-media-type

`415` · `UNSUPPORTED_MEDIA_TYPE`. A `POST`, `PUT`, `PATCH` or `DELETE` request had a body that was not `application/json`. The API only accepts JSON, which also means HTML forms on other sites cannot submit to it ([ADR 0010](adr/0010-csrf-protection.md)).

## csrf-rejected

`403` · `CSRF_REJECTED`. A state-changing request carrying sign-in cookies came from another site, or from a browser context that did not prove it came from the Stockroom dashboard. Requests from the dashboard itself never see this; if you do, the page was probably opened from a different address than the configured one ([ADR 0010](adr/0010-csrf-protection.md)).

## not-found

`404` · `NOT_FOUND`. No route matches, or the requested resource does not exist.

## service-unavailable

`503` · `SERVICE_UNAVAILABLE`. A dependency (database, cache) is not reachable. Returned by `GET /api/ready`. Retry later.

## internal-error

`500` · `INTERNAL_ERROR`. An unexpected error on our side. The response deliberately contains no details; the full error is in the server logs under the `requestId`.
