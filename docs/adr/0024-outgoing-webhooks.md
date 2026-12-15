# ADR 0024: Outgoing webhooks follow Standard Webhooks, and only reach public addresses

- **Status:** Accepted (2026-12-15)
- **Date:** 2026-12-15
- **Builds on:** [ADR 0022](0022-background-jobs.md), [ADR 0023](0023-transactional-outbox.md)

## Context

Shops want their other systems told when an order is paid. We are now on the sending side of what ADR 0020 receives. Receivers need to check that a message is ours, recognise repeats and cope with outages. We also let customers choose a URL that **our server** calls, which is an open door to server-side request forgery (SSRF) unless closed on purpose.

## Decision

1. **Format and signature follow the [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) spec:** headers `webhook-id` (the same on every retry), `webhook-timestamp` and `webhook-signature: v1,<base64>`, an HMAC-SHA256 over `id.timestamp.body`. Receivers can use an existing library.
2. **One secret per endpoint** (`whsec_…`, 32 random bytes), shown once. Signing needs the original, so it can't be hashed; it is stored encrypted (ADR 0026). Replacing it keeps the old one valid for 24 hours, during which both signatures are sent.
3. **Eight attempts over about 28 hours:** at once, then after 5 seconds, 5 minutes, 30 minutes, 2, 5, 10 and 10 hours, each with up to 20% jitter. Only a `2xx` within 10 seconds counts as delivered. A redirect is a failure and is never followed.
4. **After the last attempt the delivery is dead.** It shows in a dead-letter list with a "Send again" button. Three dead deliveries in a row turn the endpoint off, with an audit event and a notice in the dashboard.
5. **A delivery log** keeps each attempt's time, status code, duration and the first 1 kB of the answer, for 30 days.
6. **SSRF:**
   - Only `https://` on port 443, with no username or password in the URL.
   - **The address is checked when connecting**, inside the socket's own DNS lookup. Every private, loopback, link-local, carrier-grade, multicast and reserved range is refused, IPv6 and IPv4-mapped forms included. Checking earlier leaves a gap, because the name can resolve differently a moment later (DNS rebinding).
   - Responses are read up to 1 kB and then dropped.
   - The rules apply at registration too, for a quick answer, but the check at connection time is the one that counts.
7. **Limits:** 5 endpoints per shop; owners and admins manage them. A "Send test event" button sends `webhook.test`.

## Alternatives considered

- **Our own header format, like Stripe's.** Every receiver would need code written for us.
- **Asymmetric signatures.** The spec prefers them where receivers are many. One secret per endpoint is simpler to verify and gives each shop its own key, which is enough here.
- **An egress proxy** (Stripe's Smokescreen) is the stronger defence. It needs a host we don't have.
- **Resolve, check, then `fetch`.** Open to DNS rebinding. Node's `fetch` offers no lookup hook without adding a package, so deliveries use `node:https`, which takes one.

## Consequences

- Delivery is at least once. The documentation tells receivers to ignore a `webhook-id` they have seen.
- Local testing needs to reach `localhost`, so a development-only setting allows private addresses. It is refused when `NODE_ENV=production`.
- This moves outgoing webhooks from the M5 row in ARCHITECTURE.md to M4, where the roadmap already had them.
