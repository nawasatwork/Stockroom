# ADR 0011: Passwords hashed with Argon2id from node:crypto

- **Status:** Accepted (2026-12-10)
- **Date:** 2026-12-10

## Context

If the database ever leaks, password hashes must be too expensive to crack in bulk. OWASP's Password Storage Cheat Sheet recommends Argon2id first, with a minimum of 19 MiB of memory, 2 iterations and parallelism 1, or one of its listed equivalent settings. The roadmap says argon2.

Until recently Node needed a native addon for this (`argon2`, built with node-gyp and an install script) or a WebAssembly or Rust package. Node 24.7 added `crypto.argon2`. On our Node 26 it ran with OWASP's parameters and printed no experimental warning (checked 2026-12-10).

## Decision

- **Argon2id via `node:crypto`**, async (`crypto.argon2`, never the sync version, which would block the event loop). Starting parameters: memory 19,456 KiB, passes 2, parallelism 1, 32-byte output, 16-byte random salt. **Measured on Vercel before M1 ships**; if a login takes well under 250 ms, memory or passes go up within OWASP's equivalent settings.
- **Stored as a PHC string**: `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>`. The parameters travel with the hash, so they can be raised later. On a successful login, a hash with outdated parameters is recomputed and saved.
- **Comparison with `crypto.timingSafeEqual`**, so how long the comparison takes reveals nothing.
- **No user enumeration through timing:** a login for an email that does not exist still runs one Argon2 hash (against a fixed dummy hash), so both cases take about the same time. The response is identical too: 401 `INVALID_CREDENTIALS`.
- **Password rules:** 12 to 128 characters, with any characters allowed (spaces and Unicode included), normalised to NFC before hashing. There are no composition rules ("one symbol, one digit") and no expiry: both push people towards predictable passwords. The upper limit stops very long inputs from being used to burn CPU.
- **A small hashing module with one interface** (`hashPassword`, `verifyPassword`, `needsRehash`), so the algorithm could be swapped without touching anything else.

## Alternatives considered

- **The `argon2` npm package.** Mature, but it is a native addon with an install script. pnpm blocks install scripts by default (`allowBuilds`), and it would add a native build to every Vercel deploy. It is no longer needed now that Node has Argon2.
- **`@node-rs/argon2`** (prebuilt binaries). No install script, but still a native binary dependency we don't need.
- **`crypto.scrypt`** (built in for years). OWASP's acceptable second choice. Argon2id is preferred and now just as easy to use.
- **bcrypt.** OWASP lists it for legacy systems only. It truncates passwords at 72 bytes and needs a native addon.

## Consequences

- No new dependency.
- `crypto.argon2` requires an OpenSSL build that includes Argon2. Node's official builds and Vercel's runtime do; a test asserts it at startup so a runtime without it fails loudly rather than at the first login.
- Each login costs about 19 MiB of memory and some CPU on the function. That is fine at our scale, and login is rate-limited (ADR 0013).

## Measurement (2026-12-10)

On a Vercel preview, server-side response times (pino `responseTime`, so without network). **Correction, same day:** this preview ran in `iad1` (Washington), not `sin1` as first written here; see the next section.

| Request                                             | Time       |
| --------------------------------------------------- | ---------- |
| Sign-in, wrong password                             | 262–308 ms |
| Sign-in, unknown email (dummy hash)                 | 259–272 ms |
| Sign-in, success (also writes the session to Atlas) | 487–524 ms |
| Sign-up (hash + insert)                             | 297 ms     |

~~The Argon2 step itself is therefore about 250 ms, right at the target, so the starting cost stays.~~ Wrong: most of those 250 ms was the round trip from Washington to Atlas in Singapore. The failure paths do take the same time whether or not the email exists, which is what the dummy hash is for, and that conclusion stands.

## Re-measured in production, cost raised (2026-12-10)

While testing rate limiting (PR 5), Redis calls on a CLI preview took about 200 ms each. `vercel inspect` showed why: **CLI preview deployments run in `iad1`**, while git-deployed production runs in `sin1` as `vercel.json` asks. The PR 3 measurement above had been taken on such a preview.

Measured in production (`sin1`): a failed sign-in for an unknown email, which is one indexed lookup plus one dummy hash, took **63–64 ms**. So Argon2 at OWASP's minimum (19 MiB, 2 passes) costs about 55 ms there, far below the 250 ms target set by this ADR.

Per this ADR's own rule, the cost was raised to **64 MiB, 3 passes, 1 lane** (RFC 9106's second recommended setting). That is 4.3 times slower locally (32 ms → 139 ms), so about 240 ms is expected in production. **Confirmed after deploy:** a failed sign-in for an unknown email took **248–267 ms** in production (`sin1`), on target. Existing hashes are upgraded automatically at each user's next sign-in (`needsRehash`). Memory per sign-in rises to 64 MiB, which is fine on a function with 2 GB.

**Lesson:** check where a measurement ran before drawing conclusions from it. Latency numbers from a CLI preview say nothing about production.
