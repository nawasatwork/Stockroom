# ADR 0031: Errors go to Sentry, without customers' data

- **Status:** Accepted
- **Date:** 2026-12-16
- **Builds on:** [ADR 0013](0013-rate-limiting.md), the logging rules in [SECURITY.md](../SECURITY.md)

## Context

Logs are already structured JSON with a request id. But Vercel's free plan keeps them for **one hour**, and sending them elsewhere needs a paid plan. An error at night is gone by morning, and nobody is told. Errors in a visitor's browser are never seen at all.

Sentry's free plan has 5,000 errors a month, one user and 30 days of history.

## Decision

1. **Sentry, for unexpected errors only:** a `500`, a job that fails for good, a dead webhook sender, a maintenance step that fails. A wrong password or a `409` is the API working as it should.
2. **Optional, like every other service:** `SENTRY_DSN` turns it on, and `/api/ready` shows `errorReports`. Without it nothing changes, and the project doesn't depend on an account with anyone.
3. **What is sent is an allow-list:** the error's type, message and stack, the route's pattern (`/api/orgs/:orgId/orders`), the request id, the release. **Never** the address, query, headers, cookies, body, IP address or user. Sentry's SDK sends some of these unless told otherwise, so a filter we own builds the event from the list and drops the rest. A test sends an error full of secrets through it and checks what comes out.
4. **Errors only:** no tracing, session replay or profiling. They add weight to every start, and replay records what people see.
5. **The dashboard loads its reporter only after the first error,** so visitors who have none download nothing extra.
6. **The same error is sent at most 10 times an hour per instance,** so a bad deploy doesn't use up the month.

**As built (PR #50):**

- **Every 5xx is reported, not only 500:** a 503 means the database or Redis is gone, which is worth knowing first. Its `cause` goes along.
- **The reporter listens to the logger** instead of being called. What is logged as an error is reported.
- **Only what we can fix is an error.** A shop's own broken webhook address, or an email refused for its recipient, became warnings.
- **Our own client, not `Sentry.init()`.** Since version 11 the SDK collects everything by default, and `init` hooks into the whole process.
- **Messages are cleaned as well.** They are on the list of what is sent, and databases quote people's data in them.

## New dependencies (approved 2026-12-16)

`@sentry/node` in the API and `@sentry/browser` in the dashboard, both MIT.

## Alternatives considered

- **Keep errors in our own MongoDB.** No new service, but no grouping, no alerts, and no word about the errors that happen because the database is down.
- **Call Sentry's HTTP interface ourselves.** No dependency. Reading stack traces and source maps is the hard part, and the SDK has it.
- **Email the owner on each error.** One bad deploy sends hundreds, and uses up the email allowance customers' emails need.

## Consequences

- The owner needs a free Sentry account. Its pricing page doesn't say whether sign-up asks for a card. If it does, we leave the setting empty and the feature off.
- Sentry becomes a third party that receives technical data. SECURITY.md lists exactly what.
