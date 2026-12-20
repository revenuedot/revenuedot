import { commissionRateFor } from "./commission.js";
import { and, eq, gt, sql } from "drizzle-orm";
import { OPT_IN_EVENT_TYPES, commission, productKeysFor, rcDate, splitGross, taxShare, webhookStore, type DerivedEvent, type EventType, type Store } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { aliasesOf, type CustomerRow } from "../repo/customers.js";
import { entitlementMap } from "../repo/catalog.js";
import { enrollmentsOf } from "./targeting.js";
import { queueIntegrationDeliveries } from "./integrations/queue.js";

const { events, webhooks, webhookDeliveries, customerAttributes } = schema;

/**
 * `created_at` for a customer's event at `now`: `now`, or 1 ms after that customer's latest event at the same instant.
 * Lists order events by (event_timestamp_ms, created_at); two events of one instant (BILLING_ISSUE and CANCELLATION,
 * a purchase and turning auto-renew off) otherwise tie, and real Postgres returns ties in any order (PGlite happened to
 * keep insertion order), so webhooks, the timeline and the API listed them in random order.
 */
async function createdAtFor(db: DB, customerId: string, now: Date): Promise<Date> {
  const [r] = await db.select({ last: sql<string | null>`max(${events.createdAt})` }).from(events)
    .where(and(eq(events.customerId, customerId), eq(events.eventTimestampMs, now.getTime())));
  const last = r?.last ? new Date(r.last) : null;
  return last && last.getTime() >= now.getTime() ? new Date(last.getTime() + 1) : now;
}
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

export interface EventSubject {
  store: Store;
  productId: string;
  productPlanId?: string | null;
  periodType: string;
  purchasedAt: Date;
  expiresAt: Date | null;
  gracePeriodExpiresAt?: Date | null;
  autoResumeAt?: Date | null;
  transactionId: string | null;
  originalTransactionId: string | null;
  isSandbox: boolean;
  isFamilyShare: boolean;
  countryCode?: string | null;
  price?: { amount: number; currency: string; tax?: number | null } | null;
  priceUsd?: number | null;
  presentedOfferingId?: string | null;
  /** The store offer id of this period (Apple offerIdentifier, Google offerId): webhooks send it as `offer_code`. */
  offerId?: string | null;
}

/** Events whose `price` is the money that moved: purchases, renewals, refunds (negative) and refund reversals. Every other event reports 0. */
const REVENUE_EVENTS = new Set<string>(["INITIAL_PURCHASE", "RENEWAL", "NON_RENEWING_PURCHASE", "REFUND_REVERSED"]);
/** Sales a family member never paid for. */
const FAMILY_ZERO = new Set<string>(["INITIAL_PURCHASE", "RENEWAL", "NON_RENEWING_PURCHASE"]);
const PRICE_CONSENT_EVENTS = new Set<string>(["PRICE_INCREASE_CONSENT_REQUIRED", "PRICE_INCREASE_CONSENT_APPROVED"]);

/**
 * Records one lifecycle event in RevenueCat's webhook shape and queues a delivery to every matching webhook.
 * The stored payload is exactly what webhooks receive, so the dashboard and the API show the same thing.
 *
 * Field groups follow RevenueCat's "Event Types and Fields" page (company research raw/pages/integrations_webhooks_event-types-and-fields.md):
 * - every event: `type`, `id`, `event_timestamp_ms`, `app_id` (left out for the PROMOTIONAL store);
 * - lifecycle events and TEST: subscriber identity plus the subscription lifecycle group. `price` and `price_in_purchased_currency`
 *   carry money only for purchases, renewals, refunds and refund reversals, and are 0 on every other event (as in RevenueCat's samples);
 *   `grace_period_expiration_at_ms` only on BILLING_ISSUE (always present there, may be null), `auto_resume_at_ms` only on
 *   SUBSCRIPTION_PAUSED, `is_trial_conversion` only on RENEWAL, `cancel_reason` / `expiration_reason` only on CANCELLATION /
 *   EXPIRATION, `new_product_id` only on PRODUCT_CHANGE and omitted when null;
 * - TRANSFER: `transferred_from`, `transferred_to`, `subscriber_attributes`, `store`, `environment` only;
 * - price-increase consent: subscriber identity plus `product_id`, `transaction_id`, `original_transaction_id`, `store`,
 *   `environment`, `currency`, `country_code`.
 * All timestamps are epoch milliseconds.
 */
