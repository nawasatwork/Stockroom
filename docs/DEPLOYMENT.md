# Deployment

Everything runs on free tiers with no payment card ([ADR 0005](adr/0005-free-tier-deployment-topology.md), [ADR 0008](adr/0008-api-on-vercel-functions.md)).

```
browser ──► Vercel project "stockroom" (dashboard, static files)
               └── /api/* rewrite ──► Vercel project "stockroom-api" (Express as a Function, sin1)
                                          ├──► MongoDB Atlas M0 (Singapore, replica set)
                                          ├──► Upstash Redis (Singapore, TLS)
                                          ├──► Backblaze B2 (product images, private bucket)
                                          └──► Vercel Queues ──► api/jobs.js (background jobs, private)
browser ──► Backblaze B2 directly: image uploads (presigned PUT) and image reads (signed GET)
```

| Part      | Service                               | Config in repo                                                                                         |
| --------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Dashboard | Vercel Hobby, project `stockroom`     | [apps/web/vercel.json](../apps/web/vercel.json)                                                        |
| API       | Vercel Hobby, project `stockroom-api` | [apps/api/vercel.json](../apps/api/vercel.json)                                                        |
| Database  | MongoDB Atlas M0                      | none (dashboard)                                                                                       |
| Redis     | Upstash free                          | none (dashboard), [ADR 0007](adr/0007-hosted-redis.md)                                                 |
| Images    | Backblaze B2 free, private bucket     | CORS: [storage-setup.ts](../apps/api/scripts/storage-setup.ts), [ADR 0018](adr/0018-object-storage.md) |

## How a change reaches production

1. A pull request runs CI (lint, typecheck, tests, build). Vercel also builds a preview deployment of each project for the pull request.
2. Merging to `main` runs CI again, and Vercel deploys both projects to production.
3. **After merging, check that both deployments succeeded.** A failed build leaves the previous version live, with no error on the site, and the two projects can then run different versions. The merge commit on GitHub shows a status for each (`Vercel – stockroom`, `Vercel – stockroom-api`), or run `vercel ls stockroom --environment production`.

## Settings that are not in the repo

`TRUST_PROXY` is not set: on Vercel it defaults to trusting `X-Forwarded-For`, which Vercel overwrites with the real client IP.

Secrets are entered in the Vercel dashboard (project `stockroom-api` → Settings → Environment Variables) and never committed.

