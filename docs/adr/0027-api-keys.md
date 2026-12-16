# ADR 0027: API keys belong to a shop, are stored hashed, and can do only what they are given

- **Status:** Proposed
- **Date:** 2026-12-16
- **Builds on:** [ADR 0009](0009-sessions-and-tokens.md), [ADR 0010](0010-csrf-protection.md), [ADR 0012](0012-tenant-isolation.md)

## Context

A shop's own systems (a warehouse, an accounting script) need to read and change its data without a person signing in. Session cookies don't fit: they belong to a person, expire in 10 minutes and are made for browsers. A key is a password that lives in someone else's configuration, so it must be easy to recognise, easy to limit and easy to turn off.

## Decision

1. **A key belongs to the shop, not to the person who made it.** It keeps working when that person leaves. The list shows who made each key, and the audit log records making and revoking them. Owners and admins manage keys, at most 10 per shop.
2. **Format: `srk_` + 32 random characters + 6 check characters,** letters and digits only (about 190 random bits).
   - The prefix lets a person or a secret scanner recognise one. It deliberately doesn't look like Stripe's `sk_live_`, which made GitHub raise a false alarm in M4.
   - The check characters are computed from the rest, so a mistyped or invented key is refused without asking the database.
3. **Shown once, stored as SHA-256.** A slow password hash protects guessable secrets. 190 random bits can't be guessed, and a slow hash would cost time on every request. The list shows the first 8 characters, to tell keys apart.
4. **Scopes:** `products:read`, `products:write`, `orders:read`, `orders:write`. A key has only those chosen when it was made, and they can't be changed later. Nothing a key can do reaches members, invites, settings, webhooks, the audit log or other keys.
5. **An expiry date,** 90 days unless another is chosen (30 days, a year, or none). Expired and revoked keys answer the same `401`.
6. **Sent as `Authorization: Bearer srk_…`, and only under `/api/v1`.** Those routes ignore cookies, and the dashboard's routes ignore keys, so neither can stand in for the other. A key in the address is not read: addresses end up in logs.
7. **The key names the shop.** Public addresses hold no shop id, and the request runs in that shop's tenant context like any other (ADR 0012).
8. **"Last used" is written at most once an hour** per key, so a busy key doesn't cause a write per request.
9. **Changes made with a key are recorded as the key's,** by its name, in order history, the stock ledger and the audit log. The code's `userId` for "who did it" becomes "a person or a key".

## Alternatives considered

- **Keys that act as the person who made them.** Simple, but the warehouse stops when that person leaves, and the key can do everything they can.
- **OAuth client credentials.** The standard for many apps acting for many shops. Here one shop talks to itself, and it would add a token exchange to every integration.
- **Signed requests (HMAC).** The key never travels, but every customer would have to write signing code. TLS already protects it on the way.
- **JWTs as keys.** They can't be revoked without a database lookup, which removes their only advantage.

## Consequences

- A leaked key works until it is revoked. Scopes, the expiry date and "last used" limit the harm.
- `orders:read` includes customers' names and email addresses. The page says so where the scope is chosen.
- Keys don't belong in a browser. No CORS headers are sent, so a web page on another site can't use one.