export async function recordEvent(db: DB, opts: EventOptions): Promise<{ api_version: string; event: Record<string, unknown> } | null> {
  const { projectId, appId, customer, now } = opts;
  const { id, type, environment, event } = await buildEvent(db, opts);
  const payload = { api_version: "1.0", event };
  const dedupKey = opts.dedupKey ?? saleEventKey(type, event);
  const row = { id, projectId, customerId: customer.id, type, environment: environment.toLowerCase(), appId, payload, eventTimestampMs: (opts.at ?? now).getTime(), createdAt: await createdAtFor(db, customer.id, now), dedupKey };
  if (dedupKey) {
    // Two requests recording the same change at once (both read the state before it): the unique key keeps one event,
    // and only the request whose insert landed queues the webhooks. Decided by the write, never by a (cached) read.
    const inserted = await db.insert(events).values(row).onConflictDoNothing().returning({ id: events.id });
    if (!inserted.length) {
      // A request that read the sale before Stripe settled it recorded it first, held as a placeholder of 0. This one
      // knows the 0 is final (a 100% coupon): the held deliveries go out now. Found by a write, not a cached read.
      if (opts.priceFinal && SALE_EVENTS.has(type)) {
        const [held] = await db.update(events).set({ id: sql`${events.id}` }).where(and(eq(events.projectId, projectId), eq(events.dedupKey, dedupKey))).returning({ id: events.id });
        if (held) await releaseHeld(db, held.id, now);
      }
      return null;
    }
  } else await db.insert(events).values(row);
  if (opts.deliver === false) return payload;
  // A sale announced at a placeholder price of 0 waits for the paid amount before its webhooks go out (see SETTLE_MS).
  const held = !opts.priceFinal && placeholderSale(type, event);
  await queueDeliveries(db, projectId, id, type, environment.toLowerCase(), appId, now, event, held ? new Date(now.getTime() + SETTLE_MS) : now);
  // The paid request may have repriced the event between its insert and these deliveries: release them if so.
  if (held) await releaseHeld(db, id, now, true);
  return payload;
}

/**
 * How long the webhooks and integrations of a sale recorded at a placeholder price of 0 (a paid period read while its
 * Stripe invoice was still open) wait before their first attempt. The request carrying the paid amount usually lands
 * within seconds and reprices the stored event, which releases them at once (repriceZeroSaleEvent); otherwise they go
 * out after this window with what is stored then. RevenueCat never corrects a sent event's price, so neither do we:
 * the price is settled before the first send instead. A sale whose 0 Stripe reports as final (a paid invoice that totals
 * 0, e.g. a 100% coupon; a completed Checkout Session) is sent at once.
 */
export const SETTLE_MS = 2 * 60_000;

/**
 * A Stripe sale event whose price is a placeholder of 0 (not a trial, which is free). Only Stripe reads a period before it
 * is paid; another store's 0 (a Google deferred replacement) is final and goes out at once.
 */
const placeholderSale = (type: string, event: Record<string, unknown>) =>
  SALE_EVENTS.has(type) && event.store === "STRIPE" && event.period_type !== "TRIAL" && (event.price_in_purchased_currency === 0 || (event.price_in_purchased_currency == null && event.price === 0));

/** Events that announce a sale: one per store transaction (`events.dedup_key`). */
const SALE_EVENTS = new Set<string>(["INITIAL_PURCHASE", "RENEWAL", "NON_RENEWING_PURCHASE"]);

/** The de-duplication key of a sale event, `<type>:<webhook store>:<transaction id>` (migration 0050 backfills the same). */
export function saleEventKey(type: string, event: Record<string, unknown>): string | null {
  if (!SALE_EVENTS.has(type) || typeof event.store !== "string" || typeof event.transaction_id !== "string" || !event.transaction_id) return null;
  return `${type}:${event.store}:${event.transaction_id}`;
}

/** The fields of a lifecycle event that depend on the money that moved. */
const MONEY_FIELDS = ["currency", "price", "price_in_purchased_currency", "tax_percentage", "takehome_percentage", "commission_percentage"] as const;

/**
 * A sale event recorded at a placeholder price of 0 takes the paid amount: its money fields are rewritten in place, so
 * the webhooks and integrations (which send the stored payload when they go out) carry what was paid. Only an event that
 * still says 0 changes. Returns whether one did.
 */
