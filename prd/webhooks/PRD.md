# Webhooks out (scope 1.7)

**Status:** RevenueDot sends 20 of RevenueCat's 22 event types, in RevenueCat's payload shape, with an optional Authorization header and an HMAC signature. The other 2 describe things RevenueDot never does (below), so they stay filters that never fire. Failed deliveries retry 5 times and are logged, and the dashboard can resend them. Every sent type is checked key by key against RevenueCat's sample payload or, where RevenueCat publishes none, its field table (branch `tier2-v2-events`, 2026-10-01).

## Users and jobs
- **Backend developers** reuse the webhook handler they wrote for RevenueCat without changes.
- **Operators** see which deliveries failed and send them again.
- **Teams** send sandbox and production events to different URLs and pick which event types each URL gets.

## Essential now and later
Essential (Tier 1)
- Match RevenueCat's payload shape: the same keys, nulls where RevenueCat sends nulls, and timestamps in milliseconds.
- Send the Authorization header and the `X-RevenueDot-Webhook-Signature` HMAC (the same value also as `X-RevenueCat-Webhook-Signature`, for handlers written before the RevenueDot name), with a new signature on every attempt.
- Retry 5 times, filter by environment, event type and app, keep a delivery log, retry by hand, and send a test event.

Tier 2 (this change)
- All 22 event types decided, one by one (table below). SUBSCRIBER_ALIAS is now sent; the three that need facts RevenueDot never has stay filter-only, with the reason written down.
- `offer_code` carries the App Store or Google Play offer id (`prd/win-back-offers/PRD.md`).

## The 22 event types
| Event | Sent | When RevenueDot sends it | Checked against |
|---|---|---|---|
| TEST | yes | `POST .../integrations/webhooks/{id}/test` | purchase shape (`apps/server/test/setup-endpoints.test.ts`) |
| INITIAL_PURCHASE | yes | first purchase of a chain (paid or trial), promotional grants | `initial_purchase.json`, `trial_started.json` |
| RENEWAL | yes | new period, resubscription (win-back included), trial conversion | `renewal.json` |
| CANCELLATION | yes | auto-renew off, billing error, refund (`CUSTOMER_SUPPORT`) | `cancellation.json`, `refund.json` |
| UNCANCELLATION | yes | auto-renew back on | `uncancellation.json` |
| NON_RENEWING_PURCHASE | yes | one-time purchases | `non_renewing_purchase.json` |
| SUBSCRIPTION_PAUSED | yes | Google Play pause scheduled | `subscription_paused.json` |
| EXPIRATION | yes | access ends (the one-minute tick and store notifications) | `expiration.json` |
| BILLING_ISSUE | yes | charge failed | `billing_issue.json` |
| PRODUCT_CHANGE | yes | upgrade, downgrade, crossgrade | `product_change.json` |
| SUBSCRIPTION_EXTENDED | yes | Apple extend, Google defer, a longer expiry in the same period | `subscription_extended.json` |
| REFUND_REVERSED | yes | Apple refund reversed | `refund_reversed.json` |
| TRANSFER | yes | a purchase moves to another app user id | `transfer.json` |
| VIRTUAL_CURRENCY_TRANSACTION | yes | a product grant credits a balance (RevenueCat sends none for API adjustments) | `in-app_currency_transaction.json` |
| EXPERIMENT_ENROLLMENT | yes | a customer joins an offering experiment | `experiment_enrollment.json` |
| EXPERIMENT_EXPOSURE | yes, opt-in | a customer in a running or paused experiment views a paywall for the first time | `experiment_exposure.json` |
| PRICE_INCREASE_CONSENT_REQUIRED | yes | the store asks the customer to accept a higher price | RevenueCat's field table |
| PRICE_INCREASE_CONSENT_APPROVED | yes | the customer accepted | RevenueCat's field table |
| SUBSCRIBER_ALIAS | yes, opt-in | a new app user id joins an existing customer | RevenueCat's field table (no sample) |
| TEMPORARY_ENTITLEMENT_GRANT | never | RevenueDot never grants unverified access | `temporary_entitlement_grant.json` kept for the day it does |
| INVOICE_ISSUANCE | never | RevenueCat Billing only | `invoice_issued.json` kept |
| PURCHASE_REDEEMED | yes | a web purchase is redeemed in the app (`prd/web-billing/PRD.md` §4) | `purchase_redeemed.json`, key by key plus `app_user_id` (`packages/contract/test/redemption.test.ts`) |

