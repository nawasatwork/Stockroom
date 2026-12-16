# M4 design note: Background jobs and real-time

- **Status:** Accepted (2026-12-15), built and in production (2026-12-16)
- **Date:** 2026-12-15
- **Related ADRs:** [0022 background jobs](../adr/0022-background-jobs.md), [0023 outbox](../adr/0023-transactional-outbox.md), [0024 outgoing webhooks](../adr/0024-outgoing-webhooks.md), [0025 live updates](../adr/0025-live-updates.md), [0026 imports and stored secrets](../adr/0026-imports-and-stored-secrets.md)

## Goal

Work that doesn't belong in a request happens reliably outside it, and staff see results as they happen. M4 is done when:

1. Every email goes through a job: retried when the provider is down, visible when it fails for good.
2. An order change and its event commit together. Killing the process at any point loses neither.
3. A shop registers a webhook endpoint and receives signed events. A dead receiver is retried for about a day, then listed, and can be sent again.
4. A shop imports products from a CSV file, sees every bad row before anything changes, and can import the same file twice without harm.
5. The orders page shows new and changed orders within about 2 seconds, and an import shows its progress.
6. Everything is tenant-scoped, audited, deployed, documented and covered by Playwright.

## Out of scope

- Importing images and orders; exporting the catalogue.
- Importing from an FTP server: planned at first, dropped on 2026-12-15 (ADR 0026, "Amendment").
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

| Type              | Started by                     | Attempts and spacing             | Why running twice is safe                               |
| ----------------- | ------------------------------ | -------------------------------- | ------------------------------------------------------- |
| `event.dispatch`  | every business event           | 8, from 10 s doubling to 10 min  | follow-ups have unique keys                             |
| `email.send`      | account actions, order events  | 6, over about 2 hours            | at worst a second copy arrives, and only its link works |
| `webhook.deliver` | `event.dispatch`, "Send again" | 8 over about 28 hours (ADR 0024) | the receiver sees the same `webhook-id`                 |
| `import.check`    | a finished upload              | 3                                | changes nothing in the catalogue; results are replaced  |
| `import.apply`    | confirming an import           | 5 per chunk                      | each row's result commits with its change               |

An error is either **temporary** (timeouts, `5xx`, `429`: retry) or **permanent** (a refused address, a missing order: dead at once).

## Emails

- **Links are made when the email is sent, not when the job is written.** Verification and reset tokens are stored only as hashes (ADR 0014). The job says "verification email for this user", and the handler creates the token. A retry makes a new one, and only the newest works.
- **An order's private link can't be made again:** the customer's browser already holds it. It travels in the job encrypted (ADR 0026) and is erased when the job finishes.
- **Timing stays secret.** Writing a job only for accounts that exist would show in the response time, so those routes still do it after the response (ADR 0014).
- **New emails to customers:** order received (with the private link), paid, refunded, cancelled.
- **In production these reach only the project owner's address,** because Resend won't deliver to others without a domain. Resend refuses them with a 403: permanent, one attempt, logged. The flow is shown in full locally, in Mailpit.

## Webhooks, imports and the live feed

The rules are in ADRs 0024 to 0026. In the dashboard:

- **Webhooks** (its own tab, owners and admins): endpoints with their events, the secret shown once, "Send test event", the delivery log with each attempt, the dead-letter list with "Send again".
- **Products → Import:** choose a file, see the check's report, confirm, watch the progress, download the report. Columns: `sku`, `name`, `variant`, `description`, `price`, `stock`, `status`. A template can be downloaded. Rows of one new product share its `name`.
- **Orders:** the list and the order page update by themselves, with a small "Live" mark that says when it is paused.

## Data model

- **`jobs`**: `{ orgId | null, type, key, payload, status, attempt, runAt, leaseUntil, lastError, finishedAt }`. Indexes: unique `key`, `(status, runAt)`, and TTL.
- **`events`** (tenant-scoped, TTL 30 days): `{ orgId, type, version, data, createdAt }`, index `(orgId, _id)`.
- **`webhookEndpoints`** and **`webhookDeliveries`** (tenant-scoped; deliveries TTL 30 days).
- **`imports`** and **`importRows`** (tenant-scoped; rows TTL 30 days, unique `(importId, row)`).
- **`liveStreams`** (belongs to a user, not a shop; TTL on `endsAt`): `{ userId, createdAt, endsAt }`, the streams open now.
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
6. **Live updates:** the stream, the orders page, import progress.
7. **Deploy and close M4:** production checks, compute use measured, docs, blog notes.

