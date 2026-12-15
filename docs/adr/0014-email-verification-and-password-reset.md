# ADR 0014: Email verification and password reset

- **Status:** Accepted (2026-12-10)
- **Date:** 2026-12-10

## Context

M1 sends three kinds of account email: a link to verify the address after sign-up, a link to reset a forgotten password, and notices (someone tried to sign up with your address; your password was changed). The design note (M1, "Production email") already decided the transport: Mailpit locally, Resend in production, both over their HTTP APIs with `fetch`, so no email library is needed.

What was still open:

- **Enumeration through timing.** Sign-up and "forgot password" must answer the same whether or not an account exists (they already return the same body). If the request waits for a database write and an HTTP call to Resend only when the account exists, the response time gives the answer away instead.
- **Serverless lifetime.** On Vercel a function may be frozen as soon as the response is sent (ADR 0008). Work started without waiting for it can simply never run.
- **Where tokens travel.** A token in a URL's query string reaches server logs, proxies and `Referer` headers.
- **Whether an unverified account may sign in.**

## Decision

1. **Email work runs after the response, kept alive with `waitUntil`.** The route answers first. Then the work that differs between "account exists" and "doesn't" (looking the user up, creating the token, calling the mail API) runs in a background task registered with `waitUntil` from `@vercel/functions` (approved 2026-12-10). Vercel keeps the instance alive until the task settles. Outside Vercel `waitUntil` does nothing and the task simply runs in the process. A failed send is logged at error level and never reaches the user. Every response therefore takes the same path and the same time.

2. **Tokens follow the design note's rule**: 32 random bytes, sent once, stored only as SHA-256 in an `emailTokens` collection with a purpose, an expiry (TTL index) and `usedAt`.
   - Verification links last **24 hours**; reset links **30 minutes** (OWASP: short-lived).
   - **Single use**: consuming a token is one atomic `findOneAndUpdate` that only matches an unused, unexpired token of the right purpose. Two clicks racing cannot both win.
   - Issuing a new token of a purpose deletes the user's older unused ones, so only the latest link works.

3. **Tokens travel in the URL fragment**: `https://<dashboard>/reset-password#token=...`. Browsers never send the fragment to any server, so it stays out of Vercel's request logs and `Referer` headers. The dashboard page (PR 9) reads it and POSTs it to the API in a JSON body.

4. **Sign-in does not require a verified email.** Verification proves control of the inbox; what it protects is anything that trusts the address. From PR 7, creating an organisation and accepting an invite require a verified email. Signing in and verifying later (`POST /auth/resend-verification`) is the friendlier flow, and it is what most SaaS products do.

5. **A password reset ends every session** of the user and sends a "your password was changed" notice. Whoever knew the old password, or held a stolen refresh token, is signed out everywhere. A successful reset also marks the email verified, since the user just proved they read it.

6. **Limits** (ADR 0013): per IP, 5 per hour on forgot-password and on verification resend (429). Per recipient, at most 5 account emails per hour across all kinds. That one is **silent**: the API still answers 202 but doesn't send. A 429 would let anyone see, or cause, the limit for someone else's address. Security notices after a completed reset are not counted.

7. **No retries yet.** _(Replaced on 2026-12-15 by [ADR 0022](0022-background-jobs.md): emails are jobs, tried six times over about two hours. The token is made when the email is sent. Looking the user up still happens after the response.)_ One attempt with a 10-second timeout. Retries with backoff arrive with the job queue in M4. Until then a failed send means the user asks again, which the limits allow.

## Consequences

- Responses are fast and identical for existing and unknown emails. The cost is that the API can't tell the user "email failed to send". It can only log it, and the user requests another.
- `waitUntil` ties this code to one Vercel package. It is a single call in `lib/background.ts`; any other host would swap that call for its own equivalent.
- In production, with Resend and no verified domain, mail is delivered only to the Resend account owner (design note, "Production email"). Sending to anyone else fails with a 403 from Resend, which is logged.
- Links point at dashboard pages that arrive in PR 9. Until then the flows are exercised through the API and the local Mailpit inbox.
