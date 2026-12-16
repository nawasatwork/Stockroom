# ADR 0025: Live updates over Server-Sent Events, within a compute budget

- **Status:** Accepted (2026-12-15); amended the same day, when it was built, and measured in production on 2026-12-16 (see the end)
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
   - A stream ends after 110 seconds (first planned: 4 minutes) and the browser reconnects. Membership and session are checked again each time, so a removed member loses the feed within 2 minutes.
   - A browser that stops listening says so with a request, because the API can't see it (amendment).
   - At most 3 streams per user.
5. **If the stream fails,** the dashboard asks for the list every 30 seconds instead. `LIVE_UPDATES=off` forces this, as the emergency brake: a setting and a redeploy, no code.

## Alternatives considered

- **Polling only.** Cheapest of all, and the fallback. At the two seconds that feel live, it makes a request per tick from every tab; at thirty, it isn't live.
- **A hosted pub/sub service** (Ably, Pusher). Free tiers cover this and no function stays open. It adds an account, a secret, a token flow and a second place to get tenant isolation right. It is the next step if use outgrows the budget.
- **WebSockets.** Two-way, which we don't need, and the same memory cost.
- **A change stream or Redis pub/sub** instead of the two-second read. Less delay, but a connection held per instance and messages lost on reconnect, so the read would still be needed.

## Consequences

- An update appears within about 2 seconds.
- At 2 hours of active viewing a day, streams use about 120 GB-hours a month, a third of the allowance. Actual use is checked in Vercel's usage page after release and written down.
- The dashboard reaches the API through Vercel's rewrite, so a stream depends on how that behaves. It was measured before building on it (amendment).

## Amendment (2026-12-15): what the rewrite does to a stream

Measured with two throwaway Vercel projects set up like ours, a function in `sin1` and a site that rewrites to it, sending one message every 2 seconds:

|                                               | Directly                         | Through the rewrite                                        |
| --------------------------------------------- | -------------------------------- | ---------------------------------------------------------- |
| 126 messages over 250 seconds                 | one by one, none late            | the same                                                   |
| The browser leaves: does the function notice? | only with `supportsCancellation` | **no**, with or without it, in Node and web-style handlers |

1. **Streams pass unbuffered,** so the decision stands.
2. **A closed tab would keep its stream, and its cost, until the end.** Disconnecting hidden tabs saves nothing unless the API hears of it. So each stream has a small record in MongoDB (`liveStreams`). The browser deletes it when it leaves (`DELETE /stream/:id`, sent with `keepalive` so that it survives the tab closing). The stream looks for its record on each read and ends when it is gone. The same record keeps the limit of 3 per user across function instances: opening a fourth deletes the oldest.
3. **110 seconds instead of 4 minutes.** If the goodbye is lost (a crash, no network), the stream runs to its end, so a short life limits the waste. Vercel also documents a 120-second limit for rewrites to another project. Our 250-second stream wasn't cut, but a design shouldn't rest on that.
4. **A renewal loses nothing.** The last message carries the time of the last read, the browser sends it back as `since`, and the new stream starts there (at most 5 minutes back).
5. **Only the order pages connect,** not the whole dashboard.

## Measured in production (2026-12-16)

One browser watched the orders page of the live site for 345 seconds. Figures from Vercel's own metrics:

| What                            | Measured                         | Free plan, a month | At 2 hours of watching a day |
| ------------------------------- | -------------------------------- | ------------------ | ---------------------------- |
| Provisioned memory              | 0.197 GB-hours, 2.06 per hour    | 360 GB-hours       | about 124 GB-hours, 34%      |
| Active CPU                      | 5.4 seconds, 56 seconds per hour | 4 hours            | about 56 minutes, 23%        |
| Requests (one stream per 110 s) | 4                                | 1 million          | about 2,000                  |

- **The memory estimate held:** 2 GB for as long as a stream is open, and memory is the limit that comes first, at about 175 hours a month.
- **Processor time was missing from the estimate.** Each read every 2 seconds uses a little, so that limit comes at about 258 hours.
- **The goodbye works:** the last stream ended within 2 seconds of leaving the page.
- **Streams share an instance,** and Vercel bills memory per instance, so several people watching at once can cost less than this table times their number. It is an upper estimate.