| Variable                      | Value                                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                    | `production`                                                                                                                                                                                                                |
| `LOG_LEVEL`                   | `info`                                                                                                                                                                                                                      |
| `MONGODB_URI`                 | Atlas connection string for the `stockroom-api` database user, database `stockroom`                                                                                                                                         |
| `REDIS_URL`                   | Upstash `rediss://` URL                                                                                                                                                                                                     |
| `APP_ORIGIN`                  | `https://stockroom-henna.vercel.app` (the dashboard; required in production)                                                                                                                                                |
| `ACCESS_TOKEN_SECRET`         | 32 random bytes, base64url, **different** for Production and Preview. Marked Sensitive in Vercel.                                                                                                                           |
| `MAIL_TRANSPORT`              | `resend` (required in production)                                                                                                                                                                                           |
| `MAIL_FROM`                   | `Stockroom <onboarding@resend.dev>` (the only sender Resend allows without a verified domain)                                                                                                                               |
| `RESEND_API_KEY`              | Resend API key with "Sending access" only. Marked Sensitive in Vercel.                                                                                                                                                      |
| `S3_ENDPOINT`                 | `https://s3.<region>.backblazeb2.com` (Production only; see "Image storage" below)                                                                                                                                          |
| `S3_REGION`                   | the B2 region, e.g. `us-west-004`                                                                                                                                                                                           |
| `S3_BUCKET`                   | the B2 bucket's name                                                                                                                                                                                                        |
| `S3_ACCESS_KEY_ID`            | the B2 application key's `keyID`                                                                                                                                                                                            |
| `S3_SECRET_ACCESS_KEY`        | the B2 application key's `applicationKey`. Marked Sensitive in Vercel.                                                                                                                                                      |
| `CRON_SECRET`                 | 32 random bytes, base64url (Production only; see "Scheduled maintenance" below). Marked Sensitive in Vercel.                                                                                                                |
| `PAYMENTS_PROVIDER`           | `simulated` (Production only; ADR 0019). Unset means payments off: checkout then leaves orders awaiting payment, as in M2.                                                                                                  |
| `DATA_ENCRYPTION_KEY`         | 32 random bytes, base64url (Production only; see "The encryption key" below). Marked Sensitive in Vercel.                                                                                                                   |
| `LIVE_UPDATES`                | Not set: live updates are on. `off` turns them off (see "Live updates and the compute allowance" below).                                                                                                                    |
| `SENTRY_DSN`                  | Production only, optional: where errors are reported (see "Error reports" below). Not a secret.                                                                                                                             |
| `VITE_SENTRY_DSN`             | On the **dashboard** project (`stockroom`), Production only, optional: the same for errors in the browser. It ends up in public JavaScript, which is fine for a DSN.                                                        |
| `VERCEL_FORCE_NO_BUILD_CACHE` | `1` (Production and Preview), on **both** projects, `stockroom` and `stockroom-api`. Every build installs from scratch; a restored cache failed the build with `ERR_PNPM_UNEXPECTED_VIRTUAL_STORE` on each project in turn. |

Values are trimmed, and an empty value counts as not set.

**Required settings** stop the API at start-up when missing or invalid, and the logs name the variable. **Image storage, `CRON_SECRET`, `PAYMENTS_PROVIDER`, `DATA_ENCRYPTION_KEY` and `SENTRY_DSN` are optional** (an unknown provider name turns only payments off, as `misconfigured`): if any `S3_*` value is wrong or missing while others are set, the API still starts, logs `S3_* settings are invalid` with the variable names, and turns uploads off. Check it after changing them: `/api/ready` shows `"features": { "images": "on" }` (or `off` or `misconfigured`), and so does the dashboard's status page.

