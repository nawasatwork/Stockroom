# M3 notes: payments

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

**If this becomes one post, it's about not trusting the messenger.** A payment system hears about money through messages that can be late, repeated, out of order or forged. Most of the notes below come down to one habit: treat a message as a hint to go and look, and decide from what you find.

## A webhook is a notification, not the truth

The obvious handler reads "payment completed" and marks the order paid. But Stripe delivers events more than once, and doesn't promise their order. An "expired" that arrives after "completed" would cancel a paid order.

So the handler never acts on what the event says. It verifies the signature, reads which payment session the event is about, fetches that session from the provider, and decides from its state now. Order stops mattering, because every event leads to the same question with the same answer. Repeats are handled by storing the event's id in the same transaction as the order change, under a unique index. If the process dies halfway, neither is saved, and the next delivery starts clean.

The live demo's simulated provider delivers every event twice on purpose, so duplicate handling runs all the time, not only in tests.

## The payment that arrives too late

A customer can pay in the same second their hold runs out and the stock goes to someone else. There is no clever lock for this: the money moves in another company's system. The order can't be paid, because its stock may be gone, and keeping the money would be wrong. So a late payment is refunded automatically, and the customer's page says why.

The timing makes it rare: the payment page closes after 30 minutes, and the stock is held for 40. Lesson: when two systems can't share a transaction, design the "both happened" case as a normal outcome, then make it unlikely.

## An idempotency key is a promise about the whole request

Every call that creates something at Stripe carries an idempotency key, so a retry returns the first result instead of creating a second. Our retry failed with `idempotency_error`. Stripe compares the retried request with the original, and ours had changed: `expires_at` was computed from the clock, so one second later it was a different request.

The unit tests had passed, because the fake Stripe only looked at the key. The real sandbox caught it. `expires_at` now comes from the order's stored deadline, and the fake refuses changed parameters as Stripe does. Lesson: a fake is only as good as the rules it enforces; when the real service surprises you, teach the fake the same rule.

## Dollars that turned into rupees

The first real test payment showed a USD order priced in Pakistani rupees. Stripe's Adaptive Pricing converts to the visitor's currency, and it was on by default. It is a useful feature, but our order says what is owed and in which currency, and the amount paid has to match it exactly. Sessions now turn it off. No mocked test could have shown this, because nothing in our code was wrong.

## Refunding once, when you can't be sure it happened

The hard case in a refund isn't "yes" or "no", it's silence. If the request times out, the money may or may not be on its way. Marking the refund failed invites a second click, and a second refund.

So the order is claimed first: a conditional update moves it to "refund pending", and of several simultaneous clicks only one gets through. Each attempt has its own key. A clear refusal marks the attempt failed, and a retry gets a new key. Silence leaves it pending, and a scheduled run asks again later with the **same** key, which either returns the refund that already exists or makes the first one. Lesson: "failed" and "don't know" are different states, and only one of them is safe to retry from scratch.

## Proving the raw body survives

A webhook signature covers the exact bytes sent. If anything on the way parses the JSON and writes it out again, the data is the same and the signature is worthless. It worked locally, but production runs behind Vercel's runtime, which is free to touch the request first.

We tested it on a throwaway preview with a made-up signing secret and a deliberately ugly body: odd spacing, `\u` escapes, an emoji, `1.0` instead of `1`. It was accepted. The check that gives this meaning is the other one: the same JSON, tidied up by a parse and re-serialise, sent with the original signature, was refused. Lesson: a passing check proves little until you have seen it fail for the right reason.

The first attempt at this test returned nothing at all: Git Bash on Windows had turned the argument `/api/payments/…` into a path under `C:/Program Files/Git`. Had the script only looked for "no errors", it would have passed.

## The deploy that failed quietly

Merging the payment pages deployed the API and not the dashboard. The site looked fine, because Vercel keeps the last good version when a build fails. The cause was one we already knew from M2: a restored build cache with a different `node_modules` layout. We had fixed it on the API's project and never asked whether the dashboard's project could fail the same way. It could, and it had already failed on two earlier merges, then worked on the next, so nobody noticed.

Both projects now build without the cache, and checking both deployments is a written step after every merge. Lessons: fix a cause everywhere it applies, not only where it showed up; and a platform that fails safely also fails silently, so something has to look.
