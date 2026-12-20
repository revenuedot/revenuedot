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

## Not covered

- Annual subscribers last billed more than 180 days ago with no notification since (no renewal, no cancellation):
  Apple's history does not name them. They come from the RevenueCat import and from the SDK's receipt sync when the app
  opens. Compare App Store Connect's active subscriptions by product with RevenueDot's to count them.
- Sandbox history (Apple keeps 30 days) is not imported.

## Tests

`apps/server/test/apple-history.test.ts`: replay creates chains with their sales quietly and dated at Apple's time; a
second run changes nothing; a newer state stored live is never rolled back; Apple's rate limit is waited out and the run
carries on; the first saved key queues a run, the API returns the open one and reports progress; the reconcile reads a
silent chain once per period and leaves alone chains Apple reported on, sandbox chains and apps mid-replay.
`packages/importer/test/apple-history.test.ts`: the CLI.