To redeploy without the dashboard (for example when its sign-in needs a code you can't get): `vercel redeploy <deployment-url> --target production` from a machine where the Vercel CLI is signed in.

Without a verified domain, Resend delivers only to the email address of the Resend account owner. Sending to anyone else fails with a 403 that the API logs as `Resend refused the message (validation_error)`; the user still gets the normal 202.

### Live updates and the compute allowance

An open live stream keeps a function's memory in use, and Vercel's Hobby plan includes 360 GB-hours a month. One hour of someone watching the orders costs about 2 GB-hours and 56 seconds of the 4 included CPU-hours (measured, ADR 0025), so about 175 hours a month would use up the plan. A team that goes over is usually paused for 30 days, the whole API included. If **Provisioned Memory** or **Active CPU** on Vercel's **Usage** page climbs towards its limit, turn live updates off. From a folder linked to `stockroom-api`:

1. `printf off | vercel env add LIVE_UPDATES production`
2. `vercel redeploy <current production URL> --target production`
3. `/api/ready` shows `"liveUpdates": "off"`. The order pages then say "Updates every 30 seconds".

The command line shows the last 30 minutes for free, for example `vercel metrics vercel.function_invocation.function_duration_gbhr --prod --since 20m -g 5m --group-by requestPath`. Anything older needs a paid add-on there, so use the Usage page for the month.

To turn them on again, remove the variable (`vercel env rm LIVE_UPDATES production`) and redeploy. Any value other than a clear yes counts as off.

### Rotating `ACCESS_TOKEN_SECRET`

1. Copy the current value into `ACCESS_TOKEN_SECRET_PREVIOUS`, set a new `ACCESS_TOKEN_SECRET`, redeploy. Tokens signed with either are accepted, so nobody is signed out.
2. After 10 minutes (one access-token lifetime), delete `ACCESS_TOKEN_SECRET_PREVIOUS` and redeploy.

Generate values on your own machine and paste them straight into Vercel; never put them in chat, commits or tickets.

### The encryption key

`DATA_ENCRYPTION_KEY` encrypts the secrets we store and must read back ([ADR 0026](adr/0026-imports-and-stored-secrets.md)): webhook signing secrets, and a customer's order link while its email waits.

- **Set it** without the value ever appearing on screen, from a folder linked to `stockroom-api`: `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" | vercel env add DATA_ENCRYPTION_KEY production --sensitive`. Then redeploy; `/api/ready` shows `"encryption": "on"`.
- **Without it** the API runs, "order received" emails go out without the link, and webhooks are off (the dashboard says so).
- **Vercel won't show a Sensitive value again.** If the key is lost, what it encrypted is lost too. Links waiting in a job go out without the link, and webhooks can't be signed until each endpoint's secret is replaced in the dashboard and in its receiver.
- **To rotate:** the current value is needed as `DATA_ENCRYPTION_KEY_PREVIOUS` next to the new `DATA_ENCRYPTION_KEY`, so keep a copy of the key in a password manager if you want to be able to. New values use the new key, and old ones still open.
- **Previews have no key.** They share the production database, and a value sealed by one couldn't be opened by the other. So webhooks can't be tried on a preview.

## Image storage (Backblaze B2)

Product images live in a private B2 bucket ([ADR 0018](adr/0018-object-storage.md)). Without the five `S3_*` variables the API still works; only image uploads answer 503. Set them for **Production only**: previews then run without uploads instead of writing into the production bucket.

1. **Account:** sign up for Backblaze B2 (the free 10 GB needs no card). The account's region is fixed at sign-up and appears in the S3 endpoint, e.g. `s3.us-west-004.backblazeb2.com`. B2 shows the endpoint without a scheme; `S3_ENDPOINT` needs `https://` in front. Without it uploads stay off and the logs say what's wrong. Ours is `eu-central-003`.
2. **Bucket:** Buckets → Create a Bucket. A unique name such as `stockroom-images-<random>`, Files in Bucket **Private**, Object Lock off.
3. **The API's key:** Application Keys → Add a New Application Key. Name `stockroom-api`, access to **this bucket only**, type Read and Write. Copy `keyID` and `applicationKey` (shown once) straight into Vercel as `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, with the endpoint, region and bucket above. Redeploy.
4. **CORS, once:** the dashboard uploads to B2 from the browser, so the bucket must allow the dashboard's origin. B2 does not let a key limited to one bucket change bucket settings, so this step uses a second, temporary key: Add a New Application Key, name `stockroom-cors-setup`, access to **all buckets**, Read and Write. Put the five `S3_*` values (with this key) in `apps/api/.env.storage-admin.local` (git-ignored, never committed), then run `pnpm --filter @stockroom/api storage:setup:production`. It prints the bucket and the allowed origin. Then **delete the temporary key** in B2 and the local file.
5. **The dashboard's CSP** must allow the storage host: `https://s3.<region>.backblazeb2.com` in `img-src` and `connect-src` of [apps/web/vercel.json](../apps/web/vercel.json). Without it the browser blocks uploads and images. Ours allows `https://s3.eu-central-003.backblazeb2.com`; change both places if the bucket ever moves.
6. **Check:** upload an image to a product in production; it shows on the product page and in the list. Opening the image's URL without its signature (everything before `?`) must be refused. Then remove the image and check in B2's file browser that its file is gone (this confirms the key may delete).

The sweep that deletes abandoned uploads and failed deletions runs with the scheduled maintenance below.

## Scheduled maintenance (Vercel Schedules)

Every 15 minutes, a Vercel Schedule calls `GET /api/cron/maintenance` on the production API (declared under `schedules` in [apps/api/vercel.json](../apps/api/vercel.json)). One run:

- releases expired holds in every shop, so stock held by abandoned checkouts comes back even when nobody visits the shop (ADR 0016; correctness never depends on it, holds are also released on demand);
- deletes stored objects that are due: abandoned uploads, removed images whose delete failed (ADR 0018);
- with payments on, finishes refunds the payment provider hasn't confirmed after 15 minutes, asking again with the same idempotency key (ADR 0021);
- rings again for background jobs that are more than 2 minutes late (ADR 0022);
- once a day, in the first run after 03:00 UTC, puts the public demo shop back: sample products, sample orders, full stock (ADR 0030, below). The response's `demoReset` says `reset`, `not-due` or `no-demo`.

All are safe to run twice, which matters because Vercel can deliver a run twice and doesn't retry a failed one (the next run catches up). Schedules are **in beta**; on Hobby they run at most every 15 minutes, start within a 15-minute window, and count against 5,000 runs per billing period (this one uses about 2,900). Classic Vercel Cron would only allow once a day on Hobby.

**Set up, once:**

1. Generate a secret on your own machine: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
2. Add it in Vercel (project `stockroom-api`, **Production** only, Sensitive) as `CRON_SECRET`. Vercel sends it to every run as `Authorization: Bearer <CRON_SECRET>`; any other caller gets 401. From the CLI, without the value ever appearing on screen: `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" | vercel env add CRON_SECRET production --sensitive` (run from the repository root, with `--scope` and the project linked or selected).
3. Redeploy: a deployment keeps the secret it was built with.
4. **Check:** `/api/ready` shows `"schedule": "on"` under `features`; `vercel schedules list` (in a folder linked to `stockroom-api` with `vercel link`) shows `maintenance` as active for Production; and within 30 minutes the logs have `Maintenance run finished` with the counts (`vercel logs --query "Maintenance"`).

Without `CRON_SECRET` the route answers 404 and `features.schedule` is `off`; a value shorter than 32 characters is `misconfigured` (logged as an error). Either way the rest of the API works.

## Background jobs (Vercel Queues)

Nothing to set up: the trigger is in [apps/api/vercel.json](../apps/api/vercel.json), and the function signs in with its deployment's own identity. Queues are **in beta**. Hobby includes 1,000,000 operations a month; a job uses about three.

- **See them work:** `vercel logs --query "Job"` (in a folder linked to `stockroom-api`) shows `Job done`, `Job failed; it will be tried again` and `Job failed for good`, each with the job's id and type.
- **A failed job** stays in the `jobs` collection for 30 days as `dead`, with its last error. Finished ones stay 7 days.
- **To run a dead job again,** set its `status` to `pending`, `attempt` to 0, `runAt` to now and `expiresAt` to null in Atlas. The next maintenance run picks it up.
- **If the queue is down,** jobs still run, up to about 15 minutes late, when maintenance can ring again.

## Error reports (Sentry)

Vercel keeps our logs for one hour. Sentry keeps unexpected errors for 30 days and sends an email about new ones ([ADR 0031](adr/0031-error-monitoring.md)). Everything works without it.

1. **Account:** sign up at sentry.io for the free Developer plan. If it asks for a card, stop: leave the settings empty. Choose the EU for the data's location.
2. **Two projects:** `stockroom-api` (platform Node.js) and `stockroom-web` (platform Browser JavaScript). Skip the set-up instructions; the code is there.
3. **In the organisation's Security & Privacy settings,** turn on the one that prevents storing IP addresses.
4. **Copy each project's DSN** (Settings → Client Keys). It looks like `https://<key>@<host>/<number>` and only allows sending.
5. **Set them in Vercel,** Production only: `SENTRY_DSN` on `stockroom-api`, `VITE_SENTRY_DSN` on `stockroom`.
6. **Allow the browser to send:** add the DSN's host to `connect-src` in [apps/web/vercel.json](../apps/web/vercel.json). Name the exact host, not `*.sentry.io`, or a script on our page could send data to anyone's Sentry account. Ours is `o4512615125549056.ingest.de.sentry.io` (data kept in the EU).
7. **Redeploy and check:** `/api/ready` shows `"errorReports": "on"`.

**When an error arrives,** its `request_id` finds the request's other lines in Vercel's logs, if it is less than an hour old.

## Testing on a preview

`vercel deploy` from the repository root creates a preview of the API project. Previews are behind Vercel's login; call them with `vercel curl <path> --deployment <url>`. Check the URL first: **with an empty `--deployment` it calls production.** `/api/ready` tells them apart (a preview has `schedule: off`).

**CLI previews run in `iad1` (Washington)**, not in `sin1` like production, so every database call crosses the Pacific (about 200 ms per round trip). Use previews to check behaviour, never latency; measure timings in production.

## Stripe, locally

Production uses the simulated provider ([ADR 0019](adr/0019-payment-providers.md)). Real Stripe (test mode) runs on your machine against a **sandbox**, which needs no Stripe account and **expires after 7 days**. Nothing here costs anything or moves real money.

1. **Stripe CLI:** `winget install Stripe.StripeCli` on Windows (or see Stripe's CLI docs). Open a new terminal so `stripe` is on the path.
2. **Sandbox:** `stripe sandbox create`. It asks for an email and prints test keys (`rkcs_test_…`) and the date it expires. The CLI is then signed in to the sandbox.
3. **Keys, never on screen again:** create `apps/api/.env.stripe.local` (git-ignored) with:

   ```
   PAYMENTS_PROVIDER=stripe
   STRIPE_SECRET_KEY=<the sandbox's secret key>
   STRIPE_WEBHOOK_SECRET=<from step 5>
   ```

4. **Smoke test:** `pnpm --filter @stockroom/api stripe:smoke` creates a session, creates it again with the same key (it must be the same session), fetches it and expires it twice. Pass a currency to try another, e.g. `stripe:smoke jpy`. It prints ids and states only.
5. **Webhooks:** `stripe listen --forward-to localhost:3000/api/payments/stripe/webhook --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,refund.created,refund.updated,refund.failed`. It prints a `whsec_…` secret on start, the same each time for this sandbox: put it in `STRIPE_WEBHOOK_SECRET`. Keep it running.
6. **Run:** `pnpm --filter @stockroom/api dev:stripe` (your normal `.env`, then the Stripe file on top). `/api/ready` shows `"payments": "on"`. Check out in the shop, pay with card `4242 4242 4242 4242`, any future date and any CVC. The `stripe listen` window shows the event and `[200]`, and the order turns Paid.

Things to know:

- **Currencies:** USD and JPY work. Stripe refuses PKR and KWD for this kind of account, so checkout in such a shop answers `502 PAYMENT_PROVIDER_ERROR` and the order is cancelled.
- **A session left unpaid** closes after 30 minutes. Stripe then sends `checkout.session.expired`, which cancels the order and releases its stock.
- **When the sandbox expires,** create a new one and replace both values.
- **Card details** are typed on Stripe's page only. Stockroom never sees them.

## The demo

Production email reaches only the Resend account owner, so a visitor who signs up can't verify their address and can't create a shop. So a seed script creates **Demo Shop** ([seed-demo.ts](../apps/api/src/demo/seed-demo.ts)): open to customers, with 12 sample products, 19 sample orders over the last week, a pending invite and some audit history, and four accounts.

**The public demo** (ADR 0030): "Look around the demo" on the front page signs a visitor in as `visitor@stockroom-demo.example`, an admin whose password is random and was never kept. The session lasts an hour and can only read; customers show as initials. Every night the maintenance run above empties the shop of everything but its people and fills it again, so visitors' orders don't pile up.

**Three private accounts**, for showing changes by hand:

| Role  | Email                          |
| ----- | ------------------------------ |
| owner | `owner@stockroom-demo.example` |
| admin | `admin@stockroom-demo.example` |
| staff | `staff@stockroom-demo.example` |

Their logins are private. Shared public logins would show every visitor's IP on the Devices page and let anyone sign the others out or ruin the demo; that is why the public demo is a read-only session instead.

To create or reset it in production, on your own machine:

1. Create `apps/api/.env.production.local` (git-ignored) with two lines: `MONGODB_URI=` the production connection string (Atlas → Connect → Drivers, user `stockroom-api`, database `stockroom`), and `DEMO_PASSWORD=` a new password of 12+ characters (for example from `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`). Keep the password in a password manager.
2. Run `pnpm --filter @stockroom/api seed:demo:production`. It prints the database host, the shop's address, how many products and orders it made, and the three emails, never the password or credentials.
3. Delete the file, or keep it only on this machine.

Running it again rebuilds the demo: same accounts and password (or a new one), a fresh shop with a new id, and everyone signed out, visitors included. It deletes the old shop's products and orders too, and touches nothing else. **Run it once after deploying M5's demo (PR 6)**: before that, Demo Shop has no visitor account and no sample data, and the button answers "The demo isn't set up on this server." Locally, `pnpm --filter @stockroom/api seed:demo` uses `apps/api/.env` plus a `DEMO_PASSWORD` you set.

## Production check (end of M1, 2026-12-10)

Run against https://stockroom-henna.vercel.app with a throwaway account on Resend's test address:

| Step                                                                    | Result                  |
| ----------------------------------------------------------------------- | ----------------------- |
| Sign up                                                                 | 202                     |
| Sign in on two devices; the session list marks "this device"            | 200, two sessions       |
| Sign out all other devices                                              | one session left        |
| The signed-out device tries to refresh                                  | 401 `UNAUTHENTICATED`   |
| Refresh, `/api/me`, sign out, `/api/me` again                           | 204, 200, 204, 401      |
| `/api/ready`                                                            | MongoDB and Redis up    |
| Verification and reset emails (owner's inbox), invites, orgs, audit log | by hand, in the browser |

The same journeys run in a real browser on every pull request (Playwright, against Mailpit).

## Production check (M3, 2026-12-15)

| Step                                                                                 | Result                             |
| ------------------------------------------------------------------------------------ | ---------------------------------- |
| `/api/ready` after setting `PAYMENTS_PROVIDER=simulated`                             | 200, `"payments": "on"`            |
| The dashboard serves the payment pages                                               | yes                                |
| Scheduled maintenance with payments on                                               | 200                                |
| `POST /api/payments/stripe/webhook` in production (Stripe is not the provider there) | 404                                |
| Pay, decline, cancel and refund on the live site                                     | all worked, by hand in the browser |

**Stripe's raw body on Vercel**, on a throwaway preview with `PAYMENTS_PROVIDER=stripe`, a made-up test key and a random signing secret (passed with `vercel deploy --env`, so nothing was stored; the preview was deleted afterwards). The events were signed by a script and belonged to no shop, so nothing was written:

| Request                                                                | Result                  |
| ---------------------------------------------------------------------- | ----------------------- |
| Signed event with odd spacing, `\u` escapes, an emoji and `1.0`        | 200                     |
| The same with a 200 kB body                                            | 200                     |
| The same JSON parsed and serialised again, with the original signature | 400 `SIGNATURE_INVALID` |
| No signature                                                           | 400 `SIGNATURE_INVALID` |
| A signature 15 minutes old                                             | 400 `SIGNATURE_INVALID` |

Real Stripe deliveries were checked locally (PR #37), not against a Vercel deployment.

## Production check (M4, 2026-12-16)

| Step                                                                          | Result                                                       |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `/api/ready`, directly and through the dashboard                              | 200, all five features `on`                                  |
| The live stream without signing in                                            | 401                                                          |
| Order emails, a signed webhook to a public HTTPS address, a CSV import        | all worked, by hand after their merges                       |
| A paid shop order: its jobs                                                   | run by Vercel Queues within a second or two                  |
| Scheduled maintenance                                                         | 200, up to 2.6 seconds on a cold start                       |
| Orders page left open for 6 minutes, in a browser driven by a script          | "Live" throughout, three renewals, never reloaded            |
| A staff order, marked paid and then fulfilled, until it shows on another page | 0.8, 3.4 and 2.8 seconds (including the request itself)      |
| Cost of a live stream                                                         | 2.06 GB-hours and 56 CPU-seconds per hour watched (ADR 0025) |

When checking live updates by hand, put the shop and the dashboard in two windows side by side. In two tabs the orders tab is hidden, so it disconnects and then reloads when you come back, which looks the same and proves nothing.

## Production check (M5, 2026-12-18)

By a script in a real browser, as an anonymous visitor:

| Step                                                         | Result                                |
| ------------------------------------------------------------ | ------------------------------------- |
| `/api/ready`                                                 | 200, all six features `on`            |
| Security headers on the dashboard, the shop and the API      | CSP, HSTS, `nosniff`, referrer policy |
| "Look around the demo", until the orders show                | 3.1 seconds, 19 sample orders         |
| A demo visitor tries to invite someone                       | 403 `DEMO_READ_ONLY`                  |
| The demo shop, until its products show                       | 1.0 second                            |
| `/developers` and `/api/v1/openapi.json`                     | both load                             |
| `/api/v1/shop` without a key, maintenance without its secret | 401, 401                              |
| Sign out of the demo                                         | 204                                   |

No load test: Vercel allows those only on its Enterprise plan.

## Known limits of the free tiers

- **Requests run for at most 300 seconds** and there is no long-running process (consequences for M4 in ADR 0008).
- **Atlas network access is open to all IPs (`0.0.0.0/0`)** because Vercel Functions have no fixed outbound IP. Mitigations: a database user limited to `readWrite` on the `stockroom` database and the `m0` cluster, a long random password, and TLS (Atlas requires it). See `SECURITY.md`.
- **Atlas M0:** 512 MB storage, shared CPU, no backups.
- **Backblaze B2 free:** 10 GB of storage, plus a daily allowance of free downloads and API calls. What happens past the allowance on an account with no card isn't documented; the API keeps usage small (2 MB per image, 8 per product, 50 MB per shop). Watch usage under B2's "Caps & Alerts".

## First-time setup

Done once, in this order.

1. **Atlas:** project `Stockroom`, free M0 cluster on AWS Singapore (`ap-southeast-1`). Database user `stockroom-api` with an autogenerated password and only the specific privilege `readWrite@stockroom`, restricted to the cluster. Network access `0.0.0.0/0`. Connection string with `/stockroom?retryWrites=true&w=majority` appended to the host.
2. **Upstash:** Redis database, free plan, AWS Singapore (`ap-southeast-1`), eviction off. Copy the `rediss://` URL.
3. **Vercel, API:** Add New → Project → this repository. Project name `stockroom-api`, Root Directory `apps/api` (the rest comes from `vercel.json`). Add the environment variables above, then deploy. Check `https://<api-domain>/api/ready`. Ours is `stockroom-neon-two.vercel.app`: `stockroom-api.vercel.app` was taken, so Vercel generated a domain. Renaming a project later does not change its domain.
4. **Vercel, dashboard:** Add New → Project → this repository again. Project name `stockroom` (ours got domain `stockroom-henna.vercel.app`), Root Directory `apps/web`. The rewrite in `apps/web/vercel.json` must point at the API project's domain (currently `stockroom-neon-two.vercel.app`).
