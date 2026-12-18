# M5 notes: public API, hardening and launch

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

**If this becomes one post, it's about checking what you were sure of.** Most of the surprises in M5 came from something that looked settled: how a service counts, what a library sends, where the time goes.

## The rate limiter that would have locked people out

The first design counted API requests in Redis, with a small script, as most guides do. Before building it, we read how the hosted Redis counts usage: a script costs one command, plus one for each command inside it. One busy shop could have used up the month's free allowance, and sign-in limits live in the same Redis. A customer's program would have stopped other people from signing in.

The count is now in MongoDB: one document per shop with the times of its last 60 requests, changed by one atomic update. It is exact, also across the edge of a minute and with 50 requests at once. Lesson: find out what a design costs before building it, and who pays when it runs out.

## "Sold out", for an order that exists

A program sends an order, the connection drops, and it sends the same order again. An idempotency key makes that safe: the second request gets the first one's answer.

We claimed the key and reserved the stock in one transaction, so the order of the two seemed not to matter. With the last unit it does. The second request found the stock taken by its own twin and answered "sold out". Claiming the key first fixed it, and a test sends the same order 20 times at once. Lesson: a transaction makes steps happen together, but their order still decides which error people see.

## The error report that knew the computer's name

Error reports should help us without carrying customers' data. We turned off the settings that send personal data, sent a test event and read what arrived. It held the name of the computer.

So we don't clean the library's event, we build a new one from a short list of allowed fields. The tests read the bytes that would leave. Lesson: a list of what may leave is safer than a list of what must not, because the library's next version may add something.

## Asking the router

A written list of "who may call what" is right on the day it is written. The access test asks the router for its routes instead, and compares them with the written rules. A new route without a rule fails the test, and so does a rule whose route is gone. The API's documentation is checked the same way. Lesson: compare two lists by machine, or they will drift apart.

## Hiding names isn't enough

Visitors to the public demo see customers as initials, because a real person might buy something in the demo shop. But the orders page also has a search, and it searched by email. Type in an address, get a result, and you know that this person ordered, with every name on the page hidden. In the demo, search now goes by order number only. Lesson: a search box answers questions too.

## What the accessibility check found

A machine checks every main page with axe, and for sideways scrolling on a phone. On its first runs it found grey text that had been readable on white and wasn't on the new grey page, tables that pushed a phone sideways, and links told apart by colour alone.

Two things were less obvious. Buttons showed "Add to cart" but were named "Add Mug to cart", so someone using voice control who says the words they see would get nothing. And one page was 4 pixels too wide only in CI, because Linux's font is wider than Windows'. Lesson: look at the page on a machine that isn't yours.

## The wrong guess about speed

The product list was the slowest busy page, and we had a suspect: before every list, the shop releases expired holds. We timed each step first. The suspect was innocent. A CPU profile showed that much of the work was Mongoose building full documents that the list only reads.

Plain objects made it about 16% faster, in three runs each way, taken alternately because a laptop is a noisy place to measure. They also brought a trap: plain objects don't get the schema's defaults. A variant saved before `archivedAt` existed would have counted as archived and vanished from the shop. Lesson: measure before changing, and then ask what the slow code was doing for you.
