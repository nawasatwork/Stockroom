# Deployment

Everything runs on free tiers with no payment card ([ADR 0005](adr/0005-free-tier-deployment-topology.md)).

```
browser ──► Vercel (dashboard, static files)
               └── /api/* rewrite ──► Render (API, Node 26) ──► MongoDB Atlas (M0, replica set)
                                                         └──► Upstash (Redis, TLS)
```

| Part      | Service                 | Config in repo                                         |
| --------- | ----------------------- | ------------------------------------------------------ |
| Dashboard | Vercel Hobby            | [apps/web/vercel.json](../apps/web/vercel.json)        |
| API       | Render free web service | [render.yaml](../render.yaml)                          |
| Database  | MongoDB Atlas M0        | none (dashboard)                                       |
| Redis     | Upstash free            | none (dashboard), [ADR 0007](adr/0007-hosted-redis.md) |

## How a change reaches production

1. A pull request runs CI (lint, typecheck, tests, build).
2. Merging to `main` runs CI again.
3. **Render** deploys the API only once that commit's checks pass (`autoDeployTrigger: checksPass`), and only if API-related paths changed (`buildFilter`). New instances receive traffic only after `GET /api/health` succeeds.
4. **Vercel** builds and deploys the dashboard on every push to `main`.

## Settings that are not in the repo

Secrets are entered in each service's dashboard and never committed.

| Where  | Variable      | Value                                                                                    |
| ------ | ------------- | ---------------------------------------------------------------------------------------- |
| Render | `MONGODB_URI` | Atlas connection string for the `stockroom-api` database user, database name `stockroom` |
| Render | `REDIS_URL`   | Upstash `rediss://` URL                                                                  |

## Known limits of the free tiers

- **Cold starts:** the API sleeps after 15 minutes without traffic; the next request waits about a minute. The dashboard shows "it may be waking up".
- **Atlas network access is open to all IPs (`0.0.0.0/0`)** because Render's free tier has no fixed outbound IP. Mitigations: a database user with access to the `stockroom` database only, a long random password, and TLS (Atlas requires it). See `SECURITY.md`.
- **Atlas M0:** 512 MB storage, shared CPU, no backups.
- **One API instance**, which Render may restart at any time; graceful shutdown handles it.

## First-time setup

Done once, in this order (Render needs the Atlas and Upstash URLs; Vercel needs the Render URL).

1. **Atlas:** create a project `Stockroom`, then a free M0 cluster in the AWS region closest to the Render region in `render.yaml` (Frankfurt ↔ `eu-central-1`, Virginia ↔ `us-east-1`, Ohio ↔ `us-east-2`, Oregon ↔ `us-west-2`, Singapore ↔ `ap-southeast-1`). Create a database user `stockroom-api` with a generated password and the built-in role "Read and write to any database" restricted to database `stockroom` (Advanced privileges → `readWrite@stockroom`). Network access: `0.0.0.0/0`. Copy the `mongodb+srv://` connection string and add `/stockroom` as the database name.
2. **Upstash:** create a Redis database (free plan, region close to Render, TLS on). Copy the `rediss://` URL.
3. **Render:** New → Blueprint → this repository. Enter `MONGODB_URI` and `REDIS_URL` when prompted. Wait for the deploy, then open `https://stockroom-api.onrender.com/api/ready`.
4. **Vercel:** Add New → Project → this repository; Root Directory `apps/web` (the rest comes from `vercel.json`). If the Render service got a different URL, update the rewrite destination in `vercel.json` first.
