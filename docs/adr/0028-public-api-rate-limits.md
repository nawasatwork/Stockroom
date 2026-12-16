# ADR 0028: The public API is limited per shop with a sliding window and a daily quota

- **Status:** Accepted
- **Date:** 2026-12-16 (first version), changed the same day while building it: counted in MongoDB instead of Redis, and exactly instead of approximately
- **Builds on:** [ADR 0013](0013-rate-limiting.md)

## Context

ADR 0013 limits sign-in with fixed windows per IP address and leaves the public API for now. Two things are different here:

- **A fixed window lets twice the limit through** around its edge: 60 requests at 11:59:59 and 60 more at 12:00:00. For sign-in that hardly matters. For an API, the burst is what the limit is there to stop.
- **Redis commands are scarce.** Upstash's free plan has 500,000 a month, and it counts a Lua script as one command **plus one for every command inside it**. When Redis refuses commands, sign-in answers 503 (it fails closed), so one busy API key could lock everyone out of the dashboard.

The first version of this ADR put two counters and a Lua script in Redis. Both halves were wrong:

- It called the script "one command". It is at least four, so one shop using its daily quota would cost about 600,000 a month, more than the whole allowance.
- It called the two-counter estimate "off by a few percent". It assumes last minute's requests were spread evenly. If they all came at its end, nearly twice the limit fits into 60 seconds, which is the burst we set out to stop.

## Decision

1. **An exact sliding window:** 60 requests in any 60 seconds. The times of the last allowed requests are kept, at most 60 of them.
2. **A daily quota:** 5,000 requests a day (UTC).
3. **Per shop, not per key.** Otherwise ten keys would mean ten times the limit.
4. **Counted in MongoDB,** in one small document per shop. One `findOneAndUpdate` with a pipeline drops the old times, decides, and records the request. A single document is updated atomically, so 50 requests at once can't all read the same count. It uses the database's clock (`$$NOW`), because function instances disagree about the time.
5. **A refused request costs nothing more.** The instance remembers until when the shop is blocked and answers from memory. Refused requests don't count as used, so a client that keeps trying still gets its 60 a minute.
6. **Keys that never existed are counted per IP address,** in Redis: 30 in 10 minutes, then 429, also remembered in memory. A key with wrong check characters (ADR 0027) is refused before any database is asked and isn't counted, and neither is an expired or revoked key: a forgotten script must not block its neighbour's good key.
7. **Headers:** every answer to a valid key has `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds) for whichever limit is closer. A `429` also has `Retry-After`.

## Alternatives considered

- **Redis, with either algorithm.** The usual place for this, and faster per request. On this plan it puts sign-in at risk. With a paid Redis the choice would be different.
- **Two counters (the sliding window estimate).** Less to store, but see above.
- **A token bucket,** or its compact form GCRA. Equally cheap, and better when bursts should be allowed. "60 in any 60 seconds" is easier to explain to customers, and bursts are what we want to limit.
- **Counting in the function's memory.** Free, but every instance would allow 60.
- **Changing sign-in to the sliding window too.** Its limits work, and the edge case is harmless there. Left alone.
- **The IETF `RateLimit` header fields.** Still a draft: version 12 came out in November 2026 and the format changed again. The `X-RateLimit-*` names are what existing clients know.

## Consequences

- One small write per allowed request. MongoDB's free tier has no monthly number of operations, only a rate, and the limit itself keeps each shop at one a second on average.
- All requests of one shop write the same document, so they queue there for a moment. At 60 a minute that can't be noticed. It would be at thousands a second, and then this belongs in a Redis of its own.
- API traffic can't use up what sign-in needs. Only made-up keys touch Redis, at most 30 times per address and instance.
- If MongoDB is down the API can't answer anyway, so there is no separate rule for that.
- Tests send bursts across the edge of a minute and 50 requests at once, and count what gets through.
