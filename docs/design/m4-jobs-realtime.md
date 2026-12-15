# M4 design note: Background jobs and real-time

- **Status:** Proposed
- **Date:** 2026-12-15
- **Related ADRs:** [0022 background jobs](../adr/0022-background-jobs.md), [0023 outbox](../adr/0023-transactional-outbox.md), [0024 outgoing webhooks](../adr/0024-outgoing-webhooks.md), [0025 live updates](../adr/0025-live-updates.md), [0026 imports and stored secrets](../adr/0026-imports-and-stored-secrets.md)

## Goal

Work that doesn't belong in a request happens reliably outside it, and staff see results as they happen. M4 is done when:

1. Every email goes through a job: retried when the provider is down, visible when it fails for good.
2. An order change and its event commit together. Killing the process at any point loses neither.
3. A shop registers a webhook endpoint and receives signed events. A dead receiver is retried for about a day, then listed, and can be sent again.
4. A shop imports products from a CSV file or an FTP server, sees every bad row before anything changes, and can import the same file twice without harm.
5. The orders page shows new and changed orders within about 2 seconds, and an import shows its progress.
6. Everything is tenant-scoped, audited, deployed, documented and covered by Playwright.

## Out of scope

- Importing images and orders; exporting the catalogue.
- Scheduled FTP fetching (stretch) and SFTP.
- Webhooks for product and stock changes. Order and import events prove the mechanism.
- Notifications in the browser or on a phone.
- The visual redesign of the dashboard and shop: planned for M5, when all screens exist.

## The idea behind it: the database remembers, the queue only wakes

```text
Request                         MongoDB (one transaction)         Vercel Queues        Worker function
  | mark order paid  ---------> order: paid
  |                             event: order.paid
  |                             job: event.dispatch
  | <-------------------------- commit
  | after the response: send { jobId } ---------------------------> |
                                                                    | --------------> claim job, run it
                                jobs: webhook.deliver, email.send <------------------ create follow-ups
                                                                    | <-------------- send their ids
Every 15 minutes: maintenance finds due jobs that nobody ran, and rings again.
```

The queue can lose, repeat or delay a message, and the result is only a slower or a wasted wake-up. This is the same rule as M3's webhooks: a message is a hint to look, and the database has the answer.

## Jobs

| Type              | Started by                     | Attempts and spacing             | Why running twice is safe                                                |
| ----------------- | ------------------------------ | -------------------------------- | ------------------------------------------------------------------------ |
| `event.dispatch`  | every business event           | 8, from 10 s doubling to 10 min  | follow-ups have unique keys                                              |
| `email.send`      | account actions, order events  | 6, over about 2 hours            | the provider gets the job id as idempotency key; at worst, a second copy |
| `webhook.deliver` | `event.dispatch`, "Send again" | 8 over about 28 hours (ADR 0024) | the receiver sees the same `webhook-id`                                  |
| `import.check`    | a finished upload              | 3                                | changes nothing in the catalogue; results are replaced                   |
| `import.apply`    | confirming an import           | 5 per chunk                      | each row's result commits with its change                                |
| `ftp.fetch`       | "Fetch now"                    | 3                                | the file is stored under the import's own key                            |

An error is either **temporary** (timeouts, `5xx`, `429`: retry) or **permanent** (a refused address, a missing order: dead at once).

## Emails

- **Links are made when the email is sent, not when the job is written.** Verification and reset tokens are stored only as hashes (ADR 0014). The job says "verification email for this user", and the handler creates the token. A retry makes a new one, and only the newest works.
- **Two tokens can't be made again:** an invite's and an order's private link. They travel in the job encrypted (ADR 0026) and are erased when it finishes.
- **Timing stays secret.** Writing a job only for accounts that exist would show in the response time, so those routes still do it after the response (ADR 0014).
- **New emails to customers:** order received (with the private link), paid, refunded, cancelled.
- **In production these reach only the project owner's address,** because Resend won't deliver to others without a domain. Resend refuses them with a 403: permanent, one attempt, logged. The flow is shown in full locally, in Mailpit.

## Webhooks, imports and the live feed

The rules are in ADRs 0024 to 0026. In the dashboard:

- **Settings → Webhooks** (owners and admins): endpoints with their events, the secret shown once, "Send test event", the delivery log with each attempt, the dead-letter list with "Send again".
- **Products → Import:** choose a file or the FTP source, see the check's report, confirm, watch the progress, download the report. Columns: `sku`, `name`, `variant`, `description`, `price`, `stock`, `status`. A template can be downloaded. Rows of one new product share its `name`.
- **Orders:** the list and the order page update by themselves, with a small "Live" mark that says when it is paused.

## Data model

- **`jobs`**: `{ orgId | null, type, key, payload, status, attempt, runAt, leaseUntil, lastError, finishedAt }`. Indexes: unique `key`, `(status, runAt)`, and TTL.
- **`events`** (tenant-scoped, TTL 30 days): `{ orgId, type, version, data, createdAt }`, index `(orgId, _id)`.
- **`webhookEndpoints`** and **`webhookDeliveries`** (tenant-scoped; deliveries TTL 30 days).
- **`imports`** and **`importRows`** (tenant-scoped; rows TTL 30 days, unique `(importId, row)`).
- **`importSources`** (tenant-scoped): the FTP source.
- **New settings:** `DATA_ENCRYPTION_KEY` (secret) and `LIVE_UPDATES`. Vercel Queues needs none.

## Testing

- **Runner:** two workers claim one job; a worker dies mid-job; a late worker can't overwrite; a lost message is picked up by maintenance; backoff and death.
- **Outbox:** a failure inside the transaction leaves neither order change nor event; a dispatch that runs twice creates each follow-up once.
- **Webhooks:** signatures checked against the spec's own example; timeouts, redirects, large answers; the SSRF list, including a name that resolves to a public address first and a private one at connection.
- **Imports:** bad files (encodings, quotes, missing columns, formula cells); a chunk killed halfway and resumed; a sale between two runs of the same chunk keeps the stock right.
- **Live feed:** another shop's events never appear; a removed member is cut off; events that become visible out of order still arrive.
- **Playwright:** import a file with errors, fix it, import it again; a new order appears on the orders page without reloading; a webhook delivered to a local receiver.

## Plan (one PR each)

1. **This note and ADRs 0022 to 0026.**
2. **Job runner and emails:** the `jobs` collection, the three runners, the queue's consumer function, maintenance, account emails moved over. Checked on a preview.
3. **Outbox and order emails:** events, dispatch, encryption helper, emails to customers.
4. **Outgoing webhooks:** endpoints, signing, delivery, SSRF protection, log, dead letters and their pages.
5. **CSV import:** upload, check, apply, report and pages.
6. **FTP import:** saved source, fetching, a test server in Docker Compose.
7. **Live updates:** the stream, the orders page, import progress.
8. **Deploy and close M4:** production checks, compute use measured, docs, blog notes.

## Risks

- **Vercel Queues is in beta.** Jobs don't depend on it: without it, maintenance still runs them, up to 15 minutes late, and QStash can replace it behind one interface.
- **The compute allowance.** Streams are the one feature that could use it up (ADR 0025). PR 8 measures them; `LIVE_UPDATES=off` turns them off.
- **Two unverified platform facts:** streaming through the dashboard's rewrite, and FTP from a function. Each is the first step of its PR, before anything is built on it.