## Decisions made while building

**PR 2 (job runner and emails):**

- **An invite's token is made when its email is sent,** like the others, replacing the one the invite was created with. The plan was to carry it in the job encrypted. This way there is nothing to encrypt, and an invite revoked before its email goes out is never sent.
- **No idempotency key for the email provider.** Each attempt has a new link, so the text differs, and a key must always come with the same request (the lesson from Stripe in M3). If a provider accepts an email and we never hear so, a second one follows, and only its link works.
- **The cap of 5 emails per address per hour counts emails, not attempts.** It is checked on the first attempt only.
- **What counts as a refusal:** a `4xx` ends the job, except 401 (our key may be fixed), 408, 409, 425 and 429.
- **A message that comes up to a minute early rings again** instead of being dropped, in case two machines' clocks disagree.
- **An unknown job type is left alone.** An old deployment may be woken for a job a newer one created; maintenance rings again from the current one.
- **Sign-up and password reset still write their job after the response,** not in a transaction with the user. Writing it before would show in the response time whether an account exists (ADR 0014). If the process dies in that moment the email is lost, and the person asks again. Invites have no such secret, so their job commits with the invite.
- **Checked on a Vercel preview** (2026-12-15): a sign-up wrote a job, Vercel Queues called the consumer, and the email went out about 3 seconds later, including a cold start of the second function. A direct request to `/api/jobs` got the API's ordinary 404.

**PR 3 (outbox and order emails):**

- **Order code doesn't get a queue passed in.** About ten functions lead to an order change (checkout, staff, payment events, refunds, expired holds), and each would have to hand the queue on only to ring a bell that is allowed to fail. Instead `ringJob` takes it from the request's or the job's context. The job itself is written explicitly, in the transaction.
- **The encrypted link has its own field, `secret`,** next to the job's payload. The payload stays unchangeable, and finishing a job, in either way, erases the secret.
- **The link first travels in the dispatch job,** which passes it on, still encrypted, to the email job. Once opened, it is compared with the hash on the order.
- **No key, or one that doesn't fit: the email goes out without the link.** The order number and the items are still worth having, and the customer's browser has the link.
- **Events hold no customer name or address,** stricter than ADR 0023 asks. Webhooks send events to other systems, and the order's id is enough for a shop to look the customer up.
- **Order emails have their own limit, 10 per address per hour.** With one limit for all, anyone could use up a stranger's by checking out with their address, and block their password reset. For the same reason the emails greet with "Hi," and not with the name typed into the checkout.
- **An order that is already cancelled gets no "received" email.** When the payment page can't open, the order is cancelled a moment after it was placed; the customer then gets only the cancellation.
- **`order.fulfilled` sends no email yet.** The event exists for webhooks. An email saying "on its way" belongs with shipping details, which Stockroom doesn't have.

**PR 4 (outgoing webhooks):**

- **Webhooks have their own tab.** The plan put them under Settings, which only owners can open, and admins manage webhooks too.
- **The delivery stores its body,** so every attempt, and "Send again" weeks later, sends the same bytes, also after the event itself has expired.
- **The delivery and the job are separate.** The delivery is what the shop sees and keeps its log; the job only makes it happen. "Send again" puts the same delivery back to work with a new job.
- **One event has one `webhook-id`,** at every endpoint and on every retry. Two endpoints that lead to the same system can recognise the repeat.
- **`410 Gone` turns an endpoint off at once,** as the specification suggests. It also suggests `Retry-After` and slowing down on `429`; the schedule is slow enough after two attempts, so these are not used.
- **A test event is tried once and doesn't count** towards turning the endpoint off. Someone is looking at the page and can press the button again.
- **Our own failures don't count against the receiver:** a secret that can't be opened or a worker that died fails the delivery but doesn't turn the endpoint off.
- **An address with several DNS answers must be public in all of them.** Choosing the public one would leave the decision to whoever controls the name.
- **An answer whose body never ends still counts by its status.** A test found this: the time limit on the body was first reported as "no answer", so a slow `200` would have been sent again.
- **Not on previews:** they have no encryption key, so webhooks are off there. Delivery over real HTTPS is checked in production by hand; the tests cover everything up to the TLS connection. (Done on 2026-12-15, after the merge: a test event and real order events arrived at a public HTTPS address.)

