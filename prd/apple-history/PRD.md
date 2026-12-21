# App Store subscribers straight from Apple

Status: built (branch `apple-history-backfill`, migration 0055). Code: `apps/server/src/services/apple-history.ts`.

## Problem

An App Store app's subscriber list in RevenueDot came from three places: the one-time RevenueCat import, Apple's Server
Notifications from the day they point at RevenueDot, and the SDK's receipt posts. Measured on 2026-12-19 on RevenueDot
Cloud:

- RevenueCat's customer list API leaves most customers out. SuperScan's verify compared 38,771 listed customers and
  agreed (160 active subscriptions in RevenueCat, 161 in RevenueDot), while RevenueCat's own overview counted 841 active
  subscriptions and RevenueDot 284. The import cannot be made complete through that API.
- Before "Track new purchases from server-to-server notifications" was turned on (2026-12-14), every notification for a
  subscription RevenueDot did not know was dropped: SuperScan's stored notifications since 2026-10-02 name 1,228
  subscription chains that were not in RevenueDot.
- Live delivery itself is complete: for the 3 days to 2026-12-19, Apple's history and RevenueDot's stored notifications
  matched exactly (SkyBlueVPN 129 = 129, SuperScan 122 = 122).

## What it does

1. **Import history.** Apple keeps every V2 notification it sent for 180 days
   ([Get Notification History](https://developer.apple.com/documentation/appstoreserverapi/get-notification-history),
   20 per page, oldest first, 150 requests a second). A run asks for the app's window and replays each notification
   through the notification handler, quietly:
   - unknown purchases are created (as with "Track new purchases"), on an anonymous customer or the `appAccountToken`'s;
   - events are dated at Apple's `signedDate` (`event_timestamp_ms`) and sent to no webhook or integration; every row is
     written at the real time (`created_at`), so incremental exports see them, and a customer with a sale recorded in an
     export's window is in that export;
   - sales are marked `transactions.source = 'store_history'`, which keeps them out of Cloud billing and first-sale
     emails, like imported history;
   - a notification about a period older than the stored one adds that period's sale to the ledger once
     (`recordPastSale`) and changes nothing else;
   - `CONSUMPTION_REQUEST` is skipped (a refund answer is never sent twice); a `REFUND_DECLINED` is recorded only when
     Refund Control has no outcome for that transaction yet;
   - a notification Apple is still retrying (no successful try and a retry due: 1, 12, 24, 48 and 72 hours after the
     previous try) is news, not history: it is applied as if it had just arrived, with deliveries, and Apple's retry then
     finds it applied;
   - no virtual currency is granted for history;
   - a subscriber who lapsed and came back gets an EXPIRATION for each lapse;
   - customers it creates are first seen at the original purchase and last seen at Apple's date, so they never count as
     active in the app today;
   - a chain first seen at a later period records that sale as a renewal, not a new purchase.

   Replaying is idempotent: a notification older than the stored state changes nothing (`subscriptions.store_version`),
   so a run can stop anywhere and running it twice changes nothing. For a row with no store version (a RevenueCat
   import), the replay takes the row's last write as its version, so the import's newer state of the same period is
   never walked back; only a refund, which the import does not carry for subscriptions, still applies. The cron works
   on runs of different apps side by side, for up to 40 seconds a minute, and replays the chains of a page 6 at a time
   (one chain's notifications stay in order; measured on Cloud before this: about 8 s per notification, one after
   another, as each makes dozens of 30 ms round trips to Postgres) and stores Apple's pagination token and the signed date it reached (`cursor`); the next tick carries on with
   the token, and a token Apple refuses starts a fresh query 10 minutes before the cursor. A 429 waits for Apple's
   Retry-After; other failures retry with backoff, 8 times; a key that is gone or refused ends the run. Queueing a run
   first announces the app's expirations already due. Every period the replay writes is marked pending
   (`expired_event_at` = the epoch), so the expiry sweep leaves that chain alone while the replay may still reach its
   renewal (it keeps running for everything else); a later period the replay writes takes the mark over, recording a
   lapse's EXPIRATION first when there was a gap; when the run ends (done or failed), a pending period that ended before
   the run was queued gets its EXPIRATION, dated at its end and delivered nowhere, and any other goes back to the sweep.
   A live write (receipt or notification) hands a pending chain back to the sweep; when it is a comeback after a gap,
   the lapse is recorded too: announced if the pending period ended after the run was queued, quiet if the replay is
   already past it, and left alone while the replay has yet to reach it. Pending marks no run will settle (app
   deleted, project moved) are settled quietly by the tick.

   While a run is open, a live notification for a purchase RevenueDot does not know creates it even with "Track new
   purchases" off, so a renewal arriving mid-run is never dropped and later rolled back by the replay.

   Triggers: the first In-App Purchase key saved on an App Store app (`trigger: key_saved`); the dashboard's "Import last
   180 days" on the app page; `POST /v2/projects/{id}/apps/{app_id}/actions/import_apple_history`; and
   `npx revenuedot import apple --to <server> [--app <id>] [--wait]`. Progress: `GET …/apps/{app_id}/apple_history_imports`.

2. **Reconcile.** Each scheduled run reads at most 40 production App Store chains whose period (or grace period) ended
   30 minutes to 35 days ago and that nothing has written since, with Get All Subscription Statuses, and applies the
   answer like a notification (a renewal found this way is announced as usual). Each chain is read once per period
   (`subscriptions.store_checked_at`); chains of an app without a usable key are marked too, so they never crowd out
   other apps. Apps replaying their history are skipped.
   A chain an import wrote after its period had ended (a RevenueCat migration import, or a history replay whose last
   notification predates the end) has a later `updated_at` but no word from Apple since the end: its store version
   (Apple's signed date) is older than the end, or it has none. Until 2026-12-20 the reconcile skipped those until Apple
   next sent a notification (122 such chains in Circo's apps that day: SuperScan 14, SkyBox 51, SkyBlueVPN 57). They are
   now read too, like an import by transaction id (Get Transaction History and Get All Subscription Statuses, missing
   earlier periods into the sales ledger), quietly: a change Apple made before the import is history, delivered
   nowhere. News is decided as for an import by transaction id (below).

3. **Import by transaction id.** Apple's history does not name annual subscribers last billed more than 180 days ago
   with no notification since, and no Apple API lists an app's subscriptions without an id. Measured on 2026-12-20:
   RevenueCat's "Active subscribers" export named 844 live App Store subscriptions for SuperScan, of which RevenueDot
   had 555 (289 missing, 259 of them on `superscan.yearly.03`), and 351 for SkyBlueVPN, of which RevenueDot had 244
   (105 missing). So another system's ids are read from Apple directly:
   `POST /v2/projects/{id}/apps/{app_id}/actions/import_apple_transactions` takes up to 25
   `{ transaction_id, app_user_id? }` (any transaction of the purchase) and, for each, reads Get Transaction History and
   Get All Subscription Statuses, then applies the chain's latest period and records each earlier period's sale once
   (a real refund too; an upgrade's prorated refund is not itemized by Apple, so it is not). Only the named purchase is
   applied, not the rest of the customer's history. Stored detection times (`unsubscribe_detected_at`,
   `billing_issues_detected_at`) are kept, as a notification keeps them.
   - **History or news.** What Apple can no longer announce is history, applied like the replay: quietly (no webhooks,
     integrations or first-sale emails; events at Apple's dates; sales marked `store_history`). A correction of the period
     RevenueDot already has (an import's view of auto-renew, a billing issue, a refund long ago) is history too, however
     recent the correction.
     News, applied live as the notification would be, is only a period RevenueDot lacked (by its start) and has not
     booked, billed within Apple's retry window (7 days: Apple retries an undelivered notification 1, 12, 24, 48 and 72
     hours apart), or a refund in that window neither the chain nor the ledger has (applied alone, after the rest of the
     correction quietly). Until 2026-12-21 any change to the stored period was news, and on RevenueCat-imported chains
     refunds and billing issues from 2023 to 2025 reached integrations as new (revenuedot#253). A same-period change whose
     notification Apple is still retrying is recorded quietly, and its event reaches no webhook or integration (Apple's
     retry is older than the import's read and changes nothing): the trade-off chosen to never announce a correction.
   - **Expiry.** A quiet write marks the period `IMPORT_PENDING` (epoch + 1 ms) and the import settles it right after:
     a chain that has ended by now gets its EXPIRATION, delivered nowhere; one still running goes back to the expiry
     sweep. The tick's settle of a replay's leftovers never takes an import's mark, except one a failed import left for
     over 10 minutes (settled as of that write).
   - The customer: the chain's owner stays, unless it is an anonymous customer no app ever used (no SDK version, app
     version or platform seen: the replay made it), which is merged into `app_user_id`, even an anonymous one. A merge
     that creates the named customer dates it at Apple's time, so it never counts as seen today. An unknown purchase is
     created on `app_user_id`, else on the transaction's `appAccountToken`, else on a new anonymous customer.
   - Refused with 409 while a history import of the app runs (the replay settles its own pending marks when it ends).
     What an earlier replay left pending (it failed, or its settle ran out of time) is settled against that run's end
     date first, as a new history import does; 409 when that takes longer than 10 seconds.
     Apple's rate limit stops the call: the rest come back `failed` with `retryable: true`.
   - CLI 0.3.6: `npx revenuedot import apple --app <id> --transactions ids.csv` (CSV `transaction_id,app_user_id`, JSON,
     or one id per line), or `--rc-project <proj> --rc-export active.csv`: the customers of a RevenueCat customer export
     (Customers → Active subscribers → Export all), whose App Store purchases that give access are looked up by id with
     the RevenueCat API v2 (read-only key) and imported on their RevenueCat app user id. It sends 8 per call (0.3.8;
     about 2 s per purchase on Cloud, so 0.3.6's calls of 25 outran its 60 s wait), waits up to 5 minutes for each, and
     sends what Apple's rate limit stopped again after a minute, up to 5 times.

## Not covered

- Annual subscribers last billed more than 180 days ago with no notification since, when no other system has their
  transaction ids: they come from the SDK's receipt sync when the app opens, or at their next renewal.
- Sandbox history (Apple keeps 30 days) is not imported.

## Tests

`apps/server/test/apple-history.test.ts`: replay creates chains with their sales quietly and dated at Apple's time; a
second run changes nothing; a newer state stored live is never rolled back; Apple's rate limit is waited out and the run
carries on; the first saved key queues a run, the API returns the open one and reports progress; the reconcile reads a
silent chain once per period and leaves alone chains Apple reported on, sandbox chains and apps mid-replay.
`apps/server/test/apple-transactions.test.ts` ("App Store reconcile of chains an import wrote after their period ended"): it
reads such a chain quietly, with its missing sales, once only, and again after a failed read; a refund made before the
import is history, a recent one news; a renewal billed within Apple's retry window is news.
`packages/importer/test/apple-history.test.ts`: the CLI.
`apps/server/test/apple-transactions.test.ts`: an annual subscriber outside the 180 days is created on the named
customer with every sale, quietly, and a second run a minute later changes nothing; a renewal billed within Apple's
retry window is announced once (its notification adds nothing); a stored auto-renew-off date is kept; an import's mark
is left to the import and a stale one settled after 10 minutes; a chain moves off an unused anonymous customer and
stays with a customer an app used; an ended chain's expiration is quiet and a grace period keeps its billing issue;
unknown ids and Apple's rate limit; the route's counts, 400, 409 and 422. `packages/importer/test/apple-transactions.test.ts`:
the CLI's files, the RevenueCat lookup, batching and retries.
