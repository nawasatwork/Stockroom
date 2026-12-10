# Deployment

Everything runs on free tiers with no payment card ([ADR 0005](adr/0005-free-tier-deployment-topology.md), [ADR 0008](adr/0008-api-on-vercel-functions.md)).

```
browser ──► Vercel project "stockroom" (dashboard, static files)
               └── /api/* rewrite ──► Vercel project "stockroom-api" (Express as a Function, sin1)
                                          ├──► MongoDB Atlas M0 (Singapore, replica set)
                                          └──► Upstash Redis (Singapore, TLS)
```

| Part      | Service                               | Config in repo                                         |
| --------- | ------------------------------------- | ------------------------------------------------------ |
| Dashboard | Vercel Hobby, project `stockroom`     | [apps/web/vercel.json](../apps/web/vercel.json)        |
| API       | Vercel Hobby, project `stockroom-api` | [apps/api/vercel.json](../apps/api/vercel.json)        |
| Database  | MongoDB Atlas M0                      | none (dashboard)                                       |
| Redis     | Upstash free                          | none (dashboard), [ADR 0007](adr/0007-hosted-redis.md) |

## How a change reaches production

1. A pull request runs CI (lint, typecheck, tests, build). Vercel also builds a preview deployment of each project for the pull request.
2. Merging to `main` runs CI again, and Vercel deploys both projects to production.

## Settings that are not in the repo

`TRUST_PROXY` is not set: on Vercel it defaults to trusting `X-Forwarded-For`, which Vercel overwrites with the real client IP.

Secrets are entered in the Vercel dashboard (project `stockroom-api` → Settings → Environment Variables) and never committed.

| Variable              | Value                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| `NODE_ENV`            | `production`                                                                                      |
| `LOG_LEVEL`           | `info`                                                                                            |
| `MONGODB_URI`         | Atlas connection string for the `stockroom-api` database user, database `stockroom`               |
| `REDIS_URL`           | Upstash `rediss://` URL                                                                           |
| `APP_ORIGIN`          | `https://stockroom-henna.vercel.app` (the dashboard; required in production)                      |
| `ACCESS_TOKEN_SECRET` | 32 random bytes, base64url, **different** for Production and Preview. Marked Sensitive in Vercel. |
| `MAIL_TRANSPORT`      | `resend` (required in production)                                                                 |
| `MAIL_FROM`           | `Stockroom <onboarding@resend.dev>` (the only sender Resend allows without a verified domain)     |
| `RESEND_API_KEY`      | Resend API key with "Sending access" only. Marked Sensitive in Vercel.                            |

Without a verified domain, Resend delivers only to the email address of the Resend account owner. Sending to anyone else fails with a 403 that the API logs as `Resend refused the message (validation_error)`; the user still gets the normal 202.

### Rotating `ACCESS_TOKEN_SECRET`

1. Copy the current value into `ACCESS_TOKEN_SECRET_PREVIOUS`, set a new `ACCESS_TOKEN_SECRET`, redeploy. Tokens signed with either are accepted, so nobody is signed out.
2. After 10 minutes (one access-token lifetime), delete `ACCESS_TOKEN_SECRET_PREVIOUS` and redeploy.

Generate values on your own machine and paste them straight into Vercel; never put them in chat, commits or tickets.

## Testing on a preview

`vercel deploy` from the repository root creates a preview of the API project. Previews are behind Vercel's login; call them with `vercel curl <path> --deployment <url>`.

**CLI previews run in `iad1` (Washington)**, not in `sin1` like production, so every database call crosses the Pacific (about 200 ms per round trip). Use previews to check behaviour, never latency; measure timings in production.

## Demo accounts

Production email reaches only the Resend account owner, so a visitor who signs up can't verify their address and can't create a shop. For showing the app, a seed script creates **Demo Shop** with three verified accounts, a pending invite and some audit history ([seed-demo.ts](../apps/api/src/demo/seed-demo.ts)):

| Role  | Email                          |
| ----- | ------------------------------ |
| owner | `owner@stockroom-demo.example` |
| admin | `admin@stockroom-demo.example` |
| staff | `staff@stockroom-demo.example` |

The logins are private. Shared public logins would show every visitor's IP on the Devices page and let anyone sign the others out; a public read-only demo is planned for M5.

To create or reset it in production, on your own machine:

1. Create `apps/api/.env.production.local` (git-ignored) with two lines: `MONGODB_URI=` the production connection string (Atlas → Connect → Drivers, user `stockroom-api`, database `stockroom`), and `DEMO_PASSWORD=` a new password of 12+ characters (for example from `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`). Keep the password in a password manager.
2. Run `pnpm --filter @stockroom/api seed:demo:production`. It prints the database host and the three emails, never the password or credentials.
3. Delete the file, or keep it only on this machine.

Running it again resets the demo: same accounts and password (or a new one), a fresh shop, and everyone signed out. It touches nothing else. Locally, `pnpm --filter @stockroom/api seed:demo` uses `apps/api/.env` plus a `DEMO_PASSWORD` you set.

## Production check (end of M1, 2026-12-10)

Run against https://stockroom-henna.vercel.app with a throwaway account on Resend's test address:

| Step                                                                    | Result                         |
| ----------------------------------------------------------------------- | ------------------------------ |
| Sign up                                                                 | 202                            |
| Sign in on two devices; the session list marks "this device"            | 200, two sessions              |
| Sign out all other devices                                              | one session left               |
| The signed-out device tries to refresh                                  | 401 `UNAUTHENTICATED`          |
| Refresh, `/api/me`, sign out, `/api/me` again                           | 204, 200, 204, 401             |
| `/api/ready`                                                            | MongoDB and Redis up           |
| Verification and reset emails (owner's inbox), invites, orgs, audit log | by hand, in the browser       |

The same journeys run in a real browser on every pull request (Playwright, against Mailpit).

## Known limits of the free tiers

- **Requests run for at most 300 seconds** and there is no long-running process (consequences for M4 in ADR 0008).
- **Atlas network access is open to all IPs (`0.0.0.0/0`)** because Vercel Functions have no fixed outbound IP. Mitigations: a database user limited to `readWrite` on the `stockroom` database and the `m0` cluster, a long random password, and TLS (Atlas requires it). See `SECURITY.md`.
- **Atlas M0:** 512 MB storage, shared CPU, no backups.

## First-time setup

Done once, in this order.

1. **Atlas:** project `Stockroom`, free M0 cluster on AWS Singapore (`ap-southeast-1`). Database user `stockroom-api` with an autogenerated password and only the specific privilege `readWrite@stockroom`, restricted to the cluster. Network access `0.0.0.0/0`. Connection string with `/stockroom?retryWrites=true&w=majority` appended to the host.
2. **Upstash:** Redis database, free plan, AWS Singapore (`ap-southeast-1`), eviction off. Copy the `rediss://` URL.
3. **Vercel, API:** Add New → Project → this repository. Project name `stockroom-api`, Root Directory `apps/api` (the rest comes from `vercel.json`). Add the environment variables above, then deploy. Check `https://<api-domain>/api/ready`. Ours is `stockroom-neon-two.vercel.app`: `stockroom-api.vercel.app` was taken, so Vercel generated a domain. Renaming a project later does not change its domain.
4. **Vercel, dashboard:** Add New → Project → this repository again. Project name `stockroom` (ours got domain `stockroom-henna.vercel.app`), Root Directory `apps/web`. The rewrite in `apps/web/vercel.json` must point at the API project's domain (currently `stockroom-neon-two.vercel.app`).