export async function repriceZeroSaleEvent(db: DB, opts: EventOptions): Promise<boolean> {
  const { type, event } = await buildEvent(db, opts);
  const key = saleEventKey(type, event);
  if (!key || !event.price) return false;
  const money = Object.fromEntries(MONEY_FIELDS.map((k) => [k, event[k] ?? null]));
  const rows = await db.update(events).set({ payload: sql`jsonb_set(${events.payload}, '{event}', (${events.payload}->'event') || ${JSON.stringify(money)}::jsonb)` })
    .where(and(eq(events.projectId, opts.projectId), eq(events.dedupKey, key), sql`coalesce((${events.payload}->'event'->>'price')::double precision, 0) = 0`))
    .returning({ id: events.id });
  // Settled: the held webhooks and integrations go out now, with the paid amount.
  for (const r of rows) await releaseHeld(db, r.id, opts.now);
  return rows.length > 0;
}

/**
 * Brings the first attempt of an event's waiting deliveries forward to `now` (never back: one already due stays due).
 * `ifPriced`: only when the stored event no longer says 0, checked in the same write.
 */
async function releaseHeld(db: DB, eventId: string, now: Date, ifPriced = false) {
  const priced = (col: AnyPgColumn) => ifPriced
    ? sql`EXISTS (SELECT 1 FROM ${events} WHERE ${events.id} = ${col} AND coalesce((${events.payload}->'event'->>'price')::double precision, 0) <> 0)` : sql`true`;
  await db.update(webhookDeliveries).set({ nextAttemptAt: now })
    .where(and(eq(webhookDeliveries.eventId, eventId), eq(webhookDeliveries.status, "pending"), eq(webhookDeliveries.attempts, 0), gt(webhookDeliveries.nextAttemptAt, now), priced(webhookDeliveries.eventId)));
  await db.update(schema.integrationDeliveries).set({ nextAttemptAt: now })
    .where(and(eq(schema.integrationDeliveries.eventId, eventId), eq(schema.integrationDeliveries.status, "pending"), eq(schema.integrationDeliveries.attempts, 0), gt(schema.integrationDeliveries.nextAttemptAt, now), priced(schema.integrationDeliveries.eventId)));
}

type EventOptions = {
  projectId: string; appId: string | null; customer: CustomerRow; appUserId: string; derived: DerivedEvent; subject: EventSubject; now: Date;
  extra?: Record<string, unknown>;
  /** The change's de-duplication key (events.dedup_key); sales default to saleEventKey. */
  dedupKey?: string | null;
  /** The sale's price is final (a paid Stripe invoice, even one that totals 0): its webhooks never wait for a paid amount. */
  priceFinal?: boolean;
  /**
   * false: the event goes into the customer's history only, with no webhook or integration delivery. A replay of Apple's
   * notification history (services/apple-history.ts) records months-old changes this way, so nothing is announced twice or late.
   */
  deliver?: boolean;
  /** When the change happened, if not `now` (a replay: Apple's signedDate). The event is dated then; the row is written now. */
  at?: Date;
};

