# The daily App Store audit

Status: built (branch `apple-audit`, migration 0059). Code: `apps/server/src/services/apple-audit.ts`.

## Problem

RevenueDot must hold exactly the subscription state Apple holds, for every chain, every day. Imports from RevenueCat
wrote RevenueCat's view of each chain, and a lost notification leaves a chain behind. An independent check on
2026-12-20 (Get All Subscription Statuses for every stored production chain) found access right everywhere but other
fields wrong:

- SuperScan, 35,699 chains, 27,526 with a difference: a free trial stored as a paid period (25,611), refunds stored as an
  early expiry with no refund (948), the expiry (1,770), the price (1,004), "billing retry" where Apple had given up (782),
  17 chains Apple does not know in production, 2 chains RevenueDot lacked.
- SkyBlueVPN, 4,130 chains, 970: billing retry where Apple had given up (755), trials (176), refunds (37), 13 missing.
- SkyBox, 130 chains, 53: trials (50), the grace end stored as the expiry (10), a pending plan change (2), a 2022 refund.

RevenueDot also could not say "Apple gave up retrying": a chain whose renewal failed kept `billing_issues_detected_at`
whether Apple still retried (status 3) or had expired it (status 2), and the v2 API called both "expired" once the
expiry sweep had run.

## What it does

1. **Every chain, every day.** A pass per App Store app with an In-App Purchase key per UTC day (`apple_audit_runs`),
   started by the cron. It reads Apple's notification history of the last 48 hours, then every production chain the
   app stores, a page of 60 at a time in store key order, each with one Get All Subscription Statuses call.
2. **An independent comparison.** Apple's side is derived from Apple's documented meanings (`appleFacts`), not with the
   store mapper, so a mapping mistake shows up as a difference. Fields: access (status 1 or 4) first, status (1 active,
   2 expired, 3 billing retry, 4 grace, 5 revoked against RevenueDot's derived state), product, expiry (±1 s), refund
   date, ownership, latest and original transaction id, period type and offer type, price and currency of the latest
   transaction, and, unless revoked, billing issue, grace period end, auto-renew and the pending product. More than one
   row for a chain is a difference too.
3. **Missing chains.** Every other chain a status answer lists (the customer's other groups, family copies) and every
   purchase in the last 48 hours of notifications that RevenueDot lacks is imported by transaction id, when the app
   tracks new purchases from notifications (a live notification would not create them otherwise). A chain stored under
   a later transaction id of it is matched through that transaction's history.
4. **Heal from Apple.** Each chain that differs is brought to Apple's state (`healAppleChain`: Get Transaction History
   and statuses, the chain's missing periods and refunds into the sales ledger), then read again and compared. Healing
   is quiet: a correction to the period RevenueDot already has is history, delivered to no webhook or integration,
   however recent. News, delivered as the notification would be, is only a period RevenueDot lacked (by its start) and
   has not booked, billed in Apple's 7-day retry window; or a refund in that window the chain and the ledger do not
   have yet (a family member's revoked copy only when it ended access early). For such a refund the rest of the heal is
   applied quietly first, so the refund is the only event announced. A refund or reversal the ledger already shows is
   never booked twice. What is still different at the end of the pass, or was not healed for lack of time in the tick,
   is read and healed once more (`recheck`).
5. **Findings.** Each chain that differed is an `apple_audit_findings` row: kind (diff, missing, absent, duplicate,
   error), Apple's status, the fields as found (stored and Apple's value), the fields still different, healed.
   A stored chain Apple has no record of in production (Get All Subscription Statuses and Get Transaction History
   answer 404; seen for 2024 chains of Ad Blocker, ChatPub and SuperScan, unknown under every Circo bundle id and in
   the sandbox, most likely Apple Accounts deleted since) cannot be compared. When RevenueDot gives it no access, nothing
   differs that a customer could see: it is an `absent` finding with nothing left (`remaining` []), counted as
   `unknown_to_apple` in `differences_by_field`, not in the pass's `remaining`. One that gives access is a difference.
6. **Alert.** When every app's pass of the day is done, the verdict goes to `REVENUEDOT_APPLE_AUDIT_HEARTBEAT_URL`:
   a ping when nothing is left different, `/fail` when something is, a pass failed, or one has not finished by
   22:00 UTC. A verdict that changes later the same day is sent again (`apple_audit_days`). Apps with no production
   chain and nothing missing do not count (a test app whose key Apple refuses).
7. **API.** `GET /v2/projects/{id}/apps/{app_id}/apple_audit`: the latest 7 passes and what the latest left
   different. `POST …/actions/run_apple_audit`: start a pass now (or work on the running one) for up to 20 seconds.

## The model change

`subscriptions.billing_retry_ended_at`: when Apple stopped retrying the failed renewal (status 2 after billing retry,
or the renewal info says the retry is over for a period that has ended); null while Apple retries. Set from status
reads (Apple's status), notifications (`data.status`; EXPIRED is status 2) and RevenueCat imports (RevenueCat's
`expired` with a billing issue); a new period clears it. Apple retries 60 days at most, so a chain whose access ended
more than 60 days ago is never in billing retry (rows stored before the column existed need no backfill). The v2 API
reports an App Store chain `in_billing_retry` while Apple still retries it after access ended, `expired` otherwise;
other stores as before.

## The RevenueCat import

A re-import never undoes the audit: an App Store chain RevenueDot read from Apple (`store_version` set) keeps Apple's
state for the same period; RevenueCat's only fixes the owner and the chain's start (as for a newer period), and its
transactions still go into the ledger. A store read that lands between the import's read of a page and its write wins
too (the write skips an App Store row whose `store_version` moved).

## Pace

The cron gives the audit 25 seconds a minute after history imports and the reconcile, apps side by side; apps whose
history import is running wait. A read-only pass reads about 6 chains at a time (Workers keep 6 connections open), so
SuperScan's 36,000 chains take well under an hour of cron time. A heal costs 2 to 3 calls and about 2 seconds; the first
pass after an import heals each wrong chain once; a heal is started only with 6 seconds of the tick's budget left, the
rest wait for the recheck. An app whose notification history import runs is left alone (the API answers 409), and
what an earlier replay left pending is settled first. Apple's 429 pauses the pass until its Retry-After (UNIX ms), at the
chain it stopped at; an outage backs off; the same chain failing 8 ticks in a row is recorded as an error and passed.

## Tests

`apps/server/test/apple-audit.test.ts`: the comparison (billing retry against expired after retry, trials, access
first, v2 status), a clean pass and one heartbeat ping, healing RevenueCat-imported chains (trial as paid, refund as an
early expiry) quietly with the refund in the ledger and a re-import keeping Apple's state, missing chains from a status
answer and from the 48-hour history (news for the recent one only), the rate limit, what healing cannot fix (`/fail`,
the API, a pass asked for on the API then pings ok), the EXPIRED/BILLING_RETRY notification, and one daily pass per app.
