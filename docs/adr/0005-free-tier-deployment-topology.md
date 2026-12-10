# ADR 0005: Free-tier deployment with a same-origin API proxy

- **Status:** Accepted; API hosting (Render) superseded by [ADR 0008](0008-api-on-vercel-functions.md). The same-origin `/api` proxy still applies.
- **Date:** 2026-12-05

## Context

Stockroom must be deployed at the end of every milestone, at **zero cost**, without a custom domain (for now).

Auth (M1) relies on cookies: a refresh token in an `httpOnly`, `Secure`, `SameSite` cookie. Browsers decide whether to send such a cookie by comparing **sites**. `stockroom.vercel.app` and `stockroom-api.onrender.com` are different sites: `vercel.app` and `onrender.com` are on the Public Suffix List, so each subdomain counts as its own site. If the dashboard called the API directly, the refresh cookie would be a third-party cookie: `SameSite=Lax/Strict` cookies would not be sent, and browsers increasingly block third-party cookies entirely. Auth would work locally and break in production.

Free hosting (checked December 2026, see sources) also limits what we can run:

- Render's free plan offers **web services only**, no background workers. Free web services sleep after 15 minutes without traffic and take about a minute to wake up. A workspace gets 750 free instance hours a month, enough for one service running all month.
- Other platforms' free tiers are similar or require a payment card.

## Decision

| Part                   | Host (free)                                      |
| ---------------------- | ------------------------------------------------ |
| Dashboard (`apps/web`) | Vercel Hobby                                     |
| API (`apps/api`)       | Render free web service                          |
| Database               | MongoDB Atlas M0                                 |
| Redis                  | Decided in M1 (Redis Cloud free or Upstash free) |

**The browser only ever talks to the Vercel domain.** A Vercel rewrite forwards `/api/*` to the Render API. To the browser the API is same-origin, so auth cookies are first-party and `SameSite=Strict` cookies work. The URL in the browser never changes; Vercel proxies the request server-side.

In local development the Vite dev server does the same job with its `server.proxy` setting, so local and production behave the same way.

## Alternatives considered

- **Custom domain** (`app.example.com` + `api.example.com`, same site). The cleanest option, about $10 a year. Deferred, not rejected: if a domain is bought later, a new ADR supersedes this one.
- **Direct cross-site calls with `SameSite=None` cookies and CORS.** Third-party cookies are blocked by default in some browsers and being phased down in others. Also weakens CSRF protection. Rejected.
- **Access and refresh tokens in `localStorage`.** Readable by any script on the page, so one XSS bug leaks the session. Rejected (detailed in the M1 auth ADR).

## Consequences

- One extra network hop (browser → Vercel → Render), a small latency cost.
- **Cold starts:** the first request after 15 idle minutes waits about a minute while Render wakes the API. Acceptable for a portfolio demo; documented in the README. The dashboard should show a friendly "waking up" state.
- **WebSockets:** Vercel rewrites are not expected to proxy WebSocket connections (to verify in M4). Socket.io will likely connect to the Render URL directly and authenticate with a short-lived token in its handshake instead of a cookie. Decided in M4.
- **Background worker:** with no free worker hosting, the M4 worker will probably run inside the API process in production while staying a separate process locally. Decided in M4.
- The API must trust Vercel's forwarded headers (`X-Forwarded-For`) to see real client IPs for rate limiting. Configured carefully in M1, because trusting forwarded headers from anyone lets attackers fake their IP.

## Sources

- Render free tier summaries: <https://www.srvrlss.io/provider/render/>, <https://temps.sh/blog/render-pricing-2026> (to be confirmed against render.com/pricing at deploy time)
- Vercel rewrites to external origins: <https://vercel.com/docs/rewrites>, <https://vercel.com/kb/guide/vercel-reverse-proxy-rewrites-external>