/** The webhook body of a lifecycle event (not stored). */
async function buildEvent(db: DB, opts: EventOptions) {
  const { projectId, appId, customer, appUserId, derived, now } = opts;
  const subject: EventSubject = derived.fromProduct
    ? { ...opts.subject, productId: derived.fromProduct.productId, productPlanId: derived.fromProduct.productPlanId ?? null }
    : opts.subject;
  const type = derived.type;
  const aliases = await aliasesOf(db, customer.id);
  const attrs = await db.select().from(customerAttributes).where(eq(customerAttributes.customerId, customer.id));
  const subscriber_attributes: Record<string, { value: string | null; updated_at_ms: number }> = {};
  for (const a of attrs) subscriber_attributes[a.key] = { value: a.value, updated_at_ms: a.updatedAtMs };
  const id = crypto.randomUUID().toUpperCase();
  const environment = subject.isSandbox ? "SANDBOX" : "PRODUCTION";
  const common: Record<string, unknown> = { id, type, event_timestamp_ms: (opts.at ?? now).getTime() };
  if (subject.store !== "promotional") common.app_id = appId;
  const identity = { app_user_id: appUserId, original_app_user_id: customer.originalAppUserId, aliases };

  let event: Record<string, unknown>;
  if (type === "TRANSFER") {
    event = { ...common, store: webhookStore(subject.store), environment, subscriber_attributes, ...(opts.extra ?? {}) };
  } else if (PRICE_CONSENT_EVENTS.has(type)) {
    event = {
      ...common, ...identity, product_id: subject.productId, transaction_id: subject.transactionId, original_transaction_id: subject.originalTransactionId,
      store: webhookStore(subject.store), environment, currency: subject.price?.currency ?? null, country_code: subject.countryCode ?? null, subscriber_attributes,
      ...(opts.extra ?? {}),
    };
  } else {
    const map = await entitlementMap(db, projectId);
    const keys = productKeysFor({ store: subject.store, productIdentifier: subject.productId, productPlanIdentifier: subject.productPlanId });
    const entitlementIds = Object.entries(map).filter(([, p]) => keys.some((k) => p.includes(k))).map(([k]) => k);
    // The store's commission for this transaction: program dates, Google Play's yearly tier (services/commission.ts).
    const oneTime = type === "NON_RENEWING_PURCHASE" || (subject.expiresAt === null && subject.periodType !== "prepaid");
    const comm = round4(await commissionRateFor(db, projectId, { store: subject.store, appId, at: subject.purchasedAt, kind: oneTime ? "one_time" : "renewal", isSandbox: subject.isSandbox, country: subject.countryCode ?? null, firstSeen: customer.firstSeen }));
    // Family Sharing: the member did not pay (the organizer's own events carry the money), so a member's sale says 0, as
    // RevenueCat sends it; is_family_share says why. Refunds and reversals say what the ledger reversed.
    const moves = (REVENUE_EVENTS.has(type) && !(subject.isFamilyShare && FAMILY_ZERO.has(type))) || (type === "CANCELLATION" && derived.isRefund);
    const sign = derived.isRefund ? -1 : 1;
    const usd = subject.priceUsd !== undefined && subject.priceUsd !== null ? subject.priceUsd : subject.price?.currency === "USD" ? subject.price.amount : null;
    const local = subject.price ? subject.price.amount : null;
    const money = (v: number | null) => (v === null ? null : moves ? sign * v : 0);
    // Shares of the gross price, as RevenueCat sends them: tax (the store's figure, else the country estimate), then the
    // commission on what is left (core tax.ts).
    const split = splitGross(1, taxShare({ store: subject.store, country: subject.countryCode, taxAmount: subject.price?.tax, priceAmount: subject.price?.amount }), comm);
    event = {
      ...common, ...identity, product_id: subject.productId,
      period_type: subject.periodType.toUpperCase(), purchased_at_ms: subject.purchasedAt.getTime(),
      expiration_at_ms: subject.expiresAt ? subject.expiresAt.getTime() : null, environment,
      entitlement_id: null, entitlement_ids: entitlementIds.length ? entitlementIds : null,
      presented_offering_id: subject.presentedOfferingId ?? null, transaction_id: subject.transactionId,
      original_transaction_id: subject.originalTransactionId, is_family_share: subject.isFamilyShare,
      country_code: subject.countryCode ?? null, currency: subject.price?.currency ?? null,
      price: money(usd), price_in_purchased_currency: money(local),
      subscriber_attributes, store: webhookStore(subject.store), takehome_percentage: round4(1 - split.taxPercentage - split.commissionPercentage),
      tax_percentage: round4(split.taxPercentage), commission_percentage: round4(split.commissionPercentage), offer_code: subject.offerId ?? null,
    };
    if (type === "BILLING_ISSUE") event.grace_period_expiration_at_ms = subject.gracePeriodExpiresAt ? subject.gracePeriodExpiresAt.getTime() : null;
    if (type === "SUBSCRIPTION_PAUSED") event.auto_resume_at_ms = subject.autoResumeAt ? subject.autoResumeAt.getTime() : null;
    if (type === "RENEWAL") event.is_trial_conversion = derived.isTrialConversion ?? false;
    const enrolled = await enrollmentsOf(db, customer.id);
    if (enrolled.length) event.experiments = enrolled;
    if (type === "REFUND_REVERSED") {
      // RevenueCat's sample carries the number of renewals the subscription had gone through; its RENEWAL sample does not.
      const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.transactions).where(and(
        eq(schema.transactions.customerId, customer.id), eq(schema.transactions.store, subject.store), eq(schema.transactions.productIdentifier, subject.productId), eq(schema.transactions.kind, "renewal")));
      event.renewal_number = n;
    }
    if (type === "CANCELLATION" && derived.cancelReason) event.cancel_reason = derived.cancelReason;
    if (type === "EXPIRATION" && derived.expirationReason) event.expiration_reason = derived.expirationReason;
    if (type === "PRODUCT_CHANGE" && derived.newProductId) event.new_product_id = derived.newProductId;
    Object.assign(event, opts.extra ?? {});
  }
  return { id, type, environment, event };
}

/**
 * An event with its own field set (VIRTUAL_CURRENCY_TRANSACTION): the common fields RevenueCat sends on every event
 * (`id`, `type`, `event_timestamp_ms`, `app_id`, `app_user_id`, `aliases`, `subscriber_attributes`) plus `fields`.
 */
