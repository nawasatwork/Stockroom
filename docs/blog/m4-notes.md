# M4 notes: background jobs and real-time

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

**If this becomes one post, it's about crashes between two steps.** "Save the order, then send the email" has a gap in the middle, and sooner or later a process dies in it. Most of M4 is about closing such gaps, or making it harmless to fall into one.

## The queue that is allowed to lose messages

The usual design puts the work in the queue: the message says "email Grace about order 1001". Then the queue must never lose one, and the database and the queue must never disagree. But they can't share a transaction, so one of them always goes first.

Here the job is a document in MongoDB, written in the same transaction as the change that causes it. The queue only carries "job 42 is ready". A lost message means the job waits for the maintenance run, up to 15 minutes. A repeated one finds the job already taken. Vercel's queue is in beta, which would be a worry if it held the work. Lesson: put the truth in one place, and let everything else be a hint to go and look there.

## Sending the link you don't have

Verification and reset tokens are stored only as hashes, so a leaked database gives nobody a working link. A background job breaks that: it would have to keep the link until the email goes out. Encrypting it would work. Not having it is better. The job says "verification email for this user", and the token is made when the email is sent. A retry makes a new one, and only the newest works.

One link can't be made again: the private order page, which the customer's browser already holds. That one travels encrypted and is erased when the job finishes. Lesson: before protecting a secret, ask whether it has to exist yet.

## A limit that locks out the wrong person

Account emails were limited to 5 per address per hour, so that nobody could flood a stranger's inbox. Order emails were about to share that limit. But anyone can check out with anyone's address, so a few fake orders would have used up the stranger's allowance and blocked their password reset. Order emails now have their own limit. Lesson: for every limit, ask who can use it up, and what the owner then can't do.

## Calling an address a stranger typed in

A webhook makes our server connect to wherever a customer says, including our own internal addresses if we let it. Checking the hostname first isn't enough: the name can resolve to a public address during the check and a private one a moment later. So the check runs at the connection itself, on the address really being connected to, and redirects aren't followed.

The tests found a quieter problem. A receiver can answer `200` and then never finish its body. The time limit on the body was reported as "no answer", so a delivery that had succeeded would have been sent again. The status now counts as soon as it arrives.

## Importing the same row only once

An import of 5,000 rows can die at row 3,127. Starting again must not set stock counts back over sales made since. Each row's change and its "applied" mark commit in one transaction, so every row is either done and marked, or neither.

The harder part was new products with several variants. Whichever row comes first creates the product, but after a crash "first" may be a different row. The product's id is now chosen during the check, before anything is applied, and every row of the product carries it. Lesson: give things their identity early, and the order of the work stops mattering.

We also dropped a feature. Importing from an FTP server was planned and had its design written. Before building it, the honest answer to "who needs this if CSV upload works?" was nobody.

## Newer ids that arrive before older ones

The live feed reads "events after the last one I saw". That loses events. An event gets its id when its transaction starts but becomes visible only when it commits, so a slow transaction shows up after a faster one with a newer id, already behind the reader. Each read now reaches back 10 seconds and skips what it has already sent. Lesson: "greater than the last id" is only safe if ids become visible in order, and in a database with concurrent transactions they don't.

## Nobody tells the server that you left

Live updates keep a function running, and the free plan includes a fixed amount of that a month. The design saved it by disconnecting hidden tabs. Before building, we tested that with two throwaway projects, and found that behind Vercel's rewrite the function is never told that the browser has gone. Every closed tab would have kept its stream running to the end, while the code looked right and the dashboard behaved perfectly.

So the browser says goodbye with a request, each stream has a small record that the request deletes, and a stream without a record stops. Streams are also short, 110 seconds, for the goodbyes that get lost. Lesson: test the assumption that saves you money, because nothing looks broken when it's wrong.

## The check that passed for another reason

After the release we checked live updates by hand: place an order in the shop, see it appear in the dashboard. It worked. Then Vercel's numbers showed that no stream had lasted longer than 4 seconds.

The shop was in another tab, so the orders tab was hidden and had disconnected, as designed. Coming back to it reloaded the list, and there was the order. The feature we meant to check had hardly run. A second test kept the page visible for six minutes. It measured 0.8 seconds until the order was on screen, three renewals without a gap, and a cost within 3% of the estimate. It also showed that streams use processor time, which the estimate had left out. Lesson: a good result isn't proof until you know which part of the system produced it.

## Signed in, and out again

That second test failed on its first attempt, at the sign-in. The script typed faster than a person, and the session was gone a second after it began.

The sign-in page asks who is signed in when it opens. Nobody is, so the dashboard tries to refresh the session. The API refuses and, to be tidy, deletes the sign-in cookies. If that refusal arrives after a quick sign-in, it deletes the new ones. A person with a saved password could hit this whenever the server needs a few seconds to wake up, and would only think "odd" and sign in again. It had been there since M1.

Refreshing already took turns between tabs, with a browser lock. Signing in now takes the same lock. Lesson: every request that changes cookies competes with every other one, including those that only delete them.
