# ADR 0022: Background jobs live in MongoDB; Vercel Queues wakes the worker

- **Status:** Accepted (2026-12-15)
- **Date:** 2026-12-15
- **Builds on:** [ADR 0008](0008-api-on-vercel-functions.md) (no long-running process in production)

## Context

M4 needs work that outlives a request: emails with retries, catalogue imports, webhook deliveries retried for a day or more. Production is serverless, so nothing can sit and poll. The budget is free tiers with no card.

Today account emails run after the response (`runAfterResponse`). If Resend is down for a minute, the email is lost: one attempt, one log line.

Checked on 2026-12-15:

| Option                          | Free allowance                                                        | Catch                                                                       |
| ------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Vercel Queues**               | 1,000,000 operations (Hobby); delays and retention up to 7 days       | Beta. No dead-letter queue                                                  |
| **Upstash QStash**              | 1,000 messages a day, each retry counted; failed messages kept 3 days | Another account's secrets; a public endpoint to verify signatures on        |
| **BullMQ on Redis**             | Free software                                                         | Needs an always-on worker; every free host we found wants a card (ADR 0008) |
| **The 15-minute schedule only** | Already running                                                       | An email could take 15 minutes or more                                      |

We ran Vercel Queues on a throwaway preview with plain Node functions, as ours are. Messages arrived 0.4 to 0.7 seconds after sending, a 20-second delay took 20.3 seconds, failed messages came back on our own backoff, a repeated idempotency key was delivered once, and a direct HTTP call to the consumer's path did not reach it.

## Decision

1. **The job is a document in a `jobs` collection.** It holds the type, a small payload of ids, the status (`pending`, `running`, `done`, `dead`), the attempt count, `runAt` and the last error. It is written **in the same transaction** as the change that causes it, so there is never a job without its change or a change without its job.
2. **The queue carries only a job id.** After the commit, the API sends `{ jobId }` to Vercel Queues. The consumer loads the job and runs it. The message is a doorbell, not the work.
3. **A lost message delays a job and never loses it.** The 15-minute maintenance run looks for jobs whose `runAt` has passed and rings again. This covers a crash between the commit and the send, a queue outage, and a deleted deployment.
4. **Claiming is a conditional update** (`pending` and due → `running`, attempt + 1, with a lease). Two messages for one job: one claims it, the other finds nothing to do. If a worker dies, its lease runs out and the job can be claimed again. Finishing is conditional on the attempt number, so a slow old worker can't overwrite a newer one's result.
5. **We own the retries, not the queue.** On failure the job gets a later `runAt` (exponential backoff with jitter, set per job type) and a new delayed message. The consumer acknowledges whatever the job's outcome. The one exception is a database it can't reach: nothing can be recorded then, so Vercel delivers the message again, up to 5 times. After the last attempt, or on an error that can't improve, the job is `dead` and keeps its error.
6. **Handlers must be safe to run twice.** Delivery is at least once everywhere in this design. Each handler's section in the design note says what makes it so.
7. **One interface, three runners.** `JobQueue.ring(jobId, runAt)` has a Vercel Queues version, an in-process version for local development and Playwright (a timer plus a one-second poll), and a manual one for tests (`runDueJobs()`). Handlers don't know which is in use.
8. **Jobs carry their shop.** The runner enters the shop's tenant context (ADR 0012) before calling the handler. Account emails belong to no shop and run without one.
9. Finished jobs are deleted after 7 days, dead ones after 30 (TTL).

## Alternatives considered

- **Put the work in the queue message.** Simpler, but the message can't commit with the database change, the queue has no dead-letter list, and a beta service would hold the only copy of the work.
- **QStash.** The closest rival, and not in beta. A webhook endpoint that is down burns many retries against 1,000 messages a day. It stays the fallback: switching means one new `JobQueue` version and a signed route.
- **BullMQ.** The usual Node answer, and better with an always-on worker: no polling gap, rate limits, a dashboard. If the API moves to such a host, the in-process runner already works there, and BullMQ could replace it.
- **Vercel Workflows.** Durable multi-step functions on top of Queues. It would hide the parts this project is meant to show, and tie the job code to one platform.

## Consequences

- Each job costs a few MongoDB writes and about three queue operations. At a demo's volume that is far inside the limits.
- Vercel ties each message to the deployment that sent it, so a job delayed by hours may be run by older code. The message is only an id, so old code reads the current job; a type it doesn't know is left for the maintenance run.
- The worker has the function limit of 300 seconds. Long work is split into small jobs (imports, ADR 0026).
- `@vercel/queue` (0.12, beta) is a new dependency, used in one file.