export async function recordRawEvent(db: DB, opts: {
  projectId: string; appId: string | null; customer: CustomerRow; appUserId: string; type: string; sandbox: boolean; fields: Record<string, unknown>; now: Date;
  /** "experiment": EXPERIMENT_ENROLLMENT carries no app_id and no subscriber_attributes in RevenueCat's sample. */
  shape?: "default" | "experiment";
  /** false: the customer's history only, no webhook or integration delivery (a replay of store history). */
  deliver?: boolean;
}) {
  const attrs = await db.select().from(customerAttributes).where(eq(customerAttributes.customerId, opts.customer.id));
  const subscriber_attributes: Record<string, { value: string | null; updated_at_ms: number }> = {};
  for (const a of attrs) subscriber_attributes[a.key] = { value: a.value, updated_at_ms: a.updatedAtMs };
  const id = crypto.randomUUID().toUpperCase();
  const aliases = await aliasesOf(db, opts.customer.id);
  const event = opts.shape === "experiment"
    ? { event_timestamp_ms: opts.now.getTime(), app_user_id: opts.appUserId, aliases, ...opts.fields, type: opts.type, id }
    : { ...opts.fields, aliases, app_id: opts.appId, app_user_id: opts.appUserId, event_timestamp_ms: opts.now.getTime(), subscriber_attributes, type: opts.type, id };
  const environment = opts.sandbox ? "sandbox" : "production";
  await db.insert(events).values({ id, projectId: opts.projectId, customerId: opts.customer.id, type: opts.type, environment, appId: opts.appId, payload: { api_version: "1.0", event }, eventTimestampMs: opts.now.getTime(), createdAt: await createdAtFor(db, opts.customer.id, opts.now) });
  if (opts.deliver !== false) await queueDeliveries(db, opts.projectId, id, opts.type, environment, opts.appId, opts.now, event);
  return event;
}

/**
 * Queues the event to every enabled webhook whose filters match, and (when the stored `event` body is passed) to every
 * enabled third-party integration that sends this event type (services/integrations/queue.ts).
 */
export async function queueDeliveries(db: DB, projectId: string, eventId: string, type: EventType | string, environment: string, appId: string | null, now: Date = new Date(), event?: Record<string, unknown>, firstAttemptAt: Date = now) {
  const hooks = await db.select().from(webhooks).where(and(eq(webhooks.projectId, projectId), eq(webhooks.enabled, true)));
  for (const h of hooks) {
    if (h.environment !== "both" && h.environment !== environment) continue;
    if (h.appId && h.appId !== appId) continue;
    if (h.eventTypes && h.eventTypes.length && !h.eventTypes.includes(type)) continue;
    if (OPT_IN_EVENT_TYPES.has(type) && !(h.eventTypes ?? []).includes(type)) continue;
    await db.insert(webhookDeliveries).values({ id: crypto.randomUUID(), webhookId: h.id, eventId, nextAttemptAt: firstAttemptAt, createdAt: now }).onConflictDoNothing();
  }
  // Integrations are never allowed to fail the purchase or webhook path that recorded the event.
  if (event) await queueIntegrationDeliveries(db, { projectId, eventId, type, environment, appId, event, now, firstAttemptAt }).catch((e) => console.error(`integration fan-out for event ${eventId} failed`, e));
}

/**
 * SUBSCRIBER_ALIAS: a new app user id joined an existing customer (logIn onto an anonymous customer, a merge, the Android
 * alias call). RevenueCat's "Subscriber alias" event carries the common and subscriber identity fields
 * (company research raw/pages/integrations_webhooks_event-types-and-fields.md). `appUserId` is the id the app uses now.
 * Recorded in the customer's history; delivered only where the event filter asks for it (OPT_IN_EVENT_TYPES).
 */
export async function recordSubscriberAlias(db: DB, o: { projectId: string; appId: string | null; customerId: string; appUserId: string; sandbox: boolean; now: Date; deliver?: boolean }) {
  const [customer] = await db.select().from(schema.customers).where(eq(schema.customers.id, o.customerId)).limit(1);
  if (!customer) return null;
  const enrolled = await enrollmentsOf(db, customer.id);
  return recordRawEvent(db, {
    projectId: o.projectId, appId: o.appId, customer, appUserId: o.appUserId, type: "SUBSCRIBER_ALIAS", sandbox: o.sandbox, now: o.now, deliver: o.deliver,
    fields: { original_app_user_id: customer.originalAppUserId, ...(enrolled.length ? { experiments: enrolled } : {}) },
  });
}

export { rcDate };