**SUBSCRIBER_ALIAS.** RevenueCat: "a new App User ID was registered for an existing subscriber", deprecated, "new projects don't receive this webhook", with the common and subscriber identity fields (https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields). RevenueDot records it whenever an app user id joins an existing customer: `logIn` of a new id on an anonymous customer, `logIn` that merges the anonymous customer into an existing one, Android's `POST /v1/subscribers/{id}/alias`, and the receipt merges (an anonymous owner merged into the poster, an anonymous poster merged into the owner, and the "share" transfer behaviour). `app_user_id` is the new id. It is always in the customer's event history, but it is delivered only to webhooks and integrations whose event filter names it. A webhook with no filter, like a new RevenueCat project, never gets it.

**EXPERIMENT_EXPOSURE.** RevenueCat: "a customer viewed an experiment's paywall or workflow step for the first time", one per customer, experiment and environment, outside the recommended events so it must be picked by type, triggered by a paywall view, a custom paywall impression or a workflow (https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields, sample at https://www.revenuecat.com/docs/integrations/webhooks/sample-events). RevenueDot records it when the SDK posts a `paywall_impression` or `custom_paywall_impression` to `/v1/events` for a customer enrolled in a running or paused experiment, no earlier than a minute before enrolling (the window the experiment results use). The view must show the customer's variant offering or one of its placement offerings; a view without an offering counts for the experiment that serves the customer. An exposure already recorded for the customer, experiment and environment (a merged customer's included) stops a second one, and the event id derived from the project, experiment, customer and environment stops parallel requests (`recordExperimentExposures` in `apps/server/src/services/sdk-events.ts`). The body is RevenueCat's sample key for key: `exposure_source` is `paywall_impression` or `custom_paywall_impression`, `offering_id` is the variant's offering, `paywall_id` and `placement_id` come from the view (null when it has none), `aliases` is null when empty, `app_id` is left out when the request had no app, and `iteration_id` and `iteration_number` are always null because RevenueDot experiments have no iterations. RevenueDot has no workflows, so `workflow` never appears. It is in the customer's event history and delivered only to webhooks whose filter names it; RevenueCat also sends it to Amplitude, which RevenueDot's integrations do not yet do.

**TEMPORARY_ENTITLEMENT_GRANT** is RevenueCat granting up to 24 hours of access when it cannot validate a purchase with the store. RevenueDot never grants access it has not verified. During a store outage `POST /v1/receipts` answers 5xx, so the SDK keeps the transaction, retries it, and grants access on the device from the cached product mapping (`prd/offline-entitlements/PRD.md`). The customer keeps access either way, without the server trusting an unchecked purchase token.

**INVOICE_ISSUANCE** fires when RevenueCat Billing issues an unpaid invoice, and RevenueCat's table marks it RevenueCat Billing only, not even Stripe. RevenueDot has no billing engine of its own. The Stripe store (PR #3) uses the customer's own Stripe Billing, where RevenueCat does not send it either.

**PURCHASE_REDEEMED** fires when a web purchase from RevenueDot's hosted checkout is redeemed in the app through a redemption link (`POST /v1/subscribers/redeem_purchase`, `prd/web-billing/PRD.md` §4). Its fields are RevenueCat's sample (`purchase_redeemed.json`): `store` STRIPE, `redeemed_from` (the anonymous web id), `redeemed_by`, `redemption_outcome` alias, `redemption_platform`, `product_id`, `entitlement_ids`, `workflow_id` (the funnel id, or null), `workflow_step_id` null, `trace_id` (the web checkout id), plus `app_user_id` (the redeemer) so analytics tools know who it is.

**FUNNEL_VIEWED, FUNNEL_STEP_COMPLETED and FUNNEL_PURCHASE** are RevenueDot's own types for web funnels (`prd/web-billing/PRD.md` §5). Like SUBSCRIBER_ALIAS they are opt-in: only webhooks and integrations whose filter names them receive them, so receivers that know only RevenueCat's types never see them.

Later

## RevenueCat behaviour we match
- Only an HTTP 200 counts as delivered. Retries come after 2.5, 5, 10, 20 and 40 minutes, and the request times out after 60 seconds (https://www.revenuecat.com/docs/integrations/webhooks).
- The signature header is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (https://www.revenuecat.com/docs/integrations/webhooks).
- The body is `{ "api_version": "1.0", "event": {...} }` with the keys of each sample payload, compared against `packages/contract/fixtures/webhooks/*.json` (https://www.revenuecat.com/docs/integrations/webhooks/sample-events).
- Store names are upper case, refunds carry a negative price, and events without money movement report price 0 (https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields).
- Promotional grants leave `app_id` out, as RevenueCat does for the PROMOTIONAL store (https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields).
- TRANSFER carries `transferred_from` and `transferred_to` (`fixtures/webhooks/transfer.json`).
- A sent event's price is never corrected; RevenueCat documents no correction or re-send of an event with a new price, only "at least one delivery" with duplicates to be ignored by `event.id` (https://www.revenuecat.com/docs/integrations/webhooks). So the price is settled before the first send: a sale recorded at a placeholder price of 0 (a Stripe period read while its invoice was open) holds its webhook and integration deliveries for up to 2 minutes (`SETTLE_MS` in `services/events.ts`), and the paid amount releases them at once. A 0 that Stripe states as final is sent at once (`priceFinal`: a paid invoice, which Stripe marks paid at once when it totals 0, e.g. a 100% coupon; a completed Checkout Session's total).
- One event per real-world change (migrations 0050 and 0051): sales are keyed by store transaction; every other lifecycle event by its chain and the flip count of the state that changed (`subscriptions.*_flips`, bumped by the same `UPDATE` that writes the state), so racing requests insert one event and real repeats (cancel → uncancel → cancel, a second billing issue, a second refund) get new keys. EXPIRATION is announced by whoever sets `expired_event_at` first. Refunds and reversals of one sale are separate ledger rows (`transactions.occurrence`). A request whose store version (`subscriptions.store_version`: Stripe invoice `created`, App Store `signedDate`, Google Play the time `subscriptionsv2.get` answered, since every notification re-reads the current state and RTDN's `eventTimeMillis` dates the event, not the state read; a request that carries a refund or a pause date from the notification itself writes without one, since Google's read never reports those; versions come from each server's clock, so self-hosted replicas need synced clocks) is older than the stored one never replaces that period. A request without a version (a StoreKit 1 receipt) replaces a different transaction of the same period start only with a later end, or the same end and a later App Store transaction id. Migration 0052 keyed the events written without a key: sales as the 0051 trigger does, lifecycle events in `lifecycleKey`'s shape with counts before 0051 running back from -1 (live counts start at 1, so they never meet), the oldest of a duplicate keyed and the rest left keyless; TRANSFER stays keyless because its payload does not name the purchase.

## Endpoints and screens
- Delivery code: `apps/server/src/services/webhooks.ts` (signing, one attempt, `deliverDue`, retry). Events are queued in `services/events.ts`. The one-minute job in `services/tick.ts` sends due deliveries and records EXPIRATION.
- `GET`, `POST` `/v2/projects/{id}/integrations/webhooks`, plus `GET`, `POST` and `DELETE .../{webhook_integration_id}`. RevenueCat's API returns the signing secret only when a webhook is created.
- Extensions: `GET /v2/projects/{id}/webhooks/{webhook_id}/deliveries` (`?status=`), `POST .../deliveries/{delivery_id}/retry`, and `POST /v2/projects/{id}/integrations/webhooks/{id}/test`.
- The same queue also feeds the third-party integrations (Slack, Segment, Amplitude ...): `queueDeliveries` queues each event to matching integrations too, and the tick sends them with the same retry schedule. See `prd/integrations/PRD.md`.
- Dashboard: `/projects/:projectId/integrations/webhooks` (list), `/new`, `/:webhookId` (details and delivery log with retry) and `/:webhookId/edit` (`apps/dashboard/src/pages/setup/Webhooks.tsx`).

## Tests that prove it
- `packages/contract/test/webhook-payloads.test.ts` drives one of every sent event type through the real pipeline. It compares keys, nulls and millisecond fields with RevenueCat's samples (18 samples), checks the price-consent pair and SUBSCRIBER_ALIAS against RevenueCat's field table, checks that SUBSCRIBER_ALIAS and EXPERIMENT_EXPOSURE reach only webhooks that ask for them, checks EXPERIMENT_EXPOSURE once per customer, experiment and environment, checks promotional events without `app_id`, and checks that the two filter-only types are never produced.
- `packages/contract/test/rest-webhooks.test.ts` ("webhooks", 3 tests) covers the Authorization header, a valid HMAC, 200 as the only success, the 5-step retry schedule, and environment and event type filters.
- `packages/contract/test/v2-catalog.test.ts` ("webhook integrations") covers the one-time signing secret and event type and environment mapping.
- `packages/contract/test/v2-auth-extensions.test.ts` covers the delivery log, manual retry, and setup health that reports failing endpoints.
- `apps/server/test/setup-endpoints.test.ts` covers the signed TEST event and all 22 event types in the filter.
- `apps/dashboard/e2e/setup.spec.ts` creates a webhook with an event filter in the browser, shows the signing secret once, and checks signed deliveries, retry and the test event.
- Outside this repo, `scripts/e2e-webhook.sh` in `revenuedot/examples` delivers a real signed webhook to 17 sample receivers.

## Known gaps
- `renewal_number` is sent on REFUND_REVERSED only, where RevenueCat's sample has it.
- `metadata` is not sent. It exists only for RevenueCat Billing.
- TEMPORARY_ENTITLEMENT_GRANT and INVOICE_ISSUANCE can be selected as filters but are never sent (reasons above).
