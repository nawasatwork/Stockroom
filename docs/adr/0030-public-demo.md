# ADR 0030: Anyone can look around the demo shop, without an account and without changing it

- **Status:** Accepted
- **Date:** 2026-12-16
- **Builds on:** [ADR 0009](0009-sessions-and-tokens.md), [ADR 0025](0025-live-updates.md)

## Context

Production email reaches only the project owner, so a visitor can sign up but never verify, and never sees the dashboard. For a portfolio that hides nearly everything. Publishing a shared password was rejected in M1: every visitor would see the others' IP addresses on the Devices page, could sign them out, and could change or ruin the demo.

## Decision

1. **A button, "Look around the demo", and no password.** `POST /api/auth/demo` starts a one-hour session marked as a demo, for a user with no password who is an admin of Demo Shop. Limited to 10 an hour per IP address.
2. **Read-only by one rule in one place.** For a demo session everything except `GET` is refused with `403 DEMO_READ_ONLY`, before any route runs. The exceptions are a list of two: signing out and refreshing the session. A new route is closed to the demo without anyone having to remember it. A test walks through every route and checks.
3. **Nothing about other visitors:**
   - no Devices page, and demo sign-ins are not written to the audit log;
   - **customer names and emails are masked.** Anyone can type a real person's details, or something nasty, into the demo shop's checkout, and every later visitor would read it.
4. **No live stream.** A stream costs about 2 GB-hours per hour (ADR 0025), and visitors could use up the month for everyone. A demo session gets the 30-second refresh, and the mark says so.
5. **The public demo shop stays open for orders,** so a visitor can buy something in one window and see it arrive in the other. Every night the maintenance run puts Demo Shop back: sample products, sample orders, full stock. It does so by deleting what belongs to that one shop, through the tenant guard.
6. **The buttons stay visible.** Pressing one explains that the demo is read-only. Hiding them would hide what the product does.

## Alternatives considered

- **A "viewer" role.** A useful feature, but it needs a decision in every route, and it wouldn't cover masking, streams or the Devices page.
- **A private copy of the shop per visitor.** The best experience, since visitors could change things. It costs storage and clean-up, and opens every write route to anonymous people on a free plan.
- **A video or screenshots only.** Nothing to abuse, and nothing to try. The README gets screenshots as well.

## Consequences

- Anonymous people reach signed-in routes for the first time. The guard, the rate limit and the route test are what stands between them and the data, so this is built after the hardening PR, not before.
- The three private demo accounts stay for showing changes by hand.

## Amendment (2026-12-18, while building the demo)

- **The list of what a demo visitor may change is longer than two.** Besides refreshing and ending their own session, a visitor may use the routes for signed-out people: sign up, sign in, verify an email, ask for and use a password reset. None of them acts as the visitor's account, and without them "Create your own account" in the demo would be refused.
- **The rule stands in front of the routes that go by the dashboard's cookies, not all of them.** The public shop, the public API, the scheduler and Stripe's webhook never read a session; placing them first is what lets a visitor buy from the demo shop (decision 5).
- **Order search in the demo goes by number only,** as part of decision 3: a search by email that finds something tells the visitor that person ordered.