**PR 5 (CSV import):**

- **The plan is a pure function** ([import-plan.ts](../../apps/api/src/modules/imports/import-plan.ts)): the file's rows and the current catalogue go in, one decision per row comes out. Every rule about names, variants and duplicates is tested without a database.
- **A new SKU finds its product by name.** Rows that share a name become variants of one product, and a name the shop already has adds a variant to that product. If two products have the name, the row is refused instead of guessing.
- **Two rows that give one product different names, descriptions or statuses are a mistake.** Otherwise each import would change it back and forth, and the same file would never be "nothing to change".
- **A new product's id is chosen at the check.** Whichever of its rows is applied first creates it, also when another one fails or an earlier job crashed.
- **Rows that don't fit any more are reported, not forced:** stock that has been reserved meanwhile, a variant archived, a SKU added by hand. The other rows go on.
- **An import that stops on our side can be continued.** The rows that are done keep their result.
- **Only UTF-8.** Guessing the encoding would quietly turn "é" into something else. The message says what to choose in Excel. Semicolons and tabs are recognised, because Excel writes semicolons where the comma is the decimal sign.
- **Row numbers are the spreadsheet's:** the column names are row 1, and blank lines count.
- **One audit event per import,** with its counts. The stock ledger has an entry for each change.
- **The largest file** (5,000 rows, all new products) took 0.7 seconds to check and 25 seconds to apply on a development machine with a local test database, in two jobs.

**PR 6 (live updates):**

- **Streaming was measured before anything was built.** It works through the dashboard's rewrite, but the API can't see a browser leave. ADR 0025's amendment has the numbers and what changed because of them: a goodbye request, and streams of 110 seconds.
- **Not the browser's `EventSource`.** It hides the status code, so an expired sign-in would look like a broken line. A plain request goes through the dashboard's own API client, which refreshes the sign-in, and reading the messages takes about 20 lines.
- **Import progress stays with short polling.** The import page already asks every second, but only while a check or an import is running, which takes under a minute. Sending it through the stream would need an event for every step, and a stream on one more page.
- **A message reloads only what it concerns:** the order lists and that one order. Products are marked as out of date and load on the next visit, so a product form someone is filling in is never reloaded under their hands.
- **A stream ended by a newer one doesn't reconnect.** It would end another one of the same person's in turn, without end. That tab asks every 30 seconds until someone comes back to it.
- **A typing mistake in `LIVE_UPDATES` counts as off.** Whoever sets it is reaching for the brake.
- **The mark says which of four states it is in:** "Live", "Connecting…", "Updates every 30 seconds" and "Live updates paused".

**PR 7 (deploy and close):**

- **The first check by hand proved less than it seemed.** Vercel's metrics showed streams of 4 seconds at most: the orders tab was hidden, and reloaded on return. A scripted browser then kept the page open for 6 minutes (DEPLOYMENT.md, "Production check (M4)").
- **Signing in and refreshing take turns.** That check found a race from M1: a refused refresh that arrives just after a sign-in deleted the new cookies. Both now use the lock that already kept tabs from refreshing at once ([session-refresh.ts](../../apps/web/src/lib/session-refresh.ts)). The API still clears cookies on a refusal, which is right when the session has ended.

## Risks

- **Vercel Queues is in beta.** Jobs don't depend on it: without it, maintenance still runs them, up to 15 minutes late, and QStash can replace it behind one interface.
- **The compute allowance.** Streams are the one feature that could use it up (ADR 0025). Measured in PR 7: about 2 GB-hours per hour watched, a third of the allowance at 2 hours a day. `LIVE_UPDATES=off` turns them off.
- **Streaming through the dashboard's rewrite** was the one unverified platform fact. Measured in PR 6: it works (ADR 0025, amendment).
