# ADR 0025: Live updates over Server-Sent Events, within a compute budget

- **Status:** Accepted (2026-12-15)
- **Date:** 2026-12-15
- **Builds on:** [ADR 0008](0008-api-on-vercel-functions.md), [ADR 0023](0023-transactional-outbox.md)

## Context

Staff should see a new order without reloading, and an import's progress as it runs. Updates go one way, from server to browser. ADR 0008 already ruled out Socket.io on functions.

A stream on a function has a cost that a normal request doesn't. Vercel bills memory for as long as the request is open, even when idle. Hobby includes **360 GB-hours a month**, and our functions have 2 GB, so that is about **180 hours of open streams**. One dashboard tab left open all month is 720 hours. Going over can block the functions until the period resets, which would take the whole API down for the sake of a convenience.

## Decision

1. **Server-Sent Events** at `GET /api/orgs/:orgId/stream`. It is an ordinary request: the same cookies, the same membership check and the same tenant context as every other route, so there is no separate socket sign-in to get wrong.
2. **The stream says what changed, not the data:** `{ type: 'order.paid', orderId }`. The dashboard then refetches through the normal API. Missing or repeating a message is harmless, and there is one place that decides what a member may see.
3. **The server reads the shop's new events** (ADR 0023) every 2 seconds by an indexed query and sends a heartbeat every 20. Each read overlaps the last by 10 seconds and the stream drops ids it already sent, because events can appear out of order.
4. **The budget is kept by the design:**
   - Only a visible tab connects. A hidden one disconnects.
   - After 10 minutes without any input the tab disconnects and says "Live updates paused"; any input resumes it.
   - Tabs of one browser share one stream (a Web Lock picks the tab that connects, a `BroadcastChannel` passes messages on).
   - A stream ends after 4 minutes, inside the 300-second limit, and the browser reconnects. Membership and session are checked again each time, so a removed member loses the feed within 4 minutes.
   - At most 3 streams per user.
5. **If the stream fails,** the dashboard asks for the list every 30 seconds instead. `LIVE_UPDATES=off` forces this without a new build, as the emergency brake.

## Alternatives considered

- **Polling only.** Cheapest of all, and the fallback. At the two seconds that feel live, it makes a request per tick from every tab; at thirty, it isn't live.
- **A hosted pub/sub service** (Ably, Pusher). Free tiers cover this and no function stays open. It adds an account, a secret, a token flow and a second place to get tenant isolation right. It is the next step if use outgrows the budget.
- **WebSockets.** Two-way, which we don't need, and the same memory cost.
- **A change stream or Redis pub/sub** instead of the two-second read. Less delay, but a connection held per instance and messages lost on reconnect, so the read would still be needed.

## Consequences

- An update appears within about 2 seconds.
- At 2 hours of active viewing a day, streams use about 120 GB-hours a month, a third of the allowance. Actual use is checked in Vercel's usage page after release and written down.
- The dashboard reaches the API through Vercel's rewrite. That it passes a stream on without buffering, and for 4 minutes, is **not verified yet**. It is the first thing the live-updates PR checks; a shorter stream or a direct connection are the fallbacks.
