# ADR 0028: The public API is limited per shop with a sliding window and a daily quota

- **Status:** Proposed
- **Date:** 2026-12-16
- **Builds on:** [ADR 0013](0013-rate-limiting.md)

## Context

ADR 0013 limits sign-in with fixed windows per IP address and leaves the public API for now. Two things are different here:

- **A fixed window lets twice the limit through** around its edge: 60 requests at 11:59:59 and 60 more at 12:00:00. For sign-in that hardly matters. For an API, the burst is what the limit is there to stop.
- **Every check costs a Redis command,** and Upstash's free plan has 500,000 a month. One script calling 60 times a minute would make 2.6 million. When Redis refuses commands, sign-in answers 503 (it fails closed), so **one busy key could lock everyone out of the dashboard.**

## Decision

1. **A sliding window counter:** 60 requests a minute. Two counters are kept, this minute's and the last one's. The last one counts for the part of it that is still within the past 60 seconds:

   `used = last minute × (share of it still in view) + this minute`

2. **A daily quota:** 5,000 requests a day (UTC). At most 150,000 commands a month per shop.
3. **Per shop, not per key.** Otherwise ten keys would mean ten times the limit.
4. **Both in one Lua script,** so it is one command and can't be interrupted halfway. It reads Redis's own clock, because function instances disagree about the time.
5. **A refused request costs nothing more.** The instance remembers until when the shop is blocked and answers from memory. Refused requests don't count as used, so a client that keeps trying still gets its 60 a minute.
6. **Wrong keys are counted per IP address:** 30 in 10 minutes, then 429. A key with wrong check characters (ADR 0027) is refused before Redis or MongoDB is asked.
7. **Headers:** every answer has `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds) for whichever limit is closer. A `429` also has `Retry-After`.
8. **If Redis is down, the public API answers 503,** like sign-in. The limit protects the free allowances, so it must not switch itself off.

## Alternatives considered

- **A sliding log** (the time of every request in a sorted set). Exact, but it stores up to 60 entries per shop and needs several operations per check. The counter is off by a few percent when traffic is uneven, which is fine for this.
- **A token bucket,** or its compact form GCRA. Equally cheap, and better when bursts should be allowed. "60 in any 60 seconds" is easier to explain to customers, and bursts are what we want to limit.
- **Changing sign-in to the sliding window too.** Its limits work, and the edge case is harmless there. Left alone.
- **The IETF `RateLimit` header fields.** Still a draft: version 12 came out in November 2026 and the format changed again. The `X-RateLimit-*` names are what existing clients know.

## Consequences

- Three shops that use their whole quota every day nearly use up Upstash's month (450,000). The quota is a constant, and DEPLOYMENT.md says when to lower it.
- The limit is measured by a test that sends bursts across the edge of a minute and counts what gets through.
