# ADR 0010: CSRF protection with SameSite cookies and Fetch Metadata

- **Status:** Accepted (2026-12-10)
- **Date:** 2026-12-10

## Context

Authentication uses cookies (ADR 0009), and browsers attach cookies to requests that other sites trigger. In cross-site request forgery (CSRF), a page on `evil.example` submits a form, or calls `fetch`, to our API, and the victim's cookies come along.

Facts that shape the defence:

- `SameSite=Lax` cookies are not sent on cross-site `POST`, `PUT`, `PATCH` or `DELETE`, nor on cross-site `fetch` at all. That blocks classic CSRF in current browsers.
- **Same-site is not same-origin.** `SameSite` protects against other _sites_. `vercel.app` is on the Public Suffix List, so `other-app.vercel.app` counts as a different site from ours, and that case is covered. But a future custom domain would make every subdomain of it "same site" (for example a compromised `blog.example.com` attacking `app.example.com`), and `SameSite` would no longer help.
- Every browser in use today sends **Fetch Metadata** request headers. `Sec-Fetch-Site` is one of `same-origin`, `same-site`, `cross-site` or `none`, and pages cannot forge it.

## Decision

Two layers, with no tokens to manage:

1. **`SameSite=Lax`** on both auth cookies (ADR 0009).
2. **A middleware that rejects state-changing requests not coming from our own origin.** For every request whose method is not `GET`, `HEAD` or `OPTIONS`:
   - If `Sec-Fetch-Site` is present, it must be `same-origin`. (`none` means the user typed a URL or used a bookmark, which never happens for a `POST`.)
   - If it is absent (older browsers, non-browser clients), the `Origin` header must equal `APP_ORIGIN`.
   - If both are absent, the request is allowed **only if it carries no auth cookies**. Without cookies there is nothing to forge, which also keeps `curl` and server-to-server calls (M5 API keys, M3 Stripe webhooks) working.
   - Otherwise the response is 403 Problem Details, code `CSRF_REJECTED`, logged at `warn`.
3. **Unsafe methods only accept `application/json` bodies.** HTML forms cannot send JSON, so this removes the simplest attack vector even if a check above is ever weakened.
4. **`GET` never changes state.** This is a coding rule, checked in review: every `GET` route is read-only.

## Alternatives considered

- **Synchronizer token or double-submit cookie.** These are the traditional defences and still valid. But they add a token endpoint or cookie and client plumbing, and they protect nothing that Fetch Metadata plus `SameSite` do not already cover for a same-origin, JSON-only API. OWASP's CSRF cheat sheet describes Fetch Metadata verification, and Go's standard library has shipped a Fetch Metadata check (`http.CrossOriginProtection`) since Go 1.25.
- **A custom header such as `X-Requested-With`.** It works because cross-origin pages cannot set custom headers without a CORS preflight, which we never grant. But it relies on CORS never being misconfigured, and Fetch Metadata states the intent more directly.
- **`SameSite=Strict`.** Following a link to the dashboard from an email or another site would arrive signed out. `Lax` already blocks cross-site `POST`, so `Strict` adds friction without real protection.

## Consequences

- No CORS configuration at all. The API never sends `Access-Control-Allow-Origin`, because the browser only ever calls it same-origin.
- Tests cover each branch: `same-origin` allowed, `cross-site` and `same-site` rejected, `Origin` fallback, and no-cookie non-browser requests.
- Webhooks (M3) and public API calls (M5) carry no cookies, so this middleware lets them through; they have their own authentication (signatures, API keys).
